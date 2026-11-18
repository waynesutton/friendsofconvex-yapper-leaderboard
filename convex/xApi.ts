// One X API client for every caller (board sync, imports, admin lookups,
// mention scans). Plain fetch, so it runs in the default Convex runtime.

import { isRecord, isSpendCapError, numberOrZero, stringOrNull } from "./xSyncParsing";

export const X_API_ORIGIN = "https://api.x.com";
// X accepts up to 100 ids or usernames per batched user lookup.
export const X_USER_BATCH_LIMIT = 100;
export const X_USER_FIELDS = "description,profile_image_url,public_metrics";
// A 429 whose window resets sooner than this is worth waiting out once.
const RATE_LIMIT_MAX_WAIT_MS = 90 * 1000;

export type XUser = {
  id: string;
  username: string;
  name: string;
  description: string | null;
  profileImageUrl: string | null;
  followerCount: number;
};

export function xErrorMessage(payload: unknown, fallback: string): string {
  if (!isRecord(payload)) return fallback;
  if (typeof payload.detail === "string") return payload.detail;
  if (typeof payload.title === "string") return payload.title;
  if (Array.isArray(payload.errors) && isRecord(payload.errors[0])) {
    const error = payload.errors[0];
    if (typeof error.detail === "string") return error.detail;
    if (typeof error.message === "string") return error.message;
    if (typeof error.title === "string") return error.title;
  }
  return fallback;
}

function rateLimitResetMs(response: Response): number | null {
  const reset = Number(response.headers.get("x-rate-limit-reset"));
  return Number.isFinite(reset) && reset > 0 ? reset * 1000 : null;
}

function rateLimitMessage(resetAt: number | null): string {
  if (resetAt === null) return "X rate limit reached.";
  const time = new Date(resetAt).toISOString().slice(11, 16);
  return `X rate limit reached. It resets at ${time} UTC.`;
}

// GET with the app bearer token. A spend cap 429 throws right away. A rate
// limit 429 waits once when the window resets within 90 seconds, otherwise
// throws an error that isRateLimitError recognizes so callers can halt.
export async function requestX(url: URL, token: string): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const payload: unknown = await response.json().catch(() => null);
    if (response.ok) return payload;
    const message = xErrorMessage(payload, `X API request failed (${response.status}).`);
    if (response.status !== 429 || isSpendCapError(message)) throw new Error(message);
    const resetAt = rateLimitResetMs(response);
    const waitMs = resetAt === null ? null : resetAt - Date.now() + 1000;
    if (attempt > 0 || waitMs === null || waitMs > RATE_LIMIT_MAX_WAIT_MS) {
      throw new Error(rateLimitMessage(resetAt));
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(waitMs, 0)));
  }
}

export function parseXUser(value: unknown): XUser | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.username !== "string" ||
    typeof value.name !== "string"
  ) {
    return null;
  }
  const metrics = isRecord(value.public_metrics) ? value.public_metrics : {};
  return {
    id: value.id,
    username: value.username,
    name: value.name,
    description: stringOrNull(value.description),
    profileImageUrl: stringOrNull(value.profile_image_url),
    followerCount: numberOrZero(metrics.followers_count),
  };
}

export type UserLookup = {
  users: Array<XUser>;
  // Per resource errors X returned alongside the users (suspended, not
  // found), keyed by the id or lowercase username that failed.
  errors: Map<string, string>;
};

function parseUserLookup(payload: unknown): UserLookup {
  const users: Array<XUser> = [];
  const errors = new Map<string, string>();
  if (!isRecord(payload)) return { users, errors };
  for (const value of Array.isArray(payload.data) ? payload.data : []) {
    const user = parseXUser(value);
    if (user) users.push(user);
  }
  for (const value of Array.isArray(payload.errors) ? payload.errors : []) {
    if (!isRecord(value) || typeof value.value !== "string") continue;
    const detail = typeof value.detail === "string" ? value.detail : "X account not found.";
    errors.set(value.value.toLowerCase(), detail);
  }
  return { users, errors };
}

// One request for up to 100 users by numeric id (`GET /2/users`) or by
// username (`GET /2/users/by`). Billing is per user returned either way;
// batching only saves rate limit budget.
export async function lookupUsers(
  token: string,
  by: "ids" | "usernames",
  values: Array<string>,
  userFields = X_USER_FIELDS,
): Promise<UserLookup> {
  if (values.length === 0) return { users: [], errors: new Map() };
  const url = new URL(by === "ids" ? "/2/users" : "/2/users/by", X_API_ORIGIN);
  url.searchParams.set(by, values.slice(0, X_USER_BATCH_LIMIT).join(","));
  url.searchParams.set("user.fields", userFields);
  return parseUserLookup(await requestX(url, token));
}
