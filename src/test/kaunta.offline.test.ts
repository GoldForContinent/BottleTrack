import { describe, expect, it } from "vitest";
import "fake-indexeddb/auto";
import {
  acknowledgeOutbox,
  appendOutbox,
  readOutbox,
  type PendingSale,
} from "@/lib/kaunta.offline";

function sale(operationId: string): PendingSale {
  return {
    drinkId: "tusker",
    size: "full",
    quantity: 1,
    payment: "cash",
    customer: "",
    phone: "",
    round: "round-1",
    operationId,
  };
}

let keySequence = 0;
function nextKey(): string {
  keySequence += 1;
  return `kaunta:outbox:test-${keySequence}`;
}

describe("MyKaunta offline outbox (IndexedDB)", () => {
  it("round-trips appended sales through IndexedDB", async () => {
    const key = nextKey();
    await appendOutbox(key, [sale("op-1"), sale("op-2")]);
    const read = await readOutbox(key);
    expect(read.map((item) => item.operationId)).toEqual(["op-1", "op-2"]);
  });

  it("deduplicates by operationId when the same sale is appended twice", async () => {
    const key = nextKey();
    await appendOutbox(key, [sale("dup-1")]);
    await appendOutbox(key, [sale("dup-1"), sale("dup-2")]);
    const read = await readOutbox(key);
    expect(read.map((item) => item.operationId)).toEqual(["dup-1", "dup-2"]);
  });

  it("removes only acknowledged sales and keeps the rest durable", async () => {
    const key = nextKey();
    await appendOutbox(key, [sale("keep"), sale("drop")]);
    const next = await acknowledgeOutbox(key, new Set(["drop"]));
    expect(next.map((item) => item.operationId)).toEqual(["keep"]);
    expect((await readOutbox(key)).map((item) => item.operationId)).toEqual(["keep"]);
  });

  it("preserves sales added while a batch was in flight", async () => {
    const key = nextKey();
    await appendOutbox(key, [sale("sent-1"), sale("sent-2"), sale("waiting")]);
    // Server acks only the batch that was captured, not "waiting".
    const next = await acknowledgeOutbox(key, new Set(["sent-1", "sent-2"]));
    expect(next.map((item) => item.operationId)).toEqual(["waiting"]);
    expect((await readOutbox(key)).map((item) => item.operationId)).toEqual(["waiting"]);
  });

  it("recovers sales persisted only in the legacy localStorage mirror", async () => {
    const key = nextKey();
    window.localStorage.setItem(key, JSON.stringify([sale("legacy-1")]));
    const read = await readOutbox(key);
    expect(read.map((item) => item.operationId)).toContain("legacy-1");
    // The merged queue must also be durable in IndexedDB afterwards.
    window.localStorage.removeItem(key);
    const again = await readOutbox(key);
    expect(again.map((item) => item.operationId)).toContain("legacy-1");
  });

  it("keeps separate queues per key", async () => {
    const keyA = nextKey();
    const keyB = nextKey();
    await appendOutbox(keyA, [sale("key-a")]);
    await appendOutbox(keyB, [sale("key-b")]);
    expect((await readOutbox(keyA)).map((item) => item.operationId)).toEqual(["key-a"]);
    expect((await readOutbox(keyB)).map((item) => item.operationId)).toEqual(["key-b"]);
  });

  it("preserves weighed food payloads through the durable outbox", async () => {
    const key = nextKey();
    await appendOutbox(key, [{ ...sale("weight-1"), size: "food0", weightKg: 0.75 }]);
    expect(await readOutbox(key)).toMatchObject([
      { operationId: "weight-1", size: "food0", quantity: 1, weightKg: 0.75 },
    ]);
  });

  it("preserves batch food sale metadata through the durable outbox", async () => {
    const key = nextKey();
    await appendOutbox(key, [
      {
        ...sale("food-batch-1"),
        size: "raw",
        foodBatchId: "batch-1",
        foodSaleKind: "raw",
        foodItem: "",
        weightKg: 1,
        foodExpectedWeightKg: 0.9,
        foodPricePerKg: 120,
      },
    ]);
    expect(await readOutbox(key)).toMatchObject([
      {
        operationId: "food-batch-1",
        foodBatchId: "batch-1",
        foodSaleKind: "raw",
        weightKg: 1,
        foodExpectedWeightKg: 0.9,
        foodPricePerKg: 120,
      },
    ]);
  });

  it("ignores malformed legacy entries instead of throwing", async () => {
    const key = nextKey();
    window.localStorage.setItem(key, JSON.stringify([{ drinkId: 1 }, sale("valid")]));
    const read = await readOutbox(key);
    expect(read.map((item) => item.operationId)).toEqual(["valid"]);
  });
});
