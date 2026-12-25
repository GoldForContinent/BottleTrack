import { describe, expect, it } from "vitest";
import {
  latestClosedRow,
  visibleChangeForStaff,
  visibleHandover,
  visibleShiftRows,
} from "@/lib/kaunta.shift-privacy";

const STAFF = "staff-a";
const OTHER = "staff-b";

describe("staff shift privacy fallbacks", () => {
  it("filters legacy rows to the caller and removes audit fields", () => {
    const rows = [
      {
        id: "own",
        user_id: STAFF,
        close_counts: { expected_cash: 100, variance_cash: -5, variance_note: "short" },
      },
      {
        id: "other",
        user_id: OTHER,
        close_counts: { expected_cash: 200, variance_cash: -10 },
      },
    ];
    const visible = visibleShiftRows(rows, STAFF, false);
    expect(visible.map((row) => row.id)).toEqual(["own"]);
    expect(visible[0]?.close_counts).toEqual({ variance_note: "short" });
    expect(visibleShiftRows(rows, STAFF, true)).toHaveLength(2);
    expect(visibleShiftRows(rows, STAFF, true)[0]?.close_counts).toMatchObject({
      expected_cash: 100,
      variance_cash: -5,
    });
  });

  it("whitelists counted handover fields without leaking another operator's identity or audit", () => {
    const row = {
      id: "closed",
      bar_id: "bar-a",
      user_id: OTHER,
      user_name: "Other staff",
      open_at: 100,
      close_at: 200,
      close_cash: 700,
      close_mpesa: 200,
      close_deni: 50,
      open_cash: 1000,
      count_revision: 3,
      close_counts: {
        expected_cash: 999,
        variance_cash: -299,
        variance_note: "counted short",
      },
    };
    const visible = visibleHandover(row, false) as unknown as Record<string, unknown>;
    expect(visible).toMatchObject({ id: "closed", close_cash: 700 });
    expect(visible).not.toHaveProperty("user_id");
    expect(visible).not.toHaveProperty("open_cash");
    expect(visible).not.toHaveProperty("count_revision");
    expect(visible["close_counts"]).toEqual({ variance_note: "counted short" });
    expect(visibleHandover(row, true)).toMatchObject({ user_id: OTHER, open_cash: 1000 });
  });

  it("chooses the latest closed handover rather than the first array row", () => {
    const rows = [
      { id: "new-open", close_at: null },
      { id: "older-close", close_at: 100 },
      { id: "newer-close", close_at: 200 },
    ];
    expect(latestClosedRow(rows)?.id).toBe("newer-close");
  });

  it("redacts other operators' count and money payloads in activity fallbacks", () => {
    const count = visibleChangeForStaff(
      {
        type: "shift_count",
        uid: OTHER,
        payload: { shift_id: "shift-b", revision: 2, cash: 500, reason: "private" },
      },
      STAFF,
    );
    expect(count.payload).toEqual({ shift_id: "shift-b", revision: 2 });
    const money = visibleChangeForStaff(
      { type: "money_entry", uid: OTHER, payload: { amount: 500, note: "private" } },
      STAFF,
    );
    expect(money.payload).toEqual({});
    const own = visibleChangeForStaff(
      {
        type: "shift_count",
        uid: STAFF,
        payload: { cash: 500, expected_cash: 600, variance_cash: -100 },
      },
      STAFF,
    );
    expect(own.payload).toEqual({ cash: 500 });
  });
});
