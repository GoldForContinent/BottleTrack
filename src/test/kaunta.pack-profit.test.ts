import { describe, expect, it } from "vitest";
import { summarizeSales } from "@/components/screens/shared";
import type { Sale } from "@/components/screens/shared";

function packSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 1,
    bar_id: "bar-1",
    t: 1,
    drink: "pack-1",
    size: "sub",
    qty: 20,
    price: 300,
    pay: "cash",
    who: "",
    note: "Sale",
    uid: "owner-1",
    staff: "Owner",
    round: "",
    pour_ml: 20,
    cost_per_unit: 11,
    reverses_id: null,
    ...overrides,
  } as Sale;
}

describe("pack profit snapshots", () => {
  it("calculates KES 80 profit when 20 KES 15 pieces cost a KES 220 pack", () => {
    expect(summarizeSales([packSale()])).toEqual({
      revenue: 300,
      cost: 220,
      profit: 80,
      uncosted: 0,
    });
  });

  it("reverses revenue and cost with the return snapshot", () => {
    const returned = packSale({
      id: 2,
      price: -300,
      pour_ml: -20,
      reverses_id: 1,
      note: "Return",
    });
    expect(summarizeSales([packSale(), returned])).toEqual({
      revenue: 0,
      cost: 0,
      profit: 0,
      uncosted: 0,
    });
  });
});
