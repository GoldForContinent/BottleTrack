// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  NOT_RECORDED,
  historyEventsToCsv,
  historyFieldIsRelevant,
  historyFieldLabel,
  historyGroups,
  historyLateSync,
  historyProductKindFromSnapshot,
  historyLedgerDetails,
  historySentence,
  type HistoryEvent,
} from "@/lib/kaunta.history";
import type { AuditShift } from "@/lib/kaunta.audit";

const OPEN = Date.parse("2026-12-27T22:30:00+03:00");
const AFTER_MIDNIGHT = Date.parse("2026-12-28T00:15:00+03:00");

function event(overrides: Partial<HistoryEvent> = {}): HistoryEvent {
  return {
    id: 1,
    event_type: "sale",
    category: "sales",
    product_id: "drink-a",
    product_name: "Drink",
    field: "sale",
    stock_before: null,
    stock_after: null,
    quantity_delta: null,
    quantity_label: "",
    amount: 100,
    reason: "Sale",
    actor_name: "Staff",
    actor_role: "staff",
    occurred_at: AFTER_MIDNIGHT,
    created_at: AFTER_MIDNIGHT,
    shift_id: "shift-a",
    source_table: "sales",
    source_id: "1",
    ...overrides,
  };
}

describe("consolidated History presentation", () => {
  it("groups post-midnight activity by the shift starting day", () => {
    const shift: AuditShift = {
      id: "shift-a",
      barId: "bar-a",
      userId: "staff",
      userName: "Staff",
      openAt: OPEN,
      closeAt: null,
    };
    const groups = historyGroups([event()], [shift]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.day).toBe("2026-12-27");
    expect(groups[0]?.openAt).toBe(OPEN);
    expect(groups[0]?.events[0]?.occurred_at).toBe(AFTER_MIDNIGHT);
  });

  it("exports recorded shift names instead of internal shift IDs", () => {
    const shift: AuditShift = {
      id: "shift-a",
      barId: "bar-a",
      userId: "staff",
      userName: "Staff",
      openAt: OPEN,
      closeAt: null,
    };
    const csv = historyEventsToCsv([event({ actor_name: "Owner" })], [shift]);
    expect(csv.split("\r\n")[1]).toMatch(/,"Staff","Sale"$/);
    expect(csv).not.toContain("shift-a");
  });

  it("does not invent missing people, products, payments, or notes", () => {
    const missing = event({
      id: 2,
      event_type: "money_entry",
      category: "money",
      product_id: null,
      product_name: "",
      amount: null,
      actor_name: "",
      actor_role: "",
      shift_id: null,
      source_table: "money_entries",
      source_id: "2",
      occurred_at: 0,
      created_at: 0,
      metadata: {},
      details: {},
      new_value: {},
    });
    const sentence = historySentence(missing);
    expect(sentence).toContain(NOT_RECORDED);
    expect(sentence).not.toContain("Team member");
    expect(sentence).not.toContain("Cash");
    const csv = historyEventsToCsv([missing]);
    expect(csv.split("\r\n")[0]?.split(",")).toHaveLength(7);
    expect(csv).toContain(NOT_RECORDED);
    expect(csv).not.toContain("1970");
    expect(sentence).toContain("Not recorded of Not recorded via Not recorded");
    expect(sentence).not.toContain("another expense");
    expect(sentence).not.toContain("a customer");
  });

  it("uses the recorded sale amount and payment in a plain-language sentence", () => {
    const sale = event({
      metadata: { pay: "mpesa", who: "Amina", qty: 2, size: "full" },
      details: { pay: "mpesa", who: "Amina", qty: 2, size: "full" },
      new_value: { pay: "mpesa", who: "Amina", qty: 2, size: "full" },
    });
    expect(historySentence(sale)).toContain("Staff sold Drink");
    expect(historySentence(sale)).toContain("KES 100");
    expect(historySentence(sale)).toContain("M-Pesa");
    expect(historySentence(sale)).toContain("Amina");
  });

  it("uses pack terminology without changing bottle or keg labels", () => {
    const pack = {
      product_type: "pack",
      goods: 1,
      keg: 0,
      unit: "Matches packet",
      sub_unit: "Match box",
      size: 8,
      shot_ml: 1,
      shot_price: 5,
      stock_ml: 50,
      barrels: 0,
      barrel_ml: 50000,
    };
    expect(historyProductKindFromSnapshot(pack)).toBe("pack");
    expect(historyProductKindFromSnapshot({ goods: 1, unit: "packet", sub_unit: "box" })).toBe(
      "pack",
    );
    expect(historyFieldLabel("shot_ml", "pack")).toBe("single pieces");
    expect(historyFieldLabel("shotMl", "pack")).toBe("single pieces");
    expect(historyFieldLabel("shot_price", "pack")).toBe("price per piece");
    expect(historyFieldLabel("size", "pack")).toBe("pieces inside");
    expect(historyFieldLabel("cost", "pack")).toBe("purchase price per full pack");
    expect(historyFieldLabel("stock_ml", "pack")).toBe("stock (total pieces)");
    expect(historyFieldIsRelevant("barrels", "pack")).toBe(false);
    expect(historyFieldIsRelevant("barrel_ml", "pack")).toBe(false);
    expect(historyFieldIsRelevant("food_mode", "pack")).toBe(false);
    expect(historyFieldLabel("shot_ml")).toBe("shot size");
    expect(historyFieldLabel("shotMl")).toBe("shot ml");
    expect(historyFieldLabel("shot_price")).toBe("shot price");
    expect(historyFieldLabel("barrels")).toBe("barrel count");
    expect(historyFieldLabel("stock_ml")).toBe("stock (ml)");
    expect(historyProductKindFromSnapshot({ product_type: "keg", keg: 1 })).toBe("keg");
    expect(historyProductKindFromSnapshot({ product_type: "food", unit: "kg" })).toBe("food");
  });

  it("preserves recorded late-sync and write-time ledger details", () => {
    const money = event({
      event_type: "money_entry",
      category: "money",
      product_id: null,
      product_name: "",
      amount: 200,
      metadata: {
        owner_flagged: true,
        history_details: {
          balances: { cash: { before: 1000, after: 800 } },
          account: "cash",
        },
      },
      details: {},
      new_value: {},
    });
    expect(historyLateSync(money)).toBe(true);
    expect(historyLedgerDetails(money)).toEqual([
      {
        balances: { cash: { before: 1000, after: 800 } },
        account: "cash",
      },
    ]);
    expect(historyLateSync(event({ metadata: {} }))).toBeNull();
  });
});
