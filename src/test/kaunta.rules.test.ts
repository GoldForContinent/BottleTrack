import { describe, expect, it } from "vitest";
import { removeAcknowledgedSales, type PendingSale } from "@/lib/kaunta.offline";
import {
  DAY_MS,
  GRACE_DURATION_MS,
  PREPAID_PACKAGES,
  SHIFT_GRACE_DURATION_MS,
  TRIAL_DURATION_MS,
  formatStockLabel,
  formatTrialRemaining,
  getSubscriptionAccess,
  getSubscriptionStatus,
  normalizeKenyanPhone,
  normalizeMpesaPhone,
  packEquivalent,
  packStockParts,
  portionOptions,
  portionPour,
  roundLineTotal,
  salePortionLabel,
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
    product_type: null,
    food_mode: null,
    food_unit_cost: null,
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

describe("MyKaunta prepaid subscription rules", () => {
  const end = 20 * DAY_MS;

  it("publishes the same five prepaid package prices as the server catalog", () => {
    expect(PREPAID_PACKAGES.map(({ id, days, amount_ksh }) => ({ id, days, amount_ksh }))).toEqual([
      { id: "1d", days: 1, amount_ksh: 35 },
      { id: "3d", days: 3, amount_ksh: 105 },
      { id: "5d", days: 5, amount_ksh: 175 },
      { id: "7d", days: 7, amount_ksh: 240 },
      { id: "30d", days: 30, amount_ksh: 999 },
    ]);
  });

  it("formats the remaining seven-day trial without showing expired time", () => {
    expect(TRIAL_DURATION_MS).toBe(7 * DAY_MS);
    expect(formatTrialRemaining(8 * DAY_MS, DAY_MS)).toBe("7 days");
    expect(formatTrialRemaining(8 * DAY_MS + 2 * 3_600_000, DAY_MS)).toBe("7 days 2 hours");
    expect(formatTrialRemaining(2 * 3_600_000, 0)).toBe("2 hours");
    expect(formatTrialRemaining(0, DAY_MS)).toBe("0 hours");
  });

  it("keeps access active through the preserved paid end date", () => {
    expect(getSubscriptionAccess(5 * DAY_MS, end, end, "active")).toMatchObject({
      end,
      status: "active",
      owner_locked: false,
      shifts_blocked: false,
    });
  });

  it("uses two days of report grace, then locks owner reports", () => {
    expect(GRACE_DURATION_MS).toBe(2 * DAY_MS);
    expect(getSubscriptionAccess(null, end, end + GRACE_DURATION_MS, "active").status).toBe(
      "grace",
    );
    const locked = getSubscriptionAccess(null, end, end + GRACE_DURATION_MS + 1, "active");
    expect(locked).toMatchObject({
      status: "owner_locked",
      owner_locked: true,
      shifts_blocked: false,
    });
  });

  it("blocks new shifts only after the second expiry window", () => {
    expect(SHIFT_GRACE_DURATION_MS).toBe(2 * DAY_MS);
    const boundary = end + GRACE_DURATION_MS + SHIFT_GRACE_DURATION_MS;
    expect(getSubscriptionAccess(null, end, boundary, "active").status).toBe("owner_locked");
    expect(getSubscriptionAccess(null, end, boundary + 1, "active")).toMatchObject({
      status: "shifts_blocked",
      owner_locked: true,
      shifts_blocked: true,
    });
  });

  it("keeps legacy trial state without inventing a new trial", () => {
    expect(getSubscriptionStatus(10 * DAY_MS, null, 5 * DAY_MS, "trial")).toBe("trial");
    expect(getSubscriptionStatus(null, null, 1, "active")).toBe("suspended");
    expect(getSubscriptionStatus(10 * DAY_MS, 30 * DAY_MS, 5 * DAY_MS, "active")).toBe("active");
  });

  it("honors an explicit suspension even when an old end date remains", () => {
    expect(getSubscriptionAccess(null, end, 0, "suspended")).toMatchObject({
      status: "suspended",
      owner_locked: true,
      shifts_blocked: true,
    });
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

describe("M-Pesa phone normalization", () => {
  it("accepts local, international, and formatted Kenyan numbers", () => {
    expect(normalizeMpesaPhone("0712345678")).toBe("254712345678");
    expect(normalizeMpesaPhone("712345678")).toBe("254712345678");
    expect(normalizeMpesaPhone("+254 712 345 678")).toBe("254712345678");
    expect(normalizeMpesaPhone("254712345678")).toBe("254712345678");
  });

  it("rejects malformed numbers instead of sending a partial request", () => {
    expect(normalizeMpesaPhone("071234567")).toBe("");
    expect(normalizeMpesaPhone("not a phone")).toBe("");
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

  it("converts pack stock and portions without losing loose pieces", () => {
    const pack = drink({
      goods: 1,
      product_type: "pack",
      size: 20,
      stock_ml: 72,
      open: 3.6,
      unit: "pack",
      sub_unit: "piece",
      cost: 220,
      full_price: 300,
      shot_ml: 1,
      shot_price: 15,
    });
    expect(packStockParts(pack)).toEqual({ packs: 3, pieces: 12, totalPieces: 72 });
    expect(formatStockLabel(pack)).toBe("3 packs + 12 pieces");
    expect(packEquivalent(3, 12, 20)).toBe(3.6);
    expect(portionOptions(pack).map((option) => option.value)).toEqual(["unit", "sub"]);
    expect(portionPour(pack, "sub", 20)).toBe(20);
    expect(portionPour(pack, "unit", 1)).toBe(20);
  });

  it("singularizes legacy plural unit labels for one item", () => {
    expect(formatStockLabel(drink({ stock_ml: 750 }))).toBe("1 bottle");
    expect(formatStockLabel(drink({ stock_ml: 1500 }))).toBe("2 bottles");
    const pack = drink({
      goods: 1,
      product_type: "pack",
      size: 20,
      stock_ml: 21,
      unit: "packs",
      sub_unit: "pieces",
    });
    expect(formatStockLabel(pack)).toBe("1 pack + 1 piece");
  });

  it("rejects invalid pack sizes instead of inventing a conversion", () => {
    expect(() => packEquivalent(1, 0, 0)).toThrow("positive whole number");
    const invalid = drink({ goods: 1, product_type: "pack", size: 0 });
    expect(formatStockLabel(invalid)).toBe("Pack size needs repair");
    expect(portionOptions(invalid)).toEqual([]);
    expect(portionPour(invalid, "unit", 1)).toBe(0);
  });

  it("keeps whole-pack-only items unsellable by the piece portion", () => {
    const pack = drink({
      goods: 1,
      product_type: "pack",
      size: 20,
      stock_ml: 40,
      unit: "box",
      sub_unit: "piece",
      full_price: 220,
      shot_ml: 0,
      shot_price: 0,
    });
    expect(portionOptions(pack).map((option) => option.value)).toEqual(["unit"]);
    expect(portionPour(pack, "sub", 1)).toBe(0);
    expect(formatStockLabel(pack)).toBe("2 boxes + 0 pieces");
  });

  it("uses readable pack labels in sales without changing bottle labels", () => {
    const pack = drink({
      goods: 1,
      product_type: "pack",
      size: 20,
      unit: "pack",
      sub_unit: "piece",
      full_price: 300,
      shot_ml: 1,
      shot_price: 15,
    });
    expect(salePortionLabel({ drink: pack.id, size: "unit" }, [pack])).toBe("Whole pack");
    expect(salePortionLabel({ drink: pack.id, size: "sub" }, [pack])).toBe("piece");
    expect(salePortionLabel({ drink: "d1", size: "full" }, [drink()])).toBe("full");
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

describe("MyKaunta offline sales", () => {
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

  it("rounds weighed food totals exactly at a half-KES boundary", () => {
    expect(roundLineTotal({ unitPrice: 15, quantity: 1, weightKg: 4.1 })).toBe(62);
    expect(roundLineTotal({ unitPrice: 200, quantity: 1, weightKg: 0.75 })).toBe(150);
  });
});
