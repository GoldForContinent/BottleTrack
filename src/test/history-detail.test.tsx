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
});
