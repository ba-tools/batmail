import { pwaManifest } from "@/lib/pwa-manifest";

export function GET() {
  return new Response(JSON.stringify(pwaManifest), {
    headers: {
      "Cache-Control": "public, max-age=3600",
      "Content-Type": "application/manifest+json",
    },
  });
}
