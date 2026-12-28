// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DAY = 86_400_000;
const OWNER = "00000000-0000-0000-0000-000000000001";
const STAFF = "00000000-0000-0000-0000-000000000002";
const migrations = [
  ...readdirSync(`${ROOT}drizzle/migrations`)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => `drizzle/migrations/${file}`),
  ...readdirSync(`${ROOT}sql-migrations`)
    .filter(
      (file) =>
        /^\d{3}_.*\.sql$/.test(file) &&
        file !== "030_owner_money_report.sql" &&
        file !== "031_owner_money_barrel_cost_guard.sql" &&
        file !== "032_shift_server_time_guard.sql",
    )
    .sort()
    .map((file) => `sql-migrations/${file}`),
];

async function asUser<T>(db: PGlite, userId: string, run: () => Promise<T>): Promise<T> {
  await db.exec("SET ROLE authenticated");
  await db.query("SELECT set_config('test.auth_uid', $1, false)", [userId]);
  try {
    return await run();
  } finally {
    await db.exec("RESET ROLE");
    await db.query("SELECT set_config('test.auth_uid', '', false)");
  }
}

async function rpc(db: PGlite, userId: string, sql: string, params: unknown[] = []) {
  return asUser(db, userId, async () => {
    const result = await db.query<{ result: unknown }>(sql, params);
    const value = result.rows[0]?.result;
    if (typeof value === "string") return JSON.parse(value) as Record<string, unknown>;
    return (value ?? {}) as Record<string, unknown>;
  });
}

async function withDatabase(run: (db: PGlite, now: number) => Promise<void>) {
  const db = new PGlite();
  const now = Date.now();
  try {
    await db.exec(`CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE anon;
      CREATE SCHEMA auth;
      CREATE TABLE auth.users (
        id uuid PRIMARY KEY, email text, phone text,
        raw_user_meta_data jsonb DEFAULT '{}', email_confirmed_at timestamptz
      );
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('test.auth_uid', true), '')::uuid
      $$;`);
    for (const file of migrations) {
      await db.exec(readFileSync(`${ROOT}${file}`, "utf8"));
    }
    await db.query(
      "INSERT INTO auth.users(id, email, email_confirmed_at) VALUES ($1, 'owner@test', now()), ($2, 'staff@test', now())",
      [OWNER, STAFF],
    );
    await db.query(
      `INSERT INTO public.bars(id, name, slug, join_code, owner_id, created_at)
       VALUES ('bar-a', 'A', 'a', '100001', $1, 1)`,
      [OWNER],
    );
    await db.query(
      `INSERT INTO public.profiles(id, bar_id, full_name, phone, email) VALUES
       ($1, 'bar-a', 'Owner', '0712345678', 'owner@test'),
       ($2, 'bar-a', 'Staff', '0712345679', 'staff@test')
       ON CONFLICT (id) DO UPDATE SET bar_id = EXCLUDED.bar_id`,
      [OWNER, STAFF],
    );
    await db.query(
      "INSERT INTO public.user_roles(user_id, role) VALUES ($1, 'owner'), ($2, 'staff')",
      [OWNER, STAFF],
    );
    await db.query(
      `INSERT INTO public.drinks(
        id, bar_id, name, size, full_price, half_price, quarter_price,
        stock_ml, open, divisible, keg, goods, cost, product_type
       ) VALUES ('drink-a', 'bar-a', 'Drink', 1000, 100, 50, 25, 10000, 10000, 1, 0, 0, 1000, 'bottle')`,
    );
    await db.query(
      `INSERT INTO public.subscriptions(bar_id, status, trial_ends_at, current_period_end, updated_at)
       VALUES ('bar-a', 'active', NULL, $1, $2)`,
      [now + 10 * DAY, now],
    );
    await db.query(
      `INSERT INTO public.bar_money_cutover(bar_id, cutover_at, cash_opening, mpesa_opening, counted_by, note)
       VALUES ('bar-a', $1, 1000, 0, $2, 'test')`,
      [now - 100_000, OWNER],
    );
    await db.query(
      `INSERT INTO public.shifts(id, bar_id, user_id, user_name, open_at)
       VALUES ('shift-a', 'bar-a', $1, 'Staff', $2)`,
      [STAFF, now - 1_000],
    );
    // Create one pre-migration waste/audit pair to exercise the backfill. It
    // has no saved cost, so 030 must not turn the current product cost into a
    // historical value.
    await db.query(
      `INSERT INTO public.waste(id, bar_id, drink, qty, t, note, reason)
       VALUES ('legacy-waste', 'bar-a', 'drink-a', 1, $1, 'Legacy backdated waste', 'Spoiled')`,
      [now - 500],
    );
    // Install 030 after audit/history, matching the real migration order and
    // allowing its baseline and existing audit rows to be captured.
    await db.exec(readFileSync(`${ROOT}sql-migrations/030_owner_money_report.sql`, "utf8"));
    await db.exec(
      readFileSync(`${ROOT}sql-migrations/031_owner_money_barrel_cost_guard.sql`, "utf8"),
    );
    await db.exec(readFileSync(`${ROOT}sql-migrations/032_shift_server_time_guard.sql`, "utf8"));
    await run(db, now);
  } finally {
    await db.close();
  }
}

describe("Owner Money SQL", () => {
  it("reruns without duplicating baseline snapshots", async () => {
    await withDatabase(async (db) => {
      const countSnapshots = async () => {
        const result = await db.query<{
          stock: number;
          debt: number;
        }>(
          `SELECT
            (SELECT count(*)::int FROM public.stock_value_snapshots) AS stock,
            (SELECT count(*)::int FROM public.debt_balance_snapshots) AS debt`,
        );
        return result.rows[0];
      };
      const before = await countSnapshots();
      await db.exec(readFileSync(`${ROOT}sql-migrations/030_owner_money_report.sql`, "utf8"));
      await db.exec(
        readFileSync(`${ROOT}sql-migrations/031_owner_money_barrel_cost_guard.sql`, "utf8"),
      );
      await db.exec(readFileSync(`${ROOT}sql-migrations/032_shift_server_time_guard.sql`, "utf8"));
      expect(await countSnapshots()).toEqual(before);
    });
  });

  it("records idempotent expanded entries, monthly metadata, owner-only sources, and waste costs", async () => {
    await withDatabase(async (db, now) => {
      const operation = "00000000-0000-0000-0000-000000000101";
      const recordSql = `SELECT public.record_owner_money(
        'Wages', 'cash', 125, NULL, 'Wages', $1::bigint, $2::bigint,
        'shift-a', $3::text, 'once') AS result`;
      const first = await rpc(db, OWNER, recordSql, [now - 500, now, operation]);
      expect(first["entry_id"]).toBeDefined();
      const retry = await rpc(db, OWNER, recordSql, [now - 500, now, operation]);
      expect(retry["duplicate"]).toBe(true);
      await rpc(
        db,
        OWNER,
        `SELECT public.record_owner_money(
        'Bills', 'mpesa', 300, NULL, 'Electricity', $1::bigint, $2::bigint,
        'shift-a', '00000000-0000-0000-0000-000000000102'::text, 'monthly') AS result`,
        [now - 400, now],
      );
      const entries = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.money_entries WHERE bar_id = 'bar-a'",
      );
      expect(entries.rows[0]?.count).toBe(2);
      const details = await db.query<{ frequency: string }>(
        "SELECT frequency FROM public.money_entry_details ORDER BY entry_id",
      );
      expect(details.rows.map((row) => row.frequency)).toEqual(["once", "monthly"]);

      const source = await rpc(
        db,
        OWNER,
        `SELECT public.get_owner_money_report_source(
        'bar-a', $1::bigint, $2::bigint, $3::bigint, $4::bigint, $5::bigint) AS result`,
        [now - 1_000, now + 1_000, now - 2_000, now - 1_000, now],
      );
      expect(source["bar"]).toMatchObject({ id: "bar-a" });
      expect(source["moneyEntries"]).toHaveLength(2);

      const backdatedOperation = "00000000-0000-0000-0000-000000000103";
      await rpc(db, OWNER, `SELECT public.run_bar_operation($1, 'waste', $2::jsonb) AS result`, [
        backdatedOperation,
        JSON.stringify({
          operationId: backdatedOperation,
          drinkId: "drink-a",
          quantity: 1,
          note: "Backdated waste",
          reason: "Spoiled",
          occurredAt: now - 500,
          syncedAt: now,
          shiftId: "shift-a",
        }),
      ]);
      const backdated = await db.query<{
        id: string;
        unit_cost: number | null;
        cost_snapshot: unknown;
      }>("SELECT id, unit_cost, cost_snapshot FROM public.waste WHERE note = 'Backdated waste'");
      expect(backdated.rows[0]?.unit_cost).toBeNull();
      expect(backdated.rows[0]?.cost_snapshot).toBeNull();
      const backdatedSnapshot = await db.query<{
        unit_cost: number | null;
        product_snapshot: unknown;
      }>(
        `SELECT s.unit_cost, s.product_snapshot
         FROM public.stock_value_snapshots s
         JOIN public.audit_events a ON s.dedupe_key = 'audit:' || a.id::text
         WHERE a.source_table = 'waste' AND a.source_id = $1`,
        [backdated.rows[0]?.id],
      );
      expect(backdatedSnapshot.rows).toHaveLength(1);
      expect(backdatedSnapshot.rows[0]?.unit_cost).toBeNull();
      expect(backdatedSnapshot.rows[0]?.product_snapshot).toEqual({});

      // The older direct offline RPC is service-role-only and does not accept
      // a receipt snapshot. Exercise that legacy entry point explicitly; its
      // current drinks row must not become the historical waste cost either.
      await db.exec("SET ROLE service_role");
      await db.query("SELECT set_config('test.auth_uid', $1, false)", [OWNER]);
      try {
        await db.query(
          `SELECT public.record_waste_offline(
            'drink-a', 1, 'Direct backdated waste', 'direct-backdated-waste',
            'Spoiled', $1::bigint, $2::bigint, 'shift-a')`,
          [now - 450, now],
        );
      } finally {
        await db.exec("RESET ROLE");
        await db.query("SELECT set_config('test.auth_uid', '', false)");
      }
      const directBackdated = await db.query<{ id: string }>(
        "SELECT id FROM public.waste WHERE note = 'Direct backdated waste'",
      );
      const directSnapshot = await db.query<{
        unit_cost: number | null;
        product_snapshot: unknown;
      }>(
        `SELECT s.unit_cost, s.product_snapshot
         FROM public.stock_value_snapshots s
         JOIN public.audit_events a ON s.dedupe_key = 'audit:' || a.id::text
         WHERE a.source_table = 'waste' AND a.source_id = $1`,
        [directBackdated.rows[0]?.id],
      );
      expect(directSnapshot.rows).toHaveLength(1);
      expect(directSnapshot.rows[0]?.unit_cost).toBeNull();
      expect(directSnapshot.rows[0]?.product_snapshot).toEqual({});

      const legacySnapshot = await db.query<{
        unit_cost: number | null;
        product_snapshot: unknown;
      }>(
        `SELECT s.unit_cost, s.product_snapshot
         FROM public.stock_value_snapshots s
         JOIN public.audit_events a ON s.dedupe_key = 'audit:' || a.id::text
         WHERE a.source_table = 'waste' AND a.source_id = 'legacy-waste'`,
      );
      expect(legacySnapshot.rows).toHaveLength(1);
      expect(legacySnapshot.rows[0]?.unit_cost).toBeNull();
      expect(legacySnapshot.rows[0]?.product_snapshot).toEqual({});
      const shiftSource = await rpc(
        db,
        OWNER,
        `SELECT public.get_owner_money_report_source(
        'bar-a', $1::bigint, $2::bigint, $3::bigint, $4::bigint, $5::bigint) AS result`,
        [now - 2_000, now - 750, now - 3_000, now - 2_000, now],
      );
      expect(shiftSource["waste"]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ note: "Backdated waste", shift_id: "shift-a" }),
        ]),
      );

      const currentOperation = "00000000-0000-0000-0000-000000000104";
      await rpc(db, OWNER, `SELECT public.run_bar_operation($1, 'waste', $2::jsonb) AS result`, [
        currentOperation,
        JSON.stringify({
          operationId: currentOperation,
          drinkId: "drink-a",
          quantity: 1,
          note: "Current offline waste",
          reason: "Spoiled",
          occurredAt: now - 100,
          syncedAt: now,
          shiftId: "shift-a",
          costSnapshot: { id: "drink-a", size: 1000, cost: 1000, product_type: "bottle" },
        }),
      ]);
      const currentWaste = await db.query<{
        id: string;
        unit_cost: number | null;
        cost_snapshot: unknown;
      }>(
        "SELECT id, unit_cost::float8 AS unit_cost, cost_snapshot FROM public.waste WHERE note = 'Current offline waste'",
      );
      expect(currentWaste.rows[0]?.unit_cost).toBe(1);
      expect(currentWaste.rows[0]?.cost_snapshot).not.toBeNull();
      const currentSnapshot = await db.query<{ unit_cost: number | null }>(
        `SELECT s.unit_cost::float8 AS unit_cost
         FROM public.stock_value_snapshots s
         JOIN public.audit_events a ON s.dedupe_key = 'audit:' || a.id::text
         WHERE a.source_table = 'waste' AND a.source_id = $1`,
        [currentWaste.rows[0]?.id],
      );
      expect(currentSnapshot.rows).toHaveLength(1);
      expect(currentSnapshot.rows[0]?.unit_cost).toBe(1);

      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.get_owner_money_report_source(
        'bar-a', $1::bigint, $2::bigint, $3::bigint, $4::bigint, $5::bigint) AS result`,
          [now - 1_000, now + 1_000, now - 2_000, now - 1_000, now],
        ),
      ).rejects.toThrow(/Owner access is required/);

      await rpc(
        db,
        OWNER,
        `SELECT public.record_waste(
        p_drink => 'drink-a', p_qty => 1, p_note => 'Spoiled',
        p_oid => 'waste-op', p_reason => 'spoilage') AS result`,
      );
      const waste = await db.query<{ unit_cost: number; has_snapshot: boolean }>(
        "SELECT unit_cost::float8 AS unit_cost, cost_snapshot IS NOT NULL AS has_snapshot FROM public.waste WHERE id = 'waste-op' OR note = 'Spoiled'",
      );
      expect(waste.rows[0]).toMatchObject({ unit_cost: 1, has_snapshot: true });
      const snapshots = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.stock_value_snapshots WHERE bar_id = 'bar-a'",
      );
      expect(snapshots.rows[0]?.count).toBeGreaterThan(0);
    });
  });

  it("does not price backdated barrel taps from the current product", async () => {
    await withDatabase(async (db, now) => {
      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, half_price, quarter_price,
          stock_ml, open, divisible, keg, goods, cost, product_type, barrel_ml, barrels
        ) VALUES
          ('keg-backdated', 'bar-a', 'Backdated keg', 500, 100, 50, 25,
           60000, 60000, 1, 1, 0, 3000, 'keg', 50000, 1),
          ('keg-current', 'bar-a', 'Current keg', 500, 100, 50, 25,
           60000, 60000, 1, 1, 0, 3000, 'keg', 50000, 1)`,
      );
      const operation = "00000000-0000-0000-0000-000000000301";
      await rpc(db, OWNER, `SELECT public.run_bar_operation($1, 'barrel', $2::jsonb) AS result`, [
        operation,
        JSON.stringify({
          operationId: operation,
          drinkId: "keg-backdated",
          action: "tap",
          quantity: 10000,
          occurredAt: now - 1000,
          syncedAt: now,
          shiftId: "shift-a",
        }),
      ]);
      const backdatedWaste = await db.query<{ unit_cost: number | null }>(
        "SELECT unit_cost::float8 AS unit_cost FROM public.waste WHERE drink = 'keg-backdated'",
      );
      expect(backdatedWaste.rows[0]?.unit_cost).toBeNull();
      const backdatedSnapshots = await db.query<{
        unit_cost: number | null;
        product_snapshot: unknown;
      }>(
        `SELECT s.unit_cost::float8 AS unit_cost, s.product_snapshot
         FROM public.stock_value_snapshots s
         JOIN public.audit_events a ON s.dedupe_key = 'audit:' || a.id::text
         WHERE a.product_id = 'keg-backdated' AND a.event_type = 'tap_barrel'`,
      );
      expect(backdatedSnapshots.rows).toHaveLength(1);
      expect(backdatedSnapshots.rows[0]?.unit_cost).toBeNull();
      expect(backdatedSnapshots.rows[0]?.product_snapshot).toEqual({});

      await rpc(
        db,
        OWNER,
        `SELECT public.manage_barrel_stock('keg-current', 'tap', 10000) AS result`,
      );
      const currentSnapshots = await db.query<{
        unit_cost: number | null;
        product_snapshot: { cost?: number };
      }>(
        `SELECT s.unit_cost::float8 AS unit_cost, s.product_snapshot
         FROM public.stock_value_snapshots s
         JOIN public.audit_events a ON s.dedupe_key = 'audit:' || a.id::text
         WHERE a.product_id = 'keg-current' AND a.event_type = 'tap_barrel'`,
      );
      expect(currentSnapshots.rows).toHaveLength(1);
      expect(currentSnapshots.rows[0]?.unit_cost).toBeCloseTo(0.06);
      expect(currentSnapshots.rows[0]?.product_snapshot.cost).toBe(3000);
    });
  });

  it("uses server time for future shift opening and closing timestamps", async () => {
    await withDatabase(async (db, now) => {
      const clientShiftId = "10000000-0000-4000-8000-000000000002";
      const future = now + 60_000;
      const opened = await rpc(
        db,
        OWNER,
        `SELECT public.run_bar_operation($1, 'shift', $2::jsonb) AS result`,
        [
          "future-shift-open",
          JSON.stringify({
            operationId: "future-shift-open",
            action: "open",
            counts: {
              cash: 0,
              mpesa: 0,
              open_float: 0,
              client_shift_id: clientShiftId,
            },
            occurredAt: future,
          }),
        ],
      );
      expect(opened).toMatchObject({ id: clientShiftId });

      const closed = await rpc(
        db,
        OWNER,
        `SELECT public.run_bar_operation($1, 'shift', $2::jsonb) AS result`,
        [
          "future-shift-close",
          JSON.stringify({
            operationId: "future-shift-close",
            action: "close",
            id: clientShiftId,
            cash: 0,
            mpesa: 0,
            debt: 0,
            counts: { variance_note: "Future device clock test" },
            occurredAt: future + 1_000,
          }),
        ],
      );
      expect(closed).toMatchObject({ id: clientShiftId });

      const shift = await db.query<{ valid: boolean }>(
        `SELECT (
          open_at <= (extract(epoch from now()) * 1000)::bigint
          AND close_at <= (extract(epoch from now()) * 1000)::bigint
          AND close_at >= open_at
        ) AS valid
         FROM public.shifts WHERE id = $1`,
        [clientShiftId],
      );
      expect(shift.rows[0]?.valid).toBe(true);
    });
  });
});
