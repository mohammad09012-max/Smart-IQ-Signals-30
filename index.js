
require("dotenv").config();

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

