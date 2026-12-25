export type PendingSale = {
  drinkId: string;
  size: string;
  quantity: number;
  payment: "cash" | "mpesa" | "deni" | "owner";
  customer: string;
  phone: string;
  round: string;
  operationId: string;
  /** Original sale time, retained when the queue syncs later. */
  occurredAt?: number;
  /** The shift active when the sale happened, including after it closes. */
  shiftId?: string;
};

const DATABASE_NAME = "kaunta-ledger";
const STORE_NAME = "outboxes";
let databasePromise: Promise<IDBDatabase> | null = null;

export function removeAcknowledgedSales(
  current: PendingSale[],
  acknowledgedIds: ReadonlySet<string>,
): PendingSale[] {
  return current.filter((sale) => !acknowledgedIds.has(sale.operationId));
}

function parseOutbox(value: unknown): PendingSale[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is PendingSale => {
    if (!item || typeof item !== "object") return false;
    const sale = item as Record<string, unknown>;
    return (
      typeof sale["drinkId"] === "string" &&
      typeof sale["size"] === "string" &&
      typeof sale["quantity"] === "number" &&
      ["cash", "mpesa", "deni", "owner"].includes(String(sale["payment"])) &&
      typeof sale["customer"] === "string" &&
      typeof sale["round"] === "string" &&
      typeof sale["operationId"] === "string" &&
      (sale["occurredAt"] === undefined ||
        (typeof sale["occurredAt"] === "number" && Number.isFinite(sale["occurredAt"]))) &&
      (sale["shiftId"] === undefined || typeof sale["shiftId"] === "string")
    );
  });
}

function mergeUnique(...queues: PendingSale[][]): PendingSale[] {
  const merged = new Map<string, PendingSale>();
  for (const queue of queues) {
    for (const sale of queue) merged.set(sale.operationId, sale);
  }
  return [...merged.values()];
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined")
    return Promise.reject(new Error("IndexedDB is unavailable."));
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) database.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("Could not open the offline ledger."));
      request.onblocked = () => reject(new Error("The offline ledger is busy in another tab."));
    });
  }
  return databasePromise;
}

function readLegacy(key: string): PendingSale[] {
  try {
    const saved = window.localStorage.getItem(key);
    return saved ? parseOutbox(JSON.parse(saved) as unknown) : [];
  } catch {
    return [];
  }
}

function writeMirror(key: string, queue: PendingSale[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(queue));
  } catch {
    // IndexedDB remains the durable source when the smaller local mirror is full.
  }
}

function readFromDatabase(database: IDBDatabase, key: string): Promise<PendingSale[] | null> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readonly");
    const request = transaction.objectStore(STORE_NAME).get(key);
    let result: PendingSale[] | null = null;
    request.onsuccess = () => {
      result = request.result === undefined ? null : parseOutbox(request.result as unknown);
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Could not read the offline ledger."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Reading the offline ledger was interrupted."));
  });
}

function mutateDatabase(
  database: IDBDatabase,
  key: string,
  update: (current: PendingSale[]) => PendingSale[],
): Promise<PendingSale[]> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(key);
    let updated: PendingSale[] = [];
    request.onsuccess = () => {
      try {
        updated = update(parseOutbox(request.result as unknown));
        store.put(updated, key);
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    };
    transaction.oncomplete = () => resolve(updated);
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Could not update the offline ledger."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Updating the offline ledger was interrupted."));
  });
}

export async function readOutbox(key: string): Promise<PendingSale[]> {
  const legacy = typeof window === "undefined" ? [] : readLegacy(key);
  try {
    const database = await openDatabase();
    const saved = await readFromDatabase(database, key);
    const merged = saved === null ? legacy : mergeUnique(saved, legacy);
    const current = await mutateDatabase(database, key, (latest) => mergeUnique(latest, legacy));
    const result = mergeUnique(merged, current);
    if (typeof window !== "undefined") writeMirror(key, result);
    return result;
  } catch {
    return legacy;
  }
}

async function updateOutbox(
  key: string,
  update: (current: PendingSale[]) => PendingSale[],
): Promise<PendingSale[]> {
  try {
    const database = await openDatabase();
    const legacy = typeof window === "undefined" ? [] : readLegacy(key);
    const next = await mutateDatabase(database, key, (current) =>
      update(mergeUnique(current, legacy)),
    );
    if (typeof window !== "undefined") writeMirror(key, next);
    return next;
  } catch (error) {
    if (typeof window === "undefined") throw error;
    const next = update(readLegacy(key));
    window.localStorage.setItem(key, JSON.stringify(next));
    return next;
  }
}

export function appendOutbox(key: string, sales: PendingSale[]): Promise<PendingSale[]> {
  return updateOutbox(key, (current) => mergeUnique(current, sales));
}

export function acknowledgeOutbox(
  key: string,
  acknowledgedIds: ReadonlySet<string>,
): Promise<PendingSale[]> {
  return updateOutbox(key, (current) => removeAcknowledgedSales(current, acknowledgedIds));
}
