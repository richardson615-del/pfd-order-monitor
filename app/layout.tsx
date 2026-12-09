import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";
import ServiceWorkerRegister from "@/components/ServiceWorkerRegister";
import ZoomLock from "@/components/ZoomLock";

/**
 * The CRM's two faces (Nick, 2026-10-02: the tablet gets the CRM look).
 *
 * Geist for body text, Sora for headings, counts, order numbers and the
 * wordmark - the things somebody reads across a room. Same pair as
 * prs-crm src/app/layout.tsx.
 *
 * Both are self-hosted (app/fonts, OFL - licences beside them) and loaded
 * with next/font/local, never next/font/google. Geist: Next 14.2's Google
 * font list predates it, and the `geist` npm package would mean a package
 * change in a clone whose node_modules the lanes share. Sora: the Google
 * loader fetches Google's CSS at build time and broke CI on 2026-12-08
 * ("Cannot read properties of null (reading '1')" in its loader), so the
 * build no longer depends on fonts.googleapis.com. Sora files are the
 * Fontsource latin subset, weights 600 and 700. Both are served from our own
 * origin, so a cheap tablet on restaurant wifi never waits on a third-party
 * font host.
 *
 * --font-brand is kept as an alias of --font-heading (globals.css) so the
 * mark and every existing rule keep working.
 */
const sans = localFont({
  src: "./fonts/Geist-Variable.woff2",
  weight: "100 900",
  variable: "--font-sans",
  display: "swap",
});

const heading = localFont({
  src: [
    { path: "./fonts/Sora-SemiBold.woff2", weight: "600", style: "normal" },
    { path: "./fonts/Sora-Bold.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-heading",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Premium Orders",
  description: "Live order alerts for Premium restaurant partners",
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "Premium",
  },
  icons: {
    icon: "/icons/icon-192.png",
    apple: "/icons/icon-192.png",
  },
};

export const viewport: Viewport = {
  themeColor: "#f6f7fa",
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  minimumScale: 1,
  userScalable: false,
  // The keyboard (search, login) must not zoom the page either.
  interactiveWidget: "resizes-content",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={`${sans.variable} ${heading.variable}`}>
      <body>
        <ServiceWorkerRegister />
        <ZoomLock />
        {children}
      </body>
    </html>
  );
}
