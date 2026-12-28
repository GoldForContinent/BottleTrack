-- 030: Owner Money report, recurring expense metadata, and historical values.
--
-- The report is calculated by the server from this one bar-scoped source
-- response. Existing money entries remain append-only. New snapshots are
-- captured from the audit trail and debt entries; old rows are never assigned
-- a guessed historical balance or cost.

BEGIN;

-- Money categories used by the Owner desk recording form. The old categories
-- remain valid so existing ledgers and offline retries keep working.
ALTER TABLE public.money_entries DROP CONSTRAINT IF EXISTS money_entries_category_check;
ALTER TABLE public.money_entries ADD CONSTRAINT money_entries_category_check CHECK (category IN (
  'Sales',
  'Debt paid',
  'Cash added',
  'Refunds',
  'Stock bought',
  'Owner took',
  'Staff lunch',
  'Transport',
  'Other expense',
  'M-Pesa charges',
  'Moved between cash and M-Pesa',
  'Shortage',
  'Surplus',
  'Wages',
  'Rent',
  'Bills',
  'Licences',
  'Repairs',
  'Tax',
  'Loan interest',
  'Loan repayment',
  'Equipment bought',
  'Stock loss'
));

-- Recurring bills live beside, not inside, the append-only cash ledger. A
-- monthly bill therefore allocates its profit expense over Nairobi calendar
-- days without inventing daily Cash/M-Pesa movements.
CREATE TABLE IF NOT EXISTS public.money_entry_details (
  entry_id bigint PRIMARY KEY REFERENCES public.money_entries(id) ON DELETE RESTRICT,
  frequency text NOT NULL DEFAULT 'once' CHECK (frequency IN ('once', 'monthly')),
  created_at bigint NOT NULL DEFAULT (extract(epoch from now()) * 1000)::bigint
);
ALTER TABLE public.money_entry_details ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.money_entry_details FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.money_entry_details TO authenticated;
GRANT ALL ON public.money_entry_details TO service_role;
DROP POLICY IF EXISTS money_entry_details_read_owner ON public.money_entry_details;
CREATE POLICY money_entry_details_read_owner ON public.money_entry_details
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.money_entries e
    WHERE e.id = public.money_entry_details.entry_id AND public.is_bar_owner(e.bar_id)
  ));

-- A waste row carries the cost that applied when the loss was recorded. Null
-- on an older row means unknown; the report must not substitute today's cost.
ALTER TABLE public.waste ADD COLUMN IF NOT EXISTS unit_cost numeric;
ALTER TABLE public.waste ADD COLUMN IF NOT EXISTS cost_snapshot jsonb;
-- 028 normally supplies this column. Keep this migration usable in an older
-- fixture/schema order as well; the capture trigger only uses exact details.
ALTER TABLE public.debt_entries ADD COLUMN IF NOT EXISTS history_details jsonb;

CREATE OR REPLACE FUNCTION public.money_product_unit_cost(p_product jsonb)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN COALESCE(p_product->>'product_type', '') = 'food' THEN
      COALESCE((p_product->>'food_unit_cost')::numeric, (p_product->>'cost')::numeric, 0)
    WHEN COALESCE((p_product->>'keg')::integer, 0) = 1 THEN
      CASE WHEN COALESCE((p_product->>'barrel_ml')::numeric, 0) > 0 THEN
        COALESCE((p_product->>'cost')::numeric, 0) / (p_product->>'barrel_ml')::numeric
      ELSE 0 END
    WHEN COALESCE((p_product->>'size')::numeric, 0) > 0 THEN
      COALESCE((p_product->>'cost')::numeric, 0) / (p_product->>'size')::numeric
    ELSE 0
  END
$$;
REVOKE ALL ON FUNCTION public.money_product_unit_cost(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.money_product_unit_cost(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.capture_waste_cost()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_product public.drinks%ROWTYPE;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
BEGIN
  -- A snapshot supplied by the writer is the only source for a backdated
  -- loss. If it has no usable unit cost, leave the cost unknown rather than
  -- replacing it with today's product price.
  IF NEW.cost_snapshot IS NOT NULL AND NEW.cost_snapshot <> '{}'::jsonb THEN
    IF NEW.unit_cost IS NULL THEN
      NEW.unit_cost := public.money_product_unit_cost(NEW.cost_snapshot);
      IF NEW.unit_cost <= 0 THEN NEW.unit_cost := NULL; END IF;
    END IF;
    IF NEW.unit_cost IS NULL OR NEW.unit_cost <= 0 THEN NEW.unit_cost := NULL; END IF;
    RETURN NEW;
  END IF;
  -- An offline receipt can sync long after its economic time. Its insert must
  -- not borrow the product cost in force at sync time.
  IF NEW.t IS NULL OR NEW.t < v_now THEN RETURN NEW; END IF;
  IF NEW.unit_cost IS NULL OR NEW.cost_snapshot IS NULL OR NEW.cost_snapshot = '{}'::jsonb THEN
    SELECT * INTO v_product FROM public.drinks
      WHERE id = NEW.drink AND bar_id = NEW.bar_id LIMIT 1;
    IF FOUND THEN
      IF NEW.unit_cost IS NULL THEN NEW.unit_cost := public.stock_unit_cost(v_product); END IF;
      IF NEW.cost_snapshot IS NULL OR NEW.cost_snapshot = '{}'::jsonb THEN
        NEW.cost_snapshot := to_jsonb(v_product);
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_waste_cost() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS waste_money_cost_capture ON public.waste;
CREATE TRIGGER waste_money_cost_capture
  BEFORE INSERT ON public.waste
  FOR EACH ROW EXECUTE FUNCTION public.capture_waste_cost();

-- The stock form includes the product snapshot in its offline receipt. The
-- receipt is written before the waste row, and its response is written after
-- the waste row, so this trigger can preserve that snapshot without changing
-- the established record_waste_offline signature. Rows without a supplied
-- snapshot remain unknown; in particular, a backdated receipt never borrows
-- the product's current cost.
CREATE OR REPLACE FUNCTION public.capture_offline_waste_cost()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_snapshot jsonb;
BEGIN
  IF NEW.operation_type IS DISTINCT FROM 'waste'
     OR NEW.response IS NULL OR NULLIF(NEW.response->>'id', '') IS NULL THEN
    RETURN NEW;
  END IF;
  v_snapshot := COALESCE(NEW.payload->'costSnapshot', NEW.payload->'cost_snapshot');
  IF jsonb_typeof(v_snapshot) IS DISTINCT FROM 'object' OR v_snapshot = '{}'::jsonb THEN
    RETURN NEW;
  END IF;
  UPDATE public.waste w
  SET cost_snapshot = v_snapshot,
      unit_cost = public.money_product_unit_cost(v_snapshot)
  WHERE w.bar_id = NEW.bar_id
    AND w.id = NEW.response->>'id'
    AND w.cost_snapshot IS NULL
    AND w.unit_cost IS NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_offline_waste_cost() FROM PUBLIC, anon, authenticated, service_role;

DO $owner_money_offline_waste$
BEGIN
  IF to_regclass('public.offline_operation_receipts') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS offline_waste_cost_capture ON public.offline_operation_receipts;
    CREATE TRIGGER offline_waste_cost_capture
      AFTER UPDATE OF response ON public.offline_operation_receipts
      FOR EACH ROW EXECUTE FUNCTION public.capture_offline_waste_cost();
  END IF;
END;
$owner_money_offline_waste$;

-- Full stock balances at recorded movements. snapshot_at is the economic
-- time; created_at records when the snapshot became known. The report uses
-- both so a later backfill cannot silently rewrite an earlier period.
CREATE TABLE IF NOT EXISTS public.stock_value_snapshots (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  bar_id text NOT NULL REFERENCES public.bars(id) ON DELETE RESTRICT,
  product_id text NOT NULL,
  product_name text NOT NULL DEFAULT '',
  snapshot_at bigint NOT NULL,
  created_at bigint NOT NULL,
  stock_ml numeric NOT NULL,
  unit_cost numeric,
  product_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key text NOT NULL,
  UNIQUE (bar_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS stock_value_snapshots_bar_product_time_idx
  ON public.stock_value_snapshots (bar_id, product_id, snapshot_at, id);
ALTER TABLE public.stock_value_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stock_value_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.stock_value_snapshots TO authenticated;
GRANT ALL ON public.stock_value_snapshots TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.stock_value_snapshots_id_seq TO service_role;
DROP POLICY IF EXISTS stock_value_snapshots_read_owner ON public.stock_value_snapshots;
CREATE POLICY stock_value_snapshots_read_owner ON public.stock_value_snapshots
  FOR SELECT TO authenticated USING (public.is_bar_owner(bar_id));

CREATE OR REPLACE FUNCTION public.capture_stock_value_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_product jsonb := COALESCE(NEW.product_snapshot, '{}'::jsonb);
  v_unit_cost numeric;
  v_name text := COALESCE(NEW.product_name, '');
  v_waste_id text;
  v_is_waste boolean := NEW.event_type = 'waste' OR NEW.field = 'waste';
BEGIN
  IF NEW.product_id IS NULL OR NEW.stock_after IS NULL THEN RETURN NEW; END IF;
  IF v_is_waste THEN
    -- The operational audit trigger also carries the current drinks row. For
    -- waste, only the cost saved on the waste row is eligible; otherwise an
    -- unknown snapshot is retained so the report cannot borrow today's cost.
    v_waste_id := COALESCE(
      CASE WHEN NEW.source_table = 'waste' THEN NEW.source_id END,
      NULLIF(NEW.new_value->>'id', ''),
      NULLIF(NEW.metadata->>'id', '')
    );
    SELECT COALESCE(w.cost_snapshot, '{}'::jsonb), w.unit_cost
      INTO v_product, v_unit_cost
      FROM public.waste w
      WHERE w.bar_id = NEW.bar_id AND w.id = v_waste_id;
    IF NOT FOUND THEN
      v_product := '{}'::jsonb;
      v_unit_cost := NULL;
    END IF;
  ELSE
    v_unit_cost := public.money_product_unit_cost(v_product);
  END IF;
  -- Empty snapshots are not evidence of a zero buying price. Waste is the
  -- exception: retain an unknown marker rather than silently losing the
  -- movement and leaving an earlier balance looking current.
  IF v_product = '{}'::jsonb AND NOT v_is_waste THEN RETURN NEW; END IF;
  IF v_name = '' AND NEW.product_id IS NOT NULL THEN v_name := NEW.product_id; END IF;
  INSERT INTO public.stock_value_snapshots (
    bar_id, product_id, product_name, snapshot_at, created_at,
    stock_ml, unit_cost, product_snapshot, dedupe_key
  ) VALUES (
    NEW.bar_id, NEW.product_id, COALESCE(v_name, NEW.product_id),
    NEW.occurred_at, NEW.created_at, NEW.stock_after,
    CASE WHEN v_product = '{}'::jsonb AND v_unit_cost IS NULL THEN NULL
      ELSE COALESCE(v_unit_cost, public.money_product_unit_cost(v_product)) END,
    v_product, 'audit:' || NEW.id::text
  ) ON CONFLICT (bar_id, dedupe_key) DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_stock_value_snapshot() FROM PUBLIC, anon, authenticated, service_role;

-- A receipt can supply a cost just after the waste audit row was written.
-- Update only the snapshot belonging to that waste movement; never rewrite
-- an unrelated current product snapshot.
CREATE OR REPLACE FUNCTION public.capture_waste_snapshot_cost_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.cost_snapshot IS NULL AND NEW.unit_cost IS NULL THEN RETURN NEW; END IF;
  UPDATE public.stock_value_snapshots s
  SET product_snapshot = COALESCE(NEW.cost_snapshot, s.product_snapshot),
      unit_cost = COALESCE(
        NEW.unit_cost,
        public.money_product_unit_cost(COALESCE(NEW.cost_snapshot, s.product_snapshot))
      )
  FROM public.audit_events a
  WHERE a.bar_id = NEW.bar_id
    AND (a.event_type = 'waste' OR a.field = 'waste')
    AND COALESCE(
      CASE WHEN a.source_table = 'waste' THEN a.source_id END,
      NULLIF(a.new_value->>'id', ''),
      NULLIF(a.metadata->>'id', '')
    ) = NEW.id
    AND s.bar_id = a.bar_id
    AND s.dedupe_key = 'audit:' || a.id::text;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_waste_snapshot_cost_update() FROM PUBLIC, anon, authenticated, service_role;

-- Normal deployment runs after 026. The conditional also keeps this migration
-- safe in older/schema-fixture installations which install audit later; rerun
-- this file after 026 to install the trigger and backfill in that case.
DO $owner_money_audit$
BEGIN
  IF to_regclass('public.audit_events') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS audit_stock_value_snapshot ON public.audit_events;
    CREATE TRIGGER audit_stock_value_snapshot
      AFTER INSERT ON public.audit_events
      FOR EACH ROW EXECUTE FUNCTION public.capture_stock_value_snapshot();
    DROP TRIGGER IF EXISTS waste_snapshot_cost_update ON public.waste;
    CREATE TRIGGER waste_snapshot_cost_update
      AFTER UPDATE OF cost_snapshot, unit_cost ON public.waste
      FOR EACH ROW EXECUTE FUNCTION public.capture_waste_snapshot_cost_update();

    -- Preserve snapshots already present in the audit trail without inventing
    -- values for older, unaudited movements or empty product snapshots.
    INSERT INTO public.stock_value_snapshots (
      bar_id, product_id, product_name, snapshot_at, created_at,
      stock_ml, unit_cost, product_snapshot, dedupe_key
    )
    SELECT
      a.bar_id, a.product_id, COALESCE(NULLIF(a.product_name, ''), a.product_id),
      a.occurred_at, a.created_at, a.stock_after,
      CASE WHEN a.event_type = 'waste' OR a.field = 'waste' THEN
        COALESCE(
          w.unit_cost,
          NULLIF(public.money_product_unit_cost(COALESCE(w.cost_snapshot, '{}'::jsonb)), 0)
        )
      ELSE public.money_product_unit_cost(a.product_snapshot) END,
      CASE WHEN a.event_type = 'waste' OR a.field = 'waste' THEN
        COALESCE(w.cost_snapshot, '{}'::jsonb)
      ELSE a.product_snapshot END,
      'audit:' || a.id::text
    FROM public.audit_events a
    LEFT JOIN public.waste w ON w.bar_id = a.bar_id AND w.id = COALESCE(
      CASE WHEN a.source_table = 'waste' THEN a.source_id END,
      NULLIF(a.new_value->>'id', ''),
      NULLIF(a.metadata->>'id', '')
    )
    WHERE a.product_id IS NOT NULL AND a.stock_after IS NOT NULL
      AND (a.product_snapshot <> '{}'::jsonb OR a.event_type = 'waste' OR a.field = 'waste')
    ON CONFLICT (bar_id, dedupe_key) DO NOTHING;
  END IF;
END;
$owner_money_audit$;

-- Current products get a baseline at migration time. It is deliberately not
-- backdated: using it for an earlier date would use today's stock as a guess.
INSERT INTO public.stock_value_snapshots (
  bar_id, product_id, product_name, snapshot_at, created_at,
  stock_ml, unit_cost, product_snapshot, dedupe_key
)
SELECT
  d.bar_id, d.id, d.name,
  (extract(epoch from now()) * 1000)::bigint,
  (extract(epoch from now()) * 1000)::bigint,
  d.stock_ml, public.stock_unit_cost(d), to_jsonb(d),
  'baseline:' || d.bar_id || ':' || d.id
FROM public.drinks d
ON CONFLICT (bar_id, dedupe_key) DO NOTHING;

-- Customer balances have the same economic-time/known-time distinction.
CREATE TABLE IF NOT EXISTS public.debt_balance_snapshots (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  bar_id text NOT NULL REFERENCES public.bars(id) ON DELETE RESTRICT,
  customer_name text NOT NULL,
  snapshot_at bigint NOT NULL,
  created_at bigint NOT NULL,
  amount bigint NOT NULL,
  entry_id bigint,
  dedupe_key text NOT NULL,
  UNIQUE (bar_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS debt_balance_snapshots_bar_customer_time_idx
  ON public.debt_balance_snapshots (bar_id, customer_name, snapshot_at, id);
ALTER TABLE public.debt_balance_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.debt_balance_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.debt_balance_snapshots TO authenticated;
GRANT ALL ON public.debt_balance_snapshots TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.debt_balance_snapshots_id_seq TO service_role;
DROP POLICY IF EXISTS debt_balance_snapshots_read_owner ON public.debt_balance_snapshots;
CREATE POLICY debt_balance_snapshots_read_owner ON public.debt_balance_snapshots
  FOR SELECT TO authenticated USING (public.is_bar_owner(bar_id));

CREATE OR REPLACE FUNCTION public.capture_debt_balance_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
BEGIN
  -- 028 records the exact before/after balance on the debt entry when the
  -- customer row was updated in the same transaction. If that detail is absent
  -- there is no safe balance to snapshot; do not guess from the current row.
  IF NEW.history_details IS NULL
     OR NULLIF(NEW.history_details->>'balanceAfter', '') IS NULL THEN
    RETURN NEW;
  END IF;
  INSERT INTO public.debt_balance_snapshots (
    bar_id, customer_name, snapshot_at, created_at, amount, entry_id, dedupe_key
  )
  VALUES (
    NEW.bar_id, NEW.customer_name, NEW.t, v_now,
    (NEW.history_details->>'balanceAfter')::bigint, NEW.id,
    'debt:' || NEW.id::text
  ) ON CONFLICT (bar_id, dedupe_key) DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_debt_balance_snapshot() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS debt_entries_balance_snapshot ON public.debt_entries;
CREATE TRIGGER debt_entries_balance_snapshot
  AFTER INSERT ON public.debt_entries
  FOR EACH ROW EXECUTE FUNCTION public.capture_debt_balance_snapshot();

-- Reuse exact balance details already captured by 028. This is not a
-- reconstruction from today's debts table; rows without details stay unknown.
INSERT INTO public.debt_balance_snapshots (
  bar_id, customer_name, snapshot_at, created_at, amount, entry_id, dedupe_key
)
SELECT
  d.bar_id, d.customer_name, d.t, COALESCE(d.synced_at, d.t),
  (d.history_details->>'balanceAfter')::bigint, d.id, 'debt:' || d.id::text
FROM public.debt_entries d
WHERE d.history_details IS NOT NULL
  AND NULLIF(d.history_details->>'balanceAfter', '') IS NOT NULL
ON CONFLICT (bar_id, dedupe_key) DO NOTHING;

-- This is a baseline for the current balance only. It is not backdated and is
-- never used to manufacture a balance for a date before it was captured.
INSERT INTO public.debt_balance_snapshots (
  bar_id, customer_name, snapshot_at, created_at, amount, entry_id, dedupe_key
)
SELECT
  d.bar_id, d.name,
  (extract(epoch from now()) * 1000)::bigint,
  (extract(epoch from now()) * 1000)::bigint,
  d.amount, NULL, 'baseline:' || d.bar_id || ':' || d.name
FROM public.debts d
ON CONFLICT (bar_id, dedupe_key) DO NOTHING;

-- Owner recording for the expanded categories. This is a new RPC rather than
-- a change to the old signature, so existing offline clients keep their
-- original calls. The database, not the browser, derives the bar and role.
CREATE OR REPLACE FUNCTION public.record_owner_money(
  p_category text,
  p_account text,
  p_amount bigint,
  p_counter_account text DEFAULT NULL,
  p_note text DEFAULT '',
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL,
  p_operation_id text DEFAULT '',
  p_frequency text DEFAULT 'once'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_role text;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_synced_at bigint := COALESCE(p_synced_at, v_now);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_synced_at);
  v_operation_id text := COALESCE(NULLIF(btrim(COALESCE(p_operation_id, '')), ''), gen_random_uuid()::text);
  v_account text := p_account;
  v_counter text := p_counter_account;
  v_frequency text := COALESCE(p_frequency, 'once');
  v_signed bigint;
  v_shift public.shifts%ROWTYPE;
  v_shift_id text;
  v_shift_found boolean := false;
  v_existing public.money_entries%ROWTYPE;
  v_entry_id bigint;
  v_open_count integer;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;
  SELECT role INTO v_role FROM public.user_roles WHERE user_id = auth.uid();
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);

  IF p_category NOT IN (
    'Staff lunch', 'Transport', 'Other expense', 'Owner took', 'Cash added',
    'Moved between cash and M-Pesa', 'M-Pesa charges', 'Wages', 'Rent', 'Bills',
    'Licences', 'Repairs', 'Tax', 'Loan interest', 'Loan repayment',
    'Equipment bought', 'Shortage', 'Surplus', 'Stock loss'
  ) THEN
    RAISE EXCEPTION 'Choose a valid money category';
  END IF;
  IF v_role <> 'owner' AND p_category NOT IN ('Staff lunch', 'Transport', 'Other expense') THEN
    RAISE EXCEPTION 'Owner access is required for this money category';
  END IF;
  IF v_role = 'owner' AND p_category NOT IN ('Staff lunch', 'Transport', 'Other expense') THEN
    PERFORM public.assert_owner_subscription_access();
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'Enter an amount greater than zero'; END IF;
  IF btrim(COALESCE(p_note, '')) = '' THEN RAISE EXCEPTION 'A note is required'; END IF;
  IF v_occurred_at > v_now THEN RAISE EXCEPTION 'Entry time cannot be in the future'; END IF;
  IF v_account NOT IN ('cash', 'mpesa') THEN RAISE EXCEPTION 'Choose Cash or M-Pesa'; END IF;
  IF v_frequency NOT IN ('once', 'monthly') THEN
    RAISE EXCEPTION 'Choose once or monthly';
  END IF;
  IF v_frequency = 'monthly' AND p_category <> 'Bills' THEN
    RAISE EXCEPTION 'Only bills can be monthly';
  END IF;

  IF p_category = 'Cash added' THEN
    v_account := 'cash'; v_counter := NULL; v_signed := p_amount;
  ELSIF p_category = 'M-Pesa charges' THEN
    v_account := 'mpesa'; v_counter := NULL; v_signed := -p_amount;
  ELSIF p_category = 'Moved between cash and M-Pesa' THEN
    IF v_counter IS NULL OR v_counter NOT IN ('cash', 'mpesa') OR v_counter = v_account THEN
      RAISE EXCEPTION 'Choose a different destination account';
    END IF;
    v_signed := -p_amount;
  ELSIF p_category = 'Surplus' THEN
    v_counter := NULL; v_signed := p_amount;
  ELSE
    v_counter := NULL; v_signed := -p_amount;
  END IF;

  SELECT * INTO v_existing FROM public.money_entries
    WHERE bar_id = v_bar_id AND operation_id = v_operation_id;
  IF FOUND THEN
    IF (p_shift_id IS NOT NULL AND btrim(p_shift_id) <> ''
        AND v_existing.shift_id IS DISTINCT FROM p_shift_id)
       OR v_existing.account IS DISTINCT FROM v_account
       OR v_existing.counter_account IS DISTINCT FROM v_counter
       OR v_existing.amount IS DISTINCT FROM v_signed
       OR v_existing.category IS DISTINCT FROM p_category
       OR v_existing.note IS DISTINCT FROM left(btrim(COALESCE(p_note, '')), 300)
       OR v_existing.occurred_at IS DISTINCT FROM v_occurred_at
       OR COALESCE((SELECT md.frequency FROM public.money_entry_details md
                    WHERE md.entry_id = v_existing.id), 'once') IS DISTINCT FROM v_frequency THEN
      RAISE EXCEPTION 'Operation ID was already used for a different entry';
    END IF;
    RETURN jsonb_build_object('duplicate', true, 'entry_id', v_existing.id,
      'category', v_existing.category, 'shift_id', v_existing.shift_id);
  END IF;

  v_shift := NULL;
  v_shift_id := NULL;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' THEN
    SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Shift does not belong to this bar'; END IF;
    v_shift_found := true;
  ELSE
    SELECT * INTO v_shift FROM public.shifts
      WHERE bar_id = v_bar_id AND user_id = auth.uid()::text
        AND open_at <= v_occurred_at AND (close_at IS NULL OR v_occurred_at < close_at)
      ORDER BY open_at DESC LIMIT 1;
    v_shift_found := FOUND;
    IF NOT v_shift_found AND public.is_bar_owner(v_bar_id) THEN
      SELECT count(*) INTO v_open_count FROM public.shifts
        WHERE bar_id = v_bar_id AND close_at IS NULL AND open_at <= v_occurred_at;
      IF v_open_count = 1 THEN
        SELECT * INTO v_shift FROM public.shifts
          WHERE bar_id = v_bar_id AND close_at IS NULL AND open_at <= v_occurred_at
          ORDER BY open_at DESC LIMIT 1;
        v_shift_found := FOUND;
      ELSIF v_open_count > 1 THEN
        RAISE EXCEPTION 'Multiple shifts are open; provide a shift explicitly';
      END IF;
    END IF;
    IF NOT v_shift_found AND NOT public.is_bar_owner(v_bar_id) THEN
      RAISE EXCEPTION 'Start a shift first';
    END IF;
  END IF;
  IF v_shift_found THEN v_shift_id := v_shift.id; END IF;
  PERFORM public._phase2_validate_entry_shift(v_shift, v_bar_id, v_occurred_at, auth.uid()::text);

  v_entry_id := public.append_money_entry(
    p_bar_id => v_bar_id,
    p_account => v_account,
    p_counter_account => v_counter,
    p_amount => v_signed,
    p_category => p_category,
    p_note => left(btrim(p_note), 300),
    p_reason => CASE WHEN p_category IN ('Shortage', 'Surplus', 'Stock loss')
      THEN left(btrim(p_note), 300) ELSE '' END,
    p_user_id => auth.uid()::text,
    p_user_name => COALESCE(v_name, ''),
    p_shift_id => v_shift_id,
    p_occurred_at => v_occurred_at,
    p_synced_at => v_synced_at,
    p_source_type => 'money',
    p_source_id => v_operation_id,
    p_operation_id => v_operation_id
  );
  IF v_shift_found AND v_shift.close_at IS NOT NULL AND v_synced_at > v_shift.close_at THEN
    PERFORM public._phase2_refresh_closed_shift(v_shift.id);
  END IF;
  INSERT INTO public.money_entry_details (entry_id, frequency)
  VALUES (v_entry_id, v_frequency)
  ON CONFLICT (entry_id) DO NOTHING;

  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'money_entry', jsonb_build_object(
    'entry_id', v_entry_id, 'category', p_category, 'account', v_account,
    'counter_account', v_counter, 'amount', v_signed, 'note', left(btrim(p_note), 300),
    'occurred_at', v_occurred_at, 'synced_at', v_synced_at, 'shift_id', v_shift_id,
    'frequency', v_frequency
  ), v_operation_id, auth.uid()::text, COALESCE(v_name, ''), v_synced_at);
  RETURN jsonb_build_object(
    'entry_id', v_entry_id, 'category', p_category, 'account', v_account,
    'counter_account', v_counter, 'amount', v_signed, 'note', left(btrim(p_note), 300),
    'occurred_at', v_occurred_at, 'synced_at', v_synced_at, 'shift_id', v_shift_id,
    'frequency', v_frequency
  );
END;
$$;
REVOKE ALL ON FUNCTION public.record_owner_money(text, text, bigint, text, text, bigint, bigint, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_owner_money(text, text, bigint, text, text, bigint, bigint, text, text, text)
  TO authenticated, service_role;

-- One owner-only source response for the screen and both export formats.
-- Filtering includes the previous comparison period as well as the selected
-- period. Shift-linked rows are also included when their shift started in
-- either period, matching History's shift-opening-day grouping.
CREATE OR REPLACE FUNCTION public.get_owner_money_report_source(
  p_bar_id text,
  p_from bigint,
  p_until bigint,
  p_previous_from bigint,
  p_previous_until bigint,
  p_as_of bigint
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_as_of bigint := least(COALESCE(p_as_of, v_now), v_now);
  v_bar jsonb;
  v_cutover jsonb;
  v_statement jsonb;
  v_sales jsonb;
  v_money jsonb;
  v_waste jsonb;
  v_debt_entries jsonb;
  v_shifts jsonb;
  v_shift_counts jsonb;
  v_drinks jsonb;
  v_debts jsonb;
  v_stock_snapshots jsonb;
  v_debt_snapshots jsonb;
BEGIN
  IF p_bar_id IS NULL OR NOT public.is_bar_owner(p_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF to_regprocedure('public.assert_owner_subscription_access()') IS NOT NULL THEN
    PERFORM public.assert_owner_subscription_access();
  END IF;
  IF p_from IS NULL OR p_until IS NULL OR p_previous_from IS NULL OR p_previous_until IS NULL
     OR p_until <= p_from OR p_previous_until <= p_previous_from
     OR p_previous_until > p_from OR p_until <= p_previous_from THEN
    RAISE EXCEPTION 'Choose a valid report period';
  END IF;

  SELECT to_jsonb(b) INTO v_bar FROM public.bars b WHERE b.id = p_bar_id;
  SELECT to_jsonb(c) INTO v_cutover FROM public.bar_money_cutover c WHERE c.bar_id = p_bar_id;
  v_statement := public.get_money_statement(p_bar_id, p_from, p_until);

  SELECT COALESCE(jsonb_agg(row_to_json(s) ORDER BY s.t, s.id), '[]'::jsonb)
    INTO v_sales
  FROM public.sales s
  WHERE s.bar_id = p_bar_id AND (
    (s.t >= p_previous_from AND s.t < p_until)
    OR EXISTS (
      SELECT 1 FROM public.shifts sh
      WHERE sh.id = s.shift_id AND sh.bar_id = p_bar_id
        AND sh.open_at >= p_previous_from AND sh.open_at < p_until
    )
  );

  SELECT COALESCE(jsonb_agg(
    row_to_json(e)::jsonb || jsonb_build_object('frequency', COALESCE(md.frequency, 'once'))
    ORDER BY e.occurred_at, e.id
  ), '[]'::jsonb) INTO v_money
  FROM public.money_entries e
  LEFT JOIN public.money_entry_details md ON md.entry_id = e.id
  WHERE e.bar_id = p_bar_id AND (
    (e.occurred_at >= p_previous_from AND e.occurred_at < p_until)
    OR (e.category = 'Bills' AND COALESCE(md.frequency, 'once') = 'monthly')
    OR EXISTS (
      SELECT 1 FROM public.shifts sh
      WHERE sh.id = e.shift_id AND sh.bar_id = p_bar_id
        AND sh.open_at >= p_previous_from AND sh.open_at < p_until
    )
  );

  -- The offline receipt uses shiftId; the business write's immutable change
  -- payload uses shift_id. Accept both without inventing a waste column or
  -- deriving a shift from the product's current state.
  SELECT COALESCE(jsonb_agg(
    row_to_json(w)::jsonb || jsonb_build_object(
      'shift_id', COALESCE(
        NULLIF(receipt.payload->>'shift_id', ''),
        NULLIF(receipt.payload->>'shiftId', '')
      ),
      'operation_id', COALESCE(NULLIF(receipt.oid, ''), NULLIF(receipt.payload->>'operationId', ''))
    ) ORDER BY w.t, w.id
  ), '[]'::jsonb) INTO v_waste
  FROM public.waste w
  LEFT JOIN LATERAL (
    SELECT c.payload, c.oid FROM public.changes c
    WHERE c.bar_id = w.bar_id AND c.type = 'waste' AND c.payload->>'id' = w.id
    ORDER BY c.seq DESC LIMIT 1
  ) receipt ON true
  WHERE w.bar_id = p_bar_id AND (
    (w.t >= p_previous_from AND w.t < p_until)
    OR EXISTS (
      SELECT 1 FROM public.changes cw
      JOIN public.shifts sh ON sh.id = COALESCE(
        NULLIF(cw.payload->>'shift_id', ''),
        NULLIF(cw.payload->>'shiftId', '')
      ) AND sh.bar_id = w.bar_id
      WHERE cw.bar_id = w.bar_id AND cw.type = 'waste'
        AND cw.payload->>'id' = w.id
        AND sh.open_at >= p_previous_from AND sh.open_at < p_until
    )
  );

  -- Debt entries are needed both for written-off losses and for reconstructing
  -- a balance after a known snapshot. They are bar-scoped and owner-only.
  SELECT COALESCE(jsonb_agg(row_to_json(d) ORDER BY d.t, d.id), '[]'::jsonb)
    INTO v_debt_entries FROM public.debt_entries d WHERE d.bar_id = p_bar_id;
  SELECT COALESCE(jsonb_agg(row_to_json(s) ORDER BY s.open_at, s.id), '[]'::jsonb)
    INTO v_shifts FROM public.shifts s WHERE s.bar_id = p_bar_id;
  SELECT COALESCE(jsonb_agg(row_to_json(c) ORDER BY c.shift_id, c.revision), '[]'::jsonb)
    INTO v_shift_counts FROM public.shift_count_revisions c WHERE c.bar_id = p_bar_id;
  SELECT COALESCE(jsonb_agg(row_to_json(d) ORDER BY d.name), '[]'::jsonb)
    INTO v_drinks FROM public.drinks d WHERE d.bar_id = p_bar_id;
  SELECT COALESCE(jsonb_agg(row_to_json(d) ORDER BY d.name), '[]'::jsonb)
    INTO v_debts FROM public.debts d WHERE d.bar_id = p_bar_id;
  SELECT COALESCE(jsonb_agg(row_to_json(s) ORDER BY s.snapshot_at, s.id), '[]'::jsonb)
    INTO v_stock_snapshots
  FROM public.stock_value_snapshots s
  WHERE s.bar_id = p_bar_id AND s.snapshot_at < v_as_of;
  SELECT COALESCE(jsonb_agg(row_to_json(s) ORDER BY s.snapshot_at, s.id), '[]'::jsonb)
    INTO v_debt_snapshots
  FROM public.debt_balance_snapshots s
  WHERE s.bar_id = p_bar_id AND s.snapshot_at < v_as_of;

  RETURN jsonb_build_object(
    'bar', v_bar,
    'cutover', v_cutover,
    'statement', v_statement,
    'sales', v_sales,
    'moneyEntries', v_money,
    'waste', v_waste,
    'debtEntries', v_debt_entries,
    'shifts', v_shifts,
    'shiftCounts', v_shift_counts,
    'drinks', v_drinks,
    'debts', v_debts,
    'stockSnapshots', v_stock_snapshots,
    'debtSnapshots', v_debt_snapshots,
    'from', p_from,
    'until', p_until,
    'previousFrom', p_previous_from,
    'previousUntil', p_previous_until,
    'asOf', v_as_of,
    'now', v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_owner_money_report_source(text, bigint, bigint, bigint, bigint, bigint)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_owner_money_report_source(text, bigint, bigint, bigint, bigint, bigint)
  TO authenticated, service_role;

COMMIT;
