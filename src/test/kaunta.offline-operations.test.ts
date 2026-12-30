import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendOperation,
  appendOutbox,
  executeTransaction,
  readOperations,
  readOutbox,
  retryOperation,
  syncOperations,
  offlineOperationTypes,
  type OfflineOperationHandler,
  type OfflineOperationHandlers,
  type OfflineOperationType,
  type PendingSale,
} from "@/lib/kaunta.offline";

let keySequence = 0;
function key(): string {
  keySequence += 1;
  return `kaunta:outbox:general-test-${keySequence}`;
}

function handlers(
  overrides: Partial<Record<OfflineOperationType, OfflineOperationHandler>> = {},
): OfflineOperationHandlers {
  const result = {} as OfflineOperationHandlers;
  for (const type of offlineOperationTypes) {
    result[type] = overrides[type] ?? (async () => ({ ok: true }));
  }
  return result;
}

async function queue(
  baseKey: string,
  id: string,
  type: OfflineOperationType = "money",
  payload: Record<string, unknown> = {},
  sequence = 1,
) {
  return appendOperation(baseKey, {
    id,
    type,
    payload: { ...payload, operationId: id },
    occurredAt: 1_700_000_000_000 + sequence,
    createdAt: 1_700_000_000_000 + sequence,
    sequence,
  });
}

function sale(id: string): PendingSale {
  return {
    drinkId: "drink-1",
    size: "full",
    quantity: 1,
    payment: "cash",
    customer: "",
    phone: "",
    round: "round-1",
    operationId: id,
    occurredAt: 1_700_000_000_000,
    shiftId: "shift-1",
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("general offline transaction outbox", () => {
  it("persists an airplane-mode action with its original ID, time, and shift", async () => {
    const baseKey = key();
    const handler = vi.fn(async () => ({ ok: true }));
    let online = false;
    const result = await executeTransaction(
      baseKey,
      "money",
      { amount: 250, occurredAt: 1_700_000_000_123, shiftId: "shift-original" },
      handler,
      { isOnline: () => online },
    );

    expect(result.status).toBe("queued");
    expect(handler).not.toHaveBeenCalled();
    const [operation] = await readOperations(baseKey);
    expect(operation?.payload).toMatchObject({
      amount: 250,
      occurredAt: 1_700_000_000_123,
      shiftId: "shift-original",
    });
    expect(operation?.occurredAt).toBe(1_700_000_000_123);
    expect(operation?.id).toBe((operation?.payload as { operationId: string }).operationId);

    online = true;
    const synced = vi.fn(async () => ({ ok: true }));
    const summary = await syncOperations(baseKey, handlers({ money: synced }), {
      isOnline: () => online,
    });
    expect(synced).toHaveBeenCalledOnce();
    expect(summary.synced).toBe(1);
    expect(await readOperations(baseKey)).toEqual([]);
  });

  it("replays sequentially and preserves later entries after a failure", async () => {
    const baseKey = key();
    await queue(baseKey, "one", "money", { amount: 1 }, 1);
    await queue(baseKey, "two", "debt", { amount: 2 }, 2);
    await queue(baseKey, "three", "waste", { quantity: 3 }, 3);
    const calls: string[] = [];
    const first = vi.fn(async () => {
      calls.push("one");
      return { ok: true };
    });
    const second = vi.fn(async () => {
      calls.push("two");
      throw new Error("validation conflict");
    });
    const third = vi.fn(async () => {
      calls.push("three");
      return { ok: true };
    });

    const failed = await syncOperations(
      baseKey,
      handlers({ money: first, debt: second, waste: third }),
      { isOnline: () => true },
    );
    expect(calls).toEqual(["one", "two"]);
    expect(failed.operations.map((operation) => operation.id)).toEqual(["two", "three"]);
    expect(failed.operations[0]?.status).toBe("conflict");

    await retryOperation(baseKey, "two");
    const retried = vi.fn(async () => {
      calls.push("two-retry");
      return { ok: true };
    });
    const recovered = await syncOperations(baseKey, handlers({ debt: retried, waste: third }), {
      isOnline: () => true,
    });
    expect(calls).toEqual(["one", "two", "two-retry", "three"]);
    expect(recovered.synced).toBe(2);
    expect(await readOperations(baseKey)).toEqual([]);
  });

  it("keeps an idempotent operation pending after a network failure", async () => {
    const baseKey = key();
    await queue(baseKey, "network-sale", "sale");
    const handler = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const summary = await syncOperations(baseKey, handlers({ sale: handler }), {
      isOnline: () => true,
    });
    expect(summary.synced).toBe(0);
    expect(summary.operations[0]?.status).toBe("pending");
    expect(summary.operations[0]?.attempts).toBe(1);
  });

  it("marks an uncertain non-idempotent write for review instead of auto-retrying", async () => {
    const baseKey = key();
    await queue(baseKey, "uncertain-shift", "shift");
    const handler = vi.fn(async () => {
      throw new TypeError("network request failed");
    });
    const options = { isOnline: () => true };
    const first = await syncOperations(baseKey, handlers({ shift: handler }), options);
    expect(first.operations[0]?.status).toBe("conflict");
    expect(first.operations[0]?.conflict?.uncertain).toBe(true);
    expect(handler).toHaveBeenCalledOnce();

    const second = await syncOperations(baseKey, handlers({ shift: handler }), options);
    expect(second.operations[0]?.status).toBe("conflict");
    expect(handler).toHaveBeenCalledOnce();
  });

  it("deduplicates identical IDs but conflicts rather than overwriting a different payload", async () => {
    const baseKey = key();
    await queue(baseKey, "same-id", "money", { amount: 100 }, 1);
    const duplicate = await appendOperation(baseKey, {
      id: "same-id",
      type: "money",
      payload: { operationId: "same-id", amount: 100 },
    });
    expect(duplicate.status).toBe("pending");
    const conflict = await appendOperation(baseKey, {
      id: "same-id",
      type: "money",
      payload: { operationId: "same-id", amount: 999 },
    });
    expect(conflict.status).toBe("conflict");
    const [stored] = await readOperations(baseKey);
    expect(stored?.payload).toMatchObject({ amount: 100 });
    expect(stored?.status).toBe("conflict");
  });

  it("serializes concurrent sync callers so one operation is sent once", async () => {
    const baseKey = key();
    await queue(baseKey, "only-once", "money");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = vi.fn(async () => {
      await gate;
      return { ok: true };
    });
    const first = syncOperations(baseKey, handlers({ money: handler }), {
      isOnline: () => true,
    });
    const second = syncOperations(baseKey, handlers({ money: handler }), {
      isOnline: () => true,
    });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    release();
    await Promise.all([first, second]);
    expect(handler).toHaveBeenCalledOnce();
    expect(await readOperations(baseKey)).toEqual([]);
  });

  it("preserves operations appended while an earlier write is in flight", async () => {
    const baseKey = key();
    await queue(baseKey, "sent", "money", {}, 1);
    await queue(baseKey, "waiting", "debt", {}, 2);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = vi.fn(async () => {
      await gate;
      return { ok: true };
    });
    const sync = syncOperations(baseKey, handlers({ money: first }), {
      isOnline: () => true,
    });
    await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
    await queue(baseKey, "new-while-flight", "waste", {}, 3);
    release();
    await sync;
    expect((await readOperations(baseKey)).map((operation) => operation.id)).toEqual([
      "new-while-flight",
    ]);
  });

  it("migrates the legacy sales queue once without resurrecting acknowledged sales", async () => {
    const baseKey = key();
    window.localStorage.setItem(baseKey, JSON.stringify([sale("legacy-sale")]));
    const migrated = await readOperations(baseKey);
    expect(migrated.map((operation) => operation.id)).toEqual(["legacy-sale"]);
    expect(migrated[0]?.type).toBe("sale");
    expect(migrated[0]?.occurredAt).toBe(1_700_000_000_000);
    expect(await readOutbox(baseKey)).toEqual([]);

    const handler = vi.fn(async () => ({ ok: true }));
    await syncOperations(baseKey, handlers({ sale: handler }), { isOnline: () => true });
    expect(handler).toHaveBeenCalledOnce();
    expect(await readOperations(baseKey)).toEqual([]);
    expect(await readOutbox(baseKey)).toEqual([]);
  });

  it("does not resurrect legacy sales across concurrent readers", async () => {
    const baseKey = key();
    window.localStorage.setItem(baseKey, JSON.stringify([sale("legacy-concurrent")]));
    vi.resetModules();
    const firstTab = await import("@/lib/kaunta.offline");
    vi.resetModules();
    const secondTab = await import("@/lib/kaunta.offline");

    const [firstRead, secondRead] = await Promise.all([
      firstTab.readOperations(baseKey),
      secondTab.readOperations(baseKey),
    ]);
    expect(firstRead.map((operation) => operation.id)).toEqual(["legacy-concurrent"]);
    expect(secondRead.map((operation) => operation.id)).toEqual(["legacy-concurrent"]);

    const handler = vi.fn(async () => ({ ok: true }));
    await firstTab.syncOperations(baseKey, handlers({ sale: handler }), { isOnline: () => true });
    expect(await secondTab.readOperations(baseKey)).toEqual([]);
    expect(await firstTab.readOutbox(baseKey)).toEqual([]);
  });

  it("keeps separate user/bar queues isolated", async () => {
    const first = key();
    const second = key();
    await queue(first, "first-bar", "money");
    await queue(second, "second-bar", "money");
    expect((await readOperations(first)).map((operation) => operation.id)).toEqual(["first-bar"]);
    expect((await readOperations(second)).map((operation) => operation.id)).toEqual(["second-bar"]);
  });

  it("does not acknowledge an operation whose payload changed during replay", async () => {
    const baseKey = key();
    const original = await queue(baseKey, "changed-during-flight", "money", { amount: 10 }, 1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = vi.fn(async () => {
      await gate;
      return { ok: true };
    });
    const sync = syncOperations(baseKey, handlers({ money: handler }), {
      isOnline: () => true,
    });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    await appendOperation(baseKey, {
      id: original.id,
      type: "money",
      payload: { operationId: original.id, amount: 20 },
    });
    release();
    await sync;
    const [stored] = await readOperations(baseKey);
    expect(stored?.status).toBe("conflict");
    expect(stored?.payload).toMatchObject({ amount: 10 });
  });

  it("keeps legacy sales without a phone and uses their stored occurrence time", async () => {
    const baseKey = key();
    const legacy = sale("legacy-no-phone") as unknown as Record<string, unknown>;
    delete legacy["phone"];
    window.localStorage.setItem(baseKey, JSON.stringify([legacy]));

    const [operation] = await readOperations(baseKey);
    expect(operation?.payload).toMatchObject({ phone: "", operationId: "legacy-no-phone" });
    const handler = vi.fn(async () => ({ ok: true }));
    await syncOperations(baseKey, handlers({ sale: handler }), { isOnline: () => true });
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ phone: "", occurredAt: operation?.occurredAt }),
    );
  });

  it("injects occurrence metadata at execution without changing payload identity", async () => {
    const baseKey = key();
    let online = false;
    const queued = await executeTransaction(
      baseKey,
      "money",
      { amount: 25 },
      async () => ({ ok: true }),
      { isOnline: () => online },
    );
    expect(queued.status).toBe("queued");
    const [operation] = await readOperations(baseKey);
    expect(operation?.payload).not.toHaveProperty("occurredAt");

    online = true;
    const handler = vi.fn(async () => ({ ok: true }));
    await syncOperations(baseKey, handlers({ money: handler }), { isOnline: () => online });
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: operation?.id, occurredAt: operation?.occurredAt }),
    );
  });

  it("rejects an operation ID reused with a different payload", async () => {
    const baseKey = key();
    await queue(baseKey, "reused-id", "money", { amount: 100 }, 1);
    const result = await executeTransaction(
      baseKey,
      "money",
      { operationId: "reused-id", amount: 999 },
      async () => ({ ok: true }),
      { isOnline: () => false },
    );
    expect(result.status).toBe("conflict");
    const [stored] = await readOperations(baseKey);
    expect(stored?.payload).toMatchObject({ amount: 100 });
    expect(stored?.status).toBe("conflict");
  });

  it("preserves concurrent appends from independent tab module instances", async () => {
    const baseKey = key();
    // Separate module instances have separate in-tab promise queues and
    // IndexedDB connections, like two tabs of the same application.
    vi.resetModules();
    const firstTab = await import("@/lib/kaunta.offline");
    vi.resetModules();
    const secondTab = await import("@/lib/kaunta.offline");
    const writes = Array.from({ length: 12 }, (_, index) => {
      const tab = index % 2 === 0 ? firstTab : secondTab;
      const id = `concurrent-${index}`;
      return tab.appendOperation(baseKey, {
        id,
        type: "money",
        payload: { operationId: id, amount: index + 1 },
        occurredAt: 1_700_000_000_000 + index,
        createdAt: 1_700_000_000_000 + index,
        sequence: index + 1,
      });
    });
    await Promise.all(writes);
    const operations = await firstTab.readOperations(baseKey);
    expect(operations.map((operation) => operation.id).sort()).toEqual(
      Array.from({ length: 12 }, (_, index) => `concurrent-${index}`).sort(),
    );
  });

  it("serializes localStorage fallback writes with Web Locks", async () => {
    const baseKey = key();
    const tails = new Map<string, Promise<void>>();
    const locks = {
      request: <T>(name: string, _options: unknown, task: () => Promise<T>): Promise<T> => {
        const previous = tails.get(name) ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(task);
        const tracked = run.then(
          () => undefined,
          () => undefined,
        );
        tails.set(name, tracked);
        void tracked.finally(() => {
          if (tails.get(name) === tracked) tails.delete(name);
        });
        return run;
      },
    } as unknown as LockManager;
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", { ...navigator, locks });

    vi.resetModules();
    const firstTab = await import("@/lib/kaunta.offline");
    vi.resetModules();
    const secondTab = await import("@/lib/kaunta.offline");
    await Promise.all([
      firstTab.appendOperation(baseKey, {
        id: "fallback-first",
        type: "money",
        payload: { operationId: "fallback-first", amount: 1 },
      }),
      secondTab.appendOperation(baseKey, {
        id: "fallback-second",
        type: "money",
        payload: { operationId: "fallback-second", amount: 2 },
      }),
    ]);

    expect(
      (await firstTab.readOperations(baseKey)).map((operation) => operation.id).sort(),
    ).toEqual(["fallback-first", "fallback-second"]);
  });

  it("refuses localStorage writes when no cross-tab lock is available", async () => {
    const baseKey = key();
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", { ...navigator, locks: undefined });
    vi.resetModules();
    const offline = await import("@/lib/kaunta.offline");

    await expect(
      offline.appendOperation(baseKey, {
        id: "unsafe-fallback",
        type: "money",
        payload: { operationId: "unsafe-fallback", amount: 1 },
      }),
    ).rejects.toThrow(/cannot safely save offline transactions/);
  });

  it("accepts legacy occurrence metadata but rejects a different operator time", async () => {
    const baseKey = key();
    const occurredAt = 1_700_000_000_123;
    await appendOperation(baseKey, {
      id: "legacy-time",
      type: "money",
      payload: { operationId: "legacy-time", amount: 100, occurredAt },
      occurredAt,
      createdAt: occurredAt,
      sequence: 1,
    });
    const duplicate = await executeTransaction(
      baseKey,
      "money",
      { operationId: "legacy-time", amount: 100 },
      async () => ({ ok: true }),
      { isOnline: () => false },
    );
    expect(duplicate.status).toBe("queued");

    const changedTime = await executeTransaction(
      baseKey,
      "money",
      { operationId: "legacy-time", amount: 100, occurredAt: occurredAt + 1000 },
      async () => ({ ok: true }),
      { isOnline: () => false },
    );
    expect(changedTime.status).toBe("conflict");
  });

  it("keeps receipt-backed writes pending after a lost network response", async () => {
    const baseKey = key();
    await queue(baseKey, "receipt-shift", "shift");
    const handler = vi.fn(async () => {
      throw new TypeError("network request failed");
    });
    const summary = await syncOperations(baseKey, handlers({ shift: handler }), {
      isOnline: () => true,
      receiptBacked: true,
    });
    expect(summary.operations[0]?.status).toBe("pending");
    expect(summary.operations[0]?.attempts).toBe(1);
    await syncOperations(baseKey, handlers({ shift: handler }), {
      isOnline: () => true,
      receiptBacked: true,
    });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("durably replays every food operation with its original payload and ID", async () => {
    const baseKey = key();
    const cases = [
      [
        "food_product_save",
        { name: "Beef", foodKind: "meat", settings: { raw_price_per_kg: 100 } },
      ],
      ["food_batch_create", { productId: "product-1", quantity: 10, cost: 1000, details: {} }],
      [
        "food_batch_finish",
        { batchId: "batch-1", finishing: { leftOver: 1.8, carryForward: 1.8 } },
      ],
      ["food_meal", { batchId: "batch-1", mealType: "staff", personName: "Amina", quantity: 1 }],
    ] as const;
    for (const [index, [type, payload]] of cases.entries()) {
      const result = await executeTransaction(
        baseKey,
        type,
        {
          ...payload,
          operationId: `food-operation-${index}`,
          occurredAt: 1_700_000_000_000 + index,
        },
        async () => ({ ok: true }),
        { isOnline: () => false },
      );
      expect(result.status).toBe("queued");
    }
    const queued = await readOperations(baseKey);
    expect(queued.map((operation) => operation.type)).toEqual(cases.map(([type]) => type));
    expect(queued[3]?.payload).toMatchObject({
      personName: "Amina",
      operationId: "food-operation-3",
    });
    const replay = vi.fn(async () => ({ ok: true }));
    const overrides: Partial<Record<OfflineOperationType, OfflineOperationHandler>> = {};
    for (const [type] of cases) overrides[type] = replay;
    const summary = await syncOperations(baseKey, handlers(overrides), { isOnline: () => true });
    expect(summary.synced).toBe(4);
    expect(replay).toHaveBeenCalledTimes(4);
    expect(await readOperations(baseKey)).toEqual([]);
  });

  it("keeps a food operation pending after an uncertain network response", async () => {
    const baseKey = key();
    const handler = vi.fn(async () => {
      throw new TypeError("network request failed");
    });
    const result = await executeTransaction(
      baseKey,
      "food_meal",
      { operationId: "food-network-1", batchId: "batch-1", mealType: "owner", quantity: 1 },
      handler,
      { isOnline: () => true },
    );
    expect(result.status).toBe("queued");
    expect((await readOperations(baseKey))[0]?.status).toBe("pending");
  });
});
