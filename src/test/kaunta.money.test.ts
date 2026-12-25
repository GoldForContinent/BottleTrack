// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const OWNER_A = "00000000-0000-0000-0000-000000000001";
const STAFF_A = "00000000-0000-0000-0000-000000000002";
const OWNER_B = "00000000-0000-0000-0000-000000000003";
const CUTOVER = 1_700_000_000_000;
const DAY = 86_400_000;

const FIXTURE_SQL = `
CREATE TABLE public.bars (id text PRIMARY KEY);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, bar_id text, full_name text NOT NULL DEFAULT '');
CREATE TABLE public.user_roles (user_id uuid PRIMARY KEY, role text NOT NULL);
CREATE TABLE public.shifts (
  id text PRIMARY KEY,
  bar_id text NOT NULL,
  user_id text NOT NULL DEFAULT '',
  user_name text NOT NULL DEFAULT '',
  open_at bigint NOT NULL,
  close_at bigint,
  close_counts jsonb,
  close_cash bigint,
  close_mpesa bigint,
  close_deni bigint,
  open_float bigint NOT NULL DEFAULT 0
);
CREATE TABLE public.sales (
  id bigint PRIMARY KEY,
  bar_id text,
  t bigint,
  price integer,
  pay text
);
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('test.auth_uid', true), '')::uuid
$$;
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = auth.uid() AND role = 'admin')
$$;
CREATE FUNCTION public.can_access_bar(_bar_id text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp AS $$
  SELECT public.is_admin() OR EXISTS (
    SELECT 1 FROM public.profiles p JOIN public.user_roles r ON r.user_id = p.id
    WHERE p.id = auth.uid() AND p.bar_id = _bar_id AND r.role IN ('owner', 'staff')
  )
$$;
CREATE FUNCTION public.is_bar_owner(_bar_id text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp AS $$
  SELECT public.is_admin() OR EXISTS (
    SELECT 1 FROM public.profiles p JOIN public.user_roles r ON r.user_id = p.id
    WHERE p.id = auth.uid() AND p.bar_id = _bar_id AND r.role = 'owner'
  )
$$;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE ROLE anon;
INSERT INTO public.bars VALUES ('bar-a'), ('bar-b');
INSERT INTO public.profiles (id, bar_id, full_name) VALUES
  ('00000000-0000-0000-0000-000000000001', 'bar-a', 'Owner A'),
  ('00000000-0000-0000-0000-000000000002', 'bar-a', 'Staff A'),
  ('00000000-0000-0000-0000-000000000003', 'bar-b', 'Owner B');
INSERT INTO public.user_roles VALUES
  ('00000000-0000-0000-0000-000000000001', 'owner'),
  ('00000000-0000-0000-0000-000000000002', 'staff'),
  ('00000000-0000-0000-0000-000000000003', 'owner');
-- This old row must survive cutover without becoming a balance entry.
INSERT INTO public.sales VALUES (1, 'bar-a', 1, 500, 'cash');
`;

const MIGRATION_SQL = readFileSync(
  fileURLToPath(new URL("../../sql-migrations/012_money_ledger.sql", import.meta.url)),
  "utf8",
);

let sourceSequence = 0;

async function withDatabase(run: (db: PGlite) => Promise<void>) {
  const db = new PGlite();
  try {
    await db.exec(FIXTURE_SQL);
    await db.exec(MIGRATION_SQL);
    await run(db);
  } finally {
    await db.close();
  }
}

async function asUser<T>(db: PGlite, userId: string, run: () => Promise<T>): Promise<T> {
  await db.exec("SET ROLE authenticated");
  try {
    await db.query("SELECT set_config('test.auth_uid', $1, false)", [userId]);
    return await run();
  } finally {
    await db.exec("RESET ROLE");
  }
}

async function seedCutover(db: PGlite, barId = "bar-a", cash = 1_000, mpesa = 0, at = CUTOVER) {
  await db.query(
    `INSERT INTO public.bar_money_cutover
      (bar_id, cutover_at, cash_opening, mpesa_opening, counted_by, note)
     VALUES ($1, $2, $3, $4, $5, 'counted')`,
    [barId, at, cash, mpesa, OWNER_A],
  );
}

async function seedShift(
  db: PGlite,
  id: string,
  barId: string,
  openAt: number,
  closeAt: number | null,
  userId = STAFF_A,
) {
  await db.query(
    `INSERT INTO public.shifts (id, bar_id, user_id, user_name, open_at, close_at)
     VALUES ($1, $2, $3, 'Staff A', $4, $5)`,
    [id, barId, userId, openAt, closeAt],
  );
}

type EntryInput = {
  bar_id?: string;
  account?: "cash" | "mpesa";
  counter_account?: "cash" | "mpesa" | null;
  amount: number;
  category: string;
  occurred_at?: number;
  source_type?: string;
  source_id?: string;
  note?: string;
  reason?: string;
  user_id?: string;
  user_name?: string;
  shift_id?: string | null;
  synced_at?: number | null;
  operation_id?: string | null;
  reverses_id?: number | null;
  owner_flagged?: boolean;
};

async function appendEntry(db: PGlite, entry: EntryInput): Promise<number> {
  sourceSequence += 1;
  const values = [
    entry.bar_id ?? "bar-a",
    entry.account ?? "cash",
    entry.amount,
    entry.category,
    entry.occurred_at ?? CUTOVER + 1_000,
    entry.source_type ?? "test",
    entry.source_id ?? `source-${sourceSequence}`,
    entry.counter_account ?? null,
    entry.note ?? "",
    entry.reason ?? "",
    entry.user_id ?? OWNER_A,
    entry.user_name ?? "Owner A",
    entry.shift_id ?? null,
    entry.synced_at ?? null,
    entry.operation_id ?? null,
    entry.reverses_id ?? null,
    entry.owner_flagged ?? false,
  ];
  const placeholders = values.map((_, index) => `$${index + 1}`).join(", ");
  const result = await db.query<{ id: number }>(
    `SELECT public.append_money_entry(${placeholders}) AS id`,
    values,
  );
  return Number(result.rows[0]?.id);
}

async function getStatement(
  db: PGlite,
  barId = "bar-a",
  from = CUTOVER,
  until = CUTOVER + 10_000_000,
  userId = OWNER_A,
) {
  return asUser(db, userId, async () => {
    const result = await db.query<{ statement: unknown }>(
      "SELECT public.get_money_statement($1, $2, $3) AS statement",
      [barId, from, until],
    );
    const value = result.rows[0]?.statement;
    return typeof value === "string" ? JSON.parse(value) : value;
  });
}

describe("money ledger phase 1", () => {
  it("preserves old history without backfilling balances", async () => {
    await withDatabase(async (db) => {
      const oldSales = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.sales",
      );
      const entries = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.money_entries",
      );
      const cutovers = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.bar_money_cutover",
      );
      expect(oldSales.rows[0]?.count).toBe(1);
      expect(entries.rows[0]?.count).toBe(0);
      expect(cutovers.rows[0]?.count).toBe(0);
    });
  }, 30_000);

  it("lets only the owner set the bar cutover once", async () => {
    await withDatabase(async (db) => {
      const result = await asUser(db, OWNER_A, async () => {
        const response = await db.query<{
          result: { ok: boolean; cash_opening: number };
        }>("SELECT public.set_money_cutover($1, $2, $3, $4) AS result", [
          CUTOVER,
          1_000,
          250,
          "opening count",
        ]);
        return response.rows[0]?.result;
      });
      expect(result?.ok).toBe(true);
      expect(result?.cash_opening).toBe(1_000);

      await expect(
        asUser(db, STAFF_A, () =>
          db.query("SELECT public.set_money_cutover($1, $2, $3)", [CUTOVER, 1, 1]),
        ),
      ).rejects.toThrow("Owner access is required");
      await expect(
        asUser(db, OWNER_A, () =>
          db.query("SELECT public.set_money_cutover($1, $2, $3)", [CUTOVER, 1, 1]),
        ),
      ).rejects.toThrow("already been set");
    });
  }, 30_000);

  it("matches the 2,560 drawer example and a 60 shortage", async () => {
    await withDatabase(async (db) => {
      await seedCutover(db);
      const entries: EntryInput[] = [
        { amount: 4_200, category: "Sales", source_id: "cash-sales" },
        { amount: 300, category: "Debt paid", source_id: "debt-paid" },
        { amount: -140, category: "Refunds", source_id: "refund" },
        { amount: -1_500, category: "Stock bought", source_id: "stock" },
        { amount: -1_000, category: "Owner took", source_id: "owner" },
        { amount: -200, category: "Staff lunch", source_id: "lunch" },
        { amount: -100, category: "Transport", source_id: "transport" },
        {
          account: "mpesa",
          amount: 3_100,
          category: "Sales",
          source_id: "mpesa-sales",
        },
      ];
      for (const entry of entries) await appendEntry(db, entry);

      const beforeCount = await getStatement(db);
      expect(beforeCount.cash.opening).toBe(1_000);
      expect(beforeCount.cash.in).toBe(4_500);
      expect(beforeCount.cash.out).toBe(-2_940);
      expect(beforeCount.cash.balance).toBe(2_560);
      expect(beforeCount.mpesa.in).toBe(3_100);
      expect(beforeCount.mpesa.out).toBe(0);
      expect(beforeCount.mpesa.balance).toBe(3_100);
      expect(2_500 - beforeCount.cash.balance).toBe(-60);

      await appendEntry(db, {
        amount: -60,
        category: "Shortage",
        reason: "counted drawer",
        source_id: "shortage-count",
      });
      const afterCount = await getStatement(db);
      expect(afterCount.cash.balance).toBe(2_500);
      expect(afterCount.cash.categories.Shortage.out).toBe(-60);
    });
  }, 30_000);

  it("covers the remaining categories and balanced transfers", async () => {
    await withDatabase(async (db) => {
      await seedCutover(db, "bar-a", 1_000, 1_000);
      await appendEntry(db, { amount: 500, category: "Cash added", source_id: "added" });
      await appendEntry(db, {
        amount: -100,
        category: "Other expense",
        note: "repair",
        source_id: "other",
      });
      await appendEntry(db, {
        account: "mpesa",
        amount: -50,
        category: "M-Pesa charges",
        source_id: "fee",
      });
      await appendEntry(db, {
        amount: -200,
        category: "Moved between cash and M-Pesa",
        counter_account: "mpesa",
        source_id: "transfer",
      });
      await appendEntry(db, {
        account: "mpesa",
        amount: 25,
        category: "Surplus",
        reason: "counted over",
        source_id: "surplus",
      });

      const statement = await getStatement(db);
      expect(statement.cash.balance).toBe(1_200);
      expect(statement.mpesa.balance).toBe(1_175);
      expect(statement.cash.categories["Cash added"].net).toBe(500);
      expect(statement.cash.categories["Other expense"].out).toBe(-100);
      expect(statement.cash.categories["Moved between cash and M-Pesa"].out).toBe(-200);
      expect(statement.mpesa.categories["Moved between cash and M-Pesa"].in).toBe(200);
      expect(statement.mpesa.categories["M-Pesa charges"].out).toBe(-50);
      expect(statement.mpesa.categories.Surplus.in).toBe(25);
    });
  }, 30_000);

  it("nets a reversing entry and prevents a second reversal", async () => {
    await withDatabase(async (db) => {
      await seedCutover(db);
      const original = await appendEntry(db, {
        amount: 500,
        category: "Sales",
        source_id: "sale-original",
        operation_id: "sale-operation",
      });
      await appendEntry(db, {
        amount: -500,
        category: "Sales",
        reason: "correct sale",
        source_id: "sale-reversal",
        operation_id: "sale-reversal-operation",
        reverses_id: original,
      });
      const statement = await getStatement(db);
      expect(statement.cash.balance).toBe(1_000);
      expect(statement.cash.categories.Sales.net).toBe(0);
      expect(statement.cash.entries).toHaveLength(2);

      await expect(
        appendEntry(db, {
          amount: -500,
          category: "Sales",
          reason: "second correction",
          source_id: "sale-reversal-2",
          reverses_id: original,
        }),
      ).rejects.toThrow("already been reversed");
    });
  }, 30_000);

  it("keeps offline time and shift across midnight and flags late sync", async () => {
    await withDatabase(async (db) => {
      const midnight = Date.UTC(2026, 0, 2, 0, 0, 0);
      const cutover = midnight - 2 * DAY;
      const open = midnight - 4 * 3_600_000;
      const close = midnight + 3_600_000;
      await seedCutover(db, "bar-a", 1_000, 0, cutover);
      await seedShift(db, "shift-midnight", "bar-a", open, close);
      const id = await appendEntry(db, {
        amount: 200,
        category: "Sales",
        occurred_at: midnight - 2 * 3_600_000,
        synced_at: midnight + 2 * 3_600_000,
        shift_id: "shift-midnight",
        source_type: "sale",
        source_id: "offline-sale",
        operation_id: "offline-operation",
        user_id: STAFF_A,
        user_name: "Staff A",
      });
      const row = await db.query("SELECT * FROM public.money_entries WHERE id = $1", [id]);
      expect(row.rows[0]).toMatchObject({
        occurred_at: midnight - 2 * 3_600_000,
        synced_at: midnight + 2 * 3_600_000,
        shift_id: "shift-midnight",
        owner_flagged: true,
      });
      const statement = await getStatement(db, "bar-a", open, close + 1);
      expect(statement.cash.entries[0]).toMatchObject({
        id,
        effect: 200,
        owner_flagged: true,
        shift_id: "shift-midnight",
      });
    });
  }, 30_000);

  it("rejects pre-cutover entries and shifts from another bar", async () => {
    await withDatabase(async (db) => {
      await seedCutover(db);
      await seedShift(db, "shift-b", "bar-b", CUTOVER, null, OWNER_B);
      await expect(
        appendEntry(db, {
          amount: 100,
          category: "Sales",
          occurred_at: CUTOVER - 1,
          source_id: "too-old",
        }),
      ).rejects.toThrow("predates the ledger cutover");
      await expect(
        appendEntry(db, {
          amount: 100,
          category: "Sales",
          shift_id: "shift-b",
          source_id: "wrong-bar-shift",
        }),
      ).rejects.toThrow("Shift does not belong to this bar");
    });
  }, 30_000);

  it("enforces bar isolation and blocks direct client writes", async () => {
    await withDatabase(async (db) => {
      await seedCutover(db, "bar-a", 1_000, 0);
      await seedCutover(db, "bar-b", 5_000, 0);
      await appendEntry(db, { amount: 100, category: "Sales", source_id: "a-entry" });
      await appendEntry(db, {
        bar_id: "bar-b",
        amount: 900,
        category: "Sales",
        source_id: "b-entry",
        user_id: OWNER_B,
      });
      await appendEntry(db, {
        amount: -50,
        category: "Staff lunch",
        source_id: "staff-entry",
        user_id: STAFF_A,
      });

      const ownerRows = await asUser(db, OWNER_A, () =>
        db.query<{ bar_id: string }>("SELECT bar_id FROM public.money_entries ORDER BY id"),
      );
      expect(ownerRows.rows.map((row) => row.bar_id)).toEqual(["bar-a", "bar-a"]);
      const staffRows = await asUser(db, STAFF_A, () =>
        db.query<{ bar_id: string; user_id: string }>(
          "SELECT bar_id, user_id FROM public.money_entries",
        ),
      );
      expect(staffRows.rows).toHaveLength(1);
      expect(staffRows.rows[0]).toMatchObject({ bar_id: "bar-a", user_id: STAFF_A });
      await expect(getStatement(db, "bar-b", CUTOVER, CUTOVER + 1000, OWNER_A)).rejects.toThrow(
        "Owner access is required",
      );
      await expect(
        asUser(db, OWNER_A, () =>
          db.query(
            `INSERT INTO public.money_entries
              (bar_id, account, amount, category, source_type, source_id, occurred_at)
             VALUES ('bar-b', 'cash', 1, 'Sales', 'bad', 'bad', $1)`,
            [CUTOVER + 1],
          ),
        ),
      ).rejects.toThrow("permission denied");
    });
  }, 30_000);

  it("returns the original entry on retry and never duplicates money", async () => {
    await withDatabase(async (db) => {
      await seedCutover(db);
      const input: EntryInput = {
        amount: 300,
        category: "Debt paid",
        source_id: "retry-source",
        operation_id: "retry-operation",
      };
      const first = await appendEntry(db, input);
      const second = await appendEntry(db, input);
      expect(second).toBe(first);
      const count = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.money_entries",
      );
      expect(count.rows[0]?.count).toBe(1);
      const statement = await getStatement(db);
      expect(statement.cash.balance).toBe(1_300);
      await expect(appendEntry(db, { ...input, amount: 301 })).rejects.toThrow("different entry");
    });
  }, 30_000);
});
