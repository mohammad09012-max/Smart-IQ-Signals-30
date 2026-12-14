
require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");

const token = process.env.BOT_TOKEN;

if (!token) {
  console.error("BOT_TOKEN is missing");
  process.exit(1);
}

const bot = new TelegramBot(token, { polling: true });

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "مرحباً بك في Smart IQ Signals 30 🚀\n\n" +
    "نظام مراقبة وتحليل الأسواق.\n" +
    "الأسواق: Forex - Crypto - Commodities - Indices\n\n" +
    "الأوامر:\n" +
    "/status - حالة النظام\n" +
    "/markets - الأسواق المتاحة"
  );
});

bot.onText(/\/status/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "🟢 البوت يعمل بنجاح.\nمحرك التحليل قيد الإعداد."
  );
});

bot.onText(/\/markets/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "📊 الأسواق المستهدفة:\n" +
    "Forex\nCrypto\nGold & Oil\nGlobal Indices\n\n" +
    "سيتم تفعيل مصادر البيانات والتحليل في المرحلة التالية."
  );
});

bot.on("polling_error", (error) => {
  console.log("Telegram error:", error.message);
});

console.log("Smart IQ Signals 30 started");
