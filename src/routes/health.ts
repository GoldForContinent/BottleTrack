import { createFileRoute } from "@tanstack/react-router";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
};

export const Route = createFileRoute("/health")({
  server: {
    handlers: {
      GET: async () => Response.json({ ok: true, ts: Date.now() }, { headers }),
      OPTIONS: async () => new Response(null, { status: 204, headers }),
    },
  },
});
