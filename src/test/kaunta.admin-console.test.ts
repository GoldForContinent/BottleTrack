// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const NOW_MS = Date.parse("2026-12-22T12:00:00+03:00");
const NOW = NOW_MS;
const DAY = 86_400_000;
const at = (days = 0, milliseconds = 0) => NOW_MS + days * DAY + milliseconds;
const ADMIN = "00000000-0000-0000-0000-000000000001";
const OWNER_A = "00000000-0000-0000-0000-000000000002";
const OWNER_B = "00000000-0000-0000-0000-000000000003";
const OWNER_C = "00000000-0000-0000-0000-000000000004";
const OWNER_D = "00000000-0000-0000-0000-000000000005";
const NEW_OWNER = "00000000-0000-0000-0000-000000000006";
const MISSING_PHONE_OWNER = "00000000-0000-0000-0000-000000000007";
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

type JsonObject = Record<string, unknown>;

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

async function rpc(db: PGlite, userId: string, sql: string, params: unknown[] = []) {
  return asUser(db, userId, async () => {
    const result = await db.query<{ result: unknown }>(sql, params);
    const value = result.rows[0]?.result;
    if (typeof value === "string") return JSON.parse(value) as JsonObject;
    return (value ?? {}) as JsonObject;
  });
}

async function serviceRpc(db: PGlite, sql: string, params: unknown[] = []) {
  return asService(db, async () => {
    const result = await db.query<{ result: unknown }>(sql, params);
    const value = result.rows[0]?.result;
    if (typeof value === "string") return JSON.parse(value) as JsonObject;
    return (value ?? {}) as JsonObject;
  });
}

function rows(value: JsonObject, key: string): JsonObject[] {
  return (value[key] as JsonObject[] | undefined) ?? [];
}

async function seed(db: PGlite) {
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

  for (const [name, id] of Object.entries({ ADMIN, OWNER_A, OWNER_B, OWNER_C, OWNER_D })) {
    await db.query("INSERT INTO auth.users(id, email, email_confirmed_at) VALUES ($1, $2, now())", [
      id,
      `${name}@test`,
    ]);
  }
  await db.query(
    `INSERT INTO public.bars(id, name, slug, join_code, owner_id, created_at) VALUES
      ('bar-a', 'Alpha', 'alpha', '100001', $1, $5::bigint - 10 * $6::bigint),
      ('bar-b', 'Beta', 'beta', '100002', $2, $5::bigint - 10 * $6::bigint),
      ('bar-c', 'Gamma', 'gamma', '100003', $3, $5::bigint - 10 * $6::bigint),
      ('bar-d', 'Delta', 'delta', '100004', $4, $5::bigint - 10 * $6::bigint)`,
    [OWNER_A, OWNER_B, OWNER_C, OWNER_D, NOW, DAY],
  );
  await db.query(
    `INSERT INTO public.profiles(id, bar_id, full_name, phone, email) VALUES
      ($1, NULL, 'Admin', '', 'admin@test'),
      ($2, 'bar-a', 'Owner A', '0712345678', 'a@test'),
      ($3, 'bar-b', 'Owner B', '', 'b@test'),
      ($4, 'bar-c', 'Owner C', '0712345680', 'c@test'),
      ($5, 'bar-d', 'Owner D', '0712345681', 'd@test')
     ON CONFLICT (id) DO UPDATE SET bar_id = EXCLUDED.bar_id, full_name = EXCLUDED.full_name,
       phone = EXCLUDED.phone, email = EXCLUDED.email`,
    [ADMIN, OWNER_A, OWNER_B, OWNER_C, OWNER_D],
  );
  await db.query(
    `INSERT INTO public.user_roles(user_id, role) VALUES
      ($1, 'admin'), ($2, 'owner'), ($3, 'owner'), ($4, 'owner'), ($5, 'owner')
     ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role`,
    [ADMIN, OWNER_A, OWNER_B, OWNER_C, OWNER_D],
  );
  await db.query(
    `INSERT INTO public.subscriptions(
      bar_id, status, trial_ends_at, current_period_end, price_cents, plan, pay_mode, updated_at
     ) VALUES
      ('bar-a', 'active', NULL, $1, 0, 'small', 'manual', $2),
      ('bar-b', 'trial', $3, NULL, 0, 'small', 'manual', $2),
      ('bar-c', 'active', NULL, $4, 0, 'small', 'manual', $2),
      ('bar-d', 'active', NULL, $1, 0, 'small', 'manual', $2)`,
    [at(10), NOW, at(1), at(-3)],
  );
  await db.query(
    `INSERT INTO public.drinks(id, bar_id, name, size, full_price, half_price, quarter_price, stock_ml)
     VALUES ('drink-a', 'bar-a', 'Drink A', 1000, 100, 50, 25, 10000),
       ('drink-c', 'bar-c', 'Drink C', 1000, 100, 50, 25, 10000),
       ('_internal', 'bar-b', 'Internal system row', 1000, 0, 0, 0, 0)`,
  );
  await db.query(
    `INSERT INTO public.staff_roster(bar_id, full_name, phone) VALUES ('bar-a', 'Staff A', '0712345679')`,
  );
  await db.query(
    `INSERT INTO public.shifts(id, bar_id, user_id, user_name, open_at)
     VALUES ('shift-a', 'bar-a', $1, 'Staff A', $2::bigint - 2 * $3::bigint)`,
    [OWNER_A, NOW, DAY],
  );
  // Fixture rows are inserted directly so the test can isolate read-model
  // behavior from the operational sale and money triggers.
  await db.exec("ALTER TABLE public.sales DISABLE TRIGGER ALL;");
  await db.query(
    `INSERT INTO public.sales(bar_id, t, drink, price, pay, qty, note) VALUES
      ('bar-a', $1::bigint - 3600000, 'drink-a', 100, 'cash', 1, 'Sale'),
      ('bar-c', $1::bigint - 5 * $2::bigint, 'drink-c', 100, 'cash', 1, 'Sale')`,
    [NOW, DAY],
  );
  await db.exec("ALTER TABLE public.sales ENABLE TRIGGER ALL;");
  await db.query(
    `INSERT INTO public.payments(
      id, bar_id, amount, mpesa_ref, status, verified_by, package_id, package_days, created_at,
      reviewed_at, rejection_reason
     ) VALUES
      ('pay-pending', 'bar-a', 105, 'PENDING1', 'pending', 'manual', '3d', 3, $1::bigint - 7200000, NULL, NULL),
      ('pay-paid', 'bar-a', 105, 'PAID1', 'paid', 'admin', '3d', 3, $1::bigint - 5 * $2::bigint, $1::bigint - 5 * $2::bigint, NULL),
      ('pay-failed', 'bar-c', 35, 'FAILED1', 'failed', 'manual', '1d', 1, $1::bigint - 3 * $2::bigint, NULL, 'Receipt mismatch'),
      ('pay-reject', 'bar-a', 35, 'REJECT1', 'pending', 'manual', '1d', 1, $1::bigint - 3600000, NULL, NULL)`,
    [NOW, DAY],
  );
  await db.query(
    `INSERT INTO public.admin_follow_ups(id, bar_id, due_at, note, created_by) VALUES
      ('11111111-1111-1111-1111-111111111111', 'bar-a', $1::bigint - 3600000, 'Call about renewal', $2),
      ('11111111-1111-1111-1111-111111111112', 'bar-a', $1::bigint + 2 * $3::bigint, 'Future check', $2)`,
    [NOW, ADMIN, DAY],
  );
}

async function consoleData(db: PGlite) {
  return serviceRpc(db, "SELECT public.get_admin_console($1) AS result", [NOW_MS]);
}

async function withDatabase(run: (db: PGlite) => Promise<void>) {
  const db = new PGlite();
  try {
    await seed(db);
    await run(db);
  } finally {
    await db.close();
  }
}

describe("admin console Stage 1 database workflows", () => {
  it("builds the queue, supports Done/Undo and worsening conditions, and audits actions", async () => {
    await withDatabase(async (db) => {
      const initial = await consoleData(db);
      const bars = rows(initial, "bars");
      const tasks = rows(initial, "tasks");
      expect(bars).toHaveLength(4);
      expect(bars.find((bar) => bar["id"] === "bar-b")).toMatchObject({
        not_set_up: true,
        is_quiet: false,
        owner_phone: "",
        product_count: 0,
      });
      expect(bars.find((bar) => bar["id"] === "bar-c")).toMatchObject({
        status: "owner_locked",
        is_quiet: true,
        days_active_7: 1,
      });
      expect(bars.find((bar) => bar["id"] === "bar-a")).toMatchObject({
        days_active_7: 1,
        total_paid: 105,
      });
      expect(tasks.map((task) => task["task_key"])).toEqual(
        expect.arrayContaining([
          "payment:pending:pay-pending",
          "payment:failed:pay-failed",
          "trial:bar-b",
          "access:bar-c",
          "setup:no_products:bar-b",
          "setup:no_sale_24h:bar-b",
          "usage:quiet:bar-c",
          "follow-up:11111111-1111-1111-1111-111111111111",
        ]),
      );
      expect(tasks.some((task) => task["task_key"] === "usage:quiet:bar-b")).toBe(false);
      const saleRules = await asService(db, async () => {
        const result = await db.query<{ valid: boolean }>(
          `SELECT public.admin_valid_sale('drink-a', 'Sale', 'cash', 0, NULL) AS valid`,
        );
        return result.rows[0]?.valid;
      });
      expect(saleRules).toBe(true);

      const dismiss = async (action: "done" | "undo", condition = "owner_locked") =>
        serviceRpc(
          db,
          "SELECT public.admin_dismiss_task($1::uuid, $2, $3, $4, $5, $6, $7, $8) AS result",
          [
            ADMIN,
            action,
            "access:bar-c",
            "bar-c",
            condition,
            "Owner locked",
            "Locked",
            "Called owner",
          ],
        );
      await dismiss("done");
      expect(
        rows(await consoleData(db), "tasks").some((task) => task["task_key"] === "access:bar-c"),
      ).toBe(false);
      expect(rows(await consoleData(db), "recently_done").length).toBeGreaterThan(0);
      await dismiss("undo");
      expect(
        rows(await consoleData(db), "tasks").some((task) => task["task_key"] === "access:bar-c"),
      ).toBe(true);
      await dismiss("done");
      await db.query(
        "UPDATE public.subscriptions SET current_period_end = $1 WHERE bar_id = 'bar-c'",
        [at(-5)],
      );
      expect(
        rows(await consoleData(db), "tasks").find((task) => task["task_key"] === "access:bar-c"),
      ).toMatchObject({
        condition_key: "shifts_blocked",
      });

      await rpc(
        db,
        ADMIN,
        "SELECT public.review_manual_payment('pay-pending', 'approve', '', '3d') AS result",
      );
      await rpc(
        db,
        ADMIN,
        "SELECT public.review_manual_payment('pay-reject', 'reject', 'Wrong receipt') AS result",
      );
      await serviceRpc(
        db,
        "SELECT public.admin_set_subscription_server_with_reason($1::uuid, 'bar-a', 'add_days', 7, NULL, 'Owner called') AS result",
        [ADMIN],
      );
      for (let index = 0; index < 2; index += 1) {
        await serviceRpc(
          db,
          "SELECT public.admin_set_subscription_server_with_reason($1::uuid, 'bar-a', 'suspend', 30, NULL, 'Owner requested suspension') AS result",
          [ADMIN],
        );
      }
      const suspendAudit = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.admin_action_log WHERE action = 'suspend'",
      );
      expect(suspendAudit.rows[0]?.count).toBe(2);
      const audit = await db.query<{ action: string; reason: string }>(
        "SELECT action, reason FROM public.admin_action_log ORDER BY id",
      );
      expect(audit.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ action: "task_done" }),
          expect.objectContaining({ action: "task_undone" }),
          expect.objectContaining({ action: "payment_approved" }),
          expect.objectContaining({ action: "payment_rejected", reason: "Wrong receipt" }),
          expect.objectContaining({ action: "add_days", reason: "Owner called" }),
        ]),
      );
      await expect(
        db.query("UPDATE public.admin_action_log SET reason = 'changed'"),
      ).rejects.toThrow("append-only");
    });
  }, 60_000);

  it("previews and posts targeted in-app messages without making them public", async () => {
    await withDatabase(async (db) => {
      const preview = await serviceRpc(
        db,
        "SELECT public.admin_preview_message($1::uuid, 'quiet', NULL, $2) AS result",
        [ADMIN, NOW_MS],
      );
      expect(preview["recipient_count"]).toBe(1);
      expect(rows(preview, "bars")[0]?.["id"]).toBe("bar-c");
      const sent = await serviceRpc(
        db,
        "SELECT public.admin_send_message($1::uuid, 'one', 'bar-b', 'Hello Beta', $2) AS result",
        [ADMIN, NOW_MS],
      );
      expect(sent).toMatchObject({ ok: true, recipient_count: 1 });
      const targeted = await db.query("SELECT bar_id, body FROM public.announcements");
      expect(targeted.rows).toEqual([{ bar_id: "bar-b", body: "Hello Beta" }]);
      const ownerBAnnouncements = await asUser(db, OWNER_B, () =>
        db.query("SELECT bar_id FROM public.announcements"),
      );
      const ownerAAnnouncements = await asUser(db, OWNER_A, () =>
        db.query("SELECT bar_id FROM public.announcements"),
      );
      expect(ownerBAnnouncements.rows).toEqual([{ bar_id: "bar-b" }]);
      expect(ownerAAnnouncements.rows).toEqual([]);
      const global = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.announcements WHERE bar_id IS NULL",
      );
      expect(global.rows[0]?.count).toBe(0);
      const audit = await db.query(
        "SELECT action FROM public.admin_action_log WHERE action = 'message_sent'",
      );
      expect(audit.rows).toHaveLength(1);
      await expect(
        serviceRpc(
          db,
          "SELECT public.admin_send_message($1::uuid, 'trial', NULL, 'No recipients', $2) AS result",
          [ADMIN, NOW_MS + 100 * DAY],
        ),
      ).rejects.toThrow("No recipients");
      await expect(
        serviceRpc(
          db,
          "SELECT public.admin_preview_message($1::uuid, 'one', 'missing', $2) AS result",
          [ADMIN, NOW_MS],
        ),
      ).rejects.toThrow("Bar not found");
    });
  }, 60_000);

  it("collects owner phone at signup and keeps prepaid creation atomic", async () => {
    await withDatabase(async (db) => {
      await db.query(
        `INSERT INTO auth.users(id, email, raw_user_meta_data, email_confirmed_at) VALUES
          ($1, 'phone@test', '{"full_name":"Phone Owner","phone":"0712345682"}'::jsonb, now()),
          ($2, 'missing-phone@test', '{"full_name":"Missing Phone"}'::jsonb, now())`,
        [NEW_OWNER, MISSING_PHONE_OWNER],
      );
      const profile = await db.query<{ phone: string }>(
        "SELECT phone FROM public.profiles WHERE id = $1",
        [NEW_OWNER],
      );
      expect(profile.rows[0]?.phone).toBe("0712345682");

      const created = await rpc(
        db,
        NEW_OWNER,
        "SELECT public.create_bar_account_with_phone('Phone Bar', '0712345682') AS result",
      );
      const barId = String(created["bar_id"]);
      const subscription = await db.query<{
        status: string;
        current_period_end: number | null;
        price_cents: number;
        plan: string;
        pay_mode: string;
      }>(
        "SELECT status, current_period_end, price_cents, plan, pay_mode FROM public.subscriptions WHERE bar_id = $1",
        [barId],
      );
      expect(subscription.rows[0]).toMatchObject({
        status: "trial",
        current_period_end: null,
        price_cents: 0,
        plan: "small",
        pay_mode: "manual",
      });

      await expect(
        rpc(db, MISSING_PHONE_OWNER, "SELECT public.create_bar_account('Missing Phone') AS result"),
      ).rejects.toThrow("valid owner phone");
      const partial = await db.query<{ count: number }>(
        `SELECT
          (SELECT count(*)::int FROM public.bars WHERE owner_id = $1) AS bars,
          (SELECT count(*)::int FROM public.user_roles WHERE user_id = $1) AS roles`,
        [MISSING_PHONE_OWNER],
      );
      expect(partial.rows[0]).toEqual({ bars: 0, roles: 0 });
    });
  }, 60_000);

  it("does not truncate the bar directory or actionable payment list", async () => {
    await withDatabase(async (db) => {
      for (let index = 0; index < 205; index += 1) {
        await db.query(
          "INSERT INTO public.bars(id, name, slug, join_code, created_at) VALUES ($1, $2, $3, $4, $5)",
          [`extra-${index}`, `Extra ${index}`, `extra-${index}`, String(900000 + index), NOW],
        );
      }
      for (let index = 0; index < 105; index += 1) {
        await db.query(
          `INSERT INTO public.payments(id, bar_id, amount, status, verified_by, created_at)
           VALUES ($1, 'bar-a', 35, 'pending', 'manual', $2)`,
          [`extra-pay-${index}`, NOW_MS + index * 1000],
        );
      }
      const result = await consoleData(db);
      expect(rows(result, "bars")).toHaveLength(209);
      expect(rows(result, "payments").length).toBeGreaterThanOrEqual(107);
    });
  }, 60_000);
});
