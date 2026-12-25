import { createFileRoute } from "@tanstack/react-router";

type DarajaItem = { Name?: unknown; Value?: unknown };
type DarajaResult = {
  CheckoutRequestID?: unknown;
  CallbackMetadata?: { Item?: DarajaItem[] };
};
type CallbackBody = {
  Body?: {
    stkCallback?: {
      CheckoutRequestID?: unknown;
      ResultCode?: unknown;
    };
  };
};

function darajaMetadata(result: DarajaResult): Map<string, string | number> {
  const values = new Map<string, string | number>();
  for (const item of result.CallbackMetadata?.Item ?? []) {
    if (
      typeof item.Name === "string" &&
      (typeof item.Value === "string" || typeof item.Value === "number")
    ) {
      values.set(item.Name, item.Value);
    }
  }
  return values;
}

function reply(body: Record<string, unknown>, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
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
        const rawResultCode = callback.ResultCode;
        const resultCode = Number(rawResultCode);
        if (
          typeof checkoutId !== "string" ||
          checkoutId.length === 0 ||
          checkoutId.length > 120 ||
          (typeof rawResultCode !== "string" && typeof rawResultCode !== "number") ||
          (typeof rawResultCode === "string" && rawResultCode.trim() === "") ||
          !Number.isInteger(resultCode)
        ) {
          return reply({ ok: false }, 400);
        }

        try {
          const { queryDarajaResult } = await import("@/lib/kaunta.mpesa.server");
          const daraja = await queryDarajaResult(checkoutId, resultCode);
          if (!daraja) return reply({ ok: false }, 403);

          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const { data: payment, error: paymentError } = await supabaseAdmin
            .from("payments")
            .select("id,amount,phone,status,verified_by,mpesa_ref")
            .eq("checkout_id", checkoutId)
            .maybeSingle();
          if (paymentError || !payment) return reply({ ok: false }, 400);

          // Only a request created by the STK flow can enter this reconciliation
          // path. A paid request may be replayed, but never a manual/legacy row.
          const verifiedOrigin =
            (payment.status === "pending" && payment.verified_by === "stk") ||
            (payment.status === "paid" && payment.verified_by === "stk_verified");
          if (!verifiedOrigin || (payment.status !== "pending" && payment.status !== "paid")) {
            return reply({ ok: false }, 400);
          }

          let receipt = "";
          let amount = payment.amount;
          let phone = payment.phone ?? "";
          if (resultCode === 0) {
            // The callback body is not evidence. Read every value from the
            // Daraja query response and compare it with the stored request.
            const values = darajaMetadata(daraja);
            const darajaReceipt = values.get("MpesaReceiptNumber");
            const darajaAmount = Number(values.get("Amount"));
            const darajaPhone = values.get("PhoneNumber");
            const { normalizeMpesaPhone } = await import("@/lib/kaunta.rules");
            const normalizedPhone =
              typeof darajaPhone === "string" || typeof darajaPhone === "number"
                ? normalizeMpesaPhone(String(darajaPhone))
                : "";
            if (
              typeof darajaReceipt !== "string" ||
              !Number.isInteger(darajaAmount) ||
              darajaAmount <= 0 ||
              !normalizedPhone ||
              darajaAmount !== payment.amount ||
              normalizedPhone !== normalizeMpesaPhone(payment.phone ?? "")
            ) {
              return reply({ ok: false }, 400);
            }
            receipt = darajaReceipt;
            amount = darajaAmount;
            phone = normalizedPhone;
          }

          const { data, error } = await (
            supabaseAdmin.rpc as unknown as (
              name: string,
              params: Record<string, unknown>,
            ) => Promise<{ data: unknown; error: { message: string } | null }>
          ).call(supabaseAdmin, "apply_verified_stk_payment", {
            p_checkout_id: checkoutId,
            p_result_code: resultCode,
            p_receipt: receipt,
            p_amount: amount,
            p_phone: phone,
          });
          let result: unknown = data;
          if (typeof data === "string") {
            try {
              result = JSON.parse(data);
            } catch {
              return reply({ ok: false }, 502);
            }
          }
          if (
            error ||
            (result &&
              typeof result === "object" &&
              ("error" in result || ("ok" in result && result["ok"] === false)))
          )
            return reply({ ok: false }, 400);
          return reply({ ok: true });
        } catch {
          return reply({ ok: false }, 502);
        }
      },
    },
  },
});
