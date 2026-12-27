import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { HistoryView } from "@/components/screens/history";
import type { Dashboard } from "@/components/screens/shared";
import type { HistoryEvent, HistoryResult } from "@/lib/kaunta.history";

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  export: vi.fn(),
  returnSale: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({
  useServerFn: (fn: unknown) =>
    fn === "history" ? mocks.history : fn === "export" ? mocks.export : mocks.returnSale,
}));
vi.mock("@/lib/kaunta.history.functions", () => ({
  getSimplifiedHistory: "history",
  exportSimplifiedHistory: "export",
}));
vi.mock("@/lib/kaunta.functions", () => ({
  returnSale: "return",
  getDashboard: vi.fn(),
}));
vi.mock("@/lib/kaunta.offline.execution", () => ({
  runOffline: vi.fn(),
  offlineResultMessage: (_result: unknown, success: string) => success,
}));

const event: HistoryEvent = {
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
  occurred_at: Date.parse("2026-12-27T12:00:00+03:00"),
  created_at: Date.parse("2026-12-27T12:00:01+03:00"),
  shift_id: "shift-a",
  source_table: "sales",
  source_id: "1",
  history_view: "sales",
  group_day: "2026-12-27",
};

const result: HistoryResult = {
  events: [event],
  total: 1,
  page: 1,
  pageSize: 50,
  shifts: [
    {
      id: "shift-a",
      barId: "bar-a",
      userId: "staff",
      userName: "Staff",
      openAt: Date.parse("2026-12-27T11:00:00+03:00"),
      closeAt: null,
    },
  ],
  shiftDetails: [],
  snapshots: [],
};

const data = {
  user: { id: "owner" },
  shifts: [],
  recentSales: [],
  drinks: [],
} as unknown as Dashboard;

describe("History screen", () => {
  it("offers All, Sales and Activity, a Nairobi calendar, and row details", async () => {
    mocks.history.mockResolvedValue(result);
    render(<HistoryView data={data} onRefresh={vi.fn()} />);
    expect(await screen.findByText(/Staff sold Drink/)).toBeInTheDocument();
    expect(screen.queryByText(/shift-a/)).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "All" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Sales" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Activity" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Audit" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Sales" }));
    await waitFor(() =>
      expect(mocks.history).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ view: "sales" }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Open detail:/ }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose Nairobi history day" }));
    expect(screen.getByText("Africa/Nairobi · select a day")).toBeInTheDocument();
  });
});
