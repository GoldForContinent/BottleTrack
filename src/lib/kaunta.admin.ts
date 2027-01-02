import { normalizeMpesaPhone, type SubscriptionStatus } from "@/lib/kaunta.rules";

export const ADMIN_TIME_ZONE = "Africa/Nairobi";
export const ADMIN_DAY_MS = 86_400_000;

export type AdminTab = "today" | "bars" | "business";
export type AdminBarFilter = "all" | "trial" | "paying" | "late" | "quiet";
export type AdminMessageAudience = "all" | "trial" | "late" | "quiet" | "one";

export type AdminBar = {
  id: string;
  name: string;
  slug: string;
  join_code: string;
  created_at: number;
  owner_name: string;
  owner_phone: string | null;
  owner_email: string | null;
  normalized_phone: string | null;
  status: SubscriptionStatus;
  access_end: number;
  days_left: number;
  last_sale_at: number | null;
  days_active_7: number;
  total_paid: number;
  product_count: number;
  staff_count: number;
  first_shift_at: number | null;
  first_sale_at: number | null;
  has_ever_sale: boolean;
  not_set_up: boolean;
  is_quiet: boolean;
  next_follow_up_at: number | null;
};

export type AdminTask = {
  task_key: string;
  bar_id: string;
  condition_key: string;
  kind: string;
  task_label: string;
  reason: string;
  urgency: number;
  due_at: number | null;
  payment_id: string | null;
  amount: number | null;
  status: string | null;
  bar_name: string;
  owner_name: string;
  owner_phone: string | null;
  normalized_phone: string | null;
};

export type AdminPayment = {
  id: string;
  bar_id: string;
  bar_name?: string;
  amount: number;
  status: string;
  verified_by: string | null;
  package_id: string | null;
  package_days: number | null;
  mpesa_ref: string | null;
  checkout_id: string | null;
  created_at: number;
  reviewed_at?: number | null;
  rejection_reason?: string | null;
  phone?: string | null;
  owner_phone?: string | null;
  period_start?: number | null;
  period_end?: number | null;
};

export type AdminRecentlyDone = {
  id: number;
  task_key: string;
  condition_key: string;
  bar_id: string;
  task_label: string;
  reason: string;
  note: string;
  dismissed_at: number;
  bar_name: string;
  owner_name: string;
  owner_phone: string | null;
  normalized_phone: string | null;
};

export type AdminConsoleData = {
  generated_at: number;
  timezone: string;
  bars: AdminBar[];
  tasks: AdminTask[];
  payments: AdminPayment[];
  recently_done: AdminRecentlyDone[];
  packages: Array<{ id: string; days: number; amount_ksh: number; label: string }>;
};

export type AdminNote = {
  id: string;
  bar_id: string;
  body: string;
  author_id: string;
  author_name: string;
  created_at: number;
};

export type AdminFollowUp = {
  id: string;
  bar_id: string;
  due_at: number;
  note: string;
  created_by: string;
  created_at: number;
};

export type AdminAuditEntry = {
  id: number;
  actor_id: string;
  actor_name: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  bar_id: string | null;
  reason: string;
  metadata: Record<string, unknown>;
  created_at: number;
};

export type AdminBarDetail = {
  bar: AdminBar | null;
  tasks: AdminTask[];
  payments: AdminPayment[];
  notes: AdminNote[];
  follow_ups: AdminFollowUp[];
  audit: AdminAuditEntry[];
};

export type AdminMessagePreview = {
  bars: AdminBar[];
  recipient_count: number;
  missing_phones: number;
};

export function formatAdminDate(value: number | null | undefined, withTime = true): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "Not recorded";
  return new Intl.DateTimeFormat("en-KE", {
    timeZone: ADMIN_TIME_ZONE,
    day: "2-digit",
    month: "short",
    year: "numeric",
    ...(withTime
      ? { hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short" as const }
      : {}),
  }).format(new Date(value));
}

export function adminStatusLabel(status: SubscriptionStatus | string): string {
  const labels: Record<string, string> = {
    active: "Paying",
    trial: "Trial",
    grace: "Grace",
    owner_locked: "Owner locked",
    shifts_blocked: "Shifts blocked",
    suspended: "Suspended",
  };
  return labels[status] ?? status;
}

export function adminPhoneLabel(phone: string | null | undefined): string {
  if (!phone?.trim()) return "Phone missing";
  return normalizeMpesaPhone(phone) ? phone : `${phone} (invalid)`;
}

export function adminCallUrl(phone: string | null | undefined): string | null {
  const normalized = normalizeMpesaPhone(phone ?? "");
  return normalized ? `tel:+${normalized}` : null;
}

export function adminWhatsappUrl(phone: string | null | undefined, message: string): string | null {
  const normalized = normalizeMpesaPhone(phone ?? "");
  if (!normalized) return null;
  return `https://wa.me/${normalized}?text=${encodeURIComponent(message)}`;
}

export function adminTaskContactMessage(task: Pick<AdminTask, "bar_name" | "reason">): string {
  return `Hello ${task.bar_name}, this is MyKaunta support. ${task.reason}`;
}

export function filterAdminBars(
  bars: AdminBar[],
  filter: AdminBarFilter,
  search: string,
): AdminBar[] {
  const needle = search.trim().toLowerCase();
  return bars.filter((bar) => {
    if (filter === "trial" && bar.status !== "trial") return false;
    if (filter === "paying" && bar.status !== "active") return false;
    if (filter === "late" && !["grace", "owner_locked", "shifts_blocked"].includes(bar.status))
      return false;
    // Never-sold bars are Not set up, never Quiet.
    if (filter === "quiet" && !bar.is_quiet) return false;
    if (!needle) return true;
    return [
      bar.name,
      bar.slug,
      bar.join_code,
      bar.owner_name,
      bar.owner_phone,
      bar.normalized_phone,
    ]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(needle));
  });
}

export function adminDaysLeftLabel(
  bar: Pick<AdminBar, "access_end" | "days_left" | "status">,
): string {
  if (bar.status === "suspended" && bar.access_end <= 0) return "No active period";
  if (bar.access_end <= 0 || bar.days_left <= 0) return "Expired / no days left";
  return `${bar.days_left} day${bar.days_left === 1 ? "" : "s"} left`;
}
