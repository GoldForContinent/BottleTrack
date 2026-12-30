// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  INCOMPLETE,
  NOT_RECORDED,
  calculateOwnerMoneyReport,
  makeMoneyPeriod,
  ownerMoneyReportToCsv,
  ownerMoneyReportToPdf,
  shiftMoneyPeriod,
  type OwnerMoneyReport,
} from "@/lib/kaunta.owner-money";

const DAY = 86_400_000;
const FROM = Date.parse("2026-12-22T00:00:00+03:00");
const UNTIL = FROM + DAY;
const PREVIOUS_FROM = FROM - DAY;
const NOW = UNTIL + 10 * DAY;

function account() {
  return { opening: 0, in: 0, out: 0, balance: 0, categories: {}, entries: [] };
}

function source(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bar: { id: "bar-a", name: "Test Bar" },
    cutover: { cutover_at: PREVIOUS_FROM - DAY },
    statement: { cash: account(), mpesa: account() },
    from: FROM,
    until: UNTIL,
    previousFrom: PREVIOUS_FROM,
    previousUntil: FROM,
    asOf: UNTIL,
    now: NOW,
    shifts: [],
    drinks: [{ id: "beer", name: "Beer", size: 1000, cost: 1000, product_type: "bottle" }],
    sales: [],
    moneyEntries: [],
    waste: [],
    debtEntries: [],
    debts: [],
    stockSnapshots: [],
    debtSnapshots: [],
    ...overrides,
  };
}

function acceptanceSource(): Record<string, unknown> {
  return source({
    sales: [
      {
        id: 1,
        drink: "beer",
        t: FROM + 1_000,
        qty: 6,
        price: 10_000,
        pay: "cash",
        pour_ml: 6_000,
        cost_per_unit: 1,
      },
      {
        id: 2,
        drink: "_owner_cash",
        t: FROM + 2_000,
        qty: 1,
        price: 1_300,
        pay: "owner",
        pour_ml: 0,
        cost_per_unit: 0,
      },
    ],
    moneyEntries: [
      { id: 1, category: "Staff lunch", amount: -600, occurred_at: FROM + 3_000, note: "Lunch" },
      { id: 2, category: "Wages", amount: -500, occurred_at: FROM + 4_000, note: "Wages" },
      { id: 3, category: "Rent", amount: -300, occurred_at: FROM + 5_000, note: "Rent" },
      {
        id: 4,
        category: "Bills",
        amount: -200,
        occurred_at: FROM + 6_000,
        note: "Bills",
        frequency: "once",
      },
      {
        id: 5,
        category: "Shortage",
        amount: -150,
        occurred_at: FROM + 7_000,
        note: "Cash short",
        reason: "Cash short",
      },
    ],
  });
}

function report(input: Record<string, unknown>): OwnerMoneyReport {
  return calculateOwnerMoneyReport(input);
}

describe("Owner Money report", () => {
  it("matches the acceptance fixture and exports the same figures", () => {
    const result = report(acceptanceSource());
    expect(result.profit.real).toEqual({ value: 2_250, status: "available" });
    expect(result.profit.leftInBusiness).toEqual({ value: 950, status: "available" });
    expect(result.profit.beforeTax).toBe(true);
    expect(result.profit.lines.find((line) => line.id === "real")?.label).toBe(
      "Real profit (before tax)",
    );
    expect(result.profit.lines.find((line) => line.id === "losses")?.label).toBe("Loss");
    expect(ownerMoneyReportToCsv(result)).toContain("2250");
    expect(ownerMoneyReportToCsv(result)).toContain("950");
    expect(ownerMoneyReportToPdf(result)).toContain("DID I MAKE MONEY?");
  });

  it("uses recorded tax and interest, but not loan repayments or equipment", () => {
    const input = acceptanceSource();
    const money = input["moneyEntries"] as Array<Record<string, unknown>>;
    money.push(
      { id: 6, category: "Tax", amount: -100, occurred_at: FROM + 8_000, note: "Tax" },
      {
        id: 7,
        category: "Loan interest",
        amount: -50,
        occurred_at: FROM + 9_000,
        note: "Interest",
      },
      {
        id: 8,
        category: "Loan repayment",
        amount: -500,
        occurred_at: FROM + 10_000,
        note: "Principal",
      },
      {
        id: 9,
        category: "Equipment bought",
        amount: -2_000,
        occurred_at: FROM + 11_000,
        note: "Fridge",
      },
    );
    const result = report(input);
    expect(result.profit.real.value).toBe(2_250);
    expect(result.profit.netProfit.value).toBe(2_100);
    expect(result.profit.leftInBusiness.value).toBe(800);
    expect(result.profit.equipmentBought.value).toBe(2_000);
    expect(result.profit.loanRepayments.value).toBe(500);
    expect(result.profit.lines.some((line) => line.id === "tax")).toBe(true);
    expect(result.profit.lines.some((line) => line.id === "interest")).toBe(true);
  });

  it("excludes owner goods from sales, COGS and product ranking", () => {
    const result = report(
      source({
        sales: [
          {
            id: 1,
            drink: "beer",
            t: FROM + 1_000,
            price: 1_000,
            pay: "cash",
            pour_ml: 1_000,
            cost_per_unit: 0.4,
          },
          {
            id: 2,
            drink: "owner-drink",
            t: FROM + 2_000,
            price: 500,
            pay: "owner",
            pour_ml: 1_000,
            cost_per_unit: 0.4,
          },
        ],
        drinks: [
          { id: "beer", name: "Beer", size: 1000, cost: 400 },
          { id: "owner-drink", name: "Owner drink", size: 1000, cost: 400 },
        ],
      }),
    );
    expect(result.profit.sales.net).toBe(1_000);
    expect(result.profit.cogs.value).toBe(400);
    expect(result.profit.ownerTakings.value).toBe(400);
    expect(result.topProducts.map((product) => product.productId)).toEqual(["beer"]);
  });

  it("reverses revenue and COGS for returns without counting ledger legs again", () => {
    const result = report(
      source({
        sales: [
          {
            id: 1,
            drink: "beer",
            t: FROM + 1_000,
            price: 1_000,
            pay: "cash",
            pour_ml: 1_000,
            cost_per_unit: 0.4,
          },
          {
            id: 2,
            drink: "beer",
            t: FROM + 2_000,
            price: -1_000,
            pay: "cash",
            pour_ml: -1_000,
            cost_per_unit: 0.4,
            reverses_id: 1,
          },
        ],
        moneyEntries: [
          {
            id: 1,
            category: "Sales",
            amount: 1_000,
            occurred_at: FROM + 1_000,
            source_type: "sale",
          },
          {
            id: 2,
            category: "Refunds",
            amount: -1_000,
            occurred_at: FROM + 2_000,
            source_type: "sale_return",
          },
        ],
      }),
    );
    expect(result.profit.sales.net).toBe(0);
    expect(result.profit.sales.returns).toBe(1_000);
    expect(result.profit.cogs.value).toBe(0);
    expect(result.profit.real.value).toBe(0);
    expect(result.profit.losses.value).toBe(0);
  });

  it("does not count an owner cash take through both its sale and ledger trigger", () => {
    const result = report(
      source({
        sales: [
          {
            id: 1,
            drink: "_owner_cash",
            t: FROM + 1_000,
            price: 500,
            pay: "owner",
            pour_ml: 0,
            cost_per_unit: 0,
          },
        ],
        moneyEntries: [
          {
            id: 1,
            category: "Owner took",
            amount: -500,
            occurred_at: FROM + 1_000,
            source_type: "owner_cash_take",
          },
        ],
      }),
    );
    expect(result.profit.sales.net).toBe(0);
    expect(result.profit.cogs.value).toBe(0);
    expect(result.profit.ownerTakings.value).toBe(500);
    expect(result.profit.leftInBusiness.value).toBe(-500);
  });

  it("allocates monthly bills across Nairobi days without duplicating cash entries", () => {
    const month = makeMoneyPeriod("month", "2026-12-22");
    const result = report(
      source({
        ...month,
        cutover: { cutover_at: month.from - DAY },
        asOf: month.until,
        moneyEntries: [
          {
            id: 1,
            category: "Bills",
            amount: -3_100,
            occurred_at: month.from,
            frequency: "monthly",
            note: "Monthly rent",
          },
          {
            id: 2,
            category: "Bills",
            amount: -200,
            occurred_at: month.from + 1_000,
            frequency: "once",
            note: "One-off bill",
          },
        ],
      }),
    );
    expect(result.profit.expenses.value).toBe(3_300);
    expect(result.profit.lines.find((line) => line.id === "expenses")?.entries).toHaveLength(32);
  });

  it("marks missing sale costs Incomplete and offers the affected products", () => {
    const result = report(
      source({
        sales: [
          {
            id: 1,
            drink: "beer",
            t: FROM + 1_000,
            price: 1_000,
            pay: "cash",
            pour_ml: 1_000,
            cost_per_unit: 0,
          },
        ],
      }),
    );
    expect(result.profit.real.status).toBe("Incomplete");
    expect(result.profit.leftInBusiness.status).toBe("Incomplete");
    expect(result.profit.missingPrices[0]?.productName).toBe("Beer");
    expect(ownerMoneyReportToCsv(result)).toContain("Incomplete");
  });

  it("uses a shift opening day for both totals and entry details", () => {
    const openAt = FROM - 2 * 60 * 60 * 1_000;
    const result = report(
      source({
        from: PREVIOUS_FROM,
        until: FROM,
        previousFrom: PREVIOUS_FROM - DAY,
        previousUntil: PREVIOUS_FROM,
        asOf: FROM,
        shifts: [{ id: "shift-a", open_at: openAt, user_name: "A" }],
        sales: [
          {
            id: 1,
            drink: "beer",
            shift_id: "shift-a",
            t: FROM + 2 * 60 * 60 * 1_000,
            price: 1_000,
            pay: "cash",
            pour_ml: 1_000,
            cost_per_unit: 0.4,
          },
        ],
      }),
    );
    expect(result.profit.sales.net).toBe(1_000);
    expect(result.profit.lines.find((line) => line.id === "sales")?.entries[0]?.occurredAt).toBe(
      openAt,
    );
  });

  it("uses exact past snapshots even when they were captured later", () => {
    const result = report(
      source({
        debts: [{ name: "Customer", amount: 9_999 }],
        debtEntries: [{ id: 1, customer_name: "Customer", t: FROM + 1_000, amount: 500 }],
        debtSnapshots: [
          {
            id: 1,
            customer_name: "Customer",
            snapshot_at: FROM + 1_000,
            created_at: NOW,
            amount: 500,
            entry_id: 1,
          },
        ],
        drinks: [{ id: "beer", name: "Beer", stock_ml: 9_999, size: 1000, cost: 9_000 }],
        stockSnapshots: [
          {
            id: 1,
            product_id: "beer",
            product_name: "Beer",
            snapshot_at: FROM + 1_000,
            created_at: NOW,
            stock_ml: 1_000,
            unit_cost: 2,
            product_snapshot: { id: "beer", size: 1000, cost: 2000 },
          },
        ],
      }),
    );
    expect(result.money.debt.value).toBe(500);
    expect(result.money.stock.value).toBe(2_000);
  });

  it("does not trust a debt snapshot after an unexplained older-dated backfill", () => {
    const result = report(
      source({
        debts: [{ name: "Customer", amount: 9_999 }],
        debtEntries: [
          { id: 1, customer_name: "Customer", t: FROM + 1_000, amount: 500 },
          { id: 2, customer_name: "Customer", t: FROM + 500, amount: 100, synced_at: null },
        ],
        debtSnapshots: [
          {
            id: 1,
            customer_name: "Customer",
            snapshot_at: FROM + 1_000,
            created_at: NOW,
            amount: 500,
            entry_id: 1,
          },
        ],
      }),
    );
    expect(result.money.debt.status).toBe(NOT_RECORDED);
    expect(result.money.debt.value).toBeNull();
  });

  it("labels missing historical stock costs and missing history Not recorded", () => {
    const missingCost = report(
      source({
        stockSnapshots: [
          {
            id: 1,
            product_id: "beer",
            product_name: "Beer",
            snapshot_at: FROM + 1_000,
            created_at: NOW,
            stock_ml: 1_000,
            unit_cost: null,
            product_snapshot: {},
          },
        ],
      }),
    );
    expect(missingCost.money.stock.status).toBe(NOT_RECORDED);
    expect(missingCost.money.stock.value).toBeNull();
    expect(missingCost.money.stock.items[0]?.productName).toBe("Beer");
    const missingHistory = report(source());
    expect(missingHistory.money.stock.status).toBe("Not recorded");
    expect(missingHistory.money.debt.status).toBe("Not recorded");
  });

  it("uses a recorded waste shift day and never prices old waste from the current product", () => {
    const shiftOpen = FROM - 2 * 60 * 60 * 1_000;
    const waste = {
      id: "waste-a",
      drink: "beer",
      t: FROM + 60 * 60 * 1_000,
      qty: 1,
      shift_id: "shift-a",
      reason: "Spoiled",
      unit_cost: 0.4,
      cost_snapshot: { id: "beer", size: 1000, cost: 400 },
    };
    const input = source({
      from: PREVIOUS_FROM,
      until: FROM,
      previousFrom: PREVIOUS_FROM - DAY,
      previousUntil: PREVIOUS_FROM,
      asOf: FROM,
      shifts: [{ id: "shift-a", open_at: shiftOpen, user_name: "A" }],
      waste: [waste],
    });
    const shiftReport = report(input);
    expect(shiftReport.profit.losses.value).toBe(400);
    const currentDay = report({
      ...input,
      from: FROM,
      until: UNTIL,
      previousFrom: PREVIOUS_FROM,
      previousUntil: FROM,
      asOf: UNTIL,
    });
    expect(currentDay.profit.losses.value).toBe(0);
    const missingCost = report(
      source({ waste: [{ ...waste, unit_cost: null, cost_snapshot: null }] }),
    );
    expect(missingCost.profit.losses.status).toBe(INCOMPLETE);
    expect(missingCost.profit.losses.value).not.toBe(400);
    expect(missingCost.profit.lines.find((line) => line.id === "losses")?.entries[0]?.status).toBe(
      NOT_RECORDED,
    );
  });

  it("de-duplicates losses that share a recorded operation ID", () => {
    const operationId = "shared-loss-operation";
    const result = report(
      source({
        moneyEntries: [
          {
            id: 1,
            category: "Stock loss",
            amount: -400,
            occurred_at: FROM + 1_000,
            note: "Duplicate ledger leg",
            operation_id: operationId,
          },
        ],
        waste: [
          {
            id: "waste-shared",
            drink: "beer",
            t: FROM + 1_000,
            qty: 1,
            operation_id: operationId,
            unit_cost: 0.4,
            cost_snapshot: { id: "beer", size: 1000, cost: 400 },
          },
        ],
        debtEntries: [
          {
            id: 2,
            kind: "writeoff",
            customer_name: "Customer",
            amount: -400,
            t: FROM + 1_000,
            operation_id: operationId,
          },
        ],
      }),
    );
    expect(result.profit.losses.value).toBe(400);
    expect(result.profit.lines.find((line) => line.id === "losses")?.entries).toHaveLength(1);

    const crossPeriod = report(
      source({
        waste: [
          {
            id: "waste-outside-period",
            drink: "beer",
            t: PREVIOUS_FROM + 1_000,
            qty: 1,
            operation_id: operationId,
            unit_cost: 0.4,
            cost_snapshot: { id: "beer", size: 1000, cost: 400 },
          },
        ],
        debtEntries: [
          {
            id: 2,
            kind: "writeoff",
            customer_name: "Customer",
            amount: -400,
            t: FROM + 1_000,
            operation_id: operationId,
          },
        ],
      }),
    );
    expect(crossPeriod.profit.losses.value).toBe(400);
  });

  it("distinguishes fully pre-opening periods from a clamped overlapping period", () => {
    const before = report(
      source({
        cutover: { cutover_at: FROM },
        statement: { cutover_required: true },
        from: PREVIOUS_FROM,
        until: FROM,
        previousFrom: PREVIOUS_FROM - DAY,
        previousUntil: PREVIOUS_FROM,
        asOf: FROM,
      }),
    );
    expect(before.availability).toBe("Not available");
    expect(before.profit.real.status).toBe("Not available");
    expect(ownerMoneyReportToCsv(before)).toContain("Not available");

    const clamped = report(
      source({
        cutover: { cutover_at: FROM },
        statement: {
          ...(source()["statement"] as Record<string, unknown>),
          clamped_from: true,
        },
        from: PREVIOUS_FROM,
        until: UNTIL,
        previousFrom: PREVIOUS_FROM - DAY,
        previousUntil: PREVIOUS_FROM,
        asOf: UNTIL,
      }),
    );
    expect(clamped.availability).toBe("available");
    expect(clamped.partial).toBe(true);
    expect(ownerMoneyReportToCsv(clamped)).toContain("Not available before the opening count");
  });

  it("uses food meal snapshots and batch losses without creating cash movements", () => {
    const result = report(
      source({
        drinks: [{ id: "meat", name: "Beef", product_type: "food_batch", size: 1, cost: 9_999 }],
        sales: [
          {
            id: 1,
            drink: "meat",
            t: FROM + 1_000,
            price: 750,
            pay: "cash",
            pour_ml: 7.5,
            cost_per_unit: 100,
          },
        ],
        foodMeals: [
          {
            id: "staff-meal",
            product_id: "meat",
            meal_type: "staff",
            person_name: "Amina",
            quantity: 1,
            total_cost: 20,
            occurred_at: FROM + 2_000,
          },
          {
            id: "owner-meal",
            product_id: "meat",
            meal_type: "owner",
            person_name: "Owner",
            quantity: 1,
            total_cost: 20,
            occurred_at: FROM + 2_500,
          },
        ],
        foodBatches: [
          {
            id: "batch-1",
            product_id: "meat",
            status: "finished",
            finished_at: FROM + 3_000,
            spoiled: 0,
            unexplained: 0.7,
            written_off: 0,
            unit_cost: 100,
          },
        ],
      }),
    );
    expect(result.profit.sales.net).toBe(750);
    expect(result.profit.cogs).toEqual({ value: 750, status: "available" });
    expect(result.profit.expenses).toEqual({ value: 20, status: "available" });
    expect(result.profit.losses).toEqual({ value: 70, status: "available" });
    expect(result.profit.ownerTakings).toEqual({ value: 20, status: "available" });
    expect(result.profit.real).toEqual({ value: -90, status: "available" });
    expect(result.profit.leftInBusiness).toEqual({ value: -110, status: "available" });
    expect(result.profit.lines.find((line) => line.id === "expenses")?.entries).toHaveLength(1);
    expect(result.profit.lines.find((line) => line.id === "owner")?.entries).toHaveLength(1);
    expect(source()["moneyEntries"] as unknown[]).toHaveLength(0);
  });

  it("marks missing food snapshots incomplete instead of using current product cost", () => {
    const result = report(
      source({
        drinks: [{ id: "meat", name: "Beef", product_type: "food_batch", size: 1, cost: 9_999 }],
        foodMeals: [
          {
            id: "staff-meal",
            product_id: "meat",
            meal_type: "staff",
            person_name: "Amina",
            quantity: 1,
            total_cost: null,
            occurred_at: FROM + 2_000,
          },
        ],
        foodBatches: [
          {
            id: "batch-1",
            product_id: "meat",
            status: "finished",
            finished_at: FROM + 3_000,
            spoiled: 1,
            unexplained: 0,
            written_off: 0,
            unit_cost: null,
          },
        ],
      }),
    );
    expect(result.profit.expenses.status).toBe(INCOMPLETE);
    expect(result.profit.losses.status).toBe(INCOMPLETE);
    expect(result.profit.real.status).toBe(INCOMPLETE);
    expect(result.profit.missingPrices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          productId: "meat",
          reason: "Food meal buying price or quantity",
        }),
        expect.objectContaining({ productId: "meat", reason: "Food batch loss buying price" }),
      ]),
    );
  });

  it("builds Nairobi day, week and month periods and moves by the same unit", () => {
    const day = makeMoneyPeriod("day", "2026-12-22");
    expect(day.from).toBe(FROM);
    expect(day.until).toBe(UNTIL);
    expect(shiftMoneyPeriod(day, -1).from).toBe(PREVIOUS_FROM);
    const week = makeMoneyPeriod("week", "2026-12-23");
    expect(week.from).toBe(Date.parse("2026-12-21T00:00:00+03:00"));
    const month = makeMoneyPeriod("month", "2026-12-23");
    expect(month.from).toBe(Date.parse("2026-12-01T00:00:00+03:00"));
    expect(month.until).toBe(Date.parse("2027-01-01T00:00:00+03:00"));
  });
});
