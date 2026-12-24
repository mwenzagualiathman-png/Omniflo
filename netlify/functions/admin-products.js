
const { getSupabaseAdmin } = require("../lib/supabase");
const { requireAdmin } = require("../lib/admin-auth");

const HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

const PRODUCT_KINDS = new Set([
  "software",
  "ebook",
  "template",
  "landing_page",
  "ai_tool",
  "course",
  "service",
  "bundle",
  "other"
]);

const ASSET_TYPES = new Set([
  "cover_image",
  "preview_image",
  "downloadable_file",
  "demo_link",
  "documentation"
]);

function response(statusCode, payload) {
  return {
    statusCode,
    headers: HEADERS,
    body: JSON.stringify(payload)
  };
}

function cleanText(value, max, allowEmpty = false) {
  if (typeof value !== "string") return null;

  const text = value.trim();

  if ((!allowEmpty && !text) || text.length > max) {
    return null;
  }

  return text;
}

function validId(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function validSlug(value) {
  return typeof value === "string" &&
    value.length <= 120 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

function safeUrl(value) {
  if (value === "" || value == null) return null;

  if (typeof value !== "string" || value.length > 2000) {
    return undefined;
  }

  try {
    const url = new URL(value);

    return url.protocol === "https:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function fulfilmentFor(kind) {
  if (kind === "service") return "service";

  if (kind === "software" || kind === "ai_tool") {
    return "software";
  }

  return "digital_product";
}

function validatePrices(prices) {
  if (!Array.isArray(prices)) return null;

  const seen = new Set();
  const output = [];

  for (const item of prices) {
    if (
      !item ||
      !["USD", "KES"].includes(item.currency) ||
      seen.has(item.currency)
    ) {
      return null;
    }

    seen.add(item.currency);

    const amount = Number(item.amount_minor);

    const compare =
      item.compare_at_minor == null ||
      item.compare_at_minor === ""
        ? null
        : Number(item.compare_at_minor);

    if (
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      (
        compare !== null &&
        (
          !Number.isSafeInteger(compare) ||
          compare <= amount
        )
      )
    ) {
      return null;
    }

    output.push({
      currency: item.currency,
      amount_minor: amount,
      compare_at_minor: compare,
      is_active: item.is_active !== false
    });
  }

  return output;
}

function validateRooms(roomIds) {
  return Array.isArray(roomIds) &&
    roomIds.length <= 20 &&
    roomIds.every(validId) &&
    new Set(roomIds).size === roomIds.length;
}

function validateAssets(assets) {
  if (assets == null) return [];

  if (!Array.isArray(assets) || assets.length > 30) {
    return null;
  }

  const result = [];

  for (const item of assets) {
    if (!item || !ASSET_TYPES.has(item.asset_type)) {
      return null;
    }

    const label = cleanText(
      item.label || item.asset_type,
      120
    );

    const externalUrl = safeUrl(item.external_url);

    if (!label || !externalUrl) {
      return null;
    }

    result.push({
      asset_type: item.asset_type,
      label,
      external_url: externalUrl,
      is_primary: item.is_primary === true,
      sort_order: Number.isInteger(Number(item.sort_order))
        ? Math.max(0, Math.min(9999, Number(item.sort_order)))
        : 0
    });
  }

  return result;
}

async function getRooms(supabase, roomIds) {
  if (!roomIds.length) return [];

  const { data, error } = await supabase
    .from("product_rooms")
    .select("id,is_active")
    .in("id", roomIds);

  if (error) throw error;

  if (
    !data ||
    data.length !== roomIds.length ||
    data.some(room => !room.is_active)
  ) {
    return null;
  }

  return data;
}

async function saveRelations(
  supabase,
  productId,
  rooms,
  prices,
  assets
) {
  const { error: roomDeleteError } = await supabase
    .from("product_room_assignments")
    .delete()
    .eq("product_id", productId);

  if (roomDeleteError) throw roomDeleteError;

  if (rooms.length) {
    const { error } = await supabase
      .from("product_room_assignments")
      .insert(
        rooms.map((roomId, index) => ({
          product_id: productId,
          room_id: roomId,
          sort_order: index
        }))
      );

    if (error) throw error;
  }

  const { error: deactivateError } = await supabase
    .from("product_prices")
    .update({
      is_active: false,
      updated_at: new Date().toISOString()
    })
    .eq("product_id", productId);

  if (deactivateError) throw deactivateError;

  if (prices.length) {
    const { error } = await supabase
      .from("product_prices")
      .upsert(
        prices.map(price => ({
          product_id: productId,
          ...price,
          updated_at: new Date().toISOString()
        })),
        {
          onConflict: "product_id,currency"
        }
      );

    if (error) throw error;
  }

  const { error: assetDeleteError } = await supabase
    .from("product_assets")
    .delete()
    .eq("product_id", productId);

  if (assetDeleteError) throw assetDeleteError;

  if (assets.length) {
    const { error } = await supabase
      .from("product_assets")
      .insert(
        assets.map(asset => ({
          product_id: productId,
          ...asset
        }))
      );

    if (error) throw error;
  }
}

const PRODUCT_SELECT =
  "id,product_key,name,short_description,full_description,product_kind,fulfilment_type,status,cover_image_url,external_url,is_featured,seo_title,seo_description,metadata,created_at,updated_at,product_room_assignments(room_id,sort_order,product_rooms(id,name,slug,icon,is_active)),product_prices(id,currency,amount_minor,compare_at_minor,is_active),product_assets(id,asset_type,label,external_url,mime_type,file_size_bytes,is_primary,sort_order)";

exports.handler = async event => {
  const auth = requireAdmin(event);

  if (!auth.ok) {
    return response(auth.statusCode, {
      error: auth.error
    });
  }

  const method = event.httpMethod || "GET";
  const supabase = getSupabaseAdmin();

  try {
    if (method === "GET") {
      const { data, error } = await supabase
        .from("products")
        .select(PRODUCT_SELECT)
        .order("created_at", {
          ascending: false
        });

      if (error) throw error;

      return response(200, {
        products: data || []
      });
    }

    if (method !== "POST" && method !== "PATCH") {
      return response(405, {
        error: "Method not allowed."
      });
    }

    let body;

    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return response(400, {
        error: "Request body must be valid JSON."
      });
    }

    const isUpdate = method === "PATCH";

    const id =
      event.queryStringParameters &&
      event.queryStringParameters.id;

    if (isUpdate && !validId(id)) {
      return response(400, {
        error: "A valid product ID is required."
      });
    }

    const name = cleanText(body.name, 140);

    const keyInput =
      body.product_key == null || body.product_key === ""
        ? (name || "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "")
        : body.product_key;

    const kind = body.product_kind;

    const shortDescription = cleanText(
      body.short_description ?? "",
      240,
      true
    );

    const fullDescription = cleanText(
      body.full_description ?? "",
      12000,
      true
    );

    const status = body.status || "draft";

    const coverUrl = safeUrl(body.cover_image_url);
    const externalUrl = safeUrl(body.external_url);

    const seoTitle =
      body.seo_title == null || body.seo_title === ""
        ? null
        : cleanText(body.seo_title, 70);

    const seoDescription =
      body.seo_description == null ||
      body.seo_description === ""
        ? null
        : cleanText(body.seo_description, 180);

    const rooms = body.room_ids;
    const prices = validatePrices(body.prices);
    const assets = validateAssets(body.assets);

    if (
      !name ||
      !validSlug(keyInput) ||
      !PRODUCT_KINDS.has(kind) ||
      shortDescription === null ||
      fullDescription === null ||
      !["draft", "published", "archived"].includes(status) ||
      coverUrl === undefined ||
      externalUrl === undefined ||
      (body.seo_title && !seoTitle) ||
      (body.seo_description && !seoDescription) ||
      !validateRooms(rooms) ||
      !prices ||
      assets === null ||
      (
        body.metadata != null &&
        (
          typeof body.metadata !== "object" ||
          Array.isArray(body.metadata)
        )
      )
    ) {
      return response(400, {
        error: "Check the product name, slug, type, descriptions, URLs, rooms, prices and product details."
      });
    }

    if (
      status === "published" &&
      (
        !rooms.length ||
        !prices.some(price => price.is_active)
      )
    ) {
      return response(400, {
        error: "A published product needs at least one active room and one active price."
      });
    }

    const activeRooms = await getRooms(
      supabase,
      rooms
    );

    if (activeRooms === null) {
      return response(400, {
        error: "Choose only active product rooms."
      });
    }

    const productFields = {
      product_key: keyInput,
      name,
      short_description: shortDescription,
      full_description: fullDescription,
      product_kind: kind,
      fulfilment_type: fulfilmentFor(kind),
      status,
      cover_image_url: coverUrl,
      external_url: externalUrl,
      is_featured: body.is_featured === true,
      seo_title: seoTitle,
      seo_description: seoDescription,
      metadata:
        body.metadata &&
        typeof body.metadata === "object"
          ? body.metadata
          : {},
      updated_at: new Date().toISOString()
    };

    let product;

    if (!isUpdate) {
      const { data, error } = await supabase
        .from("products")
        .insert(productFields)
        .select("id,product_key,name,status")
        .single();

      if (error) {
        if (error.code === "23505") {
          return response(409, {
            error: "That product URL slug is already in use."
          });
        }

        throw error;
      }

      product = data;
    } else {
      const { data, error } = await supabase
        .from("products")
        .update(productFields)
        .eq("id", id)
        .select("id,product_key,name,status")
        .maybeSingle();

      if (error) {
        if (error.code === "23505") {
          return response(409, {
            error: "That product URL slug is already in use."
          });
        }

        throw error;
      }

      if (!data) {
        return response(404, {
          error: "Product not found."
        });
      }

      product = data;
    }

    await saveRelations(
      supabase,
      product.id,
      rooms,
      prices,
      assets
    );

    const { data: complete, error: readError } =
      await supabase
        .from("products")
        .select(PRODUCT_SELECT)
        .eq("id", product.id)
        .single();

    if (readError) throw readError;

    return response(
      isUpdate ? 200 : 201,
      { product: complete }
    );

  } catch (error) {
    console.error(
      "admin-products error:",
      error.message
    );

    return response(500, {
      error: "The product could not be saved. Check the function logs and database constraints."
    });
  }
};
