
require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const http = require("http");

// ==========================================
// 1. إعدادات التشغيل
// ==========================================

const BOT_TOKEN = process.env.BOT_TOKEN;
const TWELVE_DATA_API_KEY = process.env.TWELVE_DATA_API_KEY;
const PORT = process.env.PORT || 10000;
const API_URL = "https://api.twelvedata.com";

if (!BOT_TOKEN || !TWELVE_DATA_API_KEY) {
  console.error("Missing BOT_TOKEN or TWELVE_DATA_API_KEY");
  process.exit(1);
}

const bot = new TelegramBot(BOT_TOKEN, {
  polling: true
});

// ==========================================
// 2. الأسواق الخمسة
// ==========================================

const MARKETS = {
  GOLD: {
    name: "الذهب",
    symbol: "XAU/USD"
  },
  EURUSD: {
    name: "اليورو/الدولار",
    symbol: "EUR/USD"
  },
  GBPUSD: {
    name: "الجنيه/الدولار",
    symbol: "GBP/USD"
  },
  USDJPY: {
    name: "الدولار/الين",
    symbol: "USD/JPY"
  },
  SOL: {
    name: "سولانا",
    symbol: "SOL/USD"
  }
};

const MARKET_KEYS = Object.keys(MARKETS);

// ==========================================
// 3. إعدادات الاستراتيجية
// ==========================================

const CONFIG = {
  INTERVAL: "1min",
  OUTPUT_SIZE: 250,

  MONITOR_INTERVAL: 60000,
  CACHE_TIME: 40000,

  MIN_ADX: 16,
  MIN_SIGNAL_SCORE: 65,

  MAX_ENTRY_DISTANCE_ATR: 0.65,

  MIN_RETEST_BODY_ATR: 0.20,
  MIN_RETEST_BODY_RATIO: 50,

  MAX_RETEST_AGE: 3,

  BREAKOUT_BUFFER_ATR: 0.05,
  RETEST_TOLERANCE_ATR: 0.15,

  NARROW_RANGE_ATR: 0.65,
  OPPOSITE_LEVEL_DISTANCE_ATR: 0.25,

  MAX_VOLATILITY_MULTIPLIER: 2.5,

  TRADE_DURATION: "دقيقة واحدة",

  // لا تدخل CALL عند تشبع شديد.
  CALL_RSI_LIMIT: 75,
  CALL_STOCH_LIMIT: 95,

  // لا تدخل PUT عند تشبع شديد.
  PUT_RSI_LIMIT: 25,
  PUT_STOCH_LIMIT: 5
};

// ==========================================
// 4. إدارة حالة البوت
// ==========================================

const selectedMarkets = new Map();
const monitorJobs = new Map();
const checkingChats = new Set();

const sentSignalKeys = new Set();
const candleCache = new Map();

function addToLimitedSet(set, value, max = 3000) {
  set.add(value);

  while (set.size > max) {
    set.delete(set.values().next().value);
  }
}

function getSelectedMarket(chatId) {
  return selectedMarkets.get(String(chatId)) || "GOLD";
}

function setSelectedMarket(chatId, marketKey) {
  selectedMarkets.set(String(chatId), marketKey);
}

function round(value, digits = 5) {
  if (value === null || value === undefined ||
      !Number.isFinite(Number(value))) {
    return "غير متاح";
  }

  return Number(value).toFixed(digits);
}

function average(values) {
  return values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : 0;
}

// ==========================================
// 5. المؤشرات الفنية
// ==========================================

function calculateEMA(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let ema = average(values.slice(0, period));

  for (let i = period; i < values.length; i++) {
    ema =
      values[i] * multiplier +
      ema * (1 - multiplier);
  }

  return ema;
}

function calculateRSI(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    avgGain =
      (avgGain * (period - 1) + Math.max(change, 0)) /
      period;

    avgLoss =
      (avgLoss * (period - 1) + Math.max(-change, 0)) /
      period;
  }

  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;

  const rs = avgGain / avgLoss;

  return 100 - 100 / (1 + rs);
}

function calculateATR(candles, period = 14) {
  if (candles.length < period + 1) return null;

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }

  return average(ranges.slice(-period));
}

function calculateADX(candles, period = 14) {
  if (candles.length < period * 2 + 1) {
    return {
      adx: null,
      plusDI: null,
      minusDI: null
    };
  }

  const tr = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const upMove = current.high - previous.high;
    const downMove = previous.low - current.low;

    tr.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));

    plusDM.push(
      upMove > downMove && upMove > 0 ? upMove : 0
    );

    minusDM.push(
      downMove > upMove && downMove > 0 ? downMove : 0
    );
  }

  let smoothedTR = tr
    .slice(0, period)
    .reduce((a, b) => a + b, 0);

  let smoothedPlus = plusDM
    .slice(0, period)
    .reduce((a, b) => a + b, 0);

  let smoothedMinus = minusDM
    .slice(0, period)
    .reduce((a, b) => a + b, 0);

  const dxValues = [];

  for (let i = period - 1; i < tr.length; i++) {
    if (i >= period) {
      smoothedTR =
        smoothedTR - smoothedTR / period + tr[i];

      smoothedPlus =
        smoothedPlus - smoothedPlus / period + plusDM[i];

      smoothedMinus =
        smoothedMinus - smoothedMinus / period + minusDM[i];
    }

    const plusDI = smoothedTR
      ? 100 * smoothedPlus / smoothedTR
      : 0;

    const minusDI = smoothedTR
      ? 100 * smoothedMinus / smoothedTR
      : 0;

    const total = plusDI + minusDI;

    dxValues.push(
      total
        ? 100 * Math.abs(plusDI - minusDI) / total
        : 0
    );
  }

  if (dxValues.length < period) {
    return {
      adx: null,
      plusDI: null,
      minusDI: null
    };
  }

  let adx = average(dxValues.slice(0, period));

  for (let i = period; i < dxValues.length; i++) {
    adx =
      (adx * (period - 1) + dxValues[i]) / period;
  }

  return {
    adx,
    plusDI: smoothedTR
      ? 100 * smoothedPlus / smoothedTR
      : 0,
    minusDI: smoothedTR
      ? 100 * smoothedMinus / smoothedTR
      : 0
  };
}

function calculateStochastic(candles, period = 14) {
  if (candles.length < period + 3) {
    return { k: null, d: null };
  }

  const kValues = [];

  for (let i = candles.length - 3; i < candles.length; i++) {
    const window = candles.slice(
      i - period + 1,
      i + 1
    );

    const highest = Math.max(...window.map(c => c.high));
    const lowest = Math.min(...window.map(c => c.low));

    const k = highest === lowest
      ? 50
      : 100 * (candles[i].close - lowest) /
        (highest - lowest);

    kValues.push(k);
  }

  return {
    k: kValues[2],
    d: average(kValues)
  };
}

function calculateBollinger(candles, period = 20) {
  if (candles.length < period) return null;

  const closes = candles
    .slice(-period)
    .map(c => c.close);

  const middle = average(closes);

  const variance = average(
    closes.map(v => (v - middle) ** 2)
  );

  const deviation = Math.sqrt(variance);

  return {
    upper: middle + 2 * deviation,
    middle,
    lower: middle - 2 * deviation,
    width: middle
      ? 400 * deviation / middle
      : 0
  };
}

// ==========================================
// 6. الدعم والمقاومة
// ==========================================

function getPivotLevels(candles) {
  const levels = [];

  const left = 2;
  const right = 2;

  for (
    let i = left;
    i < candles.length - right;
    i++
  ) {
    const current = candles[i];

    const previous = candles.slice(i - left, i);
    const next = candles.slice(i + 1, i + right + 1);

    const isHigh =
      current.high >
        Math.max(...previous.map(c => c.high)) &&
      current.high >=
        Math.max(...next.map(c => c.high));

    const isLow =
      current.low <
        Math.min(...previous.map(c => c.low)) &&
      current.low <=
        Math.min(...next.map(c => c.low));

    if (isHigh) {
      levels.push({
        type: "RESISTANCE",
        price: current.high,
        confirmedAt: i + right
      });
    }

    if (isLow) {
      levels.push({
        type: "SUPPORT",
        price: current.low,
        confirmedAt: i + right
      });
    }
  }

  return levels;
}

function calculateSupportResistance(candles) {
  const price = candles[candles.length - 1].close;
  const levels = getPivotLevels(candles);

  const supports = levels
    .filter(l =>
      l.type === "SUPPORT" &&
      l.price < price
    )
    .sort((a, b) => b.price - a.price);

  const resistances = levels
    .filter(l =>
      l.type === "RESISTANCE" &&
      l.price > price
    )
    .sort((a, b) => a.price - b.price);

  return {
    support: supports[0]?.price ?? null,
    resistance: resistances[0]?.price ?? null,
    levels
  };
}

// ==========================================
// 7. شمعة إعادة الاختبار
// ==========================================

function checkRetestCandle(candle, direction, atr) {
  const body = Math.abs(candle.close - candle.open);
  const range = candle.high - candle.low;

  const bodyRatio = range > 0
    ? body / range * 100
    : 0;

  const validDirection = direction === "CALL"
    ? candle.close > candle.open
    : candle.close < candle.open;

  return {
    validDirection,
    body,
    bodyRatio,

    validBody:
      body >= atr * CONFIG.MIN_RETEST_BODY_ATR,

    validRatio:
      bodyRatio >= CONFIG.MIN_RETEST_BODY_RATIO
  };
}

// ==========================================
// 8. كاشف الاختراق وإعادة الاختبار
// ==========================================

function detectBreakoutRetest(candles, atr) {
  const latestIndex = candles.length - 1;
  const latest = candles[latestIndex];

  const levels = getPivotLevels(candles);

  const empty = {
    direction: null,
    detectedDirection: null,
    status: "NO_SETUP",
    level: null,
    levelType: null,
    breakoutTime: null,
    retestTime: latest.datetime,
    age: null,
    distance: null,
    maxDistance: atr * CONFIG.MAX_ENTRY_DISTANCE_ATR,

    checks: {
      breakout: false,
      retestTouch: false,
      heldBeyondLevel: false,
      candleDirection: false,
      candleBody: false,
      candleRatio: false,
      entryDistance: false,
      age: false
    },

    candleCheck: null,
    key: null,
    reason: "لم يتم العثور على اختراق حديث"
  };

  const candidates = [];

  const firstIndex = Math.max(
    10,
    latestIndex - CONFIG.MAX_RETEST_AGE
  );

  for (
    let breakoutIndex = firstIndex;
    breakoutIndex < latestIndex;
    breakoutIndex++
  ) {
    const breakout = candles[breakoutIndex];
    const previous = candles[breakoutIndex - 1];

    const knownLevels = levels.filter(
      l => l.confirmedAt < breakoutIndex
    );

    for (const level of knownLevels) {
      const buffer =
        atr * CONFIG.BREAKOUT_BUFFER_ATR;

      const tolerance =
        atr * CONFIG.RETEST_TOLERANCE_ATR;

      let direction;
      let levelType;
      let brokeLevel;

      if (level.type === "RESISTANCE") {
        direction = "CALL";
        levelType = "مقاومة سابقة تم اختراقها";

        brokeLevel =
          previous.close <= level.price + buffer &&
          breakout.close > level.price + buffer;
      } else {
        direction = "PUT";
        levelType = "دعم سابق تم كسره";

        brokeLevel =
          previous.close >= level.price - buffer &&
          breakout.close < level.price - buffer;
      }

      if (!brokeLevel) continue;

      const age = latestIndex - breakoutIndex;

      let failedBreakout = false;
      let retestTouch = false;
      let failureTime = null;
      let touchTime = null;

      for (
        let j = breakoutIndex + 1;
        j <= latestIndex;
        j++
      ) {
        const candle = candles[j];

        if (direction === "CALL") {
          if (candle.close < level.price - buffer) {
            failedBreakout = true;
            failureTime = candle.datetime;
            break;
          }

          const touched =
            candle.low <= level.price + tolerance &&
            candle.high >= level.price - tolerance;

          if (touched && !retestTouch) {
            retestTouch = true;
            touchTime = candle.datetime;
          }
        } else {
          if (candle.close > level.price + buffer) {
            failedBreakout = true;
            failureTime = candle.datetime;
            break;
          }

          const touched =
            candle.high >= level.price - tolerance &&
            candle.low <= level.price + tolerance;

          if (touched && !retestTouch) {
            retestTouch = true;
            touchTime = candle.datetime;
          }
        }
      }

      const heldBeyondLevel = direction === "CALL"
        ? latest.close > level.price
        : latest.close < level.price;

      const candleCheck = checkRetestCandle(
        latest,
        direction,
        atr
      );

      const distance = Math.abs(
        latest.close - level.price
      );

      const maxDistance =
        atr * CONFIG.MAX_ENTRY_DISTANCE_ATR;

      const checks = {
        breakout: true,
        retestTouch,
        heldBeyondLevel,
        candleDirection: candleCheck.validDirection,
        candleBody: candleCheck.validBody,
        candleRatio: candleCheck.validRatio,
        entryDistance: distance <= maxDistance,
        age:
          age >= 1 &&
          age <= CONFIG.MAX_RETEST_AGE
      };

      let status;
      let reason;

      if (failedBreakout || !heldBeyondLevel) {
        status = "FAILED_BREAKOUT";
        reason = "فشل الاختراق وعاد السعر خلف المستوى";
      } else if (!retestTouch) {
        status = "WAITING_FOR_RETEST";
        reason = "اختراق مؤكد؛ ننتظر ملامسة المستوى";
      } else if (!checks.entryDistance) {
        status = "CANCELLED_DISTANCE";
        reason =
          `السعر ابتعد عن المستوى. المسافة ${round(distance, 6)}، والحد ${round(maxDistance, 6)}`;
      } else if (
        checks.candleDirection &&
        checks.candleBody &&
        checks.candleRatio &&
        checks.age
      ) {
        status = "VALID_RETEST";
        reason = "إعادة الاختبار مستوفية لشروط الدخول";
      } else {
        status = "RETEST_IN_PROGRESS";
        reason = "الاختبار ناجح جزئياً وننتظر تأكيد الشمعة";
      }

      const key =
        `${direction}:${level.price}:${breakout.datetime}`;

      candidates.push({
        direction:
          status === "VALID_RETEST"
            ? direction
            : null,

        detectedDirection: direction,
        status,
        level: level.price,
        levelType,
        breakoutTime: breakout.datetime,
        retestTime: touchTime || latest.datetime,
        age,
        distance,
        maxDistance,
        checks,
        candleCheck,
        key,
        failureTime,
        reason
      });
    }
  }

  if (!candidates.length) return empty;

  candidates.sort((a, b) => {
    if (a.age !== b.age) {
      return a.age - b.age;
    }

    return a.distance - b.distance;
  });

  return candidates[0];
}

// ==========================================
// 9. حساب المؤشرات
// ==========================================

function calculateIndicators(candles) {
  const closes = candles.map(c => c.close);
  const adxData = calculateADX(candles);

  return {
    price: closes[closes.length - 1],

    ema9: calculateEMA(closes, 9),
    ema21: calculateEMA(closes, 21),
    ema50: calculateEMA(closes, 50),
    ema200: calculateEMA(closes, 200),

    rsi: calculateRSI(closes),

    adx: adxData.adx,
    plusDI: adxData.plusDI,
    minusDI: adxData.minusDI,

    stochastic: calculateStochastic(candles),
    bollinger: calculateBollinger(candles),
    atr: calculateATR(candles)
  };
}

// ==========================================
// 10. التقييم الفني المستقل عن الدخول
// ==========================================

function calculateSignalScore(direction, indicators, setup) {
  const bullish = direction === "CALL";
  const i = indicators;

  let score = 0;

  // EMA 9 / EMA 21
  if (
    bullish
      ? i.ema9 > i.ema21
      : i.ema9 < i.ema21
  ) {
    score += 15;
  }

  // EMA 21 / EMA 50
  if (
    bullish
      ? i.ema21 > i.ema50
      : i.ema21 < i.ema50
  ) {
    score += 10;
  }

  // الاتجاه المتوسط
  if (
    bullish
      ? i.ema50 > i.ema200
      : i.ema50 < i.ema200
  ) {
    score += 10;
  }

  // RSI
  if (
    bullish
      ? i.rsi >= 50 && i.rsi < 70
      : i.rsi <= 50 && i.rsi > 30
  ) {
    score += 10;
  }

  // ADX
  if (i.adx >= 20) {
    score += 10;
  } else if (i.adx >= CONFIG.MIN_ADX) {
    score += 6;
  }

  // DI
  if (
    bullish
      ? i.plusDI > i.minusDI
      : i.minusDI > i.plusDI
  ) {
    score += 10;
  }

  // Stochastic
  if (
    bullish
      ? i.stochastic.k > i.stochastic.d
      : i.stochastic.k < i.stochastic.d
  ) {
    score += 5;
  }

  if (setup?.candleCheck?.validDirection) score += 10;
  if (setup?.candleCheck?.validBody) score += 8;
  if (setup?.candleCheck?.validRatio) score += 5;

  if (
    setup?.checks?.breakout &&
    setup?.checks?.retestTouch
  ) {
    score += 7;
  }

  return Math.min(100, score);
}

// ==========================================
// 11. جلب البيانات مع التخزين المؤقت
// ==========================================

async function getCandles(marketKey) {
  const market = MARKETS[marketKey];

  if (!market) {
    throw new Error("السوق غير معروف");
  }

  const cached = candleCache.get(marketKey);

  if (
    cached &&
    Date.now() - cached.time < CONFIG.CACHE_TIME
  ) {
    return cached.candles;
  }

  const response = await axios.get(
    `${API_URL}/time_series`,
    {
      params: {
        symbol: market.symbol,
        interval: CONFIG.INTERVAL,
        outputsize: CONFIG.OUTPUT_SIZE,
        apikey: TWELVE_DATA_API_KEY,
        timezone: "UTC"
      },
      timeout: 20000
    }
  );

  if (
    response.data.status === "error" ||
    !Array.isArray(response.data.values)
  ) {
    throw new Error(
      response.data.message || "لم تصل بيانات السوق"
    );
  }

  const candles = response.data.values
    .map(item => ({
      datetime: item.datetime,
      open: Number(item.open),
      high: Number(item.high),
      low: Number(item.low),
      close: Number(item.close)
    }))
    .filter(c =>
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close)
    )
    .reverse();

  // حذف الشمعة غير المكتملة.
  candles.pop();

  if (candles.length < 220) {
    throw new Error(
      `الشموع المكتملة غير كافية: ${candles.length}`
    );
  }

  candleCache.set(marketKey, {
    time: Date.now(),
    candles
  });

  return candles;
}

// ==========================================
// 12. تحليل السوق
// ==========================================

function analyzeMarket(marketKey, candles) {
  const indicators = calculateIndicators(candles);

  if (
    !indicators.ema200 ||
    indicators.rsi === null ||
    indicators.adx === null ||
    !indicators.atr ||
    indicators.stochastic.k === null
  ) {
    throw new Error("المؤشرات الفنية غير مكتملة");
  }

  const structure = calculateSupportResistance(candles);

  const setup = detectBreakoutRetest(
    candles,
    indicators.atr
  );

  const latest = candles[candles.length - 1];

  const previousCandles = candles.slice(-16, -1);

  const averageTR = average(
    previousCandles.map(c => c.high - c.low)
  );

  const latestTR = latest.high - latest.low;

  const volatilityBlocked =
    averageTR > 0 &&
    latestTR >=
      averageTR * CONFIG.MAX_VOLATILITY_MULTIPLIER;

  const rangeWidth =
    structure.support !== null &&
    structure.resistance !== null
      ? structure.resistance - structure.support
      : null;

  const narrowRange =
    rangeWidth !== null &&
    rangeWidth <=
      indicators.atr * CONFIG.NARROW_RANGE_ATR;

  // تقييم الاتجاه حتى لو لم تكتمل نقطة الدخول.
  const detectedDirection = setup.detectedDirection;

  const callScore = calculateSignalScore(
    "CALL",
    indicators,
    detectedDirection === "CALL" ? setup : null
  );

  const putScore = calculateSignalScore(
    "PUT",
    indicators,
    detectedDirection === "PUT" ? setup : null
  );

  const blocks = [];

  if (indicators.adx < CONFIG.MIN_ADX) {
    blocks.push("قوة الاتجاه ADX أقل من الحد الأدنى");
  }

  if (narrowRange) {
    blocks.push("النطاق السعري ضيق مقارنة بالتذبذب");
  }

  if (volatilityBlocked) {
    blocks.push("تقلب الشمعة مرتفع بصورة غير طبيعية");
  }

  if (setup.status !== "VALID_RETEST") {
    blocks.push(setup.reason);
  }

  let callBlocked = false;
  let putBlocked = false;

  if (
    indicators.rsi >= CONFIG.CALL_RSI_LIMIT ||
    indicators.stochastic.k >= CONFIG.CALL_STOCH_LIMIT
  ) {
    callBlocked = true;
  }

  if (
    indicators.rsi <= CONFIG.PUT_RSI_LIMIT ||
    indicators.stochastic.k <= CONFIG.PUT_STOCH_LIMIT
  ) {
    putBlocked = true;
  }

  if (setup.detectedDirection === "CALL" && callBlocked) {
    blocks.push("تشبع شرائي مرتفع");
  }

  if (setup.detectedDirection === "PUT" && putBlocked) {
    blocks.push("تشبع بيعي مرتفع");
  }

  // الحماية من الدخول أمام مقاومة أو دعم قريب.
  let oppositeLevelBlocked = false;

  if (
    setup.detectedDirection === "CALL" &&
    structure.resistance !== null &&
    structure.resistance - indicators.price <
      indicators.atr * CONFIG.OPPOSITE_LEVEL_DISTANCE_ATR
  ) {
    oppositeLevelBlocked = true;
    blocks.push("مقاومة قريبة من نقطة الدخول");
  }

  if (
    setup.detectedDirection === "PUT" &&
    structure.support !== null &&
    indicators.price - structure.support <
      indicators.atr * CONFIG.OPPOSITE_LEVEL_DISTANCE_ATR
  ) {
    oppositeLevelBlocked = true;
    blocks.push("دعم قريب من نقطة الدخول");
  }

  let direction = null;
  let selectedScore = 0;

  if (setup.direction === "CALL") {
    selectedScore = callScore;

    if (
      callScore >= CONFIG.MIN_SIGNAL_SCORE &&
      indicators.adx >= CONFIG.MIN_ADX &&
      !narrowRange &&
      !volatilityBlocked &&
      !callBlocked &&
      !oppositeLevelBlocked
    ) {
      direction = "CALL";
    }
  }

  if (setup.direction === "PUT") {
    selectedScore = putScore;

    if (
      putScore >= CONFIG.MIN_SIGNAL_SCORE &&
      indicators.adx >= CONFIG.MIN_ADX &&
      !narrowRange &&
      !volatilityBlocked &&
      !putBlocked &&
      !oppositeLevelBlocked
    ) {
      direction = "PUT";
    }
  }

  if (
    setup.direction &&
    Math.abs(callScore - putScore) < 5
  ) {
    direction = null;
    blocks.push("الفرق بين الاتجاهين غير كافٍ");
  }

  if (
    setup.direction &&
    selectedScore < CONFIG.MIN_SIGNAL_SCORE
  ) {
    blocks.push(
      `درجة الإشارة ${selectedScore} أقل من الحد ${CONFIG.MIN_SIGNAL_SCORE}`
    );
  }

  return {
    market: MARKETS[marketKey],
    marketKey,
    indicators,
    structure,
    setup,
    callScore,
    putScore,
    selectedScore,
    direction,
    blocks,
    narrowRange,
    volatilityBlocked,
    oppositeLevelBlocked
  };
}

// ==========================================
// 13. بناء التقرير
// ==========================================

function checkLabel(value) {
  return value ? "✅ ناجح" : "❌ فاشل";
}

function getSetupStatusArabic(status) {
  const labels = {
    NO_SETUP: "لا يوجد اختراق حديث",
    WAITING_FOR_RETEST: "انتظار إعادة الاختبار",
    RETEST_IN_PROGRESS: "إعادة الاختبار قيد التحقق",
    VALID_RETEST: "إعادة اختبار مستوفية للشروط",
    FAILED_BREAKOUT: "اختراق فاشل",
    CANCELLED_DISTANCE: "السعر ابتعد عن المستوى"
  };

  return labels[status] || "غير محدد";
}

function buildReport(result) {
  const i = result.indicators;
  const s = result.structure;
  const setup = result.setup;
  const c = setup.checks;

  const status = result.direction
    ? result.direction === "CALL"
      ? "شراء CALL"
      : "بيع PUT"
    : "لا توجد إشارة";

  const lines = [
    "📊 SMART IQ SIGNALS 30",
    "",
    `السوق: ${result.market.name}`,
    `الرمز: ${result.market.symbol}`,
    `السعر: ${round(i.price, 5)}`,
    "",
    "📈 المؤشرات الفنية",
    `EMA 9: ${round(i.ema9, 5)}`,
    `EMA 21: ${round(i.ema21, 5)}`,
    `EMA 50: ${round(i.ema50, 5)}`,
    `EMA 200: ${round(i.ema200, 5)}`,
    `RSI 14: ${round(i.rsi, 2)}`,
    `ADX 14: ${round(i.adx, 2)}`,
    `+DI: ${round(i.plusDI, 2)}`,
    `-DI: ${round(i.minusDI, 2)}`,
    `Stochastic K: ${round(i.stochastic.k, 2)}`,
    `Stochastic D: ${round(i.stochastic.d, 2)}`,
    `ATR 14: ${round(i.atr, 6)}`,
    "",
    "📍 الدعم والمقاومة",
    `الدعم: ${round(s.support, 5)}`,
    `المقاومة: ${round(s.resistance, 5)}`,
    "",
    "🔎 الاختراق وإعادة الاختبار",
    `الحالة: ${getSetupStatusArabic(setup.status)}`,
    `التفصيل: ${setup.reason}`,
    `الاتجاه المرصود: ${setup.detectedDirection || "غير محدد"}`,
    `المستوى: ${round(setup.level, 5)}`,
    `نوع المستوى: ${setup.levelType || "غير محدد"}`,
    `وقت الاختراق: ${setup.breakoutTime || "غير متاح"}`,
    `وقت إعادة الاختبار: ${setup.retestTime || "غير متاح"}`,
    `عمر الاختراق: ${setup.age ?? "غير متاح"}`,
    `مسافة الدخول: ${round(setup.distance, 6)}`,
    `أقصى مسافة: ${round(setup.maxDistance, 6)}`,
    "",
    "🧪 فحص شروط الدخول",
    `تأكيد الاختراق: ${checkLabel(c.breakout)}`,
    `ملامسة المستوى: ${checkLabel(c.retestTouch)}`,
    `الثبات: ${checkLabel(c.heldBeyondLevel)}`,
    `اتجاه الشمعة: ${checkLabel(c.candleDirection)}`,
    `قوة الجسم: ${checkLabel(c.candleBody)}`,
    `نسبة الجسم: ${checkLabel(c.candleRatio)}`,
    `المسافة: ${checkLabel(c.entryDistance)}`,
    `عمر الاختراق: ${checkLabel(c.age)}`
  ];

  if (setup.candleCheck) {
    lines.push(
      `حجم جسم الشمعة: ${round(setup.candleCheck.body, 6)}`,
      `نسبة الجسم: ${round(setup.candleCheck.bodyRatio, 2)}%`
    );
  }

  lines.push(
    "",
    "📊 التقييم الفني المستقل",
    `درجة CALL: ${result.callScore}/100`,
    `درجة PUT: ${result.putScore}/100`,
    `درجة الاتجاه المرصود: ${setup.detectedDirection === "CALL"
      ? result.callScore
      : setup.detectedDirection === "PUT"
        ? result.putScore
        : Math.max(result.callScore, result.putScore)
    }/100`,
    "",
    `📢 النتيجة: ${status}`
  );

  if (result.direction) {
    lines.push(
      "",
      `⏱ مدة الصفقة المقترحة: ${CONFIG.TRADE_DURATION}`,
      "⚠️ إشارة تحليلية وليست تنفيذاً لصفقة."
    );
  }

  if (result.blocks.length) {
    lines.push("", "⛔ أسباب منع الإشارة:");

    result.blocks.forEach(reason => {
      lines.push(`• ${reason}`);
    });
  }

  lines.push(
    "",
    "المصدر: Twelve Data",
    "فاصل البيانات: دقيقة واحدة",
    "ملاحظة: لا تمثل نتيجة التحليل ضماناً للربح."
  );

  return lines.join("\n");
}

// ==========================================
// 14. إرسال تحليل سوق واحد
// ==========================================

async function sendAnalysis(chatId, marketKey) {
  try {
    const candles = await getCandles(marketKey);

    const result = analyzeMarket(
      marketKey,
      candles
    );

    await bot.sendMessage(
      chatId,
      buildReport(result)
    );

    return result;
  } catch (error) {
    console.error(
      `Analysis error ${marketKey}:`,
      error.message
    );

    await bot.sendMessage(
      chatId,
      `تعذر تحليل ${MARKETS[marketKey].name}.\nالسبب: ${error.message}`
    );

    return null;
  }
}

// ==========================================
// 15. إرسال إشارة جديدة
// ==========================================

async function sendSignal(chatId, result) {
  const setupKey = result.setup.key;

  if (!setupKey || sentSignalKeys.has(setupKey)) {
    return false;
  }

  // منع تكرار الإشارة نفسها.
  addToLimitedSet(sentSignalKeys, setupKey);

  const i = result.indicators;

  const message = [
    "🚨 إشارة جديدة من SMART IQ SIGNALS 30",
    "",
    `السوق: ${result.market.name}`,
    `الرمز: ${result.market.symbol}`,
    `الاتجاه: ${result.direction}`,
    `السعر: ${round(i.price, 5)}`,
    `مستوى إعادة الاختبار: ${round(result.setup.level, 5)}`,
    `درجة الإشارة: ${result.selectedScore}/100`,
    `ADX: ${round(i.adx, 2)}`,
    `RSI: ${round(i.rsi, 2)}`,
    `مدة الصفقة المقترحة: ${CONFIG.TRADE_DURATION}`,
    "",
    "تم اجتياز شروط التحليل.",
    "⚠️ الإشارة ليست ضماناً للربح ولا تنفذ صفقة تلقائياً."
  ].join("\n");

  try {
    await bot.sendMessage(chatId, message);
    return true;
  } catch (error) {
    console.error("Signal sending error:", error.message);
    return false;
  }
}

// ==========================================
// 16. دورة مراقبة الأسواق الخمسة
// ==========================================

async function monitorAllMarkets(chatId) {
  const chatKey = String(chatId);

  if (checkingChats.has(chatKey)) return;

  checkingChats.add(chatKey);

  try {
    let signalCount = 0;

    // تحليل كل سوق بصورة مستقلة.
    for (const marketKey of MARKET_KEYS) {
      const job = monitorJobs.get(chatKey);

      if (!job || !job.active) break;

      try {
        const candles = await getCandles(marketKey);

        const result = analyzeMarket(
          marketKey,
          candles
        );

        console.log(
          `${marketKey}: CALL=${result.callScore}, PUT=${result.putScore}, SIGNAL=${result.direction || "NONE"}`
        );

        if (result.direction) {
          const sent = await sendSignal(
            chatId,
            result
          );

          if (sent) signalCount++;
        }
      } catch (error) {
        console.error(
          `Monitor error ${marketKey}:`,
          error.message
        );
      }
    }

    if (signalCount > 0) {
      console.log(
        `Monitor cycle completed. Signals: ${signalCount}`
      );
    }
  } finally {
    checkingChats.delete(chatKey);
  }
}

// ==========================================
// 17. تشغيل المراقبة المستمرة
// ==========================================

function scheduleNextCycle(chatId) {
  const chatKey = String(chatId);
  const job = monitorJobs.get(chatKey);

  if (!job || !job.active) return;

  job.timer = setTimeout(async () => {
    if (!job.active) return;

    await monitorAllMarkets(chatId);

    scheduleNextCycle(chatId);
  }, CONFIG.MONITOR_INTERVAL);
}

async function startMonitoring(chatId) {
  const chatKey = String(chatId);

  if (monitorJobs.has(chatKey)) {
    await bot.sendMessage(
      chatId,
      "المراقبة تعمل بالفعل."
    );
    return;
  }

  const job = {
    active: true,
    timer: null
  };

  monitorJobs.set(chatKey, job);

  await bot.sendMessage(
    chatId,
    [
      "🚀 بدأت المراقبة التلقائية!",
      "",
      "سيتم تحليل الأسواق الخمسة بصورة مستقلة:",
      ...MARKET_KEYS.map(
        key => `• ${MARKETS[key].name} (${MARKETS[key].symbol})`
      ),
      "",
      "فاصل البيانات: دقيقة واحدة",
      "دورة المراقبة: كل دقيقة تقريباً",
      "",
      "سأرسل لك إشعاراً عند ظهور إشارة مستوفية للشروط.",
      "استخدم /stopmonitor لإيقاف المراقبة."
    ].join("\n")
  );

  // بدء أول دورة مباشرة.
  await monitorAllMarkets(chatId);

  scheduleNextCycle(chatId);
}

async function stopMonitoring(chatId) {
  const chatKey = String(chatId);
  const job = monitorJobs.get(chatKey);

  if (job) {
    job.active = false;

    if (job.timer) {
      clearTimeout(job.timer);
    }

    monitorJobs.delete(chatKey);
  }

  await bot.sendMessage(
    chatId,
    "⏹ تم إيقاف مراقبة الأسواق الخمسة."
  );
}

// ==========================================
// 18. أوامر تيليجرام
// ==========================================

bot.onText(/\/start/, async msg => {
  const chatId = msg.chat.id;

  const message = [
    "مرحباً بك في Smart IQ Signals 30 👋",
    "",
    "البوت جاهز لمراقبة خمسة أسواق بصورة مستقلة.",
    "",
    "📌 الأوامر:",
    "/analyze - تحليل السوق المحدد",
    "/analyzeall - تحليل الأسواق الخمسة",
    "/markets - عرض الأسواق",
    "/market GOLD - اختيار سوق",
    "/startmonitor - بدء المراقبة التلقائية",
    "/stopmonitor - إيقاف المراقبة",
    "/status - حالة البوت",
    "/myid - رقم المحادثة",
    "",
    "البوت يقدم إشارات تحليلية ولا ينفذ الصفقات."
  ].join("\n");

  await bot.sendMessage(chatId, message);
});

bot.onText(/\/myid/, async msg => {
  await bot.sendMessage(
    msg.chat.id,
    `رقم المحادثة:\n${msg.chat.id}`
  );
});

bot.onText(/\/markets/, async msg => {
  const chatId = msg.chat.id;

  const lines = MARKET_KEYS.map(key =>
    `${key} — ${MARKETS[key].name} (${MARKETS[key].symbol})`
  );

  await bot.sendMessage(
    chatId,
    [
      "📊 الأسواق المتاحة:",
      "",
      ...lines,
      "",
      `السوق المحدد: ${getSelectedMarket(chatId)}`,
      `المراقبة: ${monitorJobs.has(String(chatId)) ? "تعمل" : "متوقفة"}`
    ].join("\n")
  );
});

bot.onText(
  /\/market(?:\s+([A-Za-z0-9]+))?/,
  async (msg, match) => {
    const chatId = msg.chat.id;
    const key = match[1]?.toUpperCase();

    if (!key) {
      await bot.sendMessage(
        chatId,
        `السوق الحالي: ${getSelectedMarket(chatId)}\nاستخدم مثلاً: /market EURUSD`
      );
      return;
    }

    if (!MARKETS[key]) {
      await bot.sendMessage(
        chatId,
        "السوق غير موجود. استخدم /markets"
      );
      return;
    }

    setSelectedMarket(chatId, key);

    await bot.sendMessage(
      chatId,
      `تم اختيار السوق: ${MARKETS[key].name}\nالرمز: ${MARKETS[key].symbol}`
    );
  }
);

bot.onText(/\/analyze/, async msg => {
  const chatId = msg.chat.id;

  await sendAnalysis(
    chatId,
    getSelectedMarket(chatId)
  );
});

bot.onText(/\/analyzeall/, async msg => {
  const chatId = msg.chat.id;

  await bot.sendMessage(
    chatId,
    "🔄 جارٍ تحليل الأسواق الخمسة..."
  );

  for (const key of MARKET_KEYS) {
    await sendAnalysis(chatId, key);
  }
});

bot.onText(/\/startmonitor/, async msg => {
  await startMonitoring(msg.chat.id);
});

bot.onText(/\/stopmonitor/, async msg => {
  await stopMonitoring(msg.chat.id);
});

bot.onText(/\/status/, async msg => {
  const chatId = msg.chat.id;

  await bot.sendMessage(
    chatId,
    [
      "📊 SMART IQ SIGNALS 30",
      "",
      "حالة البوت: يعمل",
      `حالة المراقبة: ${monitorJobs.has(String(chatId)) ? "تعمل" : "متوقفة"}`,
      "عدد الأسواق: 5",
      "الأسواق: الذهب، اليورو، الجنيه، الين، سولانا",
      "فاصل البيانات: دقيقة واحدة",
      `مدة الصفقة المقترحة: ${CONFIG.TRADE_DURATION}`,
      `الحد الأدنى للتقييم: ${CONFIG.MIN_SIGNAL_SCORE}/100`,
      `الحد الأدنى ADX: ${CONFIG.MIN_ADX}`
    ].join("\n")
  );
});

// ==========================================
// 19. معالجة الأخطاء
// ==========================================

bot.on("polling_error", error => {
  console.error(
    "Telegram polling error:",
    error.message
  );
});

bot.on("error", error => {
  console.error(
    "Telegram bot error:",
    error.message
  );
});

process.on("unhandledRejection", error => {
  console.error("Unhandled rejection:", error);
});

process.on("uncaughtException", error => {
  console.error("Uncaught exception:", error);
});

// ==========================================
// 20. خادم Render
// ==========================================

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/plain"
  });

  res.end(
    "Smart IQ Signals 30 is running. Five-market monitoring enabled."
  );
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `Smart IQ Signals 30 running on port ${PORT}`
  );

  console.log(
    "Markets:",
    MARKET_KEYS.join(", ")
  );
});
