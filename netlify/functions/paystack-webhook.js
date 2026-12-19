
const crypto = require("crypto");
const { getSupabaseAdmin } = require("../lib/supabase");
const { getProduct } = require("../lib/product-catalog");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      body: "Method not allowed"
    };
  }

  const secretKey = process.env.PAYSTACK_SECRET_KEY;
  const signature =
    event.headers?.["x-paystack-signature"] ||
    event.headers?.["X-Paystack-Signature"];

  if (!secretKey || !signature) {
    return {
      statusCode: 401,
      body: "Unauthorized"
    };
  }

  try {
    // Verify the signature against the original request body.
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body || "", "base64")
      : Buffer.from(event.body || "", "utf8");

    const expectedSignature = crypto
      .createHmac("sha512", secretKey)
      .update(rawBody)
      .digest("hex");

    const received = Buffer.from(signature, "utf8");
    const expected = Buffer.from(expectedSignature, "utf8");

    if (
      received.length !== expected.length ||
      !crypto.timingSafeEqual(received, expected)
    ) {
      return {
        statusCode: 401,
        body: "Invalid signature"
      };
    }

    const payload = JSON.parse(rawBody.toString("utf8"));

    // Ignore events that do not represent successful charges.
    if (payload.event !== "charge.success") {
      return {
        statusCode: 200,
        body: "Event received"
      };
    }

    const reference = payload.data?.reference;

    if (typeof reference !== "string" || !reference) {
      return {
        statusCode: 400,
        body: "Missing transaction reference"
      };
    }

    // Independently verify the transaction with Paystack.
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
        body: "Transaction verification unavailable"
      };
    }

    const transaction = result.data;

    if (
      transaction.status !== "success" ||
      transaction.reference !== reference
    ) {
      return {
        statusCode: 200,
        body: "Transaction not successful"
      };
    }

    const supabase = getSupabaseAdmin();

    // Find the order created during checkout.
    const { data: order, error: orderError } = await supabase
      .from("omniflo_orders")
      .select("*")
      .eq("payment_reference", reference)
      .single();

    if (orderError || !order) {
      return {
        statusCode: 200,
        body: "Payment received; order requires review"
      };
    }

    // Compare transaction details with the stored order.
    const transactionEmail =
      transaction.customer?.email?.trim().toLowerCase();

    if (
      Number(transaction.amount) !== Number(order.amount_minor) ||
      transaction.currency !== order.currency ||
      transactionEmail !== order.customer_email.toLowerCase()
    ) {
      return {
        statusCode: 200,
        body: "Payment received; order details require review"
      };
    }

    const product = getProduct(order.product_id, order.currency);

    if (
      !product ||
      product.amountMinor !== Number(order.amount_minor) ||
      product.name !== order.product_name ||
      product.type !== order.product_type
    ) {
      return {
        statusCode: 200,
        body: "Payment received; product requires review"
      };
    }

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
        statusCode: 200,
        body: "Payment received; order reference requires review"
      };
    }

    // Use a stable event key so repeated Paystack notifications
    // do not create duplicate payment event records.
    const eventKey = `charge.success:${reference}`;

    const { error: eventError } = await supabase
      .from("omniflo_payment_events")
      .upsert(
        {
          provider: "paystack",
          event_key: eventKey,
          event_type: "charge.success",
          payment_reference: reference,
          order_id: order.id,
          payload: payload,
          processed_at: null
        },
        {
          onConflict: "provider,event_key",
          ignoreDuplicates: true
        }
      );

    if (eventError) {
      throw new Error("Unable to record payment event.");
    }

    // Mark the order paid. Repeated notifications are safe.
    const { error: updateError } = await supabase
      .from("omniflo_orders")
      .update({
        payment_status: "paid",
        paid_at: transaction.paid_at || new Date().toISOString(),
        fulfilment_status: "processing"
      })
      .eq("id", order.id);

    if (updateError) {
      throw new Error("Unable to update payment order.");
    }

    // Mark the event as processed.
    const { error: processedError } = await supabase
      .from("omniflo_payment_events")
      .update({
        processed_at: new Date().toISOString()
      })
      .eq("provider", "paystack")
      .eq("event_key", eventKey);

    if (processedError) {
      throw new Error("Unable to complete payment event.");
    }

    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        received: true,
        verified: true,
        reference,
        order_number: order.order_number
      })
    };

  } catch (error) {
    return {
      statusCode: 500,
      body: "Webhook processing failed"
    };
  }
};
