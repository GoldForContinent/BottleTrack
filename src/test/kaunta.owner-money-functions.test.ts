// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireOwnerDesk: vi.fn(),
  calculate: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const chain: Record<string, unknown> = {};
    chain["middleware"] = () => chain;
    chain["inputValidator"] = () => chain;
    chain["handler"] = (handler: unknown) => ({ handler });
    return chain;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/kaunta.functions", () => ({ requireOwnerDesk: mocks.requireOwnerDesk }));
vi.mock("@/lib/kaunta.audit", () => ({ nairobiDayKey: () => "2026-12-22" }));
vi.mock("@/lib/kaunta.money", () => ({ OWNER_MONEY_CATEGORIES: ["Sales"] }));
vi.mock("@/lib/kaunta.owner-money", () => ({
  calculateOwnerMoneyReport: mocks.calculate,
  ownerMoneyReportToCsv: vi.fn(),
  ownerMoneyReportToPdf: vi.fn(),
}));

import { loadOwnerMoneyReport } from "@/lib/kaunta.owner-money.functions";

const NOW = 1_000_000;
const request = {
  from: NOW - 100,
  until: NOW + 100,
  previousFrom: NOW - 200,
  previousUntil: NOW - 100,
};

function contextWithRpc(rpc: ReturnType<typeof vi.fn>) {
  return {
    supabase: { rpc } as never,
    userId: "owner-1",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  mocks.requireOwnerDesk.mockResolvedValue({ barId: "bar-a" });
  mocks.calculate.mockImplementation((input) => ({ input }));
});

describe("Owner Money Food source loader", () => {
  it("merges the Food rows into the existing report source", async () => {
    const rpc = vi.fn(async (name: string) => {
      if (name === "get_owner_money_report_source") {
        return { data: { base: true }, error: null };
      }
      if (name === "get_food_report_source") {
        return {
          data: { foodMeals: [{ id: "meal-1" }], foodBatches: [{ id: "batch-1" }] },
          error: null,
        };
      }
      throw new Error(`Unexpected RPC: ${name}`);
    });

    await loadOwnerMoneyReport(contextWithRpc(rpc), request);

    expect(mocks.calculate).toHaveBeenCalledWith({
      base: true,
      foodMeals: [{ id: "meal-1" }],
      foodBatches: [{ id: "batch-1" }],
    });
    expect(rpc).toHaveBeenCalledWith("get_food_report_source", {
      p_bar_id: "bar-a",
      p_from: request.previousFrom,
      p_until: request.until,
      p_as_of: NOW,
    });
  });

  it("keeps the legacy report when the Food RPC is not deployed yet", async () => {
    const rpc = vi.fn(async (name: string) => {
      if (name === "get_owner_money_report_source") {
        return { data: { base: true }, error: null };
      }
      return {
        data: null,
        error: {
          message: "Could not find the function public.get_food_report_source in the schema cache",
        },
      };
    });

    await loadOwnerMoneyReport(contextWithRpc(rpc), request);

    expect(mocks.calculate).toHaveBeenCalledWith({ base: true });
  });

  it("does not hide real Food source errors", async () => {
    const rpc = vi.fn(async (name: string) => {
      if (name === "get_owner_money_report_source") {
        return { data: { base: true }, error: null };
      }
      return { data: null, error: { message: "Owner access is required" } };
    });

    await expect(loadOwnerMoneyReport(contextWithRpc(rpc), request)).rejects.toThrow(
      /Owner access is required/,
    );
    expect(mocks.calculate).not.toHaveBeenCalled();
  });
});
