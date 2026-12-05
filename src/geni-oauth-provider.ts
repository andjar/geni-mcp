// GeniOAuthProvider — MCP OAuth 2.0 Authorization Server backed by Geni OAuth.
//
// Flow:
//  1. Claude.ai → GET /authorize  (MCP auth router handles this, calls provider.authorize)
//  2. provider.authorize → stores PKCE/state, redirects to Geni's OAuth
//  3. Geni → GET /oauth/callback  (gcpFunction route, calls provider.handleGeniCallback)
//  4. handleGeniCallback → exchanges code with Geni, generates MCP code, redirects to Claude.ai
//  5. Claude.ai → POST /token  (MCP auth router handles this, SDK validates PKCE, calls provider.exchangeAuthorizationCode)
//  6. provider.exchangeAuthorizationCode → returns Geni tokens to Claude.ai
//  7. Claude.ai → POST /mcp with Bearer <geni_access_token>
//  8. provider.verifyAccessToken → verifies against Geni API
//
// All state (registered clients, pending auths, pending tokens) is persisted in
// Firestore so that Cloud Function cold starts don't lose data.

import crypto from "node:crypto";
import { Firestore } from "@google-cloud/firestore";
import type { Response } from "express";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { buildAuthorizationUrl, exchangeCodeForTokens, refreshAccessToken } from "./oauth.js";
import type { OAuthConfig } from "./oauth.js";

const GENI_API_BASE = "https://www.geni.com/api";

// TTL for pending authorization sessions (10 minutes)
const PENDING_TTL_MS = 10 * 60 * 1000;
// Authorization codes are short-lived (RFC 6749 §4.1.2 recommends ≤10 min).
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
// How long a successful Geni token check is trusted before re-verifying.
const TOKEN_VERIFY_CACHE_MS = 5 * 60 * 1000;
const TOKEN_VERIFY_CACHE_MAX = 1000;

// Identifiers we issue (client IDs, state, codes) are random UUIDs. Anything
// else is rejected before it is used as a Firestore document ID: a value with
// "/" in it would otherwise address a different (sub)document path.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

// Redirect URI granted to auto-registered stub clients (see getClient).
const AUTO_REGISTER_REDIRECT_URIS = ["https://claude.ai/api/mcp/auth_callback"];

const db = new Firestore({ ignoreUndefinedProperties: true });
const clientsColl = db.collection("mcp_clients");
const pendingAuthsColl = db.collection("mcp_pending_auths");
const pendingTokensColl = db.collection("mcp_pending_tokens");

interface PendingAuth {
  codeChallenge: string;
  redirectUri: string;
  state?: string;
  clientId: string;
  expiresAt: number;
}

interface PendingToken {
  geniTokens: OAuthTokens;
  codeChallenge: string;
  clientId: string;
  redirectUri: string;
  expiresAt: number;
}

export class GeniOAuthProvider implements OAuthServerProvider {
  // SDK validates PKCE locally using challengeForAuthorizationCode() — no need to forward code_verifier to Geni.
  readonly skipLocalPkceValidation = false;

  constructor(
    private readonly oauthConfig: OAuthConfig,
    private readonly serverUrl: string
  ) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: async (clientId: string) => {
        // Only IDs of the shape we issue can exist; never let arbitrary input
        // become a Firestore path.
        if (!isUuid(clientId)) return undefined;
        try {
          const doc = await clientsColl.doc(clientId).get();
          if (doc.exists) return doc.data() as OAuthClientInformationFull;

          // Claude may cache a client_id from a previous registration that was
          // lost. Auto-register it so the flow can proceed — but only with
          // Claude's fixed callback, never a loopback/wildcard redirect (the
          // SDK accepts any port for loopback URIs, so "http://localhost"
          // let any auto-registered client receive codes on any local port).
          console.warn("Unknown client_id, auto-registering stub client");
          const stub: OAuthClientInformationFull = {
            client_id: clientId,
            client_id_issued_at: Math.floor(Date.now() / 1000),
            redirect_uris: [...AUTO_REGISTER_REDIRECT_URIS],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
          };
          await clientsColl.doc(clientId).set(stub);
          return stub;
        } catch (err) {
          console.error("Firestore getClient error:", err);
          throw err;
        }
      },

      registerClient: async (
        client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">
      ): Promise<OAuthClientInformationFull> => {
        const full: OAuthClientInformationFull = {
          ...client,
          client_id: crypto.randomUUID(),
          client_id_issued_at: Math.floor(Date.now() / 1000),
        };
        try {
          await clientsColl.doc(full.client_id).set(full);
        } catch (err) {
          console.error("Firestore registerClient error:", err);
          throw err;
        }
        return full;
      },
    };
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ): Promise<void> {
    const geniState = crypto.randomUUID();
    const pending: PendingAuth = {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      state: params.state,
      expiresAt: Date.now() + PENDING_TTL_MS,
    };
    await pendingAuthsColl.doc(geniState).set(pending);

    const config = { ...this.oauthConfig, redirectUri: `${this.serverUrl}/oauth/callback` };
    res.redirect(buildAuthorizationUrl(config, geniState));
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string
  ): Promise<string> {
    if (!isUuid(code)) throw new InvalidGrantError("Invalid authorization code");
    const doc = await pendingTokensColl.doc(code).get();
    if (!doc.exists) throw new InvalidGrantError("Invalid or expired authorization code");
    const data = doc.data() as PendingToken;
    if (Date.now() > data.expiresAt || data.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return data.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    _resource?: URL
  ): Promise<OAuthTokens> {
    if (!isUuid(code)) throw new InvalidGrantError("Invalid authorization code");
    const ref = pendingTokensColl.doc(code);

    // Read-and-delete atomically so a code can be redeemed exactly once, even
    // under concurrent requests (the old get-then-delete allowed a race).
    const pending = await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (!doc.exists) return null;
      tx.delete(ref);
      return doc.data() as PendingToken;
    });

    if (!pending || Date.now() > pending.expiresAt) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    // The code must be redeemed by the client it was issued to…
    if (pending.clientId !== client.client_id) {
      throw new InvalidGrantError("Authorization code was not issued to this client");
    }
    // …and, if supplied, with the same redirect_uri (RFC 6749 §4.1.3).
    if (redirectUri !== undefined && redirectUri !== pending.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    return pending.geniTokens;
  }

  async exchangeRefreshToken(
    _client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    _resource?: URL
  ): Promise<OAuthTokens> {
    const raw = await refreshAccessToken(this.oauthConfig, refreshToken);
    return {
      access_token: raw.access_token,
      token_type: "Bearer",
      ...(raw.refresh_token && { refresh_token: raw.refresh_token }),
      ...(raw.expires_in !== undefined && { expires_in: raw.expires_in }),
    };
  }

  // Short-lived cache of verified tokens (keyed by SHA-256, never the raw token).
  private readonly verifiedTokens = new Map<string, { expiresAt: number; profileId?: string }>();

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const key = crypto.createHash("sha256").update(token).digest("hex");
    const now = Date.now();
    let entry = this.verifiedTokens.get(key);

    if (!entry || entry.expiresAt <= now) {
      // Send the token in a header, not the URL, so it is never logged.
      const res = await fetch(`${GENI_API_BASE}/profile`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      if (!res.ok) {
        this.verifiedTokens.delete(key);
        if (res.status === 401 || res.status === 403) {
          throw new InvalidTokenError("Invalid or expired access token");
        }
        throw new InvalidTokenError(`Token verification failed (${res.status})`);
      }
      const profile = (await res.json().catch(() => ({}))) as { id?: unknown };
      entry = {
        expiresAt: now + TOKEN_VERIFY_CACHE_MS,
        ...(typeof profile.id === "string" && { profileId: profile.id }),
      };
      if (this.verifiedTokens.size >= TOKEN_VERIFY_CACHE_MAX) {
        for (const [k, v] of this.verifiedTokens) if (v.expiresAt <= now) this.verifiedTokens.delete(k);
        if (this.verifiedTokens.size >= TOKEN_VERIFY_CACHE_MAX) this.verifiedTokens.clear();
      }
      this.verifiedTokens.set(key, entry);
    }

    return {
      token,
      clientId: "geni",
      scopes: ["basic"],
      // requireBearerAuth needs an expiry; treat the token as valid until the
      // next re-verification window.
      expiresAt: Math.floor(entry.expiresAt / 1000),
      ...(entry.profileId && { extra: { profileId: entry.profileId } }),
    };
  }

  /** Called from the /oauth/callback route after Geni redirects back. */
  async handleGeniCallback(
    code: string | undefined,
    error: string | undefined,
    geniState: string | undefined,
    res: Response
  ): Promise<void> {
    setHtmlSecurityHeaders(res);
    if (error) {
      res.status(400).send(`<h2>Authorization failed</h2><p>${escapeHtml(error.slice(0, 200))}</p>`);
      return;
    }
    if (!code || !isUuid(geniState)) {
      res.status(400).send("<h2>Missing or invalid code or state parameter</h2>");
      return;
    }

    // Consume the pending session atomically (single use).
    const authRef = pendingAuthsColl.doc(geniState);
    const pending = await db.runTransaction(async (tx) => {
      const doc = await tx.get(authRef);
      if (!doc.exists) return null;
      tx.delete(authRef);
      return doc.data() as PendingAuth;
    });
    if (!pending || Date.now() > pending.expiresAt) {
      res.status(400).send("<h2>Unknown or expired authorization session</h2>");
      return;
    }

    const config = { ...this.oauthConfig, redirectUri: `${this.serverUrl}/oauth/callback` };
    let geniTokens: OAuthTokens;
    try {
      const raw = await exchangeCodeForTokens(config, code);
      geniTokens = {
        access_token: raw.access_token,
        token_type: "Bearer",
        ...(raw.refresh_token && { refresh_token: raw.refresh_token }),
        ...(raw.expires_in !== undefined && { expires_in: raw.expires_in }),
      };
    } catch (err) {
      // Log details server-side; don't echo upstream error bodies to the browser.
      console.error("Geni token exchange failed:", err instanceof Error ? err.message : err);
      res.status(502).send("<h2>Token exchange with Geni failed</h2><p>Please try again.</p>");
      return;
    }

    const mcpCode = crypto.randomUUID();
    const pendingToken: PendingToken = {
      geniTokens,
      codeChallenge: pending.codeChallenge,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    };
    await pendingTokensColl.doc(mcpCode).set(pendingToken);

    const redirectUrl = new URL(pending.redirectUri);
    redirectUrl.searchParams.set("code", mcpCode);
    if (pending.state) redirectUrl.searchParams.set("state", pending.state);
    res.redirect(redirectUrl.toString());
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function setHtmlSecurityHeaders(res: Response): void {
  res.set({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });
}
