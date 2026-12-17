
require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const http = require("http");

const BOT_TOKEN = process.env.BOT_TOKEN;
const TWELVE_DATA_API_KEY = process.env.TWELVE_DATA_API_KEY;
const PORT = process.env.PORT || 10000;
const API_URL = "https://api.twelvedata.com";

if (!BOT_TOKEN || !TWELVE_DATA_API_KEY) {
  console.error("Missing BOT_TOKEN or TWELVE_DATA_API_KEY");
  process.exit(1);
}

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

const MARKETS = {
  GOLD: { name: "الذهب", symbol: "XAU/USD" },
  EURUSD: { name: "اليورو/الدولار", symbol: "EUR/USD" },
  GBPUSD: { name: "الجنيه/الدولار", symbol: "GBP/USD" },
  USDJPY: { name: "الدولار/الين", symbol: "USD/JPY" },
  SOL: { name: "سولانا", symbol: "SOL/USD" }
};

let selectedMarket = "GOLD";
let monitorInterval = null;
let isChecking = false;

const MIN_ADX = 16;
const MIN_SIGNAL_SCORE = 65;
const MIN_SCORE_DIFFERENCE = 5;

const MAX_ENTRY_DISTANCE_ATR = 0.5;
const MIN_RETEST_BODY_ATR = 0.2;
const MIN_RETEST_BODY_RATIO = 50;
const MAX_RETEST_AGE = 3;

const MONITOR_INTERVAL = 60000;
const TRADE_DURATION = "دقيقة واحدة";

const missedBreakoutKeys = new Set();
const waitingForFreshBreakout = new Set();
const sentSignalKeys = new Set();

function addToLimitedSet(set, value, max = 1000) {
  set.add(value);
  while (set.size > max) {
    set.delete(set.values().next().value);
  }
}

function round(value, digits = 5) {
  return Number(value).toFixed(digits);
}

function average(values) {
  return values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : 0;
}

function calculateEMA(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let ema = average(values.slice(0, period));

  for (let i = period; i < values.length; i++) {
    ema = values[i] * multiplier + ema * (1 - multiplier);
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

    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) return 100;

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
    return { adx: null, plusDI: null, minusDI: null };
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

    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }

  let smoothedTR = tr.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothedPlus = plusDM.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothedMinus = minusDM.slice(0, period).reduce((a, b) => a + b, 0);

  const dxValues = [];

  for (let i = period; i < tr.length; i++) {
    if (i > period) {
      smoothedTR = smoothedTR - smoothedTR / period + tr[i];
      smoothedPlus = smoothedPlus - smoothedPlus / period + plusDM[i];
      smoothedMinus = smoothedMinus - smoothedMinus / period + minusDM[i];
    }

    const plusDI = smoothedTR ? 100 * smoothedPlus / smoothedTR : 0;
    const minusDI = smoothedTR ? 100 * smoothedMinus / smoothedTR : 0;
    const total = plusDI + minusDI;

    dxValues.push(
      total ? 100 * Math.abs(plusDI - minusDI) / total : 0
    );
  }

  if (dxValues.length < period) {
    return { adx: null, plusDI: null, minusDI: null };
  }

  let adx = average(dxValues.slice(0, period));

  for (let i = period; i < dxValues.length; i++) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
  }

  return {
    adx,
    plusDI: smoothedTR ? 100 * smoothedPlus / smoothedTR : 0,
    minusDI: smoothedTR ? 100 * smoothedMinus / smoothedTR : 0
  };
}

function calculateStochastic(candles, period = 14) {
  if (candles.length < period + 3) {
    return { k: null, d: null };
  }

  const kValues = [];

  for (let i = candles.length - 3; i < candles.length; i++) {
    const window = candles.slice(i - period + 1, i + 1);
    const highest = Math.max(...window.map(c => c.high));
    const lowest = Math.min(...window.map(c => c.low));

    const k = highest === lowest
      ? 50
      : 100 * (candles[i].close - lowest) / (highest - lowest);

    kValues.push(k);
  }

  return {
    k: kValues[kValues.length - 1],
    d: average(kValues)
  };
}

function calculateBollinger(candles, period = 20) {
  if (candles.length < period) return null;

  const closes = candles.slice(-period).map(c => c.close);
  const middle = average(closes);
  const variance = average(closes.map(v => (v - middle) ** 2));
  const deviation = Math.sqrt(variance);

  return {
    upper: middle + 2 * deviation,
    middle,
    lower: middle - 2 * deviation,
    width: middle ? 400 * deviation / middle : 0
  };
}

function getPivotLevels(candles) {
  const levels = [];
  const left = 2;
  const right = 2;

  for (let i = left; i < candles.length - right; i++) {
    const current = candles[i];

    const previous = candles.slice(i - left, i);
    const next = candles.slice(i + 1, i + right + 1);

    const isHigh =
      current.high > Math.max(...previous.map(c => c.high)) &&
      current.high >= Math.max(...next.map(c => c.high));

    const isLow =
      current.low < Math.min(...previous.map(c => c.low)) &&
      current.low <= Math.min(...next.map(c => c.low));

    if (isHigh) {
      levels.push({
        type: "RESISTANCE",
        price: current.high,
        confirmedAt: i + right,
        pivotAt: i
      });
    }

    if (isLow) {
      levels.push({
        type: "SUPPORT",
        price: current.low,
        confirmedAt: i + right,
        pivotAt: i
      });
    }
  }

  return levels;
}

function calculateSupportResistance(candles) {
  const price = candles[candles.length - 1].close;
  const levels = getPivotLevels(candles);

  const supports = levels
    .filter(l => l.type === "SUPPORT" && l.price < price)
    .sort((a, b) => b.price - a.price);

  const resistances = levels
    .filter(l => l.type === "RESISTANCE" && l.price > price)
    .sort((a, b) => a.price - b.price);

  return {
    support: supports[0]?.price ?? null,
    resistance: resistances[0]?.price ?? null,
    levels
  };
}

function checkRetestCandle(candle, direction, atr) {
  const body = Math.abs(candle.close - candle.open);
  const range = candle.high - candle.low;
  const bodyRatio = range > 0 ? body / range * 100 : 0;

  const correctDirection = direction === "CALL"
    ? candle.close > candle.open
    : candle.close < candle.open;

  return {
    validDirection: correctDirection,
    body,
    bodyRatio,
    validBody: body >= atr * MIN_RETEST_BODY_ATR,
    validRatio: bodyRatio >= MIN_RETEST_BODY_RATIO
  };
}

/*
 * كاشف الاختراق وإعادة الاختبار:
 * - يتأكد من الاختراق.
 * - يراجع الشموع التالية للاختراق الفاشل.
 * - يتحقق من ملامسة المستوى والثبات.
 * - يلغي المحاولة إذا ابتعد السعر أكثر من الحد المسموح.
 * - لا يعيد استخدام محاولة سبق إلغاؤها.
 */

function detectBreakoutRetest(candles, atr, marketKey) {
  const latestIndex = candles.length - 1;
  const latest = candles[latestIndex];
  const levels = getPivotLevels(candles);

  const emptyChecks = {
    breakout: false,
    retestTouch: false,
    heldBeyondLevel: false,
    candleDirection: false,
    candleBody: false,
    candleRatio: false,
    entryDistance: false,
    age: false
  };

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
    maxDistance: atr ? atr * MAX_ENTRY_DISTANCE_ATR : 0,
    candleCheck: null,
    checks: { ...emptyChecks },
    reason: "لم يتم العثور على اختراق مؤكد حديث",
    key: null
  };

  if (!atr || candles.length < 30) return empty;

  const candidates = [];
  const firstIndex = Math.max(10, latestIndex - MAX_RETEST_AGE);

  for (
    let breakoutIndex = firstIndex;
    breakoutIndex < latestIndex;
    breakoutIndex++
  ) {
    const breakout = candles[breakoutIndex];
    const previous = candles[breakoutIndex - 1];

    const knownLevels = levels.filter(
      level => level.confirmedAt < breakoutIndex
    );

    for (const level of knownLevels) {
      const buffer = atr * 0.05;
      const touchTolerance = atr * 0.15;

      let direction;
      let levelType;
      let brokeLevel;

      if (level.type === "RESISTANCE") {
        direction = "CALL";
        levelType = "المقاومة السابقة التي تم اختراقها";

        brokeLevel =
          previous.close <= level.price + buffer &&
          breakout.close > level.price + buffer;
      } else {
        direction = "PUT";
        levelType = "الدعم السابق الذي تم كسره";

        brokeLevel =
          previous.close >= level.price - buffer &&
          breakout.close < level.price - buffer;
      }

      if (!brokeLevel) continue;

      const age = latestIndex - breakoutIndex;
      const key =
        `${marketKey}:${direction}:${level.price}:${breakout.datetime}`;

      // تجاهل أي محاولة سبق إلغاؤها أو استهلاكها.
      if (missedBreakoutKeys.has(key)) continue;

      let failedBreakout = false;
      let retestTouch = false;
      let failureTime = null;
      let touchTime = null;

      // مراجعة كل الشموع بعد الاختراق حتى الشمعة الأخيرة.
      for (
        let candleIndex = breakoutIndex + 1;
        candleIndex <= latestIndex;
        candleIndex++
      ) {
        const candle = candles[candleIndex];

        if (direction === "CALL") {
          if (candle.close < level.price - buffer) {
            failedBreakout = true;
            failureTime = candle.datetime;
            break;
          }

          const touched =
            candle.low <= level.price + touchTolerance &&
            candle.high >= level.price - touchTolerance;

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
            candle.high >= level.price - touchTolerance &&
            candle.low <= level.price + touchTolerance;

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

      const distance = Math.abs(latest.close - level.price);
      const maxDistance = atr * MAX_ENTRY_DISTANCE_ATR;

      const checks = {
        breakout: true,
        retestTouch,
        heldBeyondLevel,
        candleDirection: candleCheck.validDirection,
        candleBody: candleCheck.validBody,
        candleRatio: candleCheck.validRatio,
        entryDistance: distance <= maxDistance,
        age: age >= 1 && age <= MAX_RETEST_AGE
      };

      let status;
      let reason;

      if (failedBreakout) {
        status = "FAILED_BREAKOUT";
        reason = direction === "CALL"
          ? `اختراق صاعد فاشل: عاد السعر وأغلق أسفل المستوى عند ${failureTime}`
          : `اختراق هابط فاشل: عاد السعر وأغلق أعلى المستوى عند ${failureTime}`;
      } else if (!heldBeyondLevel) {
        status = "FAILED_BREAKOUT";
        reason = direction === "CALL"
          ? "فشل الاختراق الصاعد: الإغلاق الأخير عاد أسفل مستوى المقاومة"
          : "فشل الاختراق الهابط: الإغلاق الأخير عاد أعلى مستوى الدعم";
      } else if (!checks.entryDistance) {
        status = "CANCELLED_DISTANCE";
        reason =
          `تم إلغاء محاولة ${direction} بسبب ابتعاد السعر عن المستوى. ` +
          `المسافة الحالية ${round(distance, 5)} أكبر من الحد المسموح ${round(maxDistance, 5)}.`;
      } else if (!retestTouch) {
        status = "WAITING_FOR_RETEST";
        reason = "اختراق مؤكد، ولم تحدث ملامسة للمستوى بعد؛ ننتظر إعادة الاختبار";
      } else if (
        checks.candleDirection &&
        checks.candleBody &&
        checks.candleRatio &&
        checks.entryDistance &&
        checks.age
      ) {
        status = "VALID_RETEST";
        reason = "اختراق وإعادة اختبار مستوفيان للشروط";
      } else {
        status = "RETEST_IN_PROGRESS";
        reason = "حدثت ملامسة للمستوى، لكن شمعة التأكيد لم تستوفِ جميع الشروط";
      }

      if (
        failedBreakout ||
        status === "MISSED_ENTRY" ||
        status === "CANCELLED_DISTANCE"
      ) {
        addToLimitedSet(missedBreakoutKeys, key);
        waitingForFreshBreakout.add(`${marketKey}:${direction}`);
      }

      candidates.push({
        direction: status === "VALID_RETEST" ? direction : null,
        detectedDirection: direction,
        status,
        level: level.price,
        levelType,
        breakoutTime: breakout.datetime,
        retestTime: touchTime || latest.datetime,
        age,
        distance,
        maxDistance,
        candleCheck,
        checks,
        key,
        failureTime,
        reason
      });
    }
  }

  if (!candidates.length) {
    const waitingDirection = ["CALL", "PUT"].find(direction =>
      waitingForFreshBreakout.has(`${marketKey}:${direction}`)
    );

    if (waitingDirection) {
      return {
        ...empty,
        status: "WAITING_FOR_NEW_BREAKOUT",
        detectedDirection: waitingDirection,
        reason: "تم إلغاء المحاولة السابقة؛ ننتظر اختراقاً جديداً"
      };
    }

    return empty;
  }

  // اختيار أحدث محاولة، ثم الأقرب إلى المستوى عند التساوي.
  candidates.sort((a, b) => {
    if (a.age !== b.age) return a.age - b.age;
    return a.distance - b.distance;
  });

  // إرجاع أحدث محاولة حتى يظهر سبب الإلغاء في التقرير.
  const candidate = candidates[0];

  if (candidate.status === "VALID_RETEST") {
    waitingForFreshBreakout.delete(
      `${marketKey}:${candidate.detectedDirection}`
    );
  }

  return candidate;
}

function calculateSignalScore(direction, indicators, setup) {
  let score = 0;
  const bullish = direction === "CALL";

  if (bullish && indicators.ema9 > indicators.ema21) score += 15;
  if (!bullish && indicators.ema9 < indicators.ema21) score += 15;

  if (bullish && indicators.ema21 > indicators.ema50) score += 10;
  if (!bullish && indicators.ema21 < indicators.ema50) score += 10;

  if (bullish && indicators.rsi >= 50 && indicators.rsi < 70) score += 10;
  if (!bullish && indicators.rsi <= 50 && indicators.rsi > 30) score += 10;

  if (indicators.adx >= 20) score += 15;
  else if (indicators.adx >= MIN_ADX) score += 8;

  if (bullish && indicators.plusDI > indicators.minusDI) score += 10;
  if (!bullish && indicators.minusDI > indicators.plusDI) score += 10;

  if (setup.candleCheck?.validDirection) score += 10;
  if (setup.candleCheck?.validBody) score += 10;
  if (setup.candleCheck?.validRatio) score += 5;
  if (setup.distance <= setup.maxDistance) score += 5;

  return score;
}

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

async function getCandles(marketKey) {
  const market = MARKETS[marketKey];
  if (!market) throw new Error("السوق غير معروف");

  const response = await axios.get(`${API_URL}/time_series`, {
    params: {
      symbol: market.symbol,
      interval: "1min",
      outputsize: 250,
      apikey: TWELVE_DATA_API_KEY,
      timezone: "UTC"
    },
    timeout: 20000
  });

  if (response.data.status === "error") {
    throw new Error(response.data.message || "خطأ من Twelve Data");
  }

  if (!Array.isArray(response.data.values)) {
    throw new Error("لم تصل بيانات الشموع");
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

  // استبعاد الشمعة الأخيرة لاحتمال عدم اكتمالها.
  candles.pop();

  if (candles.length < 220) {
    throw new Error(`البيانات المكتملة غير كافية: ${candles.length}`);
  }

  return candles;
}

function analyzeMarket(marketKey, candles) {
  const indicators = calculateIndicators(candles);

  if (
    !indicators.ema9 ||
    !indicators.ema21 ||
    !indicators.ema50 ||
    !indicators.ema200 ||
    indicators.rsi === null ||
    indicators.adx === null ||
    !indicators.atr ||
    indicators.stochastic.k === null
  ) {
    throw new Error("المؤشرات غير مكتملة");
  }

  const latest = candles[candles.length - 1];
  const previousCandles = candles.slice(-15, -1);

  const averageTR = average(
    previousCandles.map(c => c.high - c.low)
  );

  const latestTR = latest.high - latest.low;
  const volatilityBlocked =
    averageTR > 0 && latestTR >= averageTR * 2;

  const structure = calculateSupportResistance(candles);
  const setup = detectBreakoutRetest(
    candles,
    indicators.atr,
    marketKey
  );

  const rangeWidth =
    structure.support !== null && structure.resistance !== null
      ? structure.resistance - structure.support
      : null;

  const narrowRange =
    rangeWidth !== null &&
    rangeWidth <= indicators.atr * 1.2;

  let callScore = 0;
  let putScore = 0;

  if (setup.direction === "CALL") {
    callScore = calculateSignalScore("CALL", indicators, setup);
  }

  if (setup.direction === "PUT") {
    putScore = calculateSignalScore("PUT", indicators, setup);
  }

  const blocks = [];

  if (indicators.adx < MIN_ADX) {
    blocks.push("قوة الاتجاه ADX ضعيفة");
  }

  if (narrowRange) {
    blocks.push("النطاق السعري ضيق");
  }

  if (volatilityBlocked) {
    blocks.push("تقلب الشمعة مرتفع بصورة غير طبيعية");
  }

  if (!setup.direction) {
    blocks.push(setup.reason);
  }

  const callBlocked =
    indicators.stochastic.k >= 90 ||
    indicators.rsi >= 70;

  const putBlocked =
    indicators.stochastic.k < indicators.stochastic.d &&
    indicators.stochastic.k > 80;

  if (setup.direction === "CALL" && callBlocked) {
    blocks.push("السوق في منطقة تشبع شرائي");
  }

  if (setup.direction === "PUT" && putBlocked) {
    blocks.push("انعكاس صاعد مؤكد في Stochastic");
  }

  let direction = null;
  let selectedScore = 0;

  if (setup.direction === "CALL") {
    selectedScore = callScore;

    if (
      callScore >= MIN_SIGNAL_SCORE &&
      indicators.adx >= MIN_ADX &&
      !narrowRange &&
      !volatilityBlocked &&
      !callBlocked
    ) {
      direction = "CALL";
    }
  }

  if (setup.direction === "PUT") {
    selectedScore = putScore;

    if (
      putScore >= MIN_SIGNAL_SCORE &&
      indicators.adx >= MIN_ADX &&
      !narrowRange &&
      !volatilityBlocked &&
      !putBlocked
    ) {
      direction = "PUT";
    }
  }

  if (
    direction &&
    Math.abs(callScore - putScore) < MIN_SCORE_DIFFERENCE
  ) {
    direction = null;
    blocks.push("الفرق بين درجات الاتجاهات غير كافٍ");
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
    volatilityBlocked
  };
}

function checkLabel(value) {
  return value ? "✅ ناجح" : "❌ فاشل";
}

function getSetupStatusArabic(status) {
  const labels = {
    NO_SETUP: "لا يوجد اختراق حديث",
    WAITING_FOR_RETEST: "اختراق مؤكد - انتظار إعادة الاختبار",
    RETEST_IN_PROGRESS: "إعادة الاختبار قيد التحقق",
    VALID_RETEST: "إعادة اختبار مستوفية للشروط",
    FAILED_BREAKOUT: "اختراق فاشل - تم إلغاء السيناريو",
    MISSED_ENTRY: "فرصة فائتة - السعر ابتعد عن نقطة الدخول",
    CANCELLED_DISTANCE: "تم إلغاء الاختراق - السعر ابتعد عن المستوى",
    WAITING_FOR_NEW_BREAKOUT: "انتظار اختراق جديد"
  };

  return labels[status] || "حالة غير محددة";
}

function buildReport(result) {
  const i = result.indicators;
  const s = result.structure;
  const setup = result.setup;
  const checks = setup.checks;

  const status = result.direction
    ? result.direction === "CALL" ? "شراء CALL" : "بيع PUT"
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
    `ATR 14: ${round(i.atr, 5)}`,
    "",
    "📍 الدعم والمقاومة الحاليان",
    `الدعم: ${s.support === null ? "غير متاح" : round(s.support, 5)}`,
    `المقاومة: ${s.resistance === null ? "غير متاحة" : round(s.resistance, 5)}`,
    "",
    "🔎 تشخيص الاختراق وإعادة الاختبار",
    `حالة المحاولة: ${getSetupStatusArabic(setup.status)}`,
    `التفصيل: ${setup.reason}`,
    `الاتجاه المرصود: ${setup.detectedDirection || "غير محدد"}`,
    `المستوى: ${setup.level === null ? "غير متاح" : round(setup.level, 5)}`,
    `نوع المستوى: ${setup.levelType || "غير محدد"}`,
    `وقت الاختراق: ${setup.breakoutTime || "غير متاح"}`,
    `وقت إعادة الاختبار: ${setup.retestTime || "غير متاح"}`,
    `عمر الاختراق: ${setup.age === null ? "غير متاح" : setup.age + " شمعة"}`,
    `مسافة الدخول: ${setup.distance === null ? "غير متاحة" : round(setup.distance, 5)}`,
    `أقصى مسافة: ${round(setup.maxDistance, 5)}`,
    "",
    "🧪 فحص شروط الدخول",
    `تأكيد الاختراق: ${checkLabel(checks.breakout)}`,
    `ملامسة المستوى: ${checkLabel(checks.retestTouch)}`,
    `الثبات بعد الاختراق/الكسر: ${checkLabel(checks.heldBeyondLevel)}`,
    `اتجاه الشمعة: ${checkLabel(checks.candleDirection)}`,
    `قوة جسم الشمعة: ${checkLabel(checks.candleBody)}`,
    `نسبة جسم الشمعة: ${checkLabel(checks.candleRatio)}`,
    `مسافة الدخول: ${checkLabel(checks.entryDistance)}`,
    `عمر الاختراق: ${checkLabel(checks.age)}`
  ];

  if (setup.failureTime) {
    lines.push(`وقت فشل الاختراق: ${setup.failureTime}`);
  }

  if (setup.candleCheck) {
    lines.push(
      `حجم جسم الشمعة: ${round(setup.candleCheck.body, 6)}`,
      `نسبة الجسم: ${round(setup.candleCheck.bodyRatio, 2)}%`,
      `الحد الأدنى للجسم: ${round(i.atr * MIN_RETEST_BODY_ATR, 6)}`
    );
  }

  lines.push(
    "",
    `درجة CALL: ${result.callScore}/100`,
    `درجة PUT: ${result.putScore}/100`,
    "",
    `📢 النتيجة: ${status}`
  );

  if (result.direction) {
    lines.push(
      "",
      `⏱ مدة الصفقة المقترحة: ${TRADE_DURATION}`,
      "⚠️ هذه إشارة تحليلية وليست تنفيذاً لصفقة."
    );
  }

  if (result.blocks.length) {
    lines.push("", "⛔ أسباب منع الإشارة:");
    result.blocks.forEach(reason => lines.push(`• ${reason}`));
  }

  lines.push(
    "",
    "المصدر: Twelve Data",
    "فاصل البيانات: دقيقة واحدة",
    "ملاحظة: لا تمثل نتيجة التحليل ضماناً للربح."
  );

  return lines.join("\n");
}

async function sendAnalysis(chatId, marketKey) {
  try {
    const candles = await getCandles(marketKey);
    const result = analyzeMarket(marketKey, candles);

    await bot.sendMessage(chatId, buildReport(result));
    return result;
  } catch (error) {
    console.error("Analysis error:", error.message);

    await bot.sendMessage(
      chatId,
      `تعذر تحليل ${MARKETS[marketKey]?.name || marketKey}.\nالسبب: ${error.message}`
    );

    return null;
  }
}

async function monitorMarket(chatId, marketKey) {
  if (isChecking) return;
  isChecking = true;

  try {
    const candles = await getCandles(marketKey);
    const result = analyzeMarket(marketKey, candles);

    if (!result.direction) return;

    const setupKey = result.setup.key;
    if (!setupKey || sentSignalKeys.has(setupKey)) return;

    addToLimitedSet(sentSignalKeys, setupKey);

    const message = [
      "🚨 إشارة جديدة من SMART IQ SIGNALS 30",
      "",
      `السوق: ${result.market.name}`,
      `الرمز: ${result.market.symbol}`,
      `الاتجاه: ${result.direction}`,
      `السعر الحالي: ${round(result.indicators.price, 5)}`,
      `مستوى إعادة الاختبار: ${round(result.setup.level, 5)}`,
      `درجة الإشارة: ${result.selectedScore}/100`,
      `ADX: ${round(result.indicators.adx, 2)}`,
      `RSI: ${round(result.indicators.rsi, 2)}`,
      `مدة الصفقة المقترحة: ${TRADE_DURATION}`,
      "",
      "تم اجتياز فلاتر التحليل.",
      "⚠️ الإشارة ليست ضماناً للربح ولا تنفذ صفقة تلقائياً."
    ].join("\n");

    await bot.sendMessage(chatId, message);
  } catch (error) {
    console.error("Monitor error:", error.message);
  } finally {
    isChecking = false;
  }
}

bot.onText(/\/start/, async msg => {
  const message = [
    "مرحباً بك في Smart IQ Signals 30 👋",
    "",
    "البوت جاهز لمراقبة الأسواق وإجراء التحليل الفني.",
    "",
    "الأوامر المتاحة:",
    "/analyze - تحليل السوق المحدد",
    "/markets - عرض الأسواق",
    "/market GOLD - اختيار سوق",
    "/status - حالة البوت",
    "/startmonitor - بدء المراقبة",
    "/stopmonitor - إيقاف المراقبة",
    "/myid - عرض رقم المحادثة",
    "",
    "البوت يقدم تحليلاً وإشارات فقط ولا ينفذ صفقات."
  ].join("\n");

  await bot.sendMessage(msg.chat.id, message);
});

bot.onText(/\/myid/, async msg => {
  await bot.sendMessage(msg.chat.id, `رقم المحادثة:\n${msg.chat.id}`);
});

bot.onText(/\/markets/, async msg => {
  const lines = Object.entries(MARKETS).map(
    ([key, market]) => `${key} — ${market.name} (${market.symbol})`
  );

  await bot.sendMessage(
    msg.chat.id,
    "📊 الأسواق المتاحة:\n\n" +
    lines.join("\n") +
    `\n\nالسوق المحدد حالياً: ${selectedMarket}`
  );
});

bot.onText(/\/market(?:\s+([A-Za-z0-9]+))?/, async (msg, match) => {
  const key = match[1]?.toUpperCase();

  if (!key) {
    await bot.sendMessage(
      msg.chat.id,
      `السوق الحالي: ${selectedMarket}\nاستخدم مثلاً: /market EURUSD`
    );
    return;
  }

  if (!MARKETS[key]) {
    await bot.sendMessage(msg.chat.id, "السوق غير موجود. استخدم /markets");
    return;
  }

  selectedMarket = key;

  await bot.sendMessage(
    msg.chat.id,
    `تم اختيار السوق: ${MARKETS[key].name}\nالرمز: ${MARKETS[key].symbol}`
  );
});

bot.onText(/\/analyze/, async msg => {
  await sendAnalysis(msg.chat.id, selectedMarket);
});

bot.onText(/\/status/, async msg => {
  await bot.sendMessage(
    msg.chat.id,
    [
      "📊 حالة Smart IQ Signals 30",
      "",
      "حالة البوت: يعمل",
      `حالة المراقبة: ${monitorInterval ? "تعمل" : "متوقفة"}`,
      `السوق المحدد: ${selectedMarket}`,
      `الرمز: ${MARKETS[selectedMarket].symbol}`,
      "فاصل البيانات: دقيقة واحدة",
      `مدة الصفقة المقترحة: ${TRADE_DURATION}`
    ].join("\n")
  );
});

bot.onText(/\/startmonitor/, async msg => {
  const chatId = msg.chat.id;

  if (monitorInterval) {
    await bot.sendMessage(chatId, "المراقبة تعمل بالفعل.");
    return;
  }

  await bot.sendMessage(
    chatId,
    `بدأت مراقبة ${MARKETS[selectedMarket].name}.\nسأرسل رسالة عند ظهور إشارة مستوفية للشروط.`
  );

  monitorInterval = setInterval(() => {
    monitorMarket(chatId, selectedMarket);
  }, MONITOR_INTERVAL);

  monitorMarket(chatId, selectedMarket);
});

bot.onText(/\/stopmonitor/, async msg => {
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }

  await bot.sendMessage(msg.chat.id, "تم إيقاف المراقبة.");
});

bot.on("polling_error", error => {
  console.error("Telegram polling error:", error.message);
});

bot.on("error", error => {
  console.error("Telegram bot error:", error.message);
});

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Smart IQ Signals 30 is running");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});
