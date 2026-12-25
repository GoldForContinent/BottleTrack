export type ShiftPrivacyRow = {
  user_id: string;
  close_counts?: unknown;
};

export type HandoverPrivacyRow = {
  id?: string;
  bar_id?: string;
  user_id?: string | null;
  user_name?: string | null;
  open_at?: number;
  close_at?: number | null;
  close_counts?: unknown;
  close_cash?: number | null;
  close_mpesa?: number | null;
  close_deni?: number | null;
};

export type ChangePrivacyRow = {
  type: string;
  uid: string;
  payload: unknown;
};

/** Remove owner-only expectations and variance figures from a JSON object. */
export function sanitizeAuditFields<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key]) =>
        !key.startsWith("expected_") && (!key.startsWith("variance_") || key === "variance_note"),
    ),
  ) as T;
}

/**
 * The legacy shifts table allowed every bar member to read every row. Filter
 * that fallback to the caller's own rows before applying the same audit-field
 * sanitization used by get_bar_shifts after migration 013.
 */
export function visibleShiftRows<T extends ShiftPrivacyRow>(
  rows: T[],
  userId: string,
  isOwner: boolean,
): T[] {
  return (isOwner ? rows : rows.filter((row) => row.user_id === userId)).map((row) =>
    isOwner ? row : { ...row, close_counts: sanitizeAuditFields(row.close_counts ?? {}) },
  );
}

/**
 * Counted closing balances are intentionally shared for the next operator's
 * carry-over. Everything else in a legacy row is whitelisted, and another
 * operator's user ID and expected/variance audit fields are not exposed.
 */
export function visibleHandover<T extends HandoverPrivacyRow>(
  row: T | null | undefined,
  isOwner: boolean,
): T | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  if (isOwner) return row;
  const visible: Record<string, unknown> = {};
  for (const key of [
    "id",
    "bar_id",
    "user_name",
    "open_at",
    "close_at",
    "close_counts",
    "close_cash",
    "close_mpesa",
    "close_deni",
  ] as const) {
    if (key in row) visible[key] = row[key];
  }
  visible["close_counts"] = sanitizeAuditFields(row.close_counts ?? {});
  return visible as T;
}

export function latestClosedRow<T extends { close_at: number | null }>(rows: T[]): T | null {
  let latest: T | null = null;
  for (const row of rows) {
    if (row.close_at === null) continue;
    if (!latest || (latest.close_at ?? 0) < row.close_at) latest = row;
  }
  return latest;
}

/**
 * Staff activity must not become a side channel for another operator's shift
 * count or money payload. Keep the event and its non-financial identifiers,
 * but remove the sensitive payload for other operators.
 */
export function visibleChangeForStaff<T extends ChangePrivacyRow>(change: T, userId: string): T {
  if (change.uid === userId) {
    return { ...change, payload: sanitizeAuditFields(change.payload) };
  }
  const payload = change.payload;
  const object =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  if (change.type === "shift_count") {
    return {
      ...change,
      payload: {
        ...(typeof object["shift_id"] === "string" ? { shift_id: object["shift_id"] } : {}),
        ...(typeof object["revision"] === "number" ? { revision: object["revision"] } : {}),
      },
    };
  }
  if (change.type === "set_shift") {
    return {
      ...change,
      payload: {
        ...(typeof object["action"] === "string" ? { action: object["action"] } : {}),
        ...(typeof object["id"] === "string" ? { id: object["id"] } : {}),
      },
    };
  }
  if (
    ["money_entry", "owner_cash_take", "debt_add", "debt_payment", "debt_writeoff"].includes(
      change.type,
    )
  ) {
    return { ...change, payload: {} };
  }
  return { ...change, payload: sanitizeAuditFields(payload) };
}
