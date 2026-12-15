
require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const http = require("http");
const axios = require("axios");

const token = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 10000;

if (!token) {
  console.error("BOT_TOKEN is missing");
  process.exit(1);
}

const bot = new TelegramBot(token, { polling: true });

let monitorInterval = null;
let lastSignal = null;
let lastCheckTime = 0;

const API_URL = "https://api.twelvedata.com";

async function getGoldCandles() {
  const response = await axios.get(
    API_URL + "/time_series",
    {
      params: {
        symbol: "XAU/USD",
        interval: "1min",
        outputsize: 60,
        apikey: process.env.TWELVE_DATA_API_KEY
      },
      timeout: 20000
    }
  );

  if (!response.data.values || response.data.values.length < 40) {
    throw new Error(
      response.data.message || "بيانات الشموع غير كافية"
    );
  }

  // ترتيب الشموع من الأقدم إلى الأحدث
  const candles = response.data.values
    .slice()
    .reverse()
    .slice(0, -1);

  const prices = candles.map(c => Number(c.close));

  if (prices.some(p => !Number.isFinite(p))) {
    throw new Error("بيانات الأسعار غير صالحة");
  }

  return { candles, prices };
}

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

function analyzeMarket(candles, prices) {
  const ema9 = calculateEMA(prices, 9);
  const ema21 = calculateEMA(prices, 21);
  const rsi = calculateRSI(prices, 14);

  const lastCandle = candles[candles.length - 1];

  const candleOpen = Number(lastCandle.open);
  const candleClose = Number(lastCandle.close);

  let signal = null;
  let reason = "شروط الدخول غير مكتملة.";

  if (
    ema9 > ema21 &&
    rsi >= 50 &&
    rsi <= 68 &&
    candleClose > candleOpen
  ) {
    signal = "CALL";
    reason = "اتجاه صاعد + تأكيد RSI + شمعة صاعدة.";
  } else if (
    ema9 < ema21 &&
    rsi >= 32 &&
    rsi < 50 &&
    candleClose < candleOpen
  ) {
    signal = "PUT";
    reason = "اتجاه هابط + تأكيد RSI + شمعة هابطة.";
  }

  // اختيار المدة بشكل تجريبي وليس قاعدة مثبتة
  let duration = 30;

  if (signal === "CALL" && rsi >= 50 && rsi <= 55) {
    duration = 45;
  } else if (signal === "PUT" && rsi >= 45 && rsi < 50) {
    duration = 45;
  }

  return {
    signal,
    reason,
    duration,
    ema9,
    ema21,
    rsi,
    price: prices[prices.length - 1]
  };
}

// أمر البداية
bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "مرحباً بك في Smart IQ Signals 30 🚀\n\n" +
    "الأوامر المتاحة:\n" +
    "/status\n" +
    "/markets\n" +
    "/gold\n" +
    "/analyze\n" +
    "/startmonitor\n" +
    "/stopmonitor"
  );
});

// حالة النظام
bot.onText(/\/status/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "🟢 Smart IQ Signals 30 يعمل بنجاح."
  );
});

// الأسواق
bot.onText(/\/markets/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "الأسواق المستهدفة:\nForex\nCrypto\nGold & Oil\nIndices"
  );
});

// سعر الذهب
bot.onText(/\/gold/, async (msg) => {
  try {
    const response = await axios.get(
      API_URL + "/price",
      {
        params: {
          symbol: "XAU/USD",
          apikey: process.env.TWELVE_DATA_API_KEY
        },
        timeout: 15000
      }
    );

    if (response.data.price) {
      await bot.sendMessage(
        msg.chat.id,
        "🟡 GOLD XAU/USD\nالسعر الحالي: " +
        response.data.price
      );
    } else {
      await bot.sendMessage(
        msg.chat.id,
        "تعذر جلب السعر: " + JSON.stringify(response.data)
      );
    }
  } catch (error) {
    await bot.sendMessage(
      msg.chat.id,
      "تعذر الاتصال بمصدر بيانات الذهب."
    );
  }
});

// التحليل اليدوي
bot.onText(/\/analyze/, async (msg) => {
  try {
    await bot.sendMessage(
      msg.chat.id,
      "🔎 جارٍ تحليل الذهب XAU/USD..."
    );

    const { candles, prices } = await getGoldCandles();
    const result = analyzeMarket(candles, prices);

    const signalText = result.signal
      ? (result.signal === "CALL" ? "🟢 CALL" : "🔴 PUT")
      : "⏸️ لا توجد إشارة";

    const message =
      "📊 Smart IQ Signals 30\n" +
      "🟡 GOLD XAU/USD\n\n" +
      "السعر: " + result.price + "\n" +
      "EMA 9: " + result.ema9.toFixed(3) + "\n" +
      "EMA 21: " + result.ema21.toFixed(3) + "\n" +
      "RSI 14: " + result.rsi.toFixed(2) + "\n\n" +
      "النتيجة: " + signalText + "\n" +
      "المدة التجريبية: " + result.duration + " ثانية\n" +
      "السبب: " + result.reason + "\n\n" +
      "فاصل البيانات: دقيقة واحدة\n" +
      "⚠️ تحليل تجريبي وليس ضماناً للربح.";

    await bot.sendMessage(msg.chat.id, message);

  } catch (error) {
    await bot.sendMessage(
      msg.chat.id,
      "تعذر إجراء التحليل.\nالسبب: " + error.message
    );
  }
});

// بدء المراقبة
bot.onText(/\/startmonitor/, async (msg) => {
  if (monitorInterval) {
    return bot.sendMessage(
      msg.chat.id,
      "المراقبة تعمل بالفعل."
    );
  }

  const chatId = msg.chat.id;

  await bot.sendMessage(
    chatId,
    "🟢 بدأت مراقبة الذهب XAU/USD.\n" +
    "سيتم الفحص كل 30 ثانية."
  );

  async function checkGold() {
    try {
      if (Date.now() - lastCheckTime < 29000) return;

      lastCheckTime = Date.now();

      const { candles, prices } = await getGoldCandles();
      const result = analyzeMarket(candles, prices);

      if (!result.signal || result.signal === lastSignal) {
        return;
      }

      lastSignal = result.signal;

      const signalText =
        result.signal === "CALL" ? "🟢 CALL" : "🔴 PUT";

      const message =
        "🚨 SMART IQ SIGNALS 30\n\n" +
        "🟡 GOLD XAU/USD\n\n" +
        "الإشارة: " + signalText + "\n" +
        "المدة التجريبية: " + result.duration + " ثانية\n\n" +
        "السعر: " + result.price + "\n" +
        "EMA 9: " + result.ema9.toFixed(3) + "\n" +
        "EMA 21: " + result.ema21.toFixed(3) + "\n" +
        "RSI: " + result.rsi.toFixed(2) + "\n\n" +
        "السبب: " + result.reason + "\n\n" +
        "⚠️ إشارة تجريبية وليست ضماناً للربح.";

      await bot.sendMessage(chatId, message);

    } catch (error) {
      console.error("Monitor error:", error.message);
    }
  }

  await checkGold();

  monitorInterval = setInterval(checkGold, 30000);
});

// إيقاف المراقبة
bot.onText(/\/stopmonitor/, (msg) => {
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
    lastSignal = null;

    return bot.sendMessage(
      msg.chat.id,
      "⏹️ تم إيقاف مراقبة الذهب."
    );
  }

  bot.sendMessage(
    msg.chat.id,
    "المراقبة متوقفة بالفعل."
  );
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




