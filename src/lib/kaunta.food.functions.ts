import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { Json } from "@/integrations/supabase/types";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { requireOwnerDesk } from "@/lib/kaunta.functions";
import {
  FOOD_KINDS,
  normalizeFoodDashboard,
  normalizeFoodReport,
  type FoodPreparation,
} from "@/lib/kaunta.food";

type RpcResponse = { data: unknown; error: { message: string } | null };

async function callRpc(
  client: unknown,
  name: string,
  params: Record<string, unknown> = {},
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
      throw new Error("The food response could not be read.");
    }
  }
  return data;
}

function objectResult(value: unknown): Record<string, Json> {
  if (typeof value === "string") {
    try {
      return objectResult(JSON.parse(value) as unknown);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, Json>)
    : {};
}

const operationFields = {
  operationId: z.string().uuid().optional(),
  occurredAt: z.number().int().positive().optional(),
  syncedAt: z.number().int().positive().optional(),
  shiftId: z.string().max(100).optional(),
};

const settingsSchema = z.record(z.string(), z.unknown());

export const saveFoodProduct = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        name: z.string().trim().min(1).max(60),
        foodKind: z.enum(FOOD_KINDS),
        settings: settingsSchema,
        productId: z.string().min(1).optional(),
        reason: z.string().trim().max(300).optional(),
        ...operationFields,
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { barId } = await requireOwnerDesk(context.supabase, context.userId);
    return objectResult(
      await callRpc(context.supabase, "save_food_batch_product", {
        p_name: data.name,
        p_food_kind: data.foodKind,
        p_settings: data.settings as Json,
        p_product_id: data.productId ?? null,
        p_reason: data.reason ?? "Food product setup",
        p_operation_id: data.operationId ?? crypto.randomUUID(),
        p_occurred_at: data.occurredAt ?? null,
        p_shift_id: data.shiftId ?? null,
      }),
    );
  });

export const createFoodBatch = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        productId: z.string().min(1),
        quantity: z.number().positive().max(1_000_000),
        cost: z.number().min(0).max(1_000_000_000),
        expected: z.number().positive().max(1_000_000).optional(),
        who: z.string().trim().max(60).optional(),
        details: settingsSchema.default({}),
        preparations: z
          .array(z.enum(["choma", "wet_fry", "dry_fry"]))
          .max(3)
          .default([]),
        ...operationFields,
      })
      .parse(input),
  )
  .handler(async ({ data, context }) =>
    objectResult(
      await callRpc(context.supabase, "create_food_batch", {
        p_product_id: data.productId,
        p_quantity: data.quantity,
        p_cost: data.cost,
        p_expected: data.expected ?? null,
        p_who: data.who ?? "",
        p_details: data.details as Json,
        p_preparations: data.preparations as Json,
        p_occurred_at: data.occurredAt ?? null,
        p_synced_at: data.syncedAt ?? null,
        p_shift_id: data.shiftId ?? null,
        p_operation_id: data.operationId ?? crypto.randomUUID(),
      }),
    ),
  );

export const finishFoodBatch = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        batchId: z.string().min(1),
        finishing: z
          .object({
            sold: z.number().min(0).optional(),
            leftOver: z.number().min(0).optional(),
            spoiled: z.number().min(0).optional(),
            staffEaten: z.number().min(0).optional(),
            ownerEaten: z.number().min(0).optional(),
            expectedMoney: z.number().min(0).optional(),
            carryForward: z.number().min(0).optional(),
          })
          .default({}),
        ...operationFields,
      })
      .parse(input),
  )
  .handler(async ({ data, context }) =>
    objectResult(
      await callRpc(context.supabase, "finish_food_batch", {
        p_batch_id: data.batchId,
        p_finishing: data.finishing as Json,
        p_occurred_at: data.occurredAt ?? null,
        p_synced_at: data.syncedAt ?? null,
        p_shift_id: data.shiftId ?? null,
        p_operation_id: data.operationId ?? crypto.randomUUID(),
      }),
    ),
  );

export const recordFoodMeal = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        batchId: z.string().min(1),
        mealType: z.enum(["staff", "owner"]),
        personName: z.string().trim().min(1).max(60),
        quantity: z.number().positive().max(1_000_000),
        item: z.string().trim().max(60).optional(),
        ...operationFields,
      })
      .parse(input),
  )
  .handler(async ({ data, context }) =>
    objectResult(
      await callRpc(context.supabase, "record_food_meal", {
        p_batch_id: data.batchId,
        p_meal_type: data.mealType,
        p_person_name: data.personName,
        p_quantity: data.quantity,
        p_item: data.item ?? "",
        p_occurred_at: data.occurredAt ?? null,
        p_synced_at: data.syncedAt ?? null,
        p_shift_id: data.shiftId ?? null,
        p_operation_id: data.operationId ?? crypto.randomUUID(),
      }),
    ),
  );

export const getFoodBatches = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ barId: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) =>
    normalizeFoodDashboard(
      await callRpc(context.supabase, "get_food_batches", { p_bar_id: data.barId }),
    ),
  );

export const getFoodReport = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        barId: z.string().min(1),
        from: z.number().int().positive(),
        until: z.number().int().positive(),
      })
      .refine((value) => value.until > value.from, { message: "Choose a valid report period" })
      .parse(input),
  )
  .handler(async ({ data, context }) =>
    normalizeFoodReport(
      await callRpc(context.supabase, "get_food_report", {
        p_bar_id: data.barId,
        p_from: data.from,
        p_until: data.until,
      }),
    ),
  );

export type { FoodPreparation };
