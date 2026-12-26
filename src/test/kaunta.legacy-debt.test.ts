// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const OWNER = "00000000-0000-0000-0000-000000000001";
const STAFF = "00000000-0000-0000-0000-000000000002";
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
  fileURLToPath(new URL("../../sql-migrations/021_legacy_debt_items.sql", import.meta.url)),
  "utf8",
);

async function withDatabase(run: (db: PGlite) => Promise<void>) {
  const db = new PGlite();
  try {
    await db.exec(FIXTURE);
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

function jsonValue(value: unknown): unknown {
  return typeof value === "string" ? JSON.parse(value) : value;
}

async function seedBar(db: PGlite) {
  const base = Date.now() - 20_000;
  await rpc(
    db,
    OWNER,
    "SELECT public.set_money_cutover($1, 1000, 250, 'fixture count') AS result",
    [base],
  );
  await db.query(
    `INSERT INTO public.shifts
      (id, bar_id, user_id, user_name, open_at, open_float, open_cash, open_mpesa, open_debt)
     VALUES ('shift-a', 'bar-a', $1, 'Staff A', $2, 1000, 1000, 250, 0)`,
    [STAFF, base + 1_000],
  );
  return base;
}

const legacyCall = `SELECT public.adjust_legacy_debt_timed(
  p_name => 'kamau', p_items => $2::jsonb, p_oid => 'legacy-book-op',
  p_occurred_at => $1, p_synced_at => $3, p_shift_id => 'shift-a'
) AS result`;

describe("itemized legacy debt entries", () => {
  it("persists book details without changing stock and keeps payments idempotent", async () => {
    await withDatabase(async (db) => {
      const base = await seedBar(db);
      await rpc(
        db,
        STAFF,
        `SELECT public.record_sale_timed(
          p_drink => 'drink-a', p_size => 'full', p_qty => 1, p_pay => 'cash',
          p_who => '', p_oid => 'ordinary-sale-op',
          p_occurred_at => $1, p_synced_at => $2, p_shift_id => 'shift-a'
        ) AS result`,
        [base + 2_000, Date.now()],
      );
      const before = await db.query<{ stock_ml: unknown; sold_ml: unknown }>(
        "SELECT stock_ml, sold_ml FROM public.drinks WHERE id = 'drink-a'",
      );
      const items = [
        { description: "Whisky bottle", quantity: 2, amount: 750 },
        { description: "Chips", quantity: 1, amount: 200 },
      ];
      const first = await rpc(db, STAFF, legacyCall, [
        base + 3_000,
        JSON.stringify(items),
        Date.now(),
      ]);
      expect(first["ok"]).toBe(true);
      expect(first["balance"]).toBe(1700);

      const sale = await db.query<{
        drink: string;
        price: number;
        note: string;
        legacy_items: unknown;
      }>("SELECT drink, price, note, legacy_items FROM public.sales WHERE id = $1", [
        first["sale_id"],
      ]);
      expect(sale.rows[0]).toMatchObject({ drink: "_deni", price: 1700 });
      expect(jsonValue(sale.rows[0]?.legacy_items)).toEqual(items);
      expect(sale.rows[0]?.note).toContain("Whisky bottle");

      const entry = await db.query<{ legacy_items: unknown }>(
        "SELECT legacy_items FROM public.debt_entries WHERE sale_id = $1",
        [first["sale_id"]],
      );
      expect(jsonValue(entry.rows[0]?.legacy_items)).toEqual(items);
      const after = await db.query<{ stock_ml: unknown; sold_ml: unknown }>(
        "SELECT stock_ml, sold_ml FROM public.drinks WHERE id = 'drink-a'",
      );
      expect(after.rows[0]).toEqual(before.rows[0]);
      expect(Number(after.rows[0]?.stock_ml)).toBe(9900);
      expect(Number(after.rows[0]?.sold_ml)).toBe(100);

      const retry = await rpc(db, STAFF, legacyCall, [
        base + 3_000,
        JSON.stringify(items),
        Date.now(),
      ]);
      expect(retry["duplicate"]).toBe(true);
      expect(retry["sale_id"]).toBe(first["sale_id"]);
      const changedItems = [{ ...items[0]!, description: "Different whisky" }, items[1]!];
      await expect(
        rpc(db, STAFF, legacyCall, [base + 3_000, JSON.stringify(changedItems), Date.now()]),
      ).rejects.toThrow("different debt entry");

      const paymentCall = `SELECT public.adjust_customer_debt_timed(
        'kamau', 700, 'payment', 'mpesa', 'legacy-payment-op',
        $1, $2, 'shift-a'
      ) AS result`;
      await rpc(db, STAFF, paymentCall, [base + 4_000, Date.now()]);
      const paymentRetry = await rpc(db, STAFF, paymentCall, [base + 4_000, Date.now()]);
      expect(paymentRetry["duplicate"]).toBe(true);
      const debt = await db.query<{ amount: number }>(
        "SELECT amount FROM public.debts WHERE bar_id = 'bar-a' AND name = 'kamau'",
      );
      expect(debt.rows[0]?.amount).toBe(1000);
      const salesCount = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.sales WHERE bar_id = 'bar-a'",
      );
      expect(salesCount.rows[0]?.count).toBe(3);
    });
  }, 30_000);
});
