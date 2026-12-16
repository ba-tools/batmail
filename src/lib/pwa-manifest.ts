import type { MetadataRoute } from "next";

export const pwaManifest = {
  // A stable identity, so an install survives a change of start page.
  id: "/",
  name: "Batmail",
  short_name: "Batmail",
  description: "One mailbox for every address on every domain you own.",
  start_url: "/",
  scope: "/",
  lang: "en",
  dir: "auto",
  display: "standalone",
  display_override: ["window-controls-overlay", "standalone"],
  background_color: "#f6f6f3",
  theme_color: "#f6f6f3",
  categories: ["productivity", "utilities"],
  shortcuts: [
    {
      name: "Inbox",
      short_name: "Inbox",
      url: "/",
      icons: [{ src: "/icon-192.png", sizes: "192x192" }],
    },
    {
      name: "New message",
      short_name: "Write",
      url: "/compose",
      icons: [{ src: "/icon-192.png", sizes: "192x192" }],
    },
    {
      name: "Search mail",
      short_name: "Search",
      url: "/?focus=search",
      icons: [{ src: "/icon-192.png", sizes: "192x192" }],
    },
  ],
  // "any" icons keep their rounded corners (macOS, Windows, browsers);
  // maskable ones fill the square so Android can cut its own shape.
  icons: [
    {
      src: "/icon-192.png",
      sizes: "192x192",
      type: "image/png",
      purpose: "any",
    },
    {
      src: "/icon-512.png",
      sizes: "512x512",
      type: "image/png",
      purpose: "any",
    },
    {
      src: "/icon-maskable-192.png",
      sizes: "192x192",
      type: "image/png",
      purpose: "maskable",
    },
    {
      src: "/icon-maskable-512.png",
      sizes: "512x512",
      type: "image/png",
      purpose: "maskable",
    },
  ],
} satisfies MetadataRoute.Manifest;
