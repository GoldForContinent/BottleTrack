import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { CounterView } from "@/components/screens/counter";
import type { Dashboard, RoundLine } from "@/components/screens/shared";

vi.mock("@tanstack/react-start", () => ({ useServerFn: () => vi.fn() }));
vi.mock("@/lib/kaunta.functions", () => ({ recordOwnerCashTake: () => undefined }));
vi.mock("@/lib/kaunta.offline.execution", () => ({
  runOffline: vi.fn(),
  offlineResultMessage: (result: { status: string }, success: string) =>
    result.status === "synced" ? success : "Review required",
}));
vi.mock("@/components/screens/money", () => ({ MoneySheet: () => null }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

const pack = {
  id: "pack-1",
  bar_id: "bar-1",
  name: "Soda",
  cost: 220,
  size: 20,
  full_price: 300,
  half_price: 0,
  quarter_price: 0,
  shot_ml: 1,
  shot_price: 15,
  stock_ml: 25,
  open: 1.25,
  sold_ml: 0,
  unit: "pack",
  sub_unit: "piece",
  cups: [],
  keg: 0,
  goods: 1,
  product_type: "pack",
  divisible: 0,
  barrel_ml: 50000,
  barrels: 0,
};

const food = {
  ...pack,
  id: "food-1",
  name: "Food portions",
  cost: 50,
  size: 1,
  full_price: 180,
  shot_ml: 0,
  shot_price: 0,
  stock_ml: 4,
  open: 4,
  unit: "portion",
  sub_unit: "",
  cups: [
    { label: "Half", ml: 0.5, price: 100 },
    { label: "Full", ml: 1, price: 180 },
  ],
  product_type: "food",
  food_mode: "portion",
  food_unit_cost: 50,
};

const weighedFood = {
  ...food,
  id: "food-weight",
  name: "Weighed food",
  stock_ml: 10,
  open: 10,
  unit: "kg",
  cups: [{ label: "Per kg", ml: 1, price: 200, customWeight: true }],
  food_mode: "weight",
  food_unit_cost: 100,
};

const round: RoundLine[] = [
  {
    operationId: "whole-line",
    drinkId: pack.id,
    size: "unit",
    quantity: 1,
    unitPrice: 300,
    label: "Soda · Whole pack",
  },
  {
    operationId: "piece-line",
    drinkId: pack.id,
    size: "sub",
    quantity: 5,
    unitPrice: 15,
    label: "Soda · piece",
  },
];

const data = {
  user: { id: "staff-1" },
  bar: { id: "bar-1" },
  drinks: [pack],
  shifts: [],
  recentSales: [],
  debts: [],
} as unknown as Dashboard;

function renderFoodCounter(drink: Dashboard["drinks"][number], roundLines: RoundLine[] = []) {
  const setRound = vi.fn();
  const onCharge = vi.fn();
  render(
    <CounterView
      data={{ ...data, drinks: [drink] } as unknown as Dashboard}
      role="staff"
      round={roundLines}
      setRound={setRound}
      roundId="food-round"
      setRoundId={vi.fn()}
      payment="cash"
      setPayment={vi.fn()}
      customer=""
      setCustomer={vi.fn()}
      debtPhone=""
      setDebtPhone={vi.fn()}
      onCharge={onCharge}
      busy={false}
      shiftOpen
      onRefresh={vi.fn()}
    />,
  );
  return { setRound, onCharge };
}

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("Counter pack stock guards", () => {
  it("counts every portion in the round before allowing another piece", () => {
    const setRound = vi.fn();
    render(
      <CounterView
        data={data}
        role="staff"
        round={round}
        setRound={setRound}
        roundId="round-1"
        setRoundId={vi.fn()}
        payment="cash"
        setPayment={vi.fn()}
        customer=""
        setCustomer={vi.fn()}
        debtPhone=""
        setDebtPhone={vi.fn()}
        onCharge={vi.fn()}
        busy={false}
        shiftOpen
        onRefresh={vi.fn()}
      />,
    );

    // One whole pack (20) plus five pieces already uses all 25 pieces.
    fireEvent.click(screen.getByRole("button", { name: "Increase Soda · piece" }));
    expect(setRound).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Decrease Soda · piece" }));
    expect(setRound).toHaveBeenCalledOnce();
    expect(setRound.mock.calls[0]?.[0][1]).toMatchObject({ quantity: 4 });
  });

  it("shows a spinner while the sale is being recorded", () => {
    render(
      <CounterView
        data={data}
        role="staff"
        round={round}
        setRound={vi.fn()}
        roundId="round-1"
        setRoundId={vi.fn()}
        payment="cash"
        setPayment={vi.fn()}
        customer=""
        setCustomer={vi.fn()}
        debtPhone=""
        setDebtPhone={vi.fn()}
        onCharge={vi.fn()}
        busy
        shiftOpen
        onRefresh={vi.fn()}
      />,
    );

    const chargeButton = screen.getByRole("button", { name: /Recording/ });
    expect(chargeButton).toHaveAttribute("aria-busy", "true");
    expect(chargeButton.querySelector("svg.animate-spin")).not.toBeNull();
  });

  it("adds fractional food portions using their stored conversion", () => {
    const { setRound } = renderFoodCounter(food);
    fireEvent.click(screen.getByRole("tab", { name: "Food" }));
    fireEvent.click(screen.getByRole("button", { name: "Add Food portions, KES 100" }));
    fireEvent.click(screen.getByRole("button", { name: /Half KES 100/ }));

    const update = setRound.mock.calls[0]?.[0];
    const next = typeof update === "function" ? update([]) : update;
    expect(next[0]).toMatchObject({
      drinkId: food.id,
      size: "food0",
      quantity: 1,
      unitPrice: 100,
    });
  });

  it("captures weighed food and uses weight times the per-kg price", () => {
    const { setRound } = renderFoodCounter(weighedFood);
    fireEvent.click(screen.getByRole("tab", { name: "Food" }));
    fireEvent.click(screen.getByRole("button", { name: "Add Weighed food, KES 200" }));
    fireEvent.change(screen.getByLabelText("Actual food weight kg"), {
      target: { value: "0.75" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add to round" }));

    const update = setRound.mock.calls[0]?.[0];
    const next = typeof update === "function" ? update([]) : update;
    expect(next[0]).toMatchObject({
      drinkId: weighedFood.id,
      size: "food0",
      quantity: 1,
      unitPrice: 200,
      weightKg: 0.75,
    });
  });

  it("shows the weighed line total and allows charging", () => {
    const weighedLine: RoundLine = {
      operationId: "weight-line",
      drinkId: weighedFood.id,
      size: "food0",
      quantity: 1,
      unitPrice: 200,
      weightKg: 0.75,
      label: "Weighed food · Per kg",
    };
    const { onCharge } = renderFoodCounter(weighedFood, [weighedLine]);
    expect(screen.getAllByText("KES 150").length).toBeGreaterThan(0);
    expect(screen.getByText("0.75 kg")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Charge" }));
    expect(onCharge).toHaveBeenCalledOnce();
  });
});
