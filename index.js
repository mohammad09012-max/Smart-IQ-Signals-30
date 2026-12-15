
require("dotenv").config();const axios = require("axios");

bot.onText(/\/gold/, async (msg) => {
  try {
    const response = await axios.get(
      "https://api.twelvedata.com/price",
      {
        params: {
          symbol: "XAU/USD",
          apikey: process.env.TWELVE_DATA_API_KEY
        }
      }
    );

    if (response.data.price) {
      bot.sendMessage(
        msg.chat.id,
        "🟡 GOLD XAU/USD\nالسعر الحالي: " +
        response.data.price
      );
    } else {
      bot.sendMessage(
        msg.chat.id,
        "تعذر جلب سعر الذهب: " +
        JSON.stringify(response.data)
      );
    }
  } catch (error) {
    bot.sendMessage(
      msg.chat.id,
      "خطأ في الاتصال بمصدر البيانات."
    );
  }
});

const TelegramBot = require("node-telegram-bot-api");
const http = require("http");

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
    "استخدم /status لفحص النظام."
  );
});

bot.onText(/\/status/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "🟢 Smart IQ Signals 30 يعمل بنجاح."
  );
});

bot.onText(/\/markets/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "الأسواق المستهدفة:\nForex\nCrypto\nGold & Oil\nIndices"
  );
});

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Smart IQ Signals 30 is running");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("HTTP server running on port " + PORT);
  console.log("Smart IQ Signals 30 started");
});

