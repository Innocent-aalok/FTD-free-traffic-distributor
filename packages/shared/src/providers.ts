/**
 * The FTD provider catalog.
 *
 * Two properties drive every routing decision in the control plane:
 * - `category`   what the provider is used for (hosting / storage / email / database).
 * - `tier`       whether the free tier may serve **commercial** sites. Providers whose
 *                terms forbid commercial use are still listed (self-hosters decide for
 *                themselves) but never receive routing priority and are badged in the UI.
 *
 * `fields` describes the credential form in the dashboard: what the control plane
 * stores, encrypted at rest, for each provider.
 */

export type ProviderCategory = "hosting" | "storage" | "email" | "database";

export type ProviderId =
  // hosting
  | "cloudflare_pages"
  | "vercel"
  | "netlify"
  // storage
  | "cloudflare_r2"
  | "backblaze_b2"
  | "cloudinary"
  | "supabase_storage"
  // email
  | "resend"
  | "brevo"
  | "mailjet"
  // database
  | "supabase_db";

export interface ProviderFieldSpec {
  /** form field name; also the key inside the encrypted credential blob */
  name: string;
  /** human label shown in the dashboard form */
  label: string;
  placeholder?: string;
  /** masked display, e.g. account_id -> `****f2ee` */
  secret: boolean;
  /** the user may leave this field empty (e.g. the Vercel team id) */
  optional?: boolean;
}

export interface ProviderSpec {
  id: ProviderId;
  label: string;
  category: ProviderCategory;
  tier: "commercial_safe" | "non_commercial";
  /** free-tier quota shown in the UI; sourced from public pricing pages */
  freeTierSummary: string;
  /**
   * Operational caveat of the free tier that the dashboard surfaces next to the
   * commercial-safe badge (e.g. Supabase's 7-day inactivity auto-pause).
   */
  warning?: string;
  fields: ProviderFieldSpec[];
}

/** Supabase Free plan: commercially usable, but idle projects are paused. */
const SUPABASE_AUTOPAUSE_WARNING =
  "Free projects are paused after 7 days of low activity. Register a keep-alive ping to keep the project awake.";

export const PROVIDERS: readonly ProviderSpec[] = [
  {
    id: "cloudflare_pages",
    label: "Cloudflare Pages",
    category: "hosting",
    tier: "commercial_safe",
    freeTierSummary: "Unlimited bandwidth & requests, 500 builds/month, 100 custom domains",
    fields: [
      { name: "account_id", label: "Account ID", placeholder: "32-char hex account id", secret: true },
      {
        name: "api_token",
        label: "API Token",
        placeholder: "Token with Pages:Read and Zone DNS / Zone Settings:Edit",
        secret: true,
      },
    ],
  },
  {
    id: "vercel",
    label: "Vercel",
    category: "hosting",
    // Vercel Hobby is restricted to personal, non-commercial use.
    tier: "non_commercial",
    freeTierSummary: "100 GB bandwidth/month, 6000 build minutes; Hobby plan is for personal, non-commercial use",
    fields: [
      { name: "access_token", label: "Access Token", placeholder: "Personal access token", secret: true },
      { name: "team_id", label: "Team ID (optional)", placeholder: "team_xxx", secret: false, optional: true },
    ],
  },
  {
    id: "netlify",
    label: "Netlify",
    category: "hosting",
    tier: "commercial_safe",
    freeTierSummary: "100 GB bandwidth/month, 300 build minutes; commercial use allowed on free tier",
    fields: [
      { name: "access_token", label: "Access Token", placeholder: "Personal access token", secret: true },
    ],
  },
  {
    id: "cloudflare_r2",
    label: "Cloudflare R2",
    category: "storage",
    tier: "commercial_safe",
    freeTierSummary: "10 GB storage, 10 M Class A ops, 1 M Class B ops, zero egress",
    fields: [
      { name: "account_id", label: "Account ID", placeholder: "32-char hex account id", secret: true },
      { name: "access_key_id", label: "Access Key ID", placeholder: "R2 S3-compatible key id", secret: true },
      { name: "secret_access_key", label: "Secret Access Key", placeholder: "R2 S3-compatible secret", secret: true },
      { name: "bucket", label: "Bucket name", placeholder: "my-bucket", secret: false },
    ],
  },
  {
    id: "backblaze_b2",
    label: "Backblaze B2",
    category: "storage",
    tier: "commercial_safe",
    freeTierSummary: "10 GB storage, 1 GB/day egress, free egress via Cloudflare Bandwidth Alliance",
    fields: [
      { name: "key_id", label: "Application Key ID", placeholder: "keyId", secret: true },
      { name: "application_key", label: "Application Key", placeholder: "appKey", secret: true },
      { name: "bucket", label: "Bucket name", placeholder: "my-bucket", secret: false },
    ],
  },
  {
    id: "cloudinary",
    label: "Cloudinary",
    category: "storage",
    tier: "commercial_safe",
    freeTierSummary: "25 GB storage, 25 GB bandwidth (credits/month); free tier for non-commercial only",
    fields: [
      { name: "cloud_name", label: "Cloud Name", placeholder: "my-cloud", secret: false },
      { name: "api_key", label: "API Key", placeholder: "123456789", secret: true },
      { name: "api_secret", label: "API Secret", placeholder: "API secret", secret: true },
    ],
  },
  {
    id: "supabase_storage",
    label: "Supabase Storage",
    category: "storage",
    // Supabase Free allows commercial use; the caveat is the inactivity auto-pause.
    tier: "commercial_safe",
    freeTierSummary: "1 GB storage, 2 GB egress (two active projects); commercial use allowed",
    warning: SUPABASE_AUTOPAUSE_WARNING,
    fields: [
      { name: "url", label: "Project URL", placeholder: "https://xxx.supabase.co", secret: false },
      { name: "service_role_key", label: "Service Role Key", placeholder: "sb_secret_...", secret: true },
      { name: "bucket", label: "Bucket name", placeholder: "uploads", secret: false },
    ],
  },
  {
    id: "resend",
    label: "Resend",
    category: "email",
    tier: "commercial_safe",
    freeTierSummary: "3000 emails/month, 100 emails/day; commercial use allowed",
    fields: [
      { name: "api_key", label: "API Key", placeholder: "re_...", secret: true },
    ],
  },
  {
    id: "brevo",
    label: "Brevo",
    category: "email",
    tier: "commercial_safe",
    freeTierSummary: "300 emails/day, unlimited contacts; commercial use allowed",
    fields: [
      { name: "api_key", label: "API Key", placeholder: "xkeysib-...", secret: true },
    ],
  },
  {
    id: "mailjet",
    label: "Mailjet",
    category: "email",
    tier: "commercial_safe",
    freeTierSummary: "200 emails/day, 6000 emails/month; commercial use allowed",
    fields: [
      { name: "api_key", label: "API Key", placeholder: "public key", secret: true },
      { name: "secret_key", label: "Secret Key", placeholder: "private key", secret: true },
    ],
  },
  {
    id: "supabase_db",
    label: "Supabase Database",
    category: "database",
    // Supabase Free allows commercial use; the caveat is the inactivity auto-pause.
    tier: "commercial_safe",
    freeTierSummary: "500 MB database, two active projects; commercial use allowed",
    warning: SUPABASE_AUTOPAUSE_WARNING,
    fields: [
      { name: "url", label: "Project URL", placeholder: "https://xxx.supabase.co", secret: false },
      { name: "service_role_key", label: "Service Role Key", placeholder: "sb_secret_...", secret: true },
    ],
  },
] as const;

export const providerCatalog = PROVIDERS;

export function getProviderSpec(id: ProviderId): ProviderSpec | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function providersByCategory(category: ProviderCategory): ProviderSpec[] {
  return PROVIDERS.filter((p) => p.category === category);
}

export const CATEGORY_LABELS: Record<ProviderCategory, string> = {
  hosting: "Hosting",
  storage: "Storage",
  email: "Email",
  database: "Database",
};
