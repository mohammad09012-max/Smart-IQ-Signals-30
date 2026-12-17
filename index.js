
require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const http = require("http");

// =====================================
// 1. إعدادات البوت
// =====================================

const BOT_TOKEN = process.env.BOT_TOKEN;
const API_KEY = process.env.TWELVE_DATA_API_KEY;
const PORT = process.env.PORT || 10000;
const API_URL = "https://api.twelvedata.com";

if (!BOT_TOKEN || !API_KEY) {
  console.error("Missing BOT_TOKEN or TWELVE_DATA_API_KEY");
  process.exit(1);
}

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

const markets = {
  GOLD: { name: "الذهب", symbol: "XAU/USD" },
  EURUSD: { name: "اليورو/الدولار", symbol: "EUR/USD" },
  GBPUSD: { name: "الجنيه/الدولار", symbol: "GBP/USD" },
  USDJPY: { name: "الدولار/الين", symbol: "USD/JPY" },
  SOL: { name: "سولانا", symbol: "SOL/USD" }
};

let selectedMarket = "GOLD";
let monitorTimer = null;
let monitorChatId = null;
let monitorCount = 0;
let isChecking = false;
let lastSignalKey = "";

const MONITOR_INTERVAL = 60000;
const MAX_MONITOR_CHECKS = 20;
const TRADE_DURATION = "دقيقة واحدة";

const MIN_ADX = 16;
const MIN_SIGNAL_SCORE = 65;
const MIN_SCORE_DIFFERENCE = 5;

const RANGE_ATR_MULTIPLIER = 1.2;

const MAX_ENTRY_DISTANCE_ATR = 0.5;
const MIN_RETEST_BODY_ATR = 0.2;
const MIN_RETEST_BODY_RATIO = 0.5;
const MAX_RETEST_AGE_CANDLES = 3;

const CALL_STOCH_MAX = 90;
const CALL_RSI_MAX = 70;

const PUT_STOCH_MIN = 10;
const PUT_RSI_MIN = 30;

const VOLATILITY_BLOCK_MULTIPLIER = 2;

const RESULT_WAIT_MS = 60000;
const pendingEvaluations = new Set();

// =====================================
// 2. جلب الشموع المكتملة
// =====================================

async function getCandles(marketKey) {
  const market = markets[marketKey];
  if (!market) throw new Error("السوق غير موجود.");

  const response = await axios.get(`${API_URL}/time_series`, {
    params: {
      symbol: market.symbol,
      interval: "1min",
      outputsize: 250,
      apikey: API_KEY,
      timezone: "UTC"
    },
    timeout: 20000
  });

  if (response.data?.status === "error") {
    throw new Error(response.data.message || "خطأ من Twelve Data.");
  }

  if (!Array.isArray(response.data?.values)) {
    throw new Error(response.data?.message || "لم تصل بيانات الشموع.");
  }

  const candles = response.data.values
    .map(item => ({
      datetime: item.datetime,
      timestamp: Date.parse(item.datetime),
      open: Number(item.open),
      high: Number(item.high),
      low: Number(item.low),
      close: Number(item.close)
    }))
    .filter(c =>
      Number.isFinite(c.timestamp) &&
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.high >= c.low &&
      c.high >= Math.max(c.open, c.close) &&
      c.low <= Math.min(c.open, c.close)
    )
    .sort((a, b) => a.timestamp - b.timestamp);

  // حذف أحدث شمعة لاحتمال عدم اكتمالها
  const completed = candles.slice(0, -1);

  if (completed.length < 220) {
    throw new Error(
      `عدد الشموع المكتملة غير كافٍ: ${completed.length}. نحتاج 220 شمعة على الأقل.`
    );
  }

  return completed;
}

// =====================================
// 3. جلب السعر المباشر
// =====================================

async function getLatestPrice(symbol) {
  const response = await axios.get(`${API_URL}/price`, {
    params: { symbol, apikey: API_KEY },
    timeout: 20000
  });

  if (response.data?.status === "error") {
    throw new Error(response.data.message || "تعذر جلب السعر المباشر.");
  }

  const price = Number(response.data?.price);

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("السعر المباشر غير صالح.");
  }

  return price;
}

// =====================================
// 4. EMA
// =====================================

function calculateEMA(prices, period) {
  if (prices.length < period) {
    throw new Error("بيانات EMA غير كافية.");
  }

  const multiplier = 2 / (period + 1);
  let ema = prices.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < prices.length; i++) {
    ema = (prices[i] - ema) * multiplier + ema;
  }

  return ema;
}

// =====================================
// 5. RSI بطريقة Wilder
// =====================================

function calculateRSI(prices, period = 14) {
  if (prices.length < period + 1) {
    throw new Error("بيانات RSI غير كافية.");
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = prices[i] - prices[i - 1];
    gains += Math.max(change, 0);
    losses += Math.max(-change, 0);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < prices.length; i++) {
    const change = prices[i] - prices[i - 1];

    avgGain =
      (avgGain * (period - 1) + Math.max(change, 0)) / period;

    avgLoss =
      (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;

  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// =====================================
// 6. ADX و DI بطريقة Wilder
// =====================================

function calculateADX(candles, period = 14) {
  if (candles.length < period * 2 + 2) {
    throw new Error("بيانات ADX غير كافية.");
  }

  const trValues = [];
  const plusDMValues = [];
  const minusDMValues = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const upMove = current.high - previous.high;
    const downMove = previous.low - current.low;

    plusDMValues.push(
      upMove > downMove && upMove > 0 ? upMove : 0
    );

    minusDMValues.push(
      downMove > upMove && downMove > 0 ? downMove : 0
    );

    trValues.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }

  let smoothTR = trValues.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothPlusDM = plusDMValues.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothMinusDM = minusDMValues.slice(0, period).reduce((a, b) => a + b, 0);

  const dxValues = [];

  function getDX() {
    if (smoothTR === 0) {
      return { dx: 0, plusDI: 0, minusDI: 0 };
    }

    const plusDI = 100 * smoothPlusDM / smoothTR;
    const minusDI = 100 * smoothMinusDM / smoothTR;
    const denominator = plusDI + minusDI;

    const dx = denominator === 0
      ? 0
      : 100 * Math.abs(plusDI - minusDI) / denominator;

    return { dx, plusDI, minusDI };
  }

  dxValues.push(getDX().dx);

  for (let i = period; i < trValues.length; i++) {
    smoothTR = smoothTR - smoothTR / period + trValues[i];
    smoothPlusDM = smoothPlusDM - smoothPlusDM / period + plusDMValues[i];
    smoothMinusDM = smoothMinusDM - smoothMinusDM / period + minusDMValues[i];

    dxValues.push(getDX().dx);
  }

  let adx = dxValues.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < dxValues.length; i++) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
  }

  const latest = getDX();

  return {
    adx,
    plusDI: latest.plusDI,
    minusDI: latest.minusDI
  };
}

// =====================================
// 7. Stochastic
// =====================================

function calculateStochastic(candles, period = 14, smoothK = 3, smoothD = 3) {
  const rawK = [];

  for (let i = period - 1; i < candles.length; i++) {
    const window = candles.slice(i - period + 1, i + 1);
    const highest = Math.max(...window.map(c => c.high));
    const lowest = Math.min(...window.map(c => c.low));

    rawK.push(
      highest === lowest
        ? 50
        : ((candles[i].close - lowest) / (highest - lowest)) * 100
    );
  }

  const kValues = [];

  for (let i = smoothK - 1; i < rawK.length; i++) {
    const values = rawK.slice(i - smoothK + 1, i + 1);
    kValues.push(values.reduce((a, b) => a + b, 0) / smoothK);
  }

  const dValues = [];

  for (let i = smoothD - 1; i < kValues.length; i++) {
    const values = kValues.slice(i - smoothD + 1, i + 1);
    dValues.push(values.reduce((a, b) => a + b, 0) / smoothD);
  }

  if (kValues.length < 2 || dValues.length < 2) {
    throw new Error("بيانات Stochastic غير كافية.");
  }

  return {
    k: kValues[kValues.length - 1],
    d: dValues[dValues.length - 1],
    previousK: kValues[kValues.length - 2],
    previousD: dValues[dValues.length - 2]
  };
}

// =====================================
// 8. Bollinger Bands
// =====================================

function calculateBollinger(prices, period = 20) {
  if (prices.length < period) {
    throw new Error("بيانات Bollinger غير كافية.");
  }

  const values = prices.slice(-period);
  const middle = values.reduce((a, b) => a + b, 0) / period;

  const variance = values.reduce(
    (sum, price) => sum + Math.pow(price - middle, 2),
    0
  ) / period;

  const deviation = Math.sqrt(variance);

  const upper = middle + 2 * deviation;
  const lower = middle - 2 * deviation;

  return {
    upper,
    middle,
    lower,
    width: middle === 0 ? 0 : ((upper - lower) / middle) * 100
  };
}

// =====================================
// 9. ATR بطريقة Wilder
// =====================================

function calculateATR(candles, period = 14) {
  if (candles.length < period + 1) {
    throw new Error("بيانات ATR غير كافية.");
  }

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];

    ranges.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close)
    ));
  }

  let atr = ranges.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < ranges.length; i++) {
    atr = (atr * (period - 1) + ranges[i]) / period;
  }

  return atr;
}

// =====================================
// 10. استخراج مستويات السوق
// =====================================

function extractPivotLevels(candles) {
  const supports = [];
  const resistances = [];

  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i];

    const isSupport =
      c.low < candles[i - 1].low &&
      c.low < candles[i - 2].low &&
      c.low < candles[i + 1].low &&
      c.low < candles[i + 2].low;

    const isResistance =
      c.high > candles[i - 1].high &&
      c.high > candles[i - 2].high &&
      c.high > candles[i + 1].high &&
      c.high > candles[i + 2].high;

    if (isSupport) supports.push(c.low);
    if (isResistance) resistances.push(c.high);
  }

  return { supports, resistances };
}

function getStructureLevels(candles) {
  const n = candles.length;
  const recentStart = Math.max(10, n - 9);
  const historical = candles.slice(0, recentStart);
  const levels = extractPivotLevels(historical);

  return {
    supports: levels.supports,
    resistances: levels.resistances,
    historicalCount: historical.length,
    recentStart
  };
}

function calculateSupportResistance(candles, price, atr) {
  const levels = getStructureLevels(candles);

  const below = levels.supports.filter(x => x < price);
  const above = levels.resistances.filter(x => x > price);

  const support = below.length ? Math.max(...below) : null;
  const resistance = above.length ? Math.min(...above) : null;

  const threshold = Math.max(atr * 0.35, price * 0.0001);

  const supportDistance = support === null ? null : price - support;
  const resistanceDistance = resistance === null ? null : resistance - price;

  const rangeWidth =
    support !== null && resistance !== null
      ? resistance - support
      : null;

  const tightRange =
    rangeWidth !== null &&
    rangeWidth > 0 &&
    rangeWidth <= atr * RANGE_ATR_MULTIPLIER;

  return {
    support,
    resistance,
    supports: levels.supports,
    resistances: levels.resistances,
    historicalCount: levels.historicalCount,
    threshold,
    supportDistance,
    resistanceDistance,
    rangeWidth,
    tightRange,
    nearSupport:
      supportDistance !== null &&
      supportDistance >= 0 &&
      supportDistance <= threshold,
    nearResistance:
      resistanceDistance !== null &&
      resistanceDistance >= 0 &&
      resistanceDistance <= threshold
  };
}

// =====================================
// 11. فلتر شمعة إعادة الاختبار
// =====================================

function checkRetestCandle(candle, atr, direction) {
  const candleRange = candle.high - candle.low;
  const body = Math.abs(candle.close - candle.open);
  const bodyRatio = candleRange > 0 ? body / candleRange : 0;

  const correctDirection =
    direction === "CALL"
      ? candle.close > candle.open
      : candle.close < candle.open;

  const bodyLargeEnough = body >= atr * MIN_RETEST_BODY_ATR;
  const bodyRatioEnough = bodyRatio >= MIN_RETEST_BODY_RATIO;

  return {
    strong: correctDirection && bodyLargeEnough && bodyRatioEnough,
    body,
    candleRange,
    bodyRatio,
    correctDirection,
    bodyLargeEnough,
    bodyRatioEnough
  };
}

// =====================================
// 12. اكتشاف الاختراق وإعادة الاختبار
// =====================================

function detectBreakoutRetest(candles, atr) {
  const emptySetup = () => ({
    setupFound: false,
    confirmed: false,
    entryMissed: false,
    status: "NO_SETUP",
    level: null,
    breakoutTime: null,
    retestTime: null,
    ageCandles: null,
    maxRetestAgeCandles: MAX_RETEST_AGE_CANDLES,
    distance: null,
    maxDistance: atr * MAX_ENTRY_DISTANCE_ATR,
    distanceAllowed: false,
    candleBody: null,
    candleRange: null,
    candleBodyRatio: null,
    candleStrong: false,
    candleDirectionCorrect: false,
    candleBodyLargeEnough: false,
    candleBodyRatioEnough: false,
    failureReason: "لم يتم العثور على إعادة اختبار حديثة."
  });

  const result = {
    call: emptySetup(),
    put: emptySetup(),
    conflict: false,
    callCandidatesCount: 0,
    putCandidatesCount: 0
  };

  const n = candles.length;
  if (n < 30) return result;

  const latest = candles[n - 1];
  const structure = getStructureLevels(candles);
  const recentStart = structure.recentStart;

  const breakoutBuffer = Math.max(
    atr * 0.08,
    latest.close * 0.00002
  );

  const retestTolerance = Math.max(
    atr * 0.25,
    latest.close * 0.00005
  );

  const rawCallCandidates = [];
  const rawPutCandidates = [];

  // البحث في آخر 3 شموع قبل شمعة إعادة الاختبار
  const freshnessStart = Math.max(
    recentStart,
    n - 1 - MAX_RETEST_AGE_CANDLES
  );

  // اختراق المقاومة صعوداً ثم إعادة اختبارها
  for (const level of structure.resistances) {
    for (let j = freshnessStart; j < n - 1; j++) {
      const breakout = candles[j];

      if (breakout.close <= level + breakoutBuffer) continue;

      const heldAbove = candles
        .slice(j + 1, n - 1)
        .every(c => c.close > level);

      if (!heldAbove) continue;

      const touched = latest.low <= level + retestTolerance;
      const closedAbove = latest.close > level;

      if (!touched || !closedAbove) continue;

      const distance = latest.close - level;
      const distanceAllowed =
        distance >= 0 &&
        distance <= atr * MAX_ENTRY_DISTANCE_ATR;

      const candleCheck = checkRetestCandle(latest, atr, "CALL");

      rawCallCandidates.push({
        level,
        breakoutIndex: j,
        breakoutTime: breakout.datetime,
        retestTime: latest.datetime,
        ageCandles: (n - 1) - j,
        distance,
        distanceAllowed,
        candleCheck
      });
    }
  }

  // كسر الدعم هبوطاً ثم إعادة اختباره
  for (const level of structure.supports) {
    for (let j = freshnessStart; j < n - 1; j++) {
      const breakout = candles[j];

      if (breakout.close >= level - breakoutBuffer) continue;

      const heldBelow = candles
        .slice(j + 1, n - 1)
        .every(c => c.close < level);

      if (!heldBelow) continue;

      const touched = latest.high >= level - retestTolerance;
      const closedBelow = latest.close < level;

      if (!touched || !closedBelow) continue;

      const distance = level - latest.close;
      const distanceAllowed =
        distance >= 0 &&
        distance <= atr * MAX_ENTRY_DISTANCE_ATR;

      const candleCheck = checkRetestCandle(latest, atr, "PUT");

      rawPutCandidates.push({
        level,
        breakoutIndex: j,
        breakoutTime: breakout.datetime,
        retestTime: latest.datetime,
        ageCandles: (n - 1) - j,
        distance,
        distanceAllowed,
        candleCheck
      });
    }
  }

  function isValidCandidate(candidate) {
    return (
      candidate.distanceAllowed &&
      candidate.candleCheck.strong
    );
  }

  const validCallCandidates = rawCallCandidates.filter(isValidCandidate);
  const validPutCandidates = rawPutCandidates.filter(isValidCandidate);

  result.callCandidatesCount = validCallCandidates.length;
  result.putCandidatesCount = validPutCandidates.length;

  result.conflict =
    validCallCandidates.length > 0 &&
    validPutCandidates.length > 0;

  function applyCandidate(target, rawCandidates, validCandidates, direction) {
    if (!rawCandidates.length) return;

    const candidatesToUse =
      validCandidates.length > 0
        ? validCandidates
        : rawCandidates;

    candidatesToUse.sort(
      (a, b) => b.breakoutIndex - a.breakoutIndex
    );

    const chosen = candidatesToUse[0];
    const check = chosen.candleCheck;

    const confirmed = isValidCandidate(chosen);

    const failures = [];

    if (!chosen.distanceAllowed) {
      failures.push("المسافة تجاوزت الحد الأقصى 0.5 ATR");
    }

    if (!check.correctDirection) {
      failures.push(
        direction === "CALL"
          ? "شمعة إعادة الاختبار ليست صاعدة"
          : "شمعة إعادة الاختبار ليست هابطة"
      );
    }

    if (!check.bodyLargeEnough) {
      failures.push("جسم الشمعة أقل من 0.2 ATR");
    }

    if (!check.bodyRatioEnough) {
      failures.push("نسبة الجسم أقل من 50% من طول الشمعة");
    }

    // تمييز فرصة الدخول الفائتة عن إعادة الاختبار الضعيفة
    const entryMissed =
      !chosen.distanceAllowed &&
      check.strong;

    let status = "INVALID_RETEST";

    if (confirmed) {
      status = "CONFIRMED";
    } else if (entryMissed) {
      status = "ENTRY_MISSED";
    }

    target.setupFound = true;
    target.confirmed = confirmed;
    target.entryMissed = entryMissed;
    target.status = status;

    target.level = chosen.level;
    target.breakoutTime = chosen.breakoutTime;
    target.retestTime = chosen.retestTime;
    target.ageCandles = chosen.ageCandles;
    target.maxRetestAgeCandles = MAX_RETEST_AGE_CANDLES;

    target.distance = chosen.distance;
    target.maxDistance = atr * MAX_ENTRY_DISTANCE_ATR;
    target.distanceAllowed = chosen.distanceAllowed;

    target.candleBody = check.body;
    target.candleRange = check.candleRange;
    target.candleBodyRatio = check.bodyRatio;
    target.candleStrong = check.strong;

    target.candleDirectionCorrect = check.correctDirection;
    target.candleBodyLargeEnough = check.bodyLargeEnough;
    target.candleBodyRatioEnough = check.bodyRatioEnough;

    if (confirmed) {
      target.failureReason =
        "إعادة الاختبار اجتازت فلاتر المسافة والشمعة والحداثة.";
    } else if (entryMissed) {
      target.failureReason =
        "الاختراق وإعادة الاختبار صحيحان، لكن السعر ابتعد عن المستوى؛ فرصة الدخول فاتت.";
    } else {
      target.failureReason = failures.join("؛ ");
    }
  }

  applyCandidate(
    result.call,
    rawCallCandidates,
    validCallCandidates,
    "CALL"
  );

  applyCandidate(
    result.put,
    rawPutCandidates,
    validPutCandidates,
    "PUT"
  );

  return result;
}

// =====================================
// 13. فلتر التقلبات
// =====================================

function checkVolatility(candles) {
  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];

    ranges.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close)
    ));
  }

  const latest = ranges[ranges.length - 1];
  const previous = ranges.slice(-15, -1);

  const average = previous.length
    ? previous.reduce((a, b) => a + b, 0) / previous.length
    : 0;

  const threshold = average * VOLATILITY_BLOCK_MULTIPLIER;

  return {
    blocked: average > 0 && latest >= threshold,
    latest,
    average,
    threshold
  };
}

// =====================================
// 14. الاتجاه الأكبر EMA 50/200
// =====================================

function calculateHigherTrend(ema50, ema200, currentPrice) {
  if (ema50 > ema200 && currentPrice > ema50) {
    return {
      direction: "BULLISH",
      label: "صاعد",
      callAligned: true,
      putAligned: false
    };
  }

  if (ema50 < ema200 && currentPrice < ema50) {
    return {
      direction: "BEARISH",
      label: "هابط",
      callAligned: false,
      putAligned: true
    };
  }

  return {
    direction: "NEUTRAL",
    label: "محايد أو غير مؤكد",
    callAligned: false,
    putAligned: false
  };
}

// =====================================
// 15. فلتر التشبع والانعكاس
// =====================================

function checkOverboughtOversold(rsi, stochastic) {
  const callBlocked =
    stochastic.k >= CALL_STOCH_MAX ||
    rsi >= CALL_RSI_MAX;

  const bullishStochasticReversal =
    stochastic.previousK <= stochastic.previousD &&
    stochastic.k > stochastic.d &&
    stochastic.k > stochastic.previousK;

  const putOversold =
    stochastic.k <= PUT_STOCH_MIN ||
    rsi <= PUT_RSI_MIN;

  const putBlocked = bullishStochasticReversal;

  return {
    callBlocked,
    putBlocked,
    putOversold,
    bullishStochasticReversal,

    callReason: callBlocked
      ? `تشبع شرائي: Stochastic ${stochastic.k.toFixed(2)} أو RSI ${rsi.toFixed(2)}.`
      : "لا يوجد تشبع شرائي شديد.",

    putReason: putBlocked
      ? "ظهور تقاطع صاعد في Stochastic مع ارتفاع K؛ تم منع PUT."
      : putOversold
        ? "يوجد تشبع بيعي، لكن لا يوجد تقاطع صاعد مؤكد؛ لا يمنع PUT وحده."
        : "لا يوجد تشبع بيعي شديد ولا انعكاس صاعد مؤكد."
  };
}

// =====================================
// 16. تقييم الإشارات
// =====================================

function calculateSignalScores(data) {
  let callScore = 0;
  let putScore = 0;
  const reasons = [];

  const {
    ema9,
    ema21,
    rsi,
    adxData,
    stochastic,
    bollinger,
    currentPrice,
    latest,
    higherTrend,
    breakoutRetest
  } = data;

  if (ema9 > ema21) {
    callScore += 20;
    reasons.push("EMA 9 أعلى من EMA 21: اتجاه صاعد");
  } else if (ema9 < ema21) {
    putScore += 20;
    reasons.push("EMA 9 أسفل EMA 21: اتجاه هابط");
  }

  if (rsi > 50 && rsi <= 70) {
    callScore += 10;
    reasons.push("RSI يدعم الصعود");
  } else if (rsi >= 30 && rsi < 50) {
    putScore += 10;
    reasons.push("RSI يدعم الهبوط");
  }

  if (adxData.adx >= MIN_ADX) {
    if (adxData.plusDI > adxData.minusDI) {
      callScore += 15;
      reasons.push("ADX وDI يدعمان الصعود");
    } else if (adxData.minusDI > adxData.plusDI) {
      putScore += 15;
      reasons.push("ADX وDI يدعمان الهبوط");
    }
  }

  if (
    stochastic.k > stochastic.d &&
    stochastic.k >= 10 &&
    stochastic.k <= 90
  ) {
    callScore += 10;
    reasons.push("Stochastic يدعم الصعود");
  } else if (
    stochastic.k < stochastic.d &&
    stochastic.k >= 10 &&
    stochastic.k <= 90
  ) {
    putScore += 10;
    reasons.push("Stochastic يدعم الهبوط");
  }

  if (
    currentPrice > bollinger.middle &&
    currentPrice < bollinger.upper
  ) {
    callScore += 10;
    reasons.push("السعر أعلى متوسط Bollinger");
  } else if (
    currentPrice < bollinger.middle &&
    currentPrice > bollinger.lower
  ) {
    putScore += 10;
    reasons.push("السعر أسفل متوسط Bollinger");
  }

  if (latest.close > latest.open) {
    callScore += 10;
    reasons.push("الشمعة المكتملة صاعدة");
  } else if (latest.close < latest.open) {
    putScore += 10;
    reasons.push("الشمعة المكتملة هابطة");
  }

  if (higherTrend.callAligned) {
    callScore += 10;
    reasons.push("EMA 50/200 يؤكد الاتجاه الصاعد");
  } else if (higherTrend.putAligned) {
    putScore += 10;
    reasons.push("EMA 50/200 يؤكد الاتجاه الهابط");
  }

  if (breakoutRetest.call.confirmed) {
    callScore += 15;
    reasons.push("اختراق المقاومة وإعادة اختبارها اجتازا الفلاتر");
  }

  if (breakoutRetest.put.confirmed) {
    putScore += 15;
    reasons.push("كسر الدعم وإعادة اختباره اجتازا الفلاتر");
  }

  return { callScore, putScore, reasons };
}

// =====================================
// 17. التشخيص التفصيلي لأسباب الرفض
// =====================================

function buildRejectionDiagnostics(data) {
  const {
    breakoutRetest,
    volatility,
    adx,
    sr,
    higherTrend,
    saturation,
    callScore,
    putScore,
    difference
  } = data;

  const globalIssues = [];
  const callIssues = [];
  const putIssues = [];

  if (volatility.blocked) {
    globalIssues.push(
      "التذبذب الحالي غير طبيعي مقارنة بمتوسط الشموع السابقة."
    );
  }

  if (adx < MIN_ADX) {
    globalIssues.push(
      `قوة الاتجاه ADX أقل من الحد المطلوب ${MIN_ADX}.`
    );
  }

  if (sr.tightRange) {
    globalIssues.push(
      "نطاق الدعم والمقاومة ضيق مقارنة بالتذبذب ATR."
    );
  }

  if (breakoutRetest.conflict) {
    globalIssues.push(
      "يوجد إعداد CALL صالح وإعداد PUT صالح في الوقت نفسه؛ تم منع الإشارة."
    );
  }

  if (difference < MIN_SCORE_DIFFERENCE) {
    globalIssues.push(
      "الفرق بين تقييم CALL وPUT أقل من الحد المطلوب."
    );
  }

  if (Math.max(callScore, putScore) < MIN_SIGNAL_SCORE) {
    globalIssues.push(
      `التقييم الأعلى أقل من الحد المطلوب ${MIN_SIGNAL_SCORE}.`
    );
  }

  if (!higherTrend.callAligned) {
    callIssues.push("الاتجاه الأكبر لا يؤكد الصعود.");
  }

  if (saturation.callBlocked) {
    callIssues.push("CALL ممنوع بسبب التشبع الشرائي.");
  }

  if (!breakoutRetest.call.setupFound) {
    callIssues.push(
      `لم يتم العثور على اختراق مقاومة وإعادة اختبار حديثة خلال ${MAX_RETEST_AGE_CANDLES} شموع.`
    );
  } else if (breakoutRetest.call.entryMissed) {
    callIssues.push(
      "الاختراق وإعادة الاختبار ظهرا، لكن السعر ابتعد؛ فرصة الدخول فاتت."
    );
  } else if (!breakoutRetest.call.confirmed) {
    callIssues.push(
      `إعداد CALL لم يجتز الفلاتر: ${breakoutRetest.call.failureReason}`
    );
  }

  if (!higherTrend.putAligned) {
    putIssues.push("الاتجاه الأكبر لا يؤكد الهبوط.");
  }

  if (saturation.putBlocked) {
    putIssues.push(
      "PUT ممنوع بسبب ظهور انعكاس صاعد مؤكد في Stochastic."
    );
  }

  if (saturation.putOversold && !saturation.putBlocked) {
    putIssues.push(
      "يوجد تشبع بيعي، لكنه لا يمنع PUT وحده."
    );
  }

  if (!breakoutRetest.put.setupFound) {
    putIssues.push(
      `لم يتم العثور على كسر دعم وإعادة اختبار حديثة خلال ${MAX_RETEST_AGE_CANDLES} شموع.`
    );
  } else if (breakoutRetest.put.entryMissed) {
    putIssues.push(
      "الكسر وإعادة الاختبار ظهرا، لكن السعر ابتعد؛ فرصة الدخول فاتت."
    );
  } else if (!breakoutRetest.put.confirmed) {
    putIssues.push(
      `إعداد PUT لم يجتز الفلاتر: ${breakoutRetest.put.failureReason}`
    );
  }

  return {
    global: [...new Set(globalIssues)],
    call: [...new Set(callIssues)],
    put: [...new Set(putIssues)]
  };
}

// =====================================
// 18. تحليل السوق
// =====================================

async function analyzeMarket(marketKey) {
  const market = markets[marketKey];
  if (!market) throw new Error("السوق غير موجود.");

  const candles = await getCandles(marketKey);
  const prices = candles.map(c => c.close);

  const currentPrice = prices[prices.length - 1];
  const latest = candles[candles.length - 1];

  const ema9 = calculateEMA(prices, 9);
  const ema21 = calculateEMA(prices, 21);
  const ema50 = calculateEMA(prices, 50);
  const ema200 = calculateEMA(prices, 200);

  const rsi = calculateRSI(prices, 14);
  const adxData = calculateADX(candles, 14);
  const stochastic = calculateStochastic(candles);
  const bollinger = calculateBollinger(prices, 20);
  const atr = calculateATR(candles, 14);

  const sr = calculateSupportResistance(candles, currentPrice, atr);

  const higherTrend = calculateHigherTrend(
    ema50,
    ema200,
    currentPrice
  );

  const breakoutRetest = detectBreakoutRetest(candles, atr);
  const volatility = checkVolatility(candles);
  const saturation = checkOverboughtOversold(rsi, stochastic);

  const scores = calculateSignalScores({
    ema9,
    ema21,
    rsi,
    adxData,
    stochastic,
    bollinger,
    currentPrice,
    latest,
    higherTrend,
    breakoutRetest
  });

  const { callScore, putScore, reasons } = scores;

  const difference = Math.abs(callScore - putScore);
  const strongestScore = Math.max(callScore, putScore);

  let signal = "NO SIGNAL";
  let reason = "الشروط غير مكتملة.";

  if (breakoutRetest.conflict) {
    reason = "يوجد إعدادان صالحان متعارضان؛ تم منع الإشارة.";

  } else if (volatility.blocked) {
    reason = "تقلب غير طبيعي؛ تم منع الإشارة.";

  } else if (adxData.adx < MIN_ADX) {
    reason = "قوة الاتجاه ضعيفة حسب ADX.";

  } else if (sr.tightRange) {
    reason =
      "نطاق الدعم والمقاومة ضيق مقارنة بالتذبذب ATR؛ انتظار خروج السعر.";

  } else if (difference < MIN_SCORE_DIFFERENCE) {
    reason = "المؤشرات متعارضة أو متقاربة.";

  } else if (strongestScore < MIN_SIGNAL_SCORE) {
    reason = "التقييم أقل من الحد الأدنى للإشارة.";

  } else if (callScore > putScore) {
    if (!higherTrend.callAligned) {
      reason = "تم منع CALL: الاتجاه الأكبر لا يؤكد الصعود.";

    } else if (saturation.callBlocked) {
      reason = saturation.callReason + " تم منع CALL.";

    } else if (!breakoutRetest.call.confirmed) {
      reason = breakoutRetest.call.entryMissed
        ? "فرصة CALL فاتت: السعر ابتعد عن مستوى إعادة الاختبار."
        : breakoutRetest.call.setupFound
          ? breakoutRetest.call.failureReason
          : "انتظار اختراق مقاومة وإعادة اختبار حديثة.";

    } else {
      signal = "CALL";
      reason =
        "اختراق المقاومة وإعادة اختبارها مع توافق الاتجاه واجتياز الفلاتر.";
    }

  } else if (putScore > callScore) {
    if (!higherTrend.putAligned) {
      reason = "تم منع PUT: الاتجاه الأكبر لا يؤكد الهبوط.";

    } else if (saturation.putBlocked) {
      reason = saturation.putReason + " تم منع PUT.";

    } else if (!breakoutRetest.put.confirmed) {
      reason = breakoutRetest.put.entryMissed
        ? "فرصة PUT فاتت: السعر ابتعد عن مستوى إعادة الاختبار."
        : breakoutRetest.put.setupFound
          ? breakoutRetest.put.failureReason
          : "انتظار كسر دعم وإعادة اختبار حديثة.";

    } else {
      signal = "PUT";
      reason =
        "كسر الدعم وإعادة اختباره مع توافق الاتجاه، دون ظهور انعكاس صاعد مؤكد في Stochastic.";
    }
  }

  const diagnostics = buildRejectionDiagnostics({
    breakoutRetest,
    volatility,
    adx: adxData.adx,
    sr,
    higherTrend,
    saturation,
    callScore,
    putScore,
    difference
  });

  return {
    market,
    marketKey,
    currentPrice,
    ema9,
    ema21,
    ema50,
    ema200,
    rsi,
    adx: adxData.adx,
    plusDI: adxData.plusDI,
    minusDI: adxData.minusDI,
    stochastic,
    bollinger,
    atr,
    sr,
    higherTrend,
    breakoutRetest,
    volatility,
    saturation,
    callScore,
    putScore,
    difference,
    confidence: strongestScore,
    signal,
    reason,
    reasons,
    diagnostics,
    candleTime: latest.datetime,
    time: new Date().toLocaleString("ar-SA", {
      timeZone: "Asia/Riyadh"
    })
  };
}

// =====================================
// 19. تنسيق التقرير
// =====================================

function formatAnalysis(r) {
  const signalText =
    r.signal === "CALL"
      ? "🟢 CALL — صعود"
      : r.signal === "PUT"
        ? "🔴 PUT — هبوط"
        : "⚪ لا توجد إشارة";

  const fmt = value =>
    value === null || value === undefined
      ? "غير محدد"
      : Number(value).toFixed(5);

  const scoreStatus =
    r.confidence >= MIN_SIGNAL_SCORE
      ? "التقييم تجاوز الحد الأدنى للنقاط، لكنه لا يكفي وحده لإصدار إشارة."
      : "التقييم أقل من الحد الأدنى.";

  const reasonList = r.reasons.length
    ? r.reasons.map(x => `• ${x}`).join("\n")
    : "• لا توجد تأكيدات كافية";

  const call = r.breakoutRetest.call;
  const put = r.breakoutRetest.put;

  function getSetupStatus(setup, direction) {
    if (setup.confirmed) {
      return "إعادة الاختبار مؤكدة واجتازت جميع الفلاتر.";
    }

    if (setup.entryMissed) {
      return "⚠️ اختراق وإعادة اختبار صحيحان، لكن فرصة الدخول فاتت بسبب ابتعاد السعر.";
    }

    if (setup.setupFound) {
      return `إعادة الاختبار لم تجتز الفلاتر: ${setup.failureReason}`;
    }

    return `لم يتم العثور على إعادة اختبار حديثة لـ ${direction}.`;
  }

  const callStatus = getSetupStatus(call, "CALL");
  const putStatus = getSetupStatus(put, "PUT");

  function candleDiagnostics(setup) {
    if (!setup.setupFound) {
      return "لا يوجد إعداد لإعادة الاختبار.";
    }

    return `
اتجاه الشمعة:
${setup.candleDirectionCorrect ? "اجتاز" : "لم يجتز"}

حجم الجسم مقارنة بـ ATR:
${setup.candleBodyLargeEnough ? "اجتاز حد 0.2 ATR" : "أقل من 0.2 ATR"}

نسبة الجسم إلى طول الشمعة:
${(setup.candleBodyRatio * 100).toFixed(1)}%
${setup.candleBodyRatioEnough ? "اجتازت حد 50%" : "لم تجتز حد 50%"}

نتيجة قوة الشمعة:
${setup.candleStrong ? "اجتازت جميع الشروط" : "لم تجتز جميع الشروط"}
`;
  }

  function setupDetails(setup, label) {
    const entryStatus = !setup.setupFound
      ? "لا يوجد إعداد"
      : setup.confirmed
        ? "إعداد صالح للدخول"
        : setup.entryMissed
          ? "فرصة الدخول فاتت بسبب ابتعاد السعر"
          : "إعداد موجود لكنه لم يجتز الفلاتر";

    return `
${label}:
${setup.setupFound ? fmt(setup.level) : "لا يوجد إعداد"}

حالة الإعداد:
${entryStatus}

وقت الاختراق أو الكسر:
${setup.breakoutTime || "غير متوفر"}

وقت إعادة الاختبار:
${setup.retestTime || "غير متوفر"}

عمر الإعداد:
${setup.ageCandles === null
  ? "غير متوفر"
  : `${setup.ageCandles} شمعة`}

أقصى عمر مسموح:
${MAX_RETEST_AGE_CANDLES} شموع

المسافة عن المستوى:
${setup.distance === null ? "غير متوفر" : fmt(setup.distance)}

الحد الأقصى للمسافة:
${fmt(setup.maxDistance)}

فلتر المسافة:
${setup.setupFound
  ? setup.distanceAllowed ? "اجتاز الفلتر" : "لم يجتز الفلتر"
  : "لا يوجد إعداد"}

قوة جسم الشمعة:
${setup.candleBody === null ? "غير متوفر" : fmt(setup.candleBody)}

${candleDiagnostics(setup)}
`;
  }

  const breakoutDetails = `
${setupDetails(call, "مستوى اختراق المقاومة")}

━━━━━━━━━━━━━━━━

${setupDetails(put, "مستوى كسر الدعم")}

━━━━━━━━━━━━━━━━

عدد مرشحي CALL الصالحين: ${r.breakoutRetest.callCandidatesCount}
عدد مرشحي PUT الصالحين: ${r.breakoutRetest.putCandidatesCount}

ملاحظة: الأعداد لا تشمل المحاولات التي فشلت في فلاتر المسافة أو الشمعة.

حالة التعارض:
${r.breakoutRetest.conflict
  ? "يوجد إعداد CALL صالح وإعداد PUT صالح؛ تم منع إصدار الإشارة."
  : "لا يوجد تعارض بين إعدادات صالحة."}
`;

  const rangeStatus = r.sr.tightRange
    ? "نطاق ضيق - ممنوع إصدار الإشارة"
    : "النطاق غير مصنف ضيقاً";

  const volatilityStatus = r.volatility.blocked
    ? "تقلب غير طبيعي - تم منع الإشارة"
    : "التقلب ضمن الحدود المقبولة";

  const globalDiagnostics = r.diagnostics.global.length
    ? r.diagnostics.global.map(x => `• ${x}`).join("\n")
    : "• لا توجد موانع عامة.";

  const callDiagnostics = r.diagnostics.call.length
    ? r.diagnostics.call.map(x => `• ${x}`).join("\n")
    : "• لا توجد موانع خاصة بـ CALL.";

  const putDiagnostics = r.diagnostics.put.length
    ? r.diagnostics.put.map(x => `• ${x}`).join("\n")
    : "• لا توجد موانع خاصة بـ PUT.";

  return `
📊 SMART IQ SIGNALS 30

السوق: ${r.market.name}
الرمز: ${r.market.symbol}

💰 السعر: ${fmt(r.currentPrice)}

📈 المؤشرات:

EMA 9: ${fmt(r.ema9)}
EMA 21: ${fmt(r.ema21)}
EMA 50: ${fmt(r.ema50)}
EMA 200: ${fmt(r.ema200)}

RSI 14: ${r.rsi.toFixed(2)}
ADX 14: ${r.adx.toFixed(2)}

+DI: ${r.plusDI.toFixed(2)}
-DI: ${r.minusDI.toFixed(2)}

Stochastic K: ${r.stochastic.k.toFixed(2)}
Stochastic D: ${r.stochastic.d.toFixed(2)}

Bollinger Upper: ${fmt(r.bollinger.upper)}
Bollinger Middle: ${fmt(r.bollinger.middle)}
Bollinger Lower: ${fmt(r.bollinger.lower)}

ATR 14: ${fmt(r.atr)}

الدعم: ${fmt(r.sr.support)}
المقاومة: ${fmt(r.sr.resistance)}

عرض النطاق: ${fmt(r.sr.rangeWidth)}
فلتر النطاق: ${rangeStatus}

عدد الشموع التاريخية المستخدمة للمستويات:
${r.sr.historicalCount}

━━━━━━━━━━━━━━━━

🧭 الاتجاه الأكبر:
${r.higherTrend.label}

🔎 اختراق المقاومة وإعادة الاختبار:
${callStatus}

🔎 كسر الدعم وإعادة اختباره:
${putStatus}

📍 تفاصيل مستويات الاختراق:
${breakoutDetails}

━━━━━━━━━━━━━━━━

🛡️ الفلاتر:

أقصى مسافة للدخول:
${MAX_ENTRY_DISTANCE_ATR} ATR

قوة جسم الشمعة:
${(MIN_RETEST_BODY_RATIO * 100).toFixed(0)}% من طول الشمعة على الأقل

الحد الأدنى لجسم الشمعة:
${MIN_RETEST_BODY_ATR} ATR

حداثة إعادة الاختبار:
خلال ${MAX_RETEST_AGE_CANDLES} شموع مكتملة كحد أقصى

فلتر النطاق:
${RANGE_ATR_MULTIPLIER} ATR

فلتر ADX:
${MIN_ADX} كحد أدنى

فلتر التقلب:
${VOLATILITY_BLOCK_MULTIPLIER} ضعف متوسط المدى السابق

حالة التقلب:
${volatilityStatus}

فلتر التشبع الشرائي:
Stochastic أقل من ${CALL_STOCH_MAX} و RSI أقل من ${CALL_RSI_MAX}

فلتر PUT:
التشبع البيعي وحده لا يمنع الإشارة.

حالة التشبع البيعي:
${r.saturation.putOversold ? "يوجد تشبع بيعي." : "لا يوجد تشبع بيعي."}

الانعكاس الصاعد في Stochastic:
${r.saturation.bullishStochasticReversal
  ? "ظهر تقاطع صاعد؛ PUT ممنوع."
  : "لم يظهر تقاطع صاعد مؤكد."}

حالة التشبع:
CALL: ${r.saturation.callReason}
PUT: ${r.saturation.putReason}

━━━━━━━━━━━━━━━━

🧠 تقييم المحرك:

قوة CALL: ${r.callScore}/100
قوة PUT: ${r.putScore}/100

التقييم الأعلى: ${r.confidence}/100
الحالة: ${scoreStatus}

━━━━━━━━━━━━━━━━

${signalText}

⏱ مدة الصفقة المقترحة: ${TRADE_DURATION}
📊 فاصل البيانات: دقيقة واحدة

📋 أسباب التقييم:
${reasonList}

━━━━━━━━━━━━━━━━

🔍 التشخيص التفصيلي لقرار المحرك:

الموانع العامة:
${globalDiagnostics}

موانع CALL:
${callDiagnostics}

موانع PUT:
${putDiagnostics}

━━━━━━━━━━━━━━━━

القرار النهائي:
${r.reason}

🕒 ${r.time}

⚠️ التقييم ليس نسبة نجاح ولا ضماناً للربح.
`;
}

// =====================================
// 20. تقييم الإشارة بعد 60 ثانية
// =====================================

async function sendSignalAndTrack(chatId, result, signalKey) {
  if (pendingEvaluations.has(signalKey)) return;

  pendingEvaluations.add(signalKey);

  let entryPrice;

  try {
    entryPrice = await getLatestPrice(result.market.symbol);

    await bot.sendMessage(
      chatId,
      "🔔 إشارة جديدة\n\n" +
      formatAnalysis(result) +
      `\n\n📍 سعر بدء التقييم المباشر: ${entryPrice}`
    );

  } catch (error) {
    pendingEvaluations.delete(signalKey);
    console.error("Signal tracking start error:", error);

    await bot.sendMessage(
      chatId,
      "⚠️ صدرت إشارة، لكن تعذر بدء تقييمها التلقائي.\n" +
      `السبب: ${error.message}\n\n` +
      formatAnalysis(result)
    );

    return;
  }

  setTimeout(async () => {
    try {
      const exitPrice = await getLatestPrice(result.market.symbol);
      const difference = exitPrice - entryPrice;

      let outcomeText;

      if (Math.abs(difference) < 0.00000001) {
        outcomeText = "⚪ متعادلة";
      } else if (
        result.signal === "CALL" && difference > 0
      ) {
        outcomeText = "🟢 رابحة تجريبياً";
      } else if (
        result.signal === "PUT" && difference < 0
      ) {
        outcomeText = "🟢 رابحة تجريبياً";
      } else {
        outcomeText = "🔴 خاسرة تجريبياً";
      }

      const direction = difference > 0
        ? "صعود"
        : difference < 0
          ? "هبوط"
          : "دون تغيير";

      const report = `
📊 نتيجة تقييم الإشارة

${outcomeText}

السوق: ${result.market.name}
الرمز: ${result.market.symbol}

الاتجاه: ${result.signal}

سعر بداية التقييم:
${entryPrice.toFixed(5)}

السعر بعد 60 ثانية:
${exitPrice.toFixed(5)}

حركة السعر: ${direction}
مقدار التغير: ${Math.abs(difference).toFixed(5)}

مدة التقييم: 60 ثانية

⚠️ هذه نتيجة مقارنة سعرية تجريبية،
وليست نتيجة تسوية فعلية لدى منصة التداول.
`;

      console.log(
        "Signal evaluation:",
        signalKey,
        entryPrice,
        exitPrice,
        outcomeText
      );

      await bot.sendMessage(chatId, report);

    } catch (error) {
      console.error("Signal evaluation error:", error);

      await bot.sendMessage(
        chatId,
        "⚠️ تعذر تقييم الإشارة بعد 60 ثانية.\n" +
        `السبب: ${error.message}`
      );

    } finally {
      pendingEvaluations.delete(signalKey);
    }
  }, RESULT_WAIT_MS);
}

// =====================================
// 21. إرسال التحليل
// =====================================

async function sendAnalysis(chatId) {
  try {
    await bot.sendMessage(
      chatId,
      "⏳ جارٍ جلب البيانات وتحليل السوق..."
    );

    const result = await analyzeMarket(selectedMarket);

    if (result.signal !== "NO SIGNAL") {
      const signalKey =
        `${result.marketKey}_${result.signal}_${result.candleTime}`;

      await sendSignalAndTrack(chatId, result, signalKey);
    } else {
      await bot.sendMessage(chatId, formatAnalysis(result));
    }

  } catch (error) {
    console.error("Analysis error:", error);

    await bot.sendMessage(
      chatId,
      `❌ تعذر التحليل.\nالسبب: ${error.message}`
    );
  }
}

// =====================================
// 22. أوامر Telegram
// =====================================

bot.on("message", msg => {
  console.log("Telegram message received:", msg.text);
});

bot.onText(/^\/start(?:@\w+)?$/, async msg => {
  await bot.sendMessage(msg.chat.id, `
مرحباً بك في SMART IQ SIGNALS 30 👋

الأسواق المتاحة:
الذهب، EUR/USD، GBP/USD، USD/JPY، SOL/USD.

الأوامر:

/markets - اختيار السوق
/analyze - تحليل السوق
/status - حالة البوت
/myid - رقم المحادثة
/startmonitor - بدء المراقبة
/stopmonitor - إيقاف المراقبة

مدة التحليل: دقيقة واحدة.
مصدر البيانات: Twelve Data.

يتم تقييم الإشارات تلقائياً بعد 60 ثانية.
  `);
});

bot.onText(/^\/analyze(?:@\w+)?$/, async msg => {
  console.log("Analyze command received");
  await sendAnalysis(msg.chat.id);
});

bot.onText(/^\/myid(?:@\w+)?$/, async msg => {
  await bot.sendMessage(msg.chat.id, `رقم المحادثة:\n${msg.chat.id}`);
});

bot.onText(/^\/status(?:@\w+)?$/, async msg => {
  await bot.sendMessage(msg.chat.id, `
📊 SMART IQ SIGNALS 30

الحالة: 🟢 متصل
السوق: ${markets[selectedMarket].name}
الرمز: ${markets[selectedMarket].symbol}

المراقبة: ${monitorTimer ? "تعمل" : "متوقفة"}

مدة الصفقة المقترحة: ${TRADE_DURATION}

حد الإشارة: ${MIN_SIGNAL_SCORE}/100
الحد الأدنى لـ ADX: ${MIN_ADX}
فرق التقييم المطلوب: ${MIN_SCORE_DIFFERENCE}

التحديثات:
✅ ADX بطريقة Wilder
✅ EMA 50 و EMA 200
✅ مصدر موحد لمستويات Pivot
✅ اختراق بعد إغلاق شمعة مكتملة
✅ إعادة اختبار في آخر شمعة مكتملة
✅ حداثة الاختراق خلال ${MAX_RETEST_AGE_CANDLES} شموع
✅ عرض مستوى الاختراق الفعلي
✅ احتساب المرشحين الصالحين فقط
✅ منع التعارض الوهمي بين المرشحين
✅ الاحتفاظ بتفاصيل المحاولات الفاشلة للتشخيص
✅ التمييز بين فرصة الدخول الفائتة وإعادة الاختبار الضعيفة
✅ فلتر ضيق الدعم والمقاومة
✅ فلتر المسافة 0.5 ATR
✅ تشخيص تفصيلي لقوة شمعة إعادة الاختبار
✅ تشخيص منفصل لأسباب رفض CALL وPUT
✅ فلتر التشبع الشرائي
✅ السماح بـ PUT عند التشبع البيعي دون انعكاس صاعد مؤكد
✅ فلتر التقلبات غير الطبيعية
✅ تقييم تجريبي بعد 60 ثانية
  `);
});

// =====================================
// 23. قائمة الأسواق
// =====================================

function getMarketsKeyboard() {
  return {
    inline_keyboard: [
      [
        {
          text: "🥇 الذهب XAU/USD",
          callback_data: "market_GOLD"
        }
      ],
      [
        {
          text: "EUR/USD",
          callback_data: "market_EURUSD"
        },
        {
          text: "GBP/USD",
          callback_data: "market_GBPUSD"
        }
      ],
      [
        {
          text: "USD/JPY",
          callback_data: "market_USDJPY"
        },
        {
          text: "SOL/USD",
          callback_data: "market_SOL"
        }
      ]
    ]
  };
}

bot.onText(/^\/markets(?:@\w+)?$/, async msg => {
  await bot.sendMessage(
    msg.chat.id,
    "📊 اختر السوق الذي تريد تحليله:",
    { reply_markup: getMarketsKeyboard() }
  );
});

// =====================================
// 24. اختيار السوق
// =====================================

bot.on("callback_query", async query => {
  try {
    const data = query.data || "";
    if (!data.startsWith("market_")) return;

    const marketKey = data.slice(7);

    if (!markets[marketKey]) {
      await bot.answerCallbackQuery(query.id, {
        text: "السوق غير موجود."
      });
      return;
    }

    selectedMarket = marketKey;

    await bot.answerCallbackQuery(query.id, {
      text: "تم اختيار السوق."
    });

    await bot.sendMessage(
      query.message.chat.id,
      `تم اختيار ${markets[marketKey].name}.\nأرسل /analyze للتحليل.`
    );

  } catch (error) {
    console.error("Selection error:", error);
  }
});

// =====================================
// 25. بدء المراقبة
// =====================================

bot.onText(/^\/startmonitor(?:@\w+)?$/, async msg => {
  if (monitorTimer) {
    return bot.sendMessage(msg.chat.id, "المراقبة تعمل بالفعل.");
  }

  monitorChatId = msg.chat.id;
  monitorCount = 0;
  lastSignalKey = "";

  await bot.sendMessage(
    msg.chat.id,
    `🔄 بدأت مراقبة ${markets[selectedMarket].name}.\nالفحص كل دقيقة، ولمدة 20 فحصاً.`
  );

  monitorTimer = setInterval(async () => {
    if (isChecking) return;

    isChecking = true;
    const destination = monitorChatId;

    try {
      if (!destination) return;

      const marketAtCheck = selectedMarket;
      const result = await analyzeMarket(marketAtCheck);

      monitorCount++;

      if (result.signal !== "NO SIGNAL") {
        const signalKey =
          `${marketAtCheck}_${result.signal}_${result.candleTime}`;

        if (signalKey !== lastSignalKey) {
          lastSignalKey = signalKey;
          await sendSignalAndTrack(destination, result, signalKey);
        }
      }

      if (monitorCount >= MAX_MONITOR_CHECKS) {
        clearInterval(monitorTimer);
        monitorTimer = null;
        monitorChatId = null;

        await bot.sendMessage(
          destination,
          "⏹ انتهت المراقبة بعد 20 فحصاً."
        );
      }

    } catch (error) {
      console.error("Monitor error:", error);

      if (destination) {
        await bot.sendMessage(
          destination,
          `⚠️ تعذر جلب البيانات: ${error.message}`
        );
      }

    } finally {
      isChecking = false;
    }
  }, MONITOR_INTERVAL);
});

// =====================================
// 26. إيقاف المراقبة
// =====================================

bot.onText(/^\/stopmonitor(?:@\w+)?$/, async msg => {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
    monitorChatId = null;
    monitorCount = 0;
  }

  await bot.sendMessage(msg.chat.id, "⏹ تم إيقاف المراقبة.");
});

// =====================================
// 27. معالجة أخطاء Telegram
// =====================================

bot.on("polling_error", error => {
  console.error("TELEGRAM POLLING ERROR:", error);
});

bot.on("error", error => {
  console.error("TELEGRAM ERROR:", error);
});

bot.getMe()
  .then(info => {
    console.log(`Telegram bot connected: @${info.username}`);
  })
  .catch(error => {
    console.error("Telegram connection failed:", error.message);
  });

// =====================================
// 28. خادم Render
// =====================================

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8"
  });

  res.end("SMART IQ SIGNALS 30 is running");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`SMART IQ SIGNALS 30 running on port ${PORT}`);
});
