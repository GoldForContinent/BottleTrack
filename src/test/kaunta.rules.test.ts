import { describe, expect, it } from "vitest";
import { removeAcknowledgedSales, type PendingSale } from "@/lib/kaunta.offline";
import {
  GRACE_DURATION_MS,
  PLAN_PRICES_CENTS,
  TRIAL_DURATION_MS,
  getSubscriptionStatus,
  normalizeKenyanPhone,
  portionOptions,
  portionPour,
  stockUnits,
} from "@/lib/kaunta.rules";
import type { Tables } from "@/integrations/supabase/types";

type DrinkRow = Tables<"drinks">;

function drink(overrides: Partial<DrinkRow> = {}): DrinkRow {
  return {
    id: "d1",
    bar_id: "b1",
    cost: 0,
    name: "Tusker",
    size: 750,
    full_price: 1000,
    half_price: 500,
    quarter_price: 250,
    shot_ml: 50,
    shot_price: 200,
    stock_ml: 7500,
    open: 10,
    sold_ml: 0,
    unit: "bottles",
    sub_unit: "SGL",
    cups: [],
    keg: 0,
    goods: 0,
    divisible: 1,
    barrel_ml: 50000,
    barrels: 0,
    ...overrides,
  };
}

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

  it("prefers an active paid period over an overlapping trial", () => {
    const day = 24 * 60 * 60 * 1000;
    expect(getSubscriptionStatus(10 * day, 30 * day, 5 * day)).toBe("active");
  });

  it("grants grace after the paid period ends, then suspends", () => {
    const day = 24 * 60 * 60 * 1000;
    const periodEnd = 10 * day;
    expect(getSubscriptionStatus(null, periodEnd, periodEnd + GRACE_DURATION_MS)).toBe("grace");
    expect(getSubscriptionStatus(null, periodEnd, periodEnd + GRACE_DURATION_MS + 1)).toBe(
      "suspended",
    );
  });

  it("suspends when there is no trial and no paid period", () => {
    expect(getSubscriptionStatus(null, null, 1)).toBe("suspended");
  });

  it("counts bottle stock by bottles and keg stock by millilitres", () => {
    expect(stockUnits({ stock_ml: 1_500, size: 750, keg: 0 })).toBe(2);
    expect(stockUnits({ stock_ml: 50_000, size: 50_000, keg: 1 })).toBe(50_000);
  });
});

describe("Kenyan phone normalization", () => {
  it("reduces local, international, and formatted numbers to the last nine digits", () => {
    expect(normalizeKenyanPhone("0712345678")).toBe("712345678");
    expect(normalizeKenyanPhone("254712345678")).toBe("712345678");
    expect(normalizeKenyanPhone("+254 712 345 678")).toBe("712345678");
    expect(normalizeKenyanPhone("71234567")).toBe("71234567");
  });
});

describe("Portion options", () => {
  it("offers full, half, quarter, and shot for a divisible bottle", () => {
    const options = portionOptions(drink());
    expect(options.map((option) => option.value)).toEqual(["full", "half", "quarter", "shot"]);
    expect(options[0]).toEqual({ value: "full", label: "Full", price: 1000 });
  });

  it("hides half and quarter when the bottle is not divisible", () => {
    const options = portionOptions(drink({ divisible: 0 }));
    expect(options.map((option) => option.value)).toEqual(["full", "shot"]);
  });

  it("drops portions priced at zero", () => {
    const options = portionOptions(
      drink({ full_price: 0, half_price: 0, quarter_price: 0, shot_ml: 0, shot_price: 0 }),
    );
    expect(options).toEqual([]);
  });

  it("lists goods by unit and skips the sub-unit when it has no price", () => {
    const options = portionOptions(drink({ goods: 1, shot_ml: 0, shot_price: 0 }));
    expect(options.map((option) => option.value)).toEqual(["unit"]);
    expect(options[0]?.label).toBe("bottles");
  });

  it("uses cup entries for kegs and skips malformed cups", () => {
    const options = portionOptions(
      drink({
        keg: 1,
        cups: [{ label: "Big", ml: 300, price: 250 }, null, { label: 42, ml: 1, price: 2 }],
      }),
    );
    expect(options).toEqual([{ value: "cup0", label: "Big", price: 250 }]);
  });

  it("returns no portions for a keg with a non-array cups value", () => {
    expect(portionOptions(drink({ keg: 1, cups: { broken: true } }))).toEqual([]);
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
      phone: "",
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

describe("portionPour", () => {
  it("mirrors the server pour for bottle portions", () => {
    expect(portionPour(drink(), "full", 2)).toBe(1500);
    expect(portionPour(drink({ divisible: 1 }), "half", 1)).toBe(375);
    expect(portionPour(drink({ divisible: 1 }), "quarter", 1)).toBe(187.5);
    expect(portionPour(drink({ shot_ml: 50 }), "shot", 3)).toBe(150);
    expect(portionPour(drink(), "martini", 1)).toBe(0);
  });

  it("mirrors keg cups and goods units, and rejects bad portions", () => {
    const keg = drink({ keg: 1, cups: [{ label: "Tall", price: 500, ml: 300 }] });
    expect(portionPour(keg, "cup0", 2)).toBe(600);
    expect(portionPour(drink({ keg: 1, cups: [] }), "cup0", 1)).toBe(0);
    expect(portionPour(drink({ goods: 1, size: 1 }), "unit", 3)).toBe(3);
    expect(portionPour(drink({ goods: 1, size: 1, shot_ml: 100 }), "sub", 2)).toBe(200);
    expect(portionPour(drink(), "cup0", 1)).toBe(0);
  });
});
