export type PendingSale = {
  drinkId: string;
  size: string;
  quantity: number;
  /** Present only for weight-at-sale food; quantity remains one. */
  weightKg?: number | undefined;
  /** Present only for the new batch-based food flow. */
  foodBatchId?: string | undefined;
  foodSaleKind?: "raw" | "roasted" | "cut" | "piece" | "plate" | undefined;
  foodItem?: string | undefined;
  foodPricePerKg?: number | undefined;
  foodPriceTotal?: number | undefined;
  foodExpectedWeightKg?: number | undefined;
  payment: "cash" | "mpesa" | "deni" | "owner";
  customer: string;
  phone: string;
  round: string;
  operationId: string;
  /** Original sale time, retained when the queue syncs later. */
  occurredAt?: number;
  /** The shift active when the sale happened, including after it closes. */
  shiftId?: string;
  syncedAt?: number;
};

const DATABASE_NAME = "kaunta-ledger";
const STORE_NAME = "outboxes";
const OPERATIONS_SUFFIX = ":operations";
let databasePromise: Promise<IDBDatabase> | null = null;

export function removeAcknowledgedSales(
  current: PendingSale[],
  acknowledgedIds: ReadonlySet<string>,
): PendingSale[] {
  return current.filter((sale) => !acknowledgedIds.has(sale.operationId));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseOutbox(value: unknown): PendingSale[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (
      !isRecord(item) ||
      typeof item["drinkId"] !== "string" ||
      typeof item["size"] !== "string" ||
      !isFiniteNumber(item["quantity"]) ||
      (item["weightKg"] !== undefined &&
        (!isFiniteNumber(item["weightKg"]) || item["weightKg"] <= 0)) ||
      (item["foodBatchId"] !== undefined && typeof item["foodBatchId"] !== "string") ||
      (item["foodSaleKind"] !== undefined &&
        !["raw", "roasted", "cut", "piece", "plate"].includes(String(item["foodSaleKind"]))) ||
      (item["foodItem"] !== undefined && typeof item["foodItem"] !== "string") ||
      (item["foodPricePerKg"] !== undefined &&
        (!isFiniteNumber(item["foodPricePerKg"]) || item["foodPricePerKg"] <= 0)) ||
      (item["foodPriceTotal"] !== undefined &&
        (!isFiniteNumber(item["foodPriceTotal"]) || item["foodPriceTotal"] <= 0)) ||
      (item["foodExpectedWeightKg"] !== undefined &&
        (!isFiniteNumber(item["foodExpectedWeightKg"]) || item["foodExpectedWeightKg"] <= 0)) ||
      !["cash", "mpesa", "deni", "owner"].includes(String(item["payment"])) ||
      typeof item["customer"] !== "string" ||
      typeof item["round"] !== "string" ||
      typeof item["operationId"] !== "string" ||
      (item["phone"] !== undefined && typeof item["phone"] !== "string") ||
      (item["occurredAt"] !== undefined && !isFiniteNumber(item["occurredAt"])) ||
      (item["shiftId"] !== undefined && typeof item["shiftId"] !== "string") ||
      (item["syncedAt"] !== undefined && !isFiniteNumber(item["syncedAt"]))
    ) {
      return [];
    }
    const sale: PendingSale = {
      drinkId: item["drinkId"],
      size: item["size"],
      quantity: item["quantity"],
      ...(isFiniteNumber(item["weightKg"]) ? { weightKg: item["weightKg"] } : {}),
      ...(typeof item["foodBatchId"] === "string" ? { foodBatchId: item["foodBatchId"] } : {}),
      ...(["raw", "roasted", "cut", "piece", "plate"].includes(String(item["foodSaleKind"]))
        ? { foodSaleKind: item["foodSaleKind"] as PendingSale["foodSaleKind"] }
        : {}),
      ...(typeof item["foodItem"] === "string" ? { foodItem: item["foodItem"] } : {}),
      ...(isFiniteNumber(item["foodPricePerKg"]) ? { foodPricePerKg: item["foodPricePerKg"] } : {}),
      ...(isFiniteNumber(item["foodPriceTotal"]) ? { foodPriceTotal: item["foodPriceTotal"] } : {}),
      ...(isFiniteNumber(item["foodExpectedWeightKg"])
        ? { foodExpectedWeightKg: item["foodExpectedWeightKg"] }
        : {}),
      payment: item["payment"] as PendingSale["payment"],
      customer: item["customer"],
      // Older queued sales did not capture a debtor phone. Default it instead
      // of dropping the sale during the upgrade.
      phone: typeof item["phone"] === "string" ? item["phone"] : "",
      round: item["round"],
      operationId: item["operationId"],
    };
    if (isFiniteNumber(item["occurredAt"])) sale.occurredAt = item["occurredAt"];
    if (typeof item["shiftId"] === "string") sale.shiftId = item["shiftId"];
    if (isFiniteNumber(item["syncedAt"])) sale.syncedAt = item["syncedAt"];
    return [sale];
  });
}

function mergeUnique(...queues: PendingSale[][]): PendingSale[] {
  const merged = new Map<string, PendingSale>();
  for (const queue of queues) {
    for (const sale of queue) {
      if (!merged.has(sale.operationId)) merged.set(sale.operationId, sale);
    }
  }
  return [...merged.values()];
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable."));
  }
  if (!databasePromise) {
    databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          database.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => {
          database.close();
          databasePromise = null;
        };
        resolve(database);
      };
      request.onerror = () =>
        reject(request.error ?? new Error("Could not open the offline ledger."));
      request.onblocked = () => reject(new Error("The offline ledger is busy in another tab."));
    }).catch((error) => {
      databasePromise = null;
      throw error;
    });
  }
  return databasePromise;
}

type LocalValue = { exists: boolean; value: unknown };
type StoredValue = { exists: boolean; value: unknown };

function readLocal(key: string): LocalValue {
  if (typeof window === "undefined") return { exists: false, value: undefined };
  try {
    const saved = window.localStorage.getItem(key);
    if (saved === null) return { exists: false, value: undefined };
    return { exists: true, value: JSON.parse(saved) as unknown };
  } catch {
    // A malformed mirror must not prevent IndexedDB from being used. If it is
    // the only copy, the parser below returns an empty queue rather than
    // throwing and losing the user's ability to use the app.
    return { exists: true, value: null };
  }
}

function writeLocal(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // IndexedDB is authoritative when the smaller mirror is full or blocked.
  }
}

function readFromDatabase(database: IDBDatabase, key: string): Promise<StoredValue> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readonly");
    const request = transaction.objectStore(STORE_NAME).get(key);
    let result: StoredValue = { exists: false, value: undefined };
    request.onsuccess = () => {
      result = {
        exists: request.result !== undefined,
        value: request.result as unknown,
      };
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Could not read the offline ledger."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Reading the offline ledger was interrupted."));
  });
}

function updateInDatabase<T>(
  database: IDBDatabase,
  key: string,
  update: (current: unknown) => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(key);
    let updated: T | undefined;
    request.onsuccess = () => {
      try {
        updated = update(request.result as unknown);
        store.put(updated, key);
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    };
    transaction.oncomplete = () => resolve(updated as T);
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Could not update the offline ledger."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Updating the offline ledger was interrupted."));
  });
}

// IndexedDB transactions serialize writers in different tabs. This small
// promise chain also prevents two writes in the same tab from overtaking one
// another while their transactions are being opened.
const collectionQueues = new Map<string, Promise<void>>();

function serializeCollection<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = collectionQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tracked = run.then(
    () => undefined,
    () => undefined,
  );
  collectionQueues.set(key, tracked);
  void tracked.finally(() => {
    if (collectionQueues.get(key) === tracked) collectionQueues.delete(key);
  });
  return run;
}

function parseCollection<T>(value: unknown, parse: (value: unknown) => T[]): T[] {
  return parse(value);
}

function webLocks(): LockManager | null {
  if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function") {
    return null;
  }
  return navigator.locks;
}

async function withWebLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const locks = webLocks();
  if (!locks) return task();
  let started = false;
  try {
    return await locks.request(name, { mode: "exclusive" }, async () => {
      started = true;
      return task();
    });
  } catch (error) {
    // Some embedded browsers expose LockManager but deny it. Do not retry a
    // task that started: only fall back when the lock itself was unavailable.
    if (!started && typeof indexedDB !== "undefined") return task();
    throw error;
  }
}

async function withLocalStorageLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const locks = webLocks();
  if (!locks) {
    // A localStorage read/modify/write is not atomic across tabs. Fail closed
    // rather than silently dropping another tab's transaction.
    throw new Error(
      "This browser cannot safely save offline transactions in multiple tabs. Use a current browser or one tab.",
    );
  }
  return locks.request(`kaunta-offline-storage:${key}`, { mode: "exclusive" }, task);
}

async function readCollection<T>(key: string, parse: (value: unknown) => T[]): Promise<T[]> {
  return serializeCollection(key, async () => {
    const local = readLocal(key);
    let database: IDBDatabase;
    try {
      database = await openDatabase();
    } catch (error) {
      // Only an actually absent IndexedDB API selects the localStorage
      // fallback. A transient/blocked database must not split tabs between
      // two authoritative stores.
      if (typeof indexedDB !== "undefined") throw error;
      return parseCollection(local.value, parse);
    }

    // Once IndexedDB contains a value it is authoritative. In particular, do
    // not merge an old localStorage mirror back after an acknowledgement.
    const stored = await readFromDatabase(database, key);
    if (stored.exists) {
      const current = parse(stored.value);
      writeLocal(key, current);
      return current;
    }

    // Import a mirror only when there is no IndexedDB value yet. Use the same
    // read/write transaction as normal updates so a tab that wrote while this
    // read was in flight is never overwritten by the older mirror.
    const current = parse(local.value);
    const initialized = await updateInDatabase<T[]>(database, key, (stored) =>
      stored === undefined ? current : parse(stored),
    );
    writeLocal(key, initialized);
    return initialized;
  });
}

async function updateCollection<T>(
  key: string,
  parse: (value: unknown) => T[],
  update: (current: T[]) => T[],
  notify?: (key: string) => void,
): Promise<T[]> {
  return serializeCollection(key, async () => {
    const local = readLocal(key);
    let database: IDBDatabase;
    try {
      database = await openDatabase();
    } catch (error) {
      if (typeof indexedDB !== "undefined") throw error;
      if (typeof window === "undefined") throw new Error("Offline storage is unavailable.");
      // Re-read after acquiring the cross-tab lock: the mirror may have changed
      // while this tab was waiting for IndexedDB to become unavailable.
      return withLocalStorageLock(key, async () => {
        const current = parse(readLocal(key).value);
        const updated = update(current);
        try {
          window.localStorage.setItem(key, JSON.stringify(updated));
        } catch {
          throw new Error(
            "This device could not save the offline transaction. Free storage and try again.",
          );
        }
        notify?.(key);
        return updated;
      });
    }

    // Keep the read, update, and write in one IndexedDB transaction. Separate
    // read/write transactions could lose a sale appended by another tab.
    const updated = await updateInDatabase<T[]>(database, key, (stored) =>
      update(parse(stored === undefined ? readLocal(key).value : stored)),
    );
    writeLocal(key, updated);
    notify?.(key);
    return updated;
  });
}

export function readOutbox(key: string): Promise<PendingSale[]> {
  return readCollection(key, parseOutbox);
}

export function appendOutbox(key: string, sales: PendingSale[]): Promise<PendingSale[]> {
  return updateCollection(key, parseOutbox, (current) => mergeUnique(current, sales));
}

export function acknowledgeOutbox(
  key: string,
  acknowledgedIds: ReadonlySet<string>,
): Promise<PendingSale[]> {
  return updateCollection(key, parseOutbox, (current) =>
    removeAcknowledgedSales(current, acknowledgedIds),
  );
}

// ---------------------------------------------------------------------------
// General durable transaction outbox
// ---------------------------------------------------------------------------

export const offlineOperationTypes = [
  "sale",
  "sale_batch",
  "return",
  "save_return",
  "restock",
  "owner_cash_take",
  "debt",
  "debt_phone",
  "stocktake",
  "waste",
  "barrel",
  "shift",
  "shift_lock",
  "shift_unlock",
  "money",
  "money_cutover",
  "product_save",
  "product_remove",
  "new_day",
  "food_product_save",
  "food_batch_create",
  "food_batch_finish",
  "food_meal",
] as const;

export type OfflineOperationType = (typeof offlineOperationTypes)[number];
export type OfflineOperationStatus = "pending" | "conflict";

export type OfflineOperation = {
  id: string;
  type: OfflineOperationType;
  payload: unknown;
  createdAt: number;
  occurredAt: number;
  /** Monotonic within this device, used to preserve order for equal timestamps. */
  sequence: number;
  attempts: number;
  status: OfflineOperationStatus;
  conflict?: {
    message: string;
    at: number;
    uncertain: boolean;
  };
};

export type OfflineOperationInput = {
  type: OfflineOperationType;
  payload: unknown;
  id?: string;
  createdAt?: number;
  occurredAt?: number;
  sequence?: number;
  attempts?: number;
  status?: OfflineOperationStatus;
  conflict?: OfflineOperation["conflict"];
};

export type OfflineOperationHandler = (payload: unknown) => Promise<unknown>;
export type OfflineOperationHandlers = Record<OfflineOperationType, OfflineOperationHandler>;

export type OfflineExecutionResult<T> =
  | { status: "synced"; result: T }
  | { status: "queued"; operation: OfflineOperation }
  | { status: "conflict"; operation: OfflineOperation };

export type OfflineSyncSummary = {
  synced: number;
  pending: number;
  conflicts: number;
  operations: OfflineOperation[];
};

export const OFFLINE_QUEUE_EVENT = "kaunta:offline-queue-changed";

// These RPCs already have stable operation-ID checks in the database. The
// optional server receipt migration extends the same guarantee to the other
// operation types; uncertain non-idempotent writes are never auto-retried.
const idempotentTypes = new Set<OfflineOperationType>([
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

function operationKey(baseKey: string): string {
  return `${baseKey}${OPERATIONS_SUFFIX}`;
}

let lastSequence = 0;
function nextSequence(): number {
  // Keep sequence numbers within JavaScript's safe-integer range while
  // preserving insertion order even when several forms submit in one ms.
  lastSequence = Math.max(Date.now() * 1000, lastSequence + 1);
  return lastSequence;
}

function uuidFromRandomValues(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function newOperationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return uuidFromRandomValues();
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalValue(value[key])]),
    );
  }
  return value;
}

function samePayload(first: unknown, second: unknown): boolean {
  return JSON.stringify(canonicalValue(first)) === JSON.stringify(canonicalValue(second));
}

/** Compare retry identity without mistaking an older stored occurrence time
 * for a new transaction. Explicitly different times still conflict. */
function sameOperationPayload(
  first: Pick<OfflineOperation, "payload" | "occurredAt">,
  second: Pick<OfflineOperation, "payload" | "occurredAt">,
): boolean {
  if (samePayload(first.payload, second.payload)) return true;
  if (!isRecord(first.payload) || !isRecord(second.payload)) return false;
  const firstPayload = { ...first.payload };
  const secondPayload = { ...second.payload };
  const firstTime = firstPayload["occurredAt"];
  const secondTime = secondPayload["occurredAt"];
  if (firstTime !== undefined && secondTime === undefined && firstTime === first.occurredAt) {
    delete firstPayload["occurredAt"];
  } else if (
    secondTime !== undefined &&
    firstTime === undefined &&
    secondTime === first.occurredAt
  ) {
    delete secondPayload["occurredAt"];
  }
  return samePayload(firstPayload, secondPayload);
}

function parseOperations(value: unknown): OfflineOperation[] {
  if (!Array.isArray(value)) return [];
  const types = new Set<string>(offlineOperationTypes);
  return value.flatMap((item) => {
    if (!isRecord(item)) return [];
    if (
      typeof item["id"] !== "string" ||
      typeof item["type"] !== "string" ||
      !types.has(item["type"]) ||
      !("payload" in item) ||
      !isFiniteNumber(item["createdAt"]) ||
      !isFiniteNumber(item["occurredAt"]) ||
      !isFiniteNumber(item["attempts"]) ||
      (item["status"] !== "pending" && item["status"] !== "conflict")
    ) {
      return [];
    }
    const operation: OfflineOperation = {
      id: item["id"],
      type: item["type"] as OfflineOperationType,
      payload: item["payload"],
      createdAt: item["createdAt"],
      occurredAt: item["occurredAt"],
      sequence: isFiniteNumber(item["sequence"]) ? item["sequence"] : item["createdAt"] * 1000,
      attempts: Math.max(0, item["attempts"]),
      status: item["status"],
    };
    if (isRecord(item["conflict"])) {
      operation.conflict = {
        message:
          typeof item["conflict"]["message"] === "string"
            ? item["conflict"]["message"]
            : "Review this transaction.",
        at: isFiniteNumber(item["conflict"]["at"]) ? item["conflict"]["at"] : operation.createdAt,
        uncertain: item["conflict"]["uncertain"] === true,
      };
    }
    return [operation];
  });
}

function conflictOperation(
  operation: OfflineOperation,
  message: string,
  uncertain = false,
): OfflineOperation {
  return {
    ...operation,
    status: "conflict",
    conflict: { message, at: Date.now(), uncertain },
  };
}

function mergeOperations(...queues: OfflineOperation[][]): OfflineOperation[] {
  const merged = new Map<string, OfflineOperation>();
  for (const queue of queues) {
    for (const operation of queue) {
      const existing = merged.get(operation.id);
      if (!existing) {
        merged.set(operation.id, operation);
      } else if (existing.type === operation.type && sameOperationPayload(existing, operation)) {
        // Never clear a conflict merely because a mirror contains an older
        // pending copy. Keep the most conservative state and attempt count.
        const status =
          existing.status === "conflict" || operation.status === "conflict"
            ? "conflict"
            : "pending";
        const conflict = existing.conflict ?? operation.conflict;
        merged.set(operation.id, {
          ...existing,
          status,
          attempts: Math.max(existing.attempts, operation.attempts),
          ...(conflict ? { conflict } : {}),
        });
      } else {
        merged.set(
          operation.id,
          conflictOperation(
            existing,
            "This operation ID was already used for a different transaction. Review it before syncing.",
          ),
        );
      }
    }
  }
  return [...merged.values()].sort(
    (first, second) =>
      first.createdAt - second.createdAt ||
      first.sequence - second.sequence ||
      first.id.localeCompare(second.id),
  );
}

function normalizeOperation(input: OfflineOperationInput): OfflineOperation {
  const payloadOperationId = isRecord(input.payload) ? input.payload["operationId"] : undefined;
  if (input.id && typeof payloadOperationId === "string" && input.id !== payloadOperationId) {
    throw new Error("The operation ID and payload ID do not match.");
  }
  const suppliedId =
    input.id ?? (typeof payloadOperationId === "string" ? payloadOperationId : undefined);
  const id = suppliedId || newOperationId();
  const payload = isRecord(input.payload) ? { ...input.payload, operationId: id } : input.payload;
  const now = Date.now();
  const occurredAt =
    input.occurredAt ??
    (isRecord(payload) && isFiniteNumber(payload["occurredAt"]) ? payload["occurredAt"] : now);
  const operation: OfflineOperation = {
    id,
    type: input.type,
    payload,
    createdAt: input.createdAt ?? now,
    occurredAt,
    sequence: input.sequence ?? nextSequence(),
    attempts: input.attempts ?? 0,
    status: input.status ?? "pending",
  };
  if (input.conflict) operation.conflict = input.conflict;
  return operation;
}

/** Add stable operation metadata only at the server boundary. Keeping it out
 * of the stored payload makes an identical retry comparable by payload. */
function executionPayload(
  operation: Pick<OfflineOperation, "id" | "payload" | "occurredAt">,
): unknown {
  if (!isRecord(operation.payload)) return operation.payload;
  return {
    ...operation.payload,
    operationId: operation.id,
    ...(operation.payload["occurredAt"] === undefined ? { occurredAt: operation.occurredAt } : {}),
  };
}

function saleToOperation(sale: PendingSale): OfflineOperation {
  return normalizeOperation({
    id: sale.operationId,
    type: "sale",
    payload: { ...sale },
    createdAt: sale.occurredAt ?? Date.now(),
    occurredAt: sale.occurredAt ?? Date.now(),
  });
}

function notifyQueueChanged(baseKey: string): void {
  if (typeof window === "undefined" || typeof CustomEvent === "undefined") return;
  window.dispatchEvent(new CustomEvent(OFFLINE_QUEUE_EVENT, { detail: { key: baseKey } }));
}

function readOperationsCollection(baseKey: string): Promise<OfflineOperation[]> {
  return readCollection(operationKey(baseKey), parseOperations);
}

function updateOperationsCollection(
  baseKey: string,
  update: (current: OfflineOperation[]) => OfflineOperation[],
  notify = true,
): Promise<OfflineOperation[]> {
  return updateCollection(
    operationKey(baseKey),
    parseOperations,
    update,
    notify ? notifyQueueChanged : undefined,
  );
}

type LegacyMigrationResult = {
  operations: OfflineOperation[];
  remainingLegacy: PendingSale[];
  migrated: boolean;
};

/** Migrate both keys in one IndexedDB transaction. A concurrent sync cannot
 * acknowledge an operation between the merge and the legacy acknowledgement. */
function migrateLegacyInDatabase(database: IDBDatabase, baseKey: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const operationsKey = operationKey(baseKey);
    const legacyRequest = store.get(baseKey);
    const operationsRequest = store.get(operationsKey);
    let legacyValue: unknown;
    let operationsValue: unknown;
    let reads = 0;
    let result: LegacyMigrationResult | undefined;

    const fail = (error: unknown) => {
      try {
        transaction.abort();
      } catch {
        // The transaction may already have aborted.
      }
      reject(error);
    };
    const finishRead = () => {
      reads += 1;
      if (reads !== 2 || result) return;
      try {
        const legacy = parseOutbox(
          legacyValue === undefined ? readLocal(baseKey).value : legacyValue,
        );
        const legacyOperations = legacy.map(saleToOperation);
        const current = parseOperations(
          operationsValue === undefined ? readLocal(operationsKey).value : operationsValue,
        );
        const migrated = legacyOperations.length > 0;
        const operations = migrated ? mergeOperations(current, legacyOperations) : current;
        const remainingLegacy = migrated
          ? removeAcknowledgedSales(
              legacy,
              new Set(legacyOperations.map((operation) => operation.id)),
            )
          : legacy;
        result = { operations, remainingLegacy, migrated };
        if (migrated) {
          store.put(operations, operationsKey);
          store.put(remainingLegacy, baseKey);
        }
      } catch (error) {
        fail(error);
      }
    };

    legacyRequest.onsuccess = () => {
      legacyValue = legacyRequest.result;
      finishRead();
    };
    operationsRequest.onsuccess = () => {
      operationsValue = operationsRequest.result;
      finishRead();
    };
    transaction.oncomplete = () => {
      if (!result) {
        reject(new Error("The legacy offline queue could not be read."));
        return;
      }
      if (result.migrated) {
        writeLocal(baseKey, result.remainingLegacy);
        writeLocal(operationsKey, result.operations);
      }
      resolve();
    };
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Could not migrate the offline ledger."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Migrating the offline ledger was interrupted."));
  });
}

async function migrateLegacyInLocalStorage(baseKey: string): Promise<void> {
  if (parseOutbox(readLocal(baseKey).value).length === 0) return;
  await withLocalStorageLock(baseKey, async () => {
    // Re-read after waiting for another tab's migration or append.
    const legacy = parseOutbox(readLocal(baseKey).value);
    const legacyOperations = legacy.map(saleToOperation);
    if (legacyOperations.length === 0) return;
    const operationsKey = operationKey(baseKey);
    const current = parseOperations(readLocal(operationsKey).value);
    const operations = mergeOperations(current, legacyOperations);
    const remainingLegacy = removeAcknowledgedSales(
      legacy,
      new Set(legacyOperations.map((operation) => operation.id)),
    );
    try {
      // Write the general queue first. If the second write fails, the next
      // migration deduplicates the entries instead of losing the sale.
      window.localStorage.setItem(operationsKey, JSON.stringify(operations));
      window.localStorage.setItem(baseKey, JSON.stringify(remainingLegacy));
    } catch {
      throw new Error(
        "This device could not save the offline transaction. Free storage and try again.",
      );
    }
  });
}

async function migrateLegacyOperations(baseKey: string): Promise<void> {
  let database: IDBDatabase;
  try {
    database = await openDatabase();
  } catch (error) {
    if (typeof indexedDB !== "undefined") throw error;
    if (typeof window === "undefined") return;
    await migrateLegacyInLocalStorage(baseKey);
    return;
  }
  await migrateLegacyInDatabase(database, baseKey);
}

/** Read the general queue and atomically upgrade the legacy sales queue. */
export async function readOperations(baseKey: string): Promise<OfflineOperation[]> {
  await migrateLegacyOperations(baseKey);
  return readOperationsCollection(baseKey);
}

export function isIdempotentOperation(type: OfflineOperationType): boolean {
  return idempotentTypes.has(type);
}

export async function appendOperation(
  baseKey: string,
  input: OfflineOperationInput,
): Promise<OfflineOperation> {
  const operation = normalizeOperation(input);
  let result = operation;
  await updateOperationsCollection(baseKey, (current) => {
    const existing = current.find((item) => item.id === operation.id);
    if (!existing) return mergeOperations(current, [operation]);
    if (existing.type === operation.type && sameOperationPayload(existing, operation)) {
      result =
        existing.status === "conflict"
          ? existing
          : { ...existing, attempts: Math.max(existing.attempts, operation.attempts) };
      return current;
    }
    result = conflictOperation(
      existing,
      "This operation ID was already used for a different transaction. Review it before syncing.",
    );
    return current.map((item) => (item.id === operation.id ? result : item));
  });
  return result;
}

async function updateOperation(
  baseKey: string,
  id: string,
  update: (operation: OfflineOperation) => OfflineOperation,
  notify = true,
): Promise<OfflineOperation | null> {
  let updated: OfflineOperation | null = null;
  await updateOperationsCollection(
    baseKey,
    (current) =>
      current.map((operation) => {
        if (operation.id !== id) return operation;
        updated = update(operation);
        return updated;
      }),
    notify,
  );
  return updated;
}

export async function acknowledgeOperation(baseKey: string, id: string): Promise<void> {
  await updateOperationsCollection(baseKey, (current) =>
    current.filter((operation) => operation.id !== id),
  );
}

/** Remove a successful operation only if it has not been changed in the meantime. */
export async function acknowledgeOperationIfUnchanged(
  baseKey: string,
  expected: OfflineOperation,
): Promise<boolean> {
  let acknowledged = false;
  await updateOperationsCollection(baseKey, (current) =>
    current.flatMap((operation) => {
      if (
        operation.id === expected.id &&
        operation.type === expected.type &&
        operation.status === "pending" &&
        operation.occurredAt === expected.occurredAt &&
        operation.createdAt === expected.createdAt &&
        operation.sequence === expected.sequence &&
        sameOperationPayload(operation, expected)
      ) {
        acknowledged = true;
        return [];
      }
      return [operation];
    }),
  );
  return acknowledged;
}

export async function discardOperation(baseKey: string, id: string): Promise<void> {
  await acknowledgeOperation(baseKey, id);
}

export async function markOperationConflict(
  baseKey: string,
  id: string,
  message: string,
  uncertain: boolean,
): Promise<OfflineOperation | null> {
  return updateOperation(baseKey, id, (operation) =>
    conflictOperation(operation, message, uncertain),
  );
}

/** Explicit user action required before retrying a conflicting operation. */
export async function retryOperation(baseKey: string, id: string): Promise<void> {
  await updateOperation(baseKey, id, (operation) => {
    const { conflict: _conflict, ...pending } = operation;
    return { ...pending, status: "pending", attempts: 0 };
  });
}

function defaultOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

function isNetworkError(error: unknown, isOnline: () => boolean): boolean {
  if (!isOnline()) return true;
  if (error instanceof TypeError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /failed to fetch|fetch failed|networkerror|network request failed|load failed|offline|timeout|aborted/i.test(
    message,
  );
}

const baseLocks = new Map<string, Promise<void>>();

async function withBaseLock<T>(baseKey: string, task: () => Promise<T>): Promise<T> {
  const previous = baseLocks.get(baseKey) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() => withWebLock(`kaunta-offline-execution:${baseKey}`, task));
  const tracked = run.then(
    () => undefined,
    () => undefined,
  );
  baseLocks.set(baseKey, tracked);
  try {
    return await run;
  } finally {
    if (baseLocks.get(baseKey) === tracked) baseLocks.delete(baseKey);
  }
}

/**
 * Execute online immediately, or durably enqueue the operation. A network
 * failure after an attempt is marked uncertain for non-idempotent operations;
 * it is never automatically retried because the server may have committed it.
 */
export async function executeTransaction<TInput, TResult>(
  baseKey: string,
  type: OfflineOperationType,
  input: TInput,
  handler: (input: TInput) => Promise<TResult>,
  options: { isOnline?: () => boolean; idempotent?: boolean | (() => boolean) } = {},
): Promise<OfflineExecutionResult<TResult>> {
  return withBaseLock(baseKey, async () => {
    const isOnline = options.isOnline ?? defaultOnline;
    const candidate = normalizeOperation({ type, payload: input });
    const existing = (await readOperations(baseKey)).find(
      (operation) => operation.id === candidate.id,
    );
    if (existing) {
      if (existing.type !== candidate.type || !sameOperationPayload(existing, candidate)) {
        const conflict = await markOperationConflict(
          baseKey,
          candidate.id,
          "This operation ID was already used for a different transaction. Review it before syncing.",
          false,
        );
        return { status: "conflict", operation: conflict ?? existing };
      }
      return existing.status === "conflict"
        ? { status: "conflict", operation: existing }
        : { status: "queued", operation: existing };
    }

    if (!isOnline()) {
      const operation = await appendOperation(baseKey, candidate);
      return operation.status === "conflict"
        ? { status: "conflict", operation }
        : { status: "queued", operation };
    }

    try {
      // Use the normalized payload for the online attempt too. In particular,
      // operations whose forms did not already have an operationId now send
      // the same ID that will be stored if the connection drops.
      const handlerInput = executionPayload(candidate) as TInput;
      const result = await handler(handlerInput);
      return { status: "synced", result };
    } catch (error) {
      if (!isNetworkError(error, isOnline)) throw error;
      const idempotent =
        typeof options.idempotent === "function"
          ? options.idempotent()
          : (options.idempotent ?? isIdempotentOperation(type));
      const operation = await appendOperation(baseKey, {
        ...candidate,
        attempts: 1,
        status: idempotent ? "pending" : "conflict",
        ...(idempotent
          ? {}
          : {
              conflict: {
                message:
                  "The connection ended before this transaction was confirmed. Review it before retrying.",
                at: Date.now(),
                uncertain: true,
              },
            }),
      });
      return operation.status === "conflict"
        ? { status: "conflict", operation }
        : { status: "queued", operation };
    }
  });
}

async function performSync(
  baseKey: string,
  handlers: OfflineOperationHandlers,
  isOnline: () => boolean,
  receiptBacked = false,
): Promise<OfflineSyncSummary> {
  const initial = await readOperations(baseKey);
  let synced = 0;

  for (const operation of initial) {
    if (!isOnline() || operation.status === "conflict") break;
    const handler = handlers[operation.type];
    if (!handler) {
      await markOperationConflict(
        baseKey,
        operation.id,
        "No sync handler is available for this transaction.",
        false,
      );
      break;
    }
    const attempted = await updateOperation(
      baseKey,
      operation.id,
      (current) => ({ ...current, attempts: current.attempts + 1 }),
      false,
    );
    if (!attempted) continue;
    try {
      await handler(executionPayload(attempted));
      const acknowledged = await acknowledgeOperationIfUnchanged(baseKey, attempted);
      if (acknowledged) synced += 1;
    } catch (error) {
      if (isNetworkError(error, isOnline)) {
        if (!isIdempotentOperation(operation.type) && !receiptBacked) {
          await markOperationConflict(
            baseKey,
            operation.id,
            "The connection ended before this transaction was confirmed. Review it before retrying.",
            true,
          );
        }
        break;
      }
      await markOperationConflict(
        baseKey,
        operation.id,
        error instanceof Error ? error.message : "The transaction could not be synced.",
        false,
      );
      break;
    }
  }

  const operations = await readOperations(baseKey);
  return {
    synced,
    pending: operations.filter((operation) => operation.status === "pending").length,
    conflicts: operations.filter((operation) => operation.status === "conflict").length,
    operations,
  };
}

/** Replay one operation at a time, stopping at the first failure or conflict. */
export function syncOperations(
  baseKey: string,
  handlers: OfflineOperationHandlers,
  options: { isOnline?: () => boolean; receiptBacked?: boolean } = {},
): Promise<OfflineSyncSummary> {
  const isOnline = options.isOnline ?? defaultOnline;
  return withBaseLock(baseKey, () =>
    performSync(baseKey, handlers, isOnline, options.receiptBacked === true),
  );
}

export function offlineOperationLabel(type: OfflineOperationType): string {
  const labels: Record<OfflineOperationType, string> = {
    sale: "Sale",
    sale_batch: "Sale round",
    return: "Sale return",
    save_return: "Approved return",
    restock: "Stock receipt",
    owner_cash_take: "Owner cash take",
    debt: "Debt adjustment",
    debt_phone: "Debtor phone",
    stocktake: "Shelf count",
    waste: "Stock loss",
    barrel: "Barrel update",
    shift: "Shift update",
    shift_lock: "Shift lock",
    shift_unlock: "Shift unlock",
    money: "Money movement",
    money_cutover: "Opening money count",
    product_save: "Product update",
    product_remove: "Product removal",
    new_day: "New business day",
    food_product_save: "Food product update",
    food_batch_create: "Food batch received",
    food_batch_finish: "Food batch finished",
    food_meal: "Food meal",
  };
  return labels[type];
}
