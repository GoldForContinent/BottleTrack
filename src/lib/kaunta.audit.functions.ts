import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Json } from "@/integrations/supabase/types";
import { z } from "zod";
import {
  auditEventsToCsv,
  type AuditEvent,
  type AuditHistoryFilters,
  type AuditHistoryResult,
} from "@/lib/kaunta.audit";

type RpcResponse = { data: unknown; error: { message: string } | null };

async function auditRpc(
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
      throw new Error("The audit history response could not be read.");
    }
  }
  return data;
}

const filterSchema = z.object({
  from: z.number().int().nonnegative().optional(),
  until: z.number().int().nonnegative().optional(),
  shiftId: z.string().trim().max(100).optional(),
  category: z.enum(["all", "sales", "money", "stock", "shifts", "product"]).optional(),
  staffId: z.string().trim().max(100).optional(),
  productId: z.string().trim().max(100).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  pageSize: z.number().int().min(0).max(100).optional(),
});

function historyParams(data: AuditHistoryFilters): Record<string, unknown> {
  return {
    p_from: data.from ?? 0,
    p_until: data.until ?? 0,
    p_shift_id: data.shiftId || null,
    p_category: data.category || "all",
    p_staff_id: data.staffId || null,
    p_product_id: data.productId || null,
    p_search: data.search || "",
    p_page: data.page ?? 1,
    p_page_size: data.pageSize ?? 50,
  };
}

function normalizeHistory(value: unknown): AuditHistoryResult {
  const row =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const events = Array.isArray(row["events"]) ? (row["events"] as AuditEvent[]) : [];
  const total = Number(row["total"] ?? events.length);
  return {
    events,
    total: Number.isFinite(total) ? total : events.length,
    page: Number(row["page"] ?? 1),
    pageSize: Number(row["pageSize"] ?? 50),
    trackingStartedAt:
      row["trackingStartedAt"] === null || row["trackingStartedAt"] === undefined
        ? null
        : Number(row["trackingStartedAt"]),
    days: Array.isArray(row["days"]) ? (row["days"] as AuditHistoryResult["days"]) : [],
    shifts: Array.isArray(row["shifts"]) ? (row["shifts"] as AuditHistoryResult["shifts"]) : [],
    staff: Array.isArray(row["staff"]) ? (row["staff"] as AuditHistoryResult["staff"]) : [],
    products: Array.isArray(row["products"])
      ? (row["products"] as AuditHistoryResult["products"])
      : [],
    shift:
      row["shift"] && typeof row["shift"] === "object"
        ? (row["shift"] as AuditHistoryResult["shift"])
        : null,
    notes: Array.isArray(row["notes"]) ? (row["notes"] as AuditHistoryResult["notes"]) : [],
  };
}

async function fetchHistory(
  client: unknown,
  data: AuditHistoryFilters,
): Promise<AuditHistoryResult> {
  return normalizeHistory(await auditRpc(client, "get_audit_history", historyParams(data)));
}

export const getAuditHistory = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => filterSchema.parse(input))
  .handler(async ({ data, context }) => fetchHistory(context.supabase, data));

const exportSchema = filterSchema.omit({ page: true, pageSize: true });

/** Export in bounded pages rather than asking PostgREST for an unbounded JSON
 * response. The CSV contains exact numeric values, not display-rounded labels. */
export const exportAuditHistory = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => exportSchema.parse(input))
  .handler(async ({ data, context }) => {
    const maxEvents = 10_000;
    const events: AuditEvent[] = [];
    let page = 1;
    let total = 0;
    while (events.length < maxEvents) {
      const result = await fetchHistory(context.supabase, {
        ...data,
        page,
        pageSize: Math.min(100, maxEvents - events.length),
      });
      total = result.total;
      events.push(...result.events);
      if (result.events.length === 0 || events.length >= total) break;
      page += 1;
    }
    return {
      csv: auditEventsToCsv(events),
      total,
      exported: events.length,
      truncated: events.length < total,
    };
  });

export const addShiftDisputeNote = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        shiftId: z.string().trim().min(1).max(100),
        noteDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        note: z.string().trim().min(1).max(1000),
      })
      .parse(input),
  )
  .handler(
    async ({ data, context }) =>
      (await auditRpc(context.supabase, "add_shift_dispute_note", {
        p_shift_id: data.shiftId,
        p_note_date: data.noteDate ?? null,
        p_note: data.note,
      })) as Json,
  );
