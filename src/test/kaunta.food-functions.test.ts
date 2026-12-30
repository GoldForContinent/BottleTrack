// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireOwnerDesk: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const chain: Record<string, unknown> = {};
    chain["middleware"] = () => chain;
    chain["inputValidator"] = (validator: unknown) => {
      chain["validator"] = validator;
      return chain;
    };
    chain["handler"] = (handler: unknown) => ({
      handler,
      validator: chain["validator"],
    });
    return chain;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/lib/kaunta.functions", () => ({ requireOwnerDesk: mocks.requireOwnerDesk }));

import {
  createFoodBatch,
  finishFoodBatch,
  recordFoodMeal,
  saveFoodProduct,
} from "@/lib/kaunta.food.functions";

const OPERATION = "00000000-0000-4000-8000-000000000001";
const context = { supabase: { rpc: mocks.rpc }, userId: "owner-1" };

type Handler = (args: {
  data: Record<string, unknown>;
  context: typeof context;
}) => Promise<unknown>;

function handler(fn: unknown): Handler {
  const wrapped = fn as {
    handler: Handler;
    validator?: (input: unknown) => Record<string, unknown>;
  };
  return async (args) =>
    wrapped.handler({
      ...args,
      data: wrapped.validator ? wrapped.validator(args.data) : args.data,
    });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireOwnerDesk.mockResolvedValue({ barId: "bar-1" });
  mocks.rpc.mockResolvedValue({ data: { ok: true }, error: null });
});

describe("Food server function handlers", () => {
  it("validates and maps product setup to the owner RPC", async () => {
    mocks.rpc.mockResolvedValue({ data: { id: "product-1" }, error: null });
    const result = await handler(saveFoodProduct)({
      data: {
        name: "  Beef  ",
        foodKind: "meat",
        settings: { raw_price_per_kg: 100 },
        operationId: OPERATION,
        occurredAt: 123,
        shiftId: "shift-1",
      },
      context,
    });

    expect(result).toEqual({ id: "product-1" });
    expect(mocks.requireOwnerDesk).toHaveBeenCalledWith(context.supabase, "owner-1");
    expect(mocks.rpc).toHaveBeenCalledWith("save_food_batch_product", {
      p_name: "Beef",
      p_food_kind: "meat",
      p_settings: { raw_price_per_kg: 100 },
      p_product_id: null,
      p_reason: "Food product setup",
      p_operation_id: OPERATION,
      p_occurred_at: 123,
      p_shift_id: "shift-1",
    });
  });

  it("maps batch creation with default details and stable operation metadata", async () => {
    mocks.rpc.mockResolvedValue({ data: { id: "batch-1" }, error: null });
    await handler(createFoodBatch)({
      data: {
        productId: "product-1",
        quantity: 2,
        cost: 100,
        operationId: OPERATION,
        occurredAt: 123,
        syncedAt: 124,
        shiftId: "shift-1",
      },
      context,
    });

    expect(mocks.rpc).toHaveBeenCalledWith("create_food_batch", {
      p_product_id: "product-1",
      p_quantity: 2,
      p_cost: 100,
      p_expected: null,
      p_who: "",
      p_details: {},
      p_preparations: [],
      p_occurred_at: 123,
      p_synced_at: 124,
      p_shift_id: "shift-1",
      p_operation_id: OPERATION,
    });
  });

  it("maps batch finishing without dropping reconciliation values", async () => {
    mocks.rpc.mockResolvedValue({ data: { batch_id: "batch-1", status: "finished" }, error: null });
    await handler(finishFoodBatch)({
      data: {
        batchId: "batch-1",
        finishing: { leftOver: 1.5, spoiled: 0.25, carryForward: 1.25 },
        operationId: OPERATION,
        occurredAt: 123,
        syncedAt: 124,
        shiftId: "shift-1",
      },
      context,
    });

    expect(mocks.rpc).toHaveBeenCalledWith("finish_food_batch", {
      p_batch_id: "batch-1",
      p_finishing: { leftOver: 1.5, spoiled: 0.25, carryForward: 1.25 },
      p_occurred_at: 123,
      p_synced_at: 124,
      p_shift_id: "shift-1",
      p_operation_id: OPERATION,
    });
  });

  it("maps staff meals and trims the person name", async () => {
    mocks.rpc.mockResolvedValue({ data: { id: "meal-1" }, error: null });
    await handler(recordFoodMeal)({
      data: {
        batchId: "batch-1",
        mealType: "staff",
        personName: "  Amina  ",
        quantity: 1,
        operationId: OPERATION,
        occurredAt: 123,
        syncedAt: 124,
        shiftId: "shift-1",
      },
      context,
    });

    expect(mocks.rpc).toHaveBeenCalledWith("record_food_meal", {
      p_batch_id: "batch-1",
      p_meal_type: "staff",
      p_person_name: "Amina",
      p_quantity: 1,
      p_item: "",
      p_occurred_at: 123,
      p_synced_at: 124,
      p_shift_id: "shift-1",
      p_operation_id: OPERATION,
    });
  });

  it("rejects invalid input and preserves owner authorization failures", async () => {
    const validator = (
      saveFoodProduct as unknown as {
        validator: (input: unknown) => unknown;
      }
    ).validator;
    expect(() => validator({ name: "", foodKind: "meat", settings: {} })).toThrow();

    mocks.requireOwnerDesk.mockRejectedValue(new Error("Owner access is required"));
    await expect(
      handler(saveFoodProduct)({
        data: { name: "Beef", foodKind: "meat", settings: {}, operationId: OPERATION },
        context,
      }),
    ).rejects.toThrow(/Owner access is required/);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
