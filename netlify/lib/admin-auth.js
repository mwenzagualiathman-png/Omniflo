
const crypto = require("crypto");

const ADMIN_USERNAME = "mwenzagualiathman-png";
const SESSION_ISSUER = "omniflo-cms-auth";
const SESSION_AUDIENCE = "omniflo-admin";

function base64UrlToBuffer(value) {
  return Buffer.from(value, "base64url");
}

function verifyAdminSession(token) {
  const secret = process.env.ADMIN_SESSION_SECRET;

  if (!secret) {
    throw new Error("Missing ADMIN_SESSION_SECRET environment variable.");
  }

  if (!token || typeof token !== "string") {
    return {
      ok: false,
      error: "Admin session is missing."
    };
  }

  const parts = token.split(".");

  if (parts.length !== 3) {
    return {
      ok: false,
      error: "Invalid admin session."
    };
  }

  const [headerPart, payloadPart, signaturePart] = parts;

  let header;
  let payload;

  try {
    header = JSON.parse(
      base64UrlToBuffer(headerPart).toString("utf8")
    );

    payload = JSON.parse(
      base64UrlToBuffer(payloadPart).toString("utf8")
    );
  } catch {
    return {
      ok: false,
      error: "Invalid admin session format."
    };
  }

  if (header.alg !== "HS256" || header.typ !== "JWT") {
    return {
      ok: false,
      error: "Unsupported session format."
    };
  }

  const signingInput = `${headerPart}.${payloadPart}`;

  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(signingInput)
    .digest();

  let receivedSignature;

  try {
    receivedSignature = base64UrlToBuffer(signaturePart);
  } catch {
    return {
      ok: false,
      error: "Invalid session signature."
    };
  }

  if (
    receivedSignature.length !== expectedSignature.length ||
    !crypto.timingSafeEqual(
      receivedSignature,
      expectedSignature
    )
  ) {
    return {
      ok: false,
      error: "Session signature verification failed."
    };
  }

  const now = Math.floor(Date.now() / 1000);

  if (
    payload.iss !== SESSION_ISSUER ||
    payload.aud !== SESSION_AUDIENCE ||
    payload.sub !== ADMIN_USERNAME ||
    payload.login !== ADMIN_USERNAME
  ) {
    return {
      ok: false,
      error: "This account is not authorised."
    };
  }

  if (
    typeof payload.exp !== "number" ||
    typeof payload.iat !== "number" ||
    payload.exp <= now ||
    payload.iat > now + 60 ||
    payload.exp <= payload.iat ||
    payload.exp - payload.iat > 3600
  ) {
    return {
      ok: false,
      error: "Admin session has expired or is invalid."
    };
  }

  return {
    ok: true,
    username: ADMIN_USERNAME
  };
}

function requireAdmin(event) {
  const authorization =
    event.headers?.authorization ||
    event.headers?.Authorization ||
    "";

  const match = authorization.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    return {
      ok: false,
      statusCode: 401,
      error: "Admin authentication required."
    };
  }

  const result = verifyAdminSession(match[1]);

  if (!result.ok) {
    return {
      ok: false,
      statusCode: 401,
      error: result.error
    };
  }

  return {
    ok: true,
    username: result.username
  };
}

module.exports = {
  verifyAdminSession,
  requireAdmin
};
