
require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const http = require("http");

// ======================================================
// 1. CONFIGURATION
// ======================================================

const BOT_TOKEN = process.env.BOT_TOKEN;
const TWELVE_DATA_API_KEY = process.env.TWELVE_DATA_API_KEY;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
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

const CONFIG = {
  INTERVAL: "1min",
  OUTPUT_SIZE: 250,

  MONITOR_INTERVAL: 12 * 60 * 1000,
  CACHE_TIME: 11 * 60 * 1000,

  MIN_ADX: 20,
  MIN_SIGNAL_SCORE: 70,

  MAX_ENTRY_DISTANCE_ATR: 0.65,
  BREAKOUT_BUFFER_ATR: 0.05,
  RETEST_TOLERANCE_ATR: 0.15,

  MIN_RETEST_BODY_ATR: 0.20,
  MIN_RETEST_BODY_RATIO: 50,

  MAX_RETEST_AGE: 15,
  MAX_BREAKOUT_AGE: 20,

  MAX_VOLATILITY_MULTIPLIER: 2.5,
  PIVOT_LEFT: 3,
  PIVOT_RIGHT: 3,

  TRADE_DURATION_SECONDS: 60,
  TRADE_DURATION: "دقيقة واحدة",

  RSI_OVERBOUGHT: 72,
  RSI_OVERSOLD: 28,

  MAX_SENT_KEYS: 500,
  RESULT_CHECK_INTERVAL: 15000
};

// ======================================================
// 2. GLOBAL STATE
// ======================================================

const selectedMarketByChat = new Map();
const monitorSubscribers = new Set();
const marketCache = new Map();
const inFlightRequests = new Map();
const sentSignalKeys = new Map();

const pendingTrades = new Map();
const signalLocks = new Set();

let monitorTimer = null;
let resultTimer = null;
let isMonitorRunning = false;
let isResultCheckRunning = false;

// ======================================================
// 3. GENERAL HELPERS
// ======================================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function round(value, digits = 5) {
  if (!Number.isFinite(Number(value))) return "غير متاح";
  return Number(value).toFixed(digits);
}

function average(values) {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function getMarketKey(chatId) {
  return selectedMarketByChat.get(String(chatId)) || "GOLD";
}

function getChatSentKeys(chatId) {
  const id = String(chatId);

  if (!sentSignalKeys.has(id)) {
    sentSignalKeys.set(id, new Set());
  }

  return sentSignalKeys.get(id);
}

function wasSignalSent(chatId, key) {
  return getChatSentKeys(chatId).has(key);
}

function markSignalSent(chatId, key) {
  const set = getChatSentKeys(chatId);
  set.add(key);

  while (set.size > CONFIG.MAX_SENT_KEYS) {
    set.delete(set.values().next().value);
  }
}

function formatDate(timestamp) {
  if (!timestamp) return "غير متاح";

  return new Date(timestamp).toLocaleString("en-GB", {
    timeZone: "UTC",
    hour12: false
  }) + " UTC";
}

function parseUtcDate(value) {
  if (!value) return NaN;

  let text = String(value).trim();

  if (!/[zZ]|[+-]\d{2}:\d{2}$/.test(text)) {
    text += "Z";
  }

  return Date.parse(text);
}

function digitsForMarket(symbol) {
  if (symbol.includes("JPY")) return 3;
  if (symbol.includes("XAU")) return 2;
  if (symbol.includes("SOL")) return 3;
  return 5;
}

function makeSignalKey(marketKey, setupKey) {
  return `${marketKey}_${setupKey}`;
}

// ======================================================
// 4. SUPABASE REST CONNECTION
// ======================================================

const SUPABASE_ENABLED = Boolean(
  SUPABASE_URL && SUPABASE_SECRET_KEY
);

function supabaseHeaders(extra = {}) {
  return {
    apikey: SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
    "Content-Type": "application/json",
    ...extra
  };
}

async function supabaseInsert(payload) {
  if (!SUPABASE_ENABLED) {
    throw new Error("Supabase environment variables are missing");
  }

  const response = await axios.post(
    `${SUPABASE_URL}/rest/v1/trade_results`,
    payload,
    {
      headers: supabaseHeaders({
        Prefer: "return=representation"
      }),
      timeout: 20000
    }
  );

  return response.data;
}

async function supabaseUpdate(chatId, signalKey, payload) {
  if (!SUPABASE_ENABLED) {
    throw new Error("Supabase is not configured");
  }

  const params = new URLSearchParams();
  params.set("Chat-id", `eq.${chatId}`);
  params.set("Signal-key", `eq.${signalKey}`);

  const response = await axios.patch(
    `${SUPABASE_URL}/rest/v1/trade_results?${params.toString()}`,
    payload,
    {
      headers: supabaseHeaders({
        Prefer: "return=representation"
      }),
      timeout: 20000
    }
  );

  return response.data;
}

async function supabaseGet(paramsObject = {}) {
  if (!SUPABASE_ENABLED) {
    throw new Error("Supabase is not configured");
  }

  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(paramsObject)) {
    params.set(key, value);
  }

  const response = await axios.get(
    `${SUPABASE_URL}/rest/v1/trade_results?${params.toString()}`,
    {
      headers: supabaseHeaders(),
      timeout: 20000
    }
  );

  return response.data;
}

// ======================================================
// 5. TWELVE DATA CANDLES
// ======================================================

async function getCandles(marketKey, forceRefresh = false) {
  const market = MARKETS[marketKey];

  if (!market) throw new Error("سوق غير معروف");

  const cached = marketCache.get(marketKey);

  if (
    !forceRefresh &&
    cached &&
    Date.now() - cached.time < CONFIG.CACHE_TIME
  ) {
    return cached.candles;
  }

  if (inFlightRequests.has(marketKey)) {
    return inFlightRequests.get(marketKey);
  }

  const request = (async () => {
    try {
      const response = await axios.get(`${API_URL}/time_series`, {
        params: {
          symbol: market.symbol,
          interval: CONFIG.INTERVAL,
          outputsize: CONFIG.OUTPUT_SIZE,
          timezone: "UTC",
          apikey: TWELVE_DATA_API_KEY
        },
        timeout: 20000
      });

      const data = response.data;

      if (
        data.status === "error" ||
        data.code ||
        !Array.isArray(data.values)
      ) {
        throw new Error(data.message || "تعذر الحصول على بيانات السوق");
      }

      const now = Date.now();
      const candleDuration = 60 * 1000;

      const candles = data.values
        .map(item => ({
          time: parseUtcDate(item.datetime),
          datetime: item.datetime,
          open: Number(item.open),
          high: Number(item.high),
          low: Number(item.low),
          close: Number(item.close),
          volume: Number(item.volume || 0)
        }))
        .filter(c =>
          Number.isFinite(c.time) &&
          Number.isFinite(c.open) &&
          Number.isFinite(c.high) &&
          Number.isFinite(c.low) &&
          Number.isFinite(c.close) &&
          c.high >= c.low &&
          c.high >= Math.max(c.open, c.close) &&
          c.low <= Math.min(c.open, c.close) &&
          c.time + candleDuration <= now
        )
        .sort((a, b) => a.time - b.time);

      const unique = [];
      const seen = new Set();

      for (const candle of candles) {
        if (!seen.has(candle.time)) {
          seen.add(candle.time);
          unique.push(candle);
        }
      }

      if (unique.length < 100) {
        throw new Error(`عدد الشموع المكتملة غير كافٍ: ${unique.length}`);
      }

      marketCache.set(marketKey, {
        time: Date.now(),
        candles: unique
      });

      return unique;
    } finally {
      inFlightRequests.delete(marketKey);
    }
  })();

  inFlightRequests.set(marketKey, request);
  return request;
}

// ======================================================
// 6. TECHNICAL INDICATORS
// ======================================================

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let result = average(values.slice(0, period));

  for (let i = period; i < values.length; i++) {
    result = (values[i] - result) * multiplier + result;
  }

  return result;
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

    avgGain = (
      avgGain * (period - 1) + Math.max(change, 0)
    ) / period;

    avgLoss = (
      avgLoss * (period - 1) + Math.max(-change, 0)
    ) / period;
  }

  if (avgLoss === 0) return 100;

  return 100 - 100 / (1 + avgGain / avgLoss);
}

function calculateATR(candles, period = 14) {
  if (candles.length <= period) return null;

  const trs = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    trs.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }

  let atr = average(trs.slice(0, period));

  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }

  return atr;
}

function calculateADX(candles, period = 14) {
  if (candles.length < period * 2 + 2) return null;

  const tr = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const upMove = current.high - previous.high;
    const downMove = previous.low - current.low;

    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);

    tr.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }

  let smoothTR = tr.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothPlus = plusDM.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothMinus = minusDM.slice(0, period).reduce((a, b) => a + b, 0);

  const dxValues = [];

  for (let i = period; i < tr.length; i++) {
    if (i > period) {
      smoothTR = smoothTR - smoothTR / period + tr[i];
      smoothPlus = smoothPlus - smoothPlus / period + plusDM[i];
      smoothMinus = smoothMinus - smoothMinus / period + minusDM[i];
    }

    const plusDI = smoothTR ? 100 * smoothPlus / smoothTR : 0;
    const minusDI = smoothTR ? 100 * smoothMinus / smoothTR : 0;
    const total = plusDI + minusDI;

    dxValues.push(
      total ? 100 * Math.abs(plusDI - minusDI) / total : 0
    );
  }

  if (dxValues.length < period) return null;

  let adx = average(dxValues.slice(0, period));

  for (let i = period; i < dxValues.length; i++) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
  }

  const plusDI = smoothTR ? 100 * smoothPlus / smoothTR : 0;
  const minusDI = smoothTR ? 100 * smoothMinus / smoothTR : 0;

  return { adx, plusDI, minusDI };
}

function calculateStochastic(candles, period = 14) {
  if (candles.length < period + 3) return null;

  const recent = candles.slice(-period);
  const highest = Math.max(...recent.map(c => c.high));
  const lowest = Math.min(...recent.map(c => c.low));
  const close = candles[candles.length - 1].close;

  const k = highest === lowest
    ? 50
    : 100 * (close - lowest) / (highest - lowest);

  const previousKs = [];

  for (let i = candles.length - 3; i < candles.length; i++) {
    const slice = candles.slice(i - period + 1, i + 1);
    const high = Math.max(...slice.map(c => c.high));
    const low = Math.min(...slice.map(c => c.low));

    previousKs.push(
      high === low ? 50 :
      100 * (candles[i].close - low) / (high - low)
    );
  }

  return {
    k,
    d: average(previousKs.slice(-3))
  };
}

function calculateBollinger(values, period = 20) {
  if (values.length < period) return null;

  const recent = values.slice(-period);
  const middle = average(recent);
  const variance = average(
    recent.map(v => (v - middle) ** 2)
  );
  const deviation = Math.sqrt(variance);

  return {
    upper: middle + 2 * deviation,
    middle,
    lower: middle - 2 * deviation,
    width: middle ? 4 * deviation / middle * 100 : 0
  };
}

function calculateIndicators(candles) {
  const closes = candles.map(c => c.close);
  const last = candles[candles.length - 1];

  const result = {
    price: last.close,
    ema9: ema(closes, 9),
    ema21: ema(closes, 21),
    ema50: ema(closes, 50),
    ema200: ema(closes, 200),
    rsi: calculateRSI(closes, 14),
    atr: calculateATR(candles, 14),
    adxData: calculateADX(candles, 14),
    stochastic: calculateStochastic(candles, 14),
    bollinger: calculateBollinger(closes, 20),
    lastCandle: last,
    _candles: candles
  };

  if (
    Object.values(result).some(v => v === null || v === undefined) ||
    !Number.isFinite(result.price) ||
    !Number.isFinite(result.atr) ||
    result.atr <= 0
  ) {
    throw new Error("تعذر حساب المؤشرات بشكل موثوق");
  }

  return result;
}

// ======================================================
// 7. SUPPORT AND RESISTANCE
// ======================================================

function findPivotLevels(candles) {
  const levels = [];
  const left = CONFIG.PIVOT_LEFT;
  const right = CONFIG.PIVOT_RIGHT;

  for (let i = left; i < candles.length - right; i++) {
    const candle = candles[i];

    const leftCandles = candles.slice(i - left, i);
    const rightCandles = candles.slice(i + 1, i + right + 1);

    const isHigh =
      leftCandles.every(c => candle.high > c.high) &&
      rightCandles.every(c => candle.high >= c.high);

    const isLow =
      leftCandles.every(c => candle.low < c.low) &&
      rightCandles.every(c => candle.low <= c.low);

    const confirmedAt = i + right;

    if (isHigh) {
      levels.push({
        type: "RESISTANCE",
        price: candle.high,
        pivotIndex: i,
        confirmedAt
      });
    }

    if (isLow) {
      levels.push({
        type: "SUPPORT",
        price: candle.low,
        pivotIndex: i,
        confirmedAt
      });
    }
  }

  return levels;
}

// ======================================================
// 8. BREAKOUT AND RETEST
// ======================================================

function candleBodyQuality(candle, direction, atr) {
  const body = Math.abs(candle.close - candle.open);
  const range = candle.high - candle.low;
  const ratio = range > 0 ? body / range * 100 : 0;

  const correctDirection = direction === "CALL"
    ? candle.close > candle.open
    : candle.close < candle.open;

  return {
    body,
    ratio,
    valid:
      correctDirection &&
      body >= atr * CONFIG.MIN_RETEST_BODY_ATR &&
      ratio >= CONFIG.MIN_RETEST_BODY_RATIO
  };
}

function evaluateCandidate(candles, level, breakoutIndex, direction) {
  const breakout = candles[breakoutIndex];
  const atr = calculateATR(
    candles.slice(0, breakoutIndex + 1),
    14
  );

  if (!atr || atr <= 0) return null;

  const buffer = atr * CONFIG.BREAKOUT_BUFFER_ATR;
  const tolerance = atr * CONFIG.RETEST_TOLERANCE_ATR;

  const confirmed = direction === "CALL"
    ? breakout.close > level.price + buffer
    : breakout.close < level.price - buffer;

  if (!confirmed) return null;

  const setupKey = [
    level.type,
    level.pivotIndex,
    breakout.time,
    direction
  ].join("_");

  const lastIndex = candles.length - 1;

  if (lastIndex - breakoutIndex > CONFIG.MAX_BREAKOUT_AGE) {
    return {
      key: setupKey,
      direction,
      status: "EXPIRED",
      level: level.price,
      breakoutTime: breakout.time,
      breakoutIndex,
      retestTime: null
    };
  }

  let firstTouch = null;

  for (let j = breakoutIndex + 1; j <= lastIndex; j++) {
    const candle = candles[j];

    const failed = direction === "CALL"
      ? candle.close < level.price - buffer
      : candle.close > level.price + buffer;

    if (failed) {
      return {
        key: setupKey,
        direction,
        status: "FAILED",
        level: level.price,
        breakoutTime: breakout.time,
        breakoutIndex,
        retestTime: null
      };
    }

    const touched =
      candle.low <= level.price + tolerance &&
      candle.high >= level.price - tolerance;

    if (touched) {
      firstTouch = { candle, index: j };
      break;
    }
  }

  if (!firstTouch) {
    return {
      key: setupKey,
      direction,
      status: "WAITING_FOR_RETEST",
      level: level.price,
      breakoutTime: breakout.time,
      breakoutIndex,
      retestTime: null
    };
  }

  const touch = firstTouch.candle;
  const touchAge = lastIndex - firstTouch.index;
  const quality = candleBodyQuality(touch, direction, atr);

  if (touchAge > CONFIG.MAX_RETEST_AGE) {
    return {
      key: setupKey,
      direction,
      status: "EXPIRED",
      level: level.price,
      breakoutTime: breakout.time,
      breakoutIndex,
      retestTime: touch.time
    };
  }

  if (!quality.valid) {
    return {
      key: setupKey,
      direction,
      status: "RETEST_IN_PROGRESS",
      level: level.price,
      breakoutTime: breakout.time,
      breakoutIndex,
      retestTime: touch.time
    };
  }

  return {
    key: setupKey,
    direction,
    status: "VALID_RETEST",
    level: level.price,
    breakoutTime: breakout.time,
    breakoutIndex,
    retestTime: touch.time
  };
}

function detectBreakoutRetest(candles) {
  const levels = findPivotLevels(candles);
  const candidates = [];

  for (let i = 2; i < candles.length; i++) {
    const previous = candles[i - 1];
    const current = candles[i];

    for (const level of levels) {
      if (level.confirmedAt >= i) continue;

      const localATR = calculateATR(
        candles.slice(0, i + 1),
        14
      );

      if (!localATR) continue;

      const buffer = localATR * CONFIG.BREAKOUT_BUFFER_ATR;

      if (
        level.type === "RESISTANCE" &&
        previous.close <= level.price + buffer &&
        current.close > level.price + buffer
      ) {
        const candidate = evaluateCandidate(
          candles, level, i, "CALL"
        );

        if (candidate) candidates.push(candidate);
      }

      if (
        level.type === "SUPPORT" &&
        previous.close >= level.price - buffer &&
        current.close < level.price - buffer
      ) {
        const candidate = evaluateCandidate(
          candles, level, i, "PUT"
        );

        if (candidate) candidates.push(candidate);
      }
    }
  }

  const priority = {
    VALID_RETEST: 5,
    RETEST_IN_PROGRESS: 4,
    WAITING_FOR_RETEST: 3,
    FAILED: 2,
    EXPIRED: 1
  };

  candidates.sort((a, b) => {
    const difference =
      (priority[b.status] || 0) -
      (priority[a.status] || 0);

    if (difference !== 0) return difference;

    return b.breakoutIndex - a.breakoutIndex;
  });

  return candidates[0] || {
    status: "NO_SETUP",
    direction: null,
    key: null,
    level: null,
    breakoutTime: null,
    retestTime: null
  };
}

// ======================================================
// 9. TECHNICAL SCORE
// ======================================================

function calculateTechnicalScore(indicators) {
  const {
    ema9, ema21, ema50, ema200,
    rsi, atr, adxData, stochastic,
    price, lastCandle, _candles
  } = indicators;

  let callScore = 0;
  let putScore = 0;

  if (ema9 > ema21) callScore += 15;
  if (ema9 < ema21) putScore += 15;

  if (ema21 > ema50) callScore += 10;
  if (ema21 < ema50) putScore += 10;

  if (price > ema200) callScore += 10;
  if (price < ema200) putScore += 10;

  if (rsi >= 50 && rsi <= 68) callScore += 10;
  if (rsi <= 50 && rsi >= 32) putScore += 10;

  if (adxData.adx >= CONFIG.MIN_ADX) {
    if (adxData.plusDI > adxData.minusDI) callScore += 15;
    if (adxData.minusDI > adxData.plusDI) putScore += 15;
  }

  if (stochastic.k > stochastic.d && stochastic.k < 80) {
    callScore += 10;
  }

  if (stochastic.k < stochastic.d && stochastic.k > 20) {
    putScore += 10;
  }

  if (lastCandle.close > lastCandle.open) callScore += 10;
  if (lastCandle.close < lastCandle.open) putScore += 10;

  const volatilityValues = [];

  for (let i = 30; i < Math.min(60, _candles.length); i++) {
    const sample = calculateATR(_candles.slice(0, i + 1), 14);

    if (sample) volatilityValues.push(sample);
  }

  const normalATR = average(volatilityValues);

  const volatilityOK =
    !normalATR ||
    atr <= normalATR * CONFIG.MAX_VOLATILITY_MULTIPLIER;

  const score = Math.max(callScore, putScore);

  const technicalDirection = callScore > putScore
    ? "CALL"
    : putScore > callScore
      ? "PUT"
      : null;

  return {
    score: clamp(score, 0, 100),
    callScore,
    putScore,
    technicalDirection,
    volatilityOK
  };
}

// ======================================================
// 10. MARKET ANALYSIS
// ======================================================

async function analyzeMarket(marketKey, forceRefresh = false) {
  const market = MARKETS[marketKey];

  if (!market) throw new Error("السوق غير موجود");

  const candles = await getCandles(marketKey, forceRefresh);
  const indicators = calculateIndicators(candles);

  const setup = detectBreakoutRetest(candles);
  const technical = calculateTechnicalScore(indicators);

  const distanceATR = setup.level !== null
    ? Math.abs(indicators.price - setup.level) / indicators.atr
    : null;

  const directionMatches =
    setup.direction &&
    setup.direction === technical.technicalDirection;

  const entryDistanceOK =
    distanceATR !== null &&
    distanceATR <= CONFIG.MAX_ENTRY_DISTANCE_ATR;

  const adxOK = indicators.adxData.adx >= CONFIG.MIN_ADX;

  const signalValid =
    setup.status === "VALID_RETEST" &&
    directionMatches &&
    entryDistanceOK &&
    adxOK &&
    technical.volatilityOK &&
    technical.score >= CONFIG.MIN_SIGNAL_SCORE;

  const signal = signalValid
    ? {
        direction: setup.direction,
        key: setup.key,
        score: technical.score,
        price: indicators.price,
        candleTime: indicators.lastCandle.time
      }
    : null;

  return {
    marketKey,
    market,
    candles,
    indicators,
    setup,
    technical,
    distanceATR,
    signal,
    checkedAt: Date.now()
  };
}

// ======================================================
// 11. REPORT
// ======================================================

function setupStatusArabic(status) {
  const labels = {
    VALID_RETEST: "إعادة اختبار مؤكدة",
    RETEST_IN_PROGRESS: "حدثت ملامسة وتنتظر التأكيد",
    WAITING_FOR_RETEST: "بانتظار إعادة الاختبار",
    FAILED: "اختراق فاشل",
    EXPIRED: "انتهت صلاحية المرشح",
    NO_SETUP: "لا يوجد اختراق مؤهل"
  };

  return labels[status] || status;
}

function directionArabic(direction) {
  if (direction === "CALL") return "CALL صعود";
  if (direction === "PUT") return "PUT هبوط";
  return "لا توجد إشارة";
}

function buildReport(result) {
  const { market, indicators, setup, technical, signal } = result;

  const digits = digitsForMarket(market.symbol);
  const adx = indicators.adxData;

  let text = `📊 SMART IQ SIGNALS 30 - V3\n\n`;
  text += `السوق: ${market.name}\n`;
  text += `الرمز: ${market.symbol}\n\n`;
  text += `💰 السعر: ${round(indicators.price, digits)}\n\n`;

  text += `📈 المؤشرات الفنية\n`;
  text += `EMA 9: ${round(indicators.ema9, digits)}\n`;
  text += `EMA 21: ${round(indicators.ema21, digits)}\n`;
  text += `EMA 50: ${round(indicators.ema50, digits)}\n`;
  text += `EMA 200: ${round(indicators.ema200, digits)}\n`;
  text += `RSI 14: ${round(indicators.rsi, 2)}\n`;
  text += `ADX 14: ${round(adx.adx, 2)}\n`;
  text += `+DI: ${round(adx.plusDI, 2)}\n`;
  text += `-DI: ${round(adx.minusDI, 2)}\n`;
  text += `Stochastic K: ${round(indicators.stochastic.k, 2)}\n`;
  text += `Stochastic D: ${round(indicators.stochastic.d, 2)}\n`;
  text += `ATR 14: ${round(indicators.atr, digits)}\n`;
  text += `Bollinger width: ${round(indicators.bollinger.width, 3)}%\n\n`;

  text += `🧭 تحليل الاختراق وإعادة الاختبار\n`;
  text += `الحالة: ${setupStatusArabic(setup.status)}\n`;

  if (setup.level !== null && setup.level !== undefined) {
    text += `مستوى الاختراق: ${round(setup.level, digits)}\n`;
  }

  if (setup.breakoutTime) {
    text += `وقت الاختراق: ${formatDate(setup.breakoutTime)}\n`;
  }

  if (setup.retestTime) {
    text += `وقت الملامسة: ${formatDate(setup.retestTime)}\n`;
  }

  text += `\n🎯 التقييم الفني: ${technical.score}/100\n`;
  text += `الاتجاه الفني: ${directionArabic(technical.technicalDirection)}\n`;

  if (result.distanceATR !== null) {
    text += `المسافة عن المستوى: ${round(result.distanceATR, 2)} ATR\n`;
  }

  text += `\n`;

  if (signal) {
    text += `🚨 إشارة مؤهلة\n`;
    text += `الاتجاه: ${directionArabic(signal.direction)}\n`;
    text += `سعر الدخول المرجعي: ${round(signal.price, digits)}\n`;
    text += `قوة التقييم: ${signal.score}/100\n`;
    text += `المدة المقترحة: ${CONFIG.TRADE_DURATION}\n`;
  } else {
    text += `⏳ لا توجد إشارة دخول مستوفية للشروط حالياً.\n`;
  }

  text += `\n⏱ فاصل البيانات: دقيقة واحدة\n`;
  text += `🕒 وقت التقرير: ${formatDate(result.checkedAt)}\n`;
  text += `\n⚠️ النتائج تقديرية وليست ضماناً للربح.`;

  return text;
}

// ======================================================
// 12. PRICE AT EXPIRY
// ======================================================

async function getCurrentPrice(marketKey) {
  const market = MARKETS[marketKey];

  const response = await axios.get(`${API_URL}/price`, {
    params: {
      symbol: market.symbol,
      apikey: TWELVE_DATA_API_KEY
    },
    timeout: 20000
  });

  const data = response.data;

  if (
    data.status === "error" ||
    data.code ||
    !Number.isFinite(Number(data.price))
  ) {
    throw new Error(data.message || "تعذر الحصول على سعر الخروج");
  }

  return {
    price: Number(data.price),
    time: Date.now()
  };
}

// ======================================================
// 13. SAVE SIGNAL TO SUPABASE
// ======================================================

async function saveTrade(trade) {
  const entry = trade.entryPrice;
  const expiry = trade.expiryTime;
  const direction = trade.direction;
  const duration = CONFIG.TRADE_DURATION_SECONDS;

  const payload = {
    "Chat-id": Number(trade.chatId),
    "Signal-key": trade.signalKey,
    "Market-key": trade.marketKey,
    "Symbol": trade.symbol,

    "Trade direction": direction,
    "Trade entry price": entry,
    "Trade exit price": null,
    "Trade duration second": duration,
    "Trade status": "OPEN",
    "Trade result": "PENDING",
    "Trade profit": null,
    "Trade entry time": new Date(trade.entryTime).toISOString(),
    "Trade expiry time": new Date(expiry).toISOString(),
    "Evaluated-at": null,
    "Score": trade.score,

    // أعمدة V2 القديمة إن كانت موجودة
    "Market": trade.marketName,
    "Result": "PENDING",
    "Profit": null,
    "Entry-price": entry,
    "Exsit-price": null,
    "Direction": direction,
    "Duration-seconds": duration,
    "Status": "OPEN",
    "Entry-time": new Date(trade.entryTime).toISOString(),
    "Expiry-time": new Date(expiry).toISOString()
  };

  return supabaseInsert(payload);
}

// ======================================================
// 14. REGISTER AND SEND SIGNAL
// ======================================================

async function sendSignalIfNew(chatId, result) {
  if (!result.signal) return false;

  const signalKey = makeSignalKey(
    result.marketKey,
    result.signal.key
  );

  if (wasSignalSent(chatId, signalKey)) return false;

  const lockKey = `${chatId}_${signalKey}`;

  if (signalLocks.has(lockKey)) return false;

  signalLocks.add(lockKey);

  try {
    const entryTime = Date.now();
    const expiryTime =
      entryTime + CONFIG.TRADE_DURATION_SECONDS * 1000;

    const trade = {
      chatId: String(chatId),
      signalKey,
      marketKey: result.marketKey,
      marketName: result.market.name,
      symbol: result.market.symbol,
      direction: result.signal.direction,
      entryPrice: result.signal.price,
      exitPrice: null,
      score: result.signal.score,
      entryTime,
      expiryTime,
      status: "OPEN",
      result: "PENDING"
    };

    let saved = false;

    try {
      await saveTrade(trade);
      saved = true;
    } catch (error) {
      console.error(
        "Supabase insert error:",
        error.response?.data || error.message
      );
    }

    const report = buildReport(result);

    const trackingMessage =
      `\n\n🧾 رقم الإشارة: ${signalKey}\n` +
      `🗃 حفظ قاعدة البيانات: ${saved ? "تم" : "تعذر الحفظ"}\n` +
      `⏳ سيتم تقييم السعر بعد انتهاء المدة.`;

    await bot.sendMessage(chatId, report + trackingMessage);

    markSignalSent(chatId, signalKey);

    if (saved) {
      pendingTrades.set(lockKey, trade);
    }

    return true;
  } finally {
    signalLocks.delete(lockKey);
  }
}

// ======================================================
// 15. EVALUATE EXPIRED TRADES
// ======================================================

async function evaluateTrade(trade, lockKey) {
  if (trade.status !== "OPEN") return;

  if (Date.now() < trade.expiryTime) return;

  try {
    const quote = await getCurrentPrice(trade.marketKey);

    const exitPrice = quote.price;
    const entryPrice = trade.entryPrice;

    let outcome = "DRAW";

    if (trade.direction === "CALL") {
      if (exitPrice > entryPrice) outcome = "WIN";
      if (exitPrice < entryPrice) outcome = "LOSS";
    } else if (trade.direction === "PUT") {
      if (exitPrice < entryPrice) outcome = "WIN";
      if (exitPrice > entryPrice) outcome = "LOSS";
    }

    const priceDifference = exitPrice - entryPrice;

    trade.exitPrice = exitPrice;
    trade.status = "CLOSED";
    trade.result = outcome;
    trade.evaluatedAt = Date.now();

    const updatePayload = {
      "Trade exit price": exitPrice,
      "Trade status": "CLOSED",
      "Trade result": outcome,
      "Trade profit": priceDifference,
      "Evaluated-at": new Date(trade.evaluatedAt).toISOString(),

      "Exsit-price": exitPrice,
      "Status": "CLOSED",
      "Result": outcome,
      "Profit": priceDifference
    };

    await supabaseUpdate(
      trade.chatId,
      trade.signalKey,
      updatePayload
    );

    const digits = digitsForMarket(trade.symbol);

    const message =
      `📋 نتيجة الإشارة\n\n` +
      `السوق: ${trade.marketName}\n` +
      `الرمز: ${trade.symbol}\n` +
      `الاتجاه: ${directionArabic(trade.direction)}\n\n` +
      `سعر الدخول: ${round(entryPrice, digits)}\n` +
      `سعر الخروج: ${round(exitPrice, digits)}\n\n` +
      `النتيجة: ${outcome}\n` +
      `فرق السعر: ${round(priceDifference, digits)}\n\n` +
      `🕒 وقت التقييم: ${formatDate(trade.evaluatedAt)}\n` +
      `📡 مصدر السعر: Twelve Data\n\n` +
      `⚠️ نتيجة تقديرية وليست نتيجة منصة IQ Option.`;

    await bot.sendMessage(trade.chatId, message);

    pendingTrades.delete(lockKey);

  } catch (error) {
    console.error(
      "Trade evaluation error:",
      error.response?.data || error.message
    );

    // لا نضع WIN أو LOSS عند تعذر جلب سعر الخروج.
    // نعيد المحاولة في دورة التقييم التالية.
  }
}

async function runResultCheck() {
  if (isResultCheckRunning) return;

  isResultCheckRunning = true;

  try {
    for (const [lockKey, trade] of pendingTrades.entries()) {
      if (Date.now() >= trade.expiryTime) {
        await evaluateTrade(trade, lockKey);
        await sleep(500);
      }
    }
  } finally {
    isResultCheckRunning = false;
  }
}

function startResultMonitor() {
  if (resultTimer) return;

  resultTimer = setInterval(
    runResultCheck,
    CONFIG.RESULT_CHECK_INTERVAL
  );

  console.log("Trade result monitor started");
}

// ======================================================
// 16. STATS AND HISTORY
// ======================================================

async function getUserTrades(chatId, limit = 100) {
  return supabaseGet({
    select: "*",
    "Chat-id": `eq.${chatId}`,
    order: "Trade entry time.desc",
    limit: String(limit)
  });
}

function readTradeValue(row, newName, oldName) {
  return row[newName] ?? row[oldName] ?? null;
}

bot.onText(/\/stats(?:@\w+)?/, async msg => {
  const chatId = msg.chat.id;

  if (!SUPABASE_ENABLED) {
    await bot.sendMessage(chatId, "قاعدة Supabase غير مهيأة.");
    return;
  }

  await bot.sendMessage(chatId, "⏳ جارٍ حساب الإحصائيات...");

  try {
    const rows = await getUserTrades(chatId, 1000);

    const closed = rows.filter(row => {
      const status = readTradeValue(
        row, "Trade status", "Status"
      );

      return status === "CLOSED";
    });

    const wins = closed.filter(row =>
      readTradeValue(row, "Trade result", "Result") === "WIN"
    ).length;

    const losses = closed.filter(row =>
      readTradeValue(row, "Trade result", "Result") === "LOSS"
    ).length;

    const draws = closed.filter(row =>
      readTradeValue(row, "Trade result", "Result") === "DRAW"
    ).length;

    const evaluated = wins + losses + draws;
    const winRate = evaluated
      ? wins / evaluated * 100
      : 0;

    const pending = rows.filter(row =>
      readTradeValue(row, "Trade status", "Status") === "OPEN"
    ).length;

    const text =
      `📊 إحصائيات SMART IQ SIGNALS 30\n\n` +
      `إجمالي الصفقات المغلقة: ${closed.length}\n` +
      `🟢 WIN: ${wins}\n` +
      `🔴 LOSS: ${losses}\n` +
      `🟡 DRAW: ${draws}\n` +
      `⏳ قيد التقييم: ${pending}\n\n` +
      `نسبة الفوز: ${winRate.toFixed(2)}%\n\n` +
      `📡 الإحصائيات مبنية على نتائج Twelve Data المسجلة.`;

    await bot.sendMessage(chatId, text);

  } catch (error) {
    console.error(
      "Stats error:",
      error.response?.data || error.message
    );

    await bot.sendMessage(
      chatId,
      "تعذر قراءة الإحصائيات من Supabase. راجع سجل Render."
    );
  }
});

bot.onText(/\/history(?:@\w+)?/, async msg => {
  const chatId = msg.chat.id;

  if (!SUPABASE_ENABLED) {
    await bot.sendMessage(chatId, "قاعدة Supabase غير مهيأة.");
    return;
  }

  try {
    const rows = await getUserTrades(chatId, 10);

    if (!rows.length) {
      await bot.sendMessage(chatId, "لا توجد صفقات مسجلة حتى الآن.");
      return;
    }

    let text = "📚 آخر 10 صفقات\n\n";

    for (const row of rows) {
      const market =
        row.Symbol || row.Market || row["Market-key"] || "غير معروف";

      const direction = readTradeValue(
        row, "Trade direction", "Direction"
      ) || "غير معروف";

      const result = readTradeValue(
        row, "Trade result", "Result"
      ) || "غير معروف";

      const entry = readTradeValue(
        row, "Trade entry price", "Entry-price"
      );

      const exit = readTradeValue(
        row, "Trade exit price", "Exsit-price"
      );

      const status = readTradeValue(
        row, "Trade status", "Status"
      ) || "غير معروف";

      text += `السوق: ${market}\n`;
      text += `الاتجاه: ${direction}\n`;
      text += `الدخول: ${entry ?? "غير متاح"}\n`;
      text += `الخروج: ${exit ?? "لم يتم"}\n`;
      text += `الحالة: ${status}\n`;
      text += `النتيجة: ${result}\n`;
      text += `──────────────\n`;
    }

    await bot.sendMessage(chatId, text);

  } catch (error) {
    console.error(
      "History error:",
      error.response?.data || error.message
    );

    await bot.sendMessage(
      chatId,
      "تعذر قراءة سجل الصفقات من Supabase."
    );
  }
});

// ======================================================
// 17. TELEGRAM COMMANDS
// ======================================================

bot.onText(/\/start(?:@\w+)?/, async msg => {
  const chatId = msg.chat.id;

  selectedMarketByChat.set(String(chatId), "GOLD");

  const welcome =
    `أهلاً بك في SMART IQ SIGNALS 30 - V3\n\n` +
    `البوت جاهز لتحليل الأسواق وتسجيل نتائج الإشارات.\n\n` +
    `الأوامر المتاحة:\n` +
    `/markets - عرض الأسواق\n` +
    `/market GOLD - اختيار السوق\n` +
    `/analyze - تحليل السوق المختار\n` +
    `/analyzeall - تحليل جميع الأسواق\n` +
    `/startmonitor - بدء المراقبة\n` +
    `/stopmonitor - إيقاف المراقبة\n` +
    `/status - حالة المراقبة\n` +
    `/stats - إحصائيات الصفقات\n` +
    `/history - سجل الصفقات\n` +
    `/myid - رقم المحادثة`;

  await bot.sendMessage(chatId, welcome);
});

bot.onText(/\/myid(?:@\w+)?/, async msg => {
  await bot.sendMessage(
    msg.chat.id,
    `رقم المحادثة: ${msg.chat.id}`
  );
});

bot.onText(/\/markets(?:@\w+)?/, async msg => {
  let text = "📊 الأسواق المتاحة:\n\n";

  for (const [key, market] of Object.entries(MARKETS)) {
    text += `${key} - ${market.name} (${market.symbol})\n`;
  }

  text += "\nلاختيار سوق اكتب مثلاً:\n/market GOLD";

  await bot.sendMessage(msg.chat.id, text);
});

bot.onText(
  /\/market(?:@\w+)?(?:\s+([A-Za-z0-9]+))?/,
  async (msg, match) => {
    const chatId = msg.chat.id;
    const key = match[1] ? match[1].toUpperCase() : null;

    if (!key) {
      await bot.sendMessage(
        chatId,
        "اكتب اسم السوق بعد الأمر، مثال:\n/market GOLD"
      );
      return;
    }

    if (!MARKETS[key]) {
      await bot.sendMessage(
        chatId,
        "السوق غير معروف. استخدم /markets."
      );
      return;
    }

    selectedMarketByChat.set(String(chatId), key);

    await bot.sendMessage(
      chatId,
      `تم اختيار ${MARKETS[key].name} (${MARKETS[key].symbol})`
    );
  }
);

bot.onText(/\/analyze(?:@\w+)?/, async msg => {
  const chatId = msg.chat.id;
  const key = getMarketKey(chatId);

  await bot.sendMessage(chatId, "⏳ جارٍ تحليل السوق...");

  try {
    const result = await analyzeMarket(key, true);

    if (result.signal) {
      await sendSignalIfNew(chatId, result);
    } else {
      await bot.sendMessage(chatId, buildReport(result));
    }
  } catch (error) {
    console.error("Analyze error:", key, error.message);

    await bot.sendMessage(
      chatId,
      `تعذر تحليل ${MARKETS[key].name}:\n${error.message}`
    );
  }
});

bot.onText(/\/analyzeall(?:@\w+)?/, async msg => {
  const chatId = msg.chat.id;

  await bot.sendMessage(
    chatId,
    "⏳ جارٍ تحليل الأسواق الخمسة..."
  );

  for (const key of Object.keys(MARKETS)) {
    try {
      const result = await analyzeMarket(key, false);

      if (result.signal) {
        await sendSignalIfNew(chatId, result);
      } else {
        await bot.sendMessage(chatId, buildReport(result));
      }
    } catch (error) {
      console.error("Analyze all error:", key, error.message);

      await bot.sendMessage(
        chatId,
        `تعذر تحليل ${MARKETS[key].name}: ${error.message}`
      );
    }

    await sleep(1200);
  }
});

// ======================================================
// 18. CENTRAL MONITOR
// ======================================================

async function runMonitorCycle() {
  if (isMonitorRunning) return;

  isMonitorRunning = true;

  try {
    const subscribers = [...monitorSubscribers];

    if (!subscribers.length) return;

    for (const key of Object.keys(MARKETS)) {
      let result;

      try {
        result = await analyzeMarket(key, false);
      } catch (error) {
        console.error("Monitor error:", key, error.message);
        continue;
      }

      for (const chatId of subscribers) {
        try {
          if (result.signal) {
            await sendSignalIfNew(chatId, result);
          }
        } catch (error) {
          console.error("Telegram send error:", error.message);
        }
      }

      await sleep(500);
    }
  } finally {
    isMonitorRunning = false;
  }
}

function startCentralMonitor() {
  if (monitorTimer) return;

  monitorTimer = setInterval(
    runMonitorCycle,
    CONFIG.MONITOR_INTERVAL
  );

  console.log("Central monitor started");
}

function stopCentralMonitorIfUnused() {
  if (monitorSubscribers.size === 0 && monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
    console.log("Central monitor stopped");
  }
}

bot.onText(/\/startmonitor(?:@\w+)?/, async msg => {
  const chatId = String(msg.chat.id);

  monitorSubscribers.add(chatId);
  startCentralMonitor();

  await bot.sendMessage(
    chatId,
    `✅ تم تفعيل المراقبة.\n\n` +
    `الأسواق: خمسة أسواق\n` +
    `دورة الفحص: كل 12 دقيقة\n` +
    `مدة الصفقة المقترحة: دقيقة واحدة\n` +
    `سيتم إرسال الإشارات المؤهلة فقط.\n\n` +
    `لإيقافها استخدم /stopmonitor`
  );

  runMonitorCycle().catch(error =>
    console.error("Initial monitor error:", error.message)
  );
});

bot.onText(/\/stopmonitor(?:@\w+)?/, async msg => {
  const chatId = String(msg.chat.id);

  monitorSubscribers.delete(chatId);
  stopCentralMonitorIfUnused();

  await bot.sendMessage(
    chatId,
    "⏸ تم إيقاف المراقبة لهذا الحساب."
  );
});

bot.onText(/\/status(?:@\w+)?/, async msg => {
  const chatId = String(msg.chat.id);
  const selected = getMarketKey(chatId);
  const active = monitorSubscribers.has(chatId);

  await bot.sendMessage(
    msg.chat.id,
    `📊 حالة SMART IQ SIGNALS 30 - V3\n\n` +
    `السوق المختار: ${MARKETS[selected].name}\n` +
    `المراقبة: ${active ? "مفعلة" : "متوقفة"}\n` +
    `المراقبة المركزية: ${monitorTimer ? "تعمل" : "متوقفة"}\n` +
    `عدد المشتركين: ${monitorSubscribers.size}\n` +
    `صفقات تنتظر التقييم: ${pendingTrades.size}\n` +
    `قاعدة البيانات: ${SUPABASE_ENABLED ? "مهيأة" : "غير مهيأة"}\n` +
    `دورة فحص الإشارات: 12 دقيقة`
  );
});

// ======================================================
// 19. ERROR HANDLERS
// ======================================================

bot.on("polling_error", error => {
  console.error("Telegram polling error:", error.message);
});

bot.on("error", error => {
  console.error("Telegram bot error:", error.message);
});

// ======================================================
// 20. HTTP SERVER FOR RENDER
// ======================================================

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8"
  });

  res.end("SMART IQ SIGNALS 30 - V3 is running");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`HTTP server listening on port ${PORT}`);
  console.log("SMART IQ SIGNALS 30 V3 is online");

  console.log(
    `Supabase: ${SUPABASE_ENABLED ? "configured" : "not configured"}`
  );

  startResultMonitor();
});

// ======================================================
// 21. SHUTDOWN
// ======================================================

function shutdown() {
  console.log("Shutdown requested");

  if (monitorTimer) clearInterval(monitorTimer);
  if (resultTimer) clearInterval(resultTimer);

  bot.stopPolling().catch(() => {});

  server.close(() => process.exit(0));

  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
