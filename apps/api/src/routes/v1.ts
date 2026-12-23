import { Hono } from "hono";
import { emailRuntime } from "./email.js";
import { storageRuntime } from "./storage.js";

/**
 * Runtime API for @ftd/sdk (`/api/v1/*`).
 *
 * Auth: Admin key (all scopes) or a scoped App API key - see v1-auth.ts. This
 * is the only surface App keys can reach; admin routes reject them with 403.
 */
const v1 = new Hono();

v1.route("/storage", storageRuntime);
v1.route("/email", emailRuntime);

export default v1;
