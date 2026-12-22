import { createFileRoute } from "@tanstack/react-router";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
};

async function response() {
  try {
    const { loadPublicAnnouncement } = await import("@/lib/kaunta-public.server");
    const announcement = await loadPublicAnnouncement();
    return Response.json(announcement ? { ok: true, ...announcement } : { ok: false }, {
      headers: corsHeaders,
    });
  } catch {
    return Response.json({ ok: false }, { status: 502, headers: corsHeaders });
  }
}

export const Route = createFileRoute("/api/public/announcements")({
  server: {
    handlers: {
      GET: async () => response(),
      OPTIONS: async () => new Response(null, { status: 204, headers: corsHeaders }),
    },
  },
});
