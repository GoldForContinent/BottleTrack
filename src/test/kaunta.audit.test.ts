// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  auditEventsToCsv,
  nairobiDayBounds,
  nairobiDayKey,
  type AuditEvent,
} from "@/lib/kaunta.audit";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DAY = 86_400_000;
const OWNER = "00000000-0000-0000-0000-000000000001";
const STAFF = "00000000-0000-0000-0000-000000000002";
const OTHER_OWNER = "00000000-0000-0000-0000-000000000003";
const NOW = Date.parse("2026-12-27T12:00:00+03:00");
const DAY_START = Date.parse("2026-12-27T00:00:00+03:00");
const migrationFiles = [
  ...readdirSync(`${ROOT}drizzle/migrations`)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => `drizzle/migrations/${file}`),
  ...readdirSync(`${ROOT}sql-migrations`)
    .filter((file) => /^\d{3}_.*\.sql$/.test(file) && file !== "028_simplified_history.sql")
    .sort()
    .map((file) => `sql-migrations/${file}`),
];

type JsonResult = Record<string, unknown>;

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
  // Seed operational rows before 026 to prove that migration does not invent
  // or backfill history for them.
  for (const file of migrationFiles.filter(
    (file) => file !== "sql-migrations/026_audit_trail.sql",
  )) {
    await db.exec(readFileSync(`${ROOT}${file}`, "utf8"));
  }
  for (const [name, id] of Object.entries({ OWNER, STAFF, OTHER_OWNER })) {
    await db.query("INSERT INTO auth.users(id, email, email_confirmed_at) VALUES ($1, $2, now())", [
      id,
      `${name}@test`,
    ]);
  }
  await db.query(
    `INSERT INTO public.bars(id, name, slug, join_code, owner_id, created_at)
     VALUES ('bar-a', 'A', 'a', '100001', $1, 1), ('bar-b', 'B', 'b', '100002', $2, 1)`,
    [OWNER, OTHER_OWNER],
  );
  await db.query(
    `INSERT INTO public.profiles(id, bar_id, full_name, phone, email) VALUES
      ($1, 'bar-a', 'Owner', '0712345678', 'o@test'),
      ($2, 'bar-a', 'Staff', '0712345679', 's@test'),
      ($3, 'bar-b', 'Owner B', '0712345680', 'b@test')
     ON CONFLICT (id) DO UPDATE SET bar_id = EXCLUDED.bar_id,
       full_name = EXCLUDED.full_name, phone = EXCLUDED.phone, email = EXCLUDED.email`,
    [OWNER, STAFF, OTHER_OWNER],
  );
  await db.query(
    `INSERT INTO public.user_roles(user_id, role) VALUES
      ($1, 'owner'), ($2, 'staff'), ($3, 'owner')
     ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role`,
    [OWNER, STAFF, OTHER_OWNER],
  );
  await db.query(
    `INSERT INTO public.drinks(
      id, bar_id, name, size, full_price, half_price, quarter_price,
      stock_ml, open, divisible, keg, goods, barrel_ml, barrels, product_type
     ) VALUES
      ('drink-a', 'bar-a', 'Drink', 1000, 100, 50, 25, 10000, 10000, 1, 0, 0, 50000, 0, 'bottle'),
      ('keg-a', 'bar-a', 'Keg', 50000, 1000, 500, 250, 50000, 1, 1, 1, 0, 50000, 1, 'keg'),
      ('delete-a', 'bar-a', 'Delete me', 1000, 100, 50, 25, 2000, 2, 1, 0, 0, 50000, 0, 'bottle')`,
  );
  await db.query(
    `INSERT INTO public.subscriptions(bar_id, status, trial_ends_at, current_period_end, updated_at)
     VALUES ('bar-a', 'active', NULL, $1, $2), ('bar-b', 'active', NULL, $3, $4)`,
    [NOW + 10 * DAY, NOW, NOW + 10 * DAY, NOW],
  );
  await db.query(
    `INSERT INTO public.bar_money_cutover(bar_id, cutover_at, cash_opening, mpesa_opening, counted_by, note)
     VALUES ('bar-a', $1, 1000, 0, $2, 'test')`,
    [NOW - 100_000, OWNER],
  );
  await db.query(
    `INSERT INTO public.shifts(id, bar_id, user_id, user_name, open_at) VALUES
      ('shift-a', 'bar-a', $1, 'Staff', $2),
      ('shift-other', 'bar-a', $3, 'Owner', $4)`,
    [STAFF, NOW - 1_000, OWNER, NOW - 2_000],
  );
  await db.exec(readFileSync(`${ROOT}sql-migrations/026_audit_trail.sql`, "utf8"));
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

function productPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: "drink-a",
    category: "bottle",
    name: "Drink",
    size: 1000,
    fullPrice: 100,
    halfPrice: 50,
    quarterPrice: 25,
    shotMl: 0,
    shotPrice: 0,
    cost: 0,
    initialStock: 10,
    initialPieces: 0,
    barrels: 0,
    unit: "bottles",
    subUnit: "",
    divisible: true,
    updateStock: false,
    reason: "Price correction",
    ...overrides,
  };
}

async function saveProduct(db: PGlite, payload: Record<string, unknown>) {
  return rpc(db, OWNER, "SELECT public.save_drink_audited('bar-a', $1::jsonb) AS result", [
    JSON.stringify(payload),
  ]);
}

async function offlineOperation(
  db: PGlite,
  userId: string,
  type: string,
  payload: Record<string, unknown>,
) {
  return rpc(db, userId, "SELECT public.run_bar_operation($1, $2, $3::jsonb) AS result", [
    String(payload["operationId"]),
    type,
    JSON.stringify(payload),
  ]);
}

async function auditRows(db: PGlite, where = "", params: unknown[] = []) {
  return (await db.query(`SELECT * FROM public.audit_events ${where} ORDER BY id`, params))
    .rows as Array<Record<string, unknown>>;
}

describe("audit trail acceptance", () => {
  it("captures exact operational values, validates reasons, and keeps wrappers private", async () => {
    await withDatabase(async (db) => {
      expect((await auditRows(db)).length).toBe(0);

      const sale = await rpc(
        db,
        STAFF,
        `SELECT public.record_sale_timed('drink-a', 'full', 1, 'cash', '', '', 'sale-op', '', $1, $2, 'shift-a') AS result`,
        [NOW, NOW + 1_000],
      );
      const saleId = Number(sale["sale_id"]);
      await rpc(
        db,
        STAFF,
        `SELECT public.record_restock_funded('drink-a', 2, 'Supplier', 'restock-op', '', 10, 'owner', 0, $1, $2, 'shift-a') AS result`,
        [NOW + 2_000, NOW + 3_000],
      );
      await rpc(
        db,
        STAFF,
        `SELECT public.record_return_timed($1, 'Returned goods', '', 'return-op', $2, $3, 'shift-a') AS result`,
        [saleId, NOW + 4_000, NOW + 5_000],
      );

      const operational = await auditRows(
        db,
        "WHERE event_type IN ('sale', 'restock', 'return_sale')",
      );
      expect(operational).toHaveLength(3);
      expect(operational[0]).toMatchObject({
        event_type: "sale",
        stock_before: "10000.000",
        stock_after: "9000.000",
        quantity_delta: "-1000.000",
        quantity_label: "-1 bottle",
        amount: "100",
        shift_id: "shift-a",
        operation_id: "sale-op",
      });
      expect(operational[1]).toMatchObject({
        event_type: "restock",
        stock_before: "9000.000",
        stock_after: "11000.000",
        quantity_delta: "2000.000",
        quantity_label: "+2 bottles",
      });
      expect(operational[2]).toMatchObject({
        event_type: "return_sale",
        stock_before: "11000.000",
        stock_after: "12000.000",
        quantity_delta: "1000.000",
        amount: "-100",
        reason: "Return: Returned goods",
      });

      await saveProduct(db, productPayload({ fullPrice: 120, operationId: "price-op" }));
      await expect(
        saveProduct(
          db,
          productPayload({ fullPrice: 130, reason: "", operationId: "missing-reason" }),
        ),
      ).rejects.toThrow("A reason is required");
      expect(
        (await db.query("SELECT full_price FROM public.drinks WHERE id = 'drink-a'")).rows[0],
      ).toEqual({ full_price: 120 });

      const receiptPayload = productPayload({
        fullPrice: 125,
        operationId: "receipt-price",
        reason: "Correct the bottle price",
      });
      await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation('receipt-price', 'product_save', $1::jsonb) AS result",
        [JSON.stringify(receiptPayload)],
      );
      const replay = await rpc(
        db,
        OWNER,
        "SELECT public.run_bar_operation('receipt-price', 'product_save', $1::jsonb) AS result",
        [JSON.stringify(receiptPayload)],
      );
      expect(replay).toMatchObject({ duplicate: true });
      expect((await auditRows(db, "WHERE operation_id = 'receipt-price'")).length).toBeGreaterThan(
        0,
      );
      expect(
        (
          await auditRows(
            db,
            "WHERE operation_id = 'receipt-price' AND event_type = 'product_updated'",
          )
        ).length,
      ).toBe(1);

      await rpc(
        db,
        OWNER,
        "SELECT public.save_stocktake('{\"drink-a\":5}', 'Shelf count') AS result",
      );
      const countChanges = await auditRows(
        db,
        "WHERE event_type = 'stock_changed' AND reason = 'Shelf count'",
      );
      expect(countChanges).toHaveLength(1);
      expect(countChanges[0]).toMatchObject({
        product_id: "drink-a",
        stock_before: "12000.000",
        stock_after: "5000.000",
        quantity_delta: "-7000.000",
      });
      expect((await auditRows(db, "WHERE event_type = 'stocktake'")).length).toBe(1);

      await rpc(db, OWNER, "SELECT public.manage_barrel_stock('keg-a', 'add', 2) AS result");
      await rpc(db, OWNER, "SELECT public.manage_barrel_stock('keg-a', 'tap', 40000) AS result");
      const barrelEvents = await auditRows(
        db,
        "WHERE event_type IN ('restock_barrels', 'tap_barrel')",
      );
      expect(barrelEvents).toHaveLength(2);
      expect(barrelEvents[0]).toMatchObject({
        stock_before: "50000.000",
        stock_after: "150000.000",
        quantity_delta: "100000.000",
      });
      expect(barrelEvents[1]).toMatchObject({
        stock_before: "150000.000",
        stock_after: "140000.000",
        quantity_delta: "-10000.000",
      });
      expect(
        (await auditRows(db, "WHERE event_type = 'restock' AND product_id = 'keg-a'")).length,
      ).toBe(0);

      await expect(rpc(db, OWNER, "SELECT public.audit_clear_context()")).rejects.toThrow(
        "permission denied",
      );
      await expect(
        rpc(db, OWNER, "SELECT public.save_stocktake_audit_base('{}'::jsonb, '', true)"),
      ).rejects.toThrow("permission denied");
      await expect(
        db.query(
          "UPDATE public.audit_events SET reason = 'changed' WHERE id = (SELECT min(id) FROM public.audit_events)",
        ),
      ).rejects.toThrow("append-only");
    });
  }, 30_000);

  it("enforces staff shift privacy, pagination, and dispute-note access", async () => {
    await withDatabase(async (db) => {
      const staffSale = await rpc(
        db,
        STAFF,
        `SELECT public.record_sale_timed('drink-a', 'full', 1, 'cash', '', '', 'staff-sale', '', $1, $2, 'shift-a') AS result`,
        [NOW, NOW + 1_000],
      );
      expect(staffSale["sale_id"]).toBeDefined();
      await rpc(
        db,
        OWNER,
        `SELECT public.record_sale_timed('drink-a', 'full', 1, 'cash', '', '', 'other-sale', '', $1, $2, 'shift-other') AS result`,
        [NOW + 2_000, NOW + 3_000],
      );

      const hidden = await rpc(
        db,
        STAFF,
        "SELECT public.get_audit_history(0,0,NULL,'all',NULL,NULL,'',1,100) AS result",
      );
      expect(hidden["total"]).toBe(0);
      const ownerBefore = await rpc(
        db,
        OWNER,
        "SELECT public.get_audit_history(0,0,NULL,'all',NULL,NULL,'',1,100) AS result",
      );
      expect(ownerBefore["total"]).toBe(4);
      const filteredShift = await rpc(
        db,
        OWNER,
        `SELECT public.get_audit_history(0,0,'shift-a','sales','${STAFF}','drink-a','Sale',1,100) AS result`,
      );
      expect(filteredShift["total"]).toBe(1);
      expect((filteredShift["events"] as Array<Record<string, unknown>>)[0]?.["event_type"]).toBe(
        "sale",
      );

      {
        await db.query(
          `INSERT INTO public.shift_count_revisions(
            shift_id, bar_id, revision, expected_cash, expected_mpesa, expected_debt,
            counted_cash, counted_mpesa, counted_debt, variance_cash, variance_mpesa, variance_debt,
            reason, user_id, user_name, occurred_at, operation_id
          ) VALUES ('shift-a','bar-a',1,100,0,0,90,0,0,-10,0,0,'Count','${STAFF}','Staff',$1,'count-op')`,
          [NOW + 4_000],
        );
        await db.query(
          `UPDATE public.shifts SET count_revision = 1, close_at = $1,
            close_cash = 90, close_mpesa = 0, close_deni = 0,
            close_counts = '{"expected_cash":100,"variance_cash":-10,"variance_note":"short","cash":90}'::jsonb
           WHERE id = 'shift-a'`,
          [NOW + 5_000],
        );
      }

      const staffHistory = await rpc(
        db,
        STAFF,
        "SELECT public.get_audit_history(0,0,NULL,'all',NULL,NULL,'',1,100) AS result",
      );
      const staffEvents = staffHistory["events"] as Array<Record<string, unknown>>;
      expect(staffEvents.length).toBeGreaterThan(0);
      expect(staffEvents.every((event) => event["shift_id"] === "shift-a")).toBe(true);
      expect(JSON.stringify(staffHistory)).not.toContain("expected_cash");
      expect(JSON.stringify(staffHistory)).not.toContain("variance_cash");
      const staffShift = await rpc(
        db,
        STAFF,
        "SELECT public.get_audit_history(0,0,'shift-a','all',NULL,NULL,'',1,100) AS result",
      );
      expect((staffShift["shift"] as Record<string, unknown> | null)?.["status"]).toBe("counted");
      const staffIds = (staffHistory["staff"] as Array<Record<string, unknown>>).map(
        (person) => person["id"],
      );
      expect(new Set(staffIds).size).toBe(staffIds.length);

      await expect(
        asUser(db, STAFF, () => db.query("SELECT * FROM public.audit_events")),
      ).rejects.toThrow("permission denied");

      const page1 = await rpc(
        db,
        OWNER,
        "SELECT public.get_audit_history(0,0,NULL,'all',NULL,NULL,'',1,1) AS result",
      );
      const page2 = await rpc(
        db,
        OWNER,
        "SELECT public.get_audit_history(0,0,NULL,'all',NULL,NULL,'',2,1) AS result",
      );
      expect((page1["events"] as unknown[])[0]).not.toEqual((page2["events"] as unknown[])[0]);
      expect(Number(page1["total"])).toBeGreaterThanOrEqual(4);
      const salesOnly = await rpc(
        db,
        OWNER,
        "SELECT public.get_audit_history(0,0,NULL,'sales',NULL,'drink-a','',1,100) AS result",
      );
      expect(
        (salesOnly["events"] as Array<Record<string, unknown>>).every(
          (event) => event["category"] === "sales",
        ),
      ).toBe(true);

      await expect(
        rpc(
          db,
          STAFF,
          "SELECT public.add_shift_dispute_note('shift-other',NULL,'Not my shift') AS result",
        ),
      ).rejects.toThrow("Submit your count");
      await rpc(
        db,
        STAFF,
        "SELECT public.add_shift_dispute_note('shift-a',NULL,'Please review the count') AS result",
      );
      const withNote = await rpc(
        db,
        STAFF,
        "SELECT public.get_audit_history(0,0,'shift-a','all',NULL,NULL,'',1,100) AS result",
      );
      expect(withNote["notes"] as unknown[]).toHaveLength(1);
      expect(withNote["shift"]).toMatchObject({ id: "shift-a", status: "counted" });

      const otherBar = await rpc(
        db,
        OTHER_OWNER,
        "SELECT public.get_audit_history(0,0,NULL,'all',NULL,NULL,'',1,100) AS result",
      );
      expect(otherBar["total"]).toBe(0);
    });
  }, 30_000);

  it("uses Nairobi business days, exact quantity labels, and safe CSV export", async () => {
    await withDatabase(async (db) => {
      const values = [DAY_START - 1, DAY_START, DAY_START + DAY - 1, DAY_START + DAY];
      for (const [index, occurredAt] of values.entries()) {
        await db.query(
          `INSERT INTO public.audit_events(
            bar_id, dedupe_key, event_type, category, product_id, product_name,
            amount, reason, actor_id, actor_name, occurred_at, created_at
          ) VALUES ('bar-a',$1,'sale','sales','drink-a','Drink',$2,'boundary',$3,'Staff',$4,$4)`,
          [
            `boundary-${index}`,
            index === 0 || index === 3 ? 999 : index === 1 ? 10 : 20,
            STAFF,
            occurredAt,
          ],
        );
      }
      // A shift can open before midnight while its event happens on the next
      // Nairobi day. Event filters and UI groups must both use the event time.
      await db.query(
        `INSERT INTO public.audit_events(
          bar_id, dedupe_key, event_type, category, product_id, product_name,
          reason, actor_id, actor_name, occurred_at, created_at, shift_id, shift_open_at
        ) VALUES ('bar-a','cross-midnight','shift_count','shifts',NULL,'Product',
          'Count', $1, 'Staff', $2, $2, 'shift-a', $3)`,
        [STAFF, DAY_START + 1_000, DAY_START - DAY + 1_000],
      );
      const bounded = await rpc(
        db,
        OWNER,
        "SELECT public.get_audit_history($1,$2,NULL,'all',NULL,NULL,'',1,100) AS result",
        [DAY_START, DAY_START + DAY],
      );
      expect(bounded["total"]).toBe(3);
      expect(bounded["days"]).toEqual([{ date: "2026-12-27", salesTotal: 30 }]);
      const all = await rpc(
        db,
        OWNER,
        "SELECT public.get_audit_history(0,0,NULL,'all',NULL,NULL,'',1,100) AS result",
      );
      expect(all["total"]).toBe(5);

      const labels = await db.query<{ result: string }>(
        `SELECT public.audit_format_quantity(1500, '{"size":1000,"product_type":"bottle"}'::jsonb) AS result`,
      );
      expect(labels.rows[0]?.result).toBe("+1.5 bottles");
      const legacyBottle = await db.query<{ result: string }>(
        `SELECT public.audit_format_quantity(250, '{"size":250,"product_type":"bottle","unit":"bottles"}'::jsonb) AS result`,
      );
      expect(legacyBottle.rows[0]?.result).toBe("+1 bottle");
      const legacyPack = await db.query<{ result: string }>(
        `SELECT public.audit_format_quantity(21, '{"size":20,"product_type":"pack","unit":"packs","sub_unit":"pieces"}'::jsonb) AS result`,
      );
      expect(legacyPack.rows[0]?.result).toBe("+1 pack + 1 piece");
      const food = await db.query<{ result: string }>(
        `SELECT public.audit_format_quantity(0.001, '{"size":1,"product_type":"food","unit":"kg"}'::jsonb) AS result`,
      );
      expect(food.rows[0]?.result).toBe("+0.001 kg");
      const pack = await db.query<{ result: string }>(
        `SELECT public.audit_format_quantity(25, '{"size":20,"product_type":"pack","unit":"pack","sub_unit":"piece"}'::jsonb) AS result`,
      );
      expect(pack.rows[0]?.result).toBe("+1 pack + 5 pieces");
      const fractionalPack = await db.query<{ result: string }>(
        `SELECT public.audit_format_quantity(0.333, '{"size":20,"product_type":"pack","unit":"pack","sub_unit":"piece"}'::jsonb) AS result`,
      );
      expect(fractionalPack.rows[0]?.result).toBe("+0.333 pieces");
      const mixedPack = await db.query<{ result: string }>(
        `SELECT public.audit_format_quantity(20.333, '{"size":20,"product_type":"pack","unit":"pack","sub_unit":"piece"}'::jsonb) AS result`,
      );
      expect(mixedPack.rows[0]?.result).toBe("+1 pack + 0.333 pieces");
      const decimal = await db.query<{ result: string }>(
        "SELECT public.audit_format_decimal(99999999999.999) AS result",
      );
      expect(decimal.rows[0]?.result).toBe("99999999999.999");

      const before = (await auditRows(db)).length;
      await db.exec(readFileSync(`${ROOT}sql-migrations/026_audit_trail.sql`, "utf8"));
      expect((await auditRows(db)).length).toBe(before);
    });
  }, 30_000);

  it("captures offline batches and replay without duplicate or guessed stock values", async () => {
    await withDatabase(async (db) => {
      const saleLine = (operationId: string, occurredAt: number) => ({
        operationId,
        drinkId: "drink-a",
        size: "full",
        quantity: 1,
        payment: "cash",
        customer: "",
        round: "",
        phone: "",
        occurredAt,
        syncedAt: occurredAt + 1_000,
        shiftId: "shift-a",
      });
      await offlineOperation(db, STAFF, "sale_batch", {
        operationId: "offline-batch",
        occurredAt: NOW,
        syncedAt: NOW + 1_000,
        shiftId: "shift-a",
        sales: [saleLine("offline-sale-1", NOW), saleLine("offline-sale-2", NOW + 100)],
      });
      const batchSales = await auditRows(db, "WHERE event_type = 'sale'");
      expect(batchSales).toHaveLength(2);
      expect(batchSales.map((event) => [event["stock_before"], event["stock_after"]])).toEqual([
        ["10000.000", "9000.000"],
        ["9000.000", "8000.000"],
      ]);
      expect(batchSales.map((event) => event["operation_id"])).toEqual([
        "offline-sale-1",
        "offline-sale-2",
      ]);

      await offlineOperation(db, STAFF, "waste", {
        operationId: "offline-waste",
        drinkId: "drink-a",
        quantity: 1,
        note: "Damaged bottle",
        reason: "Damaged in storage",
        occurredAt: NOW + 2_000,
        syncedAt: NOW + 3_000,
        shiftId: "shift-a",
      });
      const waste = await auditRows(db, "WHERE event_type = 'waste'");
      expect(waste).toHaveLength(1);
      expect(waste[0]).toMatchObject({
        stock_before: "8000.000",
        stock_after: "7000.000",
        quantity_delta: "-1000.000",
        reason: "Damaged in storage",
        actor_name: "Staff",
        operation_id: "offline-waste",
      });
      expect(
        await auditRows(db, "WHERE event_type = 'stock_changed' AND reason = 'Damaged in storage'"),
      ).toHaveLength(0);

      await offlineOperation(db, OWNER, "stocktake", {
        operationId: "offline-stocktake",
        counts: { "drink-a": 6 },
        note: "Offline shelf count",
        occurredAt: NOW + 4_000,
        syncedAt: NOW + 5_000,
        shiftId: "shift-a",
      });
      const countChange = await auditRows(
        db,
        "WHERE event_type = 'stock_changed' AND reason = 'Offline shelf count'",
      );
      expect(countChange).toHaveLength(1);
      expect(countChange[0]).toMatchObject({
        stock_before: "7000.000",
        stock_after: "6000.000",
        quantity_delta: "-1000.000",
      });
      expect(
        await auditRows(db, "WHERE event_type = 'stocktake' AND reason = 'Offline shelf count'"),
      ).toHaveLength(1);

      await offlineOperation(db, OWNER, "product_save", {
        ...productPayload({ fullPrice: 110 }),
        operationId: "offline-product-save",
        reason: "Offline price correction",
        updateStock: false,
      });
      expect(
        await auditRows(
          db,
          "WHERE event_type = 'product_updated' AND reason = 'Offline price correction'",
        ),
      ).not.toHaveLength(0);
      await offlineOperation(db, OWNER, "product_remove", {
        operationId: "offline-product-remove",
        id: "delete-a",
        reason: "Offline duplicate",
        occurredAt: NOW + 6_000,
        syncedAt: NOW + 7_000,
      });
      expect(
        await auditRows(
          db,
          "WHERE event_type = 'product_deleted' AND reason = 'Offline duplicate'",
        ),
      ).toHaveLength(1);

      const beforeReplay = (await auditRows(db)).length;
      const replay = await offlineOperation(db, STAFF, "waste", {
        operationId: "offline-waste",
        drinkId: "drink-a",
        quantity: 1,
        note: "Damaged bottle",
        reason: "Damaged in storage",
        occurredAt: NOW + 2_000,
        syncedAt: NOW + 3_000,
        shiftId: "shift-a",
      });
      expect(replay).toMatchObject({ duplicate: true });
      expect((await auditRows(db)).length).toBe(beforeReplay);

      // Exercise the receipt wrapper's server-ID -> device-ID transition and
      // its original offline timestamps for open, count, and close.
      const shiftNow = Date.now() - 10_000;
      const clientShiftId = "10000000-0000-4000-8000-000000000001";
      await db.query("UPDATE public.shifts SET close_at = $1 WHERE id = 'shift-other'", [
        shiftNow - 1_000,
      ]);
      await db.query("UPDATE public.bar_money_cutover SET cutover_at = $1 WHERE bar_id = 'bar-a'", [
        shiftNow - 10_000,
      ]);
      await offlineOperation(db, OWNER, "shift", {
        operationId: "offline-shift-open",
        action: "open",
        counts: { cash: "0", mpesa: "0", open_float: 0, client_shift_id: clientShiftId },
        occurredAt: shiftNow,
        syncedAt: shiftNow + 1_000,
      });
      await offlineOperation(db, OWNER, "shift", {
        operationId: "offline-shift-count",
        action: "count",
        id: clientShiftId,
        cash: 0,
        mpesa: 0,
        debt: 0,
        counts: { operation_id: "offline-shift-count", reason: "Offline count" },
        occurredAt: shiftNow + 1_000,
        syncedAt: shiftNow + 2_000,
      });
      await offlineOperation(db, OWNER, "shift", {
        operationId: "offline-shift-close",
        action: "close",
        id: clientShiftId,
        cash: 0,
        mpesa: 0,
        debt: 0,
        counts: {},
        occurredAt: shiftNow + 2_000,
        syncedAt: shiftNow + 3_000,
      });
      const shiftEvents = await auditRows(db, "WHERE shift_id = $1", [clientShiftId]);
      expect(shiftEvents.map((event) => event["event_type"]).sort()).toEqual([
        "shift_closed",
        "shift_count",
        "shift_opened",
      ]);
      expect(shiftEvents.find((event) => event["event_type"] === "shift_opened")).toMatchObject({
        occurred_at: shiftNow,
        source_id: clientShiftId,
      });
      expect(shiftEvents.find((event) => event["event_type"] === "shift_count")).toMatchObject({
        occurred_at: shiftNow + 1_000,
      });
      expect(shiftEvents.find((event) => event["event_type"] === "shift_closed")).toMatchObject({
        occurred_at: shiftNow + 2_000,
      });
    });
  }, 30_000);

  it("captures lock, cutover, and new-day receipt events", async () => {
    await withDatabase(async (db) => {
      const t = Date.now() - 10_000;
      await db.query("UPDATE public.shifts SET open_at = $1 WHERE id = 'shift-a'", [t - 1_000]);
      await offlineOperation(db, OWNER, "shift_lock", {
        operationId: "offline-shift-lock",
        shiftId: "shift-a",
        occurredAt: t,
        syncedAt: t + 1_000,
      });
      await offlineOperation(db, OWNER, "shift_unlock", {
        operationId: "offline-shift-unlock",
        shiftId: "shift-a",
        occurredAt: t + 1_000,
        syncedAt: t + 2_000,
      });
      const lockEvents = await auditRows(
        db,
        "WHERE event_type IN ('shift_locked', 'shift_unlocked')",
      );
      expect(lockEvents).toHaveLength(2);
      expect(lockEvents.find((event) => event["event_type"] === "shift_locked")).toMatchObject({
        shift_id: "shift-a",
        occurred_at: t,
        operation_id: "offline-shift-lock",
        actor_name: "Owner",
      });
      expect(lockEvents.find((event) => event["event_type"] === "shift_unlocked")).toMatchObject({
        shift_id: "shift-a",
        occurred_at: t + 1_000,
        operation_id: "offline-shift-unlock",
      });

      await offlineOperation(db, OTHER_OWNER, "money_cutover", {
        operationId: "offline-money-cutover",
        cutoverAt: t + 2_000,
        cashOpening: 100,
        mpesaOpening: 0,
        note: "Opening ledger count",
        occurredAt: t + 2_000,
        syncedAt: t + 3_000,
      });
      const cutover = await auditRows(db, "WHERE event_type = 'money_cutover'");
      expect(cutover).toHaveLength(1);
      expect(cutover[0]).toMatchObject({
        bar_id: "bar-b",
        category: "money",
        reason: "Opening ledger count",
        actor_name: "Owner B",
        occurred_at: t + 2_000,
        operation_id: "offline-money-cutover",
        source_table: "bar_money_cutover",
      });

      await offlineOperation(db, OWNER, "new_day", {
        operationId: "offline-new-day",
        occurredAt: t + 4_000,
        syncedAt: t + 5_000,
      });
      const newDay = await auditRows(db, "WHERE event_type = 'new_day'");
      expect(newDay).toHaveLength(1);
      expect(newDay[0]).toMatchObject({
        category: "shifts",
        reason: "New business day started",
        occurred_at: t + 4_000,
        operation_id: "offline-new-day",
      });
    });
  }, 30_000);
});

describe("simplified history migration", () => {
  it("consolidates multi-field edits and captures money balances", async () => {
    await withDatabase(async (db) => {
      await db.exec(readFileSync(`${ROOT}sql-migrations/028_simplified_history.sql`, "utf8"));
      await saveProduct(
        db,
        productPayload({
          fullPrice: 120,
          initialStock: 12,
          updateStock: true,
          operationId: "multi-edit",
          reason: "Correct stock and price",
        }),
      );
      await db.query("UPDATE public.shifts SET open_at = $1 WHERE id = 'shift-a'", [
        Date.now() - 10_000,
      ]);
      await db.query("UPDATE public.bar_money_cutover SET cutover_at = $1 WHERE bar_id = 'bar-a'", [
        Date.now() - 100_000,
      ]);
      await rpc(
        db,
        STAFF,
        `SELECT public.record_money('Staff lunch', 'cash', 200, NULL, 'Lunch', $1, $2, 'shift-a', 'lunch-op') AS result`,
        [Date.now() - 1_000, Date.now()],
      );
      const result = await rpc(db, OWNER, "SELECT public.get_history(NULL,'all',1,100) AS result");
      const events = result["events"] as Array<Record<string, unknown>>;
      const edit = events.find((event) => event["action_key"] === "op:multi-edit");
      expect(edit).toBeDefined();
      expect((edit?.["related_events"] as unknown[]).length).toBeGreaterThan(1);
      const lunch = events.find((event) => event["action_key"] === "op:lunch-op");
      expect(lunch).toBeDefined();
      expect(JSON.stringify(lunch)).toContain('"before":1000');
      expect(JSON.stringify(lunch)).toContain('"after":800');
    });
  }, 30_000);

  it("captures shift snapshots and cascades offline shift IDs", async () => {
    await withDatabase(async (db) => {
      await db.exec(readFileSync(`${ROOT}sql-migrations/028_simplified_history.sql`, "utf8"));
      await db.query(
        `INSERT INTO public.shifts(
          id, bar_id, user_id, user_name, open_at, open_cash, open_mpesa, open_debt
        ) VALUES ('snapshot-shift', 'bar-a', $1, 'Staff', $2, 100, 0, 0)`,
        [STAFF, NOW],
      );
      const clientId = "10000000-0000-4000-8000-000000000002";
      await db.query("UPDATE public.shifts SET id = $1 WHERE id = 'snapshot-shift'", [clientId]);
      await db.query(
        `UPDATE public.shifts SET close_at = $1, close_cash = 90, close_mpesa = 0,
          close_deni = 0, close_counts = '{"expected_cash":100,"expected_mpesa":0,"expected_debt":0,"variance_note":"short"}'::jsonb
         WHERE id = $2`,
        [NOW + 1_000, clientId],
      );
      const snapshots = await db.query<Record<string, unknown>>(
        "SELECT shift_id, phase, count(*) FROM public.history_shift_snapshots GROUP BY shift_id, phase ORDER BY phase",
      );
      expect(snapshots.rows.map((row) => ({ ...row, count: Number(row["count"]) }))).toEqual([
        { shift_id: clientId, phase: "close", count: 3 },
        { shift_id: clientId, phase: "open", count: 3 },
      ]);
      const details = await db.query(
        "SELECT phase, details FROM public.history_shift_details WHERE shift_id = $1 ORDER BY phase",
        [clientId],
      );
      expect(details.rows).toHaveLength(2);
      expect(JSON.stringify(details.rows)).toContain("previousClose");
    });
  }, 30_000);
  it("uses Nairobi shift days for post-midnight sales and normalizes legacy shifts", async () => {
    await withDatabase(async (db) => {
      await db.exec(readFileSync(`${ROOT}sql-migrations/028_simplified_history.sql`, "utf8"));
      const open = Date.parse("2026-12-27T22:30:00+03:00");
      const afterMidnight = Date.parse("2026-12-28T00:15:00+03:00");
      await db.query("UPDATE public.shifts SET open_at = $1 WHERE id = 'shift-a'", [open]);
      await db.query("UPDATE public.bar_money_cutover SET cutover_at = $1 WHERE bar_id = 'bar-a'", [
        open - 1_000,
      ]);
      const sale = await rpc(
        db,
        OWNER,
        `SELECT public.record_sale_timed('drink-a', 'full', 1, 'cash', '', '', 'post-midnight-op', '', $1, $2, 'shift-a') AS result`,
        [afterMidnight, afterMidnight + 1_000],
      );
      const saleId = String(sale["sale_id"]);
      const startDay = await rpc(
        db,
        OWNER,
        "SELECT public.get_history('2026-12-27','all',1,100) AS result",
      );
      const startEvents = startDay["events"] as Array<Record<string, unknown>>;
      const saleEvent = startEvents.find(
        (event) => event["event_type"] === "sale" && String(event["source_id"]) === saleId,
      );
      expect(saleEvent?.["group_day"]).toBe("2026-12-27");
      const nextDay = await rpc(
        db,
        OWNER,
        "SELECT public.get_history('2026-12-28','all',1,100) AS result",
      );
      expect(
        (nextDay["events"] as Array<Record<string, unknown>>).some(
          (event) => String(event["source_id"]) === saleId,
        ),
      ).toBe(false);
      const sales = await rpc(
        db,
        OWNER,
        "SELECT public.get_history('2026-12-27','sales',1,100) AS result",
      );
      const activity = await rpc(
        db,
        OWNER,
        "SELECT public.get_history('2026-12-27','activity',1,100) AS result",
      );
      expect(
        (sales["events"] as Array<Record<string, unknown>>).some(
          (event) => String(event["source_id"]) === saleId,
        ),
      ).toBe(true);
      expect(
        (activity["events"] as Array<Record<string, unknown>>).some(
          (event) => String(event["source_id"]) === saleId,
        ),
      ).toBe(false);

      // Simulate a row written before the audit fallback trigger. The new feed
      // must still expose its recorded shift action rather than dropping it.
      await db.query(
        `INSERT INTO public.shifts(id, bar_id, user_id, user_name, open_at)
         VALUES ('legacy-shift', 'bar-a', $1, 'Staff', $2)`,
        [STAFF, open],
      );
      await db.exec("ALTER TABLE public.changes DISABLE TRIGGER changes_audit_fallback");
      await db.query(
        `INSERT INTO public.changes(bar_id, type, payload, uid, uname, created_at)
         VALUES ('bar-a', 'set_shift', '{"action":"close","id":"legacy-shift"}'::jsonb,
           $1, 'Staff', $2)`,
        [STAFF, afterMidnight + 2_000],
      );
      await db.exec("ALTER TABLE public.changes ENABLE TRIGGER changes_audit_fallback");
      const legacy = await rpc(
        db,
        OWNER,
        "SELECT public.get_history('2026-12-27','activity',1,100) AS result",
      );
      expect(
        (legacy["events"] as Array<Record<string, unknown>>).some(
          (event) => event["event_type"] === "shift_closed" && event["source_table"] === "changes",
        ),
      ).toBe(true);
    });
  }, 30_000);
  it("protects staff shift and money details while capturing exact cutover balances", async () => {
    await withDatabase(async (db) => {
      await db.exec(readFileSync(`${ROOT}sql-migrations/028_simplified_history.sql`, "utf8"));
      const current = Date.now();
      const open = current - 200_000;
      const cutover = current - 100_000;
      await db.query("UPDATE public.bar_money_cutover SET cutover_at = $1 WHERE bar_id = 'bar-a'", [
        cutover,
      ]);
      await db.query(
        `INSERT INTO public.shifts(
          id, bar_id, user_id, user_name, open_at, open_cash, open_mpesa, open_debt
        ) VALUES ('privacy-shift', 'bar-a', $1, 'Staff', $2, 100, 0, 0)`,
        [STAFF, open],
      );
      // This row represents history written before the ledger RPC existed.
      // The production RPC rejects new pre-cutover entries, so seed it directly.
      await db.query(
        `INSERT INTO public.money_entries(
          bar_id, account, amount, category, note, user_id, user_name, shift_id,
          occurred_at, synced_at, source_type, source_id, operation_id
        ) VALUES ('bar-a', 'cash', -200, 'Staff lunch', 'Lunch', $1, 'Staff',
          'privacy-shift', $2, $3, 'money', 'pre-cutover', 'pre-cutover')`,
        [STAFF, current - 150_000, current - 149_000],
      );
      await rpc(
        db,
        STAFF,
        `SELECT public.record_money('Staff lunch', 'cash', 200, NULL, 'Lunch', $1, $2, 'privacy-shift', 'post-cutover') AS result`,
        [current - 50_000, current - 49_000],
      );
      await db.query(
        `INSERT INTO public.shift_count_revisions(
          shift_id, bar_id, revision, expected_cash, expected_mpesa, expected_debt,
          counted_cash, counted_mpesa, counted_debt, variance_cash, variance_mpesa, variance_debt,
          reason, user_id, user_name, occurred_at, operation_id
        ) VALUES ('privacy-shift','bar-a',1,100,0,0,90,0,0,-10,0,0,'Count',$1,'Staff',$2,'privacy-count')`,
        [STAFF, current - 10_000],
      );
      await db.query(
        `UPDATE public.shifts SET count_revision = 1, close_at = $1,
          close_cash = 90, close_mpesa = 0, close_deni = 0,
          close_counts = '{"expected_cash":100,"variance_cash":-10,"variance_note":"short","cash":90}'::jsonb
         WHERE id = 'privacy-shift'`,
        [current - 5_000],
      );
      const staff = await rpc(db, STAFF, "SELECT public.get_history(NULL,'all',1,100) AS result");
      const staffJson = JSON.stringify(staff);
      expect(staffJson).not.toContain("expected_cash");
      expect(staffJson).not.toContain("variance_cash");
      expect(staffJson).not.toContain('"difference"');
      expect(staffJson).not.toContain('"previousClose"');
      expect(staffJson).not.toContain('"balances"');
      const owner = await rpc(db, OWNER, "SELECT public.get_history(NULL,'all',1,100) AS result");
      const ownerJson = JSON.stringify(owner);
      expect(ownerJson).toContain("expected_cash");
      expect(ownerJson).toContain('"difference"');
      expect(ownerJson).toContain('"balances"');
      const post = (owner["events"] as Array<Record<string, unknown>>).find((event) =>
        JSON.stringify(event).includes("post-cutover"),
      );
      expect(JSON.stringify(post)).toContain('"before":1000');
      expect(JSON.stringify(post)).toContain('"after":800');
      const all = await rpc(db, OWNER, "SELECT public.get_history(NULL,'all',1,0) AS result");
      expect((all["events"] as unknown[]).length).toBe((owner["events"] as unknown[]).length);
    });
  }, 30_000);
  it("captures customer debt balances at each write", async () => {
    await withDatabase(async (db) => {
      await db.exec(readFileSync(`${ROOT}sql-migrations/028_simplified_history.sql`, "utf8"));
      const current = Date.now();
      await db.query("UPDATE public.shifts SET open_at = $1 WHERE id = 'shift-a'", [
        current - 10_000,
      ]);
      await db.query("UPDATE public.bar_money_cutover SET cutover_at = $1 WHERE bar_id = 'bar-a'", [
        current - 100_000,
      ]);
      await rpc(
        db,
        OWNER,
        `SELECT public.adjust_customer_debt_timed('Amina', 500, 'add', 'cash', 'debt-add', $1, $2, 'shift-a') AS result`,
        [current - 8_000, current - 7_000],
      );
      await rpc(
        db,
        OWNER,
        `SELECT public.adjust_customer_debt_timed('Amina', 200, 'payment', 'cash', 'debt-payment', $1, $2, 'shift-a') AS result`,
        [current - 6_000, current - 5_000],
      );
      const credit = await rpc(
        db,
        OWNER,
        `SELECT public.record_sale_timed('drink-a', 'full', 1, 'deni', 'Amina', '', 'credit-sale', '', $1, $2, 'shift-a') AS result`,
        [current - 4_000, current - 3_000],
      );
      await rpc(
        db,
        OWNER,
        `SELECT public.record_return_timed($1, 'Returned credit sale', '', 'credit-return', $2, $3, 'shift-a') AS result`,
        [credit["sale_id"], current - 2_000, current - 1_000],
      );
      await rpc(
        db,
        OWNER,
        "SELECT public.write_off_customer_debt('Amina', 50, 'Goodwill') AS result",
      );
      const entries = await db.query<Record<string, unknown>>(
        `SELECT kind, amount, history_details FROM public.debt_entries
         WHERE bar_id = 'bar-a' AND customer_name = 'Amina' ORDER BY id`,
      );
      const details = entries.rows.map((row) => row["history_details"] as Record<string, unknown>);
      expect(details).toHaveLength(5);
      expect(details.map((detail) => [detail["balanceBefore"], detail["balanceAfter"]])).toEqual([
        [0, 500],
        [500, 300],
        [300, 400],
        [400, 300],
        [300, 250],
      ]);
      const history = await rpc(db, OWNER, "SELECT public.get_history(NULL,'all',1,100) AS result");
      expect(JSON.stringify(history)).toContain("balanceBefore");
      expect(JSON.stringify(history)).toContain("balanceAfter");
      const sales = await rpc(db, OWNER, "SELECT public.get_history(NULL,'sales',1,100) AS result");
      const activity = await rpc(
        db,
        OWNER,
        "SELECT public.get_history(NULL,'activity',1,100) AS result",
      );
      const salesKeys = (sales["events"] as Array<Record<string, unknown>>).map(
        (event) => event["action_key"],
      );
      const activityKeys = (activity["events"] as Array<Record<string, unknown>>).map(
        (event) => event["action_key"],
      );
      expect(salesKeys).not.toContain("op:debt-add");
      expect(salesKeys).not.toContain("op:debt-payment");
      expect(activityKeys).toContain("op:debt-add");
      expect(activityKeys).toContain("op:debt-payment");
    });
  }, 30_000);
});

describe("audit date and CSV helpers", () => {
  it("uses fixed Nairobi boundaries and escapes exact CSV values", () => {
    expect(nairobiDayBounds("2026-12-27")).toEqual({
      from: DAY_START,
      until: DAY_START + DAY,
    });
    expect(nairobiDayKey(DAY_START - 1)).toBe("2026-12-26");
    expect(nairobiDayBounds("2026-02-30")).toBeNull();
    const event = {
      id: 1,
      event_type: "sale",
      category: "sales",
      product_id: "drink-a",
      product_name: 'Drink, "large"',
      field: "sale",
      stock_before: "10.000",
      stock_after: "9.000",
      quantity_delta: "-1.000",
      quantity_label: "-1 bottle",
      amount: "100",
      reason: "Sale, cash",
      actor_name: "Staff",
      actor_role: "staff",
      occurred_at: DAY_START,
      created_at: DAY_START,
      shift_id: null,
      source_table: "sales",
      source_id: "1",
    } as AuditEvent;
    const csv = auditEventsToCsv([event]);
    expect(csv).toContain('Drink, ""large""');
    expect(csv).toContain("-1.000");
    expect(csv).toContain("2026-12-27T00:00:00+03:00");
  });
});
