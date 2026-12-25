
const crypto = require("crypto");
const { getSupabaseAdmin } = require("../lib/supabase");
const { getProduct } = require("../lib/product-catalog");

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    },
    body: JSON.stringify(payload)
  };
}

function parseMetadata(value) {
  if (!value) return {};

  if (typeof value === "object") return value;

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  return {};
}

async function verifyTransaction(reference, secretKey) {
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
    throw new Error("Paystack verification unavailable.");
  }

  return result.data;
}

async function validateOrderProduct(supabase, order) {
  if (order.catalog_product_id) {
    const { data: product, error } = await supabase
      .from("products")
      .select("id,name,fulfilment_type")
      .eq("id", order.catalog_product_id)
      .maybeSingle();

    if (error) throw error;

    if (
      !product ||
      product.name !== order.product_name ||
      product.fulfilment_type !== order.product_type
    ) {
      return false;
    }

    return true;
  }

  const product = getProduct(order.product_id, order.currency);

  return Boolean(
    product &&
    product.amountMinor === Number(order.amount_minor) &&
    product.name === order.product_name &&
    product.type === order.product_type
  );
}

exports.handler = async event => {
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
    const transaction = await verifyTransaction(
      reference,
      secretKey
    );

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

    // Find the original checkout order.
    const { data: order, error: orderError } = await supabase
      .from("omniflo_orders")
      .select("*")
      .eq("payment_reference", reference)
      .maybeSingle();

    if (orderError) throw orderError;

    if (!order) {
      return {
        statusCode: 200,
        body: "Payment received; order requires review"
      };
    }

    if (order.payment_status === "refunded") {
      return {
        statusCode: 200,
        body: "Order has been refunded"
      };
    }

    if (
      order.payment_provider &&
      order.payment_provider !== "paystack"
    ) {
      return {
        statusCode: 200,
        body: "Payment provider mismatch"
      };
    }

    // Match the verified transaction to the stored order.
    const transactionEmail =
      transaction.customer?.email?.trim().toLowerCase();

    const orderEmail =
      String(order.customer_email || "").trim().toLowerCase();

    if (
      Number(transaction.amount) !== Number(order.amount_minor) ||
      transaction.currency !== order.currency ||
      !transactionEmail ||
      transactionEmail !== orderEmail
    ) {
      return {
        statusCode: 200,
        body: "Payment received; order details require review"
      };
    }

    const metadata = parseMetadata(transaction.metadata);

    if (
      metadata.order_id &&
      metadata.order_id !== order.id
    ) {
      return {
        statusCode: 200,
        body: "Payment received; order reference requires review"
      };
    }

    if (
      order.catalog_product_id &&
      metadata.product_id &&
      metadata.product_id !== order.catalog_product_id
    ) {
      return {
        statusCode: 200,
        body: "Payment received; catalogue product mismatch"
      };
    }

    // Validate both database catalogue and legacy products.
    const validProduct = await validateOrderProduct(
      supabase,
      order
    );

    if (!validProduct) {
      return {
        statusCode: 200,
        body: "Payment received; product requires review"
      };
    }

    // Record the event idempotently.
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
          payload,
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

    // Confirm payment only.
    // Never modify fulfilment_status from the webhook.
    // This prevents delayed or repeated notifications from
    // downgrading an order that has already been fulfilled.
    const { data: updatedOrder, error: updateError } = await supabase
      .from("omniflo_orders")
      .update({
        payment_status: "paid",
        paid_at: transaction.paid_at || new Date().toISOString()
      })
      .eq("id", order.id)
      .neq("payment_status", "refunded")
      .select("id,payment_status,fulfilment_status,order_number")
      .maybeSingle();

    if (updateError) throw updateError;

    if (!updatedOrder) {
      return {
        statusCode: 200,
        body: "Order was not updated; manual review may be required"
      };
    }

    // Mark the payment event as processed.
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

    return jsonResponse(200, {
      received: true,
      verified: true,
      reference,
      order_number: updatedOrder.order_number,
      fulfilment_status: updatedOrder.fulfilment_status
    });

  } catch (error) {
    console.error(
      "paystack-webhook error:",
      error.message
    );

    return {
      statusCode: 500,
      body: "Webhook processing failed"
    };
  }
};
