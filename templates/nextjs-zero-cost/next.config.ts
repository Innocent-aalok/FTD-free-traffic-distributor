// Serve images exactly as uploaded - no host-side image optimizer, no
// per-image transformation metering. Pair with @ftd/sdk, which compresses to
// WebP in the browser before anything is uploaded.
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: { unoptimized: true },
  // Public pages are cacheable at the edge (free bandwidth on Cloudflare).
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, s-maxage=86400, stale-while-revalidate=600" },
        ],
      },
      {
        source: "/search-index.json",
        headers: [{ key: "Cache-Control", value: "public, max-age=300, s-maxage=86400" }],
      },
    ];
  },
};

export default nextConfig;
