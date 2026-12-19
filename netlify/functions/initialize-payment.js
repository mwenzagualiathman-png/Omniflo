
const crypto = require("crypto");
const { getSupabaseAdmin } = require("../lib/supabase");
const { getProduct } = require("../lib/product-catalog");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Method not allowed" })
    };
  }

  let orderId = null;

  try {
    if (!process.env.PAYSTACK_SECRET_KEY) {
      throw new Error("Payment gateway is not configured.");
    }

    const {
      productId,
      customerEmail,
      customerName,
      currency = "USD"
    } = JSON.parse(event.body || "{}");

    if (
      typeof productId !== "string" ||
      typeof currency !== "string"
    ) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: "Invalid product or currency." })
      };
    }

    const product = getProduct(productId, currency);

    if (!product) {
      return {
        statusCode: 400,
        body: JSON.stringify({
          error: "This product or currency is not available."
        })
      };
    }

    if (
      typeof customerEmail !== "string" ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail.trim()) ||
      typeof customerName !== "string" ||
      customerName.trim().length < 2
    ) {
      return {
        statusCode: 400,
        body: JSON.stringify({
          error: "Please provide a valid name and email address."
        })
      };
    }

    const email = customerEmail.trim().toLowerCase();
    const name = customerName.trim();

    const supabase = getSupabaseAdmin();

    const reference = `OF-${crypto.randomBytes(16).toString("hex")}`;

    const orderNumber =
      `OF-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

    // Save the pending order before contacting Paystack.
    const { data: order, error: orderError } = await supabase
      .from("omniflo_orders")
      .insert({
        order_number: orderNumber,
        customer_name: name,
        customer_email: email,
        product_id: product.id,
        product_name: product.name,
        product_type: product.type,
        amount_minor: product.amountMinor,
        currency: product.currency,
        payment_provider: "paystack",
        payment_reference: reference,
        payment_status: "pending",
        fulfilment_status: "pending",
        metadata: {
          source: "omniflo_website"
        }
      })
      .select("id, order_number")
      .single();

    if (orderError || !order) {
      throw new Error("Unable to create the payment order.");
    }

    orderId = order.id;

    // Initialize payment using the trusted server-side price.
    const response = await fetch(
      "https://api.paystack.co/transaction/initialize",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          email,
          amount: product.amountMinor,
          currency: product.currency,
          reference,
          callback_url:
            "https://omniflo.solutions/payment/callback/",
          metadata: {
            order_id: order.id,
            order_number: order.order_number,
            product_id: product.id,
            product_name: product.name,
            product_type: product.type,
            customer_name: name
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok || !result.status) {
      await supabase
        .from("omniflo_orders")
        .update({
          payment_status: "failed",
          fulfilment_status: "failed"
        })
        .eq("id", order.id);

      return {
        statusCode: 502,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "Paystack could not initialize this payment. Please try again."
        })
      };
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        authorization_url: result.data.authorization_url,
        reference: result.data.reference,
        order_number: order.order_number
      })
    };

  } catch (error) {
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: "Payment initialization failed. Please try again."
      })
    };
  }
};
