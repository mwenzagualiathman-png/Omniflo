
const ADMIN_USERNAME = "mwenzagualiathman-png";
const ADMIN_ORIGIN = "https://omniflo.solutions";
const SESSION_ISSUER = "omniflo-cms-auth";
const SESSION_AUDIENCE = "omniflo-admin";

function randomHex(bytes) {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);

  return Array.from(buffer)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function base64UrlEncode(bytes) {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function createAdminSession(env) {
  if (!env.ADMIN_SESSION_SECRET) {
    throw new Error("Missing admin session secret.");
  }

  const now = Math.floor(Date.now() / 1000);

  const header = {
    alg: "HS256",
    typ: "JWT"
  };

  const payload = {
    iss: SESSION_ISSUER,
    aud: SESSION_AUDIENCE,
    sub: ADMIN_USERNAME,
    login: ADMIN_USERNAME,
    iat: now,
    exp: now + 1800
  };

  const encodedHeader = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(header))
  );

  const encodedPayload = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(payload))
  );

  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.ADMIN_SESSION_SECRET),
    {
      name: "HMAC",
      hash: "SHA-256"
    },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signingInput)
  );

  return `${signingInput}.${base64UrlEncode(
    new Uint8Array(signature)
  )}`;
}

// Existing Decap CMS GitHub authentication.
function getOAuthUrl(url, env) {
  const provider = url.searchParams.get("provider");

  if (provider !== "github") {
    return null;
  }

  const callbackUrl =
    `https://${url.hostname}/callback?provider=github`;

  const state = randomHex(32);

  const authorizationUrl =
    "https://github.com/login/oauth/authorize" +
    `?client_id=${encodeURIComponent(env.GITHUB_OAUTH_ID)}` +
    `&redirect_uri=${encodeURIComponent(callbackUrl)}` +
    `&scope=${encodeURIComponent("public_repo,user")}` +
    `&state=${encodeURIComponent(state)}`;

  return { authorizationUrl, state };
}

// Existing Decap CMS token exchange.
async function exchangeCode(url, env) {
  const provider = url.searchParams.get("provider");

  if (provider !== "github") {
    return new Response("Invalid provider", { status: 400 });
  }

  const code = url.searchParams.get("code");

  if (!code) {
    return new Response("Missing code", { status: 400 });
  }

  const callbackUrl =
    `https://${url.hostname}/callback?provider=github`;

  const response = await fetch(
    "https://github.com/login/oauth/access_token",
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        client_id: env.GITHUB_OAUTH_ID,
        client_secret: env.GITHUB_OAUTH_SECRET,
        code,
        redirect_uri: callbackUrl
      })
    }
  );

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    return new Response("GitHub token exchange failed.", {
      status: 500
    });
  }

  return new Response(
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>OmniFlo CMS Authorization</title>
</head>
<body>
<p>Authorizing OmniFlo CMS...</p>
<script>
const receiveMessage = () => {
  window.opener.postMessage(
    "authorization:github:success:" +
    JSON.stringify({ token: ${JSON.stringify(data.access_token)} }),
    "*"
  );
  window.removeEventListener("message", receiveMessage, false);
};
window.addEventListener("message", receiveMessage, false);
window.opener.postMessage("authorizing:github", "*");
</script>
</body>
</html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      }
    }
  );
}

// Start the separate, secure OmniFlo admin login.
async function startAdminLogin(url, env) {
  if (!env.ADMIN_SESSION_SECRET || !env.GITHUB_OAUTH_ID) {
    return new Response("Admin authentication is not configured.", {
      status: 500
    });
  }

  const state = randomHex(32);

  const callbackUrl =
    `https://${url.hostname}/callback?provider=github`;

  const authorizationUrl =
    "https://github.com/login/oauth/authorize" +
    `?client_id=${encodeURIComponent(env.GITHUB_OAUTH_ID)}` +
    `&redirect_uri=${encodeURIComponent(callbackUrl)}` +
    `&scope=${encodeURIComponent("read:user")}` +
    `&state=${encodeURIComponent(state)}`;

  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizationUrl,
      "Set-Cookie":
        `admin_oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Path=/callback; Max-Age=300`,
      "Cache-Control": "no-store"
    }
  });
}

// Complete admin login and issue a short-lived signed session.
async function finishAdminLogin(request, url, env) {
  const clearCookie =
    "admin_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/callback; Max-Age=0";

  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  const cookie = request.headers.get("Cookie") || "";

  const cookieState = cookie
    .split(";")
    .map(value => value.trim())
    .find(value => value.startsWith("admin_oauth_state="))
    ?.slice("admin_oauth_state=".length);

  if (
    url.searchParams.get("provider") !== "github" ||
    !code ||
    !returnedState ||
    !cookieState ||
    returnedState !== cookieState
  ) {
    return new Response("Admin login validation failed.", {
      status: 403,
      headers: {
        "Set-Cookie": clearCookie,
        "Cache-Control": "no-store"
      }
    });
  }

  const callbackUrl =
    `https://${url.hostname}/callback?provider=github`;

  const tokenResponse = await fetch(
    "https://github.com/login/oauth/access_token",
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        client_id: env.GITHUB_OAUTH_ID,
        client_secret: env.GITHUB_OAUTH_SECRET,
        code,
        redirect_uri: callbackUrl
      })
    }
  );

  const tokenData = await tokenResponse.json();

  if (!tokenResponse.ok || !tokenData.access_token) {
    return new Response("GitHub authorization failed.", {
      status: 401,
      headers: {
        "Set-Cookie": clearCookie,
        "Cache-Control": "no-store"
      }
    });
  }

  const userResponse = await fetch(
    "https://api.github.com/user",
    {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "OmniFlo-Admin"
      }
    }
  );

  const githubUser = await userResponse.json();

  if (
    !userResponse.ok ||
    githubUser.login !== ADMIN_USERNAME
  ) {
    return new Response("This GitHub account is not authorised.", {
      status: 403,
      headers: {
        "Set-Cookie": clearCookie,
        "Cache-Control": "no-store"
      }
    });
  }

  const session = await createAdminSession(env);

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OmniFlo Admin Login</title>
</head>
<body>
<p id="status">Completing secure login...</p>
<script>
const session = ${JSON.stringify(session)};
const targetOrigin = ${JSON.stringify(ADMIN_ORIGIN)};

if (window.opener) {
  window.opener.postMessage(
    {
      type: "omniflo:admin:success",
      token: session
    },
    targetOrigin
  );

  document.getElementById("status").textContent =
    "Login successful. You may close this window.";

  window.close();
} else {
  document.getElementById("status").textContent =
    "Please return to the OmniFlo admin dashboard.";
}
</script>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": clearCookie,
      "X-Content-Type-Options": "nosniff"
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // New OmniFlo admin login entry point.
    if (url.pathname === "/admin/auth") {
      return startAdminLogin(url, env);
    }

    // Existing Decap CMS login entry point.
    if (url.pathname === "/auth") {
      const result = getOAuthUrl(url, env);

      if (!result) {
        return new Response("Invalid provider", {
          status: 400
        });
      }

      return new Response(null, {
        status: 302,
        headers: {
          Location: result.authorizationUrl,
          "Cache-Control": "no-store"
        }
      });
    }

    // Shared callback: distinguish admin login from Decap CMS.
    if (url.pathname === "/callback") {
      const cookie = request.headers.get("Cookie") || "";

      if (/(?:^|;\s*)admin_oauth_state=/.test(cookie)) {
        try {
          return await finishAdminLogin(request, url, env);
        } catch {
          return new Response(
            "Admin login could not be completed.",
            {
              status: 500,
              headers: {
                "Cache-Control": "no-store",
                "Set-Cookie":
                  "admin_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/callback; Max-Age=0"
              }
            }
          );
        }
      }

      return exchangeCode(url, env);
    }

    return new Response(
      "OmniFlo CMS Authentication Worker is running.",
      {
        headers: {
          "Cache-Control": "no-store"
        }
      }
    );
  }
};
