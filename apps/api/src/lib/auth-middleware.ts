/**
 * Gates /dashboard/* behind a valid session cookie. Logged-out requests get a
 * 303 redirect to /login with the original path stashed in ?next= so the
 * login handler can return the user there after sign-in.
 *
 * The middleware stashes the resolved BrokerageMembership on the context
 * under the "user" key so downstream handlers can read it without re-hitting
 * the DB. Phase 2 will add role-based gates on top of this.
 */

import type { Database } from "@whatsappos/db";
import type { MiddlewareHandler } from "hono";
import { getCurrentUser } from "./auth";

export interface DashboardAuthDeps {
  db: Database;
}

export function dashboardAuth(deps: DashboardAuthDeps): MiddlewareHandler {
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
