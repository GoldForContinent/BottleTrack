import type { Tables } from "@/integrations/supabase/types";

export const PLAN_PRICES_CENTS = {
  small: 99_900,
  club: 199_900,
} as const;

export const TRIAL_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
export const GRACE_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export type PlanName = keyof typeof PLAN_PRICES_CENTS;
export type SubscriptionStatus = "trial" | "active" | "grace" | "suspended";

export function getSubscriptionStatus(
  trialEndsAt: number | null,
  currentPeriodEnd: number | null,
  now: number,
): SubscriptionStatus {
  const trialEnd = trialEndsAt ?? 0;
  const periodEnd = currentPeriodEnd ?? 0;

  if (periodEnd > 0 && now <= periodEnd) return "active";
  if (trialEnd > 0 && now <= trialEnd) return "trial";
  if (periodEnd > 0 && now <= periodEnd + GRACE_DURATION_MS) return "grace";
  if (trialEnd > 0 && now <= trialEnd + GRACE_DURATION_MS) return "grace";
  return "suspended";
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
  return Math.max(0, drink.stock_ml / Math.max(1, drink.size));
}

type DrinkRow = Tables<"drinks">;

/** Which portions of a product can be sold, at what price, in menu order. */
export function portionOptions(drink: DrinkRow): { value: string; label: string; price: number }[] {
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
  if (drink.goods === 1) {
    const options = [{ value: "unit", label: drink.unit || "Unit", price: drink.full_price }];
    if (drink.shot_ml > 0 && drink.shot_price > 0)
      options.push({ value: "sub", label: drink.sub_unit || "Single", price: drink.shot_price });
    return options.filter((option) => option.price > 0);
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
