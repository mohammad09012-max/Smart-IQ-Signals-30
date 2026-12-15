
require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const http = require("http");
const axios = require("axios");

const token = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 10000;
const API_URL = "https://api.twelvedata.com";

if (!token || !process.env.TWELVE_DATA_API_KEY) {
  console.error("Missing BOT_TOKEN or TWELVE_DATA_API_KEY");
  process.exit(1);
}

const bot = new TelegramBot(token, { polling: true });

const markets = {
  GOLD: { name: "الذهب", symbol: "XAU/USD" },
  EURUSD: { name: "اليورو/الدولار", symbol: "EUR/USD" },
  GBPUSD: { name: "الجنيه/الدولار", symbol: "GBP/USD" },
  USDJPY: { name: "الدولار/الين", symbol: "USD/JPY" },
  SOL: { name: "سولانا", symbol: "SOL/USD" }
};

let selectedMarket = "GOLD";
let monitorInterval = null;
let monitorChecks = 0;
let lastSignalKey = null;
let isChecking = false;

const MAX_MONITOR_CHECKS = 20;
const MONITOR_INTERVAL = 60000;
const TRADE_DURATION = "دقيقة واحدة";
const MIN_ADX = 20;

// إعدادات فلتر التقلبات
const VOLATILITY_PERIOD = 14;
const MAX_CANDLE_RATIO = 2;
const MAX_ATR_RATIO = 1.5;

// إعدادات فلتر الأخبار اليدوي
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;
const NEWS_BEFORE_MINUTES = 15;
const NEWS_AFTER_MINUTES = 15;
const NEWS_TIME_ZONE = "Asia/Riyadh";

let scheduledNews = [];
let nextNewsId = 1;

// التحقق من صلاحية المدير
function isAdmin(msg) {
  return Boolean(
    ADMIN_CHAT_ID &&
    msg.chat &&
    String(msg.chat.id) === String(ADMIN_CHAT_ID)
  );
}

function adminDenied(chatId) {
  return bot.sendMessage(
    chatId,
    "⛔ هذا الأمر مخصص لمدير البوت فقط."
  );
}

// تحويل وقت السعودية إلى توقيت UTC
function parseSaudiDateTime(dateText, timeText) {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText);
  const timeMatch = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(timeText);

  if (!dateMatch || !timeMatch) {
    return null;
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);

  const calendarCheck = new Date(Date.UTC(year, month - 1, day));

  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  // توقيت السعودية UTC+3
  return Date.UTC(year, month - 1, day, hour - 3, minute);
}

function formatSaudiTime(timestamp) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: NEWS_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(new Date(timestamp));
}

// فحص وجود خبر مؤثر على السوق
function getNewsFilter(marketKey) {
  const now = Date.now();

  const activeNews = scheduledNews.filter(news => {
    const affectsMarket =
      news.market === "ALL" ||
      news.market === marketKey;

    const blockStart =
      news.timestamp - NEWS_BEFORE_MINUTES * 60000;

    const blockEnd =
      news.timestamp + NEWS_AFTER_MINUTES * 60000;

    return (
      affectsMarket &&
      now >= blockStart &&
      now <= blockEnd
    );
  });

  if (!activeNews.length) {
    return {
      blocked: false,
      news: []
    };
  }

  return {
    blocked: true,
    news: activeNews
  };
}

// جلب بيانات السوق
async function getCandles(marketKey) {
  const market = markets[marketKey];

  const response = await axios.get(
    API_URL + "/time_series",
    {
      params: {
        symbol: market.symbol,
        interval: "1min",
        outputsize: 60,
        apikey: process.env.TWELVE_DATA_API_KEY
      },
      timeout: 20000
    }
  );

  if (!response.data.values || response.data.values.length < 40) {
    throw new Error(
      response.data.message ||
      "البيانات غير كافية أو السوق غير مدعوم."
    );
  }

  const candles = response.data.values
    .slice()
    .reverse()
    .slice(0, -1);

  const prices = candles.map(c => Number(c.close));

  if (prices.some(p => !Number.isFinite(p))) {
    throw new Error("بيانات الأسعار غير صالحة.");
  }

  return { candles, prices };
}

// EMA
function calculateEMA(prices, period) {
  const multiplier = 2 / (period + 1);

  let ema = prices
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < prices.length; i++) {
    ema = (prices[i] - ema) * multiplier + ema;
  }

  return ema;
}

// RSI
function calculateRSI(prices, period = 14) {
  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = prices[i] - prices[i - 1];

    if (change > 0) gains += change;
    if (change < 0) losses -= change;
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

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

// ADX 14
function calculateADX(candles, period = 14) {
  if (candles.length < period * 2 + 2) {
    throw new Error("عدد الشموع غير كافٍ لحساب ADX.");
  }

  const tr = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const high = Number(candles[i].high);
    const low = Number(candles[i].low);
    const previousHigh = Number(candles[i - 1].high);
    const previousLow = Number(candles[i - 1].low);
    const previousClose = Number(candles[i - 1].close);

    const upMove = high - previousHigh;
    const downMove = previousLow - low;

    tr.push(Math.max(
      high - low,
      Math.abs(high - previousClose),
      Math.abs(low - previousClose)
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

    const plusDI = smoothTR === 0 ? 0 : 100 * smoothPlus / smoothTR;
    const minusDI = smoothTR === 0 ? 0 : 100 * smoothMinus / smoothTR;

    const denominator = plusDI + minusDI;

    const dx = denominator === 0
      ? 0
      : 100 * Math.abs(plusDI - minusDI) / denominator;

    dxValues.push(dx);
  }

  if (dxValues.length < period) {
    throw new Error("بيانات ADX غير كافية.");
  }

  let adx = dxValues
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < dxValues.length; i++) {
    adx = ((adx * (period - 1)) + dxValues[i]) / period;
  }

  return adx;
}

// فلتر التقلبات ATR 14
function calculateVolatilityFilter(candles, period = VOLATILITY_PERIOD) {
  if (candles.length < period * 2 + 2) {
    throw new Error("بيانات فلتر التقلبات غير كافية.");
  }

  const trueRanges = [];

  for (let i = 1; i < candles.length; i++) {
    const high = Number(candles[i].high);
    const low = Number(candles[i].low);
    const previousClose = Number(candles[i - 1].close);

    const tr = Math.max(
      high - low,
      Math.abs(high - previousClose),
      Math.abs(low - previousClose)
    );

    trueRanges.push(tr);
  }

  const latestTR = trueRanges[trueRanges.length - 1];

  const previousRanges = trueRanges.slice(
    -(period + 1),
    -1
  );

  const averagePreviousTR =
    previousRanges.reduce((a, b) => a + b, 0) / period;

  const recentATRValues = trueRanges.slice(-period);

  const recentATR =
    recentATRValues.reduce((a, b) => a + b, 0) / period;

  const previousATRValues = trueRanges.slice(
    -(period * 2),
    -period
  );

  const previousATR =
    previousATRValues.reduce((a, b) => a + b, 0) / period;

  const candleRatio = averagePreviousTR === 0
    ? 0
    : latestTR / averagePreviousTR;

  const atrRatio = previousATR === 0
    ? 0
    : recentATR / previousATR;

  const abnormalCandle = candleRatio >= MAX_CANDLE_RATIO;
  const risingVolatility = atrRatio >= MAX_ATR_RATIO;

  const blocked = abnormalCandle || risingVolatility;

  let reason = "التقلبات ضمن الحدود المحددة.";

  if (abnormalCandle && risingVolatility) {
    reason = "شمعة غير طبيعية مع ارتفاع متوسط التقلبات.";
  } else if (abnormalCandle) {
    reason = "تم اكتشاف شمعة ذات حركة غير طبيعية.";
  } else if (risingVolatility) {
    reason = "ارتفاع كبير في متوسط التقلبات.";
  }

  return {
    blocked,
    latestTR,
    averagePreviousTR,
    recentATR,
    previousATR,
    candleRatio,
    atrRatio,
    abnormalCandle,
    risingVolatility,
    reason
  };
}

// Stochastic 14,3,3
function calculateStochastic(candles, period = 14, smoothK = 3, smoothD = 3) {
  const rawK = [];

  for (let i = period - 1; i < candles.length; i++) {
    const window = candles.slice(i - period + 1, i + 1);

    const highestHigh = Math.max(
      ...window.map(c => Number(c.high))
    );

    const lowestLow = Math.min(
      ...window.map(c => Number(c.low))
    );

    const close = Number(candles[i].close);
    const range = highestHigh - lowestLow;

    const value = range === 0
      ? 50
      : ((close - lowestLow) / range) * 100;

    rawK.push(value);
  }

  const kValues = [];

  for (let i = smoothK - 1; i < rawK.length; i++) {
    const average = rawK
      .slice(i - smoothK + 1, i + 1)
      .reduce((a, b) => a + b, 0) / smoothK;

    kValues.push(average);
  }

  const dValues = [];

  for (let i = smoothD - 1; i < kValues.length; i++) {
    const average = kValues
      .slice(i - smoothD + 1, i + 1)
      .reduce((a, b) => a + b, 0) / smoothD;

    dValues.push(average);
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
  if (k >= 80 && d >= 80) return "منطقة تشبع شرائي";
  if (k <= 20 && d <= 20) return "منطقة تشبع بيعي";
  if (k > d) return "الزخم يميل للصعود";
  if (k < d) return "الزخم يميل للهبوط";
  return "زخم محايد";
}

// Bollinger Bands 20,2
function calculateBollingerBands(prices, period = 20, multiplier = 2) {
  if (prices.length < period) {
    throw new Error("بيانات Bollinger Bands غير كافية.");
  }

  const recentPrices = prices.slice(-period);

  const middle = recentPrices.reduce((a, b) => a + b, 0) / period;

  const variance = recentPrices.reduce(
    (sum, price) => sum + Math.pow(price - middle, 2),
    0
  ) / period;

  const standardDeviation = Math.sqrt(variance);

  const upper = middle + multiplier * standardDeviation;
  const lower = middle - multiplier * standardDeviation;

  const price = prices[prices.length - 1];

  let position = "داخل النطاق";

  if (price >= upper) {
    position = "عند أو فوق الحد العلوي";
  } else if (price <= lower) {
    position = "عند أو تحت الحد السفلي";
  }

  const width = middle === 0
    ? 0
    : ((upper - lower) / middle) * 100;

  return { upper, middle, lower, width, position };
}

// الدعم والمقاومة
function calculateSupportResistance(candles, currentPrice) {
  const supports = [];
  const resistances = [];
  const data = candles.slice(-60);
  const leftRight = 2;

  for (let i = leftRight; i < data.length - leftRight; i++) {
    const high = Number(data[i].high);
    const low = Number(data[i].low);

    let isHigh = true;
    let isLow = true;

    for (let j = 1; j <= leftRight; j++) {
      if (
        high <= Number(data[i - j].high) ||
        high <= Number(data[i + j].high)
      ) isHigh = false;

      if (
        low >= Number(data[i - j].low) ||
        low >= Number(data[i + j].low)
      ) isLow = false;
    }

    if (isHigh && high > currentPrice) resistances.push(high);
    if (isLow && low < currentPrice) supports.push(low);
  }

  const support = supports.length ? Math.max(...supports) : null;
  const resistance = resistances.length ? Math.min(...resistances) : null;

  return {
    support,
    resistance,
    supportDistance: support === null ? null : currentPrice - support,
    resistanceDistance: resistance === null ? null : resistance - currentPrice
  };
}

// التحليل الكامل
function analyzeMarket(candles, prices, marketKey) {
  const ema9 = calculateEMA(prices, 9);
  const ema21 = calculateEMA(prices, 21);
  const rsi = calculateRSI(prices, 14);
  const adx = calculateADX(candles, 14);
  const stochastic = calculateStochastic(candles, 14, 3, 3);
  const bollinger = calculateBollingerBands(prices, 20, 2);
  const volatility = calculateVolatilityFilter(candles);

  const newsFilter = getNewsFilter(marketKey);

  const price = prices[prices.length - 1];

  const supportResistance = calculateSupportResistance(candles, price);

  const lastCandle = candles[candles.length - 1];
  const candleOpen = Number(lastCandle.open);
  const candleClose = Number(lastCandle.close);

  let signal = null;
  let reason = "شروط الدخول غير مكتملة.";

  if (newsFilter.blocked) {
    reason = "⛔ تم منع الإشارة بسبب خبر اقتصادي مجدول: " +
      newsFilter.news.map(n => n.description).join("، ");
  } else if (volatility.blocked) {
    reason = "⛔ تم منع الإشارة بسبب ارتفاع التقلبات: " +
      volatility.reason;
  } else if (adx < MIN_ADX) {
    reason = "قوة الاتجاه ضعيفة حسب مؤشر ADX.";
  } else if (
    ema9 > ema21 &&
    rsi >= 50 &&
    rsi <= 68 &&
    candleClose > candleOpen
  ) {
    signal = "CALL";
    reason = "اتجاه صاعد مع تأكيد RSI وADX وشمعة صاعدة والتقلبات مقبولة.";
  } else if (
    ema9 < ema21 &&
    rsi >= 32 &&
    rsi < 50 &&
    candleClose < candleOpen
  ) {
    signal = "PUT";
    reason = "اتجاه هابط مع تأكيد RSI وADX وشمعة هابطة والتقلبات مقبولة.";
  }

  return {
    signal,
    reason,
    ema9,
    ema21,
    rsi,
    adx,
    stochastic,
    bollinger,
    supportResistance,
    volatility,
    newsFilter,
    price,
    candleTime: lastCandle.datetime
  };
}

// تنسيق رسالة التحليل
function formatAnalysis(marketKey, result) {
  const market = markets[marketKey];

  const signalText = result.signal
    ? (result.signal === "CALL" ? "🟢 CALL" : "🔴 PUT")
    : "⏸️ لا توجد إشارة";

  const sr = result.supportResistance;
  const vf = result.volatility;
  const nf = result.newsFilter;

  const volatilityText = vf.blocked
    ? "🔴 مرتفع - الإشارات متوقفة"
    : "🟢 طبيعي - يسمح بالتحليل";

  let newsText = "🟢 لا يوجد حظر أخبار على هذا السوق.";

  if (nf.blocked) {
    newsText = "🔴 حظر بسبب خبر اقتصادي:\n" +
      nf.news.map(n =>
        "• " + n.description +
        "\nموعد الخبر: " + formatSaudiTime(n.timestamp) +
        " بتوقيت السعودية"
      ).join("\n");
  }

  return (
    "📊 SMART IQ SIGNALS 30\n\n" +
    "السوق: " + market.name + "\n" +
    "الرمز: " + market.symbol + "\n\n" +
    "السعر: " + result.price + "\n" +
    "EMA 9: " + result.ema9.toFixed(5) + "\n" +
    "EMA 21: " + result.ema21.toFixed(5) + "\n" +
    "RSI 14: " + result.rsi.toFixed(2) + "\n" +
    "ADX 14: " + result.adx.toFixed(2) + "\n" +
    "Stochastic %K: " + result.stochastic.k.toFixed(2) + "\n" +
    "Stochastic %D: " + result.stochastic.d.toFixed(2) + "\n" +
    "حالة الزخم: " +
    getStochasticStatus(result.stochastic.k, result.stochastic.d) +
    "\n\n" +

    "فلتر الأخبار الاقتصادية\n" +
    newsText + "\n\n" +

    "فلتر التقلبات ATR 14\n" +
    "الحالة: " + volatilityText + "\n" +
    "ATR الحالي: " + vf.recentATR.toFixed(5) + "\n" +
    "نسبة الشمعة: " + vf.candleRatio.toFixed(2) + "x\n" +
    "نسبة ATR: " + vf.atrRatio.toFixed(2) + "x\n" +
    "السبب: " + vf.reason + "\n\n" +

    "Bollinger Bands (20,2)\n" +
    "الحد العلوي: " + result.bollinger.upper.toFixed(5) + "\n" +
    "الخط الأوسط: " + result.bollinger.middle.toFixed(5) + "\n" +
    "الحد السفلي: " + result.bollinger.lower.toFixed(5) + "\n" +
    "موقع السعر: " + result.bollinger.position + "\n" +
    "عرض النطاق: " + result.bollinger.width.toFixed(3) + "%\n\n" +

    "الدعم والمقاومة\n" +
    "أقرب دعم: " +
    (sr.support === null ? "غير متوفر" : sr.support.toFixed(5)) + "\n" +
    "المسافة عن الدعم: " +
    (sr.supportDistance === null ? "غير متوفر" : sr.supportDistance.toFixed(5)) + "\n" +
    "أقرب مقاومة: " +
    (sr.resistance === null ? "غير متوفر" : sr.resistance.toFixed(5)) + "\n" +
    "المسافة عن المقاومة: " +
    (sr.resistanceDistance === null ? "غير متوفر" : sr.resistanceDistance.toFixed(5)) + "\n\n" +

    "النتيجة: " + signalText + "\n" +
    "السبب: " + result.reason + "\n\n" +
    "⏱️ مدة الصفقة المقترحة: " + TRADE_DURATION + "\n" +
    "فاصل البيانات: دقيقة واحدة\n\n" +
    "ملاحظة: Stochastic وBollinger والدعم والمقاومة للعرض فقط.\n" +
    "فلتر الأخبار يدوي ويعتمد على الأخبار التي يضيفها المدير.\n" +
    "فلتر التقلبات يمنع الإشارات عند ارتفاع الخطر.\n" +
    "⚠️ التحليل تجريبي ولا يضمن نتيجة الصفقة."
  );
}

// تنفيذ التحليل
async function runAnalysis(chatId, marketKey) {
  const { candles, prices } = await getCandles(marketKey);
  const result = analyzeMarket(candles, prices, marketKey);

  await bot.sendMessage(chatId, formatAnalysis(marketKey, result));

  return result;
}

// /start
bot.onText(/^\/start(?:@\w+)?$/, msg => {
  bot.sendMessage(
    msg.chat.id,
    "مرحباً بك في Smart IQ Signals 30 🚀\n\n" +
    "الأوامر المتاحة:\n" +
    "/markets - اختيار السوق\n" +
    "/analyze - تحليل السوق المختار\n" +
    "/status - حالة البوت\n" +
    "/startmonitor - بدء المراقبة\n" +
    "/stopmonitor - إيقاف المراقبة\n" +
    "/newsstatus - حالة فلتر الأخبار\n\n" +
    "أوامر المدير:\n" +
    "/newsadd - إضافة خبر\n" +
    "/newslist - عرض الأخبار\n" +
    "/newsremove - حذف خبر"
  );
});

// معرفة رقم المستخدم
bot.onText(/^\/myid(?:@\w+)?$/, msg => {
  bot.sendMessage(
    msg.chat.id,
    "معرف حسابك هو:\n" + msg.chat.id
  );
});

// حالة البوت
bot.onText(/^\/status(?:@\w+)?$/, msg => {
  bot.sendMessage(
    msg.chat.id,
    "🟢 البوت يعمل بنجاح.\n" +
    "السوق الحالي: " + markets[selectedMarket].symbol + "\n" +
    "مدة الصفقة المقترحة: " + TRADE_DURATION + "\n" +
    "فلتر ADX: " + MIN_ADX + "\n" +
    "فلتر التقلبات: ATR 14 مفعل\n" +
    "فلتر الأخبار: يدوي مفعل\n" +
    "فترة الحظر قبل الخبر: " + NEWS_BEFORE_MINUTES + " دقيقة\n" +
    "فترة الحظر بعد الخبر: " + NEWS_AFTER_MINUTES + " دقيقة\n" +
    "الأخبار المسجلة: " + scheduledNews.length + "\n" +
    "Stochastic: مفعل للعرض\n" +
    "Bollinger Bands: مفعل للعرض\n" +
    "الدعم والمقاومة: مفعل للعرض\n" +
    "المراقبة: " + (monitorInterval ? "تعمل" : "متوقفة")
  );
});

// حالة فلتر الأخبار
bot.onText(/^\/newsstatus(?:@\w+)?$/, msg => {
  const filter = getNewsFilter(selectedMarket);

  if (filter.blocked) {
    bot.sendMessage(
      msg.chat.id,
      "🔴 فلتر الأخبار يمنع الإشارات حالياً.\n" +
      "السوق: " + markets[selectedMarket].symbol + "\n" +
      filter.news.map(n => n.description).join("\n")
    );
  } else {
    bot.sendMessage(
      msg.chat.id,
      "🟢 لا يوجد خبر مسجل يمنع الإشارات حالياً.\n" +
      "السوق المختار: " + markets[selectedMarket].symbol + "\n" +
      "عدد الأخبار المسجلة: " + scheduledNews.length
    );
  }
});

// إضافة خبر
bot.onText(/^\/newsadd(?:@\w+)?(?:\s+([\s\S]+))?$/, (msg, match) => {
  if (!isAdmin(msg)) return adminDenied(msg.chat.id);

  const input = (match[1] || "").trim();
  const parts = input.split(/\s+/);

  if (parts.length < 4) {
    return bot.sendMessage(
      msg.chat.id,
      "طريقة إضافة الخبر:\n\n" +
      "/newsadd YYYY-MM-DD HH:MM MARKET وصف الخبر\n\n" +
      "مثال:\n" +
      "/newsadd 2026-12-15 14:30 GOLD خبر اقتصادي مهم\n\n" +
      "الأسواق:\n" +
      "GOLD / EURUSD / GBPUSD / USDJPY / SOL / ALL\n\n" +
      "التوقيت بتوقيت السعودية."
    );
  }

  const dateText = parts[0];
  const timeText = parts[1];
  const marketKey = parts[2].toUpperCase();
  const description = parts.slice(3).join(" ");

  if (
    marketKey !== "ALL" &&
    !markets[marketKey]
  ) {
    return bot.sendMessage(
      msg.chat.id,
      "❌ السوق غير صحيح. استخدم GOLD أو EURUSD أو GBPUSD أو USDJPY أو SOL أو ALL."
    );
  }

  const timestamp = parseSaudiDateTime(dateText, timeText);

  if (timestamp === null) {
    return bot.sendMessage(
      msg.chat.id,
      "❌ التاريخ أو الوقت غير صحيح.\n" +
      "استخدم YYYY-MM-DD و HH:MM."
    );
  }

  if (timestamp <= Date.now()) {
    return bot.sendMessage(
      msg.chat.id,
      "❌ موعد الخبر يجب أن يكون في المستقبل."
    );
  }

  if (scheduledNews.length >= 100) {
    return bot.sendMessage(
      msg.chat.id,
      "وصلت إلى الحد الأقصى وهو 100 خبر. احذف الأخبار القديمة أولاً."
    );
  }

  const news = {
    id: nextNewsId++,
    timestamp,
    market: marketKey,
    description
  };

  scheduledNews.push(news);

  bot.sendMessage(
    msg.chat.id,
    "✅ تمت إضافة الخبر.\n\n" +
    "رقم الخبر: " + news.id + "\n" +
    "الوصف: " + description + "\n" +
    "السوق: " + marketKey + "\n" +
    "التوقيت: " + formatSaudiTime(timestamp) + "\n\n" +
    "سيبدأ الحظر قبل الخبر بـ15 دقيقة وينتهي بعده بـ15 دقيقة."
  );
});

// عرض الأخبار
bot.onText(/^\/newslist(?:@\w+)?$/, msg => {
  if (!isAdmin(msg)) return adminDenied(msg.chat.id);

  if (!scheduledNews.length) {
    return bot.sendMessage(
      msg.chat.id,
      "لا توجد أخبار مسجلة حالياً."
    );
  }

  const now = Date.now();

  const lines = scheduledNews
    .slice()
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(news => {
      const start = news.timestamp - NEWS_BEFORE_MINUTES * 60000;
      const end = news.timestamp + NEWS_AFTER_MINUTES * 60000;

      let state = "⏳ قادم";

      if (now >= start && now <= end) {
        state = "🔴 حظر نشط";
      } else if (now > end) {
        state = "⚪ انتهى";
      }

      return (
        "رقم: " + news.id +
        "\nالسوق: " + news.market +
        "\nالخبر: " + news.description +
        "\nالموعد: " + formatSaudiTime(news.timestamp) +
        "\nالحالة: " + state
      );
    });

  bot.sendMessage(
    msg.chat.id,
    "📅 الأخبار الاقتصادية المسجلة:\n\n" +
    lines.join("\n\n")
  );
});

// حذف خبر
bot.onText(/^\/newsremove(?:@\w+)?(?:\s+(\d+))?$/, (msg, match) => {
  if (!isAdmin(msg)) return adminDenied(msg.chat.id);

  const id = Number(match[1]);

  if (!id) {
    return bot.sendMessage(
      msg.chat.id,
      "استخدم الأمر بهذا الشكل:\n/newsremove رقم_الخبر\n\nمثال:\n/newsremove 1"
    );
  }

  const index = scheduledNews.findIndex(news => news.id === id);

  if (index === -1) {
    return bot.sendMessage(
      msg.chat.id,
      "لم يتم العثور على خبر بهذا الرقم."
    );
  }

  const removed = scheduledNews.splice(index, 1)[0];

  bot.sendMessage(
    msg.chat.id,
    "✅ تم حذف الخبر رقم " + removed.id + "."
  );
});

// اختيار الأسواق
bot.onText(/^\/markets(?:@\w+)?$/, msg => {
  bot.sendMessage(
    msg.chat.id,
    "اختر السوق الذي تريد تحليله:",
    {
      reply_markup: {
        inline_keyboard: [
          [
            { text: "🟡 الذهب", callback_data: "market_GOLD" },
            { text: "💶 EUR/USD", callback_data: "market_EURUSD" }
          ],
          [
            { text: "💷 GBP/USD", callback_data: "market_GBPUSD" },
            { text: "💴 USD/JPY", callback_data: "market_USDJPY" }
          ],
          [
            { text: "🔵 SOL/USD", callback_data: "market_SOL" }
          ]
        ]
      }
    }
  );
});

// استقبال اختيار السوق
bot.on("callback_query", async query => {
  const data = query.data || "";

  if (!data.startsWith("market_")) return;

  const marketKey = data.replace("market_", "");

  if (!markets[marketKey]) {
    return bot.answerCallbackQuery(query.id, {
      text: "السوق غير معروف."
    });
  }

  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }

  selectedMarket = marketKey;
  lastSignalKey = null;
  monitorChecks = 0;

  await bot.answerCallbackQuery(query.id, {
    text: "تم اختيار السوق."
  });

  await bot.sendMessage(
    query.message.chat.id,
    "✅ تم اختيار: " + markets[marketKey].name +
    "\nالرمز: " + markets[marketKey].symbol +
    "\nمدة الصفقة المقترحة: " + TRADE_DURATION +
    "\nفلتر التقلبات: ATR 14 مفعل" +
    "\nفلتر الأخبار: مفعل" +
    "\n\nأرسل /analyze لبدء التحليل."
  );
});

// التحليل
bot.onText(/^\/analyze(?:@\w+)?$/, async msg => {
  try {
    await bot.sendMessage(
      msg.chat.id,
      "🔎 جارٍ تحليل " + markets[selectedMarket].symbol + "..."
    );

    await runAnalysis(msg.chat.id, selectedMarket);

  } catch (error) {
    console.error("Analysis error:", error.message);

    await bot.sendMessage(
      msg.chat.id,
      "تعذر التحليل.\n" + error.message
    );
  }
});

// بدء المراقبة
bot.onText(/^\/startmonitor(?:@\w+)?$/, async msg => {
  if (monitorInterval) {
    return bot.sendMessage(
      msg.chat.id,
      "المراقبة تعمل بالفعل."
    );
  }

  const chatId = msg.chat.id;
  const marketKey = selectedMarket;

  monitorChecks = 0;
  lastSignalKey = null;

  await bot.sendMessage(
    chatId,
    "🟢 بدأت مراقبة " + markets[marketKey].symbol +
    "\nالفحص كل دقيقة." +
    "\nمدة الصفقة المقترحة: " + TRADE_DURATION +
    "\nفلتر ADX: " + MIN_ADX +
    "\nفلتر التقلبات: ATR 14 مفعل" +
    "\nفلتر الأخبار: مفعل" +
    "\nستتوقف تلقائياً بعد 20 فحصاً."
  );

  async function checkMarket() {
    if (isChecking || !monitorInterval) return;

    isChecking = true;

    try {
      monitorChecks++;

      const { candles, prices } = await getCandles(marketKey);
      const result = analyzeMarket(candles, prices, marketKey);
      const sr = result.supportResistance;
      const vf = result.volatility;

      if (result.signal) {
        const signalKey =
          marketKey + "_" +
          result.candleTime + "_" +
          result.signal;

        if (signalKey !== lastSignalKey) {
          lastSignalKey = signalKey;

          await bot.sendMessage(
            chatId,
            "🚨 SMART IQ SIGNALS 30\n\n" +
            "السوق: " + markets[marketKey].name + "\n" +
            "الرمز: " + markets[marketKey].symbol + "\n\n" +
            "الإشارة: " +
            (result.signal === "CALL" ? "🟢 CALL" : "🔴 PUT") +
            "\nالسعر: " + result.price +
            "\nRSI: " + result.rsi.toFixed(2) +
            "\nADX: " + result.adx.toFixed(2) +
            "\nATR: " + vf.recentATR.toFixed(5) +
            "\nحالة التقلبات: طبيعية" +
            "\nEMA 9: " + result.ema9.toFixed(5) +
            "\nEMA 21: " + result.ema21.toFixed(5) +
            "\nأقرب دعم: " +
            (sr.support === null ? "غير متوفر" : sr.support.toFixed(5)) +
            "\nأقرب مقاومة: " +
            (sr.resistance === null ? "غير متوفر" : sr.resistance.toFixed(5)) +
            "\n\n⏱️ مدة الصفقة المقترحة: " + TRADE_DURATION +
            "\nفاصل البيانات: دقيقة واحدة" +
            "\n\n⚠️ إشارة تجريبية وليست ضماناً للربح."
          );
        }
      } else if (result.newsFilter.blocked) {
        console.log(
          "Signal blocked by news filter:",
          markets[marketKey].symbol
        );
      } else if (vf.blocked) {
        console.log(
          "Signal blocked by volatility filter:",
          markets[marketKey].symbol,
          vf.reason
        );
      }

      if (monitorChecks >= MAX_MONITOR_CHECKS) {
        clearInterval(monitorInterval);
        monitorInterval = null;

        await bot.sendMessage(
          chatId,
          "⏹️ انتهت جلسة المراقبة التجريبية بعد 20 فحصاً."
        );
      }

    } catch (error) {
      console.error("Monitor error:", error.message);

      await bot.sendMessage(
        chatId,
        "تعذر جلب بيانات السوق: " + error.message
      );

      if (monitorChecks >= MAX_MONITOR_CHECKS) {
        clearInterval(monitorInterval);
        monitorInterval = null;
      }

    } finally {
      isChecking = false;
    }
  }

  monitorInterval = setInterval(checkMarket, MONITOR_INTERVAL);
  await checkMarket();
});

// إيقاف المراقبة
bot.onText(/^\/stopmonitor(?:@\w+)?$/, msg => {
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;

    bot.sendMessage(msg.chat.id, "⏹️ تم إيقاف المراقبة.");
  } else {
    bot.sendMessage(msg.chat.id, "المراقبة متوقفة بالفعل.");
  }
});

// أخطاء تيليجرام
bot.on("polling_error", error => {
  console.error("Telegram polling error:", error.message);
});

// خادم Render
const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/plain"
  });

  res.end("Smart IQ Signals 30 is running");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("HTTP server running on port " + PORT);
  console.log("Smart IQ Signals 30 started");
});
