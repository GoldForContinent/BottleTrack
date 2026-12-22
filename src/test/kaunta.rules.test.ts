import { describe, expect, it } from "vitest";
import { removeAcknowledgedSales, type PendingSale } from "@/lib/kaunta.offline";
import {
  GRACE_DURATION_MS,
  PLAN_PRICES_CENTS,
  TRIAL_DURATION_MS,
  getSubscriptionStatus,
  stockUnits,
} from "@/lib/kaunta.rules";

describe("Kaunta subscription rules", () => {
  it("keeps the small-bar plan at KES 999 per month", () => {
    expect(PLAN_PRICES_CENTS.small).toBe(99_900);
    expect(PLAN_PRICES_CENTS.small / 100).toBe(999);
  });

  it("keeps the club plan at KES 1,999 per month", () => {
    expect(PLAN_PRICES_CENTS.club).toBe(199_900);
    expect(PLAN_PRICES_CENTS.club / 100).toBe(1_999);
  });

  it("provides a seven-day free trial", () => {
    expect(TRIAL_DURATION_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(getSubscriptionStatus(TRIAL_DURATION_MS, null, 0)).toBe("trial");
    expect(getSubscriptionStatus(TRIAL_DURATION_MS, null, TRIAL_DURATION_MS)).toBe("trial");
  });

  it("keeps access through the seven-day grace window and then suspends", () => {
    const trialEndsAt = 7 * 24 * 60 * 60 * 1000;
    expect(GRACE_DURATION_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(getSubscriptionStatus(trialEndsAt, null, trialEndsAt + GRACE_DURATION_MS)).toBe("grace");
    expect(getSubscriptionStatus(trialEndsAt, null, trialEndsAt + GRACE_DURATION_MS + 1)).toBe(
      "suspended",
    );
  });

  it("counts bottle stock by bottles and keg stock by millilitres", () => {
    expect(stockUnits({ stock_ml: 1_500, size: 750, keg: 0 })).toBe(2);
    expect(stockUnits({ stock_ml: 50_000, size: 50_000, keg: 1 })).toBe(50_000);
  });
});

describe("Kaunta offline sales", () => {
  it("removes only acknowledged sales and preserves new sales added during sync", () => {
    const sale = (operationId: string): PendingSale => ({
      drinkId: "tusker",
      size: "full",
      quantity: 1,
      payment: "cash",
      customer: "",
      round: "round-1",
      operationId,
    });
    const batch = [sale("sent-1"), sale("sent-2")];
    const currentOutbox = [...batch, sale("added-while-waiting")];

    expect(removeAcknowledgedSales(currentOutbox, new Set([batch[0]?.operationId ?? ""]))).toEqual([
      batch[1],
      sale("added-while-waiting"),
    ]);
  });
});
