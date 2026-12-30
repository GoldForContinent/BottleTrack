import type { Dashboard, Sale } from "@/components/screens/shared";
import type { Json } from "@/integrations/supabase/types";

/** Use the dashboard's server-function row shape, including serialized optionals. */
export type FoodProduct = Dashboard["drinks"][number];

export const FOOD_KINDS = ["meat", "cuts", "pieces", "plates"] as const;
export type FoodKind = (typeof FOOD_KINDS)[number];
export type FoodSaleKind = "raw" | "roasted" | "cut" | "piece" | "plate";
export type FoodPreparation = "choma" | "wet_fry" | "dry_fry";

export type FoodSettings = {
  raw_price_per_kg?: number;
  roasted_prices?: Partial<Record<"1/4" | "1/2" | "3/4" | "1", number>>;
  cuts_per_length?: number;
  price_per_cut?: number;
  pieces?: { name: string; price: number }[];
  plate_price?: number;
};

export type FoodBatch = {
  id: string;
  bar_id: string;
  product_id: string;
  food_kind: FoodKind;
  status: "open" | "finished";
  quantity: number;
  expected: number;
  remaining: number;
  unit: string;
  stock_unit: string;
  cost: number;
  unit_cost: number;
  details: Record<string, Json>;
  preparations: FoodPreparation[];
  who: string;
  created_by: string;
  created_at: number;
  finished_at: number | null;
  sold: number;
  left_over: number;
  spoiled: number;
  staff_eaten: number;
  owner_eaten: number;
  unexplained: number;
  written_off: number;
  expected_money: number;
  actual_money: number;
  difference: number;
  carry_forward: number;
  carried_from: string | null;
  operation_id: string | null;
  finish_operation_id: string | null;
};

export type FoodDashboard = {
  batches: FoodBatch[];
  products: FoodProduct[];
  legacyFood: FoodProduct[];
  plateSuggestions: Record<string, number>;
};

export type FoodReport = {
  sales: Sale[];
  raw: number;
  roasted: number;
  combined: number;
};

export const FOOD_KIND_LABELS: Record<FoodKind, string> = {
  meat: "Raw / roasted meat",
  cuts: "Cuts / mtura",
  pieces: "Named pieces",
  plates: "Plates",
};

export const ROASTED_RAW_WEIGHTS = {
  "1/4": 0.25,
  "1/2": 0.5,
  "3/4": 0.75,
  "1": 1,
} as const;

export type RoastedSize = keyof typeof ROASTED_RAW_WEIGHTS;

export function roastedRawWeight(size: string): number | null {
  return size in ROASTED_RAW_WEIGHTS ? ROASTED_RAW_WEIGHTS[size as RoastedSize] : null;
}

/** The warning is deliberately strict: exactly 10% is not a warning. */
export function foodPriceWarning(actualPerKg: number, setPerKg: number): boolean {
  if (!Number.isFinite(actualPerKg) || !Number.isFinite(setPerKg) || setPerKg <= 0) return false;
  return Math.abs(actualPerKg - setPerKg) / setPerKg > 0.1;
}

export function foodKindOf(drink: FoodProduct | undefined): FoodKind | null {
  if (!drink || drink.product_type !== "food_batch") return null;
  return FOOD_KINDS.includes(drink.food_kind as FoodKind) ? (drink.food_kind as FoodKind) : null;
}

export function foodSettingsOf(drink: FoodProduct | undefined): FoodSettings {
  const value = drink?.food_settings;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as unknown as FoodSettings)
    : {};
}

export function foodBatchNumber(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function normalizeFoodBatch(value: unknown): FoodBatch | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row["id"] !== "string" || typeof row["product_id"] !== "string") return null;
  const kind = row["food_kind"];
  if (!FOOD_KINDS.includes(kind as FoodKind)) return null;
  const details = row["details"];
  const preparations = Array.isArray(row["preparations"])
    ? row["preparations"].filter((item): item is FoodPreparation =>
        ["choma", "wet_fry", "dry_fry"].includes(String(item)),
      )
    : [];
  return {
    id: row["id"],
    bar_id: String(row["bar_id"] ?? ""),
    product_id: row["product_id"],
    food_kind: kind as FoodKind,
    status: row["status"] === "finished" ? "finished" : "open",
    quantity: foodBatchNumber(row["quantity"]),
    expected: foodBatchNumber(row["expected"]),
    remaining: foodBatchNumber(row["remaining"]),
    unit: String(row["unit"] ?? ""),
    stock_unit: String(row["stock_unit"] ?? ""),
    cost: foodBatchNumber(row["cost"]),
    unit_cost: foodBatchNumber(row["unit_cost"]),
    details:
      details && typeof details === "object" && !Array.isArray(details)
        ? (details as Record<string, Json>)
        : {},
    preparations,
    who: String(row["who"] ?? ""),
    created_by: String(row["created_by"] ?? ""),
    created_at: foodBatchNumber(row["created_at"]),
    finished_at:
      row["finished_at"] === null || row["finished_at"] === undefined
        ? null
        : foodBatchNumber(row["finished_at"]),
    sold: foodBatchNumber(row["sold"]),
    left_over: foodBatchNumber(row["left_over"]),
    spoiled: foodBatchNumber(row["spoiled"]),
    staff_eaten: foodBatchNumber(row["staff_eaten"]),
    owner_eaten: foodBatchNumber(row["owner_eaten"]),
    unexplained: foodBatchNumber(row["unexplained"]),
    written_off: foodBatchNumber(row["written_off"]),
    expected_money: foodBatchNumber(row["expected_money"]),
    actual_money: foodBatchNumber(row["actual_money"]),
    difference: foodBatchNumber(row["difference"]),
    carry_forward: foodBatchNumber(row["carry_forward"]),
    carried_from: typeof row["carried_from"] === "string" ? row["carried_from"] : null,
    operation_id: typeof row["operation_id"] === "string" ? row["operation_id"] : null,
    finish_operation_id:
      typeof row["finish_operation_id"] === "string" ? row["finish_operation_id"] : null,
  };
}

export function normalizeFoodDashboard(value: unknown): FoodDashboard {
  const row =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const suggestions = row["plateSuggestions"];
  const plateSuggestions: Record<string, number> = {};
  if (suggestions && typeof suggestions === "object" && !Array.isArray(suggestions)) {
    for (const [key, amount] of Object.entries(suggestions)) {
      const parsed = Number(amount);
      if (Number.isFinite(parsed)) plateSuggestions[key] = parsed;
    }
  }
  return {
    batches: Array.isArray(row["batches"])
      ? row["batches"].map(normalizeFoodBatch).filter((batch): batch is FoodBatch => batch !== null)
      : [],
    products: Array.isArray(row["products"]) ? (row["products"] as FoodProduct[]) : [],
    legacyFood: Array.isArray(row["legacyFood"]) ? (row["legacyFood"] as FoodProduct[]) : [],
    plateSuggestions,
  };
}

export function normalizeFoodReport(value: unknown): FoodReport {
  const row =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    sales: Array.isArray(row["sales"]) ? (row["sales"] as Sale[]) : [],
    raw: foodBatchNumber(row["raw"]),
    roasted: foodBatchNumber(row["roasted"]),
    combined: foodBatchNumber(row["combined"]),
  };
}
