/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Security (Workstream Z, 2026-11-07): nothing in this app uses next/image,
  // so the Image Optimization API (/_next/image) is pure attack surface - it
  // carries unauthenticated RCE advisories (GHSA-2xp9-vwfh-vxw4,
  // GHSA-2464-fhr4-w9xw) that have no 14.x fix. `unoptimized` makes Next
  // answer /_next/image with a 404. Pinned by scripts/test-next-security.ts.
  images: { unoptimized: true },
  experimental: {
    // @napi-rs/canvas is a native binary. Webpack cannot bundle a .node file,
    // and trying to fails the BUILD rather than the request - which is the
    // good outcome, but only if it is externalised here.
    serverComponentsExternalPackages: ["@napi-rs/canvas"],
    // The bundled ticket font is read from disk at render time, so it has to
    // be traced into the serverless function. Without this the font silently
    // fails to register and the header rasterizes with fallback glyphs.
    outputFileTracingIncludes: {
      "/api/print/epson": ["./assets/fonts/**"],
      // Emailed tickets are the Epson ticket drawn as a picture (2026-11-06),
      // rendered from any route that ingests or resends an order.
      "/api/**": ["./assets/fonts/**"],
    },
  },
  /**
   * The build this bundle came from, inlined into the client.
   *
   * Compared against what /api/version reports at RUNTIME - which is served
   * by the CURRENT deployment - so a tablet running yesterday's JavaScript
   * can notice that fact itself. Without it, a page that stays open for weeks
   * (which is what a kiosk is) keeps whatever it loaded until somebody
   * manually relaunches the app, and there is no reason anyone ever would.
   *
   * "dev" locally, where the two always agree and nothing reloads.
   */
  env: {
    NEXT_PUBLIC_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA || "dev",
  },
  async headers() {
    return [
      {
        // Every route, pages and API alike. No CSP or frame headers on purpose.
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
      {
        // The new-order clip (I4): fetched once per tablet boot and never
        // changes at a given path - a new recording gets a new filename.
        source: "/sounds/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      {
        // Service worker must be served from root with no-cache so updates are picked up
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
};

module.exports = nextConfig;
