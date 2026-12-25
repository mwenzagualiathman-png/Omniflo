
const { getSupabaseAdmin } = require("../lib/supabase");
const { getProduct } = require("../lib/product-catalog");

const BUCKET = "omniflo-digital-products";
const DOWNLOAD_EXPIRY = 600;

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

async function verifyWithPaystack(reference, secretKey) {
  const result = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${secretKey}`
      }
    }
  );

  const payload = await result.json();

  if (!result.ok || !payload.status || !payload.data) {
    throw new Error("Paystack transaction verification is unavailable.");
  }

  return payload.data;
}

async function getDashboardProduct(supabase, productId) {
  const { data, error } = await supabase
    .from("products")
    .select(`
      id,
      name,
      fulfilment_type,
      product_assets(
        id,
        asset_type,
        label,
        bucket_name,
        object_path,
        external_url,
        mime_type,
        file_size_bytes,
        sort_order
      )
    `)
    .eq("id", productId)
    .maybeSingle();

  if (error) throw error;

  return data;
}

// Confirm payment without changing fulfilment status.
async function markOrderPaid(supabase, order, transaction) {
  const { data, error } = await supabase
    .from("omniflo_orders")
    .update({
      payment_status: "paid",
      paid_at: transaction.paid_at || new Date().toISOString()
    })
    .eq("id", order.id)
    .neq("payment_status", "refunded")
    .select("id,payment_status,fulfilment_status")
    .maybeSingle();

  if (error) throw error;

  return Boolean(data && data.payment_status === "paid");
}

// Move an order to processing only if it has not already been fulfilled.
// The database condition prevents a retry from downgrading fulfilled orders.
async function markProcessingIfNotFulfilled(supabase, orderId) {
  const { error } = await supabase
    .from("omniflo_orders")
    .update({
      fulfilment_status: "processing"
    })
    .eq("id", orderId)
    .eq("payment_status", "paid")
    .neq("fulfilment_status", "fulfilled");

  if (error) throw error;
}

async function createPrivateDownload(supabase, asset, productId) {
  if (
    !asset ||
    asset.asset_type !== "downloadable_file" ||
    asset.bucket_name !== BUCKET ||
    typeof asset.object_path !== "string" ||
    !asset.object_path.startsWith(`${productId}/`) ||
    asset.object_path.includes("..") ||
    asset.object_path.includes("\\")
  ) {
    return null;
  }

  const { data, error } = await supabase
    .storage
    .from(BUCKET)
    .createSignedUrl(
      asset.object_path,
      DOWNLOAD_EXPIRY,
      { download: true }
    );

  if (error) {
    console.error("Private download signing failed:", error.message);
    return null;
  }

  return data?.signedUrl || null;
}

async function markFulfilled(supabase, orderId) {
  const { data, error } = await supabase
    .from("omniflo_orders")
    .update({
      fulfilment_status: "fulfilled"
    })
    .eq("id", orderId)
    .eq("payment_status", "paid")
    .select("id,fulfilment_status")
    .maybeSingle();

  if (error) throw error;

  if (!data || data.fulfilment_status !== "fulfilled") {
    throw new Error("Order fulfilment status could not be confirmed.");
  }
}

exports.handler = async event => {
  if (event.httpMethod !== "POST") {
    return response(405, {
      error: "Method not allowed."
    });
  }

  try {
    const secretKey = process.env.PAYSTACK_SECRET_KEY;

    if (!secretKey) {
      throw new Error("Payment service is not configured.");
    }

    let body;

    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return response(400, {
        error: "Invalid request body."
      });
    }

    const reference = body.reference;

    if (
      typeof reference !== "string" ||
      !/^OF-[a-f0-9]{32}$/i.test(reference)
    ) {
      return response(400, {
        error: "Invalid transaction reference."
      });
    }

    // 1. Verify payment directly with Paystack.
    const transaction = await verifyWithPaystack(
      reference,
      secretKey
    );

    if (
      transaction.reference !== reference ||
      transaction.status !== "success"
    ) {
      return response(200, {
        verified: false,
        payment_status: transaction.status || "unknown"
      });
    }

    const supabase = getSupabaseAdmin();

    // 2. Find the original order.
    const { data: order, error: orderError } = await supabase
      .from("omniflo_orders")
      .select("*")
      .eq("payment_reference", reference)
      .maybeSingle();

    if (orderError) throw orderError;

    if (!order) {
      return response(404, {
        error: "Payment order not found."
      });
    }

    if (order.payment_status === "refunded") {
      return response(409, {
        error: "This order has been refunded. Download delivery is unavailable."
      });
    }

    if (order.payment_provider !== "paystack") {
      return response(400, {
        error: "Payment provider does not match this order."
      });
    }

    // 3. Match Paystack transaction details to the stored order.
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
      return response(400, {
        error: "Payment details do not match the order."
      });
    }

    // 4. Check the order identifier in Paystack metadata when present.
    const metadata = parseMetadata(transaction.metadata);

    if (
      metadata.order_id &&
      metadata.order_id !== order.id
    ) {
      return response(400, {
        error: "Order reference mismatch."
      });
    }

    let productType = order.product_type;
    let dashboardProduct = null;
    let legacyProduct = null;

    // 5. Resolve the product.
    if (order.catalog_product_id) {
      dashboardProduct = await getDashboardProduct(
        supabase,
        order.catalog_product_id
      );

      if (!dashboardProduct) {
        return response(404, {
          error: "The purchased catalogue product could not be found."
        });
      }

      if (
        dashboardProduct.fulfilment_type !== order.product_type
      ) {
        return response(409, {
          error: "The order and product fulfilment types do not match."
        });
      }

      productType = dashboardProduct.fulfilment_type;

    } else {
      legacyProduct = getProduct(
        order.product_id,
        order.currency
      );

      if (
        !legacyProduct ||
        legacyProduct.amountMinor !== Number(order.amount_minor) ||
        legacyProduct.name !== order.product_name ||
        legacyProduct.type !== order.product_type
      ) {
        return response(400, {
          error: "Product or order details could not be confirmed."
        });
      }

      productType = legacyProduct.type;
    }

    // 6. Record verified payment without downgrading fulfilment.
    const paid = await markOrderPaid(
      supabase,
      order,
      transaction
    );

    if (!paid) {
      return response(409, {
        error: "The order could not be marked as paid. Please contact support."
      });
    }

    await markProcessingIfNotFulfilled(supabase, order.id);

    // 7. Software, services and other fulfilment types
    // require their own fulfilment workflow.
    if (productType !== "digital_product") {
      return response(200, {
        verified: true,
        payment_status: "paid",
        fulfilment_status: "processing",
        order_number: order.order_number,
        product: order.product_name,
        currency: order.currency,
        message: "Payment confirmed. Your product is being prepared."
      });
    }

    let downloads = [];

    // 8. Generate a signed link for every private downloadable file.
    if (dashboardProduct) {
      const downloadableAssets = (
        dashboardProduct.product_assets || []
      )
        .filter(asset =>
          asset.asset_type === "downloadable_file" &&
          asset.bucket_name === BUCKET &&
          typeof asset.object_path === "string" &&
          asset.object_path.startsWith(`${dashboardProduct.id}/`) &&
          !asset.object_path.includes("..") &&
          !asset.object_path.includes("\\")
        )
        .sort((a, b) =>
          Number(a.sort_order || 0) -
          Number(b.sort_order || 0)
        );

      if (downloadableAssets.length) {
        const results = [];

        for (const asset of downloadableAssets) {
          const url = await createPrivateDownload(
            supabase,
            asset,
            dashboardProduct.id
          );

          if (!url) {
            results.length = 0;
            break;
          }

          results.push({
            asset_id: asset.id,
            label: asset.label || "Product download",
            download_url: url
          });
        }

        // Never report complete delivery if any file failed.
        if (results.length === downloadableAssets.length) {
          downloads = results;
        }
      }

    } else if (
      legacyProduct &&
      legacyProduct.id === "sell-more-with-whatsapp"
    ) {
      const bucket =
        process.env.SUPABASE_DIGITAL_PRODUCTS_BUCKET || BUCKET;

      const filePath =
        process.env.SELL_MORE_WHATSAPP_FILE_PATH ||
        "sell-more-with-whatsapp.pdf";

      const { data, error } = await supabase
        .storage
        .from(bucket)
        .createSignedUrl(
          filePath,
          DOWNLOAD_EXPIRY,
          { download: true }
        );

      if (!error && data?.signedUrl) {
        downloads = [{
          label: order.product_name || "Product download",
          download_url: data.signedUrl
        }];
      }
    }

    // 9. Mark fulfilled only after every file is ready.
    if (downloads.length > 0) {
      await markFulfilled(supabase, order.id);

      return response(200, {
        verified: true,
        payment_status: "paid",
        fulfilment_status: "fulfilled",
        order_number: order.order_number,
        product: order.product_name,
        currency: order.currency,
        downloads,
        download_url: downloads[0].download_url,
        download_expires_in: DOWNLOAD_EXPIRY
      });
    }

    // Payment is valid, but delivery is not yet complete.
    return response(200, {
      verified: true,
      payment_status: "paid",
      fulfilment_status: "processing",
      order_number: order.order_number,
      product: order.product_name,
      currency: order.currency,
      delivery_pending: true,
      message: "Payment confirmed. Your digital delivery is being prepared."
    });

  } catch (error) {
    console.error(
      "verify-payment error:",
      error.message
    );

    return response(500, {
      error: "Payment verification failed. Please try again."
    });
  }
};
