// Standalone local OAuth callback server
// Run once to get your tokens, then set GENI_ACCESS_TOKEN / GENI_REFRESH_TOKEN.
//
// Usage:
//   node dist/oauth-helper.js
//   (or: npx tsx src/oauth-helper.ts)
//
// It will:
//   1. Print the authorization URL
//   2. Start a local server on the port and path of GENI_REDIRECT_URI (default 3000)
//   3. Wait for Geni to redirect back with the code
//   4. Exchange the code for tokens and print them
//
// Geni's firewall rejects redirect URIs containing "localhost". Use a hostname that
// resolves to 127.0.0.1 instead: any *.localtest.me name does so in public DNS, e.g.
//   GENI_REDIRECT_URI:  http://geni-mcp.localtest.me:3000/oauth/callback
// (or a made-up name mapped to 127.0.0.1 in your hosts file), and register exactly
// the same URI on your Geni app.

import { createServer } from "node:http";
import crypto from "node:crypto";
import { getOAuthConfig, buildAuthorizationUrl, exchangeCodeForTokens } from "./oauth.js";

async function main() {
  const config = getOAuthConfig();
  const redirect = new URL(config.redirectUri);
  const PORT = Number(redirect.port) || (redirect.protocol === "https:" ? 443 : 80);
  const CALLBACK_PATH = redirect.pathname;
  if (/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(redirect.hostname)) {
    console.warn(
      `Warning: GENI_REDIRECT_URI uses "${redirect.hostname}". Geni's firewall blocks localhost ` +
      `redirect URIs; use e.g. http://geni-mcp.localtest.me:3000/oauth/callback (resolves to 127.0.0.1).\n`
    );
  }
  // Random state ties the callback to this run, so a forged callback (login
  // CSRF from any web page hitting localhost:3000) can't inject someone
  // else's authorization code.
  const expectedState = crypto.randomBytes(24).toString("hex");
  const authUrl = buildAuthorizationUrl(config, expectedState);

  console.log("\n=== Geni OAuth Helper ===\n");
  console.log("1. Open this URL in your browser to authorize:\n");
  console.log(`   ${authUrl}\n`);
  console.log(`2. Waiting for callback on ${redirect.origin}${CALLBACK_PATH} (listening on 127.0.0.1 and [::1], port ${PORT}) ...\n`);

  await new Promise<void>((resolve, reject) => {
    const server = { close: (cb?: () => void) => closeAll(cb) };
    const handler = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      const url = new URL(req.url ?? "/", redirect.origin);

      if (!url.pathname.startsWith(CALLBACK_PATH)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }

      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      const state = url.searchParams.get("state");

      if (!state || !safeEqual(state, expectedState)) {
        res.writeHead(400, HTML_HEADERS);
        res.end("<h2>Invalid or missing state parameter</h2>");
        return; // keep waiting for the genuine callback
      }

      if (error) {
        res.writeHead(400, HTML_HEADERS);
        res.end(`<h2>Authorization failed: ${escapeHtml(error)}</h2>`);
        server.close();
        reject(new Error(`OAuth error: ${error}`));
        return;
      }

      if (!code) {
        res.writeHead(400, HTML_HEADERS);
        res.end("<h2>Missing code parameter</h2>");
        return;
      }

      try {
        const tokens = await exchangeCodeForTokens(config, code);

        res.writeHead(200, HTML_HEADERS);
        res.end(
          `<h2>✅ Authorization successful!</h2>` +
          `<p>You can close this window.</p>` +
          `<p>Tokens have been printed to your terminal.</p>`
        );

        console.log("✅ Authorization successful!\n");
        console.log("Add these to your environment (or .env file):\n");
        console.log(`GENI_ACCESS_TOKEN=${tokens.access_token}`);
        if (tokens.refresh_token) {
          console.log(`GENI_REFRESH_TOKEN=${tokens.refresh_token}`);
        }
        if (tokens.expires_in) {
          console.log(`\n(Token expires in ${tokens.expires_in} seconds)`);
        }
        console.log("\nOr for the MCP server claude_desktop_config.json / .claude/mcp.json:");
        console.log(JSON.stringify({
          env: {
            GENI_CLIENT_ID: config.clientId,
            GENI_CLIENT_SECRET: config.clientSecret,
            GENI_ACCESS_TOKEN: tokens.access_token,
            ...(tokens.refresh_token ? { GENI_REFRESH_TOKEN: tokens.refresh_token } : {}),
          }
        }, null, 2));

        server.close(() => resolve());
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(500, HTML_HEADERS);
        res.end(`<h2>Token exchange failed</h2><p>${escapeHtml(msg)}</p>`);
        server.close();
        reject(err);
      }
    };

    // Loopback only, on both IPv4 and IPv6: names like *.localtest.me resolve to
    // 127.0.0.1 and ::1, and the browser may try either.
    const servers = ["127.0.0.1", "::1"].map((host) => {
      const srv = createServer(handler);
      srv.on("error", (err: NodeJS.ErrnoException) => {
        if (host === "::1" && (err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT")) return; // no IPv6
        reject(err);
      });
      srv.listen(PORT, host);
      return srv;
    });
    function closeAll(cb?: () => void) {
      let left = servers.length;
      for (const srv of servers) srv.close(() => { if (--left === 0 && cb) cb(); });
      for (const srv of servers) srv.closeAllConnections?.();
    }
  });
}

const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
