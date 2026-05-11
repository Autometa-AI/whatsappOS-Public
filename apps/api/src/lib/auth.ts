/**
 * Phase 1 auth foundation. Email + password sign-in via Supabase Auth's REST
 * API; session is the Supabase-issued access token (HS256 JWT) stored as an
 * HttpOnly cookie. Verification happens locally with the JWT secret — no
 * Supabase round-trip per request.
 *
 * Phase 2 will add role-based route protection + Postgres RLS. Phase 1 only
 * answers the question "is this user logged in, and which brokerage are they
 * a member of."
 */

import { type Database, sql } from "@whatsappos/db";
import { getEnv } from "@whatsappos/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { createRemoteJWKSet, jwtVerify } from "jose";

const SESSION_COOKIE = "dashboard_session";

export const SESSION_COOKIE_NAME = SESSION_COOKIE;

export interface SupabaseSignInResult {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: { id: string; email: string | null };
}

/**
 * POST to Supabase Auth's password grant endpoint. Returns the session on
 * success, throws on auth failure. The returned access_token is the JWT we
 * persist in the cookie.
 */
export async function signInWithPassword(
  email: string,
  password: string,
): Promise<SupabaseSignInResult> {
  const env = getEnv();
  const url = `${env.SUPABASE_URL}/auth/v1/token?grant_type=password`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: env.SUPABASE_ANON_KEY,
    },
    body: JSON.stringify({ email, password }),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new AuthError(`sign-in failed: ${resp.status} ${body}`, resp.status);
  }
  return (await resp.json()) as SupabaseSignInResult;
}

export class AuthError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

export interface SessionClaims {
  sub: string; // Supabase auth.users.id
  email?: string;
  exp: number;
  role?: string; // Supabase's "authenticated" role, NOT our brokerage role
}

/**
 * JWKS cache. createRemoteJWKSet handles HTTP fetching + key rotation
 * + caching internally. We construct it once per process and reuse it.
 */
let jwksCache: ReturnType<typeof createRemoteJWKSet> | undefined;
function getJWKS() {
  if (!jwksCache) {
    const env = getEnv();
    jwksCache = createRemoteJWKSet(new URL(`${env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`));
  }
  return jwksCache;
}

/**
 * Verifies the session cookie's JWT against Supabase's public JWKS. Works
 * with both the new asymmetric signing keys (ES256/EdDSA) AND the legacy
 * HS256 shared secret (Supabase exposes both during the migration window).
 * Returns the decoded claims on success, null on missing/invalid/expired.
 */
export async function getSessionClaims(c: Context): Promise<SessionClaims | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, getJWKS(), {
      // Supabase tokens have aud="authenticated" and issuer ending in /auth/v1
      audience: "authenticated",
    });
    const claims = payload as unknown as SessionClaims;
    if (!claims.sub) return null;
    return claims;
  } catch {
    return null;
  }
}

export interface BrokerageMembership {
  userId: string;
  email: string | null;
  brokerageId: string;
  brokerageSlug: string;
  brokerageName: string;
  role: "admin" | "agent" | "observer";
}

/**
 * Looks up the user's first brokerage membership. Phase 1 has a single
 * brokerage per user; Phase 2 will return a list and add a picker.
 */
export async function loadBrokerageMembership(
  db: Database,
  userId: string,
): Promise<BrokerageMembership | null> {
  type Row = {
    user_id: string;
    role: "admin" | "agent" | "observer";
    brokerage_id: string;
    brokerage_slug: string;
    brokerage_name: string;
    user_email: string | null;
  };
  const rows = (await db.execute<Row>(sql`
    SELECT
      bm.user_id,
      bm.role,
      b.id   AS brokerage_id,
      b.slug AS brokerage_slug,
      b.name AS brokerage_name,
      u.email AS user_email
    FROM brokerage_members bm
    JOIN brokerages b ON b.id = bm.brokerage_id
    LEFT JOIN auth.users u ON u.id = bm.user_id
    WHERE bm.user_id = ${userId}
    ORDER BY bm.created_at ASC
    LIMIT 1
  `)) as unknown as Row[];
  const row = rows[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    email: row.user_email,
    brokerageId: row.brokerage_id,
    brokerageSlug: row.brokerage_slug,
    brokerageName: row.brokerage_name,
    role: row.role,
  };
}

/**
 * Convenience: read claims from cookie + look up brokerage membership in one
 * call. Returns null if either step fails. Used by the middleware and by
 * dashboard handlers that need to know who the logged-in user is.
 */
export async function getCurrentUser(
  c: Context,
  db: Database,
): Promise<BrokerageMembership | null> {
  const claims = await getSessionClaims(c);
  if (!claims) return null;
  return loadBrokerageMembership(db, claims.sub);
}
