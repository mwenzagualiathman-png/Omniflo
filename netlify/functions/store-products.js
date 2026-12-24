
const { getSupabaseAdmin } = require("../lib/supabase");

function response(statusCode, data) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=60, s-maxage=60"
    },
    body: JSON.stringify(data)
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "GET") {
    return response(405, {
      success: false,
      error: "Method not allowed."
    });
  }

  try {
    const slug = event.queryStringParameters?.room;

    if (
      !slug ||
      typeof slug !== "string" ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)
    ) {
      return response(400, {
        success: false,
        error: "A valid room slug is required."
      });
    }

    const supabase = getSupabaseAdmin();

    // Find the requested active storefront room.
    const { data: room, error: roomError } = await supabase
      .from("product_rooms")
      .select("id, name, slug, description, icon")
      .eq("slug", slug)
      .eq("is_active", true)
      .maybeSingle();

    if (roomError) {
      console.error("Store room lookup failed:", roomError.message);
      return response(500, {
        success: false,
        error: "Unable to load this catalogue room."
      });
    }

    if (!room) {
      return response(404, {
        success: false,
        error: "Catalogue room not found."
      });
    }

    // Fetch products assigned to this room.
    const { data: assignments, error: productsError } = await supabase
      .from("product_room_assignments")
      .select(`
        sort_order,
        product:products (
          id,
          product_key,
          name,
          short_description,
          full_description,
          product_kind,
          fulfilment_type,
          status,
          cover_image_url,
          external_url,
          is_featured,
          seo_title,
          seo_description,
          product_prices (
            currency,
            amount_minor,
            compare_at_minor,
            is_active
          )
        )
      `)
      .eq("room_id", room.id)
      .order("sort_order", { ascending: true });

    if (productsError) {
      console.error("Store products lookup failed:", productsError.message);
      return response(500, {
        success: false,
        error: "Unable to load products."
      });
    }

    const products = (assignments || [])
      .map((assignment) => {
        const product = Array.isArray(assignment.product)
          ? assignment.product[0]
          : assignment.product;

        if (!product || product.status !== "published") {
          return null;
        }

        const prices = (product.product_prices || [])
          .filter((price) =>
            price.is_active &&
            ["USD", "KES"].includes(price.currency) &&
            Number.isSafeInteger(Number(price.amount_minor)) &&
            Number(price.amount_minor) > 0
          )
          .map((price) => ({
            currency: price.currency,
            amount_minor: Number(price.amount_minor),
            compare_at_minor:
              price.compare_at_minor === null
                ? null
                : Number(price.compare_at_minor)
          }));

        return {
          id: product.id,
          slug: product.product_key,
          name: product.name,
          short_description: product.short_description,
          full_description: product.full_description,
          product_kind: product.product_kind,
          fulfilment_type: product.fulfilment_type,
          cover_image_url: product.cover_image_url,
          external_url: product.external_url,
          is_featured: product.is_featured,
          seo_title: product.seo_title,
          seo_description: product.seo_description,
          prices
        };
      })
      .filter(Boolean);

    return response(200, {
      success: true,
      room: {
        name: room.name,
        slug: room.slug,
        description: room.description,
        icon: room.icon
      },
      count: products.length,
      products
    });

  } catch (error) {
    console.error("Store products error:", error.message);

    return response(500, {
      success: false,
      error: "An unexpected error occurred."
    });
  }
};
