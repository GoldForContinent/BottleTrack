import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OwnerMoneyPanel } from "@/components/screens/owner-money";
import type { Dashboard } from "@/components/screens/shared";
import { nairobiToday } from "@/lib/kaunta.audit";
import { calculateOwnerMoneyReport, makeMoneyPeriod } from "@/lib/kaunta.owner-money";

const mocks = vi.hoisted(() => ({
  report: vi.fn(),
  export: vi.fn(),
  record: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({
  useServerFn: (fn: unknown) =>
    fn === "getOwnerMoneyReport"
      ? mocks.report
      : fn === "exportOwnerMoney"
        ? mocks.export
        : mocks.record,
}));
vi.mock("@/lib/kaunta.owner-money.functions", () => ({
  getOwnerMoneyReport: "getOwnerMoneyReport",
  exportOwnerMoney: "exportOwnerMoney",
  recordOwnerMoney: "recordOwnerMoney",
}));
vi.mock("@/lib/kaunta.offline.execution", () => ({
  runOffline: vi.fn(),
  offlineResultMessage: vi.fn(),
}));
vi.mock("@/components/screens/shared", () => ({
  EmptyNote: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  Field: ({ label, children }: { label: string; children: ReactNode }) => (
    <label>
      {label}
      {children}
    </label>
  ),
}));

function fixtureReport() {
  const period = makeMoneyPeriod("day", nairobiToday());
  const account = { opening: 1000, in: 0, out: 0, balance: 1000, categories: {}, entries: [] };
  return calculateOwnerMoneyReport({
    bar: { id: "bar-a", name: "Nairobi Bar" },
    cutover: { cutover_at: period.from - 86_400_000 },
    statement: { cash: account, mpesa: account },
    ...period,
    asOf: period.until,
    now: period.until,
    shifts: [],
    drinks: [],
    sales: [],
    moneyEntries: [],
    waste: [],
    debtEntries: [],
    debts: [],
    stockSnapshots: [],
    debtSnapshots: [],
  });
}

describe("OwnerMoneyPanel", () => {
  beforeEach(() => {
    mocks.report.mockReset().mockResolvedValue(fixtureReport());
    mocks.export.mockReset().mockResolvedValue({ fileName: "owner.csv", csv: "csv" });
    mocks.record.mockReset();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:owner-money"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  });

  it("keeps both views, expandable lines and phone-readable exports", async () => {
    render(
      <OwnerMoneyPanel
        data={{ shifts: [], user: { id: "owner" } } as unknown as Dashboard}
        onRefresh={async () => undefined}
        onAddPrices={() => undefined}
      />,
    );

    expect(
      await screen.findByRole("button", { name: "Open entries for Sales" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Times use Nairobi/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous period" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next period" })).toBeInTheDocument();
    expect(screen.queryByText("Top 5 products by profit")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "WHERE IS MY MONEY?" }));
    expect(await screen.findByText("Top 5 products by profit")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "DID I MAKE MONEY?" }));
    fireEvent.click(screen.getByRole("button", { name: "CSV" }));
    await waitFor(() =>
      expect(mocks.export).toHaveBeenCalledWith({
        data: expect.objectContaining({ format: "csv" }),
      }),
    );
    expect(await screen.findByText(/CSV exported from the same report figures/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Open entries for Sales" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/No individual entries were recorded/)).toBeInTheDocument();
  });
});
