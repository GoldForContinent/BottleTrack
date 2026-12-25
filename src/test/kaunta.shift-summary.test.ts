import { describe, expect, it } from "vitest";
import { summarizeShiftActivity, type ShiftSummarySale } from "@/lib/kaunta.shift-summary";

const shift = { id: "shift-a", user_id: "staff-a", open_at: 1_000, close_at: 5_000 };

function sale(overrides: Partial<ShiftSummarySale> = {}): ShiftSummarySale {
  return {
    shift_id: null,
    uid: "staff-a",
    t: 2_000,
    drink: "drink-a",
    price: 100,
    pay: "cash",
    owner_flagged: false,
    ...overrides,
  };
}

describe("owner shift summaries", () => {
  it("uses explicit shift attribution ahead of staff and time", () => {
    const result = summarizeShiftActivity(
      [
        sale({ shift_id: "shift-a", uid: "someone-else", t: 9_000 }),
        sale({ shift_id: "shift-b", uid: "staff-a", t: 2_000, price: 999 }),
      ],
      shift,
    );
    expect(result).toMatchObject({ sales: 1, returns: 0, debt: 0, lateSync: 0 });
  });

  it("retains the legacy staff/time fallback for rows without a shift ID", () => {
    const result = summarizeShiftActivity(
      [
        sale({ t: 2_000, price: 100 }),
        sale({ t: 2_000, uid: "staff-b", price: 999 }),
        sale({ t: 6_000, price: 888 }),
        sale({ t: 999, price: 777 }),
      ],
      shift,
    );
    expect(result).toMatchObject({ sales: 1, debt: 0 });
  });

  it("counts owner takes and late syncs without counting them as product sales", () => {
    const result = summarizeShiftActivity(
      [
        sale({ drink: "_owner_cash", pay: "owner", price: 250 }),
        sale({ drink: "_owner_cash", pay: "owner", price: 50, owner_flagged: true }),
        sale({ drink: "_pay", pay: "cash", price: 100 }),
        sale({ drink: "drink-a", pay: "deni", price: 300 }),
        sale({ drink: "drink-a", pay: "cash", price: -100 }),
      ],
      shift,
    );
    expect(result).toEqual({ sales: 1, returns: 1, ownerTakes: 2, debt: 300, lateSync: 1 });
  });
});
