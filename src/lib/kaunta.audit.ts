import type { Json } from "@/integrations/supabase/types";

export const NAIROBI_OFFSET_MS = 3 * 60 * 60 * 1000;

export type AuditCategory = "sales" | "money" | "stock" | "shifts" | "product";
export type AuditNumeric = number | string | null;

export type AuditEvent = {
  id: number;
  event_type: string;
  category: AuditCategory;
  product_id: string | null;
  product_name: string;
  field: string;
  stock_before: AuditNumeric;
  stock_after: AuditNumeric;
  quantity_delta: AuditNumeric;
  quantity_label: string;
  amount: AuditNumeric;
  reason: string;
  actor_id?: string | undefined;
  actor_name: string;
  actor_role: string;
  occurred_at: number;
  created_at: number;
  shift_id: string | null;
  shift_open_at?: number | null | undefined;
  shift_user_name?: string | undefined;
  operation_id?: string | null | undefined;
  source_table: string;
  source_id: string;
  product_snapshot?: Json | undefined;
  old_value?: Json | undefined;
  new_value?: Json | undefined;
  metadata?: Json | undefined;
};

export type AuditDay = { date: string; salesTotal: number | string };
export type AuditStaff = { id: string; name: string; role: string };
export type AuditProduct = { id: string; name: string };
export type AuditNote = {
  id: number;
  noteDate: string;
  note: string;
  authorId: string;
  authorName: string;
  authorRole: string;
  createdAt: number;
};
export type AuditShift = {
  id: string;
  barId: string;
  userId?: string | null | undefined;
  userName: string;
  openAt: number;
  closeAt: number | null;
  openFloat?: number | null | undefined;
  openCash?: number | null | undefined;
  openMpesa?: number | null | undefined;
  openDebt?: number | null | undefined;
  openCountedAt?: number | null | undefined;
  openReason?: string | undefined;
  countRevision?: number | undefined;
  closeCash?: number | null | undefined;
  closeMpesa?: number | null | undefined;
  closeDeni?: number | null | undefined;
  closeCounts?: Record<string, Json> | undefined;
  status?: string | undefined;
  salesTotal?: number | string | undefined;
};

export type AuditHistoryResult = {
  events: AuditEvent[];
  total: number;
  page: number;
  pageSize: number;
  trackingStartedAt: number | null;
  days: AuditDay[];
  shifts: AuditShift[];
  staff: AuditStaff[];
  products: AuditProduct[];
  shift: AuditShift | null;
  notes: AuditNote[];
};

export type AuditHistoryFilters = {
  from?: number | undefined;
  until?: number | undefined;
  shiftId?: string | undefined;
  category?: string | undefined;
  staffId?: string | undefined;
  productId?: string | undefined;
  search?: string | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
};

export function auditNumber(value: AuditNumeric | undefined): number {
  if (value === null || value === undefined || value === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Kenya is UTC+03:00 year-round; using the offset avoids the viewer's zone. */
export function nairobiDayKey(time: number): string {
  if (!Number.isFinite(time)) return "";
  return new Date(time + NAIROBI_OFFSET_MS).toISOString().slice(0, 10);
}

export function nairobiToday(): string {
  return nairobiDayKey(Date.now());
}

export function nairobiDayBounds(day: string): { from: number; until: number } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const from = Date.parse(`${day}T00:00:00+03:00`);
  if (!Number.isFinite(from) || nairobiDayKey(from) !== day) return null;
  return { from, until: from + 86_400_000 };
}

export function nairobiIso(time: number): string {
  if (!Number.isFinite(time)) return "";
  return `${new Date(time + NAIROBI_OFFSET_MS).toISOString().slice(0, 19)}+03:00`;
}

export function formatAuditTime(time: number): string {
  return new Intl.DateTimeFormat("en-KE", {
    timeZone: "Africa/Nairobi",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(time));
}

export function formatAuditDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) return day;
  return new Intl.DateTimeFormat("en-KE", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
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
  open: "opening stock",
  sold_ml: "sold quantity",
  barrels: "barrel count",
  barrel_ml: "barrel size",
};

export function auditEventLabel(event: Pick<AuditEvent, "event_type" | "field">): string {
  switch (event.event_type) {
    case "product_created":
      return "Product created";
    case "product_updated":
      return `Product updated${event.field ? ` · ${fieldLabels[event.field] ?? event.field.replaceAll("_", " ")}` : ""}`;
    case "product_deleted":
      return "Product removed";
    case "sale":
      return "Sale";
    case "return_sale":
      return "Sale returned";
    case "owner_take":
    case "owner_cash_take":
      return "Owner cash take";
    case "restock":
      return "Stock received";
    case "restock_barrels":
      return "Barrels received";
    case "waste":
      return "Stock loss";
    case "stock_changed":
      return "Stock adjusted";
    case "stocktake":
      return "Stocktake";
    case "set_barrels":
      return "Barrel count adjusted";
    case "set_barrel_ml":
      return "Barrel size adjusted";
    case "tap_barrel":
      return "Barrel tapped";
    case "shift_opened":
      return "Shift opened";
    case "shift_closed":
      return "Shift closed";
    case "shift_count":
      return "Shift count";
    case "shift_locked":
      return "Shift locked";
    case "shift_unlocked":
      return "Shift unlocked";
    case "money_cutover":
      return "Ledger cutover";
    case "new_day":
      return "New business day";
    case "money_entry":
      return "Money movement";
    case "debt_add":
    case "debt_charge":
      return "Debt added";
    case "debt_payment":
      return "Debt payment";
    case "debt_writeoff":
      return "Debt written off";
    default:
      return event.event_type.replaceAll("_", " ");
  }
}

export function auditEventDetail(event: AuditEvent): string {
  const parts: string[] = [];
  if (event.product_name && event.product_name !== "Product") parts.push(event.product_name);
  if (event.quantity_label) parts.push(event.quantity_label);
  if (event.amount !== null && event.amount !== undefined && event.amount !== "") {
    parts.push(`KES ${auditNumber(event.amount).toLocaleString("en-KE")}`);
  }
  if (event.reason) parts.push(event.reason);
  return parts.join(" · ");
}

function csvCell(value: unknown): string {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

/** Exact numeric columns are intentional: formatted labels are for people only. */
export function auditEventsToCsv(events: AuditEvent[]): string {
  const header = [
    "Occurred at (Nairobi)",
    "Created at (Nairobi)",
    "Event",
    "Category",
    "Product",
    "Field",
    "Quantity change",
    "Quantity label",
    "Stock before",
    "Stock after",
    "Amount (KES)",
    "Reason",
    "Actor",
    "Role",
    "Shift",
    "Operation ID",
    "Source",
  ];
  const rows = events.map((event) => [
    nairobiIso(event.occurred_at),
    nairobiIso(event.created_at),
    auditEventLabel(event),
    event.category,
    event.product_name,
    event.field,
    event.quantity_delta ?? "",
    event.quantity_label,
    event.stock_before ?? "",
    event.stock_after ?? "",
    event.amount ?? "",
    event.reason,
    event.actor_name,
    event.actor_role,
    event.shift_id ?? "",
    event.operation_id ?? "",
    [event.source_table, event.source_id].filter(Boolean).join(":"),
  ]);
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
}
