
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

const bot = new TelegramBot(BOT_TOKEN, {
  polling: true
});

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
const MIN_ADX = 20;

// =====================================
// 2. جلب بيانات السوق
// =====================================

async function getCandles(marketKey) {
  const market = markets[marketKey];

  if (!market) throw new Error("السوق غير موجود.");

  const response = await axios.get(
    `${API_URL}/time_series`,
    {
      params: {
        symbol: market.symbol,
        interval: "1min",
        outputsize: 70,
        apikey: API_KEY,
        timezone: "UTC"
      },
      timeout: 20000
    }
  );

  if (response.data?.status === "error") {
    throw new Error(response.data.message || "خطأ من Twelve Data.");
  }

  if (!Array.isArray(response.data?.values)) {
    throw new Error(
      response.data?.message || "لم تصل بيانات الشموع."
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

  const completed = candles.slice(0, -1);

  if (completed.length < 40) {
    throw new Error("عدد الشموع المكتملة غير كافٍ.");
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

  let ema = prices.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < prices.length; i++) {
    ema = (prices[i] - ema) * multiplier + ema;
  }

  return ema;
}

// =====================================
// 4. RSI
// =====================================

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
// 5. ADX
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

    const up = current.high - previous.high;
    const down = previous.low - current.low;

    plusDMValues.push(
      up > down && up > 0 ? up : 0
    );

    minusDMValues.push(
      down > up && down > 0 ? down : 0
    );

    trValues.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }

  const dxValues = [];

  for (let i = period - 1; i < trValues.length; i++) {
    const tr = trValues.slice(i - period + 1, i + 1)
      .reduce((a, b) => a + b, 0);

    const plus = plusDMValues.slice(i - period + 1, i + 1)
      .reduce((a, b) => a + b, 0);

    const minus = minusDMValues.slice(i - period + 1, i + 1)
      .reduce((a, b) => a + b, 0);

    if (tr === 0) {
      dxValues.push(0);
      continue;
    }

    const plusDI = 100 * plus / tr;
    const minusDI = 100 * minus / tr;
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

  const recent = dxValues.slice(-period);

  return recent.reduce((a, b) => a + b, 0) /
    recent.length;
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
        : ((candles[i].close - lowest) / (highest - lowest)) * 100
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
// 8. الدعم والمقاومة
// =====================================

function calculateSupportResistance(candles, price) {
  const data = candles.slice(-60);

  const supports = [];
  const resistances = [];

  for (let i = 2; i < data.length - 2; i++) {
    const c = data[i];

    if (
      c.low < data[i - 1].low &&
      c.low < data[i - 2].low &&
      c.low < data[i + 1].low &&
      c.low < data[i + 2].low &&
      c.low < price
    ) {
      supports.push(c.low);
    }

    if (
      c.high > data[i - 1].high &&
      c.high > data[i - 2].high &&
      c.high > data[i + 1].high &&
      c.high > data[i + 2].high &&
      c.high > price
    ) {
      resistances.push(c.high);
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

    nearSupport:
      support !== null &&
      price - support <= price * 0.001,

    nearResistance:
      resistance !== null &&
      resistance - price <= price * 0.001
  };
}

// =====================================
// 9. فلتر التقلبات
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

  return {
    blocked: average > 0 && latest >= average * 2,
    latest,
    average
  };
}

// =====================================
// 10. تحليل السوق
// =====================================

async function analyzeMarket(marketKey) {
  const market = markets[marketKey];

  if (!market) {
    throw new Error("السوق غير موجود.");
  }

  const candles = await getCandles(marketKey);
  const prices = candles.map(c => c.close);

  const currentPrice = prices[prices.length - 1];

  const ema9 = calculateEMA(prices, 9);
  const ema21 = calculateEMA(prices, 21);
  const rsi = calculateRSI(prices);
  const adx = calculateADX(candles);

  const stochastic = calculateStochastic(candles);
  const bollinger = calculateBollinger(prices);
  const sr = calculateSupportResistance(candles, currentPrice);
  const volatility = checkVolatility(candles);

  const latest = candles[candles.length - 1];

  const bullishCandle = latest.close > latest.open;
  const bearishCandle = latest.close < latest.open;

  const bullishTrend = ema9 > ema21;
  const bearishTrend = ema9 < ema21;

  const bullishMomentum =
    stochastic.k > stochastic.d &&
    stochastic.k < 80;

  const bearishMomentum =
    stochastic.k < stochastic.d &&
    stochastic.k > 20;

  const rsiBullish = rsi > 50 && rsi < 70;
  const rsiBearish = rsi < 50 && rsi > 30;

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

  if (sr.nearSupport) callScore++;
  if (sr.nearResistance) putScore++;

  let signal = "NO SIGNAL";
  let reason = "الشروط غير مكتملة.";

  if (volatility.blocked) {
    reason = "حركة سعرية غير طبيعية؛ تم إيقاف الإشارة.";
  } else if (adx < MIN_ADX) {
    reason = "قوة الاتجاه ضعيفة حسب ADX.";
  } else if (callScore >= 5 && callScore > putScore) {
    if (sr.nearResistance) {
      reason = "السعر قريب من المقاومة.";
    } else if (stochastic.k >= 80) {
      reason = "تشبع شرائي؛ تم منع CALL.";
    } else {
      signal = "CALL";
      reason = "توافق مؤشرات الاتجاه والزخم.";
    }
  } else if (putScore >= 5 && putScore > callScore) {
    if (sr.nearSupport) {
      reason = "السعر قريب من الدعم.";
    } else if (stochastic.k <= 20) {
      reason = "تشبع بيعي؛ تم منع PUT.";
    } else {
      signal = "PUT";
      reason = "توافق مؤشرات الاتجاه والزخم.";
    }
  }

  const confidence = Math.min(
    95,
    Math.round(Math.max(callScore, putScore) / 7 * 100)
  );

  return {
    market,
    currentPrice,
    ema9,
    ema21,
    rsi,
    adx,
    stochastic,
    bollinger,
    sr,
    volatility,
    callScore,
    putScore,
    confidence,
    signal,
    reason,
    time: new Date().toLocaleString("ar-SA", {
      timeZone: "Asia/Riyadh"
    })
  };
}

// =====================================
// 11. تقرير التحليل
// =====================================

function formatAnalysis(r) {
  const signalText =
    r.signal === "CALL"
      ? "🟢 CALL — صعود"
      : r.signal === "PUT"
        ? "🔴 PUT — هبوط"
        : "⚪ لا توجد إشارة";

  const fmt = v =>
    v === null ? "غير محدد" : Number(v).toFixed(5);

  return `
📊 SMART IQ SIGNALS 30

السوق: ${r.market.name}
الرمز: ${r.market.symbol}

💰 السعر: ${r.currentPrice}

EMA 9: ${r.ema9.toFixed(5)}
EMA 21: ${r.ema21.toFixed(5)}

RSI 14: ${r.rsi.toFixed(2)}
ADX 14: ${r.adx.toFixed(2)}

Stochastic K: ${r.stochastic.k.toFixed(2)}
Stochastic D: ${r.stochastic.d.toFixed(2)}

Bollinger Upper: ${fmt(r.bollinger.upper)}
Bollinger Middle: ${fmt(r.bollinger.middle)}
Bollinger Lower: ${fmt(r.bollinger.lower)}

الدعم: ${fmt(r.sr.support)}
المقاومة: ${fmt(r.sr.resistance)}

قوة CALL: ${r.callScore}/7
قوة PUT: ${r.putScore}/7

التقييم الحسابي: ${r.confidence}%

${signalText}

⏱ مدة الصفقة المقترحة: ${TRADE_DURATION}
📊 فاصل البيانات: دقيقة واحدة

السبب: ${r.reason}

🕒 ${r.time}

⚠️ الإشارات تحليلية وليست ضماناً للربح.
`;
}

// =====================================
// 12. إرسال التحليل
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
// 13. أوامر Telegram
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
  `);
});

// =====================================
// 14. قائمة الأسواق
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
// 15. اختيار السوق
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
// 16. بدء المراقبة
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

      const result = await analyzeMarket(selectedMarket);

      monitorCount++;

      if (result.signal !== "NO SIGNAL") {
        const signalKey =
          `${selectedMarket}_${result.signal}_${result.currentPrice}`;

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
// 17. إيقاف المراقبة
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
// 18. معالجة أخطاء Telegram
// =====================================

bot.on("polling_error", error => {
  console.error("TELEGRAM POLLING ERROR:", error);
});

bot.on("error", error => {
  console.error("TELEGRAM ERROR:", error);
});

// تأكيد هوية البوت عند التشغيل
bot.getMe()
  .then(info => {
    console.log(
      `Telegram bot connected: @${info.username}`
    );
  })
  .catch(error => {
    console.error("Telegram connection failed:", error.message);
  });

// =====================================
// 19. خادم Render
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
