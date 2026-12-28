import type { Json } from "@/integrations/supabase/types";
import { formatKes } from "@/lib/kaunta.rules";
import {
  formatAuditDay,
  formatAuditTime,
  nairobiDayKey,
  type AuditEvent,
  type AuditNumeric,
  type AuditShift,
} from "@/lib/kaunta.audit";

export type HistoryView = "all" | "sales" | "activity";

export type HistoryEvent = Omit<AuditEvent, "id"> & {
  id: string | number;
  action_key?: string;
  group_day?: string;
  history_view?: "sales" | "activity";
  shift_user_id?: string | null;
  details?: Json;
  history_details?: Json;
  late_sync?: boolean;
  related_events?: HistoryEvent[];
};

export type HistoryShiftDetail = {
  shiftId: string;
  phase: "open" | "close";
  details: Json;
};

export type HistoryProductSnapshot = {
  productId: string;
  productName: string;
  productSnapshot?: Json;
  stockMl?: AuditNumeric;
  opening?: AuditNumeric;
  added?: AuditNumeric;
  sold?: AuditNumeric;
  other?: AuditNumeric;
  closing?: AuditNumeric;
};

export type HistorySnapshot = {
  shiftId: string;
  phase: "open" | "close";
  products: HistoryProductSnapshot[];
};

export type HistoryResult = {
  events: HistoryEvent[];
  total: number;
  page: number;
  pageSize: number;
  shifts: AuditShift[];
  shiftDetails: HistoryShiftDetail[];
  snapshots: HistorySnapshot[];
};

export type HistoryFilters = {
  day?: string | undefined;
  view?: HistoryView | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
};

export const NOT_RECORDED = "Not recorded";

export function historyRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function historyArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function historyNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function historyText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  return String(value);
}

export function historyNumberText(value: unknown): string {
  const number = historyNumber(value);
  if (number === null) return NOT_RECORDED;
  return number.toLocaleString("en-KE", { maximumFractionDigits: 3 });
}

export function historyMoney(value: unknown): string {
  const number = historyNumber(value);
  return number === null ? NOT_RECORDED : formatKes(Math.abs(number));
}

/** Read the recorded late-sync flag without turning an absent flag into “No”. */
export function historyLateSync(event: HistoryEvent): boolean | null {
  const value = historyValue(event, ["late_sync", "owner_flagged"]);
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1) return true;
  if (value === "false" || value === 0) return false;
  return null;
}

export function historyActor(event: HistoryEvent): string {
  for (const current of historyEvents(event)) {
    const name = historyText(current.actor_name);
    if (name) return name;
    const dataName = historyValue(current, ["actorName", "staff", "user_name", "uname"]);
    if (historyText(dataName)) return historyText(dataName);
  }
  return NOT_RECORDED;
}

export function historyRole(event: HistoryEvent): string {
  for (const current of historyEvents(event)) {
    const role = historyText(current.actor_role);
    if (role) return role;
    const dataRole = historyValue(current, ["actorRole", "role"]);
    if (historyText(dataRole)) return historyText(dataRole);
  }
  return NOT_RECORDED;
}

export function historyEvents(event: HistoryEvent): HistoryEvent[] {
  const related = historyArray(event.related_events).filter(
    (entry): entry is HistoryEvent => !!entry && typeof entry === "object",
  );
  return [event, ...related.filter((entry) => entry.id !== event.id)];
}

export function historyData(event: HistoryEvent): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  // The primary action wins; related rows only fill values it does not have.
  for (const current of historyEvents(event)) {
    for (const source of [
      current.metadata,
      current.new_value,
      current.details,
      current.history_details,
    ]) {
      for (const [key, value] of Object.entries(historyRecord(source))) {
        if (data[key] === undefined || data[key] === null || data[key] === "") data[key] = value;
      }
    }
  }
  return data;
}

/** Return the write-time ledger projections captured on money and debt rows. */
export function historyLedgerDetails(event: HistoryEvent): Array<Record<string, unknown>> {
  const details: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const current of historyEvents(event)) {
    const candidates = [
      current.history_details,
      historyRecord(current.new_value)["history_details"],
      historyRecord(current.metadata)["history_details"],
      historyRecord(current.details)["history_details"],
    ];
    for (const candidate of candidates) {
      const value = historyRecord(candidate);
      if (Object.keys(value).length === 0) continue;
      const key = JSON.stringify(value);
      if (seen.has(key)) continue;
      seen.add(key);
      details.push(value);
    }
  }
  return details;
}

/** Read a field from the action or any of its consolidated related rows. */
export function historyValue(event: HistoryEvent, keys: string[]): unknown {
  for (const current of historyEvents(event)) {
    for (const key of keys) {
      const topLevel = (current as unknown as Record<string, unknown>)[key];
      if (topLevel !== null && topLevel !== undefined && topLevel !== "") return topLevel;
    }
    for (const source of [
      current.details,
      current.new_value,
      current.metadata,
      current.history_details,
    ]) {
      const data = historyRecord(source);
      for (const key of keys) {
        const value = data[key];
        if (value !== null && value !== undefined && value !== "") return value;
      }
    }
  }
  return undefined;
}

export function historyProduct(event: HistoryEvent): string {
  const moneyTypes = new Set([
    "debt_charge",
    "debt_payment",
    "debt_writeoff",
    "debt_return",
    "owner_cash_take",
    "owner_take",
    "money_sale",
  ]);
  const moneyLabels = new Set(["Debt added", "Debt payment", "Owner cash take", "Product"]);
  for (const current of historyEvents(event)) {
    const id = historyText(current.product_id);
    const moneyOnly =
      moneyTypes.has(current.event_type) ||
      id.startsWith("_") ||
      (current.category === "money" && !id);
    if (moneyOnly) continue;
    const name = historyText(current.product_name);
    if (name && !moneyLabels.has(name) && !name.startsWith("_")) return name;
  }
  const id = historyText(historyValue(event, ["productId", "product_id", "drink"]));
  if (id && !id.startsWith("_")) return id;
  const name = historyText(historyValue(event, ["productName"]));
  return name && !moneyLabels.has(name) && !name.startsWith("_") ? name : "";
}

export function historyPayment(event: HistoryEvent): string {
  const payment = historyText(
    historyValue(event, ["pay", "account", "method", "funding_method", "payment"]),
  ).toLowerCase();
  if (payment === "mpesa") return "M-Pesa";
  if (payment === "cash" || payment === "drawer") return "Cash";
  if (payment === "deni") return "Debt";
  if (payment === "owner") return "Owner";
  return NOT_RECORDED;
}

export function historyCustomer(event: HistoryEvent): string {
  const customer = historyText(
    historyValue(event, ["who", "customer_name", "customer", "customerName"]),
  );
  if (customer) return customer;
  // Older debt rows used the generic `name` key for the customer. Do not
  // confuse a product's name with a customer on unrelated product events.
  const debtTypes = new Set([
    "debt_charge",
    "debt_add",
    "debt_payment",
    "debt_writeoff",
    "debt_return",
  ]);
  for (const current of historyEvents(event)) {
    if (!debtTypes.has(current.event_type)) continue;
    const topLevel = (current as unknown as Record<string, unknown>)["name"];
    const name = historyText(topLevel) || historyText(historyOwnData(current)["name"]);
    if (name) return name;
  }
  return "";
}

export function historyNote(event: HistoryEvent): string {
  return historyText(historyValue(event, ["note", "reason", "open_reason", "variance_note"]));
}

export function historyAmount(event: HistoryEvent): unknown {
  return historyValue(event, ["amount", "price", "total_cost", "paid_cost"]);
}

function historyOwnData(event: HistoryEvent): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  // Keep each related action's payload separate. Merging a product snapshot
  // into a sale payload can otherwise make a product edit look like a sale
  // item (or vice versa).
  for (const source of [event.metadata, event.new_value, event.details]) {
    for (const [key, value] of Object.entries(historyRecord(source))) {
      if (data[key] === undefined || data[key] === null || data[key] === "") data[key] = value;
    }
  }
  return data;
}

export function historyItemRows(event: HistoryEvent): Array<Record<string, unknown>> {
  const itemTypes = new Set([
    "sale",
    "return_sale",
    "restock",
    "waste",
    "restock_barrels",
    "set_barrels",
    "set_barrel_ml",
    "tap_barrel",
  ]);
  const rows: Array<Record<string, unknown>> = [];
  for (const current of historyEvents(event)) {
    if (!itemTypes.has(current.event_type)) continue;
    const data = historyOwnData(current);
    let items: Array<Record<string, unknown>> = [];
    if (Array.isArray(data["sales"])) {
      items = data["sales"].map((entry) => historyRecord(entry));
    } else if (Array.isArray(data["items"])) {
      items = data["items"].map((entry) => historyRecord(entry));
    } else if (
      historyText(data["drink"]) ||
      historyText(data["product_id"]) ||
      historyText(current.product_id)
    ) {
      const item = { ...data };
      if (!historyText(item["product_id"]) && historyText(current.product_id)) {
        item["product_id"] = current.product_id;
      }
      if (!historyText(item["product_name"]) && historyText(current.product_name)) {
        item["product_name"] = current.product_name;
      }
      items = [item];
    }
    rows.push(...items);
  }
  return rows;
}

export function historyItemLabel(item: Record<string, unknown>, event: HistoryEvent): string {
  const id = historyText(item["drink"] ?? item["product_id"]);
  const itemName = historyText(item["product_name"] ?? item["productName"]);
  const matchingName = id
    ? historyEvents(event).find(
        (current) =>
          historyText(current.product_id) === id &&
          historyText(current.product_name) &&
          historyText(current.product_name) !== "Product",
      )?.product_name
    : "";
  const product =
    (itemName && itemName !== "Product" && !itemName.startsWith("_") ? itemName : "") ||
    (matchingName && !String(matchingName).startsWith("_") ? String(matchingName) : "") ||
    (id && !id.startsWith("_") ? id : "") ||
    historyProduct(event) ||
    NOT_RECORDED;
  const portion = historyText(item["size"] ?? item["portion"] ?? item["label"]);
  const quantity = item["qty"] ?? item["quantity"];
  const pour = historyNumber(item["pour_ml"]);
  const parts = [product];
  if (portion) parts.push(portion);
  if (quantity !== null && quantity !== undefined && quantity !== "") {
    parts.push(`× ${historyText(quantity)}`);
  } else if (pour !== null) {
    parts.push(`${historyNumberText(pour)} ml`);
  }
  return parts.join(" · ");
}

export type HistoryProductKind = "bottle" | "keg" | "pack" | "food";

const packFieldLabels: Record<string, string> = {
  name: "product name",
  unit: "packet, box or bundle name",
  sub_unit: "piece name",
  size: "pieces inside",
  cost: "purchase price per full pack",
  full_price: "whole-pack price",
  shot_ml: "single pieces",
  shot_price: "price per piece",
  stock: "stock (total pieces)",
  stock_ml: "stock (total pieces)",
  sold_ml: "sold (total pieces)",
  open: "opening stock (pack equivalents)",
  stock_before: "stock before (total pieces)",
  stock_after: "stock after (total pieces)",
  product_type: "product type",
  low_stock: "low stock threshold",
  opening: "opening (total pieces)",
  added: "added (total pieces)",
  sold: "sold (total pieces)",
  other: "other movement (total pieces)",
  closing: "closing (total pieces)",
};

// These columns belong to bottles, kegs, or food. Pack rows reuse them in the
// shared drinks table, but they are not meaningful pack settings.
const packHiddenFields = new Set([
  "keg",
  "goods",
  "cups",
  "barrels",
  "barrel_ml",
  "divisible",
  "half_price",
  "quarter_price",
  "food_mode",
  "food_unit_cost",
]);

function normalizedHistoryField(field: string): string {
  return field.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

export function historyProductKindFromSnapshot(value: unknown): HistoryProductKind | null {
  const snapshot = historyRecord(value);
  if (Object.keys(snapshot).length === 0) return null;
  const type = historyText(snapshot["product_type"] ?? snapshot["productType"]);
  if (type === "bottle" || type === "keg" || type === "pack" || type === "food") return type;
  if (historyNumber(snapshot["keg"]) === 1) return "keg";
  if (historyNumber(snapshot["goods"]) === 1) return "pack";
  const hasProductShape = [
    "name",
    "product_name",
    "size",
    "unit",
    "sub_unit",
    "stock_ml",
    "full_price",
    "cost",
  ].some((key) => key in snapshot);
  return hasProductShape ? "bottle" : null;
}

export function historyProductKind(event: HistoryEvent): HistoryProductKind | null {
  for (const current of historyEvents(event)) {
    const snapshotKind = historyProductKindFromSnapshot(current.product_snapshot);
    if (snapshotKind) return snapshotKind;
    for (const source of [current.metadata, current.new_value, current.details]) {
      const record = historyRecord(source);
      if (!["product_type", "productType", "goods", "keg"].some((key) => key in record)) {
        continue;
      }
      const kind = historyProductKindFromSnapshot(record);
      if (kind) return kind;
    }
  }
  return null;
}

const fieldLabels: Record<string, string> = {
  name: "name",
  size: "size",
  full_price: "full price",
  half_price: "half price",
  quarter_price: "quarter price",
  shot_ml: "shot size",
  shot_price: "shot price",
  cups: "selling sizes",
  cost: "cost",
  food_unit_cost: "food unit cost",
  stock: "stock",
  stock_ml: "stock (ml)",
  open: "opening stock",
  sold_ml: "sold quantity",
  barrels: "barrel count",
  barrel_ml: "barrel size",
  before: "before",
  after: "after",
  balanceBefore: "customer balance before",
  balanceAfter: "customer balance after",
  balances: "ledger balances",
  cash: "cash",
  mpesa: "M-Pesa",
  account: "account",
  counterAccount: "counter account",
  customer: "customer",
};

export function historyFieldIsRelevant(field: string, kind?: HistoryProductKind | null): boolean {
  return kind !== "pack" || !packHiddenFields.has(normalizedHistoryField(field));
}

export function historyFieldLabel(field: string, kind?: HistoryProductKind | null): string {
  const normalized = normalizedHistoryField(field);
  if (kind === "pack" && packFieldLabels[normalized]) return packFieldLabels[normalized];
  return (
    fieldLabels[field] ??
    field
      .replaceAll("_", " ")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
  );
}

export function historyChangedFields(event: HistoryEvent): string[] {
  const fields = new Set<string>();
  const kind = historyProductKind(event);
  for (const current of historyEvents(event)) {
    if (
      current.event_type === "product_updated" &&
      current.field &&
      historyFieldIsRelevant(current.field, kind)
    ) {
      fields.add(historyFieldLabel(current.field, kind));
    }
    if (current.event_type === "stock_changed") fields.add(historyFieldLabel("stock", kind));
  }
  return [...fields];
}

function actionType(event: HistoryEvent): string {
  const types = new Set(historyEvents(event).map((current) => current.event_type));
  const preferred = [
    "return_sale",
    "sale",
    "restock",
    "product_updated",
    "product_created",
    "product_deleted",
    "shift_opened",
    "shift_closed",
    "stocktake",
    "owner_cash_take",
    "owner_take",
    "debt_charge",
    "debt_add",
    "debt_payment",
    "debt_writeoff",
    "debt_return",
    "money_entry",
    "waste",
    "stock_changed",
    "restock_barrels",
    "set_barrels",
    "set_barrel_ml",
    "tap_barrel",
    "shift_count",
    "shift_locked",
    "shift_unlocked",
    "money_cutover",
    "new_day",
  ];
  return preferred.find((type) => types.has(type)) ?? event.event_type;
}

function amountPhrase(event: HistoryEvent): string {
  const amount = historyNumber(historyAmount(event));
  return amount === null ? NOT_RECORDED : formatKes(Math.abs(amount));
}

function paymentPhrase(event: HistoryEvent): string {
  return historyPayment(event);
}

function notePhrase(event: HistoryEvent): string {
  const note = historyNote(event);
  return note ? ` for ${note}` : "";
}

/** One plain-language sentence, including the recorded person and Nairobi time. */
export function historySentence(event: HistoryEvent): string {
  const actor = historyActor(event);
  const type = actionType(event);
  const product = historyProduct(event) || NOT_RECORDED;
  const amount = amountPhrase(event);
  const payment = paymentPhrase(event);
  const customer = historyCustomer(event);
  const note = historyNote(event);
  const items = historyItemRows(event).map((item) => historyItemLabel(item, event));
  const itemText = items.length ? items.join(", ") : product;
  let body: string;

  switch (type) {
    case "sale":
      body = `sold ${itemText} for ${amount} via ${payment}${customer ? ` to ${customer}` : ""}`;
      break;
    case "return_sale":
      body = `returned ${itemText} for ${amount} via ${payment}${customer ? ` for ${customer}` : ""}`;
      break;
    case "restock":
      body = `restocked ${product}${notePhrase(event)}`;
      break;
    case "product_created":
      body = `added product ${product}`;
      break;
    case "product_updated": {
      const fields = historyChangedFields(event);
      body = `updated ${product}${fields.length ? ` (${fields.join(", ")})` : ""}`;
      break;
    }
    case "product_deleted":
      body = `deleted product ${product}`;
      break;
    case "stock_changed":
      body = `adjusted stock for ${product}${note ? ` (${note})` : ""}`;
      break;
    case "waste":
      body = `recorded waste for ${product}${note ? ` (${note})` : ""}`;
      break;
    case "stocktake":
      body = `completed a stocktake${note ? ` (${note})` : ""}`;
      break;
    case "restock_barrels":
      body = `received sealed barrels for ${product}`;
      break;
    case "set_barrels":
      body = `adjusted barrels for ${product}`;
      break;
    case "set_barrel_ml":
      body = `adjusted barrel size for ${product}`;
      break;
    case "tap_barrel":
      body = `tapped a barrel for ${product}`;
      break;
    case "owner_cash_take":
    case "owner_take":
      body = `took ${amount} cash${note ? ` for ${note}` : ""}`;
      break;
    case "money_sale":
      body = `recorded a money adjustment of ${amount} via ${payment}${customer ? ` for ${customer}` : ""}`;
      break;
    case "debt_charge":
    case "debt_add":
      body = `added ${amount} debt for ${customer || NOT_RECORDED}`;
      break;
    case "debt_payment":
      body = `received ${amount} ${payment} from ${customer || NOT_RECORDED}`;
      break;
    case "debt_writeoff":
      body = `wrote off ${amount} debt for ${customer || NOT_RECORDED}`;
      break;
    case "debt_return":
      body = `reversed ${amount} debt for ${customer || NOT_RECORDED}`;
      break;
    case "money_entry": {
      const data = historyData(event);
      const category = historyText(data["category"] ?? data["money_category"]) || NOT_RECORDED;
      const account = historyPayment(event);
      if (category === "Staff lunch") {
        body = `took ${amount} ${account} for ${note || NOT_RECORDED}`;
      } else if (category === "Transport") {
        body = `spent ${amount} ${account} on transport${note ? ` for ${note}` : ""}`;
      } else if (category === "Other expense") {
        body = `spent ${amount} ${account} on ${note || NOT_RECORDED}`;
      } else if (category === "Cash added") {
        body = `added ${amount} cash`;
      } else if (category === "Moved between cash and M-Pesa") {
        const destination = historyText(data["counter_account"] ?? data["counterAccount"]);
        body = `moved ${amount} from ${account} to ${destination || NOT_RECORDED}`;
      } else if (category === "Owner took") {
        body = `took ${amount} ${account}${note ? ` for ${note}` : ""}`;
      } else {
        body = `recorded ${category} of ${amount} via ${account}${note ? ` for ${note}` : ""}`;
      }
      break;
    }
    case "shift_opened":
      body = `opened a shift${note ? ` (${note})` : ""}`;
      break;
    case "shift_closed":
      body = `closed a shift${note ? ` (${note})` : ""}`;
      break;
    case "shift_count":
      body = `submitted a shift count${note ? ` (${note})` : ""}`;
      break;
    case "shift_locked":
      body = "locked a shift";
      break;
    case "shift_unlocked":
      body = "unlocked a shift";
      break;
    case "money_cutover":
      body = `set the money ledger opening balances${note ? ` (${note})` : ""}`;
      break;
    case "new_day":
      body = "started a new business day";
      break;
    default:
      body = `recorded ${type.replaceAll("_", " ") || NOT_RECORDED}${itemText !== NOT_RECORDED ? ` for ${itemText}` : ""}`;
  }
  const time =
    Number.isFinite(event.occurred_at) && event.occurred_at > 0
      ? formatAuditTime(event.occurred_at)
      : NOT_RECORDED;
  const sentence = actor === NOT_RECORDED ? `${NOT_RECORDED} · ${body}` : `${actor} ${body}`;
  return `${sentence} at ${time}`;
}

export function historyEventDay(event: HistoryEvent): string {
  if (event.group_day) return event.group_day;
  const time = event.shift_open_at ?? event.occurred_at;
  return Number.isFinite(time) && time > 0 ? nairobiDayKey(time) : "";
}

export function historyDayLabel(day: string): string {
  return day ? formatAuditDay(day) : NOT_RECORDED;
}

export function historyTimeLabel(time: number): string {
  return Number.isFinite(time) && time > 0 ? formatAuditTime(time) : NOT_RECORDED;
}

export type HistoryGroup = {
  key: string;
  label: string;
  day: string;
  openAt: number | null;
  events: HistoryEvent[];
};

/** Group by the shift that started the activity, not by each event's sync day. */
export function historyGroups(events: HistoryEvent[], shifts: AuditShift[]): HistoryGroup[] {
  const groups = new Map<string, HistoryGroup>();
  for (const event of events) {
    const shift = event.shift_id
      ? shifts.find((candidate) => candidate.id === event.shift_id)
      : undefined;
    const key = shift?.id
      ? `shift:${shift.id}`
      : event.shift_id
        ? `shift:${event.shift_id}`
        : event.shift_open_at
          ? `shift-time:${event.shift_open_at}`
          : `day:${historyEventDay(event)}`;
    const candidateOpenAt = shift?.openAt ?? event.shift_open_at ?? null;
    const openAt =
      candidateOpenAt !== null && Number.isFinite(candidateOpenAt) && candidateOpenAt > 0
        ? candidateOpenAt
        : null;
    const day = openAt !== null ? nairobiDayKey(openAt) : historyEventDay(event);
    const existing = groups.get(key);
    if (existing) {
      existing.events.push(event);
      if (openAt !== null && (existing.openAt === null || openAt > existing.openAt)) {
        existing.openAt = openAt;
      }
    } else {
      groups.set(key, {
        key,
        label: shift?.userName || event.shift_user_name || "Day activity",
        day,
        openAt,
        events: [event],
      });
    }
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      events: [...group.events].sort(
        (a, b) => b.occurred_at - a.occurred_at || String(a.id).localeCompare(String(b.id)),
      ),
    }))
    .sort((a, b) => {
      const aTime = a.openAt ?? Math.max(...a.events.map((event) => event.occurred_at));
      const bTime = b.openAt ?? Math.max(...b.events.map((event) => event.occurred_at));
      return bTime - aTime || a.label.localeCompare(b.label);
    });
}

export function historyGroupTitle(group: HistoryGroup): string {
  const date = historyDayLabel(group.day);
  if (group.openAt !== null) {
    return `${group.label} · ${date} at ${historyTimeLabel(group.openAt)}`;
  }
  return `${group.label} · ${date}`;
}

function csvCell(value: unknown): string {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

function historyShiftLabel(event: HistoryEvent, shifts: AuditShift[]): string {
  if (!event.shift_id) return NOT_RECORDED;
  const shift = shifts.find((candidate) => candidate.id === event.shift_id);
  return shift?.userName || historyText(event.shift_user_name) || NOT_RECORDED;
}

export function historyEventsToCsv(events: HistoryEvent[], shifts: AuditShift[] = []): string {
  const header = [
    "Date (Nairobi)",
    "Time (Nairobi)",
    "Action",
    "Person",
    "Role",
    "Shift",
    "Reason / note",
  ];
  const rows = events.map((event) => {
    const day = historyEventDay(event);
    const occurredAt = historyNumber(event.occurred_at);
    return [
      day ? formatAuditDay(day) : NOT_RECORDED,
      occurredAt !== null && occurredAt > 0 ? formatAuditTime(occurredAt) : NOT_RECORDED,
      historySentence(event),
      historyActor(event),
      historyRole(event),
      historyShiftLabel(event, shifts),
      historyNote(event) || NOT_RECORDED,
    ];
  });
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
}
