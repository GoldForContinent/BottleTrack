import { useCallback, useMemo } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  adjustDebt,
  recordMoney,
  recordOwnerCashTake,
  recordRestock,
  recordSale,
  runBarOperation,
  returnSale,
  saveReturn,
} from "@/lib/kaunta.functions";
import { recordOwnerMoney } from "@/lib/kaunta.owner-money.functions";
import {
  createFoodBatch,
  finishFoodBatch,
  recordFoodMeal,
  saveFoodProduct,
} from "@/lib/kaunta.food.functions";
import type {
  OfflineOperationHandlers,
  OfflineOperationType,
  PendingSale,
} from "@/lib/kaunta.offline";

function payloadRecord(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("The queued transaction payload is invalid.");
  }
  return payload as Record<string, unknown>;
}

/**
 * Central replay registry. Native idempotent RPCs retain their existing
 * behavior; operations without native ID checks use the receipt RPC.
 */
export function useOfflineOperationHandlers(): OfflineOperationHandlers {
  const recordSaleFn = useServerFn(recordSale);
  const returnSaleFn = useServerFn(returnSale);
  const saveReturnFn = useServerFn(saveReturn);
  const recordRestockFn = useServerFn(recordRestock);
  const recordOwnerCashTakeFn = useServerFn(recordOwnerCashTake);
  const adjustDebtFn = useServerFn(adjustDebt);
  const recordMoneyFn = useServerFn(recordMoney);
  const recordOwnerMoneyFn = useServerFn(recordOwnerMoney);
  const runBarOperationFn = useServerFn(runBarOperation);
  const saveFoodProductFn = useServerFn(saveFoodProduct);
  const createFoodBatchFn = useServerFn(createFoodBatch);
  const finishFoodBatchFn = useServerFn(finishFoodBatch);
  const recordFoodMealFn = useServerFn(recordFoodMeal);
  const executeReceipt = useCallback(
    (type: OfflineOperationType, payload: unknown) => {
      const record = payloadRecord(payload);
      if (typeof record["operationId"] !== "string" || !record["operationId"]) {
        throw new Error("The queued transaction has no operation ID.");
      }
      return runBarOperationFn({
        data: {
          operationId: record["operationId"],
          type,
          payload: record,
        },
      });
    },
    [runBarOperationFn],
  );

  return useMemo<OfflineOperationHandlers>(
    () => ({
      sale: (payload) => recordSaleFn({ data: payload as never }),
      sale_batch: async (payload) => {
        const { sales } = payloadRecord(payload) as unknown as { sales: PendingSale[] };
        if (!Array.isArray(sales)) throw new Error("The queued sale round is invalid.");
        const results: unknown[] = [];
        // Keep the original order. Each sale retains its own operation ID, so
        // a retry after a partial batch cannot duplicate earlier sales.
        for (const sale of sales) results.push(await recordSaleFn({ data: sale }));
        return results;
      },
      return: (payload) => returnSaleFn({ data: payload as never }),
      save_return: (payload) => saveReturnFn({ data: payload as never }),
      restock: (payload) => recordRestockFn({ data: payload as never }),
      owner_cash_take: (payload) => recordOwnerCashTakeFn({ data: payload as never }),
      debt: (payload) => adjustDebtFn({ data: payload as never }),
      waste: (payload) => executeReceipt("waste", payload),
      money: (payload) => {
        const record = payloadRecord(payload);
        const category = typeof record["category"] === "string" ? record["category"] : "";
        const legacyCategories = new Set([
          "Cash added",
          "Staff lunch",
          "Transport",
          "Other expense",
          "M-Pesa charges",
          "Moved between cash and M-Pesa",
        ]);
        const ownerReportEntry =
          record["ownerMoney"] === true ||
          record["frequency"] !== undefined ||
          !legacyCategories.has(category);
        return ownerReportEntry
          ? recordOwnerMoneyFn({ data: payload as never })
          : recordMoneyFn({ data: payload as never });
      },
      debt_phone: (payload) => executeReceipt("debt_phone", payload),
      stocktake: (payload) => executeReceipt("stocktake", payload),
      barrel: (payload) => executeReceipt("barrel", payload),
      shift: (payload) => executeReceipt("shift", payload),
      shift_lock: (payload) => executeReceipt("shift_lock", payload),
      shift_unlock: (payload) => executeReceipt("shift_unlock", payload),
      money_cutover: (payload) => executeReceipt("money_cutover", payload),
      product_save: (payload) => executeReceipt("product_save", payload),
      product_remove: (payload) => executeReceipt("product_remove", payload),
      new_day: (payload) => executeReceipt("new_day", payload),
      food_product_save: (payload) => saveFoodProductFn({ data: payload as never }),
      food_batch_create: (payload) => createFoodBatchFn({ data: payload as never }),
      food_batch_finish: (payload) => finishFoodBatchFn({ data: payload as never }),
      food_meal: (payload) => recordFoodMealFn({ data: payload as never }),
    }),
    [
      adjustDebtFn,
      executeReceipt,
      saveFoodProductFn,
      createFoodBatchFn,
      finishFoodBatchFn,
      recordFoodMealFn,
      recordMoneyFn,
      recordOwnerMoneyFn,
      recordOwnerCashTakeFn,
      recordRestockFn,
      recordSaleFn,
      returnSaleFn,
      saveReturnFn,
    ],
  );
}
