// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const OWNER = "00000000-0000-0000-0000-000000000001";
const STAFF = "00000000-0000-0000-0000-000000000002";
const OWNER_B = "00000000-0000-0000-0000-000000000003";
const STAFF_B = "00000000-0000-0000-0000-000000000004";
const FIXTURE = readFileSync(
  fileURLToPath(new URL("./phase2.fixture.sql", import.meta.url)),
  "utf8",
);
const MIGRATION_1 = readFileSync(
  fileURLToPath(new URL("../../sql-migrations/012_money_ledger.sql", import.meta.url)),
  "utf8",
);
const MIGRATION_2 = readFileSync(
  fileURLToPath(new URL("../../sql-migrations/013_money_phase2.sql", import.meta.url)),
  "utf8",
);
const MIGRATION_3 = readFileSync(
  fileURLToPath(new URL("../../sql-migrations/033_legacy_opening_mpesa.sql", import.meta.url)),
  "utf8",
);

async function withDatabase(run: (db: PGlite) => Promise<void>) {
  const db = new PGlite();
  try {
    await db.exec(FIXTURE);
    await db.exec(MIGRATION_1);
    await db.exec(MIGRATION_2);
    await run(db);
  } finally {
    await db.close();
  }
}

async function withLegacyOpeningDatabase(run: (db: PGlite) => Promise<void>) {
  const db = new PGlite();
  try {
    await db.exec(FIXTURE);
    // The production schema generates shift IDs; the compact fixture does not.
    await db.exec("ALTER TABLE public.shifts ALTER COLUMN id SET DEFAULT gen_random_uuid()::text");
    await db.exec(MIGRATION_1);
    await db.exec(MIGRATION_2);
    await db.exec(MIGRATION_3);
    await run(db);
  } finally {
    await db.close();
  }
}

async function asUser<T>(db: PGlite, userId: string, run: () => Promise<T>): Promise<T> {
  await db.exec("SET ROLE authenticated");
  await db.query("SELECT set_config('test.auth_uid', $1, false)", [userId]);
  try {
    return await run();
  } finally {
    await db.exec("RESET ROLE");
  }
}

async function rpc(
  db: PGlite,
  userId: string,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>> {
  return asUser(db, userId, async () => {
    const result = await db.query<{ result: unknown }>(sql, params);
    const value = result.rows[0]?.result;
    if (typeof value === "string") return JSON.parse(value) as Record<string, unknown>;
    return (value ?? {}) as Record<string, unknown>;
  });
}

async function seedBar(db: PGlite, withShift = true) {
  const base = Date.now() - 20_000;
  await rpc(
    db,
    OWNER,
    "SELECT public.set_money_cutover($1, 1000, 250, 'fixture count') AS result",
    [base],
  );
  if (withShift) {
    await db.query(
      `INSERT INTO public.shifts
        (id, bar_id, user_id, user_name, open_at, open_float, open_cash, open_mpesa, open_debt)
       VALUES ('shift-a', 'bar-a', $1, 'Staff A', $2, 1000, 1000, 250, 0)`,
      [STAFF, base + 1_000],
    );
  }
  return base;
}

function saleSql(operation: string, pay: string, customer = "") {
  return `SELECT public.record_sale_timed(
    p_drink => 'drink-a', p_size => 'full', p_qty => 1, p_pay => '${pay}',
    p_who => '${customer}', p_oid => '${operation}',
    p_occurred_at => $1, p_synced_at => $2, p_shift_id => 'shift-a'
  ) AS result`;
}

describe("money ledger phase 2", () => {
  it("writes sales atomically, retries once, and balances transfer legs", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      const first = await rpc(db, STAFF, saleSql("sale-op-1", "cash"), [base + 2_000, Date.now()]);
      expect(first["sale_id"]).toBe(1);
      const retry = await rpc(db, STAFF, saleSql("sale-op-1", "cash"), [base + 2_000, Date.now()]);
      expect(retry["duplicate"]).toBe(true);
      expect(retry["sale_id"]).toBe(1);
      const counts = await db.query<{ sales: number; entries: number }>(
        "SELECT (SELECT count(*) FROM public.sales)::int AS sales, (SELECT count(*) FROM public.money_entries)::int AS entries",
      );
      expect(counts.rows[0]).toEqual({ sales: 1, entries: 1 });
      await expect(
        rpc(db, STAFF, saleSql("sale-op-1", "mpesa"), [base + 2_000, Date.now()]),
      ).rejects.toThrow("Operation ID was already used for a different sale");

      await rpc(
        db,
        OWNER,
        `SELECT public.record_money(
          'Moved between cash and M-Pesa', 'cash', 100, 'mpesa', 'transfer',
          $1, $2, 'shift-a', 'money-op-1'
        ) AS result`,
        [base + 3_000, Date.now()],
      );
      const statement = await rpc(
        db,
        OWNER,
        "SELECT public.get_money_statement('bar-a', $1, $2) AS result",
        [base, Date.now() + 10_000],
      );
      const cash = statement["cash"] as { balance: number; in: number; out: number };
      const mpesa = statement["mpesa"] as { balance: number; in: number };
      expect(cash).toMatchObject({ balance: 1_000, in: 100, out: -100 });
      expect(mpesa).toMatchObject({ balance: 350, in: 100 });
    });
  }, 30_000);

  it("records funded restocks without inventing owner-funded money", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      for (const [funding, amount, operation] of [
        ["drawer", 400, "restock-cash"],
        ["mpesa", 100, "restock-mpesa"],
        ["owner", 0, "restock-owner"],
      ] as const) {
        await rpc(
          db,
          STAFF,
          `SELECT public.record_restock_funded(
            'drink-a', 1, '', $1, '', NULL, $2, $3, $4, $5, 'shift-a'
          ) AS result`,
          [operation, funding, amount, base + 2_000, Date.now()],
        );
      }
      const rows = await db.query<{ account: string; amount: number; category: string }>(
        "SELECT account, amount, category FROM public.money_entries ORDER BY id",
      );
      expect(rows.rows).toEqual([
        { account: "cash", amount: -400, category: "Stock bought" },
        { account: "mpesa", amount: -100, category: "Stock bought" },
      ]);
    });
  }, 30_000);

  it("keeps late offline sales in their original shift and updates variance", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      await rpc(db, STAFF, saleSql("sale-cash", "cash"), [base + 2_000, Date.now()]);
      await rpc(db, STAFF, saleSql("sale-debt", "deni", "kamau"), [base + 3_000, Date.now()]);
      await rpc(
        db,
        STAFF,
        `SELECT public.record_shift(
          'count', 'shift-a', '{"operation_id":"count-before-close","reason":"Physical count"}'::jsonb,
          900, 250, 100
        ) AS result`,
      );
      const closed = await rpc(
        db,
        STAFF,
        `SELECT public.record_shift(
          'close', 'shift-a', '{"variance_note":"counted short"}'::jsonb,
          900, 250, 100
        ) AS result`,
      );
      expect(closed["phase2"]).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const late = await rpc(db, STAFF, saleSql("sale-late", "cash"), [base + 4_000, Date.now()]);
      expect(late["shift_id"]).toBe("shift-a");
      const ledger = await db.query<{
        shift_id: string;
        owner_flagged: boolean;
        occurred_at: number;
      }>(
        "SELECT shift_id, owner_flagged, occurred_at FROM public.money_entries WHERE operation_id = 'sale-late'",
      );
      expect(ledger.rows[0]).toMatchObject({
        shift_id: "shift-a",
        owner_flagged: true,
        occurred_at: base + 4_000,
      });
      await rpc(db, STAFF, saleSql("sale-late-debt", "deni", "kamau"), [base + 5_000, Date.now()]);
      const lateDebt = await db.query<{ owner_flagged: boolean }>(
        "SELECT owner_flagged FROM public.sales WHERE operation_id = 'sale-late-debt'",
      );
      expect(lateDebt.rows[0]?.owner_flagged).toBe(true);
      const shift = await db.query<{ close_counts: Record<string, number> }>(
        "SELECT close_counts FROM public.shifts WHERE id = 'shift-a'",
      );
      expect(shift.rows[0]?.close_counts).toMatchObject({
        expected_cash: 1_200,
        variance_cash: -300,
        expected_debt: 200,
        variance_debt: -100,
        late_entries: 1,
      });
    });
  }, 30_000);

  it("includes debt payments and owner cash takes in the active shift", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      await rpc(db, STAFF, saleSql("sale-debt", "deni", "kamau"), [base + 2_000, Date.now()]);
      const payment = `SELECT public.adjust_customer_debt_timed(
        'kamau', 40, 'payment', 'mpesa', 'debt-payment-op', $1, $2, 'shift-a'
      ) AS result`;
      await rpc(db, STAFF, payment, [base + 3_000, Date.now()]);
      const paymentRetry = await rpc(db, STAFF, payment, [base + 3_000, Date.now()]);
      expect(paymentRetry["duplicate"]).toBe(true);
      await rpc(
        db,
        OWNER,
        "SELECT public.record_owner_cash_take(50, 'owner withdrawal', 'owner-take-op') AS result",
      );
      const debts = await db.query<{ amount: number }>(
        "SELECT amount FROM public.debts WHERE bar_id = 'bar-a' AND name = 'kamau'",
      );
      expect(debts.rows[0]?.amount).toBe(60);
      const entries = await db.query<{
        account: string;
        category: string;
        amount: number;
        shift_id: string;
      }>("SELECT account, category, amount, shift_id FROM public.money_entries ORDER BY id");
      expect(entries.rows).toEqual([
        { account: "mpesa", category: "Debt paid", amount: 40, shift_id: "shift-a" },
        { account: "cash", category: "Owner took", amount: -50, shift_id: "shift-a" },
      ]);
      await expect(
        rpc(
          db,
          STAFF,
          "SELECT public.record_money('Owner took', 'cash', 5, NULL, 'bad', NULL, NULL, NULL, 'bad-op') AS result",
        ),
      ).rejects.toThrow("Owner access is required");
    });
  }, 30_000);

  it("keeps recounts immutable and enforces bar isolation", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      await expect(
        rpc(db, STAFF, "SELECT public.shift_expected_totals('shift-a') AS result"),
      ).rejects.toThrow("Submit a count before viewing expected totals");
      await expect(
        rpc(
          db,
          STAFF,
          "SELECT public.record_shift('close', 'shift-a', '{}', 1000, 250, 0) AS result",
        ),
      ).rejects.toThrow("Save a physical count before closing this shift");
      const count = await rpc(
        db,
        STAFF,
        `SELECT public.record_shift(
          'count', 'shift-a', '{"operation_id":"count-op","reason":"recount"}'::jsonb,
          1000, 250, 0
        ) AS result`,
      );
      expect(count["revision"]).toBe(1);
      const retry = await rpc(
        db,
        STAFF,
        `SELECT public.record_shift(
          'count', 'shift-a', '{"operation_id":"count-op","reason":"recount"}'::jsonb,
          1000, 250, 0
        ) AS result`,
      );
      expect(retry["duplicate"]).toBe(true);
      expect(retry["revision"]).toBe(1);
      const revisions = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.shift_count_revisions",
      );
      expect(revisions.rows[0]?.count).toBe(1);
      const afterCount = await rpc(
        db,
        STAFF,
        "SELECT public.shift_expected_totals('shift-a') AS result",
      );
      expect(afterCount["expected_cash"]).toBe(1000);
      const staffVisible = await asUser(db, STAFF, () =>
        db.query("SELECT id FROM public.shift_count_revisions"),
      );
      expect(staffVisible.rows).toHaveLength(0);

      await rpc(db, OWNER_B, "SELECT public.set_money_cutover($1, 5000, 0, 'bar B') AS result", [
        base,
      ]);
      await db.query(
        `INSERT INTO public.shifts
          (id, bar_id, user_id, user_name, open_at, open_cash, open_mpesa, open_debt)
         VALUES ('shift-b', 'bar-b', $1, 'Owner B', $2, 5000, 0, 0)`,
        [OWNER_B, base + 1_000],
      );
      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.record_sale_timed(
            'drink-a', 'full', 1, 'cash', '', '', 'cross-bar-2', '', $1, $2, 'shift-b'
          ) AS result`,
          [base + 2_000, Date.now()],
        ),
      ).rejects.toThrow("Shift does not belong to this bar");
    });
  }, 30_000);

  it("keeps staff shift audit rows private and exposes only counted handover", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      await db.query(
        `INSERT INTO public.shifts
          (id, bar_id, user_id, user_name, open_at, close_at, close_cash, close_mpesa, close_deni, close_counts)
         VALUES ('shift-other', 'bar-a', $1, 'Staff A', $2, $3, 700, 200, 50,
           '{"expected_cash":999,"variance_cash":-299,"variance_note":"counted short","open_cash":1000}'::jsonb)`,
        [STAFF, base + 1_000, base + 5_000],
      );
      await db.query(
        `INSERT INTO public.shifts
          (id, bar_id, user_id, user_name, open_at, close_at, close_cash, close_mpesa, close_deni, close_counts)
         VALUES ('shift-staff-b', 'bar-a', $1, 'Staff B', $2, $3, 500, 100, 20,
           '{"expected_cash":888,"variance_cash":-388,"variance_note":"other note"}'::jsonb)`,
        [STAFF_B, base + 1_000, base + 6_000],
      );
      const staffRows = await asUser(db, STAFF, () =>
        db.query<{ id: string }>("SELECT id FROM public.shifts ORDER BY id"),
      );
      expect(staffRows.rows.map((row) => row.id)).toEqual(["shift-a"]);
      const ownerRows = await asUser(db, OWNER, () =>
        db.query<{ id: string }>("SELECT id FROM public.shifts ORDER BY id"),
      );
      expect(ownerRows.rows.map((row) => row.id)).toEqual([
        "shift-a",
        "shift-other",
        "shift-staff-b",
      ]);
      const safeShifts = await rpc(db, STAFF, "SELECT public.get_bar_shifts() AS result");
      expect(Array.isArray(safeShifts)).toBe(true);
      const safeRows = safeShifts as unknown as Array<{
        id: string;
        close_counts: Record<string, unknown>;
      }>;
      expect(safeRows.map((row) => row.id).sort()).toEqual(["shift-a", "shift-other"]);
      const safeOther = safeRows.find((row) => row.id === "shift-other");
      expect(safeOther?.close_counts["expected_cash"]).toBeUndefined();
      expect(safeOther?.close_counts["variance_cash"]).toBeUndefined();
      expect(safeOther?.close_counts["variance_note"]).toBe("counted short");
      const handover = await rpc(db, STAFF, "SELECT public.get_bar_handover() AS result");
      expect(handover).toMatchObject({ id: "shift-staff-b", close_cash: 500, user_id: null });
      const counts = handover["close_counts"] as Record<string, unknown>;
      expect(counts["expected_cash"]).toBeUndefined();
      expect(counts["variance_cash"]).toBeUndefined();
      expect(counts["variance_note"]).toBe("other note");
      const ownerHandover = await rpc(db, OWNER, "SELECT public.get_bar_handover() AS result");
      expect(ownerHandover).toMatchObject({ id: "shift-staff-b", user_id: STAFF_B });
      expect(ownerHandover["close_counts"]).toMatchObject({
        expected_cash: 888,
        variance_cash: -388,
        variance_note: "other note",
      });
    });
  }, 30_000);

  it("does not mix debt expectations between overlapping staff shifts", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      await db.query(
        `INSERT INTO public.shifts
          (id, bar_id, user_id, user_name, open_at, open_cash, open_mpesa, open_debt)
         VALUES ('shift-c', 'bar-a', $1, 'Staff B', $2, 500, 100, 20)`,
        [STAFF_B, base + 1_000],
      );
      const sale = (shift: string, operation: string) => `SELECT public.record_sale_timed(
        'drink-a', 'full', 1, 'deni', 'kamau', '', '${operation}', '',
        $1, $2, '${shift}'
      ) AS result`;
      await rpc(db, STAFF, sale("shift-a", "debt-a"), [base + 2_000, Date.now()]);
      await rpc(db, STAFF_B, sale("shift-c", "debt-c"), [base + 2_000, Date.now()]);
      const expectedA = await rpc(
        db,
        OWNER,
        "SELECT public.shift_expected_totals('shift-a') AS result",
      );
      const expectedC = await rpc(
        db,
        OWNER,
        "SELECT public.shift_expected_totals('shift-c') AS result",
      );
      expect(expectedA["expected_debt"]).toBe(100);
      expect(expectedC["expected_debt"]).toBe(120);
    });
  }, 30_000);

  it("keeps legacy sale and return callers compatible and links reversals", async () => {
    await withDatabase(async (db) => {
      await seedBar(db);
      const first = await rpc(
        db,
        STAFF,
        "SELECT public.record_sale('drink-a', 'full', 1, 'cash', '', '', 'legacy-sale', '') AS result",
      );
      const firstId = Number(first["sale_id"]);
      const returned = await rpc(db, STAFF, "SELECT public.record_return($1) AS result", [firstId]);
      expect(returned["reverses_id"]).toBe(firstId);

      const sales = await db.query<{
        id: number;
        price: number;
        reverses_id: number | null;
        shift_id: string | null;
      }>("SELECT id, price, reverses_id, shift_id FROM public.sales ORDER BY id");
      expect(sales.rows).toHaveLength(2);
      expect(sales.rows[1]).toMatchObject({
        price: -100,
        reverses_id: firstId,
        shift_id: "shift-a",
      });
      const entries = await db.query<{
        id: number;
        amount: number;
        category: string;
        reverses_id: number | null;
        shift_id: string | null;
      }>(
        "SELECT id, amount, category, reverses_id, shift_id FROM public.money_entries ORDER BY id",
      );
      expect(entries.rows).toHaveLength(2);
      expect(entries.rows[1]).toMatchObject({
        amount: -100,
        category: "Sales",
        reverses_id: entries.rows[0]?.id,
        shift_id: "shift-a",
      });
      const legacyAudit = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.returns",
      );
      expect(legacyAudit.rows[0]?.count).toBe(0);

      const second = await rpc(
        db,
        STAFF,
        "SELECT public.record_sale('drink-a', 'full', 1, 'cash', '', '', 'legacy-sale-2', '') AS result",
      );
      const saved = await rpc(
        db,
        STAFF,
        "SELECT public.save_return($1, 'damaged', 'Owner A') AS result",
        [Number(second["sale_id"])],
      );
      expect(saved["reverses_id"]).toBe(Number(second["sale_id"]));
      const audit = await db.query<{ reason: string; approved_by: string }>(
        "SELECT reason, approved_by FROM public.returns",
      );
      expect(audit.rows).toEqual([{ reason: "damaged", approved_by: "Owner A" }]);
    });
  }, 30_000);

  it("deduplicates timed returns and rejects operation-ID reuse", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      const sale = await rpc(db, STAFF, saleSql("return-sale-op", "cash"), [
        base + 2_000,
        Date.now(),
      ]);
      const returnSql = `SELECT public.record_return_timed(
        $1, 'damaged', '', 'return-op', $2, $3, 'shift-a'
      ) AS result`;
      const params = [Number(sale["sale_id"]), base + 3_000, Date.now()];
      const returned = await rpc(db, STAFF, returnSql, params);
      expect(returned["shift_id"]).toBe("shift-a");
      const retry = await rpc(db, STAFF, returnSql, params);
      expect(retry["duplicate"]).toBe(true);
      expect(retry["return_id"]).toBe(returned["return_id"]);
      await expect(
        rpc(db, STAFF, returnSql, [params[0], params[1], params[2]]),
      ).resolves.toMatchObject({ duplicate: true });
      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.record_return_timed(
            $1, 'changed reason', '', 'return-op', $2, $3, 'shift-a'
          ) AS result`,
          params,
        ),
      ).rejects.toThrow("Operation ID was already used for a different return");
      const count = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.sales",
      );
      expect(count.rows[0]?.count).toBe(2);
    });
  }, 30_000);

  it("does not guess between overlapping staff shifts for legacy bar-level writes", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      await db.query(
        `INSERT INTO public.shifts
          (id, bar_id, user_id, user_name, open_at, open_cash, open_mpesa, open_debt)
         VALUES ('shift-c', 'bar-a', $1, 'Staff B', $2, 500, 100, 20)`,
        [STAFF_B, base + 1_000],
      );
      await expect(
        rpc(
          db,
          OWNER,
          "SELECT public.record_owner_cash_take(25, 'ambiguous', 'owner-ambiguous') AS result",
        ),
      ).rejects.toThrow("Multiple shifts are open");
      await expect(
        rpc(
          db,
          OWNER,
          "SELECT public.record_money('Staff lunch', 'cash', 10, NULL, 'lunch', $1, $2, NULL, 'money-ambiguous') AS result",
          [base + 2_000, Date.now()],
        ),
      ).rejects.toThrow("Multiple shifts are open");
      await expect(
        rpc(
          db,
          STAFF,
          "SELECT public.record_shift('close', 'shift-c', '{}', 500, 100, 20) AS result",
        ),
      ).rejects.toThrow("Not this shift's operator");

      const explicit = await rpc(
        db,
        OWNER,
        "SELECT public.record_owner_cash_take_timed(25, 'explicit', 'owner-explicit', $1, $2, 'shift-a') AS result",
        [base + 2_000, Date.now()],
      );
      expect(explicit["shift_id"]).toBe("shift-a");
      const sale = await rpc(
        db,
        STAFF,
        `SELECT public.record_sale_timed(
          'drink-a', 'full', 1, 'cash', '', '', 'staff-fallback', '', $1, $2
        ) AS result`,
        [base + 3_000, Date.now()],
      );
      expect(sale["shift_id"]).toBe("shift-a");
      const ambiguousRows = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.sales WHERE operation_id = 'owner-ambiguous'",
      );
      expect(ambiguousRows.rows[0]?.count).toBe(0);
    });
  }, 30_000);

  it("handles JSON-null count payloads and rejects blank variance explanations", async () => {
    await withDatabase(async (db) => {
      await seedBar(db);
      const count = await rpc(
        db,
        STAFF,
        "SELECT public.record_shift('count', 'shift-a', NULL::jsonb, 1000, 250, 0) AS result",
      );
      expect(count["revision"]).toBe(1);
      await expect(
        rpc(
          db,
          STAFF,
          "SELECT public.record_shift('close', 'shift-a', '{\"variance_note\":\"   \"}'::jsonb, 999, 250, 0) AS result",
        ),
      ).rejects.toThrow("explanation");
      const closed = await rpc(
        db,
        STAFF,
        "SELECT public.record_shift('close', 'shift-a', NULL::jsonb, 1000, 250, 0) AS result",
      );
      expect(closed["phase2"]).toBe(true);
    });
  }, 30_000);

  it("does not backfill pre-cutover history", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db, false);
      await db.query(
        `INSERT INTO public.sales (bar_id, t, drink, price, pay)
         VALUES ('bar-a', 1, 'drink-a', 500, 'cash')`,
      );
      const result = await db.query<{ sales: number; entries: number }>(
        "SELECT (SELECT count(*) FROM public.sales)::int AS sales, (SELECT count(*) FROM public.money_entries)::int AS entries",
      );
      expect(result.rows[0]).toEqual({ sales: 1, entries: 0 });
      expect(base).toBeGreaterThan(1);
    });
  }, 30_000);

  it("carries counted M-Pesa into a legacy opening shift without sales", async () => {
    await withLegacyOpeningDatabase(async (db) => {
      const now = Date.now();
      await db.query(
        `INSERT INTO public.shifts
          (id, bar_id, user_id, user_name, open_at, close_at, open_float,
           close_cash, close_mpesa, close_deni, close_counts)
         VALUES ('previous-legacy', 'bar-a', $1, 'Staff A', $2, $3, 1970, 370, 1000, 0,
           '{"expected_cash":370,"expected_mpesa":1000}'::jsonb)`,
        [STAFF, now - 20_000, now - 10_000],
      );

      const handover = await rpc(db, STAFF, "SELECT public.get_bar_handover() AS result");
      const countedCash = Number(handover["close_cash"]);
      const countedMpesa = Number(handover["close_mpesa"]);
      expect({ countedCash, countedMpesa }).toEqual({ countedCash: 370, countedMpesa: 1000 });

      const opened = await rpc(
        db,
        STAFF,
        "SELECT public.record_shift('open', '', $1::jsonb, 0, 0, 0) AS result",
        [
          JSON.stringify({
            open_float: countedCash,
            cash: countedCash,
            mpesa: countedMpesa,
          }),
        ],
      );
      const shiftId = String(opened["id"]);
      const opening = await db.query<{
        open_float: number;
        open_cash: number | null;
        open_mpesa: number | null;
      }>("SELECT open_float, open_cash, open_mpesa FROM public.shifts WHERE id = $1", [shiftId]);
      expect(opening.rows[0]).toEqual({ open_float: 370, open_cash: null, open_mpesa: 1000 });

      const expected = await rpc(db, OWNER, "SELECT public.shift_expected_totals($1) AS result", [
        shiftId,
      ]);
      expect(expected).toMatchObject({
        expected_cash: 370,
        expected_mpesa: 1000,
        open_mpesa: 1000,
        phase2: false,
      });
      const sales = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.sales WHERE t >= $1",
        [now],
      );
      expect(sales.rows[0]?.count).toBe(0);
    });
  }, 30_000);
});
