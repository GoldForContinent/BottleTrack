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
