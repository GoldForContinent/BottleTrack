import { createFileRoute } from "@tanstack/react-router";

type CallbackItem = { Name?: unknown; Value?: unknown };
type CallbackBody = {
  Body?: {
    stkCallback?: {
      CheckoutRequestID?: unknown;
      ResultCode?: unknown;
      CallbackMetadata?: { Item?: CallbackItem[] };
    };
  };
};

function reply(body: Record<string, unknown>, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function kenyaTimestamp() {
  return new Date(Date.now() + 3 * 60 * 60 * 1000)
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 14);
}

async function verifiedDarajaResult(checkoutId: string, resultCode: number) {
  const consumerKey = process.env["MPESA_CONSUMER_KEY"];
  const consumerSecret = process.env["MPESA_CONSUMER_SECRET"];
  const till = process.env["MPESA_TILL"];
  const passphrase = process.env["MPESA_PASSPHRASE"];
  if (!consumerKey || !consumerSecret || !till || !passphrase) return false;

  const base =
    process.env["MPESA_ENV"] === "production"
      ? "https://api.safaricom.co.ke"
      : "https://sandbox.safaricom.co.ke";
  const tokenResponse = await fetch(`${base}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${btoa(`${consumerKey}:${consumerSecret}`)}` },
  });
  if (!tokenResponse.ok) return false;
  const tokenBody = (await tokenResponse.json()) as { access_token?: string };
  if (!tokenBody.access_token) return false;

  const timestamp = kenyaTimestamp();
  const password = btoa(`${till}${passphrase}${timestamp}`);
  const queryResponse = await fetch(`${base}/mpesa/stkpushquery/v1/query`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokenBody.access_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      BusinessShortCode: till,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutId,
    }),
  });
  if (!queryResponse.ok) return false;
  const queryBody = (await queryResponse.json()) as {
    ResponseCode?: string;
    ResultCode?: string | number;
  };
  return (
    String(queryBody.ResponseCode) === "0" && String(queryBody.ResultCode) === String(resultCode)
  );
}

export const Route = createFileRoute("/api/public/pay/callback")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let body: CallbackBody;
        try {
          body = (await request.json()) as CallbackBody;
        } catch {
          return reply({ ok: false }, 400);
        }

        const callback = body.Body?.stkCallback;
        if (!callback) return reply({ ok: false }, 400);
        const checkoutId = callback.CheckoutRequestID;
        const resultCode = Number(callback.ResultCode);
        if (
          typeof checkoutId !== "string" ||
          checkoutId.length > 120 ||
          !Number.isInteger(resultCode)
        ) {
          return reply({ ok: false }, 400);
        }

        try {
          if (!(await verifiedDarajaResult(checkoutId, resultCode)))
            return reply({ ok: false }, 403);
          const values = new Map<string, string | number>();
          for (const item of callback.CallbackMetadata?.Item ?? []) {
            if (
              typeof item.Name !== "string" ||
              (typeof item.Value !== "string" && typeof item.Value !== "number")
            )
              continue;
            values.set(item.Name, item.Value);
          }
          const receipt = values.get("MpesaReceiptNumber");
          const amount = values.get("Amount");
          const phone = values.get("PhoneNumber");
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const { data, error } = await supabaseAdmin.rpc("apply_mpesa_callback", {
            p_checkout_id: checkoutId,
            p_result_code: resultCode,
            p_receipt: typeof receipt === "string" ? receipt : "",
            p_amount: typeof amount === "number" ? amount : Number(amount) || 0,
            p_phone:
              typeof phone === "number" ? String(phone) : typeof phone === "string" ? phone : "",
          });
          if (error || (data && typeof data === "object" && "error" in data))
            return reply({ ok: false }, 400);
          return reply({ ok: true });
        } catch {
          return reply({ ok: false }, 502);
        }
      },
    },
  },
});
