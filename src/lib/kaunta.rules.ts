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

export function stockUnits(drink: {
  stock_ml: number;
  size: number;
  keg: number;
}): number {
  if (drink.keg === 1) return Math.max(0, drink.stock_ml);
  return Math.max(0, drink.stock_ml / Math.max(1, drink.size));
}