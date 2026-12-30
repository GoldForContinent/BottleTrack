import { createServerFn } from "@tanstack/react-start";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Database, Json } from "@/integrations/supabase/types";
import { nairobiDayKey } from "@/lib/kaunta.audit";
import { requireOwnerDesk } from "@/lib/kaunta.functions";
import { OWNER_MONEY_CATEGORIES } from "@/lib/kaunta.money";
import {
  calculateOwnerMoneyReport,
  ownerMoneyReportToCsv,
  ownerMoneyReportToPdf,
  type OwnerMoneyReport,
  type OwnerMoneyRequest,
} from "@/lib/kaunta.owner-money";

type Db = SupabaseClient<Database>;
type RpcResponse = { data: unknown; error: { message: string } | null };
type OwnerMoneyContext = { supabase: Db; userId: string };

const requestSchema = z
  .object({
    from: z.number().int().nonnegative(),
    until: z.number().int().positive(),
    previousFrom: z.number().int().nonnegative(),
    previousUntil: z.number().int().positive(),
  })
  .refine((input) => input.until > input.from, {
    message: "The report end must be after its start.",
  })
  .refine((input) => input.previousUntil > input.previousFrom, {
    message: "The previous report end must be after its start.",
  })
  .refine((input) => input.previousUntil <= input.from && input.from < input.until, {
    message: "The previous period must immediately precede the selected period.",
  });

async function ownerMoneyRpc(
  client: unknown,
  name: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const rpc = (
    client as {
      rpc: (name: string, params: Record<string, unknown>) => Promise<RpcResponse>;
    }
  ).rpc;
  const { data, error } = await rpc.call(client, name, params);
  if (error) throw new Error(error.message);
  if (typeof data === "string") {
    try {
      return JSON.parse(data) as unknown;
    } catch {
      throw new Error("The money report response could not be read.");
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("The money report response was empty.");
  }
  return data;
}

export async function loadOwnerMoneyReport(
  context: OwnerMoneyContext,
  data: OwnerMoneyRequest,
): Promise<OwnerMoneyReport> {
  const { barId } = await requireOwnerDesk(context.supabase, context.userId);
  const asOf = Math.min(data.until, Date.now());
  const sourcePromise = ownerMoneyRpc(context.supabase, "get_owner_money_report_source", {
    p_bar_id: barId,
    p_from: data.from,
    p_until: data.until,
    p_previous_from: data.previousFrom,
    p_previous_until: data.previousUntil,
    // The server, not the browser, decides whether this is a past period-end
    // or an unfinished period's current value.
    p_as_of: asOf,
  });
  // 034 is optional during an upgrade. Older installations keep the original
  // report; once deployed, food meals and finish losses join the same source.
  const foodSourcePromise = ownerMoneyRpc(context.supabase, "get_food_report_source", {
    p_bar_id: barId,
    // Include the comparison period as well as the selected period. The
    // calculator applies each period's exact boundaries.
    p_from: data.previousFrom,
    p_until: data.until,
    p_as_of: asOf,
  }).catch((reason: unknown) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    if (
      /get_food_report_source|could not find|does not exist|not found|schema cache|42883|PGRST202/i.test(
        message,
      )
    ) {
      return {};
    }
    throw reason;
  });
  const [source, foodSource] = await Promise.all([sourcePromise, foodSourcePromise]);
  return calculateOwnerMoneyReport({
    ...(source as Record<string, unknown>),
    ...(foodSource as Record<string, unknown>),
  });
}

function fileStem(report: OwnerMoneyReport): string {
  return `mykaunta-money-${nairobiDayKey(report.from)}-${nairobiDayKey(report.until - 1)}`;
}

export const recordOwnerMoney = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        category: z.enum(OWNER_MONEY_CATEGORIES),
        account: z.enum(["cash", "mpesa"]),
        counterAccount: z.enum(["cash", "mpesa"]).optional(),
        amount: z.number().int().positive().max(100_000_000),
        note: z.string().trim().min(1).max(300),
        occurredAt: z.number().int().positive().optional(),
        syncedAt: z.number().int().positive().optional(),
        shiftId: z.string().max(100).optional(),
        operationId: z.string().uuid().optional(),
        frequency: z.enum(["once", "monthly"]).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    await requireOwnerDesk(context.supabase, context.userId);
    return (await ownerMoneyRpc(context.supabase, "record_owner_money", {
      p_category: data.category,
      p_account: data.account,
      p_counter_account: data.counterAccount ?? null,
      p_amount: data.amount,
      p_note: data.note,
      p_occurred_at: data.occurredAt ?? null,
      p_synced_at: data.syncedAt ?? null,
      p_shift_id: data.shiftId ?? null,
      p_operation_id: data.operationId ?? crypto.randomUUID(),
      p_frequency: data.frequency ?? "once",
    })) as Json;
  });

export const getOwnerMoneyReport = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => requestSchema.parse(input))
  .handler(async ({ data, context }) => loadOwnerMoneyReport(context, data));

/** Both export formats call the same loader and calculator as the screen. */
export const exportOwnerMoney = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => requestSchema.extend({ format: z.enum(["csv", "pdf"]) }).parse(input))
  .handler(async ({ data, context }) => {
    const { format, ...period } = data;
    const report = await loadOwnerMoneyReport(context, period);
    const stem = fileStem(report);
    if (format === "csv") {
      return { format, fileName: `${stem}.csv`, csv: ownerMoneyReportToCsv(report) };
    }
    return { format, fileName: `${stem}.pdf`, pdf: ownerMoneyReportToPdf(report) };
  });
