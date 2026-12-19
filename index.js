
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
const SUPABASE_ENABLED = Boolean(
  SUPABASE_URL && SUPABASE_SECRET_KEY
);
const PORT = process.env.PORT || 10000;
const MIN_ADX = 20;
const TRADE_DURATION = "دقيقة واحدة";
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
  if (!sentSignalKeys.has(id)) sentSignalKeys.set(id, new Set());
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
// 4. الاتصال بقاعدة بيانات Supabase
// ======================================================

function supabaseHeaders(extra = {}) {
  return {
    apikey: SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
    "Content-Type": "application/json",
    ...extra
  };
}

async function supabaseInsert(table, data) {
  if (!SUPABASE_ENABLED) {
    return {
      success: false,
      message: "Supabase غير مهيأة"
    };
  }

  try {
    const response = await axios.post(
      `${SUPABASE_URL}/rest/v1/${table}`,
      data,
      {
        headers: supabaseHeaders({
          Prefer: "return=representation"
        }),
        timeout: 15000
      }
    );

    return {
      success: true,
      data: response.data
    };
  } catch (error) {
    console.error(
      "Supabase Insert Error:",
      error.response?.data || error.message
    );

    return {
      success: false,
      error: error.response?.data || error.message
    };
  }
}

async function supabaseUpdate(table, filters, data) {
  if (!SUPABASE_ENABLED) {
    return {
      success: false,
      message: "Supabase غير مهيأة"
    };
  }

  try {
    const params = new URLSearchParams();

    for (const [key, value] of Object.entries(filters)) {
      params.append(key, `eq.${value}`);
    }

    const response = await axios.patch(
      `${SUPABASE_URL}/rest/v1/${table}?${params.toString()}`,
      data,
      {
        headers: supabaseHeaders({
          Prefer: "return=representation"
        }),
        timeout: 15000
      }
    );

    return {
      success: true,
      data: response.data
    };
  } catch (error) {
    console.error(
      "Supabase Update Error:",
      error.response?.data || error.message
    );

    return {
      success: false,
      error: error.response?.data || error.message
    };
  }
}

async function supabaseGet(table, filters = {}) {
  if (!SUPABASE_ENABLED) {
    return {
      success: false,
      data: []
    };
  }

  try {
    const params = new URLSearchParams();

    params.append("select", "*");

    for (const [key, value] of Object.entries(filters)) {
      params.append(key, value);
    }

    const response = await axios.get(
      `${SUPABASE_URL}/rest/v1/${table}?${params.toString()}`,
      {
        headers: supabaseHeaders(),
        timeout: 15000
      }
    );

    return {
      success: true,
      data: response.data
    };
  } catch (error) {
    console.error(
      "Supabase Get Error:",
      error.response?.data || error.message
    );

    return {
      success: false,
      data: [],
      error: error.response?.data || error.message
    };
  }
}


async function getStatisticsFromSupabase(chatId) {
  if (!SUPABASE_ENABLED) {
    return {
      success: false,
      message: "Supabase غير مهيأة"
    };
  }

  try {
    const allTrades = [];
    const pageSize = 1000;
    let offset = 0;

    // جلب السجلات على دفعات
    while (true) {
      const params = new URLSearchParams();

      params.append(
        "select",
        "chat_id,market,market_key,market_name,symbol,result"
      );

      params.append("chat_id", `eq.${chatId}`);
      params.append("result", "in.(WIN,LOSS,DRAW)");
      params.append("market", "neq.TEST");
      params.append("order", "created_at.asc");

      const response = await axios.get(
        `${SUPABASE_URL}/rest/v1/trade_results?${params.toString()}`,
        {
          headers: supabaseHeaders({
            "Range-Unit": "items",
            Range: `${offset}-${offset + pageSize - 1}`
          }),
          timeout: 20000
        }
      );

      if (!Array.isArray(response.data)) {
        throw new Error("صيغة بيانات الإحصائيات غير صحيحة");
      }

      allTrades.push(...response.data);

      if (response.data.length < pageSize) {
        break;
      }

      offset += pageSize;
    }

    // حساب النتائج الإجمالية
    const wins = allTrades.filter(
      trade => trade.result === "WIN"
    ).length;

    const losses = allTrades.filter(
      trade => trade.result === "LOSS"
    ).length;

    const draws = allTrades.filter(
      trade => trade.result === "DRAW"
    ).length;

    const total = wins + losses + draws;

    // نسبة الفوز لا تشمل صفقات التعادل
    const completedDecisiveTrades = wins + losses;

    const winRate = completedDecisiveTrades > 0
      ? (wins / completedDecisiveTrades) * 100
      : 0;

    // تجميع النتائج حسب السوق
    const marketGroups = new Map();

    for (const trade of allTrades) {
      const key = trade.market_key || trade.symbol || trade.market;

      if (!marketGroups.has(key)) {
        marketGroups.set(key, {
          name: trade.market_name || trade.market || key,
          symbol: trade.symbol || "غير محدد",
          wins: 0,
          losses: 0,
          draws: 0,
          total: 0
        });
      }

      const market = marketGroups.get(key);

      if (trade.result === "WIN") {
        market.wins++;
      } else if (trade.result === "LOSS") {
        market.losses++;
      } else if (trade.result === "DRAW") {
        market.draws++;
      }

      market.total++;
    }

    const markets = Array.from(
      marketGroups.values()
    ).map(market => {
      const decisive = market.wins + market.losses;

      return {
        ...market,
        winRate: decisive > 0
          ? (market.wins / decisive) * 100
          : 0
      };
    });

    return {
      success: true,
      total,
      wins,
      losses,
      draws,
      winRate,
      markets
    };

  } catch (error) {
    console.error(
      "Get Statistics From Supabase Error:",
      error.response?.data || error.message
    );

    return {
      success: false,
      message: error.response?.data || error.message
    };
  }
}





// ======================================================
// 5. جلب الشموع من Twelve Data
// ======================================================

const candleCacheV2 = new Map();
const candleRequestsV2 = new Map();

const CANDLE_CACHE_DURATION = 11 * 60 * 1000;

async function getCandles(marketKey, forceRefresh = false) {
  const market = MARKETS[marketKey];

  if (!market) {
    throw new Error(`السوق غير موجود: ${marketKey}`);
  }

  const symbol = market.symbol;
  const cacheKey = `${symbol}_1min`;

  if (!forceRefresh) {
    const cached = candleCacheV2.get(cacheKey);

    if (
      cached &&
      Date.now() - cached.timestamp < CANDLE_CACHE_DURATION
    ) {
      return cached.data;
    }

    if (candleRequestsV2.has(cacheKey)) {
      return candleRequestsV2.get(cacheKey);
    }
  }

  const requestPromise = (async () => {
    try {
      const response = await axios.get(
        "https://api.twelvedata.com/time_series",
        {
          params: {
            symbol,
            interval: "1min",
            outputsize: 250,
            timezone: "UTC",
            apikey: TWELVE_DATA_API_KEY
          },
          timeout: 20000
        }
      );

      if (
        !response.data ||
        !Array.isArray(response.data.values)
      ) {
        throw new Error(
          response.data?.message ||
          response.data?.code ||
          "لم تصل بيانات الشموع من Twelve Data"
        );
      }

      const values = response.data.values
        .map(item => ({
          time: item.datetime,
          open: Number(item.open),
          high: Number(item.high),
          low: Number(item.low),
          close: Number(item.close),
          volume: Number(item.volume || 0)
        }))
        .filter(candle =>
          Number.isFinite(candle.open) &&
          Number.isFinite(candle.high) &&
          Number.isFinite(candle.low) &&
          Number.isFinite(candle.close) &&
          candle.open > 0 &&
          candle.high > 0 &&
          candle.low > 0 &&
          candle.close > 0
        )
        .reverse();

      if (values.length < 2) {
        throw new Error("عدد الشموع المستلمة غير كافٍ");
      }

      // استبعاد الشمعة الحالية غير المكتملة
      const completedCandles = values.slice(0, -1);

      if (completedCandles.length < 100) {
        throw new Error(
          `عدد الشموع المكتملة غير كافٍ: ${completedCandles.length}`
        );
      }

      candleCacheV2.set(cacheKey, {
        timestamp: Date.now(),
        data: completedCandles
      });

      return completedCandles;

    } catch (error) {
      console.error(
        `Twelve Data Error (${symbol}):`,
        error.response?.data || error.message
      );

      throw error;
    } finally {
      candleRequestsV2.delete(cacheKey);
    }
  })();

  candleRequestsV2.set(cacheKey, requestPromise);

  return requestPromise;
}

// ======================================================
// 6. حساب المؤشرات الفنية
// ======================================================

function calculateEMA(values, period) {
  if (!Array.isArray(values) || values.length < period) {
    return null;
  }

  const multiplier = 2 / (period + 1);

  let ema = values
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * multiplier + ema;
  }

  return ema;
}

function calculateRSI(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) {
    return null;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);

    averageGain =
      (averageGain * (period - 1) + gain) / period;

    averageLoss =
      (averageLoss * (period - 1) + loss) / period;
  }

  if (averageLoss === 0) return 100;

  const rs = averageGain / averageLoss;

  return 100 - 100 / (1 + rs);
}

function calculateATR(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length <= period) {
    return null;
  }

  const trueRanges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const range1 = current.high - current.low;
    const range2 = Math.abs(current.high - previous.close);
    const range3 = Math.abs(current.low - previous.close);

    trueRanges.push(
      Math.max(range1, range2, range3)
    );
  }

  if (trueRanges.length < period) return null;

  let atr = trueRanges
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < trueRanges.length; i++) {
    atr =
      (atr * (period - 1) + trueRanges[i]) / period;
  }

  return atr;
}

function calculateADX(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period * 2 + 1) {
    return null;
  }

  const plusDM = [];
  const minusDM = [];
  const trueRanges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const upMove = current.high - previous.high;
    const downMove = previous.low - current.low;

    plusDM.push(
      upMove > downMove && upMove > 0 ? upMove : 0
    );

    minusDM.push(
      downMove > upMove && downMove > 0 ? downMove : 0
    );

    trueRanges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      )
    );
  }

  let smoothedTR = trueRanges
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0);

  let smoothedPlusDM = plusDM
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0);

  let smoothedMinusDM = minusDM
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0);

  const dxValues = [];

  for (let i = period; i < trueRanges.length; i++) {
    if (i > period) {
      smoothedTR =
        smoothedTR - smoothedTR / period + trueRanges[i];

      smoothedPlusDM =
        smoothedPlusDM -
        smoothedPlusDM / period +
        plusDM[i];

      smoothedMinusDM =
        smoothedMinusDM -
        smoothedMinusDM / period +
        minusDM[i];
    }

    if (smoothedTR <= 0) continue;

    const plusDI = 100 * smoothedPlusDM / smoothedTR;
    const minusDI = 100 * smoothedMinusDM / smoothedTR;

    const denominator = plusDI + minusDI;

    const dx = denominator === 0
      ? 0
      : 100 * Math.abs(plusDI - minusDI) / denominator;

    dxValues.push({
      dx,
      plusDI,
      minusDI
    });
  }

  if (dxValues.length < period) return null;

  let adx = dxValues
    .slice(0, period)
    .reduce((sum, item) => sum + item.dx, 0) / period;

  for (let i = period; i < dxValues.length; i++) {
    adx =
      (adx * (period - 1) + dxValues[i].dx) / period;
  }

  const latest = dxValues[dxValues.length - 1];

  return {
    adx,
    plusDI: latest.plusDI,
    minusDI: latest.minusDI
  };
}

function calculateStochastic(candles, period = 14, smoothK = 3, smoothD = 3) {
  if (!Array.isArray(candles) || candles.length < period + smoothK + smoothD) {
    return null;
  }

  const rawValues = [];

  for (let i = period - 1; i < candles.length; i++) {
    const window = candles.slice(i - period + 1, i + 1);

    const highestHigh = Math.max(...window.map(c => c.high));
    const lowestLow = Math.min(...window.map(c => c.low));

    const range = highestHigh - lowestLow;

    const k = range === 0
      ? 50
      : 100 * (candles[i].close - lowestLow) / range;

    rawValues.push(k);
  }

  const kValues = [];

  for (let i = smoothK - 1; i < rawValues.length; i++) {
    const average = rawValues
      .slice(i - smoothK + 1, i + 1)
      .reduce((sum, value) => sum + value, 0) / smoothK;

    kValues.push(average);
  }

  if (kValues.length < smoothD) return null;

  const dValues = [];

  for (let i = smoothD - 1; i < kValues.length; i++) {
    const average = kValues
      .slice(i - smoothD + 1, i + 1)
      .reduce((sum, value) => sum + value, 0) / smoothD;

    dValues.push(average);
  }

  return {
    k: kValues[kValues.length - 1],
    d: dValues[dValues.length - 1]
  };
}

function calculateBollingerBands(values, period = 20, multiplier = 2) {
  if (!Array.isArray(values) || values.length < period) {
    return null;
  }

  const recent = values.slice(-period);

  const middle = recent.reduce(
    (sum, value) => sum + value,
    0
  ) / period;

  const variance = recent.reduce(
    (sum, value) => sum + Math.pow(value - middle, 2),
    0
  ) / period;

  const standardDeviation = Math.sqrt(variance);

  const upper = middle + multiplier * standardDeviation;
  const lower = middle - multiplier * standardDeviation;

  const width = middle === 0
    ? 0
    : ((upper - lower) / middle) * 100;

  return {
    upper,
    middle,
    lower,
    width
  };
}

function calculateIndicators(candles) {
  if (!Array.isArray(candles) || candles.length < 200) {
    throw new Error("لا توجد شموع كافية لحساب المؤشرات");
  }

  const closes = candles.map(candle => candle.close);

  const ema9 = calculateEMA(closes, 9);
  const ema21 = calculateEMA(closes, 21);
  const ema50 = calculateEMA(closes, 50);
  const ema200 = calculateEMA(closes, 200);

  const rsi = calculateRSI(closes, 14);
  const atr = calculateATR(candles, 14);
  const adxData = calculateADX(candles, 14);

  const stochastic = calculateStochastic(candles, 14, 3, 3);
  const bollinger = calculateBollingerBands(closes, 20, 2);

  const lastCandle = candles[candles.length - 1];
  const previousCandle = candles[candles.length - 2];

  const validValues = [
    ema9,
    ema21,
    ema50,
    ema200,
    rsi,
    atr,
    adxData?.adx,
    stochastic?.k,
    stochastic?.d,
    bollinger?.upper,
    bollinger?.middle,
    bollinger?.lower
  ];

  if (validValues.some(value => !Number.isFinite(value))) {
    throw new Error("تعذر حساب أحد المؤشرات الفنية");
  }

  return {
    price: lastCandle.close,

    ema9,
    ema21,
    ema50,
    ema200,

    rsi,
    atr,

    adx: adxData.adx,
    plusDI: adxData.plusDI,
    minusDI: adxData.minusDI,

    stochasticK: stochastic.k,
    stochasticD: stochastic.d,

    bollingerUpper: bollinger.upper,
    bollingerMiddle: bollinger.middle,
    bollingerLower: bollinger.lower,
    bollingerWidth: bollinger.width,

    lastCandle,
    previousCandle,

    candleDirection:
      lastCandle.close > lastCandle.open
        ? "BULLISH"
        : lastCandle.close < lastCandle.open
          ? "BEARISH"
          : "DOJI"
  };
}

// ======================================================
// 7. استخراج القمم والقيعان
// ======================================================


function extractPivotLevels(candles, left = 3, right = 3) {
  const supports = [];
  const resistances = [];

  if (
    !Array.isArray(candles) ||
    !Number.isInteger(left) ||
    !Number.isInteger(right) ||
    left < 1 ||
    right < 1 ||
    candles.length < left + right + 5
  ) {
    return { supports, resistances };
  }

  for (
    let i = left;
    i < candles.length - right;
    i++
  ) {
    const current = candles[i];

    const currentHigh = Number(current.high);
    const currentLow = Number(current.low);

    if (
      !Number.isFinite(currentHigh) ||
      !Number.isFinite(currentLow) ||
      currentHigh <= 0 ||
      currentLow <= 0 ||
      currentHigh < currentLow
    ) {
      continue;
    }

    let isPivotHigh = true;
    let isPivotLow = true;

    for (
      let j = i - left;
      j <= i + right;
      j++
    ) {
      if (j === i) continue;

      const high = Number(candles[j].high);
      const low = Number(candles[j].low);

      if (
        !Number.isFinite(high) ||
        !Number.isFinite(low)
      ) {
        isPivotHigh = false;
        isPivotLow = false;
        break;
      }

      if (high >= currentHigh) {
        isPivotHigh = false;
      }

      if (low <= currentLow) {
        isPivotLow = false;
      }

      if (!isPivotHigh && !isPivotLow) {
        break;
      }
    }

    if (isPivotHigh) {
      resistances.push({
        price: currentHigh,
        time: current.time,
        index: i
      });
    }

    if (isPivotLow) {
      supports.push({
        price: currentLow,
        time: current.time,
        index: i
      });
    }
  }

  return {
    supports,
    resistances
  };
}


// ======================================================
// 8. تجميع مستويات السوق
// ======================================================


function getStructureLevels(candles, currentPrice) {
  const price = Number(currentPrice);

  if (
    !Array.isArray(candles) ||
    !Number.isFinite(price) ||
    price <= 0
  ) {
    throw new Error("بيانات السعر غير صالحة");
  }

  const pivots = extractPivotLevels(candles);
  const atr = calculateATR(candles, 14);

  const threshold = Math.max(
    price * 0.0005,
    Number.isFinite(atr) && atr > 0
      ? atr * 0.35
      : 0
  );

  function mergeLevels(levels) {
    const sorted = levels
      .map(item => Number(item.price))
      .filter(
        value =>
          Number.isFinite(value) &&
          value > 0
      )
      .sort((a, b) => a - b);

    const merged = [];

    for (const levelPrice of sorted) {
      const last = merged[merged.length - 1];

      if (
        last &&
        Math.abs(last.price - levelPrice) <= threshold
      ) {
        last.price =
          (last.price * last.count + levelPrice) /
          (last.count + 1);

        last.count++;
      } else {
        merged.push({
          price: levelPrice,
          count: 1
        });
      }
    }

    return merged;
  }

  const supports = mergeLevels(pivots.supports)
    .filter(level => level.price < price)
    .sort((a, b) => b.price - a.price);

  const resistances = mergeLevels(pivots.resistances)
    .filter(level => level.price > price)
    .sort((a, b) => a.price - b.price);

  return {
    supports,
    resistances,
    threshold
  };
}

// ======================================================
// 9. حساب الدعم والمقاومة
// ======================================================

function calculateSupportResistance(candles, currentPrice) {
  const levels = getStructureLevels(
    candles,
    currentPrice
  );

  const support = levels.supports.length
    ? levels.supports[0].price
    : null;

  const resistance = levels.resistances.length
    ? levels.resistances[0].price
    : null;

  const supportDistance =
    support !== null && currentPrice > 0
      ? ((currentPrice - support) / currentPrice) * 100
      : null;

  const resistanceDistance =
    resistance !== null && currentPrice > 0
      ? ((resistance - currentPrice) / currentPrice) * 100
      : null;

  const atr = calculateATR(candles, 14);

  const rangeWidth =
    support !== null && resistance !== null
      ? resistance - support
      : null;

  const tightRange =
    rangeWidth !== null &&
    rangeWidth > 0 &&
    Number.isFinite(atr) &&
    atr > 0 &&
    rangeWidth < atr * 1.2;

  const nearSupport =
    support !== null &&
    support <= currentPrice &&
    currentPrice - support <= levels.threshold;

  const nearResistance =
    resistance !== null &&
    resistance >= currentPrice &&
    resistance - currentPrice <= levels.threshold;

  return {
    support,
    resistance,

    supports: levels.supports,
    resistances: levels.resistances,

    historicalCount:
      levels.supports.length +
      levels.resistances.length,

    threshold: levels.threshold,

    supportDistance,
    resistanceDistance,

    rangeWidth,
    tightRange,

    nearSupport,
    nearResistance
  };
}


// ======================================================
// 10. اكتشاف الاختراق وإعادة الاختبار
// ======================================================

function detectBreakoutRetest(candles, supportResistance) {
  const result = {
    call: {
      confirmed: false,
      level: null,
      breakoutTime: null,
      retestTime: null
    },

    put: {
      confirmed: false,
      level: null,
      breakoutTime: null,
      retestTime: null
    },

    conflict: false
  };

  if (
    !Array.isArray(candles) ||
    candles.length < 8 ||
    !supportResistance
  ) {
    return result;
  }

  const atr = calculateATR(candles, 14);

  if (!Number.isFinite(atr) || atr <= 0) {
    return result;
  }

  const tolerance = atr * 0.25;
  const breakoutBuffer = atr * 0.08;

  const lastIndex = candles.length - 1;
  const last = candles[lastIndex];

  const levels = [
    ...supportResistance.resistances.map(item => ({
      type: "RESISTANCE",
      price: item.price
    })),

    ...supportResistance.supports.map(item => ({
      type: "SUPPORT",
      price: item.price
    }))
  ];

  for (const item of levels) {
    const level = item.price;

    if (!Number.isFinite(level)) continue;

    // اختراق المقاومة ثم إعادة اختبارها
    if (item.type === "RESISTANCE") {
      for (
        let i = Math.max(2, candles.length - 7);
        i < lastIndex;
        i++
      ) {
        const breakout = candles[i];

        if (
          breakout.close <= level + breakoutBuffer
        ) {
          continue;
        }

        let retestIndex = -1;

        for (let j = i + 1; j <= lastIndex; j++) {
          const candle = candles[j];

          if (
            candle.low <= level + tolerance &&
            candle.low >= level - tolerance * 2 &&
            candle.close > level
          ) {
            retestIndex = j;
            break;
          }
        }

        if (
          retestIndex !== -1 &&
          last.close > level &&
          last.close >= last.open
        ) {
          result.call = {
            confirmed: true,
            level,
            breakoutTime: breakout.time,
            retestTime: candles[retestIndex].time
          };
        }
      }
    }

    // كسر الدعم ثم إعادة اختباره
    if (item.type === "SUPPORT") {
      for (
        let i = Math.max(2, candles.length - 7);
        i < lastIndex;
        i++
      ) {
        const breakout = candles[i];

        if (
          breakout.close >= level - breakoutBuffer
        ) {
          continue;
        }

        let retestIndex = -1;

        for (let j = i + 1; j <= lastIndex; j++) {
          const candle = candles[j];

          if (
            candle.high >= level - tolerance &&
            candle.high <= level + tolerance * 2 &&
            candle.close < level
          ) {
            retestIndex = j;
            break;
          }
        }

        if (
          retestIndex !== -1 &&
          last.close < level &&
          last.close <= last.open
        ) {
          result.put = {
            confirmed: true,
            level,
            breakoutTime: breakout.time,
            retestTime: candles[retestIndex].time
          };
        }
      }
    }
  }

  result.conflict =
    result.call.confirmed &&
    result.put.confirmed;

  return result;
}


// ======================================================
// 11. تحديد الاتجاه الأعلى
// ======================================================

function calculateHigherTrend(candles) {
  if (!Array.isArray(candles) || candles.length < 200) {
    return {
      direction: "NEUTRAL",
      strength: 0
    };
  }

  const closes = candles.map(candle => candle.close);

  const ema50 = calculateEMA(closes, 50);
  const ema200 = calculateEMA(closes, 200);

  const currentPrice = closes[closes.length - 1];

  if (
    !Number.isFinite(ema50) ||
    !Number.isFinite(ema200)
  ) {
    return {
      direction: "NEUTRAL",
      strength: 0
    };
  }

  if (
    currentPrice > ema50 &&
    ema50 > ema200
  ) {
    return {
      direction: "BULLISH",
      strength: 2
    };
  }

  if (
    currentPrice < ema50 &&
    ema50 < ema200
  ) {
    return {
      direction: "BEARISH",
      strength: 2
    };
  }

  if (currentPrice > ema200) {
    return {
      direction: "BULLISH",
      strength: 1
    };
  }

  if (currentPrice < ema200) {
    return {
      direction: "BEARISH",
      strength: 1
    };
  }

  return {
    direction: "NEUTRAL",
    strength: 0
  };
}

// ======================================================
// 12. تقييم قوة الإشارة من 100
// ======================================================


function calculateTechnicalScore(
  indicators,
  supportResistance,
  breakout,
  higherTrend
) {
  let callScore = 0;
  let putScore = 0;

  const reasons = [];

  // 1. توافق المتوسطات المتحركة
  if (indicators.ema9 > indicators.ema21) {
    callScore += 12;
    reasons.push("تقاطع المتوسطات يدعم الصعود");
  } else if (indicators.ema9 < indicators.ema21) {
    putScore += 12;
    reasons.push("تقاطع المتوسطات يدعم الهبوط");
  }

  if (indicators.ema21 > indicators.ema50) {
    callScore += 8;
  } else if (indicators.ema21 < indicators.ema50) {
    putScore += 8;
  }

  if (indicators.price > indicators.ema200) {
    callScore += 7;
  } else if (indicators.price < indicators.ema200) {
    putScore += 7;
  }

  // 2. توافق EMA 50 و EMA 200
  if (indicators.ema50 > indicators.ema200) {
    callScore += 5;
    reasons.push("الاتجاه المتوسط يدعم الصعود");
  } else if (indicators.ema50 < indicators.ema200) {
    putScore += 5;
    reasons.push("الاتجاه المتوسط يدعم الهبوط");
  }

  // 3. مؤشر RSI
  if (indicators.rsi >= 52 && indicators.rsi <= 68) {
    callScore += 10;
  } else if (indicators.rsi <= 48 && indicators.rsi >= 32) {
    putScore += 10;
  } else if (indicators.rsi > 68) {
    callScore -= 5;
    reasons.push("RSI مرتفع ويحذر من الشراء المتأخر");
  } else if (indicators.rsi < 32) {
    putScore -= 5;
    reasons.push("RSI منخفض ويحذر من البيع المتأخر");
  }

  // 4. قوة الاتجاه ADX
  if (indicators.adx >= MIN_ADX) {
    if (indicators.plusDI > indicators.minusDI) {
      callScore += 12;
    } else if (indicators.minusDI > indicators.plusDI) {
      putScore += 12;
    }
  }

  // 5. فلتر Stochastic
  if (
    indicators.stochasticK > indicators.stochasticD &&
    indicators.stochasticK >= 20 &&
    indicators.stochasticK < 80
  ) {
    callScore += 8;
  } else if (
    indicators.stochasticK < indicators.stochasticD &&
    indicators.stochasticK > 20 &&
    indicators.stochasticK <= 80
  ) {
    putScore += 8;
  }

  if (indicators.stochasticK >= 80) {
    callScore -= 8;
    reasons.push("Stochastic في منطقة تشبع شرائي");
  }

  if (indicators.stochasticK <= 20) {
    putScore -= 8;
    reasons.push("Stochastic في منطقة تشبع بيعي");
  }

  // 6. تأكيد الشمعة
  if (indicators.candleDirection === "BULLISH") {
    callScore += 8;
  } else if (indicators.candleDirection === "BEARISH") {
    putScore += 8;
  }

  // 7. الاتجاه الأعلى
  if (higherTrend.direction === "BULLISH") {
    callScore += higherTrend.strength * 4;
    reasons.push("الاتجاه الأعلى صاعد");
  } else if (higherTrend.direction === "BEARISH") {
    putScore += higherTrend.strength * 4;
    reasons.push("الاتجاه الأعلى هابط");
  }

  // 8. الاختراق وإعادة الاختبار
  if (breakout.call.confirmed) {
    callScore += 15;
    reasons.push("اختراق مقاومة وإعادة اختبار");
  }

  if (breakout.put.confirmed) {
    putScore += 15;
    reasons.push("كسر دعم وإعادة اختبار");
  }

  // 9. فلتر الدعم والمقاومة
  if (supportResistance.nearResistance) {
    callScore -= 10;
    reasons.push("السعر قريب من المقاومة - الحذر من CALL");
  }

  if (supportResistance.nearSupport) {
    putScore -= 10;
    reasons.push("السعر قريب من الدعم - الحذر من PUT");
  }

  // 10. تأكيد استمرار الحركة عند التشبع

  const oversold =
    indicators.stochasticK <= 20;

  const overbought =
    indicators.stochasticK >= 80;

  const bearishContinuation =
    indicators.stochasticK < indicators.stochasticD &&
    indicators.candleDirection === "BEARISH";

  const bullishContinuation =
    indicators.stochasticK > indicators.stochasticD &&
    indicators.candleDirection === "BULLISH";

  const oversoldConfirmed =
    bearishContinuation ||
    breakout.put.confirmed;

  const overboughtConfirmed =
    bullishContinuation ||
    breakout.call.confirmed;

  // 11. منع الدخول دون تأكيد التشبع
  let blockPut = false;
  let blockCall = false;

  if (oversold && !oversoldConfirmed) {
    blockPut = true;
    reasons.push(
      "تشبع بيعي دون تأكيد استمرار الهبوط - انتظار"
    );
  }

  if (overbought && !overboughtConfirmed) {
    blockCall = true;
    reasons.push(
      "تشبع شرائي دون تأكيد استمرار الصعود - انتظار"
    );
  }

  // 12. منع التقييم السالب
  callScore = Math.max(0, Math.min(100, Math.round(callScore)));
  putScore = Math.max(0, Math.min(100, Math.round(putScore)));

  // 13. تحديد الإشارة
  let direction = "WAIT";
  let score = Math.max(callScore, putScore);

  if (
    callScore >= 65 &&
    callScore - putScore >= 12 &&
    !breakout.conflict &&
    !blockCall
  ) {
    direction = "CALL";
    score = callScore;
  } else if (
    putScore >= 65 &&
    putScore - callScore >= 12 &&
    !breakout.conflict &&
    !blockPut
  ) {
    direction = "PUT";
    score = putScore;
  }

  // 14. فلاتر منع الدخول
  if (indicators.adx < MIN_ADX) {
    direction = "WAIT";
    reasons.push("قوة الاتجاه أقل من الحد المطلوب");
  }

  if (supportResistance.tightRange) {
    direction = "WAIT";
    reasons.push("السوق يتحرك داخل نطاق ضيق");
  }

  if (breakout.conflict) {
    direction = "WAIT";
    reasons.push("تعارض في إشارات الاختراق");
  }

  if (direction === "WAIT") {
    reasons.push("الشروط غير كافية لإصدار إشارة");
  }

  return {
    direction,
    score,
    callScore,
    putScore,
    reasons
  };
}


// ======================================================
// 13. تحليل السوق
// ======================================================

async function analyzeMarket(marketKey, forceRefresh = false) {
  const market = MARKETS[marketKey];

  if (!market) {
    throw new Error("السوق المطلوب غير موجود");
  }

  const candles = await getCandles(
    marketKey,
    forceRefresh
  );

  const indicators = calculateIndicators(candles);

  const supportResistance = calculateSupportResistance(
    candles,
    indicators.price
  );

  const breakout = detectBreakoutRetest(
    candles,
    supportResistance
  );

  const higherTrend = calculateHigherTrend(candles);

  const technical = calculateTechnicalScore(
    indicators,
    supportResistance,
    breakout,
    higherTrend
  );

  return {
    marketKey,
    market,

    symbol: market.symbol,
    marketName: market.name,

    price: indicators.price,

    indicators,
    supportResistance,
    breakout,
    higherTrend,

    direction: technical.direction,
    score: technical.score,

    callScore: technical.callScore,
    putScore: technical.putScore,

    reasons: technical.reasons,

    duration: TRADE_DURATION,

    analyzedAt: new Date().toISOString()
  };
}


// ======================================================
// 14. تنسيق الأرقام
// ======================================================

function formatPrice(value, digits = 5) {
  if (!Number.isFinite(Number(value))) {
    return "غير متاح";
  }

  return Number(value).toFixed(digits);
}

function formatPercent(value) {
  if (!Number.isFinite(Number(value))) {
    return "غير متاح";
  }

  return `${Number(value).toFixed(2)}%`;
}


// ======================================================
// 15. إعداد تقرير التحليل
// ======================================================

function buildReport(analysis) {
  const i = analysis.indicators;
  const sr = analysis.supportResistance;

  const directionText = {
    CALL: "🟢 CALL - شراء",
    PUT: "🔴 PUT - بيع",
    WAIT: "⏳ انتظار"
  };

  const trendText = {
    BULLISH: "صاعد",
    BEARISH: "هابط",
    NEUTRAL: "محايد"
  };

  const reasonsText = analysis.reasons.length
    ? analysis.reasons.map(reason => `• ${reason}`).join("\n")
    : "• لا توجد ملاحظات إضافية";

  return [
    "📊 SMART IQ SIGNALS 30",
    "",
    `السوق: ${analysis.marketName}`,
    `الرمز: ${analysis.symbol}`,
    "",
    `💰 السعر: ${formatPrice(analysis.price)}`,
    "",
    "📈 المؤشرات الفنية",
    `EMA 9: ${formatPrice(i.ema9)}`,
    `EMA 21: ${formatPrice(i.ema21)}`,
    `EMA 50: ${formatPrice(i.ema50)}`,
    `EMA 200: ${formatPrice(i.ema200)}`,
    `RSI 14: ${formatPrice(i.rsi, 2)}`,
    `ADX 14: ${formatPrice(i.adx, 2)}`,
    `+DI: ${formatPrice(i.plusDI, 2)}`,
    `-DI: ${formatPrice(i.minusDI, 2)}`,
    `Stochastic K: ${formatPrice(i.stochasticK, 2)}`,
    `Stochastic D: ${formatPrice(i.stochasticD, 2)}`,
    "",
    "📍 الدعم والمقاومة",
    `الدعم: ${sr.support !== null ? formatPrice(sr.support) : "غير محدد"}`,
    `المقاومة: ${sr.resistance !== null ? formatPrice(sr.resistance) : "غير محددة"}`,
    `المسافة من الدعم: ${formatPercent(sr.supportDistance)}`,
    `المسافة من المقاومة: ${formatPercent(sr.resistanceDistance)}`,
    "",
    "🧭 الاتجاه العام",
    trendText[analysis.higherTrend.direction],
    "",
    "🎯 نتيجة التحليل",
    directionText[analysis.direction],
    `التقييم: ${analysis.score}/100`,
    `مدة الصفقة المقترحة: ${analysis.duration}`,
    "فاصل البيانات: دقيقة واحدة",
    "",
    "📝 أسباب التحليل",
    reasonsText,
    "",
    "⚠️ التحليل احتمالي وليس ضماناً للربح."
  ].join("\n");
}

// ======================================================
// 16. إعداد متابعة الصفقات والإشارات
// ======================================================

const activeTradesV2 = new Map();
const signalHistoryV2 = [];
const sentSignalsV2 = new Set();

let selectedMarketV2 = "GOLD";
let monitorTimerV2 = null;
let resultTimerV2 = null;
let monitorBusyV2 = false;

const TRADE_DURATION_MS = 60 * 1000;
const MONITOR_INTERVAL_MS = 60 * 1000;
const RESULT_CHECK_INTERVAL_MS = 15 * 1000;


// ======================================================
// 17. جلب السعر الحالي
// ======================================================

async function getCurrentPrice(marketKey) {
  const market = MARKETS[marketKey];

  if (!market) {
    throw new Error("السوق غير موجود");
  }

  const response = await axios.get(
    "https://api.twelvedata.com/price",
    {
      params: {
        symbol: market.symbol,
        apikey: TWELVE_DATA_API_KEY
      },
      timeout: 15000
    }
  );

  const price = Number(response.data?.price);

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(
      response.data?.message || "تعذر الحصول على السعر الحالي"
    );
  }

  return price;
}


// ======================================================
// 18. حفظ الصفقة في الذاكرة و Supabase
// ======================================================

async function saveTradeV2(trade) {
  const record = {
    chat_id: String(trade.chatId),
    market: trade.marketName,
    market_key: trade.marketKey,
    market_name: trade.marketName,
    symbol: trade.symbol,
    signal_type: trade.direction,
    signal_key: trade.signalKey,
    entry_price: trade.entryPrice,
    exit_price: null,
    result: "PENDING",
    score: trade.score,
    duration_seconds: CONFIG.TRADE_DURATION_SECONDS,
    created_at: trade.createdAt
  };

  const result = await supabaseInsert(
    "trade_results",
    record
  );

  if (!result.success) {
    console.error(
      "فشل حفظ الصفقة:",
      result.error || result.message
    );
  }

  return result;
}


// ======================================================
// 19. تحديث نتيجة الصفقة في Supabase
// ======================================================

async function updateTradeV2(trade) {
  const updateData = {
    exit_price: trade.exitPrice,
    result: trade.result,
    price_difference: trade.priceDifference,
    completed_at: new Date().toISOString()
  };

  const result = await supabaseUpdate(
    "trade_results",
    {
      signal_key: trade.signalKey
    },
    updateData
  );

  if (!result.success) {
    console.error(
      "فشل تحديث نتيجة الصفقة:",
      result.error || result.message
    );
  }

  return result;
}

async function sendSignalV2(chatId, marketKey, analysis) {
  try {
    if (
      !analysis ||
      !["CALL", "PUT"].includes(analysis.direction) ||
      Number(analysis.score) < CONFIG.MIN_SIGNAL_SCORE
    ) {
      return false;
    }

    const candleTime =
      analysis.indicators?.lastCandle?.time ||
      analysis.analyzedAt ||
      Date.now();

    const signalKey =
      `${chatId}_${marketKey}_${String(candleTime).replace(/[^a-zA-Z0-9]/g, "_")}`;

    if (sentSignalsV2.has(signalKey)) {
      return false;
    }

    const entryPrice = await getCurrentPrice(marketKey);

    if (!Number.isFinite(Number(entryPrice))) {
      console.error("تعذر الحصول على سعر الدخول:", marketKey);
      return false;
    }

    const trade = {
      chatId: String(chatId),
      marketKey,
      marketName: analysis.marketName,
      symbol: analysis.symbol,
      direction: analysis.direction,
      signalKey,
      entryPrice: Number(entryPrice),
      exitPrice: null,
      result: "PENDING",
      score: Number(analysis.score),
      createdAt: new Date().toISOString(),
      expiresAt:
        Date.now() + CONFIG.TRADE_DURATION_SECONDS * 1000,
      priceDifference: null
    };

    const saved = await saveTradeV2(trade);

    if (!saved || saved.success === false) {
      console.error("لم يتم حفظ الصفقة في Supabase:", saved?.error);
      await bot.sendMessage(
        chatId,
        "⚠️ تعذر تسجيل الإشارة في قاعدة البيانات، لذلك لم يتم إرسالها."
      );
      return false;
    }

    sentSignalsV2.add(signalKey);
    activeTradesV2.set(signalKey, trade);
    signalHistoryV2.push(trade);

    const message =
      `${buildReport(analysis)}\n\n` +
      `🎯 سعر الدخول: ${trade.entryPrice}\n` +
      `⏱ مدة الصفقة: ${CONFIG.TRADE_DURATION_SECONDS} ثانية\n` +
      `📝 حالة التسجيل: تم الحفظ والمتابعة`;

    await bot.sendMessage(chatId, message);

    return true;

  } catch (error) {
    console.error("sendSignalV2 error:", error.message);
    return false;
  }
}

// ======================================================
// 21. تقييم الصفقة بعد انتهاء المدة
// ======================================================


async function evaluateTradeV2(signalKey) {
  const trade = activeTradesV2.get(signalKey);

  if (!trade || trade.result !== "PENDING") {
    return;
  }

  if (Date.now() < trade.expiresAt) {
    return;
  }

  let exitPrice;

  try {
    exitPrice = await getCurrentPrice(trade.marketKey);

    if (!Number.isFinite(Number(exitPrice))) {
      throw new Error("سعر الانتهاء غير صالح");
    }

  } catch (error) {
    console.error(
      "تعذر جلب سعر انتهاء الصفقة:",
      error.message
    );
    return;
  }

  trade.exitPrice = Number(exitPrice);

  const priceDifference =
    trade.direction === "PUT"
      ? trade.entryPrice - trade.exitPrice
      : trade.exitPrice - trade.entryPrice;

  trade.priceDifference = priceDifference;

  if (priceDifference > 0) {
    trade.result = "WIN";
  } else if (priceDifference < 0) {
    trade.result = "LOSS";
  } else {
    trade.result = "DRAW";
  }

  // تحديث قاعدة البيانات أولاً
  const dbResult = await updateTradeV2(trade);

  if (!dbResult.success) {
    console.error(
      "لم يتم تأكيد تحديث Supabase. ستبقى الصفقة قيد المتابعة:",
      dbResult.error || dbResult.message
    );

    trade.result = "PENDING";
    return;
  }

  const resultText = {
    WIN: "🟢 رابحة وفق حركة السعر",
    LOSS: "🔴 خاسرة وفق حركة السعر",
    DRAW: "⚪ تعادل"
  };

  const report = [
    "📋 نتيجة الصفقة - SMART IQ SIGNALS 30",
    "",
    `السوق: ${trade.marketName}`,
    `الرمز: ${trade.symbol}`,
    `الاتجاه: ${trade.direction}`,
    "",
    `سعر الدخول: ${formatPrice(trade.entryPrice)}`,
    `سعر الانتهاء: ${formatPrice(trade.exitPrice)}`,
    `فرق السعر: ${formatPrice(priceDifference)}`,
    "",
    `مدة الصفقة: ${CONFIG.TRADE_DURATION_SECONDS} ثانية`,
    "",
    resultText[trade.result],
    "",
    "✅ تم تحديث النتيجة في Supabase",
    "",
    "ملاحظة: النتيجة حسب حركة السعر فقط،",
    "وليست الربح النقدي الفعلي."
  ].join("\n");

  try {
    await bot.sendMessage(trade.chatId, report);
  } catch (error) {
    console.error(
      "تعذر إرسال تقرير النتيجة:",
      error.message
    );
  }

  activeTradesV2.delete(signalKey);
}

// ======================================================
// 22. فحص الصفقات المنتهية
// ======================================================

async function checkExpiredTradesV2() {
  for (const [signalKey, trade] of activeTradesV2.entries()) {
    if (Date.now() >= trade.expiresAt) {
      await evaluateTradeV2(signalKey);
    }
  }
}


// ======================================================
// 23. الإحصائيات
// ======================================================

function getStatisticsV2(chatId) {
  const trades = signalHistoryV2.filter(
    trade =>
      String(trade.chatId) === String(chatId) &&
      trade.result !== "PENDING"
  );

  const wins = trades.filter(
    trade => trade.result === "WIN"
  ).length;

  const losses = trades.filter(
    trade => trade.result === "LOSS"
  ).length;

  const draws = trades.filter(
    trade => trade.result === "DRAW"
  ).length;

  const total = wins + losses + draws;

  const winRate = total > 0
    ? (wins / total) * 100
    : 0;

  return {
    total,
    wins,
    losses,
    draws,
    winRate
  };
}


// ======================================================
// 24. تحليل سوق وإرسال التقرير
// ======================================================

async function analyzeAndReportV2(chatId, marketKey) {
  try {
    const analysis = await analyzeMarket(marketKey, true);

    await bot.sendMessage(
      chatId,
      buildReport(analysis)
    );

    return analysis;

  } catch (error) {
    console.error("Analysis Error:", error.message);

    await bot.sendMessage(
      chatId,
      `تعذر تحليل السوق ${marketKey}.\nالسبب: ${error.message}`
    );

    return null;
  }
}


// ======================================================
// 25. تشغيل المراقبة
// ======================================================

async function monitorMarketsV2(chatId) {
  if (monitorBusyV2) return;

  monitorBusyV2 = true;

  try {
    for (const marketKey of Object.keys(MARKETS)) {
      try {
        const analysis = await analyzeMarket(marketKey);

        if (
          analysis.direction !== "WAIT" &&
          analysis.score >= 70
        ) {
          await sendSignalV2(
            chatId,
            marketKey,
            analysis
          );
        }

      } catch (error) {
        console.error(
          `Monitoring Error (${marketKey}):`,
          error.message
        );
      }
    }
  } finally {
    monitorBusyV2 = false;
  }
}


function startMonitoringV2(chatId) {
  stopMonitoringV2();

  monitorTimerV2 = setInterval(
    () => monitorMarketsV2(chatId),
    MONITOR_INTERVAL_MS
  );

  resultTimerV2 = setInterval(
    () => checkExpiredTradesV2(),
    RESULT_CHECK_INTERVAL_MS
  );

  monitorMarketsV2(chatId);

  return true;
}


function stopMonitoringV2() {
  if (monitorTimerV2) {
    clearInterval(monitorTimerV2);
    monitorTimerV2 = null;
  }

  if (resultTimerV2) {
    clearInterval(resultTimerV2);
    resultTimerV2 = null;
  }

  return true;
}


// ======================================================
// 26. أوامر Telegram
// ======================================================

bot.onText(/^\/start$/, async msg => {
  const chatId = msg.chat.id;

  const welcome = [
    "مرحباً بك في SMART IQ SIGNALS 30 👋",
    "",
    "البوت يعمل الآن.",
    "",
    "الأوامر المتاحة:",
    "/markets - عرض الأسواق",
    "/market GOLD - اختيار السوق",
    "/analyze - تحليل السوق المحدد",
    "/analyzeall - تحليل جميع الأسواق",
    "/startmonitor - تشغيل المراقبة",
    "/stopmonitor - إيقاف المراقبة",
    "/stats - إحصائيات النتائج",
    "/history - آخر الإشارات",
    "/status - حالة البوت",
    "/myid - رقم المحادثة"
  ].join("\n");

  await bot.sendMessage(chatId, welcome);
});


bot.onText(/^\/myid$/, async msg => {
  await bot.sendMessage(
    msg.chat.id,
    `رقم المحادثة:\n${msg.chat.id}`
  );
});

bot.onText(/^\/status(?:@\w+)?$/, async msg => {
  const chatId = msg.chat.id;

  const statusMessage = [
    "📊 SMART IQ SIGNALS 30",
    "",
    "🟢 حالة البوت: يعمل",
    "📡 استقبال الأوامر: نشط",
    `📍 السوق المحدد: ${selectedMarketV2}`,
    `📈 الأسواق المتاحة: ${Object.keys(MARKETS).length}`,
    `🔔 المراقبة: ${monitorIntervalV2 ? "نشطة" : "غير نشطة"}`,
    "",
    "✅ النظام جاهز لاستقبال الأوامر."
  ].join("\n");

  await bot.sendMessage(chatId, statusMessage);
});



bot.onText(/^\/markets$/, async msg => {
  const lines = Object.entries(MARKETS).map(
    ([key, market]) =>
      `${key} - ${market.name} (${market.symbol})`
  );

  await bot.sendMessage(
    msg.chat.id,
    "📊 الأسواق المتاحة:\n\n" + lines.join("\n")
  );
});


bot.onText(/^\/market(?:\s+([A-Za-z0-9_]+))?$/, async (msg, match) => {
  const chatId = msg.chat.id;
  const marketKey = match?.[1]?.toUpperCase();

  if (!marketKey) {
    await bot.sendMessage(
      chatId,
      `السوق المحدد حالياً: ${selectedMarketV2}\nاستخدم /market GOLD لتغيير السوق.`
    );
    return;
  }

  if (!MARKETS[marketKey]) {
    await bot.sendMessage(
      chatId,
      "السوق غير موجود. استخدم /markets لعرض الأسواق."
    );
    return;
  }

  selectedMarketV2 = marketKey;

  await bot.sendMessage(
    chatId,
    `تم اختيار السوق: ${MARKETS[marketKey].name}`
  );
});


bot.onText(/^\/analyze$/, async msg => {
  await analyzeAndReportV2(
    msg.chat.id,
    selectedMarketV2
  );
});


bot.onText(/^\/analyzeall$/, async msg => {
  const chatId = msg.chat.id;

  await bot.sendMessage(
    chatId,
    "🔄 جارٍ تحليل جميع الأسواق..."
  );

  for (const marketKey of Object.keys(MARKETS)) {
    await analyzeAndReportV2(chatId, marketKey);
  }
});


bot.onText(/^\/startmonitor$/, async msg => {
  startMonitoringV2(msg.chat.id);

  await bot.sendMessage(
    msg.chat.id,
    "✅ تم تشغيل مراقبة الأسواق.\nسيتم فحص الفرص وإرسال الإشارات عند تحقق الشروط."
  );
});


bot.onText(/^\/stopmonitor$/, async msg => {
  stopMonitoringV2();

  await bot.sendMessage(
    msg.chat.id,
    "⏹️ تم إيقاف المراقبة."
  );
});


bot.onText(/^\/stats$/, async msg => {
  const stats = await getStatisticsFromSupabase(
    msg.chat.id
  );

  if (!stats.success) {
    await bot.sendMessage(
      msg.chat.id,
      "❌ تعذر جلب الإحصائيات من Supabase."
    );
    return;
  }

  const message = [
    "📊 إحصائيات SMART IQ SIGNALS 30",
    "",
    `إجمالي الصفقات: ${stats.total}`,
    `🟢 الرابحة: ${stats.wins}`,
    `🔴 الخاسرة: ${stats.losses}`,
    `⚪ التعادل: ${stats.draws}`,
    `📈 نسبة الفوز: ${stats.winRate.toFixed(2)}%`,
    "",
    "━━━━━━━━━━━━━━━━",
    "📊 أداء الأسواق",
    "━━━━━━━━━━━━━━━━"
  ];

  if (stats.markets.length === 0) {
    message.push("لا توجد نتائج مسجلة للأسواق.");
  } else {
    for (const market of stats.markets) {
      message.push(
        "",
        `📍 ${market.name} (${market.symbol})`,
        `إجمالي الصفقات: ${market.total}`,
        `🟢 رابحة: ${market.wins}`,
        `🔴 خاسرة: ${market.losses}`,
        `⚪ تعادل: ${market.draws}`,
        `📈 نسبة الفوز: ${market.winRate.toFixed(2)}%`
      );
    }
  }

  message.push(
    "",
    "📡 مصدر البيانات: Supabase",
    "نسبة الفوز لا تشمل صفقات التعادل."
  );

  await bot.sendMessage(
    msg.chat.id,
    message.join("\n")
  );
});


bot.onText(/^\/history$/, async msg => {
  const trades = signalHistoryV2
    .filter(
      trade =>
        String(trade.chatId) === String(msg.chat.id)
    )
    .slice(-10)
    .reverse();

  if (!trades.length) {
    await bot.sendMessage(
      msg.chat.id,
      "لا توجد إشارات مسجلة حتى الآن."
    );
    return;
  }

  const lines = trades.map((trade, index) => {
    const result = {
      PENDING: "قيد الانتظار",
      WIN: "رابحة",
      LOSS: "خاسرة",
      DRAW: "تعادل"
    }[trade.result];

    return [
      `${index + 1}. ${trade.marketName}`,
      `${trade.direction} | ${result}`,
      `الدخول: ${formatPrice(trade.entryPrice)}`
    ].join("\n");
  });

  await bot.sendMessage(
    msg.chat.id,
    "📜 آخر الإشارات:\n\n" + lines.join("\n\n")
  );
});


bot.onText(/^\/stats$/, async msg => {
  const stats = await getStatisticsFromSupabase(
    msg.chat.id
  );

  if (!stats.success) {
    await bot.sendMessage(
      msg.chat.id,
      "❌ تعذر جلب الإحصائيات من Supabase. حاول لاحقاً."
    );
    return;
  }

  const message = [
    "📊 إحصائيات SMART IQ SIGNALS 30",
    "",
    `إجمالي الصفقات المكتملة: ${stats.total}`,
    `🟢 الرابحة: ${stats.wins}`,
    `🔴 الخاسرة: ${stats.losses}`,
    `⚪ التعادل: ${stats.draws}`,
    `📈 نسبة الفوز: ${stats.winRate.toFixed(2)}%`,
    "",
    "📡 مصدر الإحصائيات: Supabase",
    "نسبة الفوز محسوبة دون احتساب صفقات التعادل."
  ].join("\n");

  await bot.sendMessage(msg.chat.id, message);
});


// ======================================================
// اختبار مباشر لاتصال Supabase
// ======================================================

bot.onText(/^\/testdb$/, async msg => {
  const chatId = msg.chat.id;

  await bot.sendMessage(
    chatId,
    "🔄 جارٍ اختبار الاتصال والحفظ في Supabase..."
  );

  const testKey = `TEST_DB_${chatId}_${Date.now()}`;

  const testRecord = {
    chat_id: String(chatId),
    market: "TEST",
    market_key: "TEST",
    market_name: "اختبار قاعدة البيانات",
    symbol: "TEST",
    signal_type: "TEST",
    signal_key: testKey,
    entry_price: 1,
    exit_price: null,
    result: "TEST",
    score: 0,
    duration_seconds: 0,
    created_at: new Date().toISOString()
  };

  const result = await supabaseInsert(
    "trade_results",
    testRecord
  );

  if (result.success) {
    await bot.sendMessage(
      chatId,
      [
        "✅ نجح اختبار Supabase!",
        "",
        "تم الاتصال بقاعدة البيانات.",
        "تم إدخال سجل تجريبي بنجاح.",
        "",
        `رقم الاختبار: ${testKey}`,
        "",
        "افتح جدول trade_results للتحقق من ظهور السجل."
      ].join("\n")
    );

    console.log("Supabase TEST SUCCESS:", testKey);

  } else {
    const errorText = JSON.stringify(
      result.error || result.message
    );

    await bot.sendMessage(
      chatId,
      [
        "❌ فشل اختبار Supabase.",
        "",
        "تفاصيل الخطأ:",
        errorText.slice(0, 3000)
      ].join("\n")
    );

    console.error("Supabase TEST FAILED:", result.error);
  }
});

// ======================================================
// اختبار تحديث سجل Supabase
// ======================================================

bot.onText(/^\/testupdate$/, async msg => {
  const chatId = msg.chat.id;

  const testKey = `TEST_DB_${chatId}_1797689404460`;

  const testTrade = {
    signalKey: testKey,
    exitPrice: 2,
    result: "WIN",
    priceDifference: 1
  };

  const result = await updateTradeV2(testTrade);

  if (result.success) {
    await bot.sendMessage(
      chatId,
      "✅ نجح اختبار تحديث Supabase!\n\nتم تحديث السجل التجريبي بنجاح."
    );
  } else {
    await bot.sendMessage(
      chatId,
      "❌ فشل اختبار التحديث:\n\n" +
      JSON.stringify(result.error || result.message).slice(0, 2500)
    );
  }
});


// ======================================================
// 27. معالجة أخطاء Telegram
// ======================================================

bot.on("polling_error", error => {
  console.error(
    "Telegram Polling Error:",
    error.message
  );
});

bot.on("error", error => {
  console.error(
    "Telegram Bot Error:",
    error.message
  );
});


// ======================================================
// 28. خادم Render
// ======================================================

const serverV2 = http.createServer((req, res) => {
  if (req.url === "/" || req.url === "/health") {
    res.writeHead(200, {
      "Content-Type": "application/json"
    });

    res.end(JSON.stringify({
      status: "online",
      bot: "SMART IQ SIGNALS 30",
      time: new Date().toISOString()
    }));

    return;
  }

  res.writeHead(404, {
    "Content-Type": "application/json"
  });

  res.end(JSON.stringify({
    error: "Not Found"
  }));
});

serverV2.listen(PORT, "0.0.0.0", () => {
  console.log(
    `SMART IQ SIGNALS 30 listening on port ${PORT}`
  );
});


// ======================================================
// 29. إيقاف آمن
// ======================================================

function shutdownV2() {
  console.log("Shutting down SMART IQ SIGNALS 30...");

  stopMonitoringV2();

  serverV2.close(() => {
    console.log("HTTP server closed.");
    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", shutdownV2);
process.on("SIGINT", shutdownV2);

console.log("SMART IQ SIGNALS 30 started successfully.");
