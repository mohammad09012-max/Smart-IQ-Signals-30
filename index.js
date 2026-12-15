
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

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "مرحباً بك في Smart IQ Signals 30 🚀\n" +
    "البوت يعمل الآن.\n" +
    "الأوامر:\n/status\n/markets\n/gold\n/analyze"
  );
});

bot.onText(/\/status/, (msg) => {
  bot.sendMessage(msg.chat.id, "🟢 النظام يعمل بنجاح.");
});

bot.onText(/\/markets/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "الأسواق المستهدفة:\nForex\nCrypto\nGold & Oil\nIndices"
  );
});

bot.onText(/\/gold/, async (msg) => {
  try {
    const response = await axios.get(
      "https://api.twelvedata.com/price",
      {
        params: {
          symbol: "XAU/USD",
          apikey: process.env.TWELVE_DATA_API_KEY
        },
        timeout: 15000
      }
    );

    if (response.data.price) {
      bot.sendMessage(
        msg.chat.id,
        "🟡 GOLD XAU/USD\nالسعر الحالي: " + response.data.price
      );
    } else {
      bot.sendMessage(msg.chat.id, "تعذر جلب السعر: " + JSON.stringify(response.data));
    }
  } catch (error) {
    bot.sendMessage(msg.chat.id, "تعذر الاتصال بمصدر بيانات الذهب.");
  }
});

function calculateEMA(prices, period) {
  const multiplier = 2 / (period + 1);
  let ema = prices.slice(0, period).reduce((a, b) => a + b, 0) / period;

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
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

bot.onText(/\/analyze/, async (msg) => {
  const chatId = msg.chat.id;

  try {
    await bot.sendMessage(chatId, "🔎 جارٍ تحليل الذهب XAU/USD...");

    const response = await axios.get(
      "https://api.twelvedata.com/time_series",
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
      throw new Error(response.data.message || "بيانات الشموع غير كافية");
    }

    const candles = response.data.values
      .slice()
      .reverse()
      .slice(0, -1);

    const prices = candles.map(c => Number(c.close));

    if (prices.some(p => !Number.isFinite(p))) {
      throw new Error("بيانات الأسعار غير صالحة");
    }

    const ema9 = calculateEMA(prices, 9);
    const ema21 = calculateEMA(prices, 21);
    const rsi = calculateRSI(prices, 14);
    const lastPrice = prices[prices.length - 1];

    let signal = "⏸️ لا توجد إشارة";
    let reason = "شروط الدخول غير مكتملة.";

    if (ema9 > ema21 && rsi >= 50 && rsi <= 68) {
      signal = "🟢 CALL";
      reason = "EMA 9 أعلى من EMA 21 و RSI يؤكد الزخم الصاعد.";
    } else if (ema9 < ema21 && rsi >= 32 && rsi < 50) {
      signal = "🔴 PUT";
      reason = "EMA 9 أقل من EMA 21 و RSI يؤكد الزخم الهابط.";
    }

    const message =
      "📊 Smart IQ Signals 30\n" +
      "🟡 GOLD XAU/USD\n\n" +
      "السعر: " + lastPrice + "\n" +
      "EMA 9: " + ema9.toFixed(3) + "\n" +
      "EMA 21: " + ema21.toFixed(3) + "\n" +
      "RSI 14: " + rsi.toFixed(2) + "\n\n" +
      "النتيجة: " + signal + "\n" +
      "السبب: " + reason + "\n\n" +
      "الفاصل: دقيقة واحدة\n" +
      "⚠️ تحليل تجريبي وليس توصية مضمونة.";

    await bot.sendMessage(chatId, message);

  } catch (error) {
    await bot.sendMessage(
      chatId,
      "تعذر إجراء التحليل.\nالسبب: " + error.message
    );
  }
});


let monitorInterval = null;
let lastSignal = null;
let lastCheckTime = 0;

bot.onText(/\/startmonitor/, async (msg) => {
  if (monitorInterval) {
    return bot.sendMessage(msg.chat.id, "المراقبة تعمل بالفعل.");
  }

  bot.sendMessage(
    msg.chat.id,
    "🟢 بدأت مراقبة الذهب XAU/USD.\nسيتم الفحص كل 30 ثانية."
  );

  const chatId = msg.chat.id;

  async function checkGold() {
    try {
      if (Date.now() - lastCheckTime < 29000) return;

      lastCheckTime = Date.now();

      const response = await axios.get(
        "https://api.twelvedata.com/time_series",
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
        return;
      }

      const candles = response.data.values.slice().reverse().slice(0, -1);
      const prices = candles.map(c => Number(c.close));

      const ema9 = calculateEMA(prices, 9);
      const ema21 = calculateEMA(prices, 21);
      const rsi = calculateRSI(prices, 14);

      let signal = null;

      if (ema9 > ema21 && rsi >= 50 && rsi <= 68) {
        signal = "CALL";
      } else if (ema9 < ema21 && rsi >= 32 && rsi < 50) {
        signal = "PUT";
      }

      if (!signal || signal === lastSignal) return;

      lastSignal = signal;

      const duration = rsi >= 45 && rsi <= 55 ? 45 : 30;

      await bot.sendMessage(
        chatId,
        "📊 Smart IQ Signals 30\n" +
        "🟡 GOLD XAU/USD\n\n" +
        "الإشارة: " + signal + "\n" +
        "المدة المقترحة: " + duration + " ثانية\n" +
        "EMA 9: " + ema9.toFixed(3) + "\n" +
        "EMA 21: " + ema21.toFixed(3) + "\n" +
        "RSI: " + rsi.toFixed(2) + "\n\n" +
        "⚠️ إشارة تجريبية وليست ضماناً للربح."
      );

    } catch (error) {
      console.error("Monitor error:", error.message);
    }
  }

  await checkGold();
  monitorInterval = setInterval(checkGold, 30000);
});

bot.onText(/\/stopmonitor/, (msg) => {
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
    lastSignal = null;
    return bot.sendMessage(msg.chat.id, "⏹️ تم إيقاف مراقبة الذهب.");
  }

  bot.sendMessage(msg.chat.id, "المراقبة متوقفة بالفعل.");
});
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Smart IQ Signals 30 is running");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("HTTP server running on port " + PORT);
  console.log("Smart IQ Signals 30 started");
});



