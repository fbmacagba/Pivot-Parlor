import type { D1Database, KVNamespace, Queue } from "@cloudflare/workers-types";

export type Env = {
  DB: D1Database;
  KV: KVNamespace;
  /** The private audit bucket: read here only to check an evidence file exists. */
  AUDIT_ARCHIVE: R2Bucket;
  JWT_SECRET: string;
  STRIPE_SECRET_KEY: string;
  ENVIRONMENT: string;
  PLATFORM_URL: string;
  /** Public web (Pages) origin — deposit Checkout success/cancel URLs. */
  WEB_URL?: string;
  /** Reminder queue producer (pivot-parlor-reminders); consumer stays in the main worker. */
  QUEUE?: Queue;
  /** Resend key for booking confirmation emails (wrangler secret). */
  RESEND_API_KEY?: string;
  /** Signing secret of this worker's Stripe webhook endpoint (wrangler secret). */
  STRIPE_WEBHOOK_SECRET?: string;
  /** "true" on staging only: lets the end-to-end suite refund a made-up test
   *  deposit without calling Stripe (lib/e2e.ts). Never set in production. */
  E2E_FIXTURES?: string;
};

export interface JWTUser {
  sub: string;
  role: string;
  shop_id?: string;
  shop_slug?: string;
  exp: number;
}
