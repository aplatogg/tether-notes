import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { ServiceWorkerRegistration } from "@/components/pwa/service-worker-registration";
import { ThemeSync } from "@/components/pwa/theme-sync";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/400-italic.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/600-italic.css";
import "@fontsource/ibm-plex-sans/700.css";
import "./globals.css";
import "./highlights.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://tethernotes.me"),
  title: {
    default: "Tether Notes — Local-First Notes & Team Workspaces",
    template: "%s | Tether Notes",
  },
  description:
    "Local-first notes and collaborative workspaces built for speed, offline reliability, and defense-in-depth privacy across web and desktop.",
  applicationName: "Tether Notes",
  openGraph: {
    title: "Tether Notes — Local-First Notes & Team Workspaces",
    description:
      "Write offline in local storage, synchronize across devices with Cloudflare D1, and protect private notes with end-to-end PIN encryption.",
    url: "https://tethernotes.me",
    siteName: "Tether Notes",
    type: "website",
  },
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "Tether Notes",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#d8e1e5" },
    { media: "(prefers-color-scheme: dark)", color: "#0d1316" },
  ],
};

export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  // A nonce-based CSP is injected per request by src/proxy.ts, and Next can only
  // stamp the nonce on scripts during server rendering. Awaiting connection()
  // opts the web build into per-request rendering; the Tauri build is a static
  // export with no request, so it keeps prerendering and the static CSP from
  // tauri.conf.json.
  if (process.env.TAURI_BUILD !== "1") {
    await connection();
  }

  return (
    <html lang="en">
      <body>
        <ThemeSync />
        <ServiceWorkerRegistration />
        {children}
      </body>
    </html>
  );
}
