
const PRODUCTS = {
  "resto-cashier": {
    name: "Resto Cashier",
    type: "software",
    prices: {
      KES: 250000,
      USD: 2500
    }
  },

  "sell-more-with-whatsapp": {
    name: "Sell More with WhatsApp",
    type: "digital_product",
    prices: {
      USD: 299
    }
  }
};

function getProduct(productId, currency) {
  const product = PRODUCTS[productId];

  if (
    !product ||
    !Object.prototype.hasOwnProperty.call(product.prices, currency)
  ) {
    return null;
  }

  return {
    id: productId,
    name: product.name,
    type: product.type,
    currency,
    amountMinor: product.prices[currency]
  };
}

module.exports = { getProduct };
