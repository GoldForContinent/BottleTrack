import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Database, Json, Tables } from "@/integrations/supabase/types";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  getSubscriptionAccess,
  normalizeKenyanPhone,
  normalizeMpesaPhone,
} from "@/lib/kaunta.rules";
import type { SubscriptionAccess, SubscriptionPackage } from "@/lib/kaunta.rules";
import type { MoneyStatement } from "@/lib/kaunta.money";
import { legacyDebtTotal } from "@/lib/kaunta.debt";
import {
  latestClosedRow,
  visibleChangeForStaff,
  visibleHandover,
  visibleShiftRows,
} from "@/lib/kaunta.shift-privacy";
import { z } from "zod";

type Db = SupabaseClient<Database>;
type ProfileRow = Tables<"profiles">;
const emptyShiftRows: Tables<"shifts">[] = [];

type RpcResponse = { data: unknown; error: { message: string } | null };

/** Keep the service-role client out of the browser module graph. Every caller
 * is a server handler; the import is lazy and creates no client at module load. */
async function adminClient(): Promise<Db> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

/** New prepaid RPCs are intentionally kept out of the generated database types
 * until Supabase regenerates them. This small server-side adapter also keeps
 * JSON results consistent across PostgREST versions. */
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

function packageList(value: unknown): SubscriptionPackage[] {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (
      typeof row["id"] !== "string" ||
      typeof row["days"] !== "number" ||
      typeof row["amount_ksh"] !== "number" ||
      typeof row["label"] !== "string"
    )
      return [];
    return [
      { id: row["id"], days: row["days"], amount_ksh: row["amount_ksh"], label: row["label"] },
    ];
  });
}

function accessResult(value: unknown): SubscriptionAccess | null {
  const row = objectResult(value);
  if (
    typeof row["status"] !== "string" ||
    typeof row["owner_locked"] !== "boolean" ||
    typeof row["shifts_blocked"] !== "boolean"
  ) {
    return null;
  }
  return {
    end: typeof row["end"] === "number" ? row["end"] : 0,
    status: row["status"] as SubscriptionAccess["status"],
    owner_locked: row["owner_locked"],
    shifts_blocked: row["shifts_blocked"],
  };
}

async function getProfile(db: Db, userId: string): Promise<ProfileRow> {
  const { data, error } = await db.from("profiles").select("*").eq("id", userId).maybeSingle();
  if (error || !data) throw new Error("Your account profile could not be loaded.");
  return data;
}

async function getRole(db: Db, userId: string): Promise<string | null> {
  const { data, error } = await db
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error("Your account access could not be checked.");
  return data?.role ?? null;
}

async function requireBarOwner(db: Db, userId: string) {
  const profile = await getProfile(db, userId);
  const role = await getRole(db, userId);
  if (!profile.bar_id || role !== "owner") throw new Error("Owner access is required.");
  return { profile, barId: profile.bar_id };
}

/** Owner desk/reports lock after the grace window. Payment creation and
 * payment-info deliberately use requireBarOwner instead so an owner can renew. */
export async function requireOwnerDesk(db: Db, userId: string) {
  const result = await requireBarOwner(db, userId);
  await callRpc(db, "assert_owner_subscription_access");
  return result;
}

export const getDashboard = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data: authResult, error: authError } = await context.supabase.auth.getUser();
    if (authError || !authResult.user) throw new Error("Your sign-in has expired.");

    let profile = await getProfile(context.supabase, context.userId);
    let role = await getRole(context.supabase, context.userId);

    if (!role && !profile.bar_id && authResult.user.email_confirmed_at) {
      const { data: claim, error: claimError } = await context.supabase.rpc("claim_legacy_account");
      if (claimError) throw new Error(claimError.message);
      if (claim && typeof claim === "object" && "matched" in claim && claim["matched"] === true) {
        profile = await getProfile(context.supabase, context.userId);
        role = await getRole(context.supabase, context.userId);
      }
    }

    if (!role) {
      return {
        user: { id: authResult.user.id, email: authResult.user.email ?? "" },
        profile,
        role: null,
        bar: null,
        subscription: null,
        subscriptionAccess: null,
        drinks: [],
        debts: [],
        recentSales: [],
        debtSales: [],
        staff: [],
        shifts: emptyShiftRows,
        restocks: [],
        waste: [],
        stocktakes: [],
        changes: [],
        payments: [],
        announcement: null,
        handover: null,
      };
    }

    if (role === "admin") {
      return {
        user: { id: authResult.user.id, email: authResult.user.email ?? "" },
        profile,
        role,
        bar: null,
        subscription: null,
        subscriptionAccess: null,
        drinks: [],
        debts: [],
        recentSales: [],
        debtSales: [],
        staff: [],
        shifts: emptyShiftRows,
        restocks: [],
        waste: [],
        stocktakes: [],
        changes: [],
        payments: [],
        announcement: null,
        handover: null,
      };
    }

    if (!profile.bar_id) throw new Error("Your account is not linked to a bar.");
    const barId = profile.bar_id;
    const [
      barRes,
      drinksRes,
      debtsRes,
      salesRes,
      staffRes,
      shiftsRes,
      shiftFallbackRes,
      restocksRes,
      wasteRes,
      stocktakesRes,
      changesRes,
      announcementRes,
      handoverRes,
      debtSalesRes,
    ] = await Promise.all([
      context.supabase.from("bars").select("*").eq("id", barId).maybeSingle(),
      context.supabase.from("drinks").select("*").eq("bar_id", barId).order("name"),
      context.supabase
        .from("debts")
        .select("*")
        .eq("bar_id", barId)
        .order("amount", { ascending: false }),
      // Recent-sales snapshot for today's totals, favorites, and the history
      // tab. This query was previously unbounded: the payload grew with every
      // sale ever made and eventually overflowed the browser's localStorage
      // cache, which made dashboard loads fail even while online.
      context.supabase
        .from("sales")
        .select("*")
        .eq("bar_id", barId)
        .order("t", { ascending: false })
        .limit(2000),
      context.supabase.from("staff_roster").select("*").eq("bar_id", barId).order("full_name"),
      context.supabase.rpc("get_bar_shifts"),
      // Pre-migration fallback; the RPC is preferred whenever it exists.
      context.supabase
        .from("shifts")
        .select("*")
        .eq("bar_id", barId)
        .order("open_at", { ascending: false })
        .limit(20),
      context.supabase
        .from("restocks")
        .select("*")
        .eq("bar_id", barId)
        .order("t", { ascending: false })
        .limit(80),
      context.supabase
        .from("waste")
        .select("*")
        .eq("bar_id", barId)
        .order("t", { ascending: false })
        .limit(80),
      context.supabase
        .from("stocktakes")
        .select("*")
        .eq("bar_id", barId)
        .order("t", { ascending: false })
        .limit(20),
      context.supabase
        .from("changes")
        .select("*")
        .eq("bar_id", barId)
        .order("seq", { ascending: false })
        .limit(120),
      context.supabase
        .from("announcements")
        .select("*")
        // Global announcements remain public; targeted in-app announcements
        // are visible only to members of the selected bar.
        .or(`bar_id.is.null,bar_id.eq.${barId}`)
        .eq("active", true)
        .order("created_at", { ascending: false })
        .limit(1),
      context.supabase.rpc("get_bar_handover"),
      // Every debt charge ever recorded (pay='deni') — powers the
      // "what they bought" list on the Debts page. A bar's charge
      // history stays small; capped as a guard.
      context.supabase
        .from("sales")
        .select("*")
        .eq("bar_id", barId)
        .eq("pay", "deni")
        .order("t", { ascending: false })
        .limit(500),
    ]);

    // Staff must not even attempt owner-only subscription/payment reads. The
    // access RPC derives the bar from auth.uid() and returns only expiry state.
    const subscriptionRes =
      role === "owner"
        ? await context.supabase.from("subscriptions").select("*").eq("bar_id", barId).maybeSingle()
        : { data: null, error: null };
    const paymentsRes =
      role === "owner"
        ? await context.supabase
            .from("payments")
            .select("*")
            .eq("bar_id", barId)
            .order("created_at", { ascending: false })
            .limit(20)
        : { data: [], error: null };
    let subscriptionAccess = await callRpc(context.supabase, "get_subscription_access")
      .then(accessResult)
      .catch(() => null);
    if (!subscriptionAccess && subscriptionRes.data) {
      subscriptionAccess = getSubscriptionAccess(
        subscriptionRes.data.trial_ends_at,
        subscriptionRes.data.current_period_end,
        Date.now(),
        subscriptionRes.data.status,
      );
    }

    const dataErrors = [
      barRes.error,
      subscriptionRes.error,
      drinksRes.error,
      debtsRes.error,
      salesRes.error,
      staffRes.error,
      restocksRes.error,
      wasteRes.error,
      stocktakesRes.error,
      changesRes.error,
      paymentsRes.error,
      announcementRes.error,
      debtSalesRes.error,
    ];
    if (dataErrors.some(Boolean))
      throw new Error("The bar ledger could not be loaded. Please try again.");
    if (!Array.isArray(shiftsRes.data) && shiftFallbackRes.error)
      throw new Error("The bar ledger could not be loaded. Please try again.");
    const shiftRows = Array.isArray(shiftsRes.data)
      ? (shiftsRes.data as unknown as Tables<"shifts">[])
      : Array.isArray(shiftFallbackRes.data)
        ? (shiftFallbackRes.data as unknown as Tables<"shifts">[])
        : [];

    const isOwner = role === "owner";
    // The pre-migration shifts policy allowed every member to read every row.
    // Filter that fallback to the caller's own rows before sanitizing audit
    // fields, just as the post-migration RPC does in the database.
    const visibleShifts = visibleShiftRows(shiftRows, context.userId, isOwner);
    const visibleChanges = (changesRes.data ?? []).map((change) =>
      isOwner ? change : visibleChangeForStaff(change, context.userId),
    );
    // Counted closing balances are shared for carry-over, but legacy rows are
    // whitelisted so staff never receive another operator's audit metadata.
    const fallbackHandover = latestClosedRow(shiftRows);
    const handover = handoverRes.data
      ? visibleHandover(handoverRes.data as unknown as Tables<"shifts">, isOwner)
      : visibleHandover(fallbackHandover, isOwner);

    return {
      user: { id: authResult.user.id, email: authResult.user.email ?? "" },
      profile,
      role,
      bar: barRes.data,
      subscription: subscriptionRes.data,
      subscriptionAccess,
      drinks: drinksRes.data ?? [],
      debts: debtsRes.data ?? [],
      recentSales: salesRes.data ?? [],
      debtSales: debtSalesRes.data ?? [],
      staff: staffRes.data ?? [],
      shifts: visibleShifts,
      restocks: restocksRes.data ?? [],
      waste: wasteRes.data ?? [],
      stocktakes: stocktakesRes.data ?? [],
      changes: visibleChanges,
      payments: paymentsRes.data ?? [],
      announcement: announcementRes.data?.[0] ?? null,
      handover,
    };
  });

export const createBarAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        name: z.string().trim().min(1).max(60),
        phone: z.string().trim().min(7).max(24).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    // Older callers may omit phone; use the profile collected at signup.
    // The database wrapper rejects a missing/invalid phone atomically.
    const phone = data.phone || (await getProfile(context.supabase, context.userId)).phone;
    return objectResult(
      await callRpc(context.supabase, "create_bar_account_with_phone", {
        p_name: data.name,
        p_phone: phone,
      }),
    );
  });

export const claimStaffAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        joinCode: z.string().regex(/^\d{6}$/),
        name: z.string().trim().min(1).max(60),
        phone: z.string().min(7).max(24),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("claim_staff_account", {
      p_join_code: data.joinCode,
      p_name: data.name,
      p_phone: data.phone,
    });
    if (error) throw new Error(error.message);
    if (
      result &&
      typeof result === "object" &&
      "error" in result &&
      typeof result["error"] === "string"
    ) {
      throw new Error(result["error"]);
    }
    return result;
  });

const productSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().trim().min(1).max(60),
    // `goods` remains accepted for queued/offline payloads from older clients.
    category: z.enum(["bottle", "goods", "keg", "pack", "food"]),
    foodMode: z.enum(["weight", "portion"]).optional(),
    foodTotalCost: z.number().int().min(0).max(1_000_000_000).optional(),
    size: z.number().positive().max(100000),
    fullPrice: z.number().int().min(0).max(1000000),
    halfPrice: z.number().int().min(0).max(1000000),
    quarterPrice: z.number().int().min(0).max(1000000),
    shotMl: z.number().min(0).max(100000),
    shotPrice: z.number().int().min(0).max(1000000),
    // Buying price per bottle, barrel, or full pack. The sale snapshot divides
    // this by pieces inside for pack items, yielding cost per piece.
    cost: z.number().int().min(0).max(1000000),
    initialStock: z.number().min(0).max(1000000),
    initialPieces: z.number().int().min(0).max(1000000).default(0),
    barrels: z.number().int().min(0).max(100000),
    unit: z.string().max(24),
    subUnit: z.string().max(24),
    sellSingle: z.boolean().optional(),
    sellPack: z.boolean().optional(),
    cups: z
      .array(
        z.object({
          label: z.string().trim().min(1).max(24),
          ml: z.number().positive().max(1_000_000),
          price: z.number().int().positive(),
          customWeight: z.boolean().optional(),
        }),
      )
      .max(8),
    divisible: z.boolean(),
    // Price-only edits omit stock_ml/open/barrels. Pack size corrections are
    // accompanied by normalized pack/loose-piece counts so stock is preserved.
    updateStock: z.boolean().optional(),
    reason: z.string().trim().max(300).optional(),
    shiftId: z.string().max(100).optional(),
  })
  .superRefine((data, context) => {
    if (data.id && !data.reason) {
      context.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Enter a reason for this product change",
      });
    }
    if (data.category === "food") {
      if (data.foodMode !== "weight" && data.foodMode !== "portion") {
        context.addIssue({
          code: "custom",
          path: ["foodMode"],
          message: "Choose By weight or By portion",
        });
      }
      if (data.size !== 1) {
        context.addIssue({
          code: "custom",
          path: ["size"],
          message: "Food uses the canonical stock representation",
        });
      }
      if (data.initialStock !== Math.round(data.initialStock * 1000) / 1000) {
        context.addIssue({
          code: "custom",
          path: ["initialStock"],
          message: "Food stock supports up to 0.001 kg or full-portion equivalents",
        });
      }
      const labels = new Set<string>();
      let customWeights = 0;
      data.cups.forEach((cup, index) => {
        const label = cup.label.trim().toLowerCase();
        if (!label || labels.has(label)) {
          context.addIssue({
            code: "custom",
            path: ["cups", index, "label"],
            message: "Food size names must be present and unique",
          });
        }
        labels.add(label);
        if (cup.ml !== Math.round(cup.ml * 1000) / 1000) {
          context.addIssue({
            code: "custom",
            path: ["cups", index, "ml"],
            message: "Food conversions support up to 0.001 stock units",
          });
        }
        if (cup.customWeight) {
          customWeights += 1;
          if (data.foodMode !== "weight" || cup.ml !== 1) {
            context.addIssue({
              code: "custom",
              path: ["cups", index, "customWeight"],
              message: "Weight-at-sale needs one per-kg food size",
            });
          }
        }
      });
      if (data.cups.length < 1 || data.cups.length > 8) {
        context.addIssue({
          code: "custom",
          path: ["cups"],
          message: "Food needs between 1 and 8 selling sizes",
        });
      }
      if (customWeights > 0 && (customWeights !== 1 || data.cups.length !== 1)) {
        context.addIssue({
          code: "custom",
          path: ["cups"],
          message: "Weight-at-sale needs exactly one per-kg selling size",
        });
      }
      const totalCost = data.foodTotalCost ?? 0;
      if (data.initialStock === 0 && totalCost !== 0) {
        context.addIssue({
          code: "custom",
          path: ["foodTotalCost"],
          message: "Enter zero total paid when no opening food stock is counted",
        });
      }
      return;
    }
    if (data.category !== "pack") return;
    if (!Number.isInteger(data.size) || data.size < 1) {
      context.addIssue({
        code: "custom",
        path: ["size"],
        message: "Pieces inside must be a positive whole number",
      });
    }
    if (!Number.isInteger(data.initialStock)) {
      context.addIssue({
        code: "custom",
        path: ["initialStock"],
        message: "Full packs on hand must be a whole number",
      });
    }
    if (!data.unit.trim()) {
      context.addIssue({ code: "custom", path: ["unit"], message: "Enter a packet or box name" });
    }
    const single = data.sellSingle ?? (data.shotMl > 0 && data.shotPrice > 0);
    const whole = data.sellPack ?? data.fullPrice > 0;
    if (data.sellSingle === false && data.sellPack === false) {
      context.addIssue({
        code: "custom",
        path: ["sellSingle"],
        message: "Choose Single pieces or Whole pack",
      });
    }
    if (single && (!Number.isInteger(data.shotMl) || data.shotMl !== 1)) {
      context.addIssue({
        code: "custom",
        path: ["shotMl"],
        message: "A single piece sale must consume exactly one piece",
      });
    }
    if (single && (!data.subUnit.trim() || data.shotPrice <= 0)) {
      context.addIssue({
        code: "custom",
        path: ["shotPrice"],
        message: "Enter a piece name and a positive piece price",
      });
    }
    if (whole && data.fullPrice <= 0) {
      context.addIssue({
        code: "custom",
        path: ["fullPrice"],
        message: "Enter a positive whole-pack price",
      });
    }
    if (data.initialPieces >= data.size) {
      context.addIssue({
        code: "custom",
        path: ["initialPieces"],
        message: "Loose pieces must be fewer than the pieces inside a pack",
      });
    }
  });

export const saveDrink = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => {
    const parsed = productSchema.safeParse(input);
    if (!parsed.success) {
      // Surface a readable message instead of the raw Zod JSON dump.
      const issue = parsed.error.issues[0];
      throw new Error(
        `Some product details are invalid — ${
          issue ? `${issue.path.join(".") || "value"}: ${issue.message}` : "check the form."
        }`,
      );
    }
    return parsed.data;
  })
  .handler(async ({ data, context }) => {
    const { barId } = await requireOwnerDesk(context.supabase, context.userId);
    // New products always set stock; updates only when the form says the
    // stock fields changed (see updateStock in productSchema).
    const applyStock = !data.id || data.updateStock === true;
    const isPack = data.category === "pack";
    const isFood = data.category === "food";
    const isGoods = isPack || isFood || data.category === "goods";
    const sellSingle = isPack
      ? (data.sellSingle ?? (data.shotMl > 0 && data.shotPrice > 0))
      : false;
    const sellPack = isPack ? (data.sellPack ?? data.fullPrice > 0) : false;
    const foodTotalCost = isFood ? (data.foodTotalCost ?? 0) : 0;
    const foodUnitCost = isFood && data.initialStock > 0 ? foodTotalCost / data.initialStock : 0;
    const row = {
      name: data.name,
      ...(!isFood || applyStock
        ? { cost: isFood ? Math.round(foodUnitCost * 100) / 100 : data.cost }
        : {}),
      ...(isFood
        ? {
            food_mode: data.foodMode ?? "portion",
            ...(applyStock ? { food_unit_cost: foodUnitCost } : {}),
          }
        : { food_mode: null, food_unit_cost: null }),
      size: isFood ? 1 : data.size,
      full_price: isFood ? (data.cups[0]?.price ?? 0) : isPack && !sellPack ? 0 : data.fullPrice,
      half_price: isFood ? 0 : data.halfPrice,
      quarter_price: isFood ? 0 : data.quarterPrice,
      shot_ml: isFood ? 0 : isPack ? (sellSingle ? 1 : 0) : data.shotMl,
      shot_price: isFood ? 0 : isPack && !sellSingle ? 0 : data.shotPrice,
      unit: isFood ? (data.foodMode === "weight" ? "kg" : "portion") : data.unit,
      sub_unit: isFood ? "" : data.subUnit,
      cups: data.category === "keg" || isFood ? data.cups : [],
      keg: data.category === "keg" ? 1 : 0,
      goods: isGoods ? 1 : 0,
      // Legacy goods stay distinguishable from the new explicit pack type.
      product_type: isPack ? "pack" : data.category === "goods" ? null : data.category,
      divisible: isFood ? 0 : data.divisible ? 1 : 0,
      barrel_ml: data.category === "keg" ? data.size : 50000,
      ...(applyStock
        ? {
            stock_ml:
              data.category === "keg"
                ? data.initialStock + data.barrels * data.size
                : isPack
                  ? data.initialStock * data.size + data.initialPieces
                  : isFood
                    ? data.initialStock
                    : data.initialStock * data.size,
            open:
              data.category === "keg"
                ? data.initialStock + data.barrels * data.size
                : isPack
                  ? data.initialStock + data.initialPieces / data.size
                  : data.initialStock,
            barrels: data.category === "keg" ? data.barrels : 0,
          }
        : {}),
    };
    if (data.id) {
      // Use the same owner-checked mapping as receipt/replay writes. The
      // wrapper installs the audit context and requires the edit reason.
      return (await callRpc(context.supabase, "save_drink_audited", {
        p_bar_id: barId,
        p_payload: {
          ...data,
          id: data.id,
          reason: data.reason,
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
        } as Json,
      })) as Json;
    }
    const { data: created, error } = await context.supabase
      .from("drinks")
      .insert({ ...row, bar_id: barId })
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    return created;
  });

export const removeDrink = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        id: z.string().min(1),
        reason: z.string().trim().min(1).max(300),
        operationId: z.string().uuid().optional(),
        shiftId: z.string().max(100).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { barId } = await requireOwnerDesk(context.supabase, context.userId);
    return (await callRpc(context.supabase, "remove_drink_audited", {
      p_bar_id: barId,
      p_payload: {
        id: data.id,
        reason: data.reason,
        operationId: data.operationId ?? crypto.randomUUID(),
        occurredAt: Date.now(),
        shiftId: data.shiftId,
      } as Json,
    })) as Json;
  });

export const offlineOperationTypes = [
  "sale",
  "sale_batch",
  "return",
  "save_return",
  "restock",
  "owner_cash_take",
  "debt",
  "debt_phone",
  "stocktake",
  "waste",
  "barrel",
  "shift",
  "shift_lock",
  "shift_unlock",
  "money",
  "money_cutover",
  "product_save",
  "product_remove",
  "new_day",
] as const;

/**
 * Execute one bar transaction through the idempotency-receipt RPC.
 *
 * The RPC derives the bar from auth.uid(); callers never supply a bar ID.
 * Keeping this as a server function also means replay uses the same auth and
 * validation path as an online write.
 */
export const runBarOperation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        operationId: z.string().trim().min(1).max(100),
        type: z.enum(offlineOperationTypes),
        payload: z.record(z.string(), z.unknown()),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("run_bar_operation", {
      p_operation_id: data.operationId,
      p_type: data.type,
      p_payload: data.payload as Json,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const recordSale = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        drinkId: z.string().min(1),
        size: z.string().min(1).max(24),
        quantity: z.number().int().min(1).max(100),
        weightKg: z.number().positive().max(100000).optional(),
        foodBatchId: z.string().min(1).optional(),
        foodSaleKind: z.enum(["raw", "roasted", "cut", "piece", "plate"]).optional(),
        foodItem: z.string().trim().max(60).optional(),
        foodPricePerKg: z.number().positive().max(100000000).optional(),
        foodPriceTotal: z.number().positive().max(1000000000).optional(),
        foodExpectedWeightKg: z.number().positive().max(100000).optional(),
        payment: z.enum(["cash", "mpesa", "deni", "owner"]),
        customer: z.string().max(60).default(""),
        phone: z.string().max(20).default(""),
        round: z.string().max(64).default(""),
        operationId: z.string().uuid(),
        occurredAt: z.number().int().positive().optional(),
        syncedAt: z.number().int().positive().optional(),
        shiftId: z.string().max(100).optional(),
      })
      .superRefine((data, context) => {
        if (data.foodBatchId && !data.foodSaleKind) {
          context.addIssue({
            code: "custom",
            path: ["foodSaleKind"],
            message: "Choose the food sale type",
          });
        }
        if (data.foodBatchId && !["cash", "mpesa"].includes(data.payment)) {
          context.addIssue({
            code: "custom",
            path: ["payment"],
            message: "Food sales use Cash or M-Pesa; record meals separately",
          });
        }
        if (
          data.foodExpectedWeightKg !== undefined &&
          data.foodExpectedWeightKg !== Math.round(data.foodExpectedWeightKg * 1000) / 1000
        ) {
          context.addIssue({
            code: "custom",
            path: ["foodExpectedWeightKg"],
            message: "Expected weight supports up to 0.001 kg",
          });
        }
        if (data.weightKg === undefined) return;
        if (data.quantity !== 1) {
          context.addIssue({
            code: "custom",
            path: ["quantity"],
            message: "A weighed food sale has quantity one",
          });
        }
        if (data.weightKg !== Math.round(data.weightKg * 1000) / 1000) {
          context.addIssue({
            code: "custom",
            path: ["weightKg"],
            message: "Weight supports up to 0.001 kg",
          });
        }
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const params = {
      p_drink: data.drinkId,
      p_size: data.size,
      p_qty: data.quantity,
      p_pay: data.payment,
      p_who: data.customer,
      p_phone: data.phone,
      p_round: data.round,
      p_oid: data.operationId,
      p_occurred_at: data.occurredAt ?? null,
      p_synced_at: data.syncedAt ?? null,
      p_shift_id: data.shiftId ?? null,
    };
    if (data.foodBatchId) {
      return objectResult(
        await callRpc(context.supabase, "record_food_batch_sale_audited", {
          p_batch_id: data.foodBatchId,
          p_sale_kind: data.foodSaleKind,
          p_item: data.foodItem ?? "",
          p_quantity: data.quantity,
          p_weight_kg: data.weightKg ?? null,
          p_price_per_kg: data.foodPricePerKg ?? null,
          p_price_total: data.foodPriceTotal ?? null,
          p_pay: data.payment,
          p_who: data.customer,
          p_round: data.round,
          p_operation_id: data.operationId,
          p_occurred_at: data.occurredAt ?? null,
          p_synced_at: data.syncedAt ?? null,
          p_shift_id: data.shiftId ?? null,
          p_expected_weight_kg: data.foodExpectedWeightKg ?? null,
        }),
      );
    }
    if (data.weightKg) {
      return objectResult(
        await callRpc(context.supabase, "record_food_sale_timed", {
          ...params,
          p_weight: data.weightKg,
        }),
      );
    }
    const { data: result, error } = await context.supabase.rpc("record_sale_timed", params);
    if (error) throw new Error(error.message);
    return result;
  });

export const returnSale = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        saleId: z.number().int().positive(),
        reason: z.string().max(120).default(""),
        approvedBy: z.string().max(60).default(""),
        operationId: z.string().uuid().optional(),
        occurredAt: z.number().int().positive().optional(),
        syncedAt: z.number().int().positive().optional(),
        shiftId: z.string().max(100).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("record_return_timed", {
      p_sale_id: data.saleId,
      p_reason: data.reason,
      p_approved_by: data.approvedBy,
      p_oid: data.operationId ?? crypto.randomUUID(),
      p_occurred_at: data.occurredAt ?? null,
      p_synced_at: data.syncedAt ?? null,
      p_shift_id: data.shiftId ?? null,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const recordRestock = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        drinkId: z.string().min(1),
        quantity: z.number().positive().max(100000),
        note: z.string().max(120).default(""),
        operationId: z.string().uuid(),
        // Was this stock bought with cash out of the drawer? Feeds the
        // shift's expected-cash equation (sql-migrations/009).
        paidFromDrawer: z.boolean().default(false),
        paidCost: z.number().int().min(0).max(100_000_000).default(0),
        /** Food restocks carry the exact total paid, not a rounded unit cost. */
        totalCost: z.number().int().min(0).max(1_000_000_000).optional(),
        funding: z.enum(["drawer", "mpesa", "owner"]).optional(),
        occurredAt: z.number().int().positive().optional(),
        syncedAt: z.number().int().positive().optional(),
        shiftId: z.string().max(100).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const funding = data.funding ?? (data.paidFromDrawer ? "drawer" : "owner");
    const params = {
      p_drink: data.drinkId,
      p_qty: data.quantity,
      p_note: data.note,
      p_oid: data.operationId,
      p_funding: funding,
      p_amount: data.paidCost,
      p_occurred_at: data.occurredAt ?? null,
      p_synced_at: data.syncedAt ?? null,
      p_shift_id: data.shiftId ?? null,
    };
    if (data.totalCost !== undefined) {
      return objectResult(
        await callRpc(context.supabase, "record_food_restock_funded", {
          ...params,
          p_supplier: "",
          p_total_cost: data.totalCost,
        }),
      );
    }
    const { data: result, error } = await context.supabase.rpc("record_restock_funded", params);
    if (error) throw new Error(error.message);
    return result;
  });

// Owner cash taken out of the drawer (owner-only on the server). Lands in
// whatever shift window is open by time — same class as returns and debt
// payments — so the close equation subtracts it wherever it happened.
export const recordOwnerCashTake = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        amount: z.number().int().positive().max(100_000_000),
        note: z.string().max(120).default(""),
        operationId: z.string().uuid(),
        occurredAt: z.number().int().positive().optional(),
        syncedAt: z.number().int().positive().optional(),
        shiftId: z.string().max(100).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("record_owner_cash_take_timed", {
      p_amount: data.amount,
      p_note: data.note,
      p_oid: data.operationId,
      p_occurred_at: data.occurredAt ?? null,
      p_synced_at: data.syncedAt ?? null,
      p_shift_id: data.shiftId ?? null,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const adjustDebt = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        name: z.string().trim().min(1).max(60),
        amount: z.number().int().positive().max(10000000),
        action: z.enum(["add", "payment"]),
        method: z.enum(["cash", "mpesa"]).default("cash"),
        items: z
          .array(
            z.object({
              description: z.string().trim().min(1).max(120),
              quantity: z.number().int().positive().max(1_000_000),
              amount: z.number().int().positive().max(100_000_000),
            }),
          )
          .max(50)
          .optional(),
        operationId: z.string().uuid().optional(),
        occurredAt: z.number().int().positive().optional(),
        syncedAt: z.number().int().positive().optional(),
        shiftId: z.string().max(100).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const operationId = data.operationId ?? crypto.randomUUID();
    const hasItemizedPayload = data.items !== undefined;
    const items = data.items ?? [];

    if (data.action === "add" && hasItemizedPayload) {
      if (items.length === 0) throw new Error("Add at least one book entry.");
      const total = legacyDebtTotal(items);
      if (!Number.isSafeInteger(total) || total <= 0 || total > 2_147_483_647) {
        throw new Error("The legacy debt total is too large.");
      }
      if (total !== data.amount) {
        throw new Error("The item total does not match the debt amount.");
      }
      return objectResult(
        await callRpc(context.supabase, "adjust_legacy_debt_timed", {
          p_name: data.name,
          p_items: items,
          p_oid: operationId,
          p_occurred_at: data.occurredAt ?? null,
          p_synced_at: data.syncedAt ?? null,
          p_shift_id: data.shiftId ?? null,
        }),
      );
    }

    if (data.action === "payment" && items.length > 0) {
      throw new Error("Book entries can only be added as debt, not as a payment.");
    }

    const { data: result, error } = await context.supabase.rpc("adjust_customer_debt_timed", {
      p_name: data.name,
      p_amount: data.amount,
      p_action: data.action,
      p_method: data.method,
      p_oid: operationId,
      p_occurred_at: data.occurredAt ?? null,
      p_synced_at: data.syncedAt ?? null,
      p_shift_id: data.shiftId ?? null,
    });
    if (error) throw new Error(error.message);
    return result;
  });

// Owner (or any bar member) adds/corrects a debtor's phone number from
// the Debts page — the number to call when the bartender is away.
export const setDebtPhone = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        name: z.string().trim().min(1).max(60),
        phone: z.string().max(20).default(""),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("set_debt_phone", {
      p_name: data.name,
      p_phone: data.phone,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const saveStocktake = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        counts: z.record(z.string(), z.number().min(0)),
        note: z.string().max(120).default(""),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("save_stocktake", {
      p_counts: data.counts,
      p_note: data.note,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const shiftLock = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ shiftId: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("shift_lock", {
      p_shift_id: data.shiftId,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const shiftUnlock = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ shiftId: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("shift_unlock", {
      p_shift_id: data.shiftId,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const verifyShiftPin = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z.object({ shiftId: z.string().min(1), pin: z.string().min(1) }).parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("verify_shift_pin", {
      p_shift_id: data.shiftId,
      p_pin: data.pin,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const saveReturn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        saleId: z.number().int().positive(),
        reason: z.string().max(120).default(""),
        approvedBy: z.string().max(60).default(""),
        operationId: z.string().uuid().optional(),
        occurredAt: z.number().int().positive().optional(),
        syncedAt: z.number().int().positive().optional(),
        shiftId: z.string().max(100).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("save_return_timed", {
      p_sale_id: data.saleId,
      p_reason: data.reason,
      p_approved_by: data.approvedBy,
      p_oid: data.operationId ?? crypto.randomUUID(),
      p_occurred_at: data.occurredAt ?? null,
      p_synced_at: data.syncedAt ?? null,
      p_shift_id: data.shiftId ?? null,
    });
    if (error) throw new Error(error.message);
    return result;
  });

// Expected till totals for one shift — powers the pre-filled close-shift
// form (the human still counts; this is only the starting point).
export const shiftExpected = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ shiftId: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("shift_expected_totals", {
      p_shift_id: data.shiftId,
    });
    if (error) throw new Error(error.message);
    return result as {
      expected_cash: number;
      expected_mpesa: number;
      expected_deni: number;
      expected_owner: number;
      till_restocks: number;
      owner_cash: number;
    };
  });

export const setShift = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        action: z.enum(["open", "count", "close"]),
        id: z.string().optional(),
        // Handover extras: numbers (legacy) plus free-text notes such as
        // variance_note, which record_shift requires when counted totals
        // differ from the system's expectation.
        counts: z.record(z.string(), z.union([z.number().min(0), z.string().max(300)])).default({}),
        cash: z.number().int().min(0).default(0),
        mpesa: z.number().int().min(0).default(0),
        debt: z.number().int().min(0).default(0),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const profile = await getProfile(context.supabase, context.userId);
    const role = await getRole(context.supabase, context.userId);
    if (!profile.bar_id || !role || role === "admin") throw new Error("A bar account is required.");
    if (data.action !== "open" && !data.id) throw new Error("Choose the shift to count or close.");
    const { data: result, error } = await context.supabase.rpc("record_shift", {
      p_action: data.action,
      p_id: data.id ?? "",
      p_counts: data.counts,
      p_cash: data.cash,
      p_mpesa: data.mpesa,
      p_debt: data.debt,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const updateAccountProfile = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({ name: z.string().trim().min(1).max(60), phone: z.string().max(24).default("") })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("update_account_profile", {
      p_name: data.name,
      p_phone: data.phone,
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const renameBar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ name: z.string().trim().min(1).max(60) }).parse(input))
  .handler(async ({ data, context }) => {
    const { barId } = await requireOwnerDesk(context.supabase, context.userId);
    const { data: bar, error } = await context.supabase
      .from("bars")
      .update({ name: data.name })
      .eq("id", barId)
      .select("id,name")
      .single();
    if (error) throw new Error(error.message);
    return bar;
  });

export const regenerateJoinCode = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await requireOwnerDesk(context.supabase, context.userId);
    const { data: result, error } = await context.supabase.rpc("regenerate_bar_join_code");
    if (error) throw new Error(error.message);
    return result;
  });

export const startNewDay = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await requireOwnerDesk(context.supabase, context.userId);
    const { data: result, error } = await context.supabase.rpc("start_new_business_day");
    if (error) throw new Error(error.message);
    return result;
  });

export const recordWaste = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        drinkId: z.string().min(1),
        quantity: z.number().positive().max(100000),
        // A reason is mandatory: waste is the one stock-out staff control,
        // and "waste" must never be a silent write-off.
        note: z.string().trim().min(1, "Add a reason for the stock loss").max(120),
        reason: z.string().max(120).optional(),
        operationId: z.string().uuid(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("record_waste", {
      p_drink: data.drinkId,
      p_qty: data.quantity,
      p_note: data.note,
      p_oid: data.operationId,
      p_reason: data.reason ?? "",
    });
    if (error) throw new Error(error.message);
    return result;
  });

export const manageBarrels = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        drinkId: z.string().min(1),
        action: z.enum(["add", "set", "tap"]),
        quantity: z.number().int().min(0).max(100000).default(0),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { data: result, error } = await context.supabase.rpc("manage_barrel_stock", {
      p_drink_id: data.drinkId,
      p_action: data.action,
      p_quantity: data.quantity,
    });
    if (error) throw new Error(error.message);
    return result;
  });

// ---------------------------------------------------------------------------
// Staff passcodes — the phone + passcode staff login door.
// Hashing uses WebCrypto PBKDF2 so this module stays bundle-safe (no
// node:crypto), and all passcode material lives in staff_passcodes, a
// service-role-only table (see sql-migrations/004).
// ---------------------------------------------------------------------------

const PASSCODE_ITERATIONS = 100_000;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

async function derivePasscodeBits(
  passcode: string,
  salt: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passcode),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PASSCODE_ITERATIONS },
    key,
    256,
  );
  return new Uint8Array(bits);
}

async function hashPasscode(passcode: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `${bytesToHex(salt)}:${bytesToHex(await derivePasscodeBits(passcode, salt))}`;
}

async function verifyPasscode(passcode: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(":");
  if (!saltHex || !hashHex) return false;
  const expected = hexToBytes(hashHex);
  const actual = await derivePasscodeBits(passcode, hexToBytes(saltHex));
  if (actual.length !== expected.length) return false;
  // Constant-time comparison.
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= (actual[i] ?? 0) ^ (expected[i] ?? 0);
  return diff === 0;
}

// Public server fn: the landing page has no session yet. Rate limiting is
// per staff row (5 tries → 15-minute lock) and runs before any credential
// is revealed.
export const staffLogin = createServerFn({ method: "POST" })
  .inputValidator((input) => {
    const parsed = z
      .object({
        phone: z.string().min(7).max(24),
        passcode: z.string().regex(/^\d{6}$/, "Passcode must be exactly 6 digits"),
      })
      .safeParse(input);
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? "Check the phone number and passcode.");
    }
    return parsed.data;
  })
  .handler(async ({ data }) => {
    const supabaseAdmin = await adminClient();
    const phone = normalizeKenyanPhone(data.phone);
    const { data: matches, error } = await supabaseAdmin
      .from("staff_roster")
      .select("id, auth_user_id")
      .like("phone", `%${phone}`);
    if (error) throw new Error("Staff login is temporarily unavailable. Try again shortly.");
    if (!matches || matches.length === 0) {
      throw new Error("No staff account matches that phone number.");
    }
    const { data: passcodeRows, error: pcError } = await supabaseAdmin
      .from("staff_passcodes")
      .select("staff_id, passcode_hash, attempts, locked_until")
      .in(
        "staff_id",
        matches.map((row) => row.id),
      );
    if (pcError) throw new Error("Staff login is temporarily unavailable. Try again shortly.");
    if (!passcodeRows || passcodeRows.length === 0) {
      throw new Error("Your passcode isn't set up yet. Ask the bar owner to set it.");
    }

    // Multi-tenant: one phone can be rostered in several bars. Candidates
    // pair each roster row with its passcode row, and the passcode itself
    // decides which tenant's door opens — an employee can only ever land
    // on the bar whose code they hold.
    const candidates = matches.flatMap((account) => {
      const pc = passcodeRows.find((row) => row.staff_id === account.id);
      return pc ? [{ account, pc }] : [];
    });
    if (candidates.length === 0) {
      throw new Error("Your passcode isn't set up yet. Ask the bar owner to set it.");
    }

    const now = Date.now();
    // Expired locks: give each tenant's row a fresh attempt window.
    for (const candidate of candidates) {
      if (candidate.pc.locked_until && candidate.pc.locked_until <= now) {
        await supabaseAdmin
          .from("staff_passcodes")
          .update({ attempts: 0, locked_until: null })
          .eq("staff_id", candidate.pc.staff_id);
        candidate.pc.attempts = 0;
        candidate.pc.locked_until = null;
      }
    }

    // Verify against every candidate: prefer an unlocked match, remember a
    // locked match so the message reports the lock instead of a miss.
    let unlockedMatch: (typeof candidates)[number] | undefined;
    let lockedMatch: (typeof candidates)[number] | undefined;
    for (const candidate of candidates) {
      if (!(await verifyPasscode(data.passcode, candidate.pc.passcode_hash))) continue;
      if (candidate.pc.locked_until && now < candidate.pc.locked_until) {
        lockedMatch ??= candidate;
      } else {
        unlockedMatch = candidate;
        break;
      }
    }

    if (unlockedMatch) {
      await supabaseAdmin
        .from("staff_passcodes")
        .update({ attempts: 0, locked_until: null })
        .eq("staff_id", unlockedMatch.pc.staff_id);
      const account = unlockedMatch.account;
      if (!account.auth_user_id) {
        throw new Error(
          "Your login isn't activated yet. Ask the bar owner to reset your passcode.",
        );
      }
      const { data: userData, error: userError } = await supabaseAdmin.auth.admin.getUserById(
        account.auth_user_id,
      );
      if (userError || !userData?.user?.email) {
        throw new Error("Your login can't be reached. Ask the bar owner to reset your passcode.");
      }
      return { email: userData.user.email };
    }

    if (lockedMatch) {
      const minutes = Math.ceil(((lockedMatch.pc.locked_until ?? 0) - now) / 60_000);
      throw new Error(
        `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
      );
    }

    // Wrong code: each matching tenant row keeps its own 5-try window.
    let shortestLeft = 5;
    for (const candidate of candidates) {
      if (candidate.pc.locked_until && now < candidate.pc.locked_until) continue;
      const attempts = candidate.pc.attempts + 1;
      if (attempts >= 5) {
        await supabaseAdmin
          .from("staff_passcodes")
          .update({ attempts: 0, locked_until: now + 15 * 60_000 })
          .eq("staff_id", candidate.pc.staff_id);
        shortestLeft = 0;
      } else {
        await supabaseAdmin
          .from("staff_passcodes")
          .update({ attempts })
          .eq("staff_id", candidate.pc.staff_id);
        shortestLeft = Math.min(shortestLeft, 5 - attempts);
      }
    }
    if (shortestLeft <= 0) {
      throw new Error("Too many attempts. Try again in 15 minutes.");
    }
    throw new Error(
      `Incorrect passcode. ${shortestLeft} attempt${shortestLeft === 1 ? "" : "s"} left.`,
    );
  });

export const saveStaff = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        id: z.string().optional(),
        name: z.string().trim().min(1).max(60),
        phone: z.string().min(7).max(24),
        remove: z.boolean().default(false),
        //6-digit owner-assigned code; required when creating (enforced in
        // the handler), optional on edit — blank keeps the current one.
        passcode: z
          .string()
          .regex(/^\d{6}$/, "Passcode must be exactly 6 digits")
          .optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { barId } = await requireOwnerDesk(context.supabase, context.userId);
    const supabaseAdmin = await adminClient();
    if (data.remove && data.id) {
      const { data: removed, error } = await context.supabase
        .from("staff_roster")
        .delete()
        .eq("id", data.id)
        .eq("bar_id", barId)
        .select("auth_user_id")
        .single();
      if (error) throw new Error(error.message);
      // Removing a staff member must revoke their door: role + bar link go
      // with the roster row (the passcode row cascades). The auth account
      // itself is kept so nothing irreversible happens by accident.
      if (removed?.auth_user_id) {
        await supabaseAdmin.from("user_roles").delete().eq("user_id", removed.auth_user_id);
        await supabaseAdmin
          .from("profiles")
          .update({ bar_id: null })
          .eq("id", removed.auth_user_id);
      }
      return { ok: true };
    }

    let row: Tables<"staff_roster">;
    if (data.id) {
      const { data: updated, error } = await context.supabase
        .from("staff_roster")
        .update({
          full_name: data.name,
          phone: data.phone,
          // Blank passcode keeps the current code (and its visible copy).
          ...(data.passcode ? { passcode_plain: data.passcode } : {}),
        })
        .eq("id", data.id)
        .eq("bar_id", barId)
        .select("*")
        .single();
      if (error) throw new Error(error.message);
      row = updated;
    } else {
      if (!data.passcode) {
        throw new Error("Set a 6-digit passcode for the new staff member.");
      }
      const { data: created, error } = await context.supabase
        .from("staff_roster")
        .insert({
          bar_id: barId,
          full_name: data.name,
          phone: data.phone,
          passcode_plain: data.passcode,
        })
        .select("*")
        .single();
      if (error) throw new Error(error.message);
      row = created;
    }

    if (data.passcode) {
      const storedHash = await hashPasscode(data.passcode);
      let authUserId = row.auth_user_id;
      if (authUserId) {
        // Existing account: the passcode becomes the account password, so
        // the client can exchange phone + passcode for a real session.
        const { error } = await supabaseAdmin.auth.admin.updateUserById(authUserId, {
          password: data.passcode,
        });
        if (error) {
          throw new Error(`Passcode saved, but the login credential failed: ${error.message}`);
        }
      } else {
        // New account: provision a hidden login identity for the staff door.
        const { data: createdUser, error } = await supabaseAdmin.auth.admin.createUser({
          email: `staff-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}@kaunta.app`,
          password: data.passcode,
          email_confirm: true,
        });
        if (error || !createdUser.user) {
          throw new Error(error?.message ?? "Could not create the staff login.");
        }
        authUserId = createdUser.user.id;
        const { error: linkError } = await supabaseAdmin
          .from("staff_roster")
          .update({ auth_user_id: authUserId })
          .eq("id", row.id);
        if (linkError) throw new Error(linkError.message);
        row.auth_user_id = authUserId;
        const { data: existingRole } = await supabaseAdmin
          .from("user_roles")
          .select("user_id")
          .eq("user_id", authUserId)
          .maybeSingle();
        if (!existingRole) {
          const { error: roleError } = await supabaseAdmin
            .from("user_roles")
            .insert({ user_id: authUserId, role: "staff" });
          if (roleError) throw new Error(roleError.message);
        }
      }
      // Mirror name/phone onto the profile, same as claim_staff_account does.
      const { error: profileError } = await supabaseAdmin
        .from("profiles")
        .update({ bar_id: barId, full_name: data.name, phone: data.phone })
        .eq("id", authUserId);
      if (profileError) throw new Error(profileError.message);
      const { error: pcError } = await supabaseAdmin.from("staff_passcodes").upsert(
        {
          staff_id: row.id,
          passcode_hash: storedHash,
          attempts: 0,
          locked_until: null,
          updated_at: Date.now(),
        },
        { onConflict: "staff_id" },
      );
      if (pcError) throw new Error(pcError.message);
    }
    return row;
  });

export const createManualPaymentRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        packageId: z.string().trim().min(1).max(20),
        reference: z.string().trim().min(5).max(40),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    await requireBarOwner(context.supabase, context.userId);
    const result = objectResult(
      await callRpc(context.supabase, "create_manual_payment_request", {
        p_package_id: data.packageId,
        p_ref: data.reference,
      }),
    );
    if (typeof result["error"] === "string") throw new Error(result["error"]);
    return result;
  });

export const getPaymentInfo = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { barId } = await requireBarOwner(context.supabase, context.userId);
    const supabaseAdmin = await adminClient();
    const { data: bar, error: barError } = await context.supabase
      .from("bars")
      .select("id,slug,name")
      .eq("id", barId)
      .maybeSingle();
    if (barError || !bar) throw new Error("Payment details could not be loaded.");
    const [packagesValue, { isStkEnabled }] = await Promise.all([
      callRpc(supabaseAdmin, "list_subscription_packages"),
      import("@/lib/kaunta.mpesa.server"),
    ]);
    const packages = packageList(packagesValue);
    return {
      paybill: process.env["MPESA_TILL"] ?? "",
      account: bar.slug,
      packages,
      stkEnabled: isStkEnabled(),
    };
  });

export const requestStkPayment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        packageId: z.string().trim().min(1).max(20),
        phone: z.string().min(7).max(24),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { profile, barId } = await requireBarOwner(context.supabase, context.userId);
    const phone = normalizeMpesaPhone(data.phone);
    if (!phone) throw new Error("Enter a valid M-Pesa phone number.");
    const { assertStkEnabled, sendStkPush, StkPushError } =
      await import("@/lib/kaunta.mpesa.server");
    // Check configuration and the explicit opt-in before creating a pending row.
    assertStkEnabled();
    const { data: bar, error: barError } = await context.supabase
      .from("bars")
      .select("slug,name")
      .eq("id", barId)
      .single();
    if (barError || !bar) throw new Error("Payment details could not be loaded.");

    const request = objectResult(
      await callRpc(context.supabase, "create_stk_payment_request", {
        p_package_id: data.packageId,
        p_phone: phone,
      }),
    );
    if (typeof request["error"] === "string") throw new Error(request["error"]);
    const paymentId = request["payment_id"];
    const amount = Number(request["amount_ksh"]);
    const days = Number(request["days"]);
    if (typeof paymentId !== "string" || !Number.isInteger(amount) || amount <= 0 || days <= 0) {
      throw new Error("The payment request could not be created.");
    }

    let checkoutId: string;
    try {
      checkoutId = await sendStkPush({
        phone,
        amount,
        account: bar.slug,
        description: `MyKaunta ${days}-day prepaid package`,
      });
    } catch (error) {
      const ambiguous = !(error instanceof StkPushError) || error.ambiguous;
      if (!ambiguous) {
        // A definite provider rejection means no successful prompt needs to be
        // reconciled. Do not apply the same rule to a lost network response.
        await callRpc(context.supabase, "fail_stk_payment_request", {
          p_payment_id: paymentId,
        }).catch(() => undefined);
        throw error;
      }
      throw new Error(
        `M-Pesa could not confirm whether the prompt was sent. Payment ${paymentId} remains pending; contact an administrator before trying again.`,
      );
    }

    try {
      await callRpc(context.supabase, "attach_stk_checkout", {
        p_payment_id: paymentId,
        p_checkout_id: checkoutId,
      });
    } catch {
      // The prompt was already sent. Leave the row pending for administrator
      // review rather than incorrectly marking a possibly successful payment
      // as failed; the payment ID is included in the actionable error.
      throw new Error(
        `M-Pesa prompt was sent, but its checkout reference could not be saved. Contact an administrator with payment ${paymentId} and checkout ${checkoutId}; do not submit another prompt.`,
      );
    }
    return {
      ok: true,
      paymentId,
      checkoutId,
      phone,
      amount,
      ownerName: profile.full_name,
    };
  });

export const reviewManualPayment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        paymentId: z.string().trim().min(1).max(100),
        action: z.enum(["approve", "reject"]),
        packageId: z.string().trim().min(1).max(20).optional(),
        reason: z.string().trim().max(300).default(""),
      })
      .superRefine((value, context) => {
        if (value.action === "reject" && !value.reason) {
          context.addIssue({
            code: "custom",
            path: ["reason"],
            message: "Enter a reason for rejecting this payment",
          });
        }
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const result = objectResult(
      await callRpc(context.supabase, "review_manual_payment", {
        p_payment_id: data.paymentId,
        p_action: data.action,
        p_reason: data.reason,
        p_package_id: data.packageId ?? null,
      }),
    );
    if (typeof result["error"] === "string") throw new Error(result["error"]);
    return result;
  });

export const getAdminDashboard = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const supabaseAdmin = await adminClient();
    const [consoleValue, packagesValue] = await Promise.all([
      callRpc(supabaseAdmin, "get_admin_console", { p_now: Date.now() }),
      callRpc(supabaseAdmin, "list_subscription_packages"),
    ]);
    return {
      ...objectResult(consoleValue),
      packages: packageList(packagesValue),
    };
  });

export const getAdminBar = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ barId: z.string().trim().min(1).max(100) }).parse(input))
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const supabaseAdmin = await adminClient();
    const result = objectResult(
      await callRpc(supabaseAdmin, "get_admin_bar_detail", {
        p_bar_id: data.barId,
        p_now: Date.now(),
      }),
    );
    if (!result["bar"]) throw new Error("Bar not found.");
    return result;
  });

export const adminSetSubscription = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        barId: z.string().trim().min(1).max(100),
        action: z.enum(["activate", "suspend", "renew", "add_days", "reactivate"]),
        days: z.number().int().min(1).max(3650).optional(),
        reason: z.string().trim().max(500).optional(),
      })
      .superRefine((value, context) => {
        if (["suspend", "reactivate", "add_days"].includes(value.action) && !value.reason) {
          context.addIssue({
            code: "custom",
            path: ["reason"],
            message: "Enter a reason for this subscription action",
          });
        }
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const supabaseAdmin = await adminClient();
    return objectResult(
      await callRpc(supabaseAdmin, "admin_set_subscription_server_with_reason", {
        p_admin_id: context.userId,
        p_bar_id: data.barId,
        p_action: data.action,
        p_days: data.days ?? 30,
        p_price_ksh: null,
        p_reason: data.reason ?? "",
      }),
    );
  });

export const saveAnnouncement = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ body: z.string().trim().min(1).max(300) }).parse(input))
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const { data: user } = await context.supabase.auth.getUser();
    const { error } = await context.supabase
      .from("announcements")
      .insert({ body: data.body, posted_by: user.user?.email ?? "", active: true, bar_id: null });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const deleteAnnouncement = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ id: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const { error } = await context.supabase
      .from("announcements")
      .delete()
      .eq("id", data.id)
      .is("bar_id", null);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

const adminMessageInput = z.object({
  audience: z.enum(["all", "trial", "late", "quiet", "one"]),
  barId: z.string().trim().max(100).optional(),
  body: z.string().trim().min(1).max(500),
});

export const previewAdminMessage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => adminMessageInput.parse(input))
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const supabaseAdmin = await adminClient();
    return objectResult(
      await callRpc(supabaseAdmin, "admin_preview_message", {
        p_admin_id: context.userId,
        p_audience: data.audience,
        p_bar_id: data.barId ?? null,
        p_now: Date.now(),
      }),
    );
  });

export const sendAdminMessage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => adminMessageInput.parse(input))
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const supabaseAdmin = await adminClient();
    return objectResult(
      await callRpc(supabaseAdmin, "admin_send_message", {
        p_admin_id: context.userId,
        p_audience: data.audience,
        p_bar_id: data.barId ?? null,
        p_body: data.body,
        p_now: Date.now(),
      }),
    );
  });

export const addAdminNote = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        barId: z.string().trim().min(1).max(100),
        body: z.string().trim().min(1).max(1000),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const supabaseAdmin = await adminClient();
    return objectResult(
      await callRpc(supabaseAdmin, "admin_add_note", {
        p_admin_id: context.userId,
        p_bar_id: data.barId,
        p_body: data.body,
      }),
    );
  });

export const setAdminFollowUp = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        barId: z.string().trim().min(1).max(100),
        dueAt: z.number().int().positive(),
        note: z.string().trim().max(500).default(""),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const supabaseAdmin = await adminClient();
    return objectResult(
      await callRpc(supabaseAdmin, "admin_set_follow_up", {
        p_admin_id: context.userId,
        p_bar_id: data.barId,
        p_due_at: data.dueAt,
        p_note: data.note,
      }),
    );
  });

export const dismissAdminTask = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        action: z.enum(["done", "undo"]),
        taskKey: z.string().trim().min(1).max(200),
        barId: z.string().trim().min(1).max(100),
        conditionKey: z.string().trim().min(1).max(200),
        taskLabel: z.string().trim().max(160).default(""),
        reason: z.string().trim().max(500).default(""),
        note: z.string().trim().max(500).default(""),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const supabaseAdmin = await adminClient();
    return objectResult(
      await callRpc(supabaseAdmin, "admin_dismiss_task", {
        p_admin_id: context.userId,
        p_action: data.action,
        p_task_key: data.taskKey,
        p_bar_id: data.barId,
        p_condition_key: data.conditionKey,
        p_task_label: data.taskLabel,
        p_reason: data.reason,
        p_note: data.note,
      }),
    );
  });

export const resetAdminPassword = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        barId: z.string().trim().min(1).max(100),
        reason: z.string().trim().max(500).default(""),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    if ((await getRole(context.supabase, context.userId)) !== "admin")
      throw new Error("Systems administrator access is required.");
    const supabaseAdmin = await adminClient();
    const { data: bar, error: barError } = await supabaseAdmin
      .from("bars")
      .select("owner_id")
      .eq("id", data.barId)
      .maybeSingle();
    if (barError || !bar?.owner_id) throw new Error("Bar owner could not be found.");
    const { data: owner, error: ownerError } = await supabaseAdmin
      .from("profiles")
      .select("email")
      .eq("id", bar.owner_id)
      .maybeSingle();
    if (ownerError || !owner?.email)
      throw new Error("Owner email is missing; cannot send a reset.");

    let redirectTo: string | undefined;
    try {
      const { getRequest } = await import("@tanstack/react-start/server");
      const request = getRequest();
      if (request) redirectTo = new URL("/reset-password", request.url).toString();
    } catch {
      // The configured app URL below is the fallback for non-request callers.
    }
    if (!redirectTo && process.env["APP_URL"]) {
      redirectTo = `${process.env["APP_URL"].replace(/\/+$/, "")}/reset-password`;
    }
    const { error: resetError } = await context.supabase.auth.resetPasswordForEmail(
      owner.email,
      redirectTo ? { redirectTo } : undefined,
    );
    // Auth email delivery is external to Postgres. Record the attempt and its
    // result permanently rather than pretending the reset succeeded silently.
    await callRpc(supabaseAdmin, "admin_log_action", {
      p_admin_id: context.userId,
      p_action: "password_reset",
      p_entity_type: "bar",
      p_entity_id: data.barId,
      p_bar_id: data.barId,
      p_reason: data.reason,
      p_metadata: { email_sent: !resetError, error: resetError?.message ?? null },
    });
    if (resetError) throw new Error(resetError.message);
    return { ok: true };
  });

export const getSalesReport = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({ from: z.number().int().nonnegative(), until: z.number().int().positive() })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { barId } = await requireOwnerDesk(context.supabase, context.userId);
    const { data: sales, error } = await context.supabase
      .from("sales")
      .select("*")
      .eq("bar_id", barId)
      .gte("t", data.from)
      .lte("t", data.until)
      .order("t", { ascending: false })
      .limit(4001);
    if (error) throw new Error("The selected sales period could not be loaded.");
    const rows = sales ?? [];
    // One extra row lets callers tell a capped window from a complete one
    // instead of silently reporting a partial period as full.
    return { sales: rows.slice(0, 4000), truncated: rows.length > 4000 };
  });

// Owner-only cutover setup. The database derives the bar from the authenticated
// profile; the client never supplies another bar's opening balances.
export const setMoneyCutover = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        cutoverAt: z.number().int().positive(),
        cashOpening: z.number().int().nonnegative(),
        mpesaOpening: z.number().int().nonnegative(),
        note: z.string().max(300).default(""),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    await requireOwnerDesk(context.supabase, context.userId);
    const { data: result, error } = await context.supabase.rpc("set_money_cutover", {
      p_cutover_at: data.cutoverAt,
      p_cash_opening: data.cashOpening,
      p_mpesa_opening: data.mpesaOpening,
      p_note: data.note,
    });
    if (error) throw new Error(error.message);
    return result;
  });

// Manual drawer movements use the same append-only ledger as sales and
// restocks. The database derives the bar and enforces owner-only categories.
export const recordMoney = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        category: z.enum([
          "Cash added",
          "Staff lunch",
          "Transport",
          "Other expense",
          "M-Pesa charges",
          "Moved between cash and M-Pesa",
        ]),
        account: z.enum(["cash", "mpesa"]),
        counterAccount: z.enum(["cash", "mpesa"]).optional(),
        amount: z.number().int().positive().max(100_000_000),
        note: z.string().trim().min(1).max(300),
        occurredAt: z.number().int().positive().optional(),
        syncedAt: z.number().int().positive().optional(),
        shiftId: z.string().max(100).optional(),
        operationId: z.string().uuid().optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    await requireOwnerDesk(context.supabase, context.userId);
    const { data: result, error } = await context.supabase.rpc("record_money", {
      p_category: data.category,
      p_account: data.account,
      p_counter_account: data.counterAccount ?? null,
      p_amount: data.amount,
      p_note: data.note,
      p_occurred_at: data.occurredAt ?? null,
      p_synced_at: data.syncedAt ?? null,
      p_shift_id: data.shiftId ?? null,
      p_operation_id: data.operationId ?? crypto.randomUUID(),
    });
    if (error) throw new Error(error.message);
    return result;
  });

// Every money screen uses this one database calculation. It returns both
// account statements and never accepts a client-provided bar ID.
export const getMoneyStatement = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        from: z.number().int().nonnegative(),
        until: z.number().int().positive(),
      })
      .refine((input) => input.until > input.from, {
        message: "The statement end must be after its start.",
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { barId } = await requireOwnerDesk(context.supabase, context.userId);
    const { data: result, error } = await context.supabase.rpc("get_money_statement", {
      p_bar_id: barId,
      p_from: data.from,
      p_until: data.until,
    });
    if (error) throw new Error(error.message);
    return result as unknown as MoneyStatement;
  });
