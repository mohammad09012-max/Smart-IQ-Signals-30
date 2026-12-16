
require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const http = require("http");
const axios = require("axios");

// ==========================================
// 1. الإعدادات الأساسية
// ==========================================

const BOT_TOKEN = process.env.BOT_TOKEN;
const TWELVE_DATA_API_KEY = process.env.TWELVE_DATA_API_KEY;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || "";
const PORT = process.env.PORT || 10000;
const API_URL = "https://api.twelvedata.com";

if (!BOT_TOKEN || !TWELVE_DATA_API_KEY) {
  console.error("BOT_TOKEN أو TWELVE_DATA_API_KEY غير موجود.");
  process.exit(1);
}

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

const markets = {
  GOLD: { name: "الذهب", symbol: "XAU/USD", type: "standard" },
  EURUSD: { name: "اليورو/الدولار", symbol: "EUR/USD", type: "standard" },
  GBPUSD: { name: "الجنيه/الدولار", symbol: "GBP/USD", type: "standard" },
  USDJPY: { name: "الدولار/الين", symbol: "USD/JPY", type: "standard" },
  SOL: { name: "سولانا", symbol: "SOL/USD", type: "standard" },

  EURJPY_OTC: { name: "اليورو/الين OTC", symbol: "EUR/JPY OTC", type: "otc" },
  GBPJPY_OTC: { name: "الجنيه/الين OTC", symbol: "GBP/JPY OTC", type: "otc" },
  AUDUSD_OTC: { name: "الأسترالي/الأمريكي OTC", symbol: "AUD/USD OTC", type: "otc" },
  US100_OTC: { name: "ناسداك 100 OTC", symbol: "US100 OTC", type: "otc" }
};

let selectedMarket = "GOLD";
let monitorInterval = null;
let monitorChecks = 0;
let monitorChatId = null;
let isChecking = false;
let lastSignalKey = null;

const MONITOR_INTERVAL = 60000;
const MAX_MONITOR_CHECKS = 20;
const TRADE_DURATION = "دقيقة واحدة";
const MIN_ADX = 20;

const VOLATILITY_PERIOD = 14;
const MAX_CANDLE_RATIO = 2;
const MAX_ATR_RATIO = 1.5;

const NEWS_BEFORE_MINUTES = 15;
const NEWS_AFTER_MINUTES = 15;
const NEWS_TIME_ZONE = "Asia/Riyadh";

let scheduledNews = [];
let nextNewsId = 1;

// ==========================================
// 2. الأدوات المساعدة
// ==========================================

function isAdmin(msg) {
  return ADMIN_CHAT_ID &&
    String(msg.chat.id) === String(ADMIN_CHAT_ID);
}

function adminDenied(chatId) {
  return bot.sendMessage(
    chatId,
    "⛔ هذا الأمر مخصص للمشرف. تحقق من ADMIN_CHAT_ID في Render."
  );
}

function formatSaudiTime(timestamp) {
  return new Date(timestamp).toLocaleString("ar-SA", {
    timeZone: NEWS_TIME_ZONE
  });
}

function isNewsBlocked(marketKey) {
  const now = Date.now();

  return scheduledNews.find(news => {
    const applies =
      news.marketKey === "ALL" ||
      news.marketKey === marketKey;

    const inside =
      now >= news.timestamp - NEWS_BEFORE_MINUTES * 60000 &&
      now <= news.timestamp + NEWS_AFTER_MINUTES * 60000;

    return applies && inside;
  }) || null;
}

// ==========================================
// 3. جلب بيانات السوق
// ==========================================

async function getCandles(marketKey) {
  const market = markets[marketKey];

  if (!market) {
    throw new Error("السوق غير موجود.");
  }

  if (market.type === "otc") {
    throw new Error(
      "تحليل OTC متوقف حتى ربط مصدر بيانات مطابق لأسعار IQ Option."
    );
  }

  const response = await axios.get(
    `${API_URL}/time_series`,
    {
      params: {
        symbol: market.symbol,
        interval: "1min",
        outputsize: 70,
        apikey: TWELVE_DATA_API_KEY,
        timezone: "UTC"
      },
      timeout: 20000
    }
  );

  if (response.data?.status === "error") {
    throw new Error(
      response.data.message || "خطأ من مزود البيانات."
    );
  }

  if (!Array.isArray(response.data?.values)) {
    throw new Error("لم تصل بيانات الشموع.");
  }

  const candles = response.data.values
    .map(item => ({
      datetime: item.datetime,
      open: Number(item.open),
      high: Number(item.high),
      low: Number(item.low),
      close: Number(item.close),
      volume: Number(item.volume || 0)
    }))
    .filter(c =>
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close)
    )
    .reverse();

  // استبعاد أحدث شمعة لاحتمال عدم اكتمالها.
  const completed = candles.slice(0, -1);

  if (completed.length < 40) {
    throw new Error("عدد الشموع المكتملة غير كافٍ.");
  }

  return completed;
}

// ==========================================
// 4. EMA و RSI
// ==========================================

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

function calculateRSI(prices, period = 14) {
  if (prices.length < period + 1) {
    throw new Error("بيانات RSI غير كافية.");
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = prices[i] - prices[i - 1];

    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let i = period + 1; i < prices.length; i++) {
    const change = prices[i] - prices[i - 1];

    averageGain =
      (averageGain * (period - 1) + Math.max(change, 0)) / period;

    averageLoss =
      (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
  }

  if (averageLoss === 0) {
    return averageGain === 0 ? 50 : 100;
  }

  const rs = averageGain / averageLoss;

  return 100 - 100 / (1 + rs);
}

// ==========================================
// 5. ADX
// ==========================================

function calculateADX(candles, period = 14) {
  if (candles.length < period * 2 + 2) {
    throw new Error("بيانات ADX غير كافية.");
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

  let smoothTR = tr.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothPlus = plusDM.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothMinus = minusDM.slice(0, period).reduce((a, b) => a + b, 0);

  const dxValues = [];

  for (let i = period; i < tr.length; i++) {
    smoothTR = smoothTR - smoothTR / period + tr[i];
    smoothPlus = smoothPlus - smoothPlus / period + plusDM[i];
    smoothMinus = smoothMinus - smoothMinus / period + minusDM[i];

    const plusDI =
      smoothTR === 0 ? 0 : 100 * smoothPlus / smoothTR;

    const minusDI =
      smoothTR === 0 ? 0 : 100 * smoothMinus / smoothTR;

    const denominator = plusDI + minusDI;

    dxValues.push(
      denominator === 0
        ? 0
        : 100 * Math.abs(plusDI - minusDI) / denominator
    );
  }

  if (dxValues.length < period) {
    throw new Error("بيانات ADX غير كافية.");
  }

  let adx =
    dxValues.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < dxValues.length; i++) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
  }

  return adx;
}

// ==========================================
// 6. فلتر التقلبات ATR
// ==========================================

function calculateVolatilityFilter(
  candles,
  period = VOLATILITY_PERIOD
) {
  if (candles.length < period * 2 + 2) {
    throw new Error("بيانات التقلبات غير كافية.");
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

  const latestTR = ranges[ranges.length - 1];

  const previousRanges = ranges.slice(-(period + 1), -1);

  const averagePreviousTR =
    previousRanges.reduce((a, b) => a + b, 0) / period;

  const recentATRValues = ranges.slice(-period);

  const recentATR =
    recentATRValues.reduce((a, b) => a + b, 0) / period;

  const previousATRValues =
    ranges.slice(-(period * 2), -period);

  const previousATR =
    previousATRValues.reduce((a, b) => a + b, 0) / period;

  const candleRatio =
    averagePreviousTR === 0 ? 0 : latestTR / averagePreviousTR;

  const atrRatio =
    previousATR === 0 ? 0 : recentATR / previousATR;

  const abnormalCandle = candleRatio >= MAX_CANDLE_RATIO;
  const risingVolatility = atrRatio >= MAX_ATR_RATIO;

  let reason = "التقلبات ضمن الحدود المحددة.";

  if (abnormalCandle && risingVolatility) {
    reason = "شمعة غير طبيعية وارتفاع في التقلبات.";
  } else if (abnormalCandle) {
    reason = "تم اكتشاف شمعة ذات حركة غير طبيعية.";
  } else if (risingVolatility) {
    reason = "ارتفاع كبير في متوسط التقلبات.";
  }

  return {
    blocked: abnormalCandle || risingVolatility,
    latestTR,
    recentATR,
    previousATR,
    candleRatio,
    atrRatio,
    reason
  };
}

// ==========================================
// 7. Stochastic
// ==========================================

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
    const close = candles[i].close;

    const range = highest - lowest;

    rawK.push(
      range === 0 ? 50 : ((close - lowest) / range) * 100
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

  if (!kValues.length || !dValues.length) {
    throw new Error("بيانات Stochastic غير كافية.");
  }

  return {
    k: kValues[kValues.length - 1],
    d: dValues[dValues.length - 1]
  };
}

function getStochasticStatus(k, d) {
  if (k >= 80 && d >= 80) return "تشبع شرائي";
  if (k <= 20 && d <= 20) return "تشبع بيعي";
  if (k > d) return "الزخم يميل للصعود";
  if (k < d) return "الزخم يميل للهبوط";

  return "زخم محايد";
}

// ==========================================
// 8. Bollinger Bands
// ==========================================

function calculateBollingerBands(
  prices,
  period = 20,
  multiplier = 2
) {
  if (prices.length < period) {
    throw new Error("بيانات Bollinger غير كافية.");
  }

  const values = prices.slice(-period);

  const middle =
    values.reduce((a, b) => a + b, 0) / period;

  const variance = values.reduce(
    (sum, price) => sum + Math.pow(price - middle, 2),
    0
  ) / period;

  const deviation = Math.sqrt(variance);

  const upper = middle + multiplier * deviation;
  const lower = middle - multiplier * deviation;

  return {
    upper,
    middle,
    lower,
    width: middle === 0
      ? 0
      : ((upper - lower) / middle) * 100
  };
}

// ==========================================
// 9. الدعم والمقاومة
// ==========================================

function calculateSupportResistance(candles, currentPrice) {
  const supports = [];
  const resistances = [];

  const data = candles.slice(-60);

  for (let i = 2; i < data.length - 2; i++) {
    const high = data[i].high;
    const low = data[i].low;

    const isHigh =
      high > data[i - 1].high &&
      high > data[i - 2].high &&
      high > data[i + 1].high &&
      high > data[i + 2].high;

    const isLow =
      low < data[i - 1].low &&
      low < data[i - 2].low &&
      low < data[i + 1].low &&
      low < data[i + 2].low;

    if (isHigh && high > currentPrice) {
      resistances.push(high);
    }

    if (isLow && low < currentPrice) {
      supports.push(low);
    }
  }

  const support = supports.length
    ? Math.max(...supports)
    : null;

  const resistance = resistances.length
    ? Math.min(...resistances)
    : null;

  return {
    support,
    resistance,
    supportDistance: support === null
      ? null
      : currentPrice - support,
    resistanceDistance: resistance === null
      ? null
      : resistance - currentPrice
  };
}

// ==========================================
// 10. محرك تحليل السوق
// ==========================================

async function analyzeMarket(marketKey) {
  const market = markets[marketKey];

  if (!market) {
    throw new Error("السوق غير موجود.");
  }

  if (market.type === "otc") {
    throw new Error("تحليل OTC متوقف مؤقتاً.");
  }

  const candles = await getCandles(marketKey);
  const prices = candles.map(c => c.close);

  const currentPrice = prices[prices.length - 1];
  const previousPrice = prices[prices.length - 2];

  const ema9 = calculateEMA(prices, 9);
  const ema21 = calculateEMA(prices, 21);
  const rsi = calculateRSI(prices, 14);
  const adx = calculateADX(candles, 14);

  const stochastic =
    calculateStochastic(candles, 14, 3, 3);

  const bollinger =
    calculateBollingerBands(prices, 20, 2);

  const sr =
    calculateSupportResistance(candles, currentPrice);

  const volatility =
    calculateVolatilityFilter(candles);

  const latest = candles[candles.length - 1];

  const bullishCandle = latest.close > latest.open;
  const bearishCandle = latest.close < latest.open;

  const bullishTrend = ema9 > ema21;
  const bearishTrend = ema9 < ema21;

  const bullishMomentum =
    stochastic.k > stochastic.d && stochastic.k < 80;

  const bearishMomentum =
    stochastic.k < stochastic.d && stochastic.k > 20;

  const rsiBullish = rsi > 50 && rsi < 70;
  const rsiBearish = rsi < 50 && rsi > 30;

  const nearResistance =
    sr.resistanceDistance !== null &&
    sr.resistanceDistance <= currentPrice * 0.001;

  const nearSupport =
    sr.supportDistance !== null &&
    sr.supportDistance <= currentPrice * 0.001;

  let callScore = 0;
  let putScore = 0;

  if (bullishTrend) callScore += 2;
  if (bearishTrend) putScore += 2;

  if (rsiBullish) callScore++;
  if (rsiBearish) putScore++;

  if (bullishMomentum) callScore++;
  if (bearishMomentum) putScore++;

  if (bullishCandle) callScore++;
  if (bearishCandle) putScore++;

  if (currentPrice > bollinger.middle) callScore++;
  if (currentPrice < bollinger.middle) putScore++;

  if (nearSupport) callScore++;
  if (nearResistance) putScore++;

  let signal = "NO SIGNAL";
  let reason = "الشروط غير مكتملة.";

  if (volatility.blocked) {
    reason = volatility.reason;
  } else if (adx < MIN_ADX) {
    reason = "قوة الاتجاه ضعيفة حسب ADX.";
  } else if (callScore >= 5 && callScore > putScore) {
    if (nearResistance) {
      reason = "السعر قريب من المقاومة؛ تم منع CALL.";
    } else if (stochastic.k >= 80) {
      reason = "تشبع شرائي؛ تم منع CALL.";
    } else {
      signal = "CALL";
      reason = "توافق مؤشرات الاتجاه والزخم والسعر.";
    }
  } else if (putScore >= 5 && putScore > callScore) {
    if (nearSupport) {
      reason = "السعر قريب من الدعم؛ تم منع PUT.";
    } else if (stochastic.k <= 20) {
      reason = "تشبع بيعي؛ تم منع PUT.";
    } else {
      signal = "PUT";
      reason = "توافق مؤشرات الاتجاه والزخم والسعر.";
    }
  }

  const confidence = Math.min(
    95,
    Math.round((Math.max(callScore, putScore) / 7) * 100)
  );

  return {
    marketKey,
    marketName: market.name,
    symbol: market.symbol,
    currentPrice,
    previousPrice,
    ema9,
    ema21,
    rsi,
    adx,
    stochastic,
    stochasticStatus: getStochasticStatus(
      stochastic.k,
      stochastic.d
    ),
    bollinger,
    supportResistance: sr,
    volatility,
    callScore,
    putScore,
    confidence,
    signal,
    reason,
    tradeDuration: TRADE_DURATION,
    dataInterval: "دقيقة واحدة",
    analysisTime: new Date().toLocaleString("ar-SA", {
      timeZone: NEWS_TIME_ZONE
    })
  };
}

// ==========================================
// 11. تنسيق التقرير
// ==========================================

function formatAnalysis(result) {
  const signalText =
    result.signal === "CALL"
      ? "🟢 CALL — صعود"
      : result.signal === "PUT"
        ? "🔴 PUT — هبوط"
        : "⚪ لا توجد إشارة";

  const fmt = value =>
    value === null || value === undefined
      ? "غير محدد"
      : Number(value).toFixed(5);

  const sr = result.supportResistance;

  return `
📊 SMART IQ SIGNALS 30

السوق: ${result.marketName}
الرمز: ${result.symbol}

💰 السعر: ${result.currentPrice}

EMA 9: ${result.ema9.toFixed(5)}
EMA 21: ${result.ema21.toFixed(5)}

RSI 14: ${result.rsi.toFixed(2)}
ADX 14: ${result.adx.toFixed(2)}

Stochastic K: ${result.stochastic.k.toFixed(2)}
Stochastic D: ${result.stochastic.d.toFixed(2)}
الحالة: ${result.stochasticStatus}

Bollinger Upper: ${fmt(result.bollinger.upper)}
Bollinger Middle: ${fmt(result.bollinger.middle)}
Bollinger Lower: ${fmt(result.bollinger.lower)}
Bollinger Width: ${result.bollinger.width.toFixed(3)}%

الدعم: ${fmt(sr.support)}
المقاومة: ${fmt(sr.resistance)}

قوة CALL: ${result.callScore}/7
قوة PUT: ${result.putScore}/7

التقييم الحسابي: ${result.confidence}%

${signalText}

⏱ مدة الصفقة المقترحة: ${result.tradeDuration}
📊 فاصل البيانات: ${result.dataInterval}

السبب: ${result.reason}

🕒 ${result.analysisTime}

⚠️ التقييم الحسابي ليس احتمالاً مضموناً للربح.
`;
}

// ==========================================
// 12. أوامر Telegram
// ==========================================

bot.onText(/^\/start$/, async msg => {
  await bot.sendMessage(msg.chat.id, `
مرحباً بك في SMART IQ SIGNALS 30 👋

أوامر البوت:

/markets - عرض الأسواق
/analyze - تحليل السوق
/status - حالة البوت
/myid - رقم المحادثة
/startmonitor - بدء المراقبة
/stopmonitor - إيقاف المراقبة

الأسواق التقليدية تستخدم Twelve Data.
أسواق OTC متاحة بالقائمة لكن تحليلها متوقف مؤقتاً.
`);
});

bot.onText(/^\/myid$/, async msg => {
  await bot.sendMessage(
    msg.chat.id,
    `رقم المحادثة:\n${msg.chat.id}`
  );
});

bot.onText(/^\/status$/, async msg => {
  const market = markets[selectedMarket];

  await bot.sendMessage(msg.chat.id, `
📊 SMART IQ SIGNALS 30

الحالة: 🟢 متصل
السوق: ${market.name}
الرمز: ${market.symbol}
نوع السوق: ${market.type}

المراقبة: ${monitorInterval ? "تعمل" : "متوقفة"}
مدة الصفقة المقترحة: ${TRADE_DURATION}
فاصل البيانات: دقيقة واحدة
`);
});

// ==========================================
// 13. قائمة الأسواق
// ==========================================

function getMarketsKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "🥇 الذهب XAU/USD", callback_data: "market_GOLD" }
      ],
      [
        { text: "EUR/USD", callback_data: "market_EURUSD" },
        { text: "GBP/USD", callback_data: "market_GBPUSD" }
      ],
      [
        { text: "USD/JPY", callback_data: "market_USDJPY" },
        { text: "SOL/USD", callback_data: "market_SOL" }
      ],
      [
        { text: "EUR/JPY OTC", callback_data: "market_EURJPY_OTC" }
      ],
      [
        { text: "GBP/JPY OTC", callback_data: "market_GBPJPY_OTC" }
      ],
      [
        { text: "AUD/USD OTC", callback_data: "market_AUDUSD_OTC" }
      ],
      [
        { text: "US100 OTC", callback_data: "market_US100_OTC" }
      ]
    ]
  };
}

bot.onText(/^\/markets$/, async msg => {
  await bot.sendMessage(
    msg.chat.id,
    "📊 اختر السوق:\n🟢 الأسواق التقليدية قابلة للتحليل.\n🟠 أسواق OTC متوقفة مؤقتاً.",
    { reply_markup: getMarketsKeyboard() }
  );
});

bot.on("callback_query", async query => {
  try {
    const data = query.data || "";

    if (!data.startsWith("market_")) return;

    const marketKey = data.slice(7);
    const market = markets[marketKey];

    if (!market) {
      await bot.answerCallbackQuery(query.id, {
        text: "السوق غير موجود."
      });
      return;
    }

    selectedMarket = marketKey;

    await bot.answerCallbackQuery(query.id, {
      text: `تم اختيار ${market.name}`
    });

    await bot.sendMessage(query.message.chat.id, `
✅ تم اختيار ${market.name}
الرمز: ${market.symbol}

${market.type === "otc"
  ? "⚠️ تحليل OTC متوقف مؤقتاً."
  : "🟢 يمكن تحليل السوق عبر Twelve Data."}

أرسل /analyze للتحليل.
`);
  } catch (error) {
    console.error("Callback error:", error.message);
  }
});

// ==========================================
// 14. أمر التحليل
// ==========================================

bot.onText(/^\/analyze$/, async msg => {
  const chatId = msg.chat.id;

  await bot.sendMessage(
    chatId,
    `⏳ جارٍ تحليل ${markets[selectedMarket].name}...`
  );

  try {
    const result = await analyzeMarket(selectedMarket);

    await bot.sendMessage(
      chatId,
      formatAnalysis(result)
    );
  } catch (error) {
    console.error("Analysis error:", error.message);

    await bot.sendMessage(
      chatId,
      `⚠️ تعذر التحليل:\n${error.message}`
    );
  }
});

// ==========================================
// 15. أوامر الأخبار الاقتصادية
// ==========================================

bot.onText(
  /^\/newsadd(?:@\w+)?\s+(\S+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.+)$/i,
  async (msg, match) => {
    const chatId = msg.chat.id;

    if (!isAdmin(msg)) return adminDenied(chatId);

    const marketKey = match[1].toUpperCase();
    const date = match[2];
    const time = match[3];
    const title = match[4].trim();

    if (marketKey !== "ALL" && !markets[marketKey]) {
      return bot.sendMessage(
        chatId,
        "السوق غير معروف. استخدم ALL أو مفتاح سوق صحيح."
      );
    }

    const timestamp =
      new Date(`${date}T${time}:00+03:00`).getTime();

    if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
      return bot.sendMessage(
        chatId,
        "التاريخ أو الوقت غير صحيح أو أن موعد الخبر قد مضى."
      );
    }

    const news = {
      id: nextNewsId++,
      marketKey,
      title,
      timestamp
    };

    scheduledNews.push(news);

    await bot.sendMessage(chatId, `
✅ تمت إضافة الخبر.

رقم الخبر: ${news.id}
السوق: ${marketKey}
الخبر: ${title}
الموعد: ${formatSaudiTime(timestamp)}

سيوقف الفلتر الإشارات قبل الخبر وبعده لمدة 15 دقيقة.
`);
  }
);

bot.onText(/^\/newslist(?:@\w+)?$/, async msg => {
  if (!isAdmin(msg)) return adminDenied(msg.chat.id);

  if (!scheduledNews.length) {
    return bot.sendMessage(msg.chat.id, "لا توجد أخبار مجدولة.");
  }

  const lines = scheduledNews.map(news =>
    `رقم ${news.id} | ${news.marketKey}\n${news.title}\n${formatSaudiTime(news.timestamp)}`
  );

  await bot.sendMessage(
    msg.chat.id,
    "📰 الأخبار المجدولة:\n\n" + lines.join("\n\n")
  );
});

bot.onText(/^\/newsremove(?:@\w+)?\s+(\d+)$/i, async (msg, match) => {
  if (!isAdmin(msg)) return adminDenied(msg.chat.id);

  const id = Number(match[1]);
  const index = scheduledNews.findIndex(news => news.id === id);

  if (index === -1) {
    return bot.sendMessage(msg.chat.id, "لم يتم العثور على الخبر.");
  }

  const removed = scheduledNews.splice(index, 1)[0];

  await bot.sendMessage(
    msg.chat.id,
    `✅ تم حذف الخبر: ${removed.title}`
  );
});

bot.onText(/^\/newsstatus(?:@\w+)?$/, async msg => {
  if (!isAdmin(msg)) return adminDenied(msg.chat.id);

  await bot.sendMessage(msg.chat.id, `
📰 فلتر الأخبار

الحالة: مفعّل
قبل الخبر: ${NEWS_BEFORE_MINUTES} دقيقة
بعد الخبر: ${NEWS_AFTER_MINUTES} دقيقة
المنطقة الزمنية: ${NEWS_TIME_ZONE}
الأخبار المجدولة: ${scheduledNews.length}

مثال:
 /newsadd ALL 2026-12-17 15:30 اسم الخبر
`);
});

// ==========================================
// 16. المراقبة التلقائية
// ==========================================

async function checkMarket() {
  if (isChecking || !monitorInterval || !monitorChatId) return;

  isChecking = true;

  try {
    const marketKey = selectedMarket;
    const market = markets[marketKey];

    if (!market || market.type === "otc") {
      await bot.sendMessage(
        monitorChatId,
        "⚠️ توقفت المراقبة لأن السوق المختار OTC."
      );

      clearInterval(monitorInterval);
      monitorInterval = null;
      monitorChatId = null;
      monitorChecks = 0;
      return;
    }

    const news = isNewsBlocked(marketKey);

    if (news) {
      console.log(`News filter active: ${news.title}`);
      monitorChecks++;
    } else {
      const result = await analyzeMarket(marketKey);
      monitorChecks++;

      if (result.signal === "CALL" || result.signal === "PUT") {
        const signalKey = [
          result.marketKey,
          result.signal,
          result.currentPrice
        ].join("_");

        if (signalKey !== lastSignalKey) {
          lastSignalKey = signalKey;

          await bot.sendMessage(
            monitorChatId,
            "🚨 إشارة جديدة\n\n" + formatAnalysis(result)
          );
        }
      }
    }

    if (monitorChecks >= MAX_MONITOR_CHECKS && monitorInterval) {
      const destination = monitorChatId;

      clearInterval(monitorInterval);
      monitorInterval = null;
      monitorChatId = null;
      monitorChecks = 0;

      await bot.sendMessage(
        destination,
        "⏹ انتهت دورة المراقبة بعد 20 فحصاً. أرسل /startmonitor لتشغيل دورة جديدة."
      );
    }
  } catch (error) {
    console.error("Monitor error:", error.message);

    if (monitorChatId) {
      await bot.sendMessage(
        monitorChatId,
        `⚠️ خطأ أثناء المراقبة:\n${error.message}`
      ).catch(() => {});
    }
  } finally {
    isChecking = false;
  }
}

// ==========================================
// 17. تشغيل وإيقاف المراقبة
// ==========================================

bot.onText(/^\/startmonitor$/, async msg => {
  const chatId = msg.chat.id;
  const market = markets[selectedMarket];

  if (monitorInterval) {
    return bot.sendMessage(
      chatId,
      "المراقبة تعمل بالفعل. أرسل /stopmonitor لإيقافها."
    );
  }

  if (!market || market.type === "otc") {
    return bot.sendMessage(
      chatId,
      "⚠️ اختر سوقاً تقليدياً. أسواق OTC غير مفعلة للتحليل."
    );
  }

  monitorChatId = chatId;
  monitorChecks = 0;
  lastSignalKey = null;

  await bot.sendMessage(chatId, `
🟢 بدأت المراقبة التلقائية.

السوق: ${market.name}
الرمز: ${market.symbol}

الفاصل: دقيقة واحدة
عدد الفحوصات: 20
`);

  monitorInterval = setInterval(
    checkMarket,
    MONITOR_INTERVAL
  );

  await checkMarket();
});

bot.onText(/^\/stopmonitor$/, async msg => {
  if (monitorInterval) {
    clearInterval(monitorInterval);
  }

  monitorInterval = null;
  monitorChatId = null;
  monitorChecks = 0;

  await bot.sendMessage(
    msg.chat.id,
    "⏹ تم إيقاف المراقبة."
  );
});

// ==========================================
// 18. معالجة أخطاء Telegram
// ==========================================

bot.on("polling_error", error => {
  console.error("Telegram polling error:", error.message);
});

bot.on("error", error => {
  console.error("Telegram bot error:", error.message);
});

// ==========================================
// 19. خادم Render
// ==========================================

const server = http.createServer((req, res) => {
  if (req.url === "/" || req.url === "/health") {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8"
    });

    res.end("SMART IQ SIGNALS 30 is running");
    return;
  }

  res.writeHead(404, {
    "Content-Type": "text/plain; charset=utf-8"
  });

  res.end("Not Found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `SMART IQ SIGNALS 30 listening on port ${PORT}`
  );
});
