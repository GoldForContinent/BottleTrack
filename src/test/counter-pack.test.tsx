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
  Dialog: ({ children }: { children: ReactNode }) => <>{children}</>,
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
});
