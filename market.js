
require("dotenv").config();
const axios = require("axios");

async function testMarket() {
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

    console.log("GOLD PRICE:", response.data);
  } catch (error) {
    console.error(
      "MARKET ERROR:",
      error.response?.data || error.message
    );
  }
}

testMarket();
