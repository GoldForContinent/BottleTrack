import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Dashboard } from "@/components/screens/shared";
import { OwnerDesk } from "@/components/screens/owner-desk";
import { DAY_MS, PREPAID_PACKAGES } from "@/lib/kaunta.rules";

const { serverFn } = vi.hoisted(() => ({ serverFn: vi.fn() }));

vi.mock("@tanstack/react-start", () => ({ useServerFn: () => serverFn }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { auth: { updateUser: vi.fn() } },
}));
vi.mock("@/lib/kaunta.functions", () => ({
  createManualPaymentRequest: () => undefined,
  getPaymentInfo: () => undefined,
  getSalesReport: () => undefined,
  regenerateJoinCode: () => undefined,
  renameBar: () => undefined,
  requestStkPayment: () => undefined,
  saveStaff: () => undefined,
  startNewDay: () => undefined,
  updateAccountProfile: () => undefined,
}));
vi.mock("@/lib/kaunta.offline.execution", () => ({
  runOffline: vi.fn(),
  offlineResultMessage: vi.fn(),
}));
vi.mock("@/components/screens/owner-money", () => ({ OwnerMoneyPanel: () => null }));
vi.mock("@/components/screens/owner-shifts", () => ({ OwnerShiftPanel: () => null }));
vi.mock("@/components/screens/food", () => ({ FoodView: () => null }));
vi.mock("@/components/screens/stock", () => ({ VarianceChip: () => null }));
vi.mock("@/components/screens/shared", () => ({
  Field: ({ label, children }: { label: string; children: ReactNode }) => (
    <div>
      <span>{label}</span>
      {children}
    </div>
  ),
  Metric: ({ label, value }: { label: string; value: string }) => (
    <div>
      {label}: {value}
    </div>
  ),
  EmptyNote: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  closeCounts: () => ({}),
  closeNum: () => null,
  summarizeSales: () => ({ revenue: 0, cost: 0, profit: 0, uncosted: 0 }),
}));

describe("OwnerDesk free trial", () => {
  beforeEach(() => {
    serverFn.mockReset();
    serverFn.mockResolvedValue({
      paybill: "123456",
      account: "trial-bar",
      packages: PREPAID_PACKAGES,
      stkEnabled: true,
    });
  });

  it("shows trial time and disables the visible payment controls", async () => {
    const now = Date.now();
    const data = {
      profile: { full_name: "Owner", phone: "0712345678" },
      bar: { name: "Trial Bar", slug: "trial-bar" },
      subscription: null,
      subscriptionAccess: {
        end: now + 7 * DAY_MS,
        status: "trial",
        owner_locked: false,
        shifts_blocked: false,
      },
      drinks: [],
      recentSales: [],
      changes: [],
      shifts: [],
      restocks: [],
      waste: [],
      stocktakes: [],
      payments: [],
    } as unknown as Dashboard;

    render(<OwnerDesk data={data} onRefresh={async () => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Money" }));

    const trialMessage = await screen.findByText(/Free trial active:/);
    expect(trialMessage).toHaveTextContent("Payments open after");
    expect(trialMessage).toHaveTextContent("remaining");
    await screen.findByText("KES 35");

    expect(screen.getByRole("combobox", { name: "Prepaid package" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Payment method" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "M-Pesa transaction code" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Request admin approval" })).toBeDisabled();
    await waitFor(() => expect(serverFn).toHaveBeenCalled());
  });
});
