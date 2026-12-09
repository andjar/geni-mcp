// Geni REST API client

import type {
  GeniProfile,
  GeniProfileUpdatePayload,
  GeniImmediateFamily,
  GeniRelationshipPathResponse,
  GeniUnion,
  GeniSearchResponse,
  GeniMergeCandidatesResponse,
  RelationshipType,
} from "./types.js";
import type { OAuthConfig, TokenStore } from "./oauth.js";
import { refreshAccessToken } from "./oauth.js";

const GENI_ORIGIN = "https://www.geni.com";
const GENI_API_BASE = `${GENI_ORIGIN}/api`;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 40;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000;
const DEFAULT_MAX_429_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 30_000;
const PROFILE_FIELDS = [
  "id",
  "guid",
  "name",
  "display_name",
  "first_name",
  "middle_name",
  "last_name",
  "maiden_name",
  "suffix",
  "gender",
  "is_alive",
  "public",
  "big_tree",
  "claimed",
  "master_profile",
  "url",
  "profile_url",
  "birth",
  "death",
  "burial",
  "baptism",
  "about_me",
  "unions",
  "nationalities",
  "photo_urls",
  "created_at",
  "updated_at",
  "manager",
].join(",");

export class GeniClient {
  // Coalesces concurrent refresh attempts so only one HTTP call is made.
  private refreshPromise: Promise<string> | null = null;
  // Earliest time the next request may go out, from Geni's rate headers.
  private blockedUntil = 0;
  // Serializes rate-limit accounting across concurrent requests.
  private rateLimitQueue: Promise<void> = Promise.resolve();
  private requestTimestamps: number[] = [];
  private readonly rateLimitMaxRequests = Number(
    process.env.GENI_RATE_LIMIT_MAX_REQUESTS ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS
  );
  private readonly rateLimitWindowMs = Number(
    process.env.GENI_RATE_LIMIT_WINDOW_MS ?? DEFAULT_RATE_LIMIT_WINDOW_MS
  );
  private readonly max429Retries = Number(
    process.env.GENI_MAX_429_RETRIES ?? DEFAULT_MAX_429_RETRIES
  );

  constructor(
    private readonly tokenStore: TokenStore,
    private readonly oauthConfig: OAuthConfig | null
  ) {}

  // ── Low-level HTTP ──────────────────────────────────────────────────────────

  private async getAccessToken(): Promise<string> {
    const token = this.tokenStore.getAccessToken();
    if (token) return token;

    // Coalesce concurrent callers onto a single refresh request.
    if (!this.refreshPromise) {
      this.refreshPromise = this.doRefresh().finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  private async doRefresh(): Promise<string> {
    const refreshToken = this.tokenStore.getRefreshToken();
    if (!refreshToken || !this.oauthConfig) {
      throw new Error(
        "No valid access token available. Run the OAuth flow first: " +
          "use the 'get_authorization_url' tool, visit the URL, then call 'exchange_code' with the returned code."
      );
    }

    const tokenResponse = await refreshAccessToken(
      this.oauthConfig,
      refreshToken
    );
    this.tokenStore.setTokens(
      tokenResponse.access_token,
      tokenResponse.refresh_token,
      tokenResponse.expires_in
    );
    return tokenResponse.access_token;
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    params?: Record<string, string>,
    body?: unknown
  ): Promise<T> {
    const token = await this.getAccessToken();
    const url = new URL(`${GENI_API_BASE}${path}`);
    // Defense in depth: never let a crafted path escape the /api/ prefix.
    if (url.origin !== GENI_ORIGIN || !url.pathname.startsWith("/api/")) {
      throw new Error("Refusing to call a non-API Geni URL");
    }
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, v);
      }
    }

    // Send the token in the Authorization header (as Geni recommends) rather
    // than the query string, so it never ends up in proxy or server logs.
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      // Geni's API accepts JSON or form data, but its server has been observed
      // to return 500 ("Geni will be right back") on JSON bodies containing
      // long text with newlines (e.g. about_me). Form-encoded payloads — which
      // match every example in the Geni docs — are reliable, so we use those.
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      init.body = encodeFormBody(body);
    }

    for (let attempt = 0; ; attempt++) {
      await this.acquireRateLimitSlot();
      const wait = this.blockedUntil - Date.now();
      if (wait > 0) await sleep(Math.min(wait, MAX_RETRY_WAIT_MS));
      const res = await fetch(url.toString(), init);
      // Geni reports its own budget: X-API-Rate-Remaining requests left in X-API-Rate-Window
      // seconds. When it is spent, hold the next request until the window has passed.
      const windowMs = Number(res.headers.get("x-api-rate-window")) * 1000 || 0;
      const remaining = res.headers.get("x-api-rate-remaining");
      if (remaining !== null && Number(remaining) <= 0 && windowMs > 0) {
        this.blockedUntil = Date.now() + Math.min(windowMs, MAX_RETRY_WAIT_MS);
      }

      if (res.status === 429 && attempt < this.max429Retries) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
        // Cap server-supplied Retry-After so a hostile/buggy value can't hang the request.
        const waitMs = Math.min(retryAfterMs ?? (windowMs || computeBackoffMs(attempt)), MAX_RETRY_WAIT_MS);
        await sleep(waitMs);
        continue;
      }

      if (!res.ok) {
        const text = await res.text();
        let detail: string;
        try {
          const json = JSON.parse(text) as { error?: unknown; message?: unknown };
          const e = json.error ?? json.message;
          detail = typeof e === "string" ? e : typeof e === "object" && e ? JSON.stringify(e) : text;
        } catch {
          detail = text;
        }
        throw new Error(`Geni API error ${res.status}: ${detail.slice(0, 500)}`);
      }

      return res.json() as Promise<T>;
    }
  }

  private async acquireRateLimitSlot(): Promise<void> {
    if (this.rateLimitMaxRequests <= 0 || this.rateLimitWindowMs <= 0) return;

    let releaseQueue: (() => void) | undefined;
    const nextQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    const prevQueue = this.rateLimitQueue;
    this.rateLimitQueue = prevQueue.then(() => nextQueue);

    await prevQueue;
    try {
      while (true) {
        const now = Date.now();
        this.requestTimestamps = this.requestTimestamps.filter(
          (ts) => now - ts < this.rateLimitWindowMs
        );

        if (this.requestTimestamps.length < this.rateLimitMaxRequests) {
          this.requestTimestamps.push(now);
          return;
        }

        const earliest = this.requestTimestamps[0] ?? now;
        const waitMs = Math.max(
          1,
          this.rateLimitWindowMs - (now - earliest) + 1
        );
        await sleep(waitMs);
      }
    } finally {
      releaseQueue?.();
    }
  }

  // ── Profile endpoints ───────────────────────────────────────────────────────

  /** Get the authenticated user's own profile. */
  async getMyProfile(): Promise<GeniProfile> {
    return this.request<GeniProfile>("GET", "/profile");
  }

  /** Get a profile by ID (e.g. "profile-123456789" or just "123456789"). */
  async getProfile(profileId: string): Promise<GeniProfile> {
    const id = normalizeProfileId(profileId);
    return this.request<GeniProfile>("GET", `/${id}`, {
      fields: PROFILE_FIELDS,
    });
  }

  /** Update fields on a profile you manage. */
  async updateProfile(
    profileId: string,
    updates: GeniProfileUpdatePayload
  ): Promise<GeniProfile> {
    const id = normalizeProfileId(profileId);
    return this.request<GeniProfile>("POST", `/${id}/update`, undefined, updates);
  }

  /** Create a new profile. */
  async createProfile(
    data: GeniProfileUpdatePayload & { first_name: string }
  ): Promise<GeniProfile> {
    return this.request<GeniProfile>("POST", "/profile/add", undefined, data);
  }

  // ── Documents (sources) ─────────────────────────────────────────────────────

  /** Create a document, e.g. a web-page source with source_url. */
  async addDocument(data: {
    title: string;
    description?: string;
    source_url?: string;
    text?: string;
    labels?: string;
    date?: { year?: number; month?: number; day?: number };
    file?: string; // base64
    file_name?: string;
    content_type?: string;
  }): Promise<{ id: string; title?: string; url?: string; source_url?: string; tags?: string[] }> {
    return this.request("POST", "/document/add", undefined, data);
  }

  /** Tag a profile in a document, so the document shows as a source on the profile. */
  async tagDocument(documentId: string, profileId: string): Promise<{ id?: string; tags?: string[] }> {
    const doc = normalizeId(documentId, "document");
    // Geni answers OK to a tag with a Big Tree id (g6000...) but does not store it: tags need the
    // profile's own id (profile-86249130), so look it up first.
    let prof = normalizeProfileId(profileId);
    if (/^profile-g/i.test(prof)) {
      const p = await this.getProfile(prof);
      if (!p.id) throw new Error(`No profile id for ${profileId}`);
      prof = normalizeProfileId(String(p.id));
    }
    return this.request("POST", `/${doc}/tag/${prof}`, undefined, {});
  }

  /** Documents a profile is tagged in. */
  async getProfileDocuments(profileId: string): Promise<{ results?: Array<{ id: string; title?: string; source_url?: string }> }> {
    const id = normalizeProfileId(profileId);
    return this.request("GET", `/${id}/documents`);
  }

  // ── Family endpoints ────────────────────────────────────────────────────────

  /** Get parents, siblings, spouses, and children of a profile. */
  async getImmediateFamily(profileId: string): Promise<GeniImmediateFamily> {
    const id = normalizeProfileId(profileId);
    return this.request<GeniImmediateFamily>(
      "GET",
      `/${id}/immediate-family`
    );
  }

  /** Get the relationship path between two profiles. */
  async getRelationshipPath(
    fromProfileId: string,
    toProfileId: string
  ): Promise<GeniRelationshipPathResponse> {
    const from = normalizeProfileId(fromProfileId);
    const to = normalizeProfileId(toProfileId);
    return this.request<GeniRelationshipPathResponse>(
      "GET",
      `/${from}/path-to/${to}`
    );
  }

  /** Get a union (couple + children) by union ID. */
  async getUnion(unionId: string): Promise<GeniUnion> {
    const id = normalizeUnionId(unionId);
    return this.request<GeniUnion>("GET", `/${id}`);
  }

  /** Add a relationship to a profile. */
  async addRelation(
    profileId: string,
    relationship: RelationshipType,
    newPersonData: GeniProfileUpdatePayload & { first_name: string }
  ): Promise<GeniProfile> {
    const id = normalizeProfileId(profileId);
    const endpoint = relationshipEndpoint(relationship);
    return this.request<GeniProfile>(
      "POST",
      `/${id}/${endpoint}`,
      undefined,
      newPersonData
    );
  }

  // ── Search ──────────────────────────────────────────────────────────────────

  /**
   * Search profiles by name and optional filters.
   * @param name       Name to search for
   * @param options    Additional search filters
   */
  async searchProfiles(
    name: string,
    options?: {
      birthYear?: number;
      deathYear?: number;
      birthLocation?: string;
      page?: number;
    }
  ): Promise<GeniSearchResponse> {
    const params: Record<string, string> = { names: name };
    if (options?.birthYear) params["birth_year"] = String(options.birthYear);
    if (options?.deathYear) params["death_year"] = String(options.deathYear);
    if (options?.birthLocation) params["birth_location"] = options.birthLocation;
    if (options?.page) params["page"] = String(options.page);

    return this.request<GeniSearchResponse>("GET", "/profile/search", params);
  }

  // ── Merge ───────────────────────────────────────────────────────────────────

  /** Get suggested duplicate profiles (merge candidates) for a profile. */
  async getMergeCandidates(
    profileId: string
  ): Promise<GeniMergeCandidatesResponse> {
    const id = normalizeProfileId(profileId);
    return this.request<GeniMergeCandidatesResponse>(
      "GET",
      `/${id}/merge-candidates`
    );
  }

  /**
   * Merge two profiles. The base profile survives; the duplicate is merged in.
   * Requires the 'collaborate' OAuth scope.
   */
  async mergeProfiles(
    baseProfileId: string,
    duplicateProfileId: string
  ): Promise<GeniProfile> {
    const base = normalizeProfileId(baseProfileId);
    const dup = normalizeProfileId(duplicateProfileId);
    return this.request<GeniProfile>("POST", `/${base}/merge/${dup}`);
  }

  // ── User ────────────────────────────────────────────────────────────────────

  /** Get the authenticated user's account information. */
  async getUser(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "/user");
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

// Geni IDs are alphanumeric (e.g. "123456789", "g123", "G6000000001234567").
// Anything else — slashes, dots, "?", "#", "%" — could rewrite the API path or
// inject query parameters (e.g. "123/../../user" or "123?fields=…"), so reject it.
const ID_BODY_RE = /^[A-Za-z0-9]{1,40}$/;

/** Normalize an entity ID to the "prefix-XXXX" form, rejecting unsafe input. */
export function normalizeId(id: string, prefix: string): string {
  if (typeof id !== "string") throw new Error(`Invalid ${prefix} ID`);
  const fullPrefix = `${prefix}-`;
  const trimmed = id.trim();
  const body = trimmed.startsWith(fullPrefix)
    ? trimmed.slice(fullPrefix.length)
    : trimmed;
  if (!ID_BODY_RE.test(body)) {
    throw new Error(
      `Invalid ${prefix} ID "${trimmed.slice(0, 60)}": expected "${fullPrefix}<digits>" or a Big Tree ID like "G6000000001234567"`
    );
  }
  return `${fullPrefix}${body}`;
}

/**
 * Normalize various profile ID formats to the "profile-XXXX" form.
 * Accepts: "profile-123", "123", "g123", "profile-G6000000001234567"
 */
function normalizeProfileId(id: string): string {
  return normalizeId(id, "profile");
}

function normalizeUnionId(id: string): string {
  return normalizeId(id, "union");
}

function relationshipEndpoint(rel: RelationshipType): string {
  switch (rel) {
    case "parent":
      return "add-parent";
    case "child":
      return "add-child";
    case "sibling":
      return "add-sibling";
    case "half_sibling":
      return "add-sibling"; // Geni uses the same endpoint; pass relationship type in body
    case "spouse":
      return "add-partner";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(retryAfterHeader: string | null): number | null {
  if (!retryAfterHeader) return null;

  const seconds = Number(retryAfterHeader);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }

  const retryAt = Date.parse(retryAfterHeader);
  if (Number.isNaN(retryAt)) return null;

  return Math.max(0, retryAt - Date.now());
}

function computeBackoffMs(attempt: number): number {
  const base = Math.min(20_000, 5000 * 2 ** attempt);
  const jitter = Math.floor(Math.random() * 200);
  return base + jitter;
}

/**
 * Encode an object as application/x-www-form-urlencoded, expanding nested
 * objects to bracketed keys (e.g. `birth[date][year]=1900`) and arrays to
 * indexed keys (e.g. `nationalities[0]=French`). Matches Geni's documented
 * form-data conventions (e.g. `names[de][last_name]=Smith`).
 */
function encodeFormBody(body: unknown): string {
  const params = new URLSearchParams();
  appendFormFields(params, "", body);
  return params.toString();
}

function appendFormFields(
  params: URLSearchParams,
  prefix: string,
  value: unknown
): void {
  if (value === undefined || value === null) return;

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      appendFormFields(params, `${prefix}[${index}]`, item);
    });
    return;
  }

  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const key = prefix ? `${prefix}[${k}]` : k;
      appendFormFields(params, key, v);
    }
    return;
  }

  if (!prefix) return; // skip primitive at root
  params.append(prefix, String(value));
}
