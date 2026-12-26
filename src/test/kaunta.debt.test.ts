import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  blankLegacyDebtItem,
  legacyDebtTotal,
  normalizeLegacyDebtItems,
  parseLegacyDebtItems,
} from "@/lib/kaunta.debt";
import {
  executeTransaction,
  readOperations,
  syncOperations,
  offlineOperationTypes,
  type OfflineOperationHandlers,
} from "@/lib/kaunta.offline";

const storageKey = "kaunta:debt-item-test";

function handlers(overrides: Partial<OfflineOperationHandlers> = {}): OfflineOperationHandlers {
  const result = {} as OfflineOperationHandlers;
  for (const type of offlineOperationTypes) {
    result[type] = overrides[type] ?? (async () => ({ ok: true }));
  }
  return result;
}

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("legacy debt book entries", () => {
  it("normalizes description, quantity and unit amount and calculates the debt total", () => {
    const items = normalizeLegacyDebtItems([
      { description: "  Whisky bottle  ", quantity: "2", amount: "750" },
      { description: "Chips", quantity: "1", amount: "200" },
    ]);

    expect(items).toEqual([
      { description: "Whisky bottle", quantity: 2, amount: 750 },
      { description: "Chips", quantity: 1, amount: 200 },
    ]);
    expect(legacyDebtTotal(items)).toBe(1700);
    expect(blankLegacyDebtItem()).toEqual({ description: "", quantity: "1", amount: "" });
  });

  it("rejects incomplete or invalid book rows instead of saving a partial debt", () => {
    expect(() => normalizeLegacyDebtItems([])).toThrow("at least one");
    expect(() =>
      normalizeLegacyDebtItems([{ description: "", quantity: "1", amount: "100" }]),
    ).toThrow("description");
    expect(() =>
      normalizeLegacyDebtItems([{ description: "Whisky", quantity: "1.5", amount: "100" }]),
    ).toThrow("quantity");
    expect(() =>
      normalizeLegacyDebtItems([{ description: "Whisky", quantity: "1", amount: "0" }]),
    ).toThrow("amount");
    expect(() =>
      normalizeLegacyDebtItems(
        Array.from({ length: 51 }, () => ({
          description: "Whisky",
          quantity: "1",
          amount: "100",
        })),
      ),
    ).toThrow("no more than 50");
  });

  it("reads persisted JSON details and ignores malformed rows", () => {
    const value = [
      { description: "Whisky bottle", quantity: 2, amount: 750 },
      { description: "bad row", quantity: 0, amount: 100 },
      { description: "missing amount", quantity: 1 },
    ];
    expect(parseLegacyDebtItems(value)).toEqual([
      { description: "Whisky bottle", quantity: 2, amount: 750 },
    ]);
    expect(parseLegacyDebtItems(JSON.stringify(value))).toEqual([
      { description: "Whisky bottle", quantity: 2, amount: 750 },
    ]);
    expect(parseLegacyDebtItems("Add debt")).toEqual([]);
  });

  it("keeps the complete itemized payload when an offline debt operation replays", async () => {
    const payload = {
      name: "Kamau",
      amount: 1700,
      action: "add",
      method: "cash",
      items: [
        { description: "Whisky bottle", quantity: 2, amount: 750 },
        { description: "Chips", quantity: 1, amount: 200 },
      ],
      operationId: "11111111-1111-4111-8111-111111111111",
      occurredAt: 1_700_000_000_000,
    };
    let online = false;
    const onlineHandler = vi.fn(async () => ({ ok: true }));
    const queued = await executeTransaction(storageKey, "debt", payload, onlineHandler, {
      isOnline: () => online,
    });

    expect(queued.status).toBe("queued");
    expect(onlineHandler).not.toHaveBeenCalled();
    const [operation] = await readOperations(storageKey);
    expect(operation?.payload).toEqual(payload);

    online = true;
    const replay = vi.fn(async () => ({ ok: true }));
    const synced = await syncOperations(storageKey, handlers({ debt: replay }), {
      isOnline: () => online,
    });
    expect(synced.synced).toBe(1);
    expect(replay).toHaveBeenCalledWith(payload);
    expect(await readOperations(storageKey)).toEqual([]);
  });
});
