import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  historyEventsToCsv,
  historyArray,
  historyRecord,
  type HistoryEvent,
  type HistoryFilters,
  type HistoryResult,
  type HistoryShiftDetail,
  type HistorySnapshot,
} from "@/lib/kaunta.history";
import type { AuditShift } from "@/lib/kaunta.audit";

type RpcResponse = { data: unknown; error: { message: string } | null };

async function historyRpc(client: unknown, params: Record<string, unknown>): Promise<unknown> {
  const rpc = (
    client as {
      rpc: (name: string, params: Record<string, unknown>) => Promise<RpcResponse>;
    }
  ).rpc;
  const { data, error } = await rpc.call(client, "get_history", params);
  if (error) throw new Error(error.message);
  if (typeof data === "string") {
    try {
      return JSON.parse(data) as unknown;
    } catch {
      throw new Error("The History response could not be read.");
    }
  }
  return data;
}

function normalizeHistory(value: unknown): HistoryResult {
  const row = historyRecord(value);
  const total = Number(row["total"] ?? 0);
  return {
    events: historyArray(row["events"]) as HistoryEvent[],
    total: Number.isFinite(total) ? total : 0,
    page: Number(row["page"] ?? 1),
    pageSize: Number(row["pageSize"] ?? 50),
    shifts: historyArray(row["shifts"]) as AuditShift[],
    shiftDetails: historyArray(row["shiftDetails"]) as HistoryShiftDetail[],
    snapshots: historyArray(row["snapshots"]) as HistorySnapshot[],
  };
}

function rpcParams(data: HistoryFilters): Record<string, unknown> {
  return {
    p_day: data.day || null,
    p_view: data.view ?? "all",
    p_page: data.page ?? 1,
    p_page_size: data.pageSize ?? 50,
  };
}

const filterSchema = z.object({
  day: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a valid Nairobi day")
    .optional(),
  view: z.enum(["all", "sales", "activity"]).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
});

export const getSimplifiedHistory = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => filterSchema.parse(input))
  .handler(async ({ data, context }) =>
    normalizeHistory(await historyRpc(context.supabase, rpcParams(data))),
  );

const exportSchema = filterSchema.omit({ page: true, pageSize: true });

/** Export the same consolidated actions shown on screen, in bounded pages. */
export const exportSimplifiedHistory = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input) => exportSchema.parse(input))
  .handler(async ({ data, context }) => {
    const maxEvents = 10_000;
    const events: HistoryEvent[] = [];
    const shifts: AuditShift[] = [];
    let total = 0;
    let page = 1;
    while (events.length < maxEvents) {
      const result = normalizeHistory(
        await historyRpc(context.supabase, {
          ...rpcParams(data),
          p_page: page,
          p_page_size: Math.min(100, maxEvents - events.length),
        }),
      );
      total = result.total;
      events.push(...result.events);
      shifts.push(...result.shifts);
      if (result.events.length === 0 || events.length >= total) break;
      page += 1;
    }
    return {
      csv: historyEventsToCsv(events, shifts),
      total,
      exported: events.length,
      truncated: events.length < total,
    };
  });
