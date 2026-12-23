# nextjs-zero-cost

FTD's zero-cost Next.js starter: App Router + TypeScript + Tailwind, WorkOS AuthKit
authentication, browser-compressed direct uploads via `ftd-sdk`, client-side
instant search and a single-build deploy workflow. **Nothing in this stack
scales into a paid plan when your traffic grows.**

> This template is intentionally **outside** the FTD pnpm workspace - `create-ftd-app`
> (`ftd-cli`) copies it into a standalone app with its own lockfile.

## Quickstart

```bash
# from the FTD repo:
node packages/cli/dist/ftd.js init my-app     # or: npx create-ftd-app my-app
cd my-app && npm install
cp .env.example .env.local                    # fill in the values below
npm run dev                                   # http://localhost:3000
```

## Environment variables

| Variable | Where it comes from |
| --- | --- |
| `WORKOS_API_KEY` | WorkOS dashboard (keep server-side; optional in PKCE keyless mode) |
| `WORKOS_CLIENT_ID` | WorkOS dashboard |
| `NEXT_PUBLIC_WORKOS_REDIRECT_URI` | e.g. `http://localhost:3000/callback` - must match the dashboard Redirects |
| `WORKOS_COOKIE_PASSWORD` | `openssl rand -base64 24` (>= 32 chars) |
| `NEXT_PUBLIC_FTD_HUB_URL` | your FTD hub URL (Cloudflare Workers deploy) |
| `NEXT_PUBLIC_FTD_APP_KEY` | scoped `ftd_app_...` key with `storage:write` (hub dashboard -> SDK & Keys) |
| `FTD_APP_KEY_EMAIL` | server-only app key with `email:send` for `/api/notify` |
| `FTD_EMAIL_FROM` | verified sender address for the email pool |

## What is inside

| Piece | How it stays free |
| --- | --- |
| `next.config.ts` | `images: { unoptimized: true }` + edge-cacheable `Cache-Control` headers - no host-side image optimizer, no egress metering |
| `middleware.ts` + `app/callback|signin|signout` | WorkOS AuthKit: 1,000,000 monthly active users free, PKCE, sealed sessions |
| `components/ZeroCostUploader.tsx` | compresses raster uploads to WebP in the browser (OffscreenCanvas) and PUTs the bytes **directly** to the storage pool - FTD never proxies them |
| `app/api/notify/route.ts` | transactional email through the hub's Resend -> Brevo -> Mailjet fallback pool |
| `components/InstantSearch.tsx` + `scripts/build-search-index.mjs` | instant fuzzy search over a static, edge-cached `search-index.json` - zero DB CPU, zero egress |
| `.github/workflows/ftd-deploy.yml` | exactly one build per push (build-minute burnout prevention) |

## A note on `ftd-sdk`

The SDK resolves from npm as `ftd-sdk@^0.1.0`. Until the package is published,
point it at your local checkout instead:

```bash
npm install --save ../path-to-ftd/packages/sdk
```
