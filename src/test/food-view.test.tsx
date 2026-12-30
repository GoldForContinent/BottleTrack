import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FoodView } from "@/components/screens/food";
import type { Dashboard } from "@/components/screens/shared";
import type { FoodBatch, FoodDashboard } from "@/lib/kaunta.food";

const mocks = vi.hoisted(() => ({
  getBatches: vi.fn(),
  getReport: vi.fn(),
  recordSale: vi.fn(),
  saveProduct: vi.fn(),
  createBatch: vi.fn(),
  finishBatch: vi.fn(),
  recordMeal: vi.fn(),
  runOffline: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/kaunta.food.functions", () => ({
  getFoodBatches: mocks.getBatches,
  getFoodReport: mocks.getReport,
  saveFoodProduct: mocks.saveProduct,
  createFoodBatch: mocks.createBatch,
  finishFoodBatch: mocks.finishBatch,
  recordFoodMeal: mocks.recordMeal,
}));
vi.mock("@/lib/kaunta.functions", () => ({ recordSale: mocks.recordSale }));
vi.mock("@/lib/kaunta.offline.execution", () => ({
  runOffline: mocks.runOffline,
  offlineResultMessage: (result: { status: string }, success: string) =>
    result.status === "synced" ? success : "Saved on this device",
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

const product = {
  id: "cuts-1",
  bar_id: "bar-1",
  name: "Mtura",
  product_type: "food_batch",
  food_kind: "cuts",
  food_mode: "batch",
  food_settings: { cuts_per_length: 8, price_per_cut: 20 },
  stock_ml: 8,
  cups: [],
  unit: "cut",
  size: 1,
  goods: 1,
  keg: 0,
  cost: 160,
};

const batch: FoodBatch = {
  id: "batch-1",
  bar_id: "bar-1",
  product_id: product.id,
  food_kind: "cuts",
  status: "open",
  quantity: 1,
  expected: 8,
  remaining: 8,
  unit: "length",
  stock_unit: "cut",
  cost: 160,
  unit_cost: 20,
  details: { cuts_per_length: 8, price_per_cut: 20 },
  preparations: [],
  who: "Owner",
  created_by: "owner-1",
  created_at: 1,
  finished_at: null,
  sold: 0,
  left_over: 0,
  spoiled: 0,
  staff_eaten: 0,
  owner_eaten: 0,
  unexplained: 0,
  written_off: 0,
  expected_money: 0,
  actual_money: 0,
  difference: 0,
  carry_forward: 0,
  carried_from: null,
  operation_id: "create-1",
  finish_operation_id: null,
};

const food: FoodDashboard = {
  batches: [batch],
  products: [product] as unknown as FoodDashboard["products"],
  legacyFood: [],
  plateSuggestions: {},
};

function dashboard(role: "owner" | "staff"): Dashboard {
  return {
    user: { id: role === "owner" ? "owner-1" : "staff-1", email: `${role}@test` },
    profile: { full_name: role === "owner" ? "Owner" : "Staff" },
    bar: { id: "bar-1" },
    role,
    drinks: [product],
    shifts: [
      {
        id: `shift-${role}`,
        bar_id: "bar-1",
        user_id: role === "owner" ? "owner-1" : "staff-1",
        open_at: 1,
        close_at: null,
      },
    ],
    recentSales: [],
    debts: [],
  } as unknown as Dashboard;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getBatches.mockResolvedValue(food);
  mocks.getReport.mockResolvedValue({ sales: [], raw: 0, roasted: 0, combined: 0 });
  mocks.recordSale.mockResolvedValue({ sale_id: 1, food_price_warning: false });
  mocks.runOffline.mockImplementation(async (_data, _type, payload, handler) => {
    const result = await handler({ data: payload });
    return { status: "synced", result };
  });
});

describe("Food phone screen", () => {
  it("sells a fixed cut with the open batch and payment method", async () => {
    render(<FoodView data={dashboard("staff")} role="staff" onRefresh={vi.fn()} />);
    const addCut = await screen.findByRole("button", { name: /Add cut/ });
    fireEvent.click(addCut);
    await waitFor(() => expect(mocks.runOffline).toHaveBeenCalledOnce());
    expect(mocks.runOffline.mock.calls[0]?.[1]).toBe("sale");
    expect(mocks.runOffline.mock.calls[0]?.[2]).toMatchObject({
      drinkId: product.id,
      foodBatchId: batch.id,
      foodSaleKind: "cut",
      foodItem: "cut",
      quantity: 1,
      payment: "cash",
    });
    expect(mocks.recordSale).toHaveBeenCalledOnce();
    expect(screen.queryByRole("tab", { name: "Setup" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Redo old food" })).not.toBeInTheDocument();
  });

  it("locks finish reconciliation and ignores duplicate submits", async () => {
    let resolveFinish: ((value: Record<string, unknown>) => void) | undefined;
    mocks.finishBatch.mockImplementation(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveFinish = resolve;
        }),
    );
    render(<FoodView data={dashboard("owner")} role="owner" onRefresh={vi.fn()} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Batches" }));
    fireEvent.click(await screen.findByRole("button", { name: "Finish" }));
    const form = screen.getByRole("button", { name: "Finish batch" }).closest("form");
    expect(form).not.toBeNull();
    const inputs = screen.getAllByRole("spinbutton");
    expect(inputs).toHaveLength(4);

    fireEvent.submit(form!);
    fireEvent.submit(form!);
    expect(mocks.runOffline).toHaveBeenCalledTimes(1);
    expect(mocks.runOffline.mock.calls[0]?.[1]).toBe("food_batch_finish");
    expect(resolveFinish).toBeDefined();
    resolveFinish!({
      sold: 0,
      left_over: 8,
      spoiled: 0,
      staff_eaten: 0,
      owner_eaten: 0,
      unexplained: 0,
      carry_forward: 8,
      expected_money: 0,
      actual_money: 0,
      difference: 0,
    });
    expect(await screen.findByText("Finished reconciliation")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Finished" })).toBeDisabled();
    inputs.forEach((input) => expect(input).toBeDisabled());

    fireEvent.submit(form!);
    expect(mocks.runOffline).toHaveBeenCalledTimes(1);
  });

  it("shows owners setup, redo and a Nairobi-day food report", async () => {
    render(<FoodView data={dashboard("owner")} role="owner" onRefresh={vi.fn()} />);
    expect(await screen.findByRole("tab", { name: "Setup" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Redo old food" })).toBeInTheDocument();
    expect(screen.getByLabelText("Food report day")).toHaveAttribute("type", "date");
    fireEvent.click(screen.getByRole("tab", { name: "Setup" }));
    expect(screen.getByRole("button", { name: "Raw / roasted meat" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cuts / mtura" })).toBeInTheDocument();
  });
});
