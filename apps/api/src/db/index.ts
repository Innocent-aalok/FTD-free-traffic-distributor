import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema.js";

export type Env = {
  DB: D1Database;
  FTD_MASTER_KEY: string;
  FTD_ADMIN_KEY: string;
  FTD_API_BASE?: string;
  /** Optional base-URL overrides for the email adapters (live verification against a local stand-in). */
  FTD_EMAIL_RESEND_URL?: string;
  FTD_EMAIL_BREVO_URL?: string;
  FTD_EMAIL_MAILJET_URL?: string;
  /** Optional GitHub API base override for the scanner (live verification against a local stand-in). */
  FTD_SCANNER_GITHUB_URL?: string;
  TEST_MIGRATIONS?: unknown;
};

export type AppBindings = Env;

export function createDb(env: Env) {
  return drizzle(env.DB, { schema });
}

export type Db = ReturnType<typeof createDb>;

export { schema };
