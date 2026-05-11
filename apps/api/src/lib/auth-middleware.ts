/**
 * Gates /dashboard/* behind a valid session cookie. Logged-out requests get a
 * 303 redirect to /login with the original path stashed in ?next= so the
 * login handler can return the user there after sign-in.
 *
 * The middleware stashes the resolved BrokerageMembership on the context
 * under the "user" key so downstream handlers can read it without re-hitting
 * the DB. Phase 2 adds requireRole() on top.
 */

import type { Database } from "@whatsappos/db";
import type { Context, MiddlewareHandler } from "hono";
import type { BrokerageMembership } from "./auth";
import { getCurrentUser } from "./auth";

export interface DashboardAuthDeps {
  db: Database;
}

// Hono context augmentation so c.get("user") is typed across the app.
export type DashboardEnv = {
  Variables: {
    user: BrokerageMembership;
  };
};

export function dashboardAuth(deps: DashboardAuthDeps): MiddlewareHandler<DashboardEnv> {
  return async (c, next) => {
    const user = await getCurrentUser(c, deps.db);
    if (!user) {
      const path = new URL(c.req.url).pathname + (new URL(c.req.url).search || "");
      return c.redirect(`/login?next=${encodeURIComponent(path)}`, 303);
    }
    c.set("user", user);
    await next();
  };
}

export type Role = BrokerageMembership["role"];

/**
 * Restricts a route to one of the given roles. MUST be applied AFTER
 * dashboardAuth — relies on c.var.user being set. If the user's role
 * isn't in the allowed list, returns a 403 page (no redirect — the user
 * IS signed in, just lacks permission).
 *
 * Usage:
 *   route.get("/members", requireRole("admin"), handler);
 *   route.post("/listings/:id", requireRole("admin", "agent"), handler);
 */
export function requireRole(...allowed: Role[]): MiddlewareHandler<DashboardEnv> {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) {
      // Belt-and-braces: this should never trigger because dashboardAuth runs first.
      const path = new URL(c.req.url).pathname + (new URL(c.req.url).search || "");
      return c.redirect(`/login?next=${encodeURIComponent(path)}`, 303);
    }
    if (!allowed.includes(user.role)) {
      return c.html(forbiddenPage(user, allowed), 403);
    }
    await next();
  };
}

export function isAdmin(user: BrokerageMembership): boolean {
  return user.role === "admin";
}

export function isAgent(user: BrokerageMembership): boolean {
  return user.role === "agent";
}

export function isObserver(user: BrokerageMembership): boolean {
  return user.role === "observer";
}

/**
 * Pick which dashboard URL a user lands on after sign-in based on role.
 * Admins go to the overview; agents go to their personal view (built in
 * Phase 2c); observers go to overview (read-only is enforced per-route).
 */
export function homePathForRole(user: BrokerageMembership): string {
  const slug = encodeURIComponent(user.brokerageSlug);
  if (user.role === "agent") return `/dashboard/${slug}/me`;
  return `/dashboard/${slug}`;
}

function forbiddenPage(user: BrokerageMembership, allowed: Role[]): string {
  const home = homePathForRole(user);
  const roleLabel = user.role.charAt(0).toUpperCase() + user.role.slice(1);
  const allowedLabel = allowed
    .map((r) => r.charAt(0).toUpperCase() + r.slice(1))
    .join(" or ");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Not allowed — Autometa</title>
  <style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f7f5f0; color: #1f2a26; padding: 24px; }
    .card { width: 100%; max-width: 420px; background: #fff; border-radius: 14px;
      box-shadow: 0 6px 24px rgba(11, 74, 58, 0.08); padding: 32px 28px; }
    h1 { font-size: 22px; margin: 0 0 12px; letter-spacing: -0.01em; }
    p { font-size: 14px; line-height: 1.5; color: #3a4842; margin: 0 0 18px; }
    .brand { font-weight: 700; font-size: 13px; color: #0B4A3A; margin-bottom: 6px; letter-spacing: 0.04em; text-transform: uppercase; }
    a.btn { display: inline-block; padding: 9px 14px; background: #0B4A3A; color: #fff; text-decoration: none;
      border-radius: 8px; font-weight: 600; font-size: 14px; }
    a.btn:hover { background: #0e5c48; }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">Not allowed</div>
    <h1>This page is ${allowedLabel}-only.</h1>
    <p>Your role on <strong>${escapeHtml(user.brokerageName)}</strong> is <strong>${roleLabel}</strong>. Ask an admin if you need access.</p>
    <a class="btn" href="${home}">Back to my dashboard</a>
  </div>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
