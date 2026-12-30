// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DAY = 86_400_000;
const OWNER = "00000000-0000-0000-0000-000000000001";
const STAFF = "00000000-0000-0000-0000-000000000002";
const SPECIAL = new Set([
  "030_owner_money_report.sql",
  "031_owner_money_barrel_cost_guard.sql",
  "032_shift_server_time_guard.sql",
  "034_phone_food_batches.sql",
]);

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
    const migrations = [
      ...readdirSync(`${ROOT}drizzle/migrations`)
        .filter((file) => file.endsWith(".sql"))
        .sort()
        .map((file) => `drizzle/migrations/${file}`),
      ...readdirSync(`${ROOT}sql-migrations`)
        .filter((file) => /^\d{3}_.*\.sql$/.test(file) && !SPECIAL.has(file))
        .sort()
        .map((file) => `sql-migrations/${file}`),
    ];
    for (const file of migrations) await db.exec(readFileSync(`${ROOT}${file}`, "utf8"));
    for (const file of [...SPECIAL].sort())
      await db.exec(readFileSync(`${ROOT}sql-migrations/${file}`, "utf8"));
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
       VALUES ('shift-owner', 'bar-a', $1, 'Owner', $2), ('shift-staff', 'bar-a', $3, 'Staff', $2)`,
      [OWNER, now - 1_000, STAFF],
    );
    await run(db, now);
  } finally {
    await db.close();
  }
}

async function makeProduct(
  db: PGlite,
  now: number,
  name: string,
  kind: string,
  settings: Record<string, unknown>,
  suffix: string,
) {
  const result = await rpc(
    db,
    OWNER,
    `SELECT public.save_food_batch_product($1, $2, $3::jsonb, NULL, '', $4, $5, 'shift-owner') AS result`,
    [name, kind, JSON.stringify(settings), `product-${suffix}`, now],
  );
  return String(result["id"]);
}

async function makeBatch(
  db: PGlite,
  now: number,
  productId: string,
  quantity: number,
  cost: number,
  expected?: number,
  details: Record<string, unknown> = {},
  suffix = "batch",
) {
  const result = await rpc(
    db,
    OWNER,
    `SELECT public.create_food_batch($1, $2, $3, $4, 'Owner', $5::jsonb, '[]'::jsonb,
      $6, $6, 'shift-owner', $7) AS result`,
    [
      productId,
      quantity,
      cost,
      expected ?? null,
      JSON.stringify(details),
      now,
      `operation-${suffix}`,
    ],
  );
  return String(result["id"]);
}

async function sell(
  db: PGlite,
  now: number,
  batchId: string,
  kind: string,
  item: string,
  quantity: number,
  weight?: number,
  pricePerKg?: number,
  suffix = "sale",
  expectedWeight?: number,
) {
  return rpc(
    db,
    OWNER,
    `SELECT public.record_food_batch_sale_audited($1, $2, $3, $4, $5, $6, NULL, 'cash', '', '',
      $7, $7, 'shift-owner', $8, $9) AS result`,
    [
      batchId,
      kind,
      item,
      quantity,
      weight ?? null,
      pricePerKg ?? null,
      now,
      `operation-${suffix}`,
      expectedWeight ?? null,
    ],
  );
}

describe("Phone food batch SQL", () => {
  it("reconciles 10 kg with 7.5 kg sold and 1.8 kg left as 0.7 kg unexplained", async () => {
    await withDatabase(async (db, now) => {
      const product = await makeProduct(
        db,
        now,
        "Beef",
        "meat",
        { raw_price_per_kg: 100, roasted_prices: { "1/4": 30, "1/2": 55, "1": 100 } },
        "meat",
      );
      const batch = await makeBatch(db, now, product, 10, 1000, undefined, {}, "meat");
      await expect(
        rpc(
          db,
          OWNER,
          `SELECT public.create_food_batch($1, $2, $3, NULL, 'Owner', '{}'::jsonb, '[]'::jsonb,
            $4, $4, 'shift-owner', 'operation-meat') AS result`,
          [product, 10, 1001, now],
        ),
      ).rejects.toThrow(/different batch/i);
      await sell(db, now, batch, "raw", "", 1, 7.5, 100, "meat-sale");
      const finished = await rpc(
        db,
        OWNER,
        `SELECT public.finish_food_batch($1, $2::jsonb, $3, $3, 'shift-owner', $4) AS result`,
        [batch, JSON.stringify({ leftOver: 1.8, carryForward: 1.8 }), now + 1, "finish-meat"],
      );
      expect(finished["sold"]).toBe(7.5);
      expect(finished["left_over"]).toBe(1.8);
      expect(finished["unexplained"]).toBe(0.7);
      const carried = await db.query<{ id: string; remaining: number }>(
        "SELECT id, remaining FROM public.food_batches WHERE carried_from = $1",
        [batch],
      );
      expect(carried.rows).toHaveLength(1);
      expect(Number(carried.rows[0]?.remaining)).toBe(1.8);
      const duplicate = await rpc(
        db,
        OWNER,
        `SELECT public.finish_food_batch($1, $2::jsonb, $3, $3, 'shift-owner', $4) AS result`,
        [batch, JSON.stringify({ leftOver: 1.8, carryForward: 1.8 }), now + 1, "finish-meat"],
      );
      expect(duplicate["duplicate"]).toBe(true);
      expect(duplicate["unexplained"]).toBe(0.7);
      await expect(
        rpc(
          db,
          OWNER,
          `SELECT public.finish_food_batch($1, $2::jsonb, $3, $3, 'shift-owner', 'finish-meat') AS result`,
          [batch, JSON.stringify({ leftOver: 1.7, carryForward: 1.7 }), now + 1],
        ),
      ).rejects.toThrow(/different batch finish/i);
    });
  });

  it("keeps fixed roasted raw weights and warns only beyond ten percent", async () => {
    await withDatabase(async (db, now) => {
      const product = await makeProduct(
        db,
        now,
        "Chicken",
        "meat",
        { raw_price_per_kg: 100, roasted_prices: { "1/4": 30, "1/2": 55, "1": 100 } },
        "warning-meat",
      );
      const batch = await makeBatch(db, now, product, 2, 200, undefined, {}, "warning-batch");
      const fixed = await sell(
        db,
        now,
        batch,
        "roasted",
        "1/4",
        1,
        undefined,
        undefined,
        "fixed-roasted",
      );
      expect(fixed["weight_kg"]).toBe(0.25);
      expect(fixed["price"]).toBe(30);
      const warning = await sell(db, now, batch, "raw", "", 1, 1, 120, "warning-sale", 0.9);
      expect(warning["food_price_warning"]).toBe(true);
      expect(warning["price"]).toBe(120);
      const boundary = await sell(db, now, batch, "raw", "", 1, 0.5, 110, "boundary-sale");
      expect(boundary["food_price_warning"]).toBe(false);
      const saved = await db.query<{
        food_weight_kg: number;
        food_expected_weight_kg: number;
        food_price_warning: boolean;
      }>(
        "SELECT food_weight_kg, food_expected_weight_kg, food_price_warning FROM public.sales WHERE food_batch_id = $1 ORDER BY id",
        [batch],
      );
      expect(saved.rows.map((row) => Number(row.food_weight_kg))).toEqual([0.25, 1, 0.5]);
      expect(saved.rows.map((row) => Number(row.food_expected_weight_kg))).toEqual([
        0.25, 0.9, 0.5,
      ]);
      expect(saved.rows.map((row) => row.food_price_warning)).toEqual([false, true, false]);
      const duplicate = await sell(db, now, batch, "raw", "", 1, 1, 120, "warning-sale", 0.9);
      expect(duplicate["duplicate"]).toBe(true);
      await expect(sell(db, now, batch, "raw", "", 1, 1, 120, "warning-sale", 0.8)).rejects.toThrow(
        /different sale/i,
      );
      await expect(sell(db, now, batch, "raw", "", 1, 1, 121, "warning-sale", 0.9)).rejects.toThrow(
        /different sale/i,
      );
      const count = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.sales WHERE food_batch_id = $1",
        [batch],
      );
      expect(count.rows[0]?.count).toBe(3);
    });
  });

  it("records staff meals as costs and owner meals without cash movements", async () => {
    await withDatabase(async (db, now) => {
      const product = await makeProduct(
        db,
        now,
        "Mtura meals",
        "cuts",
        { cuts_per_length: 8, price_per_cut: 20 },
        "meal-cuts",
      );
      const batch = await makeBatch(db, now, product, 1, 160, undefined, {}, "meal-batch");
      await rpc(
        db,
        STAFF,
        `SELECT public.record_food_meal($1, 'staff', 'Amina', 1, 'cut', $2, $2, 'shift-staff', $3) AS result`,
        [batch, now, "meal-staff-operation"],
      );
      await rpc(
        db,
        OWNER,
        `SELECT public.record_food_meal($1, 'owner', 'Owner', 1, 'cut', $2, $2, 'shift-owner', $3) AS result`,
        [batch, now, "meal-owner-operation"],
      );
      const mealRetry = await rpc(
        db,
        STAFF,
        `SELECT public.record_food_meal($1, 'staff', 'Amina', 1, 'cut', $2, $2, 'shift-staff', $3) AS result`,
        [batch, now, "meal-staff-operation"],
      );
      expect(mealRetry["duplicate"]).toBe(true);
      await expect(
        rpc(
          db,
          STAFF,
          `SELECT public.record_food_meal($1, 'staff', 'Changed name', 1, 'cut', $2, $2, 'shift-staff', $3) AS result`,
          [batch, now, "meal-staff-operation"],
        ),
      ).rejects.toThrow(/different meal/i);
      await sell(db, now, batch, "cut", "cut", 6, undefined, undefined, "meal-sale");
      const meals = await db.query<{ meal_type: string; total_cost: number }>(
        "SELECT meal_type, total_cost FROM public.food_meals WHERE batch_id = $1 ORDER BY meal_type",
        [batch],
      );
      expect(meals.rows.map((row) => row.meal_type)).toEqual(["owner", "staff"]);
      expect(meals.rows.map((row) => Number(row.total_cost))).toEqual([20, 20]);
      const money = await db.query<{ category: string; amount: number }>(
        "SELECT category, amount FROM public.money_entries WHERE bar_id = 'bar-a' ORDER BY id",
      );
      expect(money.rows).toHaveLength(1);
      expect(money.rows[0]).toMatchObject({ category: "Sales", amount: 120 });
      const sales = await db.query<{ cost_per_unit: number; food_batch_id: string }>(
        "SELECT cost_per_unit, food_batch_id FROM public.sales WHERE food_batch_id = $1",
        [batch],
      );
      expect(sales.rows).toHaveLength(1);
      expect(Number(sales.rows[0]?.cost_per_unit)).toBe(20);
      const audit = await db.query<{ event_type: string; old_value: unknown; new_value: unknown }>(
        "SELECT event_type, old_value, new_value FROM public.audit_events WHERE source_table = 'food_meals' ORDER BY event_type",
      );
      expect(audit.rows.map((row) => row.event_type)).toEqual(["owner_meal", "staff_meal"]);
      expect(audit.rows.every((row) => row.new_value && !row.old_value)).toBe(true);
      const report = await rpc(db, OWNER, "SELECT public.get_food_report($1, $2, $3) AS result", [
        "bar-a",
        now - DAY,
        now + DAY,
      ]);
      expect(Number(report["combined"])).toBe(120);
      expect(report["sales"]).toHaveLength(1);
      const source = await rpc(
        db,
        OWNER,
        "SELECT public.get_food_report_source($1, $2, $3, $4) AS result",
        ["bar-a", now - DAY, now + DAY, now],
      );
      expect(source["foodMeals"]).toHaveLength(2);
      expect(source["foodBatches"]).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: batch })]),
      );
      await expect(
        rpc(db, STAFF, "SELECT public.get_food_report($1, $2, $3) AS result", [
          "bar-a",
          now - DAY,
          now + DAY,
        ]),
      ).rejects.toThrow(/owner access/i);
    });
  });

  it("keeps product operation retries idempotent after later edits", async () => {
    await withDatabase(async (db, now) => {
      const saveSql = `SELECT public.save_food_batch_product(
        $1, $2, $3::jsonb, $4, $5, $6, $7, 'shift-owner') AS result`;
      const settings = JSON.stringify({
        raw_price_per_kg: 100,
        roasted_prices: { "1/4": 30, "1/2": 55, "1": 100 },
      });
      const createOperation = "product-create-operation";
      const first = await rpc(db, OWNER, saveSql, [
        "Beef",
        "meat",
        settings,
        null,
        "setup",
        createOperation,
        now,
      ]);
      const productId = String(first["id"]);
      const createRetry = await rpc(db, OWNER, saveSql, [
        "Beef",
        "meat",
        settings,
        null,
        "setup",
        createOperation,
        now,
      ]);
      expect(createRetry["duplicate"]).toBe(true);
      expect(createRetry["id"]).toBe(productId);

      const editOperation = "product-edit-operation";
      const edit = await rpc(db, OWNER, saveSql, [
        "Beef updated",
        "meat",
        settings,
        productId,
        "Price correction",
        editOperation,
        now + 1,
      ]);
      expect(edit["name"]).toBe("Beef updated");
      await rpc(db, OWNER, saveSql, [
        "Beef later",
        "meat",
        settings,
        productId,
        "Later correction",
        "product-later-operation",
        now + 2,
      ]);
      const oldEditRetry = await rpc(db, OWNER, saveSql, [
        "Beef updated",
        "meat",
        settings,
        productId,
        "Price correction",
        editOperation,
        now + 1,
      ]);
      expect(oldEditRetry["duplicate"]).toBe(true);
      expect(oldEditRetry["name"]).toBe("Beef updated");
      await expect(
        rpc(db, OWNER, saveSql, [
          "Beef changed again",
          "meat",
          settings,
          productId,
          "Price correction",
          editOperation,
          now + 1,
        ]),
      ).rejects.toThrow(/different product/i);
      await expect(
        rpc(db, OWNER, saveSql, [
          "Different beef",
          "meat",
          settings,
          null,
          "setup",
          createOperation,
          now,
        ]),
      ).rejects.toThrow(/different product/i);
      const products = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.drinks WHERE bar_id = 'bar-a' AND product_type = 'food_batch'",
      );
      expect(products.rows[0]?.count).toBe(1);
      await db.exec(readFileSync(`${ROOT}sql-migrations/034_phone_food_batches.sql`, "utf8"));
      const afterRerun = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM public.drinks WHERE bar_id = 'bar-a' AND product_type = 'food_batch'",
      );
      expect(afterRerun.rows[0]?.count).toBe(1);
    });
  });

  it("rejects operation ID reuse across every Food operation type", async () => {
    await withDatabase(async (db, now) => {
      const settings = { cuts_per_length: 8, price_per_cut: 20 };
      const product = await makeProduct(
        db,
        now,
        "Cross-type mtura",
        "cuts",
        settings,
        "cross-product",
      );
      const batch = await makeBatch(db, now, product, 1, 160, undefined, {}, "cross-batch");
      const targetBatch = await makeBatch(db, now, product, 1, 160, undefined, {}, "cross-target");
      await rpc(
        db,
        OWNER,
        `SELECT public.record_food_meal($1, 'staff', 'Amina', 1, 'cut', $2, $2, 'shift-owner', 'operation-cross-meal') AS result`,
        [batch, now],
      );
      await sell(db, now, batch, "cut", "cut", 1, undefined, undefined, "cross-sale");
      await rpc(
        db,
        OWNER,
        `SELECT public.finish_food_batch($1, $2::jsonb, $3, $3, 'shift-owner', 'operation-cross-finish') AS result`,
        [batch, JSON.stringify({ leftOver: 6, carryForward: 0 }), now + 1],
      );

      const sourceIds = {
        product: "product-cross-product",
        batch: "operation-cross-batch",
        meal: "operation-cross-meal",
        sale: "operation-cross-sale",
        finish: "operation-cross-finish",
      } as const;
      const targets = [
        {
          type: "product" as const,
          run: (operationId: string) =>
            rpc(
              db,
              OWNER,
              `SELECT public.save_food_batch_product($1, 'cuts', $2::jsonb, NULL, 'setup', $3, $4, 'shift-owner') AS result`,
              ["Another product", JSON.stringify(settings), operationId, now],
            ),
        },
        {
          type: "batch" as const,
          run: (operationId: string) =>
            rpc(
              db,
              OWNER,
              `SELECT public.create_food_batch($1, 1, 160, NULL, 'Owner', '{}'::jsonb, '[]'::jsonb, $2, $2, 'shift-owner', $3) AS result`,
              [product, now, operationId],
            ),
        },
        {
          type: "meal" as const,
          run: (operationId: string) =>
            rpc(
              db,
              OWNER,
              `SELECT public.record_food_meal($1, 'staff', 'Amina', 1, 'cut', $2, $2, 'shift-owner', $3) AS result`,
              [targetBatch, now, operationId],
            ),
        },
        {
          type: "sale" as const,
          run: (operationId: string) =>
            rpc(
              db,
              OWNER,
              `SELECT public.record_food_batch_sale_audited($1, 'cut', 'cut', 1, NULL, NULL, NULL, 'cash', '', '', $2, $2, 'shift-owner', $3, NULL) AS result`,
              [targetBatch, now, operationId],
            ),
        },
        {
          type: "finish" as const,
          run: (operationId: string) =>
            rpc(
              db,
              OWNER,
              `SELECT public.finish_food_batch($1, $2::jsonb, $3, $3, 'shift-owner', $4) AS result`,
              [targetBatch, JSON.stringify({ leftOver: 8, carryForward: 0 }), now + 1, operationId],
            ),
        },
      ];

      for (const [sourceType, operationId] of Object.entries(sourceIds)) {
        for (const target of targets) {
          if (sourceType === target.type) continue;
          await expect(target.run(operationId)).rejects.toThrow(
            /different transaction|different (product|batch|meal|sale|finish)/i,
          );
        }
      }

      await expect(
        rpc(db, OWNER, "SELECT public.run_bar_operation($1, 'waste', $2::jsonb) AS result", [
          sourceIds.product,
          JSON.stringify({ operationId: sourceIds.product }),
        ]),
      ).rejects.toThrow(/different transaction/i);

      await db.query(
        `INSERT INTO public.drinks(
          id, bar_id, name, size, full_price, stock_ml, open, divisible, keg, goods, product_type
        ) VALUES (
          'legacy-drink', 'bar-a', 'Legacy drink', 1000, 100, 10000, 10000, 1, 0, 0, 'bottle'
        )`,
      );
      await expect(
        rpc(
          db,
          OWNER,
          `SELECT public.record_sale_timed(
            'legacy-drink', 'full', 1, 'cash', '', '', $1, '', $2, $2, 'shift-owner'
          ) AS result`,
          [sourceIds.batch, now],
        ),
      ).rejects.toThrow(/different transaction|different sale/i);

      const counts = await db.query<{
        products: number;
        batches: number;
        meals: number;
        sales: number;
      }>(
        `SELECT
          (SELECT count(*)::int FROM public.drinks WHERE product_type = 'food_batch') AS products,
          (SELECT count(*)::int FROM public.food_batches) AS batches,
          (SELECT count(*)::int FROM public.food_meals) AS meals,
          (SELECT count(*)::int FROM public.sales WHERE food_batch_id IS NOT NULL) AS sales`,
      );
      expect(counts.rows[0]).toEqual({ products: 1, batches: 2, meals: 1, sales: 1 });
    });
  });

  it("records 8 mtura cuts with 6 sold as KES 120 sold and 2 cuts left", async () => {
    await withDatabase(async (db, now) => {
      const product = await makeProduct(
        db,
        now,
        "Mtura",
        "cuts",
        { cuts_per_length: 8, price_per_cut: 20 },
        "cuts",
      );
      const batch = await makeBatch(db, now, product, 1, 160, undefined, {}, "cuts");
      const sale = await sell(db, now, batch, "cut", "cut", 6, undefined, undefined, "cuts-sale");
      expect(sale["price"]).toBe(120);
      const finished = await rpc(
        db,
        OWNER,
        `SELECT public.finish_food_batch($1, $2::jsonb, $3, $3, 'shift-owner', $4) AS result`,
        [batch, JSON.stringify({ leftOver: 2, carryForward: 2 }), now + 1, "finish-cuts"],
      );
      expect(finished["sold"]).toBe(6);
      expect(finished["actual_money"]).toBe(120);
      expect(finished["left_over"]).toBe(2);
      expect(finished["unexplained"]).toBe(0);
    });
  });
});
