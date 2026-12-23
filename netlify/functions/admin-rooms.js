
const { getSupabaseAdmin } = require("../lib/supabase");
const { requireAdmin } = require("../lib/admin-auth");

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

function response(statusCode, payload) {
  return {
    statusCode,
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  };
}

function validSlug(value) {
  return typeof value === "string" &&
    value.length <= 90 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

function cleanText(value, max, allowEmpty = false) {
  if (typeof value !== "string") return null;

  const text = value.trim();

  if ((!allowEmpty && !text) || text.length > max) {
    return null;
  }

  return text;
}

exports.handler = async (event) => {
  const auth = requireAdmin(event);

  if (!auth.ok) {
    return response(auth.statusCode, {
      error: auth.error
    });
  }

  const method = event.httpMethod || "GET";
  const supabase = getSupabaseAdmin();

  try {
    // LOAD ALL ROOMS
    if (method === "GET") {
      const { data, error } = await supabase
        .from("product_rooms")
        .select(
          "id,name,slug,description,icon,sort_order,is_active,created_at,updated_at"
        )
        .order("sort_order", { ascending: true })
        .order("name", { ascending: true });

      if (error) throw error;

      return response(200, {
        rooms: data || []
      });
    }

    // READ REQUEST BODY
    let body;

    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return response(400, {
        error: "Request body must be valid JSON."
      });
    }

    // CREATE ROOM
    if (method === "POST") {
      const name = cleanText(body.name, 90);
      const slug = body.slug;
      const description = cleanText(
        body.description ?? "",
        500,
        true
      );
      const icon = cleanText(body.icon ?? "📁", 12);
      const sortOrder = Number(body.sort_order ?? 0);

      if (
        !name ||
        !validSlug(slug) ||
        description === null ||
        !icon ||
        !Number.isInteger(sortOrder) ||
        sortOrder < 0 ||
        sortOrder > 9999
      ) {
        return response(400, {
          error: "Check the room name, URL slug, icon, description and display order."
        });
      }

      const { data, error } = await supabase
        .from("product_rooms")
        .insert({
          name,
          slug,
          description,
          icon,
          sort_order: sortOrder,
          is_active: body.is_active !== false
        })
        .select(
          "id,name,slug,description,icon,sort_order,is_active,created_at,updated_at"
        )
        .single();

      if (error) {
        if (error.code === "23505") {
          return response(409, {
            error: "That room URL slug is already in use."
          });
        }

        throw error;
      }

      return response(201, {
        room: data
      });
    }

    // UPDATE ROOM
    if (method === "PATCH") {
      const id = event.queryStringParameters?.id;

      if (
        !id ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
      ) {
        return response(400, {
          error: "A valid room ID is required."
        });
      }

      const updates = {};

      if ("name" in body) {
        updates.name = cleanText(body.name, 90);

        if (!updates.name) {
          return response(400, {
            error: "Room name is required and must be 90 characters or fewer."
          });
        }
      }

      if ("slug" in body) {
        if (!validSlug(body.slug)) {
          return response(400, {
            error: "Use a lowercase URL slug with letters, numbers and single hyphens."
          });
        }

        updates.slug = body.slug;
      }

      if ("description" in body) {
        updates.description = cleanText(
          body.description,
          500,
          true
        );

        if (updates.description === null) {
          return response(400, {
            error: "Description must be 500 characters or fewer."
          });
        }
      }

      if ("icon" in body) {
        updates.icon = cleanText(body.icon, 12);

        if (!updates.icon) {
          return response(400, {
            error: "Enter a short room icon."
          });
        }
      }

      if ("sort_order" in body) {
        const order = Number(body.sort_order);

        if (
          !Number.isInteger(order) ||
          order < 0 ||
          order > 9999
        ) {
          return response(400, {
            error: "Display order must be a whole number from 0 to 9999."
          });
        }

        updates.sort_order = order;
      }

      if ("is_active" in body) {
        if (typeof body.is_active !== "boolean") {
          return response(400, {
            error: "Active status must be true or false."
          });
        }

        updates.is_active = body.is_active;
      }

      if (!Object.keys(updates).length) {
        return response(400, {
          error: "No editable room fields were supplied."
        });
      }

      updates.updated_at = new Date().toISOString();

      const { data, error } = await supabase
        .from("product_rooms")
        .update(updates)
        .eq("id", id)
        .select(
          "id,name,slug,description,icon,sort_order,is_active,created_at,updated_at"
        )
        .maybeSingle();

      if (error) {
        if (error.code === "23505") {
          return response(409, {
            error: "That room URL slug is already in use."
          });
        }

        throw error;
      }

      if (!data) {
        return response(404, {
          error: "Room not found."
        });
      }

      return response(200, {
        room: data
      });
    }

    return response(405, {
      error: "Method not allowed."
    });

  } catch (error) {
    console.error("admin-rooms error:", error.message);

    return response(500, {
      error: "The room request could not be completed. Check the function logs."
    });
  }
};
