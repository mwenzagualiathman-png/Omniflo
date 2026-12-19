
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

  try {
    const secretKey = process.env.PAYSTACK_SECRET_KEY;

    if (!secretKey) {
      throw new Error("Payment service is not configured.");
    }

    const { reference } = JSON.parse(event.body || "{}");

    if (
      typeof reference !== "string" ||
      !/^OF-[a-f0-9]{32}$/i.test(reference)
    ) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: "Invalid transaction reference." })
      };
    }

    // Ask Paystack directly whether this transaction succeeded.
    const response = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${secretKey}`
        }
      }
    );

    const result = await response.json();

    if (!response.ok || !result.status || !result.data) {
      return {
        statusCode: 502,
        body: JSON.stringify({
          error: "Unable to verify payment. Please try again."
        })
      };
    }

    const transaction = result.data;

    if (
      transaction.reference !== reference ||
      transaction.status !== "success"
    ) {
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          verified: false,
          payment_status: transaction.status || "unknown"
        })
      };
    }

    const supabase = getSupabaseAdmin();

    // Find the original order created during checkout.
    const { data: order, error: orderError } = await supabase
      .from("omniflo_orders")
      .select("*")
      .eq("payment_reference", reference)
      .single();

    if (orderError || !order) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: "Payment order not found." })
      };
    }

    // Check the transaction against the database order.
    const transactionEmail =
      transaction.customer?.email?.trim().toLowerCase();

    if (
      Number(transaction.amount) !== Number(order.amount_minor) ||
      transaction.currency !== order.currency ||
      transactionEmail !== order.customer_email.toLowerCase()
    ) {
      return {
        statusCode: 400,
        body: JSON.stringify({
          error: "Payment details do not match the order."
        })
      };
    }

    // Confirm the product is still in the server-side catalogue.
    const product = getProduct(order.product_id, order.currency);

    if (
      !product ||
      product.amountMinor !== Number(order.amount_minor) ||
      product.name !== order.product_name ||
      product.type !== order.product_type
    ) {
      return {
        statusCode: 400,
        body: JSON.stringify({
          error: "Product or order details could not be confirmed."
        })
      };
    }

    // Check the order identifier included in Paystack metadata.
    let metadata = transaction.metadata || {};

    if (typeof metadata === "string") {
      try {
        metadata = JSON.parse(metadata);
      } catch {
        metadata = {};
      }
    }

    if (
      metadata.order_id &&
      metadata.order_id !== order.id
    ) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: "Order reference mismatch." })
      };
    }

    // Record the verified payment.
    const { error: updateError } = await supabase
      .from("omniflo_orders")
      .update({
        payment_status: "paid",
        paid_at: transaction.paid_at || new Date().toISOString(),
        fulfilment_status:
          product.type === "digital_product" ? "processing" : "processing"
      })
      .eq("id", order.id);

    if (updateError) {
      throw new Error("Unable to update the verified order.");
    }

    // Deliver the digital product through a temporary private URL.
    if (product.id === "sell-more-with-whatsapp") {
      const bucket =
        process.env.SUPABASE_DIGITAL_PRODUCTS_BUCKET ||
        "omniflo-digital-products";

      const filePath =
        process.env.SELL_MORE_WHATSAPP_FILE_PATH ||
        "sell-more-with-whatsapp.pdf";

      const { data: file, error: fileError } = await supabase
        .storage
        .from(bucket)
        .createSignedUrl(filePath, 600);

      if (!fileError && file?.signedUrl) {
        await supabase
          .from("omniflo_orders")
          .update({ fulfilment_status: "fulfilled" })
          .eq("id", order.id);

        return {
          statusCode: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            verified: true,
            payment_status: "paid",
            order_number: order.order_number,
            product: product.name,
            currency: order.currency,
            download_url: file.signedUrl,
            download_expires_in: 600
          })
        };
      }

      // Payment remains paid; delivery can be retried after storage setup.
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          verified: true,
          payment_status: "paid",
          order_number: order.order_number,
          product: product.name,
          delivery_pending: true,
          message: "Payment confirmed. Digital delivery is being prepared."
        })
      };
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verified: true,
        payment_status: "paid",
        order_number: order.order_number,
        product: product.name,
        currency: order.currency
      })
    };

  } catch (error) {
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: "Payment verification failed. Please try again."
      })
    };
  }
};
