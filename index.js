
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

// =====================================
// 2. جلب الشموع المكتملة
// =====================================

async function getCandles(marketKey) {
  const market = markets[marketKey];

  if (!market) {
    throw new Error("السوق غير موجود.");
  }

  const response = await axios.get(
    `${API_URL}/time_series`,
    {
      params: {
        symbol: market.symbol,
        interval: "1min",
        outputsize: 250,
        apikey: API_KEY,
        timezone: "UTC"
      },
      timeout: 20000
    }
  );

  if (response.data?.status === "error") {
    throw new Error(
      response.data.message || "خطأ من Twelve Data."
    );
  }

  if (!Array.isArray(response.data?.values)) {
    throw new Error(
      response.data?.message || "لم تصل بيانات الشموع."
    );
  }

  // ترتيب الشموع زمنياً من الأقدم إلى الأحدث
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
// 3. EMA
// =====================================

function calculateEMA(prices, period) {
  if (prices.length < period) {
    throw new Error("بيانات EMA غير كافية.");
  }

  const multiplier = 2 / (period + 1);

  let ema = prices
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < prices.length; i++) {
    ema = (prices[i] - ema) * multiplier + ema;
  }

  return ema;
}

// =====================================
// 4. RSI بطريقة Wilder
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
      (avgGain * (period - 1) + Math.max(change, 0)) /
      period;

    avgLoss =
      (avgLoss * (period - 1) + Math.max(-change, 0)) /
      period;
  }

  if (avgLoss === 0) {
    return avgGain === 0 ? 50 : 100;
  }

  const rs = avgGain / avgLoss;

  return 100 - 100 / (1 + rs);
}

// =====================================
// 5. ADX و DI بطريقة Wilder القياسية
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

    const plusDM =
      upMove > downMove && upMove > 0
        ? upMove
        : 0;

    const minusDM =
      downMove > upMove && downMove > 0
        ? downMove
        : 0;

    const tr = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    );

    trValues.push(tr);
    plusDMValues.push(plusDM);
    minusDMValues.push(minusDM);
  }

  let smoothTR = trValues
    .slice(0, period)
    .reduce((a, b) => a + b, 0);

  let smoothPlusDM = plusDMValues
    .slice(0, period)
    .reduce((a, b) => a + b, 0);

  let smoothMinusDM = minusDMValues
    .slice(0, period)
    .reduce((a, b) => a + b, 0);

  const dxValues = [];

  function getDX() {
    if (smoothTR === 0) {
      return {
        dx: 0,
        plusDI: 0,
        minusDI: 0
      };
    }

    const plusDI = 100 * smoothPlusDM / smoothTR;
    const minusDI = 100 * smoothMinusDM / smoothTR;

    const denominator = plusDI + minusDI;

    const dx =
      denominator === 0
        ? 0
        : 100 * Math.abs(plusDI - minusDI) /
          denominator;

    return { dx, plusDI, minusDI };
  }

  dxValues.push(getDX().dx);

  for (let i = period; i < trValues.length; i++) {
    smoothTR =
      smoothTR - smoothTR / period + trValues[i];

    smoothPlusDM =
      smoothPlusDM -
      smoothPlusDM / period +
      plusDMValues[i];

    smoothMinusDM =
      smoothMinusDM -
      smoothMinusDM / period +
      minusDMValues[i];

    dxValues.push(getDX().dx);
  }

  if (dxValues.length < period) {
    throw new Error("بيانات ADX غير كافية.");
  }

  let adx = dxValues
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < dxValues.length; i++) {
    adx =
      (adx * (period - 1) + dxValues[i]) /
      period;
  }

  const latest = getDX();

  return {
    adx,
    plusDI: latest.plusDI,
    minusDI: latest.minusDI
  };
}

// =====================================
// 6. Stochastic
// =====================================

function calculateStochastic(
  candles,
  period = 14,
  smoothK = 3,
  smoothD = 3
) {
  const rawK = [];

  for (let i = period - 1; i < candles.length; i++) {
    const window = candles.slice(i - period + 1, i + 1);

    const highest = Math.max(...window.map(c => c.high));
    const lowest = Math.min(...window.map(c => c.low));

    rawK.push(
      highest === lowest
        ? 50
        : ((candles[i].close - lowest) /
            (highest - lowest)) * 100
    );
  }

  const kValues = [];

  for (let i = smoothK - 1; i < rawK.length; i++) {
    const values = rawK.slice(i - smoothK + 1, i + 1);

    kValues.push(
      values.reduce((a, b) => a + b, 0) / smoothK
    );
  }

  const dValues = [];

  for (let i = smoothD - 1; i < kValues.length; i++) {
    const values = kValues.slice(i - smoothD + 1, i + 1);

    dValues.push(
      values.reduce((a, b) => a + b, 0) / smoothD
    );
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
// 7. Bollinger Bands
// =====================================

function calculateBollinger(prices, period = 20) {
  if (prices.length < period) {
    throw new Error("بيانات Bollinger غير كافية.");
  }

  const values = prices.slice(-period);

  const middle =
    values.reduce((a, b) => a + b, 0) / period;

  const variance =
    values.reduce(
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
    width: middle === 0
      ? 0
      : ((upper - lower) / middle) * 100
  };
}

// =====================================
// 8. ATR بطريقة Wilder
// =====================================

function calculateATR(candles, period = 14) {
  if (candles.length < period + 1) {
    throw new Error("بيانات ATR غير كافية.");
  }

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

  let atr =
    ranges.slice(0, period)
      .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < ranges.length; i++) {
    atr =
      (atr * (period - 1) + ranges[i]) /
      period;
  }

  return atr;
}

// =====================================
// 9. الدعم والمقاومة
// =====================================

function calculateSupportResistance(
  candles,
  price,
  atr
) {
  const data = candles.slice(0, -2);

  const supports = [];
  const resistances = [];

  for (let i = 2; i < data.length - 2; i++) {
    const c = data[i];

    const isSupport =
      c.low < data[i - 1].low &&
      c.low < data[i - 2].low &&
      c.low < data[i + 1].low &&
      c.low < data[i + 2].low;

    const isResistance =
      c.high > data[i - 1].high &&
      c.high > data[i - 2].high &&
      c.high > data[i + 1].high &&
      c.high > data[i + 2].high;

    if (isSupport) supports.push(c.low);
    if (isResistance) resistances.push(c.high);
  }

  const below = supports.filter(level => level < price);
  const above = resistances.filter(level => level > price);

  const support = below.length
    ? Math.max(...below)
    : null;

  const resistance = above.length
    ? Math.min(...above)
    : null;

  const threshold = Math.max(
    atr * 0.35,
    price * 0.0001
  );

  const supportDistance =
    support === null ? null : price - support;

  const resistanceDistance =
    resistance === null ? null : resistance - price;

  return {
    support,
    resistance,
    supports,
    resistances,
    threshold,

    nearSupport:
      supportDistance !== null &&
      supportDistance >= 0 &&
      supportDistance <= threshold,

    nearResistance:
      resistanceDistance !== null &&
      resistanceDistance >= 0 &&
      resistanceDistance <= threshold,

    supportDistance,
    resistanceDistance
  };
}

// =====================================
// 10. كشف كسر الدعم والمقاومة
//     وإعادة الاختبار
// =====================================

function detectBreakoutRetest(candles, sr, atr) {
  const callResult = {
    confirmed: false,
    level: null,
    breakoutTime: null,
    retestTime: null
  };

  const putResult = {
    confirmed: false,
    level: null,
    breakoutTime: null,
    retestTime: null
  };

  const n = candles.length;

  if (n < 20) {
    return {
      call: callResult,
      put: putResult
    };
  }

  const recentStart = Math.max(2, n - 9);

  const breakoutBuffer = Math.max(
    atr * 0.08,
    candles[n - 1].close * 0.00002
  );

  const retestTolerance = Math.max(
    atr * 0.25,
    candles[n - 1].close * 0.00005
  );

  // اختراق المقاومة ثم إعادة اختبارها
  for (const level of sr.resistances) {
    for (let j = recentStart; j < n - 1; j++) {
      const breakout = candles[j];

      if (breakout.close <= level + breakoutBuffer) {
        continue;
      }

      for (let k = j + 1; k < n; k++) {
        const retest = candles[k];

        const touched =
          retest.low <= level + retestTolerance;

        const heldAbove =
          retest.close > level;

        const bullish =
          retest.close > retest.open;

        if (touched && heldAbove && bullish) {
          if (
            !callResult.confirmed ||
            level > callResult.level
          ) {
            callResult.confirmed = true;
            callResult.level = level;
            callResult.breakoutTime = breakout.datetime;
            callResult.retestTime = retest.datetime;
          }
        }
      }
    }
  }

  // كسر الدعم ثم إعادة اختباره
  for (const level of sr.supports) {
    for (let j = recentStart; j < n - 1; j++) {
      const breakout = candles[j];

      if (breakout.close >= level - breakoutBuffer) {
        continue;
      }

      for (let k = j + 1; k < n; k++) {
        const retest = candles[k];

        const touched =
          retest.high >= level - retestTolerance;

        const heldBelow =
          retest.close < level;

        const bearish =
          retest.close < retest.open;

        if (touched && heldBelow && bearish) {
          if (
            !putResult.confirmed ||
            level < putResult.level
          ) {
            putResult.confirmed = true;
            putResult.level = level;
            putResult.breakoutTime = breakout.datetime;
            putResult.retestTime = retest.datetime;
          }
        }
      }
    }
  }

  return {
    call: callResult,
    put: putResult
  };
}

// =====================================
// 11. فلتر التقلبات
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
    ? previous.reduce((a, b) => a + b, 0) /
      previous.length
    : 0;

  return {
    blocked: average > 0 && latest >= average * 2,
    latest,
    average
  };
}

// =====================================
// 12. الاتجاه الأكبر EMA 50 / EMA 200
// =====================================

function calculateHigherTrend(
  prices,
  ema50,
  ema200,
  currentPrice
) {
  if (
    ema50 > ema200 &&
    currentPrice > ema50
  ) {
    return {
      direction: "BULLISH",
      label: "صاعد",
      callAligned: true,
      putAligned: false
    };
  }

  if (
    ema50 < ema200 &&
    currentPrice < ema50
  ) {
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
// 13. محرك تقييم الإشارات من 100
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

  // أ. اتجاه EMA 9/21: 20 نقطة
  if (ema9 > ema21) {
    callScore += 20;
    reasons.push("EMA 9 أعلى من EMA 21: اتجاه صاعد");
  } else if (ema9 < ema21) {
    putScore += 20;
    reasons.push("EMA 9 أسفل EMA 21: اتجاه هابط");
  }

  // ب. RSI: 10 نقاط
  if (rsi >= 50 && rsi <= 70) {
    callScore += 10;
    reasons.push("RSI يدعم الصعود");
  } else if (rsi >= 30 && rsi <= 50) {
    putScore += 10;
    reasons.push("RSI يدعم الهبوط");
  }

  // ج. ADX وDI: 15 نقطة
  if (adxData.adx >= MIN_ADX) {
    if (adxData.plusDI > adxData.minusDI) {
      callScore += 15;
      reasons.push("ADX وDI يدعمان الصعود");
    } else if (adxData.minusDI > adxData.plusDI) {
      putScore += 15;
      reasons.push("ADX وDI يدعمان الهبوط");
    }
  }

  // د. Stochastic: 10 نقاط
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

  // هـ. Bollinger: 10 نقاط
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

  // و. تأكيد الشمعة: 10 نقاط
  if (latest.close > latest.open) {
    callScore += 10;
    reasons.push("الشمعة المكتملة صاعدة");
  } else if (latest.close < latest.open) {
    putScore += 10;
    reasons.push("الشمعة المكتملة هابطة");
  }

  // ز. الاتجاه الأكبر: 10 نقاط
  if (higherTrend.callAligned) {
    callScore += 10;
    reasons.push("EMA 50/200 يؤكد الاتجاه الصاعد");
  } else if (higherTrend.putAligned) {
    putScore += 10;
    reasons.push("EMA 50/200 يؤكد الاتجاه الهابط");
  }

  // ح. كسر المستوى وإعادة اختباره: 15 نقطة
  if (breakoutRetest.call.confirmed) {
    callScore += 15;
    reasons.push("اختراق المقاومة وإعادة اختبار ناجحة");
  }

  if (breakoutRetest.put.confirmed) {
    putScore += 15;
    reasons.push("كسر الدعم وإعادة اختبار ناجحة");
  }

  return {
    callScore,
    putScore,
    reasons
  };
}

// =====================================
// 14. تحليل السوق واتخاذ القرار
// =====================================

async function analyzeMarket(marketKey) {
  const market = markets[marketKey];

  if (!market) {
    throw new Error("السوق غير موجود.");
  }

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

  const sr = calculateSupportResistance(
    candles,
    currentPrice,
    atr
  );

  const higherTrend = calculateHigherTrend(
    prices,
    ema50,
    ema200,
    currentPrice
  );

  const breakoutRetest = detectBreakoutRetest(
    candles,
    sr,
    atr
  );

  const volatility = checkVolatility(candles);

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

  const {
    callScore,
    putScore,
    reasons
  } = scores;

  const difference = Math.abs(callScore - putScore);

  let signal = "NO SIGNAL";
  let reason = "الشروط غير مكتملة.";

  const strongestScore = Math.max(callScore, putScore);

  if (volatility.blocked) {
    reason = "تقلب غير طبيعي؛ تم منع الإشارة.";

  } else if (adxData.adx < MIN_ADX) {
    reason = "قوة الاتجاه ضعيفة حسب ADX.";

  } else if (sr.nearSupport && sr.nearResistance) {
    reason = "السعر محصور بين دعم ومقاومة قريبين.";

  } else if (difference < MIN_SCORE_DIFFERENCE) {
    reason = "المؤشرات متعارضة أو متقاربة.";

  } else if (strongestScore < MIN_SIGNAL_SCORE) {
    reason = "التقييم أقل من الحد الأدنى للإشارة.";

  } else if (callScore > putScore) {

    if (!higherTrend.callAligned) {
      reason = "تم منع CALL: الاتجاه الأكبر لا يؤكد الصعود.";

    } else if (!breakoutRetest.call.confirmed) {
      reason = "انتظار اختراق المقاومة وإعادة اختبارها.";

    } else if (
      sr.nearResistance &&
      !breakoutRetest.call.confirmed
    ) {
      reason = "تم منع CALL بسبب قرب المقاومة.";

    } else if (stochastic.k >= 95 || rsi >= 75) {
      reason = "تشبع شرائي شديد؛ تم منع CALL.";

    } else {
      signal = "CALL";
      reason = "اختراق المقاومة وإعادة اختبار ناجحة مع توافق الاتجاه.";
    }

  } else if (putScore > callScore) {

    if (!higherTrend.putAligned) {
      reason = "تم منع PUT: الاتجاه الأكبر لا يؤكد الهبوط.";

    } else if (!breakoutRetest.put.confirmed) {
      reason = "انتظار كسر الدعم وإعادة اختباره.";

    } else if (
      sr.nearSupport &&
      !breakoutRetest.put.confirmed
    ) {
      reason = "تم منع PUT بسبب قرب الدعم.";

    } else if (stochastic.k <= 5 || rsi <= 25) {
      reason = "تشبع بيعي شديد؛ تم منع PUT.";

    } else {
      signal = "PUT";
      reason = "كسر الدعم وإعادة اختبار ناجحة مع توافق الاتجاه.";
    }
  }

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

    callScore,
    putScore,
    difference,
    confidence: strongestScore,

    signal,
    reason,
    reasons,

    candleTime: latest.datetime,

    time: new Date().toLocaleString("ar-SA", {
      timeZone: "Asia/Riyadh"
    })
  };
}

// =====================================
// 15. تنسيق تقرير التحليل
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
      ? "مؤهل للإشارة من ناحية التقييم"
      : "غير مؤهل";

  const reasonList = r.reasons.length
    ? r.reasons.map(x => `• ${x}`).join("\n")
    : "• لا توجد تأكيدات كافية";

  const callStatus = r.breakoutRetest.call.confirmed
    ? `مؤكد عند ${fmt(r.breakoutRetest.call.level)}`
    : "لم يتأكد";

  const putStatus = r.breakoutRetest.put.confirmed
    ? `مؤكد عند ${fmt(r.breakoutRetest.put.level)}`
    : "لم يتأكد";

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

━━━━━━━━━━━━━━━━

🧭 الاتجاه الأكبر:
${r.higherTrend.label}

🔎 كسر المقاومة وإعادة الاختبار:
${callStatus}

🔎 كسر الدعم وإعادة الاختبار:
${putStatus}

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

القرار: ${r.reason}

🕒 ${r.time}

⚠️ التقييم ليس نسبة نجاح ولا ضماناً للربح.
`;
}

// =====================================
// 16. إرسال التحليل
// =====================================

async function sendAnalysis(chatId) {
  try {
    await bot.sendMessage(
      chatId,
      "⏳ جارٍ جلب البيانات وتحليل السوق..."
    );

    const result = await analyzeMarket(selectedMarket);

    await bot.sendMessage(
      chatId,
      formatAnalysis(result)
    );

  } catch (error) {
    console.error("Analysis error:", error);

    await bot.sendMessage(
      chatId,
      `❌ تعذر التحليل.\nالسبب: ${error.message}`
    );
  }
}

// =====================================
// 17. أوامر Telegram
// =====================================

bot.on("message", msg => {
  console.log("Telegram message received:", msg.text);
});

bot.onText(/^\/start(?:@\w+)?$/, async msg => {
  try {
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
    `);
  } catch (error) {
    console.error("Start command error:", error);
  }
});

bot.onText(/^\/analyze(?:@\w+)?$/, async msg => {
  console.log("Analyze command received");
  await sendAnalysis(msg.chat.id);
});

bot.onText(/^\/myid(?:@\w+)?$/, async msg => {
  await bot.sendMessage(
    msg.chat.id,
    `رقم المحادثة:\n${msg.chat.id}`
  );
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

الإضافات:
✅ ADX بطريقة Wilder
✅ EMA 50 و EMA 200
✅ كسر الدعم والمقاومة
✅ إعادة اختبار المستوى
  `);
});

// =====================================
// 18. قائمة الأسواق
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
    {
      reply_markup: getMarketsKeyboard()
    }
  );
});

// =====================================
// 19. اختيار السوق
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
// 20. بدء المراقبة
// =====================================

bot.onText(/^\/startmonitor(?:@\w+)?$/, async msg => {
  if (monitorTimer) {
    return bot.sendMessage(
      msg.chat.id,
      "المراقبة تعمل بالفعل."
    );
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

          await bot.sendMessage(
            destination,
            "🔔 إشارة جديدة\n\n" + formatAnalysis(result)
          );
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
// 21. إيقاف المراقبة
// =====================================

bot.onText(/^\/stopmonitor(?:@\w+)?$/, async msg => {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
    monitorChatId = null;
    monitorCount = 0;
  }

  await bot.sendMessage(
    msg.chat.id,
    "⏹ تم إيقاف المراقبة."
  );
});

// =====================================
// 22. معالجة أخطاء Telegram
// =====================================

bot.on("polling_error", error => {
  console.error("TELEGRAM POLLING ERROR:", error);
});

bot.on("error", error => {
  console.error("TELEGRAM ERROR:", error);
});

bot.getMe()
  .then(info => {
    console.log(
      `Telegram bot connected: @${info.username}`
    );
  })
  .catch(error => {
    console.error(
      "Telegram connection failed:",
      error.message
    );
  });

// =====================================
// 23. خادم Render
// =====================================

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8"
  });

  res.end("SMART IQ SIGNALS 30 is running");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `SMART IQ SIGNALS 30 running on port ${PORT}`
  );
});
