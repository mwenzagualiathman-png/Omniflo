
const { randomUUID } = require("crypto");
const { getSupabaseAdmin } = require("../lib/supabase");
const { requireAdmin } = require("../lib/admin-auth");

const BUCKET = "omniflo-digital-products";
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const SIGNED_URL_EXPIRY = 7200;

const HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

const MIME_TYPES = new Set([
  "application/pdf",
  "application/zip",
  "application/epub+zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain",
  "application/octet-stream"
]);

const ASSET_TYPES = new Set([
  "cover_image",
  "preview_image",
  "downloadable_file",
  "documentation"
]);

function response(statusCode, payload) {
  return {
    statusCode,
    headers: HEADERS,
    body: JSON.stringify(payload)
  };
}

function validId(value) {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

function cleanFilename(value) {
  if (typeof value !== "string") return null;

  const filename = value
    .trim()
    .split(/[\\/]/)
    .pop()
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 150);

  if (
    !filename ||
    filename === "." ||
    filename === ".."
  ) {
    return null;
  }

  return filename;
}

function validMimeType(value) {
  return (
    typeof value === "string" &&
    MIME_TYPES.has(value.toLowerCase().trim())
  );
}

function validAssetType(value) {
  return (
    typeof value === "string" &&
    ASSET_TYPES.has(value)
  );
}

async function getProduct(supabase, productId) {
  const { data, error } = await supabase
    .from("products")
    .select("id,name,product_key")
    .eq("id", productId)
    .maybeSingle();

  if (error) throw error;

  return data;
}

async function createUploadUrl(supabase, body, product) {
  const filename = cleanFilename(body.filename);
  const mimeType = String(body.mime_type || "")
    .toLowerCase()
    .trim();

  const fileSize = Number(body.file_size_bytes);
  const assetType = body.asset_type;

  if (
    !filename ||
    !validMimeType(mimeType) ||
    !Number.isSafeInteger(fileSize) ||
    fileSize < 1 ||
    fileSize > MAX_FILE_SIZE ||
    !validAssetType(assetType)
  ) {
    return {
      statusCode: 400,
      payload: {
        error: "Invalid filename, file type, file size or asset type."
      }
    };
  }

  if (
    assetType === "cover_image" &&
    !mimeType.startsWith("image/")
  ) {
    return {
      statusCode: 400,
      payload: {
        error: "A cover image must be an image file."
      }
    };
  }

  if (
    assetType === "preview_image" &&
    !mimeType.startsWith("image/")
  ) {
    return {
      statusCode: 400,
      payload: {
        error: "A preview image must be an image file."
      }
    };
  }

  // Keep the object directly inside the product folder.
  // Example: product-id/random-id-filename.pdf
  const path = [
    product.id,
    `${randomUUID()}-${filename}`
  ].join("/");

  const { data, error } = await supabase
    .storage
    .from(BUCKET)
    .createSignedUploadUrl(path, {
      upsert: false
    });

  if (error) throw error;

  if (!data || !data.signedUrl || !data.token) {
    throw new Error("Supabase did not return a valid signed upload URL.");
  }

  return {
    statusCode: 200,
    payload: {
      message: "Upload permission created.",
      signed_url: data.signedUrl,
      token: data.token,
      bucket: BUCKET,
      path,
      product_id: product.id,
      filename,
      mime_type: mimeType,
      file_size_bytes: fileSize,
      asset_type: assetType,
      expires_in_seconds: SIGNED_URL_EXPIRY
    }
  };
}

async function registerUploadedAsset(supabase, body, product) {
  const path = body.path;
  const filename = cleanFilename(body.filename);
  const assetType = body.asset_type;

  if (
    typeof path !== "string" ||
    !path.startsWith(`${product.id}/`) ||
    path.includes("..") ||
    path.includes("\\") ||
    path.split("/").length !== 2 ||
    !filename ||
    !validAssetType(assetType)
  ) {
    return {
      statusCode: 400,
      payload: {
        error: "Invalid product asset path or asset details."
      }
    };
  }

  const storedFilename = path.split("/")[1];

  if (!storedFilename.endsWith(`-${filename}`)) {
    return {
      statusCode: 400,
      payload: {
        error: "The uploaded filename does not match the requested file."
      }
    };
  }

  // Confirm that the object actually exists in private storage.
  const { data: files, error: listError } = await supabase
    .storage
    .from(BUCKET)
    .list(product.id, {
      search: storedFilename,
      limit: 100
    });

  if (listError) throw listError;

  const uploadedFile = (files || []).find(file =>
    file.name === storedFilename &&
    file.id
  );

  if (!uploadedFile) {
    return {
      statusCode: 404,
      payload: {
        error: "The uploaded file was not found. Complete the upload before registering it."
      }
    };
  }

  const metadata = uploadedFile.metadata || {};

  const mimeType = String(
    metadata.mimetype ||
    metadata.contentType ||
    ""
  ).toLowerCase();

  const fileSize = Number(
    metadata.size ??
    metadata.contentLength
  );

  if (
    !validMimeType(mimeType) ||
    !Number.isSafeInteger(fileSize) ||
    fileSize < 1 ||
    fileSize > MAX_FILE_SIZE
  ) {
    return {
      statusCode: 400,
      payload: {
        error: "The stored file has an unsupported type or size."
      }
    };
  }

  if (
    assetType === "cover_image" &&
    !mimeType.startsWith("image/")
  ) {
    return {
      statusCode: 400,
      payload: {
        error: "A cover image must be an image file."
      }
    };
  }

  if (
    assetType === "preview_image" &&
    !mimeType.startsWith("image/")
  ) {
    return {
      statusCode: 400,
      payload: {
        error: "A preview image must be an image file."
      }
    };
  }

  // Prevent registering the same storage object twice.
  const { data: existing, error: existingError } = await supabase
    .from("product_assets")
    .select("id")
    .eq("bucket_name", BUCKET)
    .eq("object_path", path)
    .maybeSingle();

  if (existingError) throw existingError;

  if (existing) {
    return {
      statusCode: 409,
      payload: {
        error: "This file is already registered for the product.",
        asset_id: existing.id
      }
    };
  }

  const label =
    typeof body.label === "string" &&
    body.label.trim()
      ? body.label.trim().slice(0, 120)
      : filename;

  const { data: asset, error: insertError } = await supabase
    .from("product_assets")
    .insert({
      product_id: product.id,
      asset_type: assetType,
      label,
      external_url: null,
      bucket_name: BUCKET,
      object_path: path,
      mime_type: mimeType,
      file_size_bytes: fileSize,
      is_primary: false,
      sort_order: 100
    })
    .select(
      "id,product_id,asset_type,label,bucket_name,object_path,mime_type,file_size_bytes,is_primary,sort_order"
    )
    .single();

  if (insertError) throw insertError;

  return {
    statusCode: 201,
    payload: {
      message: "Private product asset registered successfully.",
      asset
    }
  };
}

exports.handler = async event => {
  const auth = requireAdmin(event);

  if (!auth.ok) {
    return response(auth.statusCode || 401, {
      error: auth.error || "Admin authentication required."
    });
  }

  if (event.httpMethod !== "POST") {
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

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    return response(400, {
      error: "Invalid request body."
    });
  }

  if (!validId(body.product_id)) {
    return response(400, {
      error: "A valid product ID is required."
    });
  }

  if (!["sign", "register"].includes(body.action)) {
    return response(400, {
      error: "Action must be sign or register."
    });
  }

  try {
    const supabase = getSupabaseAdmin();

    const product = await getProduct(
      supabase,
      body.product_id
    );

    if (!product) {
      return response(404, {
        error: "Product not found."
      });
    }

    let result;

    if (body.action === "sign") {
      result = await createUploadUrl(
        supabase,
        body,
        product
      );
    } else {
      result = await registerUploadedAsset(
        supabase,
        body,
        product
      );
    }

    return response(
      result.statusCode,
      result.payload
    );

  } catch (error) {
    console.error(
      "admin-product-assets error:",
      error.message
    );

    return response(500, {
      error: "The product asset operation failed. Check the Netlify function logs."
    });
  }
};
