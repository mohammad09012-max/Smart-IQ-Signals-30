import os
import requests
from flask import Flask

app = Flask(__name__)

TOKEN = os.getenv("TELEGRAM_TOKEN")
API = f"https://api.telegram.org/bot{TOKEN}"

@app.route("/")
def home():
    return "Smart IQ Signals 30 is running!"

@app.route("/health")
def health():
    return {"status": "online"}

@app.route("/webhook", methods=["POST"])
def webhook():
    from flask import request
    data = request.json

    if data and "message" in data:
        chat_id = data["message"]["chat"]["id"]
        text = data["message"].get("text", "")

        if text == "/start":
            requests.post(
                f"{API}/sendMessage",
                json={
                    "chat_id": chat_id,
                    "text": "Welcome to Smart IQ Signals 30! Bot is online."
                }
            )

    return "OK", 200

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.getenv("PORT", 10000)))
