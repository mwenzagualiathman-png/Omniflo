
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

exports.handler = async event => {
  if (event.httpMethod !== "GET") {
    return response(405, {
      success: false,
      error: "Method not allowed."
    });
  }

  try {
    const supabase = getSupabaseAdmin();

    const { data: rooms, error } = await supabase
      .from("product_rooms")
      .select("id,name,slug,description,icon,sort_order")
      .eq("is_active", true)
      .order("sort_order", {
        ascending: true
      });

    if (error) throw error;

    return response(200, {
      success: true,
      count: (rooms || []).length,
      rooms: rooms || []
    });

  } catch (error) {
    console.error(
      "store-rooms error:",
      error.message
    );

    return response(500, {
      success: false,
      error: "Unable to load product rooms."
    });
  }
};
