
const crypto = require("crypto");
const { getSupabaseAdmin } = require("../lib/supabase");
const { getProduct } = require("../lib/product-catalog");

const CURRENCIES = new Set(["USD", "KES"]);

function response(statusCode, payload) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    },
    body: JSON.stringify(payload)
  };
}

function validEmail(value) {
  return typeof value === "string" &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function validUuid(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

// Remove sensitive information from diagnostic messages.
function sanitizeDiagnostic(value) {
  if (typeof value !== "string" || !value.trim()) {
    return "No gateway message returned.";
  }

  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[redacted-phone]")
    .replace(/https?:\/\/\S+/gi, "[redacted-url]")
    .replace(/\bOF-[a-f0-9]{32}\b/gi, "[redacted-reference]")
    .replace(/\bsk_(?:live|test)_[A-Za-z0-9]+\b/g, "[redacted-key]")
    .slice(0, 180);
}

async function getPublishedProduct(supabase, productId, currency) {
  let query = supabase
    .from("products")
    .select(`
      id,
      product_key,
      name,
      fulfilment_type,
      status,
      product_prices (
        currency,
        amount_minor,
        is_active
      ),
      product_room_assignments (
        room_id,
        product_rooms (
          id,
          is_active
        )
      )
    `);

  query = validUuid(productId)
    ? query.eq("id", productId)
    : query.eq("product_key", productId);

  const { data: product, error } = await query.maybeSingle();

  if (error) {
    throw error;
  }

  if (!product) {
    return { notFound: true };
  }

  if (product.status !== "published") {
    return {
      error: "This product is not available for purchase."
    };
  }

  const activeRoom = (product.product_room_assignments || [])
    .some(assignment => {
      const room = Array.isArray(assignment.product_rooms)
        ? assignment.product_rooms[0]
        : assignment.product_rooms;

      return room && room.is_active === true;
    });

  if (!activeRoom) {
    return {
      error: "This product is not currently available in a storefront room."
    };
  }

  const price = (product.product_prices || []).find(item =>
    item.currency === currency &&
    item.is_active === true
  );

  if (
    !price ||
    !Number.isSafeInteger(Number(price.amount_minor)) ||
    Number(price.amount_minor) <= 0
  ) {
    return {
      error: "This product has no active price in the selected currency."
    };
  }

  return {
    product: {
      id: product.id,
      productKey: product.product_key,
      name: product.name,
      type: product.fulfilment_type,
      currency,
      amountMinor: Number(price.amount_minor)
    }
  };
}

async function initializePaystack({
  email,
  product,
  order,
  name,
  secretKey
}) {
  const responseFromPaystack = await fetch(
    "https://api.paystack.co/transaction/initialize",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        email,
        amount: product.amountMinor,
        currency: product.currency,
        reference: order.reference,
        callback_url:
          "https://omniflo.solutions/payment/callback/",
        metadata: {
          order_id: order.id,
          order_number: order.orderNumber,
          product_id: product.id,
          product_name: product.name,
          product_type: product.type,
          customer_name: name,
          ...(product.catalogProductId
            ? {
                catalog_product_id: product.catalogProductId
              }
            : {})
        }
      })
    }
  );

  // Capture the gateway response without exposing customer information.
  const rawResponse = await responseFromPaystack.text();
  let result = null;

  try {
    result = JSON.parse(rawResponse);
  } catch {
    result = null;
  }

  if (
    !responseFromPaystack.ok ||
    !result?.status ||
    !result?.data
  ) {
    console.error("Paystack initialization rejected:", {
      httpStatus: responseFromPaystack.status,
      gatewayMessage: sanitizeDiagnostic(result?.message)
    });

    throw new Error("Paystack could not initialize the payment.");
  }

  return result.data;
}

exports.handler = async event => {
  if (event.httpMethod !== "POST") {
    return response(405, {
      error: "Method not allowed."
    });
  }

  let orderId = null;

  try {
    const secretKey = process.env.PAYSTACK_SECRET_KEY;

    if (!secretKey) {
      throw new Error("Payment gateway is not configured.");
    }

    let body;

    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return response(400, {
        error: "Invalid request body."
      });
    }

    const productId =
      body.catalogProductId ||
      body.productId;

    const normalizedProductId =
      typeof productId === "string"
        ? productId.trim()
        : "";

    const currency = String(body.currency || "USD").toUpperCase();
    const customerEmail = body.customerEmail;
    const customerName = body.customerName;

    if (
      !normalizedProductId ||
      !CURRENCIES.has(currency)
    ) {
      return response(400, {
        error: "Invalid product or currency."
      });
    }

    if (
      !validEmail(customerEmail) ||
      typeof customerName !== "string" ||
      customerName.trim().length < 2 ||
      customerName.trim().length > 140
    ) {
      return response(400, {
        error: "Please provide a valid name and email address."
      });
    }

    const email = customerEmail.trim().toLowerCase();
    const name = customerName.trim();

    const supabase = getSupabaseAdmin();

    let product;
    let catalogProductId = null;

    const catalogueResult = await getPublishedProduct(
      supabase,
      normalizedProductId,
      currency
    );

    if (catalogueResult.notFound === true) {
      if (validUuid(normalizedProductId)) {
        return response(400, {
          error: "This product is not available for purchase."
        });
      }

      const legacyProduct = getProduct(
        normalizedProductId,
        currency
      );

      if (!legacyProduct) {
        return response(400, {
          error: "This product or currency is not available."
        });
      }

      product = legacyProduct;

    } else if (catalogueResult.error) {
      return response(400, {
        error: catalogueResult.error
      });

    } else {
      product = catalogueResult.product;
      catalogProductId = product.id;
      product.catalogProductId = catalogProductId;
    }

    if (
      !Number.isSafeInteger(product.amountMinor) ||
      product.amountMinor <= 0
    ) {
      throw new Error("Invalid server-side product price.");
    }

    const reference =
      `OF-${crypto.randomBytes(16).toString("hex")}`;

    const orderNumber =
      `OF-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

    const orderFields = {
      order_number: orderNumber,
      customer_name: name,
      customer_email: email,
      product_id: product.productKey || product.id,
      product_name: product.name,
      product_type: product.type,
      amount_minor: product.amountMinor,
      currency: product.currency,
      payment_provider: "paystack",
      payment_reference: reference,
      payment_status: "pending",
      fulfilment_status: "pending",
      metadata: {
        source: "omniflo_website",
        catalogue_product: Boolean(catalogProductId)
      }
    };

    if (catalogProductId) {
      orderFields.catalog_product_id = catalogProductId;
    }

    const { data: order, error: orderError } = await supabase
      .from("omniflo_orders")
      .insert(orderFields)
      .select("id,order_number")
      .single();

    if (orderError || !order) {
      throw new Error("Unable to create the payment order.");
    }

    orderId = order.id;

    const paystackData = await initializePaystack({
      email,
      product: {
        ...product,
        catalogProductId
      },
      order: {
        id: order.id,
        orderNumber: order.order_number,
        reference
      },
      name,
      secretKey
    });

    return response(200, {
      authorization_url: paystackData.authorization_url,
      reference: paystackData.reference,
      order_number: order.order_number
    });

  } catch (error) {
    console.error(
      "initialize-payment error:",
      sanitizeDiagnostic(error.message)
    );

    if (orderId) {
      try {
        const supabase = getSupabaseAdmin();

        await supabase
          .from("omniflo_orders")
          .update({
            payment_status: "failed",
            fulfilment_status: "failed"
          })
          .eq("id", orderId)
          .eq("payment_status", "pending");

      } catch (updateError) {
        console.error(
          "Failed to update payment order:",
          sanitizeDiagnostic(updateError.message)
        );
      }
    }

    return response(500, {
      error: "Payment initialization failed. Please try again."
    });
  }
};
