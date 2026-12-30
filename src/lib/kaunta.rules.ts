import type { Tables } from "@/integrations/supabase/types";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const TRIAL_DURATION_MS = 7 * DAY_MS;
export const GRACE_DURATION_MS = 2 * DAY_MS;
export const SHIFT_GRACE_DURATION_MS = 2 * DAY_MS;

export type SubscriptionStatus =
  "trial" | "active" | "grace" | "owner_locked" | "shifts_blocked" | "suspended";

export type SubscriptionPackage = {
  id: string;
  days: number;
  amount_ksh: number;
  label: string;
};

/** Public marketing mirror of the server catalog in migration 016. */
export const PREPAID_PACKAGES: readonly SubscriptionPackage[] = [
  { id: "1d", days: 1, amount_ksh: 35, label: "1 day" },
  { id: "3d", days: 3, amount_ksh: 105, label: "3 days" },
  { id: "5d", days: 5, amount_ksh: 175, label: "5 days" },
  { id: "7d", days: 7, amount_ksh: 240, label: "7 days" },
  { id: "30d", days: 30, amount_ksh: 999, label: "30 days" },
];

export type SubscriptionAccess = {
  end: number;
  status: SubscriptionStatus;
  owner_locked: boolean;
  shifts_blocked: boolean;
};

/**
 * The two expiry windows are deliberately different. During the first two
 * days after expiry the owner can still use reports. During the next two days
 * reports are locked, but an already-open shift may continue to take sales.
 * New shifts remain available until the second window closes as well.
 */
export function getSubscriptionAccess(
  trialEndsAt: number | null,
  currentPeriodEnd: number | null,
  now: number,
  storedStatus: string | null = null,
): SubscriptionAccess {
  const end = Math.max(trialEndsAt ?? 0, currentPeriodEnd ?? 0);
  const inactive = (): SubscriptionAccess => ({
    end: 0,
    status: "suspended",
    owner_locked: true,
    shifts_blocked: true,
  });

  if (storedStatus === "suspended" || end <= 0) return inactive();
  if (now <= end) {
    return {
      end,
      status: storedStatus === "trial" && !currentPeriodEnd ? "trial" : "active",
      owner_locked: false,
      shifts_blocked: false,
    };
  }
  if (now <= end + GRACE_DURATION_MS) {
    return { end, status: "grace", owner_locked: false, shifts_blocked: false };
  }
  if (now <= end + GRACE_DURATION_MS + SHIFT_GRACE_DURATION_MS) {
    return { end, status: "owner_locked", owner_locked: true, shifts_blocked: false };
  }
  return { end, status: "shifts_blocked", owner_locked: true, shifts_blocked: true };
}

export function getSubscriptionStatus(
  trialEndsAt: number | null,
  currentPeriodEnd: number | null,
  now: number,
  storedStatus: string | null = null,
): SubscriptionStatus {
  return getSubscriptionAccess(trialEndsAt, currentPeriodEnd, now, storedStatus).status;
}

/** Human-readable remaining trial time for the owner desk. Round up to the
 * next hour so a nearly expired trial never displays as already finished. */
export function formatTrialRemaining(end: number, now: number): string {
  const totalHours = Math.max(0, Math.ceil((end - now) / (60 * 60 * 1000)));
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const hourLabel = `${hours} hour${hours === 1 ? "" : "s"}`;
  if (days === 0) return hourLabel;
  return `${days} day${days === 1 ? "" : "s"}${hours ? ` ${hourLabel}` : ""}`;
}

/** Daraja uses the full international number; staff roster codes use the
 * nine-digit local form returned by normalizeKenyanPhone below. */
export function normalizeMpesaPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (/^07[0-9]{8}$/.test(digits)) return `254${digits.slice(1)}`;
  if (/^7[0-9]{8}$/.test(digits)) return `254${digits}`;
  if (/^254[0-9]{9}$/.test(digits)) return digits;
  return "";
}

export function formatKes(amount: number): string {
  return `KES ${Math.round(amount || 0).toLocaleString("en-KE")}`;
}

export function normalizeKenyanPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  return digits.slice(-9);
}

export function stockUnits(drink: { stock_ml: number; size: number; keg: number }): number {
  if (drink.keg === 1) return Math.max(0, drink.stock_ml);
  const size = Number(drink.size);
  // Never turn an invalid pack/bottle size into a different unit by dividing
  // by an invented fallback. Invalid stock is shown as unavailable instead.
  if (!Number.isFinite(size) || size <= 0) return 0;
  return Math.max(0, drink.stock_ml / size);
}

export type ProductCategory = "bottle" | "keg" | "pack" | "food";
export type FoodMode = "weight" | "portion";

type ProductKind = {
  keg: number;
  goods: number;
  product_type?: string | null;
};

/** The UI category is explicit; the flags remain for old rows and RPC clients. */
export function productCategory(drink: ProductKind): ProductCategory {
  if (drink.keg === 1 || drink.product_type === "keg") return "keg";
  if (
    drink.goods === 1 ||
    drink.product_type === "pack" ||
    drink.product_type === "food" ||
    drink.product_type === "food_batch"
  ) {
    return drink.product_type === "food" || drink.product_type === "food_batch" ? "food" : "pack";
  }
  return "bottle";
}

export function packSize(drink: { size: number }): number {
  const size = Number(drink.size);
  if (!Number.isFinite(size) || size <= 0 || !Number.isInteger(size)) {
    throw new RangeError("Pieces inside must be a positive whole number");
  }
  return size;
}

export function packEquivalent(packs: number, loosePieces: number, size: number): number {
  if (!Number.isFinite(packs) || !Number.isFinite(loosePieces) || packs < 0 || loosePieces < 0) {
    throw new RangeError("Pack and loose-piece counts cannot be negative");
  }
  return packs + loosePieces / packSize({ size });
}

export function packStockParts(drink: { stock_ml: number; size: number }): {
  packs: number;
  pieces: number;
  totalPieces: number;
} {
  const totalPieces = Math.max(0, drink.stock_ml || 0);
  const size = packSize(drink);
  const packs = Math.floor((totalPieces + 0.000001) / size);
  const pieces = Math.max(0, Math.round(totalPieces - packs * size));
  return { packs, pieces, totalPieces };
}

export function tryPackStockParts(drink: {
  stock_ml: number;
  size: number;
}): ReturnType<typeof packStockParts> | null {
  try {
    return packStockParts(drink);
  } catch {
    return null;
  }
}

function pluralize(label: string, count: number): string {
  if (!label) return label;
  const lower = label.toLowerCase();
  if (count === 1) {
    // Legacy product rows and the form both commonly store plural labels.
    if (lower.endsWith("ies") && label.length > 3) {
      return `${label.slice(0, -3)}y`;
    }
    if (/(ches|shes|xes|zes|sses|buses)$/i.test(label)) return label.slice(0, -2);
    if (lower.endsWith("s") && !lower.endsWith("ss")) return label.slice(0, -1);
    return label;
  }
  if (/(s|es)$/i.test(label)) return label;
  if (/(box|ch|sh|x|z)$/i.test(label)) return `${label}es`;
  if (/y$/i.test(label)) return `${label.slice(0, -1)}ies`;
  return `${label}s`;
}

function quantityLabel(value: number): string {
  return value.toLocaleString("en-KE", { maximumFractionDigits: 3 });
}

/** One label everywhere stock is shown: packs + loose pieces for pack items. */
export function formatStockLabel(drink: Tables<"drinks">): string {
  const category = productCategory(drink);
  if (category === "keg") return `${quantityLabel(stockUnits(drink))} ml`;
  if (category === "pack") {
    try {
      const { packs, pieces } = packStockParts(drink);
      const packLabel = drink.unit || "pack";
      const pieceLabel = drink.sub_unit || "piece";
      return `${packs} ${pluralize(packLabel, packs)} + ${pieces} ${pluralize(pieceLabel, pieces)}`;
    } catch {
      return "Pack size needs repair";
    }
  }
  if (category === "food") {
    const units = stockUnits(drink);
    const unit = drink.unit === "kg" ? "kg" : pluralize(drink.unit || "portion", units);
    return `${quantityLabel(units)} ${unit}`;
  }
  const units = stockUnits(drink);
  return `${quantityLabel(units)} ${pluralize(drink.unit || "units", units)}`;
}

export function productDescription(drink: Tables<"drinks">): string {
  const category = productCategory(drink);
  if (category === "keg") return "Keg";
  if (category === "pack") {
    try {
      return `${drink.unit || "Pack"} · ${packSize(drink)} pieces per pack`;
    } catch {
      return `${drink.unit || "Pack"} · check pieces inside`;
    }
  }
  if (category === "food") {
    if (drink.product_type === "food_batch" || drink.food_mode === "batch") return "Food · batches";
    return drink.food_mode === "weight" ? "Food · by weight" : "Food · portions";
  }
  return `${drink.size} ml bottle`;
}

type DrinkRow = Tables<"drinks">;

/** Which portions of a product can be sold, at what price, in menu order. */
export function portionOptions(
  drink: DrinkRow,
): { value: string; label: string; price: number; customWeight?: boolean }[] {
  if (drink.keg === 1) {
    if (!Array.isArray(drink.cups)) return [];
    return drink.cups.flatMap((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const label = entry["label"];
      const price = entry["price"];
      if (typeof label !== "string" || typeof price !== "number") return [];
      return [{ value: `cup${index}`, label, price }];
    });
  }
  if (drink.goods === 1 && !drink.product_type) {
    // Compatibility for rows written before product_type was introduced.
    const options = [{ value: "unit", label: drink.unit || "Unit", price: drink.full_price }];
    if (drink.shot_ml > 0 && drink.shot_price > 0)
      options.push({ value: "sub", label: drink.sub_unit || "Single", price: drink.shot_price });
    return options.filter((option) => option.price > 0);
  }
  if (productCategory(drink) === "pack") {
    // A pack cannot be sold through a fallback conversion. Invalid legacy
    // rows stay visible in Stock for repair instead of offering a bad portion.
    try {
      packSize(drink);
    } catch {
      return [];
    }
    const validPieceState =
      (drink.shot_ml === 0 && drink.shot_price === 0) ||
      (drink.shot_ml === 1 && drink.shot_price > 0 && Boolean(drink.sub_unit?.trim()));
    if (!validPieceState || drink.full_price < 0) return [];
    const options = [
      {
        value: "unit",
        label: `Whole ${drink.unit || "pack"}`,
        price: drink.full_price,
      },
    ];
    if (drink.shot_ml === 1 && drink.shot_price > 0)
      options.push({
        value: "sub",
        label: drink.sub_unit || "Single piece",
        price: drink.shot_price,
      });
    return options.filter((option) => option.price > 0);
  }
  if (productCategory(drink) === "food") {
    if (!Array.isArray(drink.cups)) return [];
    return drink.cups.flatMap((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const label = entry["label"];
      const ml = entry["ml"];
      const price = entry["price"];
      if (
        typeof label !== "string" ||
        typeof ml !== "number" ||
        ml <= 0 ||
        typeof price !== "number" ||
        price <= 0
      ) {
        return [];
      }
      return [
        {
          value: `food${index}`,
          label,
          price,
          customWeight: entry["customWeight"] === true,
        },
      ];
    });
  }
  const options = [{ value: "full", label: "Full", price: drink.full_price }];
  if (drink.divisible === 1 && drink.half_price > 0)
    options.push({ value: "half", label: "Half", price: drink.half_price });
  if (drink.divisible === 1 && drink.quarter_price > 0)
    options.push({ value: "quarter", label: "Quarter", price: drink.quarter_price });
  if (drink.shot_ml > 0 && drink.shot_price > 0)
    options.push({ value: "shot", label: "Shot", price: drink.shot_price });
  return options.filter((option) => option.price > 0);
}

/** Human-readable portion names for historical sales and exports. Bottle and
 * keg values intentionally retain their existing wire-format labels. */
export function portionLabel(drink: DrinkRow | undefined, value: string): string {
  if (!drink) return value;
  const category = productCategory(drink);
  if (category !== "pack" && category !== "food") return value;
  const option = portionOptions(drink).find((item) => item.value === value);
  if (option) return option.label;
  if (category === "food") return value;
  if (value === "unit") return `Whole ${drink.unit || "pack"}`;
  if (value === "sub") return drink.sub_unit || "Single piece";
  return value;
}

export function salePortionLabel(
  sale: { drink: string; size: string; pour_ml?: number | null },
  drinks: DrinkRow[],
): string {
  const drink = drinks.find((item) => item.id === sale.drink);
  const label = portionLabel(drink, sale.size);
  if (
    drink &&
    productCategory(drink) === "food" &&
    isWeightAtSale(drink, sale.size) &&
    typeof sale.pour_ml === "number"
  ) {
    return `${label} · ${quantityLabel(sale.pour_ml)} kg`;
  }
  return label;
}

/**
 * Client mirror of SQL `pour_units_of`: how much stock one portion consumes.
 * Bottles and kegs are in ml; goods store their unit count in stock_ml the
 * same way the server reads it. Returns 0 for an invalid portion — callers
 * must treat that as "cannot sell", matching record_sale's guard.
 */
export function portionPour(drink: DrinkRow, size: string, qty: number): number {
  const q = Math.max(1, qty);
  const round3 = (value: number) => Math.round(value * 1000) / 1000;
  if (drink.keg === 1) {
    const match = /^cup(\d+)$/.exec(size);
    if (!match) return 0;
    const entry = Array.isArray(drink.cups) ? drink.cups[Number(match[1])] : undefined;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return 0;
    const ml = entry["ml"];
    return typeof ml === "number" ? round3(ml * q) : 0;
  }
  if (productCategory(drink) === "food") {
    const match = /^food(\d+)$/.exec(size);
    if (!match || !Array.isArray(drink.cups)) return 0;
    const entry = drink.cups[Number(match[1])];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return 0;
    if (entry["customWeight"] === true) return 0;
    const ml = entry["ml"];
    return typeof ml === "number" && ml > 0 ? round3(ml * q) : 0;
  }
  if (drink.product_type === "pack") {
    try {
      packSize(drink);
    } catch {
      return 0;
    }
    const validPieceState =
      (drink.shot_ml === 0 && drink.shot_price === 0) ||
      (drink.shot_ml === 1 && drink.shot_price > 0 && Boolean(drink.sub_unit?.trim()));
    if (!validPieceState || drink.full_price < 0) return 0;
    if (size === "unit") return round3(drink.size * q);
    if (size === "sub" && drink.shot_ml === 1) return round3(q);
    return 0;
  }
  if (drink.goods === 1) {
    if (size === "unit") return round3(drink.size * q);
    if (size === "sub") return round3((drink.shot_ml ?? 0) * q);
    return 0;
  }
  if (size === "full") return round3(drink.size * q);
  if (size === "half" && drink.divisible === 1) return round3(drink.size * 0.5 * q);
  if (size === "quarter" && drink.divisible === 1) return round3(drink.size * 0.25 * q);
  if (size === "shot" && (drink.shot_ml ?? 0) > 0) return round3(drink.shot_ml * q);
  return 0;
}

/** Whether a food portion asks the operator to enter an actual weight. */
export function isWeightAtSale(drink: DrinkRow, size: string): boolean {
  if (productCategory(drink) !== "food" || !Array.isArray(drink.cups)) return false;
  const match = /^food(\d+)$/.exec(size);
  if (!match) return false;
  const entry = drink.cups[Number(match[1])];
  return Boolean(
    entry && typeof entry === "object" && !Array.isArray(entry) && entry["customWeight"] === true,
  );
}

/** Stock consumed by a round line. Weighed lines carry their actual kg instead
 * of the one-kilogram conversion stored in the selling definition. */
export function roundLinePour(
  drink: DrinkRow,
  line: { size: string; quantity: number; weightKg?: number | undefined },
): number {
  if (isWeightAtSale(drink, line.size)) {
    return typeof line.weightKg === "number" && Number.isFinite(line.weightKg) && line.weightKg > 0
      ? Math.round(line.weightKg * 1000) / 1000
      : 0;
  }
  return portionPour(drink, line.size, line.quantity);
}

/** Display/charge total shared by the counter, confirmation, and receipt. */
export function roundLineTotal(line: {
  unitPrice: number;
  quantity: number;
  weightKg?: number | undefined;
}): number {
  if (typeof line.weightKg === "number" && Number.isFinite(line.weightKg) && line.weightKg > 0) {
    // Food weights have at most three decimal places and prices are whole KES.
    // Calculate in integer milli-kg so a half-KES boundary cannot be moved by
    // binary floating-point error (PostgreSQL rounds the numeric value exactly).
    const numerator = Math.round(line.unitPrice) * Math.round(line.weightKg * 1000);
    return Math.floor(numerator / 1000) + (numerator % 1000 >= 500 ? 1 : 0);
  }
  return line.unitPrice * line.quantity;
}
