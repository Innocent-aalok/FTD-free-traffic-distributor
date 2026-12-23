# FTD — Free Traffic Distributor

**Self-hostable control plane + SDK + CLI that combines free-tier cloud providers without becoming a traffic bottleneck.**

Free tiers are generous per service — and useless one at a time. FTD chains them into one
production-grade stack: Cloudflare Pages in front, a storage pool behind a CDN, a fallback pool
for transactional email, and a watchdog that switches providers before a quota is exhausted.
It is strictly a **control plane**: visitor requests, file bytes and emails never pass through
FTD (the **Zero Proxy Loop**) — FTD only decides *who* serves them.

```
                        ┌──────────────────────────────────────────────────────┐
                        │  FTD Control Plane — one Cloudflare Worker + D1      │
  visitor ──DNS──▶ ─────┤  dashboard · watchdog cron · Auto-Shield · scanner   │
                        │  presigner · email pool · app keys                   │
                        └───────┬──────────────────────────────┬───────────────┘
            decisions & config only (never traffic bytes)
                                │                          │
      ┌─────────────────────────┘                          └──────────────────────┐
      ▼                                                                          ▼
 hosting failover (DNS CNAME switching)                    storage & email routing
 Cloudflare Pages #1 → Netlify → Vercel                    uploads: presigned URLs, browser → R2 / B2 / Cloudinary / Supabase (direct)
 health checks + quota thresholds decide                   emails: hub API → Resend → Brevo → Mailjet (direct)
```

- **Hosting failover** — Cloudflare DNS `CNAME` switching between Cloudflare Pages → Netlify → Vercel, driven by health probes and locally-tracked quotas.
- **Storage routing** — the hub presigns a short-lived `PUT` (R2/B2 via SigV4) or signed form (Cloudinary) / URL (Supabase); `ftd-sdk` uploads **directly** from the browser, compressing raster images to WebP first.
- **Email routing** — the hub's API sends through the first provider with daily quota left and fails over on `429`/`5xx`.
- **Keep-alive** — scheduled Supabase pings prevent free-tier inactivity pauses.

## The 13 free-tier villains & how FTD defeats them

| # | Trap | Free-tier wall | FTD's answer |
| --- | --- | --- | --- |
| 1 | Vercel Hobby ToS | Commercial use forbidden on the free plan | Commercial-safe badges; failover skips Vercel while "commercial-safe only" is on; the scanner warns on `x-vercel-id` |
| 2 | Vercel image optimizer | 1,000 optimizations/month, then images break | `images: { unoptimized: true }` (`ftd fix` patches it) + `ftd-sdk` WebP compression in the browser |
| 3 | Supabase Storage egress | 5 GB/month on hot-linked public assets | Bucket pool moves assets to zero-egress R2; scanner detects `*.supabase.co/storage/v1/object/public/` and generates a migration script |
| 4 | Supabase project pause | Free projects sleep after 7 days of inactivity | Keep-alive watchdog pings every 72 h (configurable) |
| 5 | Build-minute burnout | Multiple deploy pipelines burn CI minutes on every push | One single-build `ftd-deploy.yml` (CLI creates it; scanner flags extras) |
| 6 | Host bandwidth metering | 100 GB/month on Netlify/Vercel | Failover switches DNS to the next host when tracked usage crosses the threshold |
| 7 | B2 egress pricing | Serving downloads straight from B2 costs per GB | B2 as bucket #2 behind Cloudflare (Bandwidth Alliance = zero egress) |
| 8 | R2 Class A/B ops | 10 M writes / 1 M reads per month | Multi-bucket pool: at 85% of any limit the presigner auto-switches buckets |
| 9 | Email provider caps | Resend 100/day, Brevo 300/day, Mailjet 200/day | Ordered email pool; the router chains the three into 600/day with per-day counters and UTC resets |
| 10 | Provider outages / 429 | Any single free-tier SPOF | Health-checked DNS failover, email failover on `429`/`5xx`, every decision audited |
| 11 | Scrapers & hotlinking | Free bandwidth wasted by bots | Auto-Shield: Bot Fight Mode, Hotlink Protection, a Free-plan rate limiting rule |
| 12 | Origin egress on repeat visits | Every request hits the origin | Auto-Shield Edge Cache Rule for public GET routes |
| 13 | Search & dynamic features | DB CPU/egress per keystroke | Template ships client-side MiniSearch over a static, edge-cached index — zero DB cost |

## Repository layout

| Path | What |
| --- | --- |
| `apps/api` | Hono control plane on **Cloudflare Workers + D1 + Cron Triggers**; serves the dashboard build as static assets (single Worker deploy) |
| `apps/web` | React 19 + Vite + Tailwind CSS 4 dashboard (Overview, Storage Hub, Email Router, SDK & Keys, Site Scanner, Auto-Shield, DNS Failover, Keep-Alive & Watchdog) |
| `packages/shared` | Zod schemas, provider catalog, the scanner engine (shared by API, CLI and dashboard) |
| `packages/sdk` | `ftd-sdk`: runtime client (tsup, ESM + CJS + d.ts, zero dependencies) |
| `packages/cli` | `@openftd/cli`: `ftd` (init / scan / fix) and `create-ftd-app`, with octokit-powered Auto-PR |
| `templates/nextjs-zero-cost` | Standalone Next.js starter (AuthKit, SDK uploader, instant search); deliberately **outside** the pnpm workspace so `create-ftd-app` copies it cleanly |

## Deploy the control plane (Cloudflare Workers + D1)

```bash
pnpm install
pnpm build                                   # dashboard build lands in apps/api/public

# 1. create the D1 database and wire the id into apps/api/wrangler.jsonc
npx wrangler d1 create ftd-db

# 2. apply every migration (0000_* .. 0003_*)
npx wrangler d1 migrations apply ftd-db --remote

# 3. set the two secrets (32-byte base64 master key, 32-byte hex admin key)
openssl rand -base64 32   # -> FTD_MASTER_KEY (re-sealing required if rotated)
openssl rand -hex  32     # -> FTD_ADMIN_KEY
npx wrangler secret put FTD_MASTER_KEY
npx wrangler secret put FTD_ADMIN_KEY

# 4. deploy (static dashboard + API + */15 * * * * watchdog cron)
npx wrangler deploy
```

Open the Worker URL, sign in with `FTD_ADMIN_KEY`, then:

1. **Overview** → connect providers (Cloudflare Pages for Auto-Shield/failover; R2, B2, Cloudinary, Supabase Storage for the pool; Resend, Brevo, Mailjet for email).
2. **Storage Hub** → add buckets (R2 #1 — zero egress), set limits and thresholds, and apply the **Bucket CORS setup** snippet below.
3. **Email Router** → add the providers (free-tier daily limits are the defaults).
4. **SDK & Keys** → create a scoped `ftd_app_...` key for your app (shown once).
5. **Site Scanner** → scan your live site and/or repo and apply the checklist.

### Bucket CORS setup (required for browser uploads)

`ftd-sdk` PUTs bytes straight from the browser, so R2/B2 buckets need a CORS rule
(R2: bucket → Settings → CORS policy; B2: bucket → Settings → CORS rules) — replace the
origin with yours:

```json
[
  {
    "AllowedOrigins": ["https://your-site.example.com"],
    "AllowedMethods": ["GET", "HEAD", "PUT"],
    "AllowedHeaders": ["content-type", "content-length"],
    "ExposeHeaders": ["etag"],
    "MaxAgeSeconds": 3600
  }
]
```

## Quickstart: new project

```bash
# from the repo (or npm i -g @openftd/cli once published):
node packages/cli/dist/ftd.js init my-app      # or: npx create-ftd-app my-app
cd my-app && npm install
cp .env.example .env.local                     # WorkOS AuthKit + hub URL + scoped app keys
npm run dev
```

The template ships `images: { unoptimized: true }`, WorkOS AuthKit (1M MAU free) with
`/callback` `/signin` `/signout`, `<ZeroCostUploader />` (browser WebP + direct upload),
`/api/notify` (pooled email), `<InstantSearch />` (static client-side index) and the
single-build deploy workflow.

## Quickstart: existing project

```bash
node packages/cli/dist/ftd.js scan https://your-site.dev     # live traps (headers + HTML)
node packages/cli/dist/ftd.js scan ./my-repo                 # local repo check
node packages/cli/dist/ftd.js fix --local ./my-repo --dry-run
node packages/cli/dist/ftd.js fix --local ./my-repo          # patches next.config, adds the workflow + R2 migration script
GITHUB_TOKEN=... node packages/cli/dist/ftd.js fix --github owner/repo   # opens a PR with every fix
```

The dashboard's **Site Scanner** tab runs the same checks against a live URL and a GitHub
repo, keeps scan history and produces the Supabase-to-R2 migration script for download.

## Security model

- Provider credentials are sealed with **AES-256-GCM** (Web Crypto) before they touch D1; the API only ever returns `****` masks.
- One admin key (`X-Admin-Key` header) guards every admin route; digests are compared with `crypto.subtle.timingSafeEqual`.
- Apps never embed the admin key: scoped `ftd_app_...` App keys (SHA-256-hashed at rest, shown once) are what `ftd-sdk` uses. They work only on `/api/v1/*`; admin routes reject them with `403 APP_KEY_FORBIDDEN`.
- Every mutation is recorded in the `audit_log` table; GitHub tokens used by the scanner are never stored.

## Verifying a local install

```bash
pnpm turbo run typecheck && pnpm turbo run build && pnpm turbo run test
bash scripts/verify-slice4.sh        # wrangler dev + stand-ins: 45 live checks (scanner, CORS UI, CLI e2e)
bash scripts/ui-check-slice3.sh      # browser layout audit of all 8 dashboard tabs at 1280/375 px
```

(For the older slices: `scripts/verify-slice1.sh`, `verify-slice2.sh`, `verify-slice3.sh`.)

## Status

All four slices are complete: control plane (slice 1), Auto-Shield / DNS failover / watchdog /
keep-alive (slice 2), storage router + email router + app keys + `ftd-sdk` (slice 3), site
scanner + `@openftd/cli` + the zero-cost Next.js template (slice 4). **136 tests** run in CI
(85 API in workerd, 21 shared, 17 SDK, 13 CLI), plus **157 live checks** across the
verification scripts. Deploy it, connect your free tiers, and stop worrying about quotas.

## License

MIT
