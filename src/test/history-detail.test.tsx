import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { HistoryDetailDialog } from "@/components/screens/history-detail";
import type { HistoryEvent, HistoryResult } from "@/lib/kaunta.history";

const result: HistoryResult = {
  events: [],
  total: 0,
  page: 1,
  pageSize: 50,
  shifts: [],
  shiftDetails: [],
  snapshots: [],
};

const event: HistoryEvent = {
  id: 1,
  event_type: "product_updated",
  category: "product",
  product_id: "drink-a",
  product_name: "Drink",
  field: "full_price",
  stock_before: null,
  stock_after: null,
  quantity_delta: null,
  quantity_label: "",
  amount: null,
  reason: "Price correction",
  actor_name: "Owner",
  actor_role: "owner",
  occurred_at: Date.parse("2026-12-27T12:00:00+03:00"),
  created_at: Date.parse("2026-12-27T12:00:01+03:00"),
  shift_id: null,
  source_table: "drinks",
  source_id: "drink-a",
  old_value: 100,
  new_value: 120,
  product_snapshot: { id: "drink-a", name: "Drink", full_price: 120 },
};

describe("History detail", () => {
  it("renders complete before/after values and explicit missing fields in a dialog", () => {
    render(<HistoryDetailDialog event={event} result={result} open onOpenChange={vi.fn()} />);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("History detail")).toBeInTheDocument();
    expect(within(dialog).getAllByText("full price").length).toBeGreaterThan(0);
    expect(within(dialog).getByText("100")).toBeInTheDocument();
    expect(within(dialog).getAllByText("120").length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText("Not recorded").length).toBeGreaterThan(0);
    expect(within(dialog).getByText("Quantity").parentElement).toHaveTextContent("Not recorded");
    expect(within(dialog).getByText("Price correction")).toBeInTheDocument();
  });

  it("shows captured ledger balances and the recorded late-sync flag", () => {
    const moneyEvent: HistoryEvent = {
      ...event,
      event_type: "money_entry",
      category: "money",
      product_id: null,
      product_name: "",
      amount: 200,
      old_value: null,
      new_value: null,
      product_snapshot: {},
      metadata: {
        owner_flagged: true,
        history_details: {
          balances: { cash: { before: 1000, after: 800 } },
          account: "cash",
        },
      },
    };
    render(<HistoryDetailDialog event={moneyEvent} result={result} open onOpenChange={vi.fn()} />);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Recorded ledger details")).toBeInTheDocument();
    expect(within(dialog).getAllByText("1,000").length).toBeGreaterThan(0);
    expect(within(dialog).getByText("Late sync").parentElement).toHaveTextContent("Yes");
  });

  it("hides internal database identifiers in the detail and nested records", () => {
    const technicalEvent: HistoryEvent = {
      ...event,
      shift_id: "shift-a",
      operation_id: "operation-a",
      source_id: "34",
      product_snapshot: {
        id: "drink-a",
        bar_id: "bar-a",
        shift_id: "shift-a",
        operation_id: "operation-a",
        name: "Drink",
        full_price: 120,
      },
    };
    render(
      <HistoryDetailDialog event={technicalEvent} result={result} open onOpenChange={vi.fn()} />,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByText("Shift ID")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Operation ID")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Source")).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/shift-a/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/operation-a/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/bar-a/)).not.toBeInTheDocument();
    expect(within(dialog).getAllByText("Drink").length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText("120").length).toBeGreaterThan(0);
  });

  it("uses recorded food units without inferring a missing unit", () => {
    const foodSnapshot = {
      id: "food-1",
      name: "Rice",
      product_type: "food",
      food_mode: null,
      unit: null,
    };
    const foodEvent: HistoryEvent = {
      ...event,
      product_snapshot: foodSnapshot,
      stock_before: 2,
      stock_after: 1,
    };
    const view = render(
      <HistoryDetailDialog event={foodEvent} result={result} open onOpenChange={vi.fn()} />,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Stock before")).toBeInTheDocument();
    expect(within(dialog).queryByText("Stock before (ml)")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Stock before (full portions)")).not.toBeInTheDocument();
    view.rerender(
      <HistoryDetailDialog
        event={{
          ...foodEvent,
          product_snapshot: {
            ...foodSnapshot,
            food_mode: "weight",
            unit: "kg",
          },
        }}
        result={result}
        open
        onOpenChange={vi.fn()}
      />,
    );
    expect(within(dialog).getByText("Stock before (kg)")).toBeInTheDocument();
    expect(within(dialog).getByText("Stock after (kg)")).toBeInTheDocument();
  });

  it("uses pack labels and piece units instead of bottle labels", () => {
    const packSnapshot = {
      id: "pack-1",
      product_type: "pack",
      goods: 1,
      keg: 0,
      name: "matches",
      unit: "Matches packet",
      sub_unit: "Match box",
      size: 8,
      cost: 30,
      full_price: 60,
      shot_ml: 1,
      shot_price: 5,
      stock_ml: 50,
      sold_ml: 1,
      open: 6.25,
      cups: [],
      barrels: 0,
      barrel_ml: 50000,
      divisible: 0,
      half_price: 0,
      quarter_price: 0,
      food_mode: null,
      food_unit_cost: null,
      low_stock: 0,
    };
    const changes = [
      { field: "open", old_value: 6.625, new_value: 6.25 },
      { field: "cost", old_value: 40, new_value: 30 },
      { field: "unit", old_value: "Matches", new_value: "Matches packet" },
      { field: "name", old_value: "Kiberiti", new_value: "matches" },
    ] as const;
    const packEvent: HistoryEvent = {
      ...event,
      id: 10,
      event_type: "product_updated",
      category: "product",
      product_id: "pack-1",
      product_name: "matches",
      field: "shot_price",
      old_value: 6,
      new_value: 5,
      stock_before: 52,
      stock_after: 50,
      quantity_delta: -2,
      quantity_label: "-2 Match boxes",
      shift_id: "shift-a",
      product_snapshot: packSnapshot,
      related_events: changes.map((change, index) => ({
        ...event,
        id: 11 + index,
        event_type: "product_updated",
        category: "product",
        product_id: "pack-1",
        product_name: "matches",
        field: change.field,
        old_value: change.old_value,
        new_value: change.new_value,
        product_snapshot: packSnapshot,
      })),
    };
    const packResult: HistoryResult = {
      ...result,
      snapshots: [
        {
          shiftId: "shift-a",
          phase: "close",
          products: [
            {
              productId: "pack-1",
              productName: "matches",
              stockMl: 50,
              opening: 52,
              added: 0,
              sold: 2,
              other: 0,
              closing: 50,
            },
          ],
        },
      ],
    };
    const view = render(
      <HistoryDetailDialog event={packEvent} result={packResult} open onOpenChange={vi.fn()} />,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/updated matches/)).toHaveTextContent("price per piece");
    expect(within(dialog).getByText("Stock before (total pieces)")).toBeInTheDocument();
    expect(within(dialog).getByText("Stock after (total pieces)")).toBeInTheDocument();
    expect(within(dialog).getAllByText("price per piece").length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText("pieces inside").length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText("purchase price per full pack").length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText("packet, box or bundle name").length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText("piece name").length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText("single pieces").length).toBeGreaterThan(0);
    expect(within(dialog).getByText("Pack")).toBeInTheDocument();
    expect(within(dialog).getByText("Current recorded stock (total pieces)")).toBeInTheDocument();
    expect(within(dialog).getByText("Opening (total pieces)")).toBeInTheDocument();
    expect(within(dialog).queryByText("shot price")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("shot size")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("stock (ml)")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("barrel count")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("barrel size")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("selling sizes")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("food mode")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("half price")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("quarter price")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("divisible")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("-2 -2 Match boxes")).not.toBeInTheDocument();
    expect(within(dialog).getAllByText("-2 Match boxes").length).toBeGreaterThan(0);
    view.rerender(
      <HistoryDetailDialog
        event={{
          ...packEvent,
          quantity_delta: -10,
          quantity_label: "-1 Matches packet + 2 Match boxes",
        }}
        result={packResult}
        open
        onOpenChange={vi.fn()}
      />,
    );
    expect(within(dialog).getAllByText("-1 Matches packet + 2 Match boxes").length).toBeGreaterThan(
      0,
    );
    expect(
      within(dialog).queryByText("-10 -1 Matches packet + 2 Match boxes"),
    ).not.toBeInTheDocument();
  });
});
