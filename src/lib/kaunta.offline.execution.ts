import { runBarOperation } from "@/lib/kaunta.functions";
import type { Dashboard } from "@/components/screens/shared";
import {
  executeTransaction,
  type OfflineExecutionResult,
  type OfflineOperation,
  type OfflineOperationType,
} from "@/lib/kaunta.offline";

export function offlineStorageKey(data: Pick<Dashboard, "user" | "bar">): string {
  return `kaunta:outbox:${data.user.id}:${data.bar?.id ?? "setup"}`;
}

/** Apply queued shift actions to the cached dashboard without inventing server data. */
export function withQueuedShiftActions(data: Dashboard, operations: OfflineOperation[]): Dashboard {
  let shifts = [...data.shifts];
  for (const operation of operations) {
    if (operation.type !== "shift" || !operation.payload || typeof operation.payload !== "object") {
      continue;
    }
    const payload = operation.payload as Record<string, unknown>;
    const counts =
      payload["counts"] && typeof payload["counts"] === "object"
        ? (payload["counts"] as Record<string, unknown>)
        : {};
    if (payload["action"] === "open") {
      const clientId = counts["client_shift_id"];
      if (typeof clientId !== "string" || !clientId) continue;
      const existing = shifts.find((shift) => shift.id === clientId);
      const queued = {
        ...(existing ?? ({} as Dashboard["shifts"][number])),
        id: clientId,
        user_id: data.user.id,
        open_at: operation.occurredAt,
        close_at: null,
        open_cash: Number(counts["cash"] ?? 0),
        open_mpesa: Number(counts["mpesa"] ?? 0),
        open_float: Number(counts["open_float"] ?? counts["cash"] ?? 0),
      } as Dashboard["shifts"][number];
      shifts = [...shifts.filter((shift) => shift.id !== clientId), queued];
    } else if (payload["action"] === "close" && typeof payload["id"] === "string") {
      shifts = shifts.map((shift) =>
        shift.id === payload["id"]
          ? {
              ...shift,
              close_at: operation.occurredAt,
              close_cash: Number(payload["cash"] ?? shift.close_cash ?? 0),
              close_mpesa: Number(payload["mpesa"] ?? shift.close_mpesa ?? 0),
              close_deni: Number(payload["debt"] ?? shift.close_deni ?? 0),
            }
          : shift,
      );
    }
  }
  return { ...data, shifts };
}

// Native operations retain their existing idempotent RPCs. Other online writes
// try the receipt RPC first; replay never uses the legacy fallback.
const nativeIdempotentTypes = new Set<OfflineOperationType>([
  "sale",
  "sale_batch",
  "return",
  "save_return",
  "restock",
  "owner_cash_take",
  "debt",
  "money",
  "food_product_save",
  "food_batch_create",
  "food_batch_finish",
  "food_meal",
]);

function isMissingReceiptRpc(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    (/run_bar_operation/i.test(message) &&
      /could not find|does not exist|not found|schema cache/i.test(message)) ||
    /(^|\b)(42883|PGRST202)(\b|$)/i.test(message)
  );
}

/** Run a server write now, or durably queue the same typed payload offline. */
export async function runOffline<TInput, TResult>(
  data: Dashboard,
  type: OfflineOperationType,
  input: TInput,
  handler: (input: { data: TInput }) => Promise<TResult>,
): Promise<OfflineExecutionResult<TResult>> {
  const native = nativeIdempotentTypes.has(type);
  let receiptAttempted = false;
  return executeTransaction(
    offlineStorageKey(data),
    type,
    input,
    async (payload) => {
      if (native) return handler({ data: payload });
      const record = payload as Record<string, unknown>;
      receiptAttempted = true;
      try {
        return (await runBarOperation({
          data: {
            operationId: String(record["operationId"]),
            type,
            payload: record,
          },
        })) as TResult;
      } catch (error) {
        // Keep existing online forms usable before migration 014 is deployed.
        // Replay never uses this fallback: once queued, a non-native write must
        // go through the receipt RPC or remain a reviewable conflict.
        if (isMissingReceiptRpc(error)) {
          receiptAttempted = false;
          return handler({ data: payload });
        }
        throw error;
      }
    },
    // A legacy online fallback cannot know whether its response was lost.
    // Once the receipt RPC was attempted, its stable ID makes a retry safe.
    { idempotent: () => native || receiptAttempted },
  );
}

export function offlineResultMessage(
  result: OfflineExecutionResult<unknown>,
  successMessage: string,
): string {
  if (result.status === "synced") return successMessage;
  if (result.status === "queued") {
    return "Saved on this device — it will sync when you’re back online.";
  }
  return (
    result.operation.conflict?.message ?? "Saved locally, but it needs review before it can sync."
  );
}
