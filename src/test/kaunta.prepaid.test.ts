// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DAY = 86_400_000;
const OWNER = "00000000-0000-0000-0000-000000000001";
const STAFF = "00000000-0000-0000-0000-000000000002";
const OWNER_B = "00000000-0000-0000-0000-000000000003";
const ADMIN = "00000000-0000-0000-0000-000000000004";
const NEW_OWNER = "00000000-0000-0000-0000-000000000005";
const IDS = { OWNER, STAFF, OWNER_B, ADMIN };
type JsonResult = Record<string, unknown>;

const migrationFiles = [
  ...readdirSync(`${ROOT}drizzle/migrations`)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => `drizzle/migrations/${file}`),
  ...readdirSync(`${ROOT}sql-migrations`)
    .filter((file) => /^\d{3}_.*\.sql$/.test(file))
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

async function asService<T>(db: PGlite, run: () => Promise<T>): Promise<T> {
  await db.exec("SET ROLE service_role");
  await db.query("SELECT set_config('test.auth_uid', '', false)");
  try {
    return await run();
  } finally {
    await db.exec("RESET ROLE");
    await db.query("SELECT set_config('test.auth_uid', '', false)");
  }
}

async function rpc(
  db: PGlite,
  userId: string,
  sql: string,
  params: unknown[] = [],
): Promise<JsonResult> {
  return asUser(db, userId, async () => {
    const result = await db.query<{ result: unknown }>(sql, params);
    const value = result.rows[0]?.result;
    if (typeof value === "string") return JSON.parse(value) as JsonResult;
    return (value ?? {}) as JsonResult;
  });
}

async function serviceRpc(db: PGlite, sql: string, params: unknown[] = []): Promise<JsonResult> {
  return asService(db, async () => {
    const result = await db.query<{ result: unknown }>(sql, params);
    const value = result.rows[0]?.result;
    if (typeof value === "string") return JSON.parse(value) as JsonResult;
    return (value ?? {}) as JsonResult;
  });
}

async function seed(db: PGlite, now: number) {
  await db.exec(`CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE anon;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (
      id uuid PRIMARY KEY, email text, phone text,
      raw_user_meta_data jsonb DEFAULT '{}', email_confirmed_at timestamptz
    );
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('test.auth_uid', true), '')::uuid
    $$;`);
  for (const file of migrationFiles) await db.exec(readFileSync(`${ROOT}${file}`, "utf8"));

  for (const [name, id] of Object.entries(IDS)) {
    await db.query("INSERT INTO auth.users(id, email, email_confirmed_at) VALUES ($1, $2, now())", [
      id,
      `${name}@test`,
    ]);
  }
  await db.query(
    `INSERT INTO public.bars(id, name, slug, join_code, owner_id, created_at)
     VALUES ('bar-a', 'A', 'a', '100001', $1, 1), ('bar-b', 'B', 'b', '100002', $2, 1)`,
    [OWNER, OWNER_B],
  );
  await db.query(
    `INSERT INTO public.profiles(id, bar_id, full_name, phone, email) VALUES
      ($1, 'bar-a', 'Owner', '0712345678', 'o@test'),
      ($2, 'bar-a', 'Staff', '0712345679', 's@test'),
      ($3, 'bar-b', 'Owner B', '0712345680', 'b@test'),
      ($4, NULL, 'Admin', '', 'a@test')
     ON CONFLICT (id) DO UPDATE SET bar_id = EXCLUDED.bar_id,
       full_name = EXCLUDED.full_name, phone = EXCLUDED.phone, email = EXCLUDED.email`,
    [OWNER, STAFF, OWNER_B, ADMIN],
  );
  await db.query(
    `INSERT INTO public.user_roles(user_id, role) VALUES
      ($1, 'owner'), ($2, 'staff'), ($3, 'owner'), ($4, 'admin')
     ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role`,
    [OWNER, STAFF, OWNER_B, ADMIN],
  );
  await db.query(
    `INSERT INTO public.drinks(
      id, bar_id, name, size, full_price, half_price, quarter_price,
      stock_ml, open, divisible, keg, goods
     ) VALUES ('drink-a', 'bar-a', 'Drink', 1000, 100, 50, 25, 10000, 10000, 1, 0, 0)`,
  );
  await db.query(
    `INSERT INTO public.subscriptions(
      bar_id, status, trial_ends_at, current_period_end, updated_at
     ) VALUES ('bar-a', 'active', NULL, $1, $2), ('bar-b', 'active', NULL, $3, $4)`,
    [now + 10 * DAY, now, now + 10 * DAY, now],
  );
  await db.query(
    `INSERT INTO public.bar_money_cutover(
      bar_id, cutover_at, cash_opening, mpesa_opening, counted_by, note
     ) VALUES ('bar-a', $1, 1000, 0, $2, 'test')`,
    [now - 100_000, OWNER],
  );
  await db.query(
    `INSERT INTO public.shifts(id, bar_id, user_id, user_name, open_at)
     VALUES ('shift-a', 'bar-a', $1, 'Staff', $2)`,
    [STAFF, now - 1_000],
  );
}

async function withDatabase(run: (db: PGlite, now: number) => Promise<void>) {
  const db = new PGlite();
  const now = Date.now();
  try {
    await seed(db, now);
    await run(db, now);
  } finally {
    await db.close();
  }
}

function saleSql(operation: string, pay = "cash", customer = "") {
  return `SELECT public.record_sale_timed(
    'drink-a', 'full', 1, '${pay}', '${customer}', '', '${operation}', '',
    $1, $2, 'shift-a'
  ) AS result`;
}

describe("prepaid subscriptions and payments", () => {
  it("reconciles manual, legacy, and verified STK payments without duplicate access", async () => {
    await withDatabase(async (db, now) => {
      const packages = (await serviceRpc(
        db,
        "SELECT public.list_subscription_packages() AS result",
      )) as unknown as Array<Record<string, unknown>>;
      expect(packages).toHaveLength(5);
      expect(packages.map((item) => item["id"])).toEqual(["1d", "3d", "5d", "7d", "30d"]);
      await expect(
        rpc(db, OWNER, "SELECT public.list_subscription_packages() AS result"),
      ).rejects.toThrow("permission denied");
      const staffSubscriptions = await asUser(db, STAFF, () =>
        db.query("SELECT * FROM public.subscriptions"),
      );
      const staffPayments = await asUser(db, STAFF, () =>
        db.query("SELECT * FROM public.payments"),
      );
      expect(staffSubscriptions.rows).toHaveLength(0);
      expect(staffPayments.rows).toHaveLength(0);

      const manual = await rpc(
        db,
        OWNER,
        "SELECT public.create_manual_payment_request('1d', 'abcd-1234') AS result",
      );
      expect(manual).toMatchObject({ status: "pending", amount_ksh: 35, package_id: "1d" });
      const duplicate = await rpc(
        db,
        OWNER,
        "SELECT public.create_manual_payment_request('1d', 'ABCD1234') AS result",
      );
      expect(duplicate).toMatchObject({ already: true, payment_id: manual["payment_id"] });
      await expect(
        rpc(db, STAFF, "SELECT public.create_manual_payment_request('1d', 'STAFF1') AS result"),
      ).rejects.toThrow("Owner access");
      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.review_manual_payment('${manual["payment_id"]}', 'approve', '') AS result`,
        ),
      ).rejects.toThrow("administrator");

      const reviewed = await rpc(
        db,
        ADMIN,
        `SELECT public.review_manual_payment('${manual["payment_id"]}', 'approve', '', '1d') AS result`,
      );
      expect(reviewed).toMatchObject({ ok: true, status: "paid", package_id: "1d" });
      const replay = await rpc(
        db,
        ADMIN,
        `SELECT public.review_manual_payment('${manual["payment_id"]}', 'approve', '', '1d') AS result`,
      );
      expect(replay).toMatchObject({ already: true, period_end: reviewed["period_end"] });

      await db.query(
        `INSERT INTO public.payments(
          id, bar_id, amount, mpesa_ref, phone, status, verified_by, created_at
         ) VALUES ('legacy-pay', 'bar-a', 35, 'LEGACY1', '254712345678', 'pending', 'manual', $1)`,
        [now],
      );
      await expect(
        rpc(
          db,
          ADMIN,
          "SELECT public.review_manual_payment('legacy-pay', 'approve', '') AS result",
        ),
      ).rejects.toThrow("explicit package");
      await expect(
        rpc(
          db,
          ADMIN,
          "SELECT public.review_manual_payment('legacy-pay', 'approve', '', '3d') AS result",
        ),
      ).rejects.toThrow("amount");
      expect(
        await rpc(
          db,
          ADMIN,
          "SELECT public.review_manual_payment('legacy-pay', 'approve', '', '1d') AS result",
        ),
      ).toMatchObject({ ok: true, package_id: "1d" });

      const stk = await rpc(
        db,
        OWNER,
        "SELECT public.create_stk_payment_request('1d', '0712345678') AS result",
      );
      const paymentId = String(stk["payment_id"]);
      await rpc(
        db,
        OWNER,
        `SELECT public.attach_stk_checkout('${paymentId}', 'ws_CO_test') AS result`,
      );
      await expect(
        rpc(
          db,
          ADMIN,
          `SELECT public.review_manual_payment('${paymentId}', 'approve', '', '1d') AS result`,
        ),
      ).rejects.toThrow("verified M-Pesa");
      expect(
        await serviceRpc(
          db,
          "SELECT public.apply_verified_stk_payment('ws_CO_test', 0, 'QK123456', 34, '254712345678') AS result",
        ),
      ).toMatchObject({ ok: false });
      expect(
        await serviceRpc(
          db,
          "SELECT public.apply_verified_stk_payment('ws_CO_test', 0, 'QK123456', 35, '0712345679') AS result",
        ),
      ).toMatchObject({ ok: false });
      expect(
        await serviceRpc(
          db,
          "SELECT public.apply_verified_stk_payment('ws_CO_test', 0, 'QK123456', 35, '0712345678') AS result",
        ),
      ).toMatchObject({ ok: true, already: false });
      expect(
        await serviceRpc(
          db,
          "SELECT public.apply_verified_stk_payment('ws_CO_test', 0, 'QK123456', 35, '254712345678') AS result",
        ),
      ).toMatchObject({ already: true });
      expect(
        await serviceRpc(
          db,
          "SELECT public.apply_verified_stk_payment('ws_CO_test', 0, 'DIFFERENT', 35, '254712345678') AS result",
        ),
      ).toMatchObject({ ok: false });

      const failed = await rpc(
        db,
        OWNER,
        "SELECT public.create_stk_payment_request('1d', '0712345678') AS result",
      );
      await rpc(
        db,
        OWNER,
        `SELECT public.attach_stk_checkout('${failed["payment_id"]}', 'ws_CO_failed') AS result`,
      );
      expect(
        await serviceRpc(
          db,
          "SELECT public.apply_verified_stk_payment('ws_CO_failed', 1032, '', 35, '254712345678') AS result",
        ),
      ).toMatchObject({ status: "failed" });
      expect(
        await serviceRpc(
          db,
          "SELECT public.apply_verified_stk_payment('ws_CO_failed', 0, 'QK999999', 35, '254712345678') AS result",
        ),
      ).toMatchObject({ ok: false });
    });
  }, 30_000);

  it("keeps open-shift sales and returns while blocking new work after expiry", async () => {
    await withDatabase(async (db, now) => {
      const dayPayload = JSON.stringify({
        operationId: "owner-day-1",
        occurredAt: now - 2_000,
        syncedAt: now,
      });
      expect(
        await rpc(
          db,
          OWNER,
          "SELECT public.run_bar_operation('owner-day-1', 'new_day', $1::jsonb) AS result",
          [dayPayload],
        ),
      ).toMatchObject({ ok: true });
      const original = await rpc(db, STAFF, saleSql("expiry-sale", "deni", "kamau"), [
        now - 500,
        now,
      ]);
      expect(original["sale_id"]).toBeDefined();
      await db.query(
        "UPDATE public.subscriptions SET current_period_end = $1, status = 'active' WHERE bar_id = 'bar-a'",
        [now - 5 * DAY],
      );

      const replay = await rpc(db, STAFF, saleSql("expiry-sale", "deni", "kamau"), [
        now - 500,
        now,
      ]);
      expect(replay).toMatchObject({ duplicate: true, sale_id: original["sale_id"] });
      expect(await rpc(db, STAFF, saleSql("open-sale-after-expiry"), [now, now])).toMatchObject({
        shift_id: "shift-a",
      });
      await expect(
        rpc(
          db,
          OWNER,
          'SELECT public.record_shift(\'open\', \'\', \'{"cash":"1000","mpesa":"0"}\'::jsonb, 0, 0, 0) AS result',
        ),
      ).rejects.toThrow("new shifts are blocked");
      const offlineShift = JSON.stringify({
        operationId: "offline-after-expiry",
        action: "open",
        counts: { cash: "1000", mpesa: "0" },
        occurredAt: now,
        syncedAt: now,
      });
      await expect(
        rpc(
          db,
          OWNER,
          "SELECT public.run_bar_operation('offline-after-expiry', 'shift', $1::jsonb) AS result",
          [offlineShift],
        ),
      ).rejects.toThrow("new shifts are blocked");
      const receipts = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.offline_operation_receipts WHERE operation_id = 'offline-after-expiry'",
      );
      expect(receipts.rows[0]?.count).toBe(0);

      expect(
        await rpc(
          db,
          OWNER,
          "SELECT public.run_bar_operation('owner-day-1', 'new_day', $1::jsonb) AS result",
          [dayPayload],
        ),
      ).toMatchObject({ duplicate: true });
      await expect(
        rpc(
          db,
          OWNER,
          "SELECT public.run_bar_operation('owner-day-2', 'new_day', $1::jsonb) AS result",
          [JSON.stringify({ operationId: "owner-day-2", occurredAt: now, syncedAt: now })],
        ),
      ).rejects.toThrow("owner desk is locked");
      await expect(
        rpc(
          db,
          OWNER,
          "SELECT public.run_bar_operation('owner-money-2', 'money', $1::jsonb) AS result",
          [
            JSON.stringify({
              operationId: "owner-money-2",
              category: "Cash added",
              account: "cash",
              amount: 10,
              note: "locked",
              occurredAt: now,
              syncedAt: now,
              shiftId: "shift-a",
            }),
          ],
        ),
      ).rejects.toThrow("owner desk is locked");

      const returned = await rpc(
        db,
        STAFF,
        `SELECT public.save_return_timed($1, 'damaged', '', 'return-after-expiry', $2, $2, 'shift-a') AS result`,
        [original["sale_id"], now],
      );
      expect(returned["reverses_id"]).toBe(original["sale_id"]);
      const debt = await db.query<{ amount: number }>(
        "SELECT amount FROM public.debts WHERE bar_id = 'bar-a' AND name = 'kamau'",
      );
      expect(debt.rows[0]?.amount).toBe(0);
      const reversal = await db.query<{ price: number; reverses_id: number }>(
        "SELECT price, reverses_id FROM public.sales WHERE reverses_id = $1",
        [original["sale_id"]],
      );
      expect(reversal.rows[0]).toMatchObject({ reverses_id: original["sale_id"] });
      expect(reversal.rows[0]?.price).toBeLessThan(0);
      const audit = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.returns",
      );
      expect(audit.rows[0]?.count).toBe(1);

      await db.query(
        "UPDATE public.subscriptions SET current_period_end = $1 WHERE bar_id = 'bar-a'",
        [now - DAY],
      );
      expect(
        await rpc(db, STAFF, "SELECT public.get_subscription_access() AS result"),
      ).toMatchObject({ status: "grace", owner_locked: false, shifts_blocked: false });
      await rpc(db, OWNER, "SELECT public.get_money_statement('bar-a', 0, $1) AS result", [
        now + 1,
      ]);
      await db.query(
        "UPDATE public.subscriptions SET current_period_end = $1 WHERE bar_id = 'bar-a'",
        [now - 3 * DAY],
      );
      expect(
        await rpc(db, STAFF, "SELECT public.get_subscription_access() AS result"),
      ).toMatchObject({ status: "owner_locked", owner_locked: true, shifts_blocked: false });
      await expect(
        rpc(db, OWNER, "SELECT public.get_money_statement('bar-a', 0, $1) AS result", [now + 1]),
      ).rejects.toThrow("owner desk and reports are locked");
      expect(
        await rpc(
          db,
          OWNER,
          'SELECT public.record_shift(\'open\', \'\', \'{"cash":"1000","mpesa":"0"}\'::jsonb, 0, 0, 0) AS result',
        ),
      ).toHaveProperty("id");
      await db.query(
        "UPDATE public.subscriptions SET current_period_end = $1 WHERE bar_id = 'bar-a'",
        [now - 5 * DAY],
      );
      expect(
        await rpc(db, STAFF, "SELECT public.get_subscription_access() AS result"),
      ).toMatchObject({ status: "shifts_blocked", owner_locked: true, shifts_blocked: true });
      await db.query("UPDATE public.shifts SET close_at = $1 WHERE id = 'shift-a'", [now - 500]);
      await expect(
        db.query("UPDATE public.shifts SET close_at = NULL WHERE id = 'shift-a'"),
      ).rejects.toThrow("new shifts are blocked");
    });
  }, 30_000);

  it("starts one seven-day trial for a new bar and opens payments after expiry", async () => {
    await withDatabase(async (db, now) => {
      await db.query(
        "INSERT INTO auth.users(id, email, email_confirmed_at) VALUES ($1, $2, now())",
        [NEW_OWNER, "new-owner@test"],
      );
      // The schema's auth-user trigger creates the profile automatically.
      await db.query("UPDATE public.profiles SET phone = '0712345681' WHERE id = $1", [NEW_OWNER]);

      const created = await rpc(
        db,
        NEW_OWNER,
        "SELECT public.create_bar_account('Trial Bar', 'club', 'stk') AS result",
      );
      expect(created).toMatchObject({
        status: "trial",
        trial_days: 7,
        prepaid_required: true,
        role: "owner",
      });
      const barId = String(created["bar_id"]);
      const subscription = await db.query<{
        bar_id: string;
        status: string;
        trial_ends_at: number;
        current_period_end: number | null;
        price_cents: number;
        plan: string;
        pay_mode: string;
        updated_at: number;
      }>(
        "SELECT bar_id, status, trial_ends_at, current_period_end, price_cents, plan, pay_mode, updated_at FROM public.subscriptions WHERE bar_id = $1",
        [barId],
      );
      expect(subscription.rows[0]).toMatchObject({
        bar_id: barId,
        status: "trial",
        current_period_end: null,
        price_cents: 0,
        plan: "small",
        pay_mode: "manual",
      });
      const trial = subscription.rows[0];
      expect(trial).toBeDefined();
      expect(trial!.trial_ends_at - trial!.updated_at).toBe(7 * DAY);
      expect(created["trial_ends_at"]).toBe(trial!.trial_ends_at);
      expect(
        await rpc(db, NEW_OWNER, "SELECT public.get_subscription_access() AS result"),
      ).toMatchObject({
        status: "trial",
        owner_locked: false,
        shifts_blocked: false,
      });

      await expect(
        rpc(db, NEW_OWNER, "SELECT public.create_manual_payment_request('1d', 'EARLY1') AS result"),
      ).rejects.toThrow("free trial");
      await expect(
        rpc(
          db,
          NEW_OWNER,
          "SELECT public.create_stk_payment_request('1d', '0712345681') AS result",
        ),
      ).rejects.toThrow("free trial");
      await expect(
        serviceRpc(db, "SELECT public.apply_subscription_package($1, '1d', $2) AS result", [
          barId,
          now,
        ]),
      ).rejects.toThrow("free trial");
      await expect(
        serviceRpc(
          db,
          "SELECT public.admin_set_subscription_server($1::uuid, $2, 'activate', 30, NULL) AS result",
          [ADMIN, barId],
        ),
      ).rejects.toThrow("free trial");

      // A pre-existing pending request cannot be activated by an administrator
      // while the trial is live; rejection and failure reconciliation remain possible.
      await db.query(
        `INSERT INTO public.payments(
          id, bar_id, amount, mpesa_ref, phone, status, verified_by, package_id, package_days, created_at
         ) VALUES ('trial-manual-fixture', $1, 35, 'TRIALFIX', '254712345681', 'pending', 'manual', '1d', 1, $2)`,
        [barId, now],
      );
      await expect(
        rpc(
          db,
          ADMIN,
          "SELECT public.review_manual_payment('trial-manual-fixture', 'approve', '', '1d') AS result",
        ),
      ).rejects.toThrow("free trial");
      expect(
        await db.query("SELECT status FROM public.subscriptions WHERE bar_id = $1", [barId]),
      ).toMatchObject({ rows: [{ status: "trial" }] });
      expect(
        await db.query("SELECT status FROM public.payments WHERE id = 'trial-manual-fixture'"),
      ).toMatchObject({ rows: [{ status: "pending" }] });

      await db.query(
        `INSERT INTO public.payments(
          id, bar_id, amount, phone, status, verified_by, package_id, package_days, checkout_id, created_at
         ) VALUES ('trial-stk-fixture', $1, 35, '254712345681', 'pending', 'stk', '1d', 1, 'ws_CO_trial_early', $2)`,
        [barId, now],
      );
      await expect(
        serviceRpc(
          db,
          "SELECT public.apply_verified_stk_payment('ws_CO_trial_early', 0, 'QKEARLY1', 35, '0712345681') AS result",
        ),
      ).rejects.toThrow("free trial");
      expect(
        await db.query("SELECT status FROM public.payments WHERE id = 'trial-stk-fixture'"),
      ).toMatchObject({ rows: [{ status: "pending" }] });
      expect(
        await db.query("SELECT status FROM public.subscriptions WHERE bar_id = $1", [barId]),
      ).toMatchObject({ rows: [{ status: "trial" }] });

      await expect(
        rpc(db, NEW_OWNER, "SELECT public.create_bar_account('Second Trial') AS result"),
      ).rejects.toThrow("already has a bar role");

      // Once the trial is in its existing grace window, the original manual and
      // verified STK payment flows work without backfilling or changing other bars.
      await db.query("UPDATE public.subscriptions SET trial_ends_at = $1 WHERE bar_id = $2", [
        now - DAY,
        barId,
      ]);
      expect(
        await rpc(db, NEW_OWNER, "SELECT public.get_subscription_access() AS result"),
      ).toMatchObject({
        status: "grace",
        owner_locked: false,
      });
      const manual = await rpc(
        db,
        NEW_OWNER,
        "SELECT public.create_manual_payment_request('1d', 'AFTER1') AS result",
      );
      expect(manual).toMatchObject({ status: "pending", amount_ksh: 35 });
      expect(
        await rpc(
          db,
          ADMIN,
          `SELECT public.review_manual_payment('${manual["payment_id"]}', 'approve', '', '1d') AS result`,
        ),
      ).toMatchObject({ ok: true, status: "paid" });

      const stk = await rpc(
        db,
        NEW_OWNER,
        "SELECT public.create_stk_payment_request('1d', '0712345681') AS result",
      );
      await rpc(
        db,
        NEW_OWNER,
        `SELECT public.attach_stk_checkout('${stk["payment_id"]}', 'ws_CO_trial_after') AS result`,
      );
      expect(
        await serviceRpc(
          db,
          "SELECT public.apply_verified_stk_payment('ws_CO_trial_after', 0, 'QKTRIAL1', 35, '0712345681') AS result",
        ),
      ).toMatchObject({ ok: true, already: false });
      expect(
        await db.query("SELECT status FROM public.subscriptions WHERE bar_id = $1", [barId]),
      ).toMatchObject({ rows: [{ status: "active" }] });
    });
  }, 30_000);

  it("converts pack sales, restocks, waste, stocktakes, and returns exactly", async () => {
    await withDatabase(async (db, now) => {
      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, shot_ml, shot_price, cost,
          stock_ml, open, goods, keg, product_type, unit, sub_unit
        ) VALUES (
          'pack-a', 'bar-a', 'Soda pack', 20, 300, 1, 15, 220,
          72, 3.6, 1, 0, 'pack', 'pack', 'piece'
        )`,
      );
      const offlinePayload = {
        operationId: "pack-offline-save",
        reason: "Audit test product save",
        category: "pack",
        name: "Offline pack",
        size: 20,
        fullPrice: 300,
        halfPrice: 0,
        quarterPrice: 0,
        shotMl: 1,
        shotPrice: 15,
        cost: 220,
        initialStock: 3,
        initialPieces: 12,
        barrels: 0,
        unit: "pack",
        subUnit: "piece",
        sellSingle: true,
        sellPack: true,
        divisible: false,
        cups: [],
      };
      await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation('pack-offline-save', 'product_save', $1::jsonb) AS result",
        [JSON.stringify(offlinePayload)],
      );
      const offlineRow = (
        await db.query<{
          id: string;
          stock_ml: string;
          open: string;
          product_type: string;
        }>("SELECT id, stock_ml, open, product_type FROM public.drinks WHERE name = 'Offline pack'")
      ).rows[0]!;
      expect(offlineRow).toMatchObject({
        stock_ml: "72.000",
        open: "3.600",
        product_type: "pack",
      });

      await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation('pack-price-only', 'product_save', $1::jsonb) AS result",
        [
          JSON.stringify({
            ...offlinePayload,
            id: offlineRow.id,
            fullPrice: 330,
            updateStock: false,
            operationId: "pack-price-only",
          }),
        ],
      );
      expect(
        (
          await db.query("SELECT stock_ml, open, full_price FROM public.drinks WHERE id = $1", [
            offlineRow.id,
          ])
        ).rows[0],
      ).toEqual({ stock_ml: "72.000", open: "3.600", full_price: 330 });

      const replay = await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation('pack-offline-save', 'product_save', $1::jsonb) AS result",
        [JSON.stringify(offlinePayload)],
      );
      expect(replay).toMatchObject({ duplicate: true });
      expect(
        (
          await db.query("SELECT stock_ml, full_price FROM public.drinks WHERE id = $1", [
            offlineRow.id,
          ])
        ).rows[0],
      ).toEqual({ stock_ml: "72.000", full_price: 330 });

      await expect(
        rpc(
          db,
          OWNER,
          "SELECT public.run_bar_operation('pack-fractional', 'product_save', $1::jsonb) AS result",
          [
            JSON.stringify({
              ...offlinePayload,
              initialStock: 1.5,
              operationId: "pack-fractional",
            }),
          ],
        ),
      ).rejects.toThrow("whole packs");

      const sale = await rpc(
        db,
        STAFF,
        `SELECT public.record_sale_timed(
          p_drink => 'pack-a', p_size => 'sub', p_qty => 20, p_pay => 'cash',
          p_who => '', p_round => '', p_oid => 'pack-sale', p_phone => '',
          p_occurred_at => $1, p_synced_at => $2, p_shift_id => 'shift-a'
        ) AS result`,
        [now, now + 1_000],
      );
      expect(sale).toMatchObject({ price: 300, pour_ml: 20, stock_ml: 52 });

      await rpc(
        db,
        STAFF,
        `SELECT public.record_restock_funded(
          p_drink => 'pack-a', p_qty => 2, p_note => '', p_oid => 'pack-restock',
          p_supplier => '', p_unit_cost => NULL, p_funding => 'owner', p_amount => 0,
          p_occurred_at => $1, p_synced_at => $2, p_shift_id => 'shift-a'
        ) AS result`,
        [now + 2_000, now + 3_000],
      );
      await rpc(
        db,
        STAFF,
        `SELECT public.record_waste(
        'pack-a', 0.6, 'broken pieces', 'pack-waste', 'breakage'
      ) AS result`,
      );
      expect(
        (await db.query("SELECT stock_ml FROM public.drinks WHERE id = 'pack-a'")).rows[0],
      ).toEqual({
        stock_ml: "80.000",
      });

      await rpc(
        db,
        OWNER,
        `SELECT public.save_stocktake('{"pack-a":3.6}'::jsonb, 'pack count') AS result`,
      );
      expect(
        (await db.query("SELECT stock_ml, open FROM public.drinks WHERE id = 'pack-a'")).rows[0],
      ).toEqual({
        stock_ml: "72.000",
        open: "3.600",
      });

      const returned = await rpc(
        db,
        STAFF,
        `SELECT public.record_return_timed(
          $1, 'returned', '', 'pack-return', $2, $3, 'shift-a'
        ) AS result`,
        [sale["sale_id"], now + 4_000, now + 5_000],
      );
      expect(returned).toMatchObject({ pour_ml: -20 });
      const rows = await db.query<{
        price: number;
        pour_ml: string;
        cost_per_unit: string;
        reverses_id: number | null;
      }>(
        "SELECT price, pour_ml, cost_per_unit, reverses_id FROM public.sales WHERE drink = 'pack-a' ORDER BY id",
      );
      expect(rows.rows).toHaveLength(2);
      expect(rows.rows[0]).toMatchObject({
        price: 300,
        pour_ml: "20.000",
        cost_per_unit: "11.000000",
      });
      expect(rows.rows[1]).toMatchObject({
        price: -300,
        pour_ml: "-20.000",
        cost_per_unit: "11.000000",
      });
      expect(rows.rows[1]?.reverses_id).toBe(sale["sale_id"]);
      expect(
        (await db.query("SELECT stock_ml FROM public.drinks WHERE id = 'pack-a'")).rows[0],
      ).toEqual({
        stock_ml: "92.000",
      });
    });
  }, 30_000);

  it("enforces whole-pack selling and calculates full-pack stocktake profit", async () => {
    await withDatabase(async (db, now) => {
      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, shot_ml, shot_price, cost,
          stock_ml, open, goods, keg, product_type, unit, sub_unit
        ) VALUES
          ('pack-whole', 'bar-a', 'Whole pack', 20, 300, 0, 0, 220,
           40, 2, 1, 0, 'pack', 'pack', 'piece'),
          ('pack-profit', 'bar-a', 'Profit pack', 20, 300, 1, 15, 220,
           40, 2, 1, 0, 'pack', 'pack', 'piece')`,
      );

      const whole = await rpc(
        db,
        STAFF,
        `SELECT public.record_sale_timed(
          p_drink => 'pack-whole', p_size => 'unit', p_qty => 1, p_pay => 'deni',
          p_who => 'Kamau', p_round => '', p_oid => 'pack-whole-debt', p_phone => '',
          p_occurred_at => $1, p_synced_at => $2, p_shift_id => 'shift-a'
        ) AS result`,
        [now, now + 1_000],
      );
      expect(whole).toMatchObject({ price: 300, pour_ml: 20, stock_ml: 20 });
      expect(
        (
          await db.query(
            "SELECT amount FROM public.debts WHERE bar_id = 'bar-a' AND name = 'Kamau'",
          )
        ).rows[0],
      ).toEqual({ amount: 300 });

      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.record_sale_timed(
            p_drink => 'pack-whole', p_size => 'sub', p_qty => 1, p_pay => 'cash',
            p_who => '', p_round => '', p_oid => 'pack-whole-sub', p_phone => '',
            p_occurred_at => $1, p_synced_at => $2, p_shift_id => 'shift-a'
          ) AS result`,
          [now + 2_000, now + 3_000],
        ),
      ).rejects.toThrow("Set a price");

      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.record_restock_funded(
            p_drink => 'pack-whole', p_qty => 0.5, p_note => '', p_oid => 'pack-whole-fractional',
            p_supplier => '', p_unit_cost => NULL, p_funding => 'owner', p_amount => 0,
            p_occurred_at => $1, p_synced_at => $2, p_shift_id => 'shift-a'
          ) AS result`,
          [now + 2_000, now + 3_000],
        ),
      ).rejects.toThrow("whole packs");

      await rpc(
        db,
        STAFF,
        `SELECT public.record_return_timed(
          $1, 'returned', '', 'pack-whole-return', $2, $3, 'shift-a'
        ) AS result`,
        [whole["sale_id"], now + 4_000, now + 5_000],
      );
      expect(
        (
          await db.query(
            "SELECT amount FROM public.debts WHERE bar_id = 'bar-a' AND name = 'Kamau'",
          )
        ).rows[0],
      ).toEqual({ amount: 0 });

      await db.query("UPDATE public.drinks SET full_price = 0 WHERE id = 'pack-whole'");
      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.record_sale_timed(
            p_drink => 'pack-whole', p_size => 'unit', p_qty => 1, p_pay => 'cash',
            p_who => '', p_round => '', p_oid => 'pack-whole-zero', p_phone => '',
            p_occurred_at => $1, p_synced_at => $2, p_shift_id => 'shift-a'
          ) AS result`,
          [now + 6_000, now + 7_000],
        ),
      ).rejects.toThrow("Set a price");

      await rpc(
        db,
        STAFF,
        `SELECT public.record_sale_timed(
          p_drink => 'pack-profit', p_size => 'sub', p_qty => 20, p_pay => 'cash',
          p_who => '', p_round => '', p_oid => 'pack-profit-sale', p_phone => '',
          p_occurred_at => $1, p_synced_at => $2, p_shift_id => 'shift-a'
        ) AS result`,
        [now + 8_000, now + 9_000],
      );
      const take = await rpc(
        db,
        OWNER,
        `SELECT public.save_stocktake('{"pack-profit":1}'::jsonb, 'profit count') AS result`,
      );
      expect(take).toMatchObject({
        cogs: 220,
        consumed_units: 1,
        profit_min: 80,
        profit_max: 80,
        variance_ok: true,
      });
      expect(
        (await db.query("SELECT stock_ml, open FROM public.drinks WHERE id = 'pack-profit'"))
          .rows[0],
      ).toEqual({ stock_ml: "20.000", open: "1.000" });
    });
  }, 30_000);

  it("preserves loose pieces when a pack size has a repeating decimal equivalent", async () => {
    await withDatabase(async (db, now) => {
      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, shot_ml, shot_price, cost,
          stock_ml, open, goods, keg, product_type, unit, sub_unit
        ) VALUES (
          'pack-third', 'bar-a', 'Three piece pack', 3, 300, 1, 50, 30,
          3, 1, 1, 0, 'pack', 'pack', 'piece'
        ),
        (
          'pack-third-offline', 'bar-a', 'Offline three piece pack', 3, 300, 1, 50, 30,
          3, 1, 1, 0, 'pack', 'pack', 'piece'
        )`,
      );

      await rpc(
        db,
        STAFF,
        `SELECT public.record_waste(
          'pack-third', 1.0 / 3, 'one loose piece', 'pack-third-waste', 'breakage'
        ) AS result`,
      );
      expect(
        (await db.query("SELECT stock_ml FROM public.drinks WHERE id = 'pack-third'")).rows[0],
      ).toEqual({ stock_ml: "2.000" });

      const offlineWastePayload = {
        operationId: "pack-third-offline-waste",
        drinkId: "pack-third-offline",
        quantity: 1 / 3,
        note: "one loose piece offline",
        reason: "breakage",
        occurredAt: now + 1_000,
        syncedAt: now + 2_000,
        shiftId: "shift-a",
      };
      await rpc(
        db,
        STAFF,
        "SELECT public.run_bar_operation('pack-third-offline-waste', 'waste', $1::jsonb) AS result",
        [JSON.stringify(offlineWastePayload)],
      );
      expect(
        (await db.query("SELECT stock_ml FROM public.drinks WHERE id = 'pack-third-offline'"))
          .rows[0],
      ).toEqual({ stock_ml: "2.000" });
      expect(
        await rpc(
          db,
          STAFF,
          "SELECT public.run_bar_operation('pack-third-offline-waste', 'waste', $1::jsonb) AS result",
          [JSON.stringify(offlineWastePayload)],
        ),
      ).toMatchObject({ duplicate: true });
      expect(
        (await db.query("SELECT stock_ml FROM public.drinks WHERE id = 'pack-third-offline'"))
          .rows[0],
      ).toEqual({ stock_ml: "2.000" });

      await rpc(
        db,
        OWNER,
        `SELECT public.save_stocktake('{"pack-third":0.3333333333333333}'::jsonb, 'one left') AS result`,
      );
      expect(
        (await db.query("SELECT stock_ml, open FROM public.drinks WHERE id = 'pack-third'"))
          .rows[0],
      ).toEqual({ stock_ml: "1.000", open: "0.333" });
    });
  }, 30_000);

  it("creates food through receipt saves and protects sold food structure", async () => {
    await withDatabase(async (db, now) => {
      const payload = {
        operationId: "food-save",
        reason: "Audit test food save",
        category: "food",
        name: "Food portions",
        foodMode: "portion",
        cups: [
          { label: "Half", ml: 0.5, price: 100 },
          { label: "Full", ml: 1, price: 180 },
        ],
        initialStock: 4,
        foodTotalCost: 200,
        updateStock: true,
        occurredAt: now,
        shiftId: "shift-a",
      };
      await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation('food-save', 'product_save', $1::jsonb) AS result",
        [JSON.stringify(payload)],
      );
      const row = (
        await db.query<{
          id: string;
          stock_ml: string;
          open: string;
          product_type: string;
          food_mode: string;
          food_unit_cost: string;
        }>("SELECT * FROM public.drinks WHERE name = 'Food portions'")
      ).rows[0]!;
      expect(row).toMatchObject({
        stock_ml: "4.000",
        open: "4.000",
        product_type: "food",
        food_mode: "portion",
        food_unit_cost: "50.000000",
      });

      const sale = await rpc(
        db,
        STAFF,
        `SELECT public.record_sale_timed(
          $1, 'food1', 2, 'cash', '', '', 'food-portion-sale', '',
          $2, $3, 'shift-a'
        ) AS result`,
        [row.id, now + 1_000, now + 2_000],
      );
      expect(sale).toMatchObject({ price: 360, pour_ml: 2, stock_ml: 2 });

      await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation('food-price', 'product_save', $1::jsonb) AS result",
        [
          JSON.stringify({
            ...payload,
            operationId: "food-price",
            id: row.id,
            cups: [
              { label: "Half", ml: 0.5, price: 110 },
              { label: "Full", ml: 1, price: 200 },
            ],
            initialStock: 999,
            foodTotalCost: 0,
            updateStock: false,
          }),
        ],
      );
      expect(
        (await db.query("SELECT stock_ml, open, cups FROM public.drinks WHERE id = $1", [row.id]))
          .rows[0],
      ).toMatchObject({ stock_ml: "2.000", open: "4.000" });

      await expect(
        rpc(
          db,
          OWNER,
          "SELECT public.run_bar_operation('food-structure', 'product_save', $1::jsonb) AS result",
          [
            JSON.stringify({
              ...payload,
              operationId: "food-structure",
              id: row.id,
              cups: [{ label: "Half", ml: 0.75, price: 110 }],
              updateStock: false,
            }),
          ],
        ),
      ).rejects.toThrow("locked after the first sale");
      await expect(
        rpc(
          db,
          OWNER,
          "SELECT public.run_bar_operation('food-remove', 'product_remove', $1::jsonb) AS result",
          [JSON.stringify({ operationId: "food-remove", id: row.id })],
        ),
      ).rejects.toThrow("sales history");
      await expect(
        rpc(
          db,
          STAFF,
          "SELECT public.run_bar_operation('food-staff-save', 'product_save', $1::jsonb) AS result",
          [JSON.stringify({ ...payload, operationId: "food-staff-save" })],
        ),
      ).rejects.toThrow("Owner access");
    });
  }, 30_000);

  it("records weighed food sales, returns, and duplicate offline replay exactly", async () => {
    await withDatabase(async (db, now) => {
      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, cost, stock_ml, open, goods, keg,
          product_type, unit, cups, food_mode, food_unit_cost
        ) VALUES (
          'food-weight', 'bar-a', 'Weighted food', 1, 200, 100, 10, 10, 1, 0,
          'food', 'kg', '[{"label":"Per kg","ml":1,"price":200,"customWeight":true}]'::jsonb,
          'weight', 100
        )`,
      );
      const sale = await rpc(
        db,
        STAFF,
        `SELECT public.record_food_sale_timed(
          'food-weight', 'food0', 1, 'cash', '', '', 'food-weight-sale', '',
          $1, $2, 'shift-a', 0.75
        ) AS result`,
        [now, now + 1_000],
      );
      expect(sale).toMatchObject({ price: 150, pour_ml: 0.75, stock_ml: 9.25 });
      expect(
        (
          await db.query(
            "SELECT cost_per_unit FROM public.sales WHERE drink = 'food-weight' ORDER BY id DESC LIMIT 1",
          )
        ).rows[0],
      ).toEqual({ cost_per_unit: "100.000000" });

      const returned = await rpc(
        db,
        STAFF,
        `SELECT public.record_return_timed(
          $1, 'returned', '', 'food-weight-return', $2, $3, 'shift-a'
        ) AS result`,
        [sale["sale_id"], now + 2_000, now + 3_000],
      );
      expect(returned).toMatchObject({ pour_ml: -0.75 });
      expect(
        (await db.query("SELECT stock_ml FROM public.drinks WHERE id = 'food-weight'")).rows[0],
      ).toEqual({ stock_ml: "10.000" });

      const offlinePayload = {
        operationId: "food-weight-offline",
        drinkId: "food-weight",
        size: "food0",
        quantity: 1,
        payment: "cash",
        customer: "",
        phone: "",
        round: "food-round",
        weightKg: 0.5,
        foodMode: "weight",
        occurredAt: now + 4_000,
        syncedAt: now + 5_000,
        shiftId: "shift-a",
      };
      const first = await rpc(
        db,
        STAFF,
        "SELECT public.run_bar_operation('food-weight-offline', 'sale', $1::jsonb) AS result",
        [JSON.stringify(offlinePayload)],
      );
      expect(first).toMatchObject({ price: 100, pour_ml: 0.5, stock_ml: 9.5 });
      const replay = await rpc(
        db,
        STAFF,
        "SELECT public.run_bar_operation('food-weight-offline', 'sale', $1::jsonb) AS result",
        [JSON.stringify(offlinePayload)],
      );
      expect(replay).toMatchObject({ duplicate: true });
      expect(
        (await db.query("SELECT stock_ml FROM public.drinks WHERE id = 'food-weight'")).rows[0],
      ).toEqual({ stock_ml: "9.500" });
      expect(
        (
          await db.query(
            "SELECT count(*)::int AS count FROM public.sales WHERE drink = 'food-weight'",
          )
        ).rows[0],
      ).toEqual({ count: 3 });
      await expect(
        rpc(
          db,
          STAFF,
          "SELECT public.run_bar_operation('food-weight-offline', 'sale', $1::jsonb) AS result",
          [JSON.stringify({ ...offlinePayload, weightKg: 0.6 })],
        ),
      ).rejects.toThrow("different transaction");

      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, cost, stock_ml, open, goods, keg,
          product_type, unit, cups, food_mode, food_unit_cost
        ) VALUES (
          'food-rounding', 'bar-a', 'Rounding food', 1, 15, 1, 10, 10, 1, 0,
          'food', 'kg', '[{"label":"Per kg","ml":1,"price":15,"customWeight":true}]'::jsonb,
          'weight', 1
        )`,
      );
      const rounding = await rpc(
        db,
        STAFF,
        `SELECT public.record_food_sale_timed(
          'food-rounding', 'food0', 1, 'cash', '', '', 'food-rounding-sale', '',
          $1, $2, 'shift-a', 4.1
        ) AS result`,
        [now + 6_000, now + 7_000],
      );
      expect(rounding).toMatchObject({ price: 62, pour_ml: 4.1 });
    });
  }, 30_000);

  it("weights total-paid restocks and retains small exact food costs", async () => {
    await withDatabase(async (db, now) => {
      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, cost, stock_ml, open, goods, keg,
          product_type, unit, cups, food_mode, food_unit_cost
        ) VALUES (
          'food-average', 'bar-a', 'Average food', 1, 100, 40, 2, 2, 1, 0,
          'food', 'portion', '[{"label":"Full","ml":1,"price":100}]'::jsonb,
          'portion', 40
        )`,
      );
      for (const [quantity, total, operationId, offset] of [
        [2, 120, "food-average-restock-1", 1_000],
        [1, 70, "food-average-restock-2", 2_000],
      ] as const) {
        await rpc(
          db,
          STAFF,
          `SELECT public.record_food_restock_funded(
            'food-average', $1, '', $2, '', $3, 'owner', 0,
            $4, $5, 'shift-a'
          ) AS result`,
          [quantity, operationId, total, now + offset, now + offset + 1],
        );
      }
      expect(
        (
          await db.query(
            "SELECT stock_ml, food_unit_cost FROM public.drinks WHERE id = 'food-average'",
          )
        ).rows[0],
      ).toEqual({ stock_ml: "5.000", food_unit_cost: "54.000000" });
      expect(
        (
          await db.query(
            "SELECT unit_cost, total_cost FROM public.restocks WHERE drink = 'food-average' ORDER BY t",
          )
        ).rows,
      ).toEqual([
        { unit_cost: "60.00", total_cost: "120" },
        { unit_cost: "70.00", total_cost: "70" },
      ]);

      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, cost, stock_ml, open, goods, keg,
          product_type, unit, cups, food_mode, food_unit_cost
        ) VALUES (
          'food-small-cost', 'bar-a', 'Small cost food', 1, 1, 0, 1, 1, 1, 0,
          'food', 'portion', '[{"label":"Full","ml":1,"price":1}]'::jsonb,
          'portion', 0.4
        )`,
      );
      await rpc(
        db,
        OWNER,
        "SELECT public.save_stocktake('{\"food-small-cost\":0.5}'::jsonb) AS result",
      );
      expect(
        (
          await db.query(
            "SELECT totals ->> 'costed_drinks' AS costed FROM public.stocktakes WHERE bar_id = 'bar-a' ORDER BY t DESC LIMIT 1",
          )
        ).rows[0],
      ).toEqual({ costed: "1" });

      const offlineCount = {
        operationId: "food-small-cost-offline-count",
        counts: { "food-small-cost": 0.25 },
        note: "offline count",
        occurredAt: now + 10_000,
        syncedAt: now + 11_000,
        shiftId: "shift-a",
      };
      const counted = await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation($1, 'stocktake', $2::jsonb) AS result",
        [offlineCount.operationId, JSON.stringify(offlineCount)],
      );
      expect(counted).toMatchObject({ consumed_units: 0.25, items_counted: 1 });
      expect(
        (await db.query("SELECT stock_ml, open FROM public.drinks WHERE id = 'food-small-cost'"))
          .rows[0],
      ).toEqual({ stock_ml: "0.250", open: "0.250" });
      const replayed = await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation($1, 'stocktake', $2::jsonb) AS result",
        [offlineCount.operationId, JSON.stringify(offlineCount)],
      );
      expect(replayed).toMatchObject({ duplicate: true });
      expect(
        (await db.query("SELECT stock_ml FROM public.drinks WHERE id = 'food-small-cost'")).rows[0],
      ).toEqual({ stock_ml: "0.250" });
    });
  }, 30_000);

  it("uses total-paid food costing and precise waste and stocktake counts", async () => {
    await withDatabase(async (db, now) => {
      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, cost, stock_ml, open, goods, keg,
          product_type, unit, cups, food_mode, food_unit_cost
        ) VALUES (
          'food-cost', 'bar-a', 'Costed food', 1, 180, 40, 3, 3, 1, 0,
          'food', 'portion',
          '[{"label":"Half","ml":0.5,"price":100},{"label":"Full","ml":1,"price":180}]'::jsonb,
          'portion', 40
        )`,
      );
      await rpc(
        db,
        STAFF,
        `SELECT public.record_food_restock_funded(
          'food-cost', 1.5, '', 'food-restock', '', 300, 'drawer', 300,
          $1, $2, 'shift-a'
        ) AS result`,
        [now + 1_000, now + 2_000],
      );
      expect(
        (
          await db.query(
            "SELECT qty, unit_cost, total_cost FROM public.restocks WHERE drink = 'food-cost'",
          )
        ).rows[0],
      ).toMatchObject({ qty: "1.500", unit_cost: "200.00", total_cost: "300" });
      expect(
        (
          await db.query(
            "SELECT stock_ml, food_unit_cost FROM public.drinks WHERE id = 'food-cost'",
          )
        ).rows[0],
      ).toEqual({ stock_ml: "4.500", food_unit_cost: "93.333333" });

      await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation('food-cost-price-only', 'product_save', $1::jsonb) AS result",
        [
          JSON.stringify({
            operationId: "food-cost-price-only",
            reason: "Correct the food selling prices",
            id: "food-cost",
            category: "food",
            name: "Costed food",
            foodMode: "portion",
            cups: [
              { label: "Half", ml: 0.5, price: 100 },
              { label: "Full", ml: 1, price: 180 },
            ],
            initialStock: 999,
            foodTotalCost: 0,
            updateStock: false,
          }),
        ],
      );
      expect(
        (
          await db.query(
            "SELECT cost, food_unit_cost, stock_ml FROM public.drinks WHERE id = 'food-cost'",
          )
        ).rows[0],
      ).toEqual({ cost: "93.33", food_unit_cost: "93.333333", stock_ml: "4.500" });

      await rpc(
        db,
        STAFF,
        `SELECT public.record_waste('food-cost', 0.25, 'spoiled', 'food-waste', '') AS result`,
      );
      expect(
        (await db.query("SELECT stock_ml FROM public.drinks WHERE id = 'food-cost'")).rows[0],
      ).toEqual({ stock_ml: "4.250" });
      expect(
        (await db.query("SELECT reason FROM public.waste WHERE drink = 'food-cost'")).rows[0],
      ).toEqual({ reason: "spoiled" });
      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.record_waste('food-cost', 0.1, '', 'food-waste-empty', '') AS result`,
        ),
      ).rejects.toThrow("reason");

      const sale = await rpc(
        db,
        STAFF,
        `SELECT public.record_sale_timed(
          'food-cost', 'food0', 1, 'cash', '', '', 'food-cost-sale', '',
          $1, $2, 'shift-a'
        ) AS result`,
        [now + 3_000, now + 4_000],
      );
      expect(sale).toMatchObject({ price: 100, pour_ml: 0.5, stock_ml: 3.75 });
      const take = await rpc(
        db,
        OWNER,
        `SELECT public.save_stocktake('{"food-cost":3.75}'::jsonb, 'food count') AS result`,
      );
      expect(take).toMatchObject({
        consumed_units: 0.5,
        cogs: 47,
        variance_ok: true,
        ledger: 100,
      });
      expect(
        (await db.query("SELECT stock_ml, open FROM public.drinks WHERE id = 'food-cost'")).rows[0],
      ).toEqual({ stock_ml: "3.750", open: "3.750" });
      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.record_food_restock_funded(
            'food-cost', 0.0001, '', 'food-bad-restock', '', 1, 'owner', 0,
            $1, $2, 'shift-a'
          ) AS result`,
          [now + 5_000, now + 6_000],
        ),
      ).rejects.toThrow("0.001");
    });
  }, 30_000);
});
