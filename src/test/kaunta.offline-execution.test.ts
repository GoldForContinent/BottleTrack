import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";

const data = { user: { id: "user-1" }, bar: { id: "bar-1" } } as never;

async function loadRunOffline(runBarOperation: ReturnType<typeof vi.fn>) {
  vi.resetModules();
  vi.doMock("@/lib/kaunta.functions", () => ({ runBarOperation }));
  return (await import("@/lib/kaunta.offline.execution")).runOffline;
}

afterEach(() => {
  vi.doUnmock("@/lib/kaunta.functions");
  vi.resetModules();
  window.localStorage.clear();
});

describe("offline execution receipt fallback", () => {
  it("keeps a lost receipt response pending for idempotent replay", async () => {
    const runBarOperation = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const runOffline = await loadRunOffline(runBarOperation);
    const result = await runOffline(
      data,
      "waste",
      { drinkId: "drink-1", quantity: 1, note: "broken", occurredAt: 1_700_000_000_000 },
      async () => ({ ok: true }),
    );

    expect(result.status).toBe("queued");
    if (result.status !== "queued") throw new Error("Expected a queued operation");
    expect(result.operation.status).toBe("pending");
    expect(result.operation.conflict).toBeUndefined();
  });

  it("requires review when the legacy online fallback has a lost response", async () => {
    const runBarOperation = vi.fn(async () => {
      throw new Error("Could not find function run_bar_operation in schema cache");
    });
    const legacyHandler = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const runOffline = await loadRunOffline(runBarOperation);
    const result = await runOffline(
      data,
      "waste",
      { drinkId: "drink-1", quantity: 1, note: "broken", occurredAt: 1_700_000_000_000 },
      legacyHandler,
    );

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") throw new Error("Expected a reviewable conflict");
    expect(result.operation.conflict?.uncertain).toBe(true);
    expect(legacyHandler).toHaveBeenCalledOnce();
  });
});
