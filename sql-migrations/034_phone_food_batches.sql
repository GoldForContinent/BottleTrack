-- 034: Phone-first food products, batch reconciliation, and food meals.
--
-- Legacy food rows (product_type='food') are deliberately untouched. New
-- batch-based products use product_type='food_batch' so the old food sale
-- validator cannot accidentally reinterpret their sizes or weights.
--
-- A batch's expected/remaining quantities use its stock_unit: raw kg for meat,
-- cuts for cuts/mtura, pieces for named pieces, and plates for plates. Roasted
-- meat sales consume raw kg; there is no raw-to-roasted conversion factor.
-- Batch cost is a snapshot. Sales and meals carry that unit cost, while batch
-- finishing records the remaining loss/carry-forward separately. No purchase
-- money entry is created here: the cost is accounted for as the batch is used.

BEGIN;

ALTER TABLE public.drinks
  ADD COLUMN IF NOT EXISTS food_kind text,
  ADD COLUMN IF NOT EXISTS food_settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS food_operation_id text;

-- Extend, rather than replace, the existing product categories. Existing rows
-- keep their values and all legacy validation functions remain in place.
ALTER TABLE public.drinks DROP CONSTRAINT IF EXISTS drinks_product_type_check;
ALTER TABLE public.drinks ADD CONSTRAINT drinks_product_type_check
  CHECK (product_type IS NULL OR product_type IN ('bottle', 'keg', 'pack', 'food', 'food_batch'));
ALTER TABLE public.drinks DROP CONSTRAINT IF EXISTS drinks_food_mode_check;
ALTER TABLE public.drinks ADD CONSTRAINT drinks_food_mode_check
  CHECK (food_mode IS NULL OR food_mode IN ('weight', 'portion', 'batch'));
ALTER TABLE public.drinks DROP CONSTRAINT IF EXISTS drinks_food_kind_check;
ALTER TABLE public.drinks ADD CONSTRAINT drinks_food_kind_check
  CHECK (food_kind IS NULL OR food_kind IN ('meat', 'cuts', 'pieces', 'plates'));
CREATE UNIQUE INDEX IF NOT EXISTS drinks_food_operation_idx
  ON public.drinks (bar_id, food_operation_id)
  WHERE food_operation_id IS NOT NULL AND btrim(food_operation_id) <> '';

CREATE TABLE IF NOT EXISTS public.food_batches (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  bar_id text NOT NULL REFERENCES public.bars(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.drinks(id) ON DELETE RESTRICT,
  food_kind text NOT NULL CHECK (food_kind IN ('meat', 'cuts', 'pieces', 'plates')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'finished')),
  quantity numeric(14,3) NOT NULL,
  expected numeric(14,3) NOT NULL,
  remaining numeric(14,3) NOT NULL,
  unit text NOT NULL,
  stock_unit text NOT NULL,
  cost numeric(14,2) NOT NULL DEFAULT 0,
  unit_cost numeric(14,6) NOT NULL DEFAULT 0,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  preparations jsonb NOT NULL DEFAULT '[]'::jsonb,
  who text NOT NULL DEFAULT '',
  created_by text NOT NULL DEFAULT '',
  created_at bigint NOT NULL,
  finished_at bigint,
  sold numeric(14,3) NOT NULL DEFAULT 0,
  left_over numeric(14,3) NOT NULL DEFAULT 0,
  spoiled numeric(14,3) NOT NULL DEFAULT 0,
  staff_eaten numeric(14,3) NOT NULL DEFAULT 0,
  owner_eaten numeric(14,3) NOT NULL DEFAULT 0,
  unexplained numeric(14,3) NOT NULL DEFAULT 0,
  written_off numeric(14,3) NOT NULL DEFAULT 0,
  expected_money numeric(14,2) NOT NULL DEFAULT 0,
  actual_money numeric(14,2) NOT NULL DEFAULT 0,
  difference numeric(14,2) NOT NULL DEFAULT 0,
  carry_forward numeric(14,3) NOT NULL DEFAULT 0,
  carried_from text REFERENCES public.food_batches(id) ON DELETE RESTRICT,
  operation_id text,
  finish_operation_id text,
  CHECK (quantity > 0),
  CHECK (expected > 0),
  CHECK (remaining >= 0),
  CHECK (cost >= 0),
  CHECK (unit_cost >= 0),
  CHECK (sold >= 0 AND left_over >= 0 AND spoiled >= 0),
  CHECK (staff_eaten >= 0 AND owner_eaten >= 0 AND unexplained >= 0),
  CHECK (written_off >= 0 AND carry_forward >= 0),
  CHECK (expected_money >= 0 AND actual_money >= 0)
);

CREATE INDEX IF NOT EXISTS food_batches_bar_status_idx
  ON public.food_batches (bar_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS food_batches_product_idx
  ON public.food_batches (bar_id, product_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS food_batches_operation_idx
  ON public.food_batches (bar_id, operation_id)
  WHERE operation_id IS NOT NULL AND btrim(operation_id) <> '';
CREATE UNIQUE INDEX IF NOT EXISTS food_batches_finish_operation_idx
  ON public.food_batches (bar_id, finish_operation_id)
  WHERE finish_operation_id IS NOT NULL AND btrim(finish_operation_id) <> '';

CREATE TABLE IF NOT EXISTS public.food_meals (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  bar_id text NOT NULL REFERENCES public.bars(id) ON DELETE CASCADE,
  batch_id text NOT NULL REFERENCES public.food_batches(id) ON DELETE RESTRICT,
  product_id text NOT NULL REFERENCES public.drinks(id) ON DELETE RESTRICT,
  meal_type text NOT NULL CHECK (meal_type IN ('staff', 'owner')),
  item text NOT NULL DEFAULT '',
  person_name text NOT NULL,
  quantity numeric(14,3) NOT NULL,
  unit_cost numeric(14,6) NOT NULL DEFAULT 0,
  total_cost numeric(14,2) NOT NULL DEFAULT 0,
  occurred_at bigint NOT NULL,
  synced_at bigint NOT NULL,
  shift_id text,
  operation_id text,
  created_at bigint NOT NULL DEFAULT (extract(epoch from now()) * 1000)::bigint,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  CHECK (quantity > 0),
  CHECK (unit_cost >= 0 AND total_cost >= 0)
);
ALTER TABLE public.food_batches
  ADD COLUMN IF NOT EXISTS operation_payload jsonb,
  ADD COLUMN IF NOT EXISTS finish_payload jsonb;
ALTER TABLE public.food_meals ADD COLUMN IF NOT EXISTS operation_payload jsonb;

CREATE INDEX IF NOT EXISTS food_meals_bar_time_idx
  ON public.food_meals (bar_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS food_meals_batch_idx ON public.food_meals (batch_id, meal_type);
CREATE UNIQUE INDEX IF NOT EXISTS food_meals_operation_idx
  ON public.food_meals (bar_id, operation_id)
  WHERE operation_id IS NOT NULL AND btrim(operation_id) <> '';

ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS food_batch_id text REFERENCES public.food_batches(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS food_item text,
  ADD COLUMN IF NOT EXISTS food_sale_kind text,
  ADD COLUMN IF NOT EXISTS food_weight_kg numeric(14,3),
  ADD COLUMN IF NOT EXISTS food_expected_weight_kg numeric(14,3),
  ADD COLUMN IF NOT EXISTS food_price_per_kg numeric(14,6),
  ADD COLUMN IF NOT EXISTS food_expected_price integer,
  ADD COLUMN IF NOT EXISTS food_price_warning boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS food_meal_type text;

-- Only validated server functions write these operational records. Members can
-- read them for the food screens; owners and the service role retain all access.
REVOKE ALL ON public.food_batches FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.food_meals FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.food_batches TO authenticated;
GRANT SELECT ON public.food_meals TO authenticated;
GRANT ALL ON public.food_batches TO service_role;
GRANT ALL ON public.food_meals TO service_role;
ALTER TABLE public.food_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.food_meals ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS food_batches_read_member ON public.food_batches;
CREATE POLICY food_batches_read_member ON public.food_batches
  FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));
DROP POLICY IF EXISTS food_meals_read_member ON public.food_meals;
CREATE POLICY food_meals_read_member ON public.food_meals
  FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));

-- Product edits need a durable operation receipt, not just the latest
-- food_operation_id on drinks. The latter changes on every edit and therefore
-- cannot identify an older offline retry after a subsequent product change.
CREATE TABLE IF NOT EXISTS public.food_product_operations (
  bar_id text NOT NULL REFERENCES public.bars(id) ON DELETE CASCADE,
  operation_id text NOT NULL,
  product_id text,
  payload jsonb NOT NULL,
  response jsonb NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (bar_id, operation_id)
);
REVOKE ALL ON public.food_product_operations FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.food_product_operations TO service_role;
ALTER TABLE public.food_product_operations ENABLE ROW LEVEL SECURITY;

-- Food writes and receipt-backed legacy writes share one operation-ID namespace
-- within a bar. The business tables retain their own normalized payloads and
-- responses so rows written before this guard keep their compatibility checks.
-- A NULL return means this is a new operation and the caller should continue.
CREATE OR REPLACE FUNCTION public._food_begin_operation(
  p_bar_id text,
  p_operation_id text,
  p_operation_type text,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_receipt public.offline_operation_receipts%ROWTYPE;
  v_rows integer;
BEGIN
  IF p_operation_id IS NULL OR btrim(p_operation_id) = '' THEN
    RAISE EXCEPTION 'A valid operation ID is required';
  END IF;
  IF jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Operation payload must be an object';
  END IF;

  -- The unique receipt insert also serializes two devices trying the same ID.
  -- If another transaction wins, its type, payload, and response are checked
  -- before this transaction can perform a second business write.
  INSERT INTO public.offline_operation_receipts (
    bar_id, operation_id, operation_type, payload
  ) VALUES (p_bar_id, p_operation_id, p_operation_type, p_payload)
  ON CONFLICT (bar_id, operation_id) DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  SELECT * INTO v_receipt FROM public.offline_operation_receipts
    WHERE bar_id = p_bar_id AND operation_id = p_operation_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Could not register the food operation'; END IF;
  IF v_rows = 0 THEN
    IF v_receipt.operation_type IS DISTINCT FROM p_operation_type THEN
      RAISE EXCEPTION 'Operation ID was already used for a different transaction';
    END IF;
    IF v_receipt.payload IS DISTINCT FROM p_payload THEN
      -- Let the business table's original normalized-payload check produce its
      -- specific conflict. A missing business row is never allowed to proceed.
      IF v_receipt.response IS NOT NULL THEN RETURN NULL; END IF;
      RAISE EXCEPTION 'Operation ID was already used for a different transaction';
    END IF;
    IF v_receipt.response IS NULL THEN
      RAISE EXCEPTION 'The operation receipt is incomplete; review it before retrying';
    END IF;
    IF jsonb_typeof(v_receipt.response) = 'object' THEN
      RETURN jsonb_set(v_receipt.response, '{duplicate}', 'true'::jsonb, true);
    END IF;
    RETURN jsonb_build_object('duplicate', true, 'result', v_receipt.response);
  END IF;

  -- Backfill compatibility for Food rows created before the shared receipt
  -- guard. Same-type rows are left for the caller's original payload check;
  -- a different operation type can never be replayed as this operation.
  IF p_operation_type <> 'food_product_save' AND EXISTS (
    SELECT 1 FROM public.food_product_operations
    WHERE bar_id = p_bar_id AND operation_id = p_operation_id
  ) THEN RAISE EXCEPTION 'Operation ID was already used for a different transaction'; END IF;
  IF p_operation_type <> 'food_batch_create' AND EXISTS (
    SELECT 1 FROM public.food_batches
    WHERE bar_id = p_bar_id AND operation_id = p_operation_id
  ) THEN RAISE EXCEPTION 'Operation ID was already used for a different transaction'; END IF;
  IF p_operation_type <> 'food_batch_finish' AND EXISTS (
    SELECT 1 FROM public.food_batches
    WHERE bar_id = p_bar_id AND finish_operation_id = p_operation_id
  ) THEN RAISE EXCEPTION 'Operation ID was already used for a different transaction'; END IF;
  IF p_operation_type <> 'food_meal' AND EXISTS (
    SELECT 1 FROM public.food_meals
    WHERE bar_id = p_bar_id AND operation_id = p_operation_id
  ) THEN RAISE EXCEPTION 'Operation ID was already used for a different transaction'; END IF;
  IF p_operation_type <> 'sale' AND EXISTS (
    SELECT 1 FROM public.changes WHERE bar_id = p_bar_id AND oid = p_operation_id
  ) THEN RAISE EXCEPTION 'Operation ID was already used for a different transaction'; END IF;
  IF p_operation_type = 'sale' AND EXISTS (
    SELECT 1 FROM public.changes
    WHERE bar_id = p_bar_id AND oid = p_operation_id AND type <> 'sale'
  ) THEN RAISE EXCEPTION 'Operation ID was already used for a different transaction'; END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public._food_begin_operation(text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._food_complete_operation(
  p_bar_id text,
  p_operation_id text,
  p_response jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.offline_operation_receipts
    SET response = p_response,
        completed_at = (extract(epoch from now()) * 1000)::bigint
    WHERE bar_id = p_bar_id AND operation_id = p_operation_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Could not complete the food operation receipt'; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public._food_complete_operation(text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- Resolve an operation's shift without borrowing another operator's shift.
-- Owners may record bar-level batch/maintenance actions outside a shift; staff
-- must have an open shift, and offline retries may use a just-closed shift.
CREATE OR REPLACE FUNCTION public._food_resolve_shift(
  p_bar_id text,
  p_shift_id text,
  p_occurred_at bigint,
  p_actor_id text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_shift public.shifts%ROWTYPE;
BEGIN
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' THEN
    SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id AND bar_id = p_bar_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Shift does not belong to this bar'; END IF;
  ELSE
    SELECT * INTO v_shift FROM public.shifts
      WHERE bar_id = p_bar_id AND user_id = p_actor_id
        AND open_at <= p_occurred_at AND (close_at IS NULL OR p_occurred_at < close_at)
      ORDER BY open_at DESC LIMIT 1;
    IF NOT FOUND AND public.is_bar_owner(p_bar_id) THEN
      SELECT * INTO v_shift FROM public.shifts
        WHERE bar_id = p_bar_id AND close_at IS NULL AND open_at <= p_occurred_at
        ORDER BY open_at DESC LIMIT 1;
    END IF;
    IF NOT FOUND THEN
      IF public.is_bar_owner(p_bar_id) THEN RETURN NULL; END IF;
      RAISE EXCEPTION 'Start a shift first';
    END IF;
  END IF;
  PERFORM public._phase2_validate_entry_shift(v_shift, p_bar_id, p_occurred_at, p_actor_id);
  RETURN v_shift.id;
END;
$$;
REVOKE ALL ON FUNCTION public._food_resolve_shift(text, text, bigint, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.validate_food_batch_settings(p_kind text, p_settings jsonb)
RETURNS void
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key text;
  v_price numeric;
  v_piece jsonb;
  v_name text;
  v_names text[] := '{}';
BEGIN
  IF p_kind NOT IN ('meat', 'cuts', 'pieces', 'plates') THEN
    RAISE EXCEPTION 'Choose one of the four food types';
  END IF;
  IF p_settings IS NULL OR jsonb_typeof(p_settings) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Food settings are required';
  END IF;
  IF p_kind = 'meat' THEN
    IF COALESCE((p_settings->>'raw_price_per_kg')::numeric, 0) <= 0 THEN
      RAISE EXCEPTION 'Set a raw price per kg greater than zero';
    END IF;
    IF jsonb_typeof(p_settings->'roasted_prices') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Set roasted prices for 1/4, 1/2 and 1 kg';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_settings->'roasted_prices') LOOP
      IF v_key NOT IN ('1/4', '1/2', '3/4', '1') THEN
        RAISE EXCEPTION 'Roasted sizes are limited to 1/4, 1/2, optional 3/4 and 1 kg';
      END IF;
      IF COALESCE((p_settings->'roasted_prices'->>v_key)::numeric, 0) <= 0 THEN
        RAISE EXCEPTION 'Every roasted size needs a positive price';
      END IF;
    END LOOP;
    FOREACH v_key IN ARRAY ARRAY['1/4', '1/2', '1'] LOOP
      IF COALESCE((p_settings->'roasted_prices'->>v_key)::numeric, 0) <= 0 THEN
        RAISE EXCEPTION 'Set roasted prices for 1/4, 1/2 and 1 kg';
      END IF;
    END LOOP;
  ELSIF p_kind = 'cuts' THEN
    IF COALESCE((p_settings->>'cuts_per_length')::numeric, 0) <= 0
       OR (p_settings->>'cuts_per_length')::numeric <> round((p_settings->>'cuts_per_length')::numeric) THEN
      RAISE EXCEPTION 'Cuts per length must be a positive whole number';
    END IF;
    IF COALESCE((p_settings->>'price_per_cut')::numeric, 0) <= 0 THEN
      RAISE EXCEPTION 'Set a price per cut greater than zero';
    END IF;
  ELSIF p_kind = 'pieces' THEN
    IF jsonb_typeof(p_settings->'pieces') IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_settings->'pieces') < 1
       OR jsonb_array_length(p_settings->'pieces') > 20 THEN
      RAISE EXCEPTION 'Add between 1 and 20 named pieces';
    END IF;
    FOR v_piece IN SELECT value FROM jsonb_array_elements(p_settings->'pieces') LOOP
      v_name := lower(btrim(COALESCE(v_piece->>'name', '')));
      v_price := COALESCE((v_piece->>'price')::numeric, 0);
      IF v_name = '' OR v_price <= 0 THEN
        RAISE EXCEPTION 'Every named piece needs a name and positive price';
      END IF;
      IF v_name = ANY(v_names) THEN RAISE EXCEPTION 'Piece names must be unique'; END IF;
      v_names := array_append(v_names, v_name);
    END LOOP;
  ELSIF p_kind = 'plates' THEN
    IF COALESCE((p_settings->>'plate_price')::numeric, 0) <= 0 THEN
      RAISE EXCEPTION 'Set a plate price greater than zero';
    END IF;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.validate_food_batch_settings(text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- Owner product setup. The operation id makes online/offline retries safe and
-- gives the product row an auditable before/after snapshot through existing
-- drinks triggers. Stock is changed only by batch operations, never here.
CREATE OR REPLACE FUNCTION public.save_food_batch_product(
  p_name text,
  p_food_kind text,
  p_settings jsonb,
  p_product_id text DEFAULT NULL,
  p_reason text DEFAULT '',
  p_operation_id text DEFAULT '',
  p_occurred_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_operation text := COALESCE(NULLIF(btrim(COALESCE(p_operation_id, '')), ''), gen_random_uuid()::text);
  v_occurred bigint := COALESCE(p_occurred_at, (extract(epoch from now()) * 1000)::bigint);
  v_shift text;
  v_existing public.drinks%ROWTYPE;
  v_operation_row public.food_product_operations%ROWTYPE;
  v_payload jsonb;
  v_response jsonb;
  v_receipt jsonb;
  v_unit text := CASE p_food_kind WHEN 'meat' THEN 'kg' WHEN 'cuts' THEN 'cut'
    WHEN 'pieces' THEN 'piece' ELSE 'plate' END;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF btrim(COALESCE(p_name, '')) = '' THEN RAISE EXCEPTION 'Product name is required'; END IF;
  PERFORM public.validate_food_batch_settings(p_food_kind, p_settings);
  IF p_occurred_at IS NOT NULL AND p_occurred_at > (extract(epoch from now()) * 1000)::bigint THEN
    RAISE EXCEPTION 'Entry time cannot be in the future';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);
  v_payload := jsonb_build_object(
    'name', left(btrim(p_name), 60), 'food_kind', p_food_kind, 'settings', p_settings,
    'product_id', p_product_id, 'reason', left(btrim(COALESCE(p_reason, '')), 300),
    'occurred_at', p_occurred_at, 'shift_id', NULLIF(btrim(COALESCE(p_shift_id, '')), '')
  );
  v_receipt := public._food_begin_operation(
    v_bar_id, v_operation, 'food_product_save', v_payload
  );
  IF v_receipt IS NOT NULL THEN RETURN v_receipt; END IF;
  SELECT * INTO v_operation_row FROM public.food_product_operations
    WHERE bar_id = v_bar_id AND operation_id = v_operation;
  IF FOUND THEN
    IF v_operation_row.payload IS DISTINCT FROM v_payload THEN
      RAISE EXCEPTION 'Operation ID was already used for a different product';
    END IF;
    PERFORM public._food_complete_operation(v_bar_id, v_operation, v_operation_row.response);
    RETURN jsonb_set(v_operation_row.response, '{duplicate}', 'true'::jsonb, true);
  END IF;
  v_shift := public._food_resolve_shift(v_bar_id, p_shift_id, v_occurred, auth.uid()::text);
  IF p_product_id IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.drinks
      WHERE id = p_product_id AND bar_id = v_bar_id FOR UPDATE;
    IF NOT FOUND OR v_existing.product_type IS DISTINCT FROM 'food_batch' THEN
      RAISE EXCEPTION 'Batch food product not found';
    END IF;
    IF btrim(COALESCE(p_reason, '')) = '' THEN
      RAISE EXCEPTION 'Enter a reason for this product change';
    END IF;
    IF v_existing.food_kind IS DISTINCT FROM p_food_kind AND EXISTS (
      SELECT 1 FROM public.food_batches WHERE product_id = p_product_id AND bar_id = v_bar_id
    ) THEN
      RAISE EXCEPTION 'Food type cannot change after batches exist';
    END IF;
    -- Compatibility for a retry made before the durable receipt table existed.
    IF v_existing.food_operation_id = v_operation THEN
      IF v_existing.food_kind IS DISTINCT FROM p_food_kind
         OR v_existing.name IS DISTINCT FROM left(btrim(p_name), 60)
         OR v_existing.food_settings IS DISTINCT FROM p_settings THEN
        RAISE EXCEPTION 'Operation ID was already used for a different product';
      END IF;
      v_response := to_jsonb(v_existing);
      PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
      RETURN v_response || jsonb_build_object('duplicate', true);
    END IF;
  ELSE
    SELECT * INTO v_existing FROM public.drinks
      WHERE bar_id = v_bar_id AND food_operation_id = v_operation;
    IF FOUND THEN
      IF v_existing.food_kind IS DISTINCT FROM p_food_kind
         OR v_existing.name IS DISTINCT FROM left(btrim(p_name), 60)
         OR v_existing.food_settings IS DISTINCT FROM p_settings THEN
        RAISE EXCEPTION 'Operation ID was already used for a different product';
      END IF;
      v_response := to_jsonb(v_existing);
      INSERT INTO public.food_product_operations (
        bar_id, operation_id, product_id, payload, response, created_at
      ) VALUES (v_bar_id, v_operation, v_existing.id, v_payload, v_response, v_occurred);
      PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
      RETURN v_response || jsonb_build_object('duplicate', true);
    END IF;
  END IF;

  PERFORM public.audit_set_context(
    'product_save', v_operation, v_shift, v_occurred,
    COALESCE(NULLIF(btrim(p_reason), ''), 'Food product setup')
  );
  PERFORM set_config('kaunta.audit_require_reason', 'true', true);
  IF p_product_id IS NULL THEN
    INSERT INTO public.drinks (
      bar_id, name, size, full_price, half_price, quarter_price, open, sold_ml,
      divisible, shot_ml, shot_price, cups, keg, stock_ml, barrels, barrel_ml,
      goods, unit, sub_unit, cost, product_type, food_mode, food_unit_cost,
      food_kind, food_settings, food_operation_id
    ) VALUES (
      v_bar_id, left(btrim(p_name), 60), 1, 0, 0, 0, 0, 0, 0, 0, 0, '[]'::jsonb,
      0, 0, 0, 50000, 1, v_unit, '', 0, 'food_batch', 'batch', 0,
      p_food_kind, p_settings, v_operation
    ) RETURNING * INTO v_existing;
  ELSE
    UPDATE public.drinks SET
      name = left(btrim(p_name), 60), food_kind = p_food_kind,
      food_settings = p_settings, food_operation_id = v_operation,
      unit = v_unit, size = 1, goods = 1, product_type = 'food_batch', food_mode = 'batch'
    WHERE id = p_product_id AND bar_id = v_bar_id
    RETURNING * INTO v_existing;
  END IF;
  v_response := to_jsonb(v_existing);
  INSERT INTO public.food_product_operations (
    bar_id, operation_id, product_id, payload, response, created_at
  ) VALUES (v_bar_id, v_operation, v_existing.id, v_payload, v_response, v_occurred);
  PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
  PERFORM public.audit_clear_context();
  RETURN v_response;
END;
$$;
REVOKE ALL ON FUNCTION public.save_food_batch_product(text, text, jsonb, text, text, text, bigint, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_food_batch_product(text, text, jsonb, text, text, text, bigint, text)
  TO authenticated, service_role;

-- Create a batch and add its expected quantity to the shared product stock.
CREATE OR REPLACE FUNCTION public.create_food_batch(
  p_product_id text,
  p_quantity numeric,
  p_cost numeric,
  p_expected numeric DEFAULT NULL,
  p_who text DEFAULT '',
  p_details jsonb DEFAULT '{}'::jsonb,
  p_preparations jsonb DEFAULT '[]'::jsonb,
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL,
  p_operation_id text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_now bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred bigint := COALESCE(p_occurred_at, v_now);
  v_operation text := COALESCE(NULLIF(btrim(COALESCE(p_operation_id, '')), ''), gen_random_uuid()::text);
  v_shift text;
  v_product public.drinks%ROWTYPE;
  v_existing public.food_batches%ROWTYPE;
  v_batch public.food_batches%ROWTYPE;
  v_settings jsonb;
  v_details jsonb := COALESCE(p_details, '{}'::jsonb);
  v_operation_payload jsonb;
  v_receipt jsonb;
  v_response jsonb;
  v_expected numeric;
  v_quantity numeric := p_quantity;
  v_unit text;
  v_stock_unit text;
  v_unit_cost numeric;
  v_piece jsonb;
  v_pieces jsonb := '[]'::jsonb;
  v_count numeric;
  v_name_key text;
  v_names text[] := '{}';
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;
  IF v_occurred > v_now THEN RAISE EXCEPTION 'Entry time cannot be in the future'; END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > 1000000
     OR p_cost IS NULL OR p_cost < 0 OR p_cost > 1000000000 THEN
    RAISE EXCEPTION 'Enter a valid batch quantity and cost';
  END IF;
  v_operation_payload := jsonb_build_object(
    'product_id', p_product_id, 'quantity', p_quantity, 'cost', p_cost, 'expected', p_expected,
    'who', left(btrim(COALESCE(p_who, v_name)), 60), 'details', COALESCE(p_details, '{}'::jsonb),
    'preparations', COALESCE(p_preparations, '[]'::jsonb), 'occurred_at', p_occurred_at,
    'synced_at', p_synced_at, 'shift_id', NULLIF(btrim(COALESCE(p_shift_id, '')), '')
  );
  v_receipt := public._food_begin_operation(
    v_bar_id, v_operation, 'food_batch_create', v_operation_payload
  );
  IF v_receipt IS NOT NULL THEN RETURN v_receipt; END IF;
  v_shift := public._food_resolve_shift(v_bar_id, p_shift_id, v_occurred, auth.uid()::text);
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);
  SELECT * INTO v_product FROM public.drinks
    WHERE id = p_product_id AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND OR v_product.product_type IS DISTINCT FROM 'food_batch' THEN
    RAISE EXCEPTION 'Batch food product not found';
  END IF;
  SELECT * INTO v_existing FROM public.food_batches
    WHERE bar_id = v_bar_id AND operation_id = v_operation;
  IF FOUND THEN
    IF v_existing.operation_payload IS NOT NULL THEN
      IF v_existing.operation_payload IS DISTINCT FROM v_operation_payload THEN
        RAISE EXCEPTION 'Operation ID was already used for a different batch';
      END IF;
    ELSIF v_existing.product_id IS DISTINCT FROM p_product_id
       OR v_existing.quantity IS DISTINCT FROM p_quantity
       OR v_existing.cost IS DISTINCT FROM p_cost THEN
      -- Rows created before operation_payload was added retain the original
      -- compatibility check; all new rows use the complete payload above.
      RAISE EXCEPTION 'Operation ID was already used for a different batch';
    END IF;
    v_response := to_jsonb(v_existing);
    PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
    RETURN v_response || jsonb_build_object('duplicate', true);
  END IF;
  v_settings := v_product.food_settings;
  v_unit := CASE v_product.food_kind WHEN 'meat' THEN 'kg' WHEN 'cuts' THEN 'length'
    WHEN 'pieces' THEN 'piece' ELSE 'cooked quantity' END;
  v_stock_unit := CASE v_product.food_kind WHEN 'meat' THEN 'kg' WHEN 'cuts' THEN 'cut'
    WHEN 'pieces' THEN 'piece' ELSE 'plate' END;

  IF v_product.food_kind = 'meat' THEN
    IF v_quantity <> round(v_quantity, 3) THEN
      RAISE EXCEPTION 'Raw kilograms support up to 0.001 kg precision';
    END IF;
    v_expected := v_quantity;
    v_details := jsonb_build_object(
      'raw_price_per_kg', v_settings->'raw_price_per_kg',
      'roasted_prices', v_settings->'roasted_prices'
    );
  ELSIF v_product.food_kind = 'cuts' THEN
    IF v_quantity <> round(v_quantity) THEN RAISE EXCEPTION 'Lengths must be whole numbers'; END IF;
    v_expected := v_quantity * COALESCE((v_settings->>'cuts_per_length')::numeric, 0);
    IF v_expected <= 0 OR v_expected <> round(v_expected) THEN
      RAISE EXCEPTION 'The batch must produce a positive whole number of cuts';
    END IF;
    v_details := jsonb_build_object(
      'cuts_per_length', v_settings->'cuts_per_length',
      'price_per_cut', v_settings->'price_per_cut'
    );
  ELSIF v_product.food_kind = 'pieces' THEN
    IF jsonb_typeof(v_details->'pieces') IS DISTINCT FROM 'array'
       OR jsonb_array_length(v_details->'pieces') < 1 THEN
      RAISE EXCEPTION 'Set a count for every named piece';
    END IF;
    v_expected := 0;
    FOR v_piece IN SELECT value FROM jsonb_array_elements(v_details->'pieces') LOOP
      v_name_key := lower(btrim(COALESCE(v_piece->>'name', '')));
      v_count := COALESCE((v_piece->>'count')::numeric, -1);
      IF v_name_key = '' OR v_name_key = ANY(v_names) OR v_count < 0 OR v_count <> round(v_count) THEN
        RAISE EXCEPTION 'Piece names must be unique and counts must be whole numbers';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_settings->'pieces') configured
        WHERE lower(btrim(configured.value->>'name')) = v_name_key
          AND COALESCE((configured.value->>'price')::numeric, 0) = COALESCE((v_piece->>'price')::numeric, -1)
      ) THEN
        RAISE EXCEPTION 'Piece name or price does not match the product settings';
      END IF;
      v_names := array_append(v_names, v_name_key);
      v_expected := v_expected + v_count;
      v_pieces := v_pieces || jsonb_build_object(
        'name', v_piece->>'name', 'price', v_piece->>'price', 'count', v_count,
        'sold', 0, 'left_over', 0, 'spoiled', 0, 'staff_eaten', 0,
        'owner_eaten', 0, 'unexplained', 0
      );
    END LOOP;
    IF v_expected <= 0 THEN RAISE EXCEPTION 'Add at least one named piece'; END IF;
    v_quantity := v_expected;
    v_details := jsonb_build_object('pieces', v_pieces);
  ELSIF v_product.food_kind = 'plates' THEN
    v_expected := COALESCE(p_expected, 0);
    IF v_expected <= 0 OR v_expected <> round(v_expected) THEN
      RAISE EXCEPTION 'Expected plates must be a positive whole number';
    END IF;
    v_details := jsonb_build_object(
      'plate_price', v_settings->'plate_price',
      'cooked_quantity', v_quantity, 'expected_plates', v_expected
    );
  END IF;
  IF v_expected IS NULL OR v_expected <= 0 OR v_expected <> round(v_expected, 3) THEN
    RAISE EXCEPTION 'Batch expected quantity is invalid';
  END IF;
  v_unit_cost := p_cost / v_expected;

  INSERT INTO public.food_batches (
    bar_id, product_id, food_kind, quantity, expected, remaining, unit, stock_unit,
    cost, unit_cost, details, preparations, who, created_by, created_at, operation_id,
    operation_payload
  ) VALUES (
    v_bar_id, v_product.id, v_product.food_kind, v_quantity, v_expected, v_expected,
    v_unit, v_stock_unit, p_cost, v_unit_cost, v_details, COALESCE(p_preparations, '[]'::jsonb),
    left(btrim(COALESCE(p_who, v_name)), 60), auth.uid()::text, v_occurred, v_operation,
    v_operation_payload
  ) RETURNING * INTO v_batch;

  PERFORM public.audit_set_context('restock', v_operation, v_shift, v_occurred, 'Food batch received');
  PERFORM set_config('kaunta.audit_stock_product', v_product.id, true);
  PERFORM set_config('kaunta.audit_stock_kind', 'restock', true);
  UPDATE public.drinks SET stock_ml = stock_ml + v_expected
    WHERE id = v_product.id AND bar_id = v_bar_id;
  PERFORM public.audit_clear_context();
  v_response := to_jsonb(v_batch);
  PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
  RETURN v_response;
END;
$$;
REVOKE ALL ON FUNCTION public.create_food_batch(text, numeric, numeric, numeric, text, jsonb, jsonb, bigint, bigint, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_food_batch(text, numeric, numeric, numeric, text, jsonb, jsonb, bigint, bigint, text, text)
  TO authenticated, service_role;

-- Record one new batch-based sale. The existing sales/money/audit triggers do
-- the ledger and History work; this function supplies immutable food metadata
-- and updates the batch remaining balance in the same transaction.
DROP FUNCTION IF EXISTS public.record_food_batch_sale(text, text, text, integer, numeric, numeric, numeric, text, text, text, bigint, bigint, text, text);
CREATE OR REPLACE FUNCTION public.record_food_batch_sale(
  p_batch_id text,
  p_sale_kind text,
  p_item text DEFAULT '',
  p_quantity integer DEFAULT 1,
  p_weight_kg numeric DEFAULT NULL,
  p_price_per_kg numeric DEFAULT NULL,
  p_price_total numeric DEFAULT NULL,
  p_pay text DEFAULT 'cash',
  p_who text DEFAULT '',
  p_round text DEFAULT '',
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL,
  p_operation_id text DEFAULT '',
  p_expected_weight_kg numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_now bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred bigint := COALESCE(p_occurred_at, v_now);
  v_operation text := COALESCE(NULLIF(btrim(COALESCE(p_operation_id, '')), ''), gen_random_uuid()::text);
  v_shift_id text;
  v_shift public.shifts%ROWTYPE;
  v_batch public.food_batches%ROWTYPE;
  v_product public.drinks%ROWTYPE;
  v_existing jsonb;
  v_existing_type text;
  v_sale_id bigint;
  v_settings jsonb;
  v_details jsonb;
  v_piece jsonb;
  v_kind text := p_sale_kind;
  v_pay text := COALESCE(p_pay, 'cash');
  v_item text := COALESCE(p_item, '');
  v_qty integer := COALESCE(p_quantity, 1);
  v_weight numeric;
  v_set_rate numeric;
  v_rate numeric;
  v_price integer;
  v_expected_price integer;
  v_pour numeric;
  v_warning boolean := false;
  v_fixed_weight numeric;
  v_expected_weight numeric;
  v_fixed_price integer;
  v_available numeric;
  v_unit_cost numeric;
  v_operation_payload jsonb;
  v_receipt jsonb;
  v_response jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;
  IF v_occurred > v_now THEN RAISE EXCEPTION 'Sale time cannot be in the future'; END IF;
  IF v_pay NOT IN ('cash', 'mpesa') THEN
    RAISE EXCEPTION 'Food sales use Cash or M-Pesa; record meals separately';
  END IF;
  IF v_kind NOT IN ('raw', 'roasted', 'cut', 'piece', 'plate') THEN
    RAISE EXCEPTION 'Choose a valid food sale type';
  END IF;
  IF p_price_per_kg IS NOT NULL AND p_price_total IS NOT NULL THEN
    RAISE EXCEPTION 'Enter either price per kg or total price, not both';
  END IF;
  v_operation_payload := jsonb_build_object(
    'batch_id', p_batch_id, 'sale_kind', v_kind, 'item', v_item, 'quantity', v_qty,
    'weight_kg', p_weight_kg, 'price_per_kg', p_price_per_kg, 'price_total', p_price_total,
    'pay', v_pay, 'who', left(btrim(COALESCE(p_who, '')), 60), 'round', COALESCE(p_round, ''),
    'occurred_at', p_occurred_at, 'synced_at', p_synced_at,
    'shift_id', NULLIF(btrim(COALESCE(p_shift_id, '')), ''),
    'expected_weight_kg', p_expected_weight_kg
  );
  v_receipt := public._food_begin_operation(
    v_bar_id, v_operation, 'sale', v_operation_payload
  );
  IF v_receipt IS NOT NULL THEN RETURN v_receipt; END IF;
  IF COALESCE(p_operation_id, '') <> '' THEN
    SELECT payload, type INTO v_existing, v_existing_type FROM public.changes
      WHERE bar_id = v_bar_id AND oid = p_operation_id;
    IF FOUND THEN
      IF v_existing_type IS DISTINCT FROM 'sale' THEN
        RAISE EXCEPTION 'Operation ID was already used for a different sale';
      ELSIF v_existing ? 'operation_payload' THEN
        IF v_existing->'operation_payload' IS DISTINCT FROM v_operation_payload THEN
          RAISE EXCEPTION 'Operation ID was already used for a different sale';
        END IF;
      ELSIF COALESCE(v_existing->>'food_batch_id', '') IS DISTINCT FROM p_batch_id
         OR COALESCE(v_existing->>'food_sale_kind', '') IS DISTINCT FROM v_kind
         OR COALESCE(v_existing->>'food_item', '') IS DISTINCT FROM v_item
         OR COALESCE((v_existing->>'quantity')::integer, 0) IS DISTINCT FROM v_qty
         OR COALESCE((v_existing->>'weight_kg')::numeric, 0) IS DISTINCT FROM COALESCE(p_weight_kg, 0)
         OR COALESCE((v_existing->>'expected_weight_kg')::numeric,
                     (v_existing->>'weight_kg')::numeric, 0) IS DISTINCT FROM
            COALESCE(p_expected_weight_kg,
              CASE WHEN p_sale_kind = 'roasted' AND p_item IN ('1/4', '1/2', '3/4', '1')
                THEN CASE p_item WHEN '1/4' THEN 0.25 WHEN '1/2' THEN 0.5
                  WHEN '3/4' THEN 0.75 ELSE 1 END
                ELSE p_weight_kg END,
              0)
         OR COALESCE(v_existing->>'pay', '') IS DISTINCT FROM v_pay THEN
        RAISE EXCEPTION 'Operation ID was already used for a different sale';
      END IF;
      v_response := jsonb_build_object('sale_id', v_existing->>'sale_id',
        'price', v_existing->>'price', 'food_price_warning', v_existing->>'food_price_warning');
      PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
      RETURN jsonb_set(v_response, '{duplicate}', 'true'::jsonb, true);
    END IF;
  END IF;
  v_shift_id := public._food_resolve_shift(v_bar_id, p_shift_id, v_occurred, auth.uid()::text);
  IF v_shift_id IS NULL THEN RAISE EXCEPTION 'Start a shift first'; END IF;
  SELECT * INTO v_shift FROM public.shifts WHERE id = v_shift_id AND bar_id = v_bar_id;
  PERFORM public.assert_sale_subscription_access(
    v_bar_id, (extract(epoch from now()) * 1000)::bigint, v_shift.id, v_shift.open_at, v_shift.close_at
  );
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);
  SELECT * INTO v_batch FROM public.food_batches
    WHERE id = p_batch_id AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND OR v_batch.status IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'Open food batch not found';
  END IF;
  SELECT * INTO v_product FROM public.drinks
    WHERE id = v_batch.product_id AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Food product not found'; END IF;
  v_settings := v_product.food_settings;
  v_details := v_batch.details;
  v_unit_cost := v_batch.unit_cost;

  IF v_kind = 'raw' THEN
    IF v_product.food_kind IS DISTINCT FROM 'meat' OR v_qty <> 1 THEN
      RAISE EXCEPTION 'Raw selling is only for meat and one weighed entry';
    END IF;
    IF p_weight_kg IS NULL OR p_weight_kg <= 0 OR p_weight_kg > 100000
       OR p_weight_kg <> round(p_weight_kg, 3) THEN
      RAISE EXCEPTION 'Enter a raw weight in kg with up to 0.001 precision';
    END IF;
    v_weight := p_weight_kg;
    v_expected_weight := COALESCE(p_expected_weight_kg, v_weight);
    IF v_expected_weight <= 0 OR v_expected_weight > 100000
       OR v_expected_weight <> round(v_expected_weight, 3) THEN
      RAISE EXCEPTION 'Expected raw weight must be positive with up to 0.001 kg precision';
    END IF;
    v_pour := v_weight;
    v_set_rate := COALESCE((v_settings->>'raw_price_per_kg')::numeric, 0);
    IF v_set_rate <= 0 THEN RAISE EXCEPTION 'Set a raw price per kg first'; END IF;
    IF p_price_total IS NOT NULL THEN
      IF p_price_total <= 0 THEN RAISE EXCEPTION 'Enter a price greater than zero'; END IF;
      v_rate := p_price_total / v_weight;
      v_price := round(p_price_total)::integer;
    ELSE
      v_rate := COALESCE(p_price_per_kg, v_set_rate);
      IF v_rate <= 0 THEN RAISE EXCEPTION 'Enter a price per kg greater than zero'; END IF;
      v_price := round(v_rate * v_weight)::integer;
    END IF;
    v_expected_price := round(v_set_rate * v_weight)::integer;
    v_warning := abs(v_rate - v_set_rate) / v_set_rate > 0.10;
  ELSIF v_kind = 'roasted' THEN
    IF v_product.food_kind IS DISTINCT FROM 'meat' OR v_qty <> 1 THEN
      RAISE EXCEPTION 'Roasted selling is only for meat and one weighed entry';
    END IF;
    IF v_item = 'custom' THEN
      IF p_weight_kg IS NULL OR p_weight_kg <= 0 OR p_weight_kg > 100000
         OR p_weight_kg <> round(p_weight_kg, 3) THEN
        RAISE EXCEPTION 'Enter a custom raw weight in kg with up to 0.001 precision';
      END IF;
      v_weight := p_weight_kg;
      v_expected_weight := COALESCE(p_expected_weight_kg, v_weight);
      IF v_expected_weight <= 0 OR v_expected_weight > 100000
         OR v_expected_weight <> round(v_expected_weight, 3) THEN
        RAISE EXCEPTION 'Expected roasted raw weight must be positive with up to 0.001 kg precision';
      END IF;
      v_pour := v_weight;
      -- The 1 kg set price is the primary reference; fall back to the
      -- smallest available fixed size if the owner has not set 1 kg.
      v_set_rate := COALESCE((v_settings->'roasted_prices'->>'1')::numeric, 0);
      IF v_set_rate <= 0 THEN v_set_rate := COALESCE((v_settings->'roasted_prices'->>'1/2')::numeric / 0.5, 0); END IF;
      IF v_set_rate <= 0 THEN v_set_rate := COALESCE((v_settings->'roasted_prices'->>'1/4')::numeric / 0.25, 0); END IF;
      IF v_set_rate <= 0 THEN RAISE EXCEPTION 'Set a roasted reference price first'; END IF;
      IF p_price_total IS NOT NULL THEN
        IF p_price_total <= 0 THEN RAISE EXCEPTION 'Enter a price greater than zero'; END IF;
        v_rate := p_price_total / v_weight;
        v_price := round(p_price_total)::integer;
      ELSE
        v_rate := COALESCE(p_price_per_kg, v_set_rate);
        IF v_rate <= 0 THEN RAISE EXCEPTION 'Enter a price per kg greater than zero'; END IF;
        v_price := round(v_rate * v_weight)::integer;
      END IF;
      v_expected_price := round(v_set_rate * v_weight)::integer;
      v_warning := abs(v_rate - v_set_rate) / v_set_rate > 0.10;
    ELSE
      IF v_item NOT IN ('1/4', '1/2', '3/4', '1') THEN
        RAISE EXCEPTION 'Choose 1/4, 1/2, optional 3/4, 1 kg, or Custom';
      END IF;
      v_fixed_weight := CASE v_item WHEN '1/4' THEN 0.25 WHEN '1/2' THEN 0.5
        WHEN '3/4' THEN 0.75 ELSE 1 END;
      v_fixed_price := COALESCE((v_settings->'roasted_prices'->>v_item)::integer, 0);
      IF v_fixed_price <= 0 THEN RAISE EXCEPTION 'That roasted size has no set price'; END IF;
      v_weight := v_fixed_weight;
      IF p_expected_weight_kg IS NOT NULL AND p_expected_weight_kg IS DISTINCT FROM v_fixed_weight THEN
        RAISE EXCEPTION 'Fixed roasted sizes use their raw-kilogram weight';
      END IF;
      v_expected_weight := v_fixed_weight;
      v_pour := v_fixed_weight;
      v_price := v_fixed_price;
      v_expected_price := v_fixed_price;
      v_rate := v_fixed_price / v_fixed_weight;
      v_set_rate := v_rate;
    END IF;
  ELSIF v_kind = 'cut' THEN
    IF v_product.food_kind IS DISTINCT FROM 'cuts' OR v_item <> 'cut' THEN
      RAISE EXCEPTION 'Choose the cut sale for a cuts/mtura batch';
    END IF;
    IF v_qty < 1 OR v_qty > 100 THEN RAISE EXCEPTION 'Sale quantity must be between 1 and 100'; END IF;
    v_pour := v_qty;
    v_price := COALESCE((v_settings->>'price_per_cut')::integer, 0) * v_qty;
    v_expected_price := v_price;
    IF v_price <= 0 THEN RAISE EXCEPTION 'Set a price per cut first'; END IF;
  ELSIF v_kind = 'piece' THEN
    IF v_product.food_kind IS DISTINCT FROM 'pieces' THEN
      RAISE EXCEPTION 'Choose a named piece from a pieces batch';
    END IF;
    IF v_qty < 1 OR v_qty > 100 THEN RAISE EXCEPTION 'Sale quantity must be between 1 and 100'; END IF;
    SELECT value INTO v_piece FROM jsonb_array_elements(COALESCE(v_details->'pieces', '[]'::jsonb)) AS entry(value)
      WHERE lower(btrim(entry.value->>'name')) = lower(btrim(v_item));
    IF v_piece IS NULL THEN RAISE EXCEPTION 'Named piece is not in this batch'; END IF;
    v_pour := v_qty;
    v_price := COALESCE((v_piece->>'price')::integer, 0) * v_qty;
    v_expected_price := v_price;
    IF v_price <= 0 THEN RAISE EXCEPTION 'This named piece has no price'; END IF;
    v_available := COALESCE((v_piece->>'count')::numeric, 0)
      - COALESCE((v_piece->>'sold')::numeric, 0)
      - COALESCE((v_piece->>'staff_eaten')::numeric, 0)
      - COALESCE((v_piece->>'owner_eaten')::numeric, 0);
    IF v_available + 0.000000001 < v_pour THEN RAISE EXCEPTION 'Not enough of this named piece'; END IF;
  ELSIF v_kind = 'plate' THEN
    IF v_product.food_kind IS DISTINCT FROM 'plates' OR v_item <> 'plate' THEN
      RAISE EXCEPTION 'Choose the plate sale for a plates batch';
    END IF;
    IF v_qty < 1 OR v_qty > 100 THEN RAISE EXCEPTION 'Sale quantity must be between 1 and 100'; END IF;
    v_pour := v_qty;
    v_price := COALESCE((v_settings->>'plate_price')::integer, 0) * v_qty;
    v_expected_price := v_price;
    IF v_price <= 0 THEN RAISE EXCEPTION 'Set a plate price first'; END IF;
  END IF;
  IF v_pour IS NULL OR v_pour <= 0 OR v_pour <> round(v_pour, 3) THEN
    RAISE EXCEPTION 'Food sale quantity is invalid';
  END IF;
  IF v_price <= 0 OR v_expected_price <= 0 THEN RAISE EXCEPTION 'Sale total must be at least KES 1'; END IF;
  IF v_batch.remaining + 0.000000001 < v_pour THEN RAISE EXCEPTION 'Not enough batch stock'; END IF;
  IF v_product.stock_ml + 0.000000001 < v_pour THEN RAISE EXCEPTION 'Not enough product stock'; END IF;
  IF v_kind = 'roasted' AND v_item <> 'custom' AND p_weight_kg IS NOT NULL THEN
    -- Fixed roasted sizes derive their weight on the server.
    IF p_weight_kg IS DISTINCT FROM v_weight THEN
      RAISE EXCEPTION 'Fixed roasted sizes use their raw-kilogram weight';
    END IF;
  END IF;
  IF v_kind NOT IN ('raw', 'roasted') AND (p_weight_kg IS NOT NULL OR p_price_per_kg IS NOT NULL OR p_price_total IS NOT NULL OR p_expected_weight_kg IS NOT NULL) THEN
    RAISE EXCEPTION 'Number entry is only for raw or custom roasted food';
  END IF;

  INSERT INTO public.sales (
    bar_id, t, drink, size, qty, price, pay, who, note, uid, staff, round,
    pour_ml, cost_per_unit, shift_id, synced_at, operation_id,
    food_batch_id, food_item, food_sale_kind, food_weight_kg,
    food_expected_weight_kg, food_price_per_kg, food_expected_price, food_price_warning
  ) VALUES (
    v_bar_id, v_occurred, v_product.id, v_kind, v_qty, v_price, v_pay, left(btrim(p_who), 60),
    'Food sale', auth.uid()::text, COALESCE(v_name, ''), COALESCE(p_round, ''), v_pour, v_unit_cost,
    v_shift_id, v_now, v_operation, v_batch.id, NULLIF(v_item, ''), v_kind,
    CASE WHEN v_kind IN ('raw', 'roasted') THEN v_weight ELSE NULL END,
    CASE WHEN v_kind IN ('raw', 'roasted') THEN v_expected_weight END,
    CASE WHEN v_kind IN ('raw', 'roasted') THEN v_rate ELSE NULL END,
    v_expected_price, v_warning
  ) RETURNING id INTO v_sale_id;

  IF v_kind = 'piece' THEN
    SELECT jsonb_agg(
      CASE WHEN lower(btrim(entry.value->>'name')) = lower(btrim(v_item))
        THEN jsonb_set(entry.value, '{sold}', to_jsonb(COALESCE((entry.value->>'sold')::numeric, 0) + v_pour), true)
        ELSE entry.value END
    ) INTO v_details FROM jsonb_array_elements(COALESCE(v_details->'pieces', '[]'::jsonb)) AS entry(value);
  END IF;
  UPDATE public.food_batches SET
    sold = sold + v_pour, remaining = remaining - v_pour, details = v_details
    WHERE id = v_batch.id AND bar_id = v_bar_id;
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_pour), sold_ml = sold_ml + v_pour
    WHERE id = v_product.id AND bar_id = v_bar_id;

  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'sale', jsonb_build_object(
    'sale_id', v_sale_id, 'drink', v_product.id, 'size', v_kind, 'qty', v_qty,
    'price', v_price, 'pour_ml', v_pour, 'weight_kg', CASE WHEN v_kind IN ('raw', 'roasted') THEN v_weight END,
    'expected_weight_kg', CASE WHEN v_kind IN ('raw', 'roasted') THEN v_expected_weight END,
    'pay', v_pay, 'who', left(btrim(p_who), 60), 'round', COALESCE(p_round, ''),
    'occurred_at', v_occurred, 'synced_at', v_now, 'shift_id', v_shift_id,
    'food_batch_id', v_batch.id, 'food_item', NULLIF(v_item, ''), 'food_sale_kind', v_kind,
    'food_price_per_kg', CASE WHEN v_kind IN ('raw', 'roasted') THEN v_rate END,
    'food_expected_price', v_expected_price, 'food_price_warning', v_warning,
    'quantity', v_qty, 'operation_payload', v_operation_payload
  ), v_operation, auth.uid()::text, COALESCE(v_name, ''), v_now);
  UPDATE public.bar_meta SET last_sync = v_now WHERE bar_id = v_bar_id;
  v_response := jsonb_build_object(
    'sale_id', v_sale_id, 'price', v_price, 'expected_price', v_expected_price,
    'food_price_warning', v_warning, 'weight_kg', CASE WHEN v_kind IN ('raw', 'roasted') THEN v_weight END,
    'expected_weight_kg', CASE WHEN v_kind IN ('raw', 'roasted') THEN v_expected_weight END,
    'remaining', v_batch.remaining - v_pour, 'shift_id', v_shift_id,
    'occurred_at', v_occurred, 'synced_at', v_now
  );
  PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
  RETURN v_response;
END;
$$;
REVOKE ALL ON FUNCTION public.record_food_batch_sale(text, text, text, integer, numeric, numeric, numeric, text, text, text, bigint, bigint, text, text, numeric)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_food_batch_sale(text, text, text, integer, numeric, numeric, numeric, text, text, text, bigint, bigint, text, text, numeric)
  TO authenticated, service_role;

-- Record a staff or owner meal at the batch's snapshot unit cost. These rows
-- intentionally do not create a cash/M-Pesa money entry.
CREATE OR REPLACE FUNCTION public.record_food_meal(
  p_batch_id text,
  p_meal_type text,
  p_person_name text,
  p_quantity numeric,
  p_item text DEFAULT '',
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL,
  p_operation_id text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_now bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred bigint := COALESCE(p_occurred_at, v_now);
  v_operation text := COALESCE(NULLIF(btrim(COALESCE(p_operation_id, '')), ''), gen_random_uuid()::text);
  v_shift_id text;
  v_batch public.food_batches%ROWTYPE;
  v_product public.drinks%ROWTYPE;
  v_existing public.food_meals%ROWTYPE;
  v_meal public.food_meals%ROWTYPE;
  v_details jsonb := '{}'::jsonb;
  v_piece jsonb;
  v_available numeric;
  v_total numeric;
  v_operation_payload jsonb;
  v_receipt jsonb;
  v_response jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF p_meal_type NOT IN ('staff', 'owner') THEN RAISE EXCEPTION 'Choose staff or owner meal'; END IF;
  IF p_meal_type = 'owner' AND NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  IF btrim(COALESCE(p_person_name, '')) = '' THEN RAISE EXCEPTION 'Record the meal name'; END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > 1000000 THEN RAISE EXCEPTION 'Enter a meal quantity greater than zero'; END IF;
  IF v_occurred > v_now THEN RAISE EXCEPTION 'Entry time cannot be in the future'; END IF;
  v_operation_payload := jsonb_build_object(
    'batch_id', p_batch_id, 'meal_type', p_meal_type,
    'person_name', left(btrim(COALESCE(p_person_name, '')), 60), 'quantity', p_quantity,
    'item', COALESCE(p_item, ''), 'occurred_at', p_occurred_at, 'synced_at', p_synced_at,
    'shift_id', NULLIF(btrim(COALESCE(p_shift_id, '')), '')
  );
  v_receipt := public._food_begin_operation(
    v_bar_id, v_operation, 'food_meal', v_operation_payload
  );
  IF v_receipt IS NOT NULL THEN RETURN v_receipt; END IF;
  SELECT * INTO v_existing FROM public.food_meals WHERE bar_id = v_bar_id AND operation_id = v_operation;
  IF FOUND THEN
    IF v_existing.operation_payload IS NOT NULL THEN
      IF v_existing.operation_payload IS DISTINCT FROM v_operation_payload THEN
        RAISE EXCEPTION 'Operation ID was already used for a different meal';
      END IF;
    ELSIF v_existing.batch_id IS DISTINCT FROM p_batch_id OR v_existing.meal_type IS DISTINCT FROM p_meal_type
       OR v_existing.quantity IS DISTINCT FROM p_quantity OR v_existing.person_name IS DISTINCT FROM left(btrim(p_person_name), 60)
       OR COALESCE(v_existing.item, '') IS DISTINCT FROM COALESCE(p_item, '') THEN
      RAISE EXCEPTION 'Operation ID was already used for a different meal';
    END IF;
    v_response := to_jsonb(v_existing);
    PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
    RETURN v_response || jsonb_build_object('duplicate', true);
  END IF;
  v_shift_id := public._food_resolve_shift(v_bar_id, p_shift_id, v_occurred, auth.uid()::text);
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);
  SELECT * INTO v_batch FROM public.food_batches WHERE id = p_batch_id AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND OR v_batch.status IS DISTINCT FROM 'open' THEN RAISE EXCEPTION 'Open food batch not found'; END IF;
  SELECT * INTO v_product FROM public.drinks WHERE id = v_batch.product_id AND bar_id = v_bar_id FOR UPDATE;
  IF v_batch.stock_unit = 'kg' THEN
    IF p_quantity <> round(p_quantity, 3) THEN RAISE EXCEPTION 'Meal weight supports up to 0.001 kg'; END IF;
  ELSIF p_quantity <> round(p_quantity) THEN
    RAISE EXCEPTION 'Meal quantity must be a whole number for this food type';
  END IF;
  IF v_batch.remaining + 0.000000001 < p_quantity THEN RAISE EXCEPTION 'Not enough batch stock for this meal'; END IF;
  IF v_batch.food_kind = 'pieces' THEN
    SELECT value INTO v_piece FROM jsonb_array_elements(COALESCE(v_batch.details->'pieces', '[]'::jsonb)) AS entry(value)
      WHERE lower(btrim(entry.value->>'name')) = lower(btrim(COALESCE(p_item, '')));
    IF v_piece IS NULL THEN RAISE EXCEPTION 'Named piece is not in this batch'; END IF;
    v_available := COALESCE((v_piece->>'count')::numeric, 0)
      - COALESCE((v_piece->>'sold')::numeric, 0)
      - COALESCE((v_piece->>'staff_eaten')::numeric, 0)
      - COALESCE((v_piece->>'owner_eaten')::numeric, 0);
    IF v_available + 0.000000001 < p_quantity THEN RAISE EXCEPTION 'Not enough of this named piece'; END IF;
  ELSIF btrim(COALESCE(p_item, '')) <> '' AND p_item <> (CASE v_batch.food_kind WHEN 'cuts' THEN 'cut' ELSE 'plate' END) THEN
    RAISE EXCEPTION 'This food type does not use a named piece';
  END IF;
  v_total := round(p_quantity * v_batch.unit_cost, 2);
  PERFORM public.audit_set_context('food_meal', v_operation, v_shift_id, v_occurred, 'Food meal recorded');
  PERFORM set_config('kaunta.food_stock_before', v_batch.remaining::text, true);
  PERFORM set_config('kaunta.food_stock_after', (v_batch.remaining - p_quantity)::text, true);
  PERFORM set_config('kaunta.audit_stock_product', v_product.id, true);
  PERFORM set_config('kaunta.audit_stock_kind', 'waste', true);
  INSERT INTO public.food_meals (
    bar_id, batch_id, product_id, meal_type, item, person_name, quantity,
    unit_cost, total_cost, occurred_at, synced_at, shift_id, operation_id, details,
    operation_payload
  ) VALUES (
    v_bar_id, v_batch.id, v_product.id, p_meal_type, COALESCE(p_item, ''), left(btrim(p_person_name), 60),
    p_quantity, v_batch.unit_cost, v_total, v_occurred, v_now, v_shift_id, v_operation,
    jsonb_build_object('food_kind', v_batch.food_kind, 'stock_unit', v_batch.stock_unit),
    v_operation_payload
  ) RETURNING * INTO v_meal;

  IF v_batch.food_kind = 'pieces' THEN
    SELECT jsonb_agg(
      CASE
        WHEN lower(btrim(entry.value->>'name')) = lower(btrim(COALESCE(p_item, ''))) AND p_meal_type = 'staff'
          THEN jsonb_set(entry.value, '{staff_eaten}',
            to_jsonb(COALESCE((entry.value->>'staff_eaten')::numeric, 0) + p_quantity), true)
        WHEN lower(btrim(entry.value->>'name')) = lower(btrim(COALESCE(p_item, ''))) AND p_meal_type = 'owner'
          THEN jsonb_set(entry.value, '{owner_eaten}',
            to_jsonb(COALESCE((entry.value->>'owner_eaten')::numeric, 0) + p_quantity), true)
        ELSE entry.value
      END
    ) INTO v_details FROM jsonb_array_elements(COALESCE(v_batch.details->'pieces', '[]'::jsonb)) AS entry(value);
  ELSE
    v_details := v_batch.details;
  END IF;
  UPDATE public.food_batches SET
    remaining = remaining - p_quantity,
    staff_eaten = staff_eaten + CASE WHEN p_meal_type = 'staff' THEN p_quantity ELSE 0 END,
    owner_eaten = owner_eaten + CASE WHEN p_meal_type = 'owner' THEN p_quantity ELSE 0 END,
    details = v_details
    WHERE id = v_batch.id AND bar_id = v_bar_id;
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - p_quantity)
    WHERE id = v_product.id AND bar_id = v_bar_id;
  PERFORM public.audit_clear_context();
  v_response := to_jsonb(v_meal);
  PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
  RETURN v_response;
END;
$$;
REVOKE ALL ON FUNCTION public.record_food_meal(text, text, text, numeric, text, bigint, bigint, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_food_meal(text, text, text, numeric, text, bigint, bigint, text, text)
  TO authenticated, service_role;

-- Finish a batch. Sold and meal quantities come from their operational rows;
-- left over is the physical ending quantity (kg for meat, counts otherwise).
-- Unexplained is calculated, never guessed or backfilled for legacy food.
CREATE OR REPLACE FUNCTION public.finish_food_batch(
  p_batch_id text,
  p_finishing jsonb DEFAULT '{}'::jsonb,
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL,
  p_operation_id text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_now bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred bigint := COALESCE(p_occurred_at, v_now);
  v_operation text := COALESCE(NULLIF(btrim(COALESCE(p_operation_id, '')), ''), gen_random_uuid()::text);
  v_shift_id text;
  v_batch public.food_batches%ROWTYPE;
  v_product public.drinks%ROWTYPE;
  v_carried public.food_batches%ROWTYPE;
  v_sales_sold numeric;
  v_sales_actual numeric;
  v_sales_expected numeric;
  v_staff numeric;
  v_owner numeric;
  v_requested numeric;
  v_spoiled numeric;
  v_left numeric;
  v_unexplained numeric;
  v_carry numeric;
  v_written numeric;
  v_expected_money numeric;
  v_actual_money numeric;
  v_difference numeric;
  v_delta numeric;
  v_remaining_before numeric;
  v_finish_payload jsonb;
  v_receipt jsonb;
  v_response jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF v_occurred > v_now THEN RAISE EXCEPTION 'Entry time cannot be in the future'; END IF;
  v_finish_payload := jsonb_build_object(
    'batch_id', p_batch_id, 'finishing', COALESCE(p_finishing, '{}'::jsonb),
    'occurred_at', p_occurred_at, 'synced_at', p_synced_at,
    'shift_id', NULLIF(btrim(COALESCE(p_shift_id, '')), '')
  );
  v_receipt := public._food_begin_operation(
    v_bar_id, v_operation, 'food_batch_finish', v_finish_payload
  );
  IF v_receipt IS NOT NULL THEN RETURN v_receipt; END IF;
  SELECT * INTO v_batch FROM public.food_batches
    WHERE bar_id = v_bar_id AND finish_operation_id = v_operation;
  IF FOUND THEN
    IF v_batch.id IS DISTINCT FROM p_batch_id THEN
      RAISE EXCEPTION 'Operation ID was already used for a different batch finish';
    END IF;
    IF v_batch.finish_payload IS NOT NULL THEN
      IF v_batch.finish_payload IS DISTINCT FROM v_finish_payload THEN
        RAISE EXCEPTION 'Operation ID was already used for a different batch finish';
      END IF;
    ELSIF (COALESCE(p_finishing, '{}'::jsonb) ? 'leftOver'
         AND v_batch.left_over IS DISTINCT FROM (p_finishing->>'leftOver')::numeric)
       OR (COALESCE(p_finishing, '{}'::jsonb) ? 'spoiled'
         AND v_batch.spoiled IS DISTINCT FROM (p_finishing->>'spoiled')::numeric)
       OR (COALESCE(p_finishing, '{}'::jsonb) ? 'carryForward'
         AND v_batch.carry_forward IS DISTINCT FROM (p_finishing->>'carryForward')::numeric)
       OR (COALESCE(p_finishing, '{}'::jsonb) ? 'expectedMoney'
         AND v_batch.expected_money IS DISTINCT FROM (p_finishing->>'expectedMoney')::numeric) THEN
      RAISE EXCEPTION 'Operation ID was already used for a different batch finish';
    END IF;
    v_response := to_jsonb(v_batch);
    PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
    RETURN v_response || jsonb_build_object('duplicate', true);
  END IF;
  v_shift_id := public._food_resolve_shift(v_bar_id, p_shift_id, v_occurred, auth.uid()::text);
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);
  SELECT * INTO v_batch FROM public.food_batches WHERE id = p_batch_id AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND OR v_batch.status IS DISTINCT FROM 'open' THEN RAISE EXCEPTION 'Open food batch not found'; END IF;
  SELECT * INTO v_product FROM public.drinks WHERE id = v_batch.product_id AND bar_id = v_bar_id FOR UPDATE;

  SELECT COALESCE(sum(s.pour_ml), 0), COALESCE(sum(s.price), 0),
    COALESCE(sum(COALESCE(s.food_expected_price, s.price)), 0)
    INTO v_sales_sold, v_sales_actual, v_sales_expected
  FROM public.sales s WHERE s.bar_id = v_bar_id AND s.food_batch_id = v_batch.id;
  SELECT COALESCE(sum(m.quantity) FILTER (WHERE m.meal_type = 'staff'), 0),
    COALESCE(sum(m.quantity) FILTER (WHERE m.meal_type = 'owner'), 0)
    INTO v_staff, v_owner FROM public.food_meals m WHERE m.bar_id = v_bar_id AND m.batch_id = v_batch.id;
  v_requested := COALESCE((p_finishing->>'sold')::numeric, v_sales_sold);
  IF abs(v_requested - v_sales_sold) > 0.000001 THEN
    RAISE EXCEPTION 'Sold quantity must match the recorded food sales';
  END IF;
  IF (p_finishing ? 'staffEaten'
      AND abs(COALESCE((p_finishing->>'staffEaten')::numeric, -1) - v_staff) > 0.000001)
     OR (p_finishing ? 'ownerEaten'
      AND abs(COALESCE((p_finishing->>'ownerEaten')::numeric, -1) - v_owner) > 0.000001) THEN
    RAISE EXCEPTION 'Staff and owner eaten quantities must match the recorded meals';
  END IF;
  v_spoiled := COALESCE((p_finishing->>'spoiled')::numeric, 0);
  v_left := COALESCE((p_finishing->>'leftOver')::numeric, v_batch.remaining - v_spoiled);
  IF v_spoiled < 0 OR v_left < 0 OR v_spoiled + v_left > v_batch.remaining + 0.000001 THEN
    RAISE EXCEPTION 'Left over and spoiled quantities exceed the batch remaining quantity';
  END IF;
  v_unexplained := v_batch.remaining - v_left - v_spoiled;
  IF v_unexplained < -0.000001 THEN RAISE EXCEPTION 'Unexplained quantity cannot be negative'; END IF;
  v_unexplained := greatest(0, v_unexplained);
  v_carry := COALESCE((p_finishing->>'carryForward')::numeric, v_left);
  IF v_carry < 0 OR v_carry > v_left + 0.000001 THEN
    RAISE EXCEPTION 'Carry forward cannot exceed left over quantity';
  END IF;
  v_written := greatest(0, v_left - v_carry);
  v_expected_money := COALESCE((p_finishing->>'expectedMoney')::numeric, v_sales_expected);
  v_actual_money := v_sales_actual;
  v_difference := v_actual_money - v_expected_money;
  IF v_expected_money < 0 OR v_actual_money < 0 THEN RAISE EXCEPTION 'Money values cannot be negative'; END IF;

  v_remaining_before := v_batch.remaining;
  UPDATE public.food_batches SET
    status = 'finished', finished_at = v_occurred, sold = v_sales_sold,
    left_over = v_left, spoiled = v_spoiled, staff_eaten = v_staff, owner_eaten = v_owner,
    unexplained = v_unexplained, written_off = v_written,
    expected_money = v_expected_money, actual_money = v_actual_money, difference = v_difference,
    carry_forward = v_carry, remaining = 0, finish_operation_id = v_operation,
    finish_payload = v_finish_payload
    WHERE id = v_batch.id AND bar_id = v_bar_id
  RETURNING * INTO v_batch;

  IF v_carry > 0 THEN
    INSERT INTO public.food_batches (
      bar_id, product_id, food_kind, quantity, expected, remaining, unit, stock_unit,
      cost, unit_cost, details, preparations, who, created_by, created_at, carried_from
    ) VALUES (
      v_bar_id, v_product.id, v_batch.food_kind, v_carry, v_carry, v_carry,
      v_batch.unit, v_batch.stock_unit, round(v_batch.unit_cost * v_carry, 2), v_batch.unit_cost,
      v_batch.details, v_batch.preparations, v_batch.who, auth.uid()::text, v_occurred, v_batch.id
    ) RETURNING * INTO v_carried;
  END IF;

  -- Sales and meals already reduced drinks.stock_ml. At finish, remove the
  -- old batch's remaining balance and add back only the quantity carried into
  -- a new open batch. The batch audit rows carry exact before/after values;
  -- the waste context suppresses a duplicate generic drinks stock event.
  v_delta := v_carry - v_remaining_before;
  PERFORM public.audit_set_context('food_batch_finish', v_operation, v_shift_id, v_occurred, 'Food batch finished');
  PERFORM set_config('kaunta.audit_stock_product', v_product.id, true);
  PERFORM set_config('kaunta.audit_stock_kind', 'waste', true);
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml + v_delta)
    WHERE id = v_product.id AND bar_id = v_bar_id;
  PERFORM public.audit_clear_context();
  v_response := jsonb_build_object(
    'batch_id', v_batch.id, 'status', 'finished', 'sold', v_sales_sold,
    'left_over', v_left, 'spoiled', v_spoiled, 'staff_eaten', v_staff,
    'owner_eaten', v_owner, 'unexplained', v_unexplained, 'written_off', v_written,
    'expected_money', v_expected_money, 'actual_money', v_actual_money, 'difference', v_difference,
    'carry_forward', v_carry, 'carried_batch_id', v_carried.id,
    'occurred_at', v_occurred, 'synced_at', v_now
  );
  PERFORM public._food_complete_operation(v_bar_id, v_operation, v_response);
  RETURN v_response;
END;
$$;
REVOKE ALL ON FUNCTION public.finish_food_batch(text, jsonb, bigint, bigint, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finish_food_batch(text, jsonb, bigint, bigint, text, text)
  TO authenticated, service_role;

-- Batch and meal audit rows include complete old/new JSON and exact stock
-- balances. Sale rows continue through the existing sales audit trigger.
CREATE OR REPLACE FUNCTION public.food_batch_audit_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_event text;
  v_reason text;
  v_before numeric;
  v_after numeric;
  v_delta numeric;
  v_product public.drinks%ROWTYPE;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
BEGIN
  SELECT * INTO v_product FROM public.drinks WHERE id = NEW.product_id AND bar_id = NEW.bar_id;
  IF TG_OP = 'INSERT' THEN
    v_event := CASE WHEN NEW.carried_from IS NOT NULL THEN 'food_batch_carried' ELSE 'food_batch_opened' END;
    v_reason := CASE WHEN NEW.carried_from IS NOT NULL THEN 'Leftover carried forward' ELSE 'Food batch received' END;
    v_before := 0; v_after := NEW.remaining; v_delta := NEW.remaining;
    PERFORM public.audit_insert(
      p_bar_id => NEW.bar_id, p_dedupe_key => 'food_batch:' || NEW.id || ':open',
      p_event_type => v_event, p_category => 'stock', p_product_id => NEW.product_id,
      p_product_name => COALESCE(v_product.name, NEW.product_id), p_product_snapshot => to_jsonb(v_product),
      p_field => 'food_batch', p_new_value => to_jsonb(NEW), p_stock_before => v_before,
      p_stock_after => v_after, p_quantity_delta => v_delta, p_amount => NEW.cost,
      p_reason => v_reason, p_actor_id => NEW.created_by, p_occurred_at => NEW.created_at,
      p_created_at => NEW.created_at, p_operation_id => NEW.operation_id,
      p_source_table => 'food_batches', p_source_id => NEW.id, p_metadata => to_jsonb(NEW)
    );
    RETURN NEW;
  END IF;
  IF OLD.status = 'open' AND NEW.status = 'finished' THEN
    v_before := OLD.remaining; v_after := 0; v_delta := -OLD.remaining;
    PERFORM public.audit_insert(
      p_bar_id => NEW.bar_id, p_dedupe_key => 'food_batch:' || NEW.id || ':finish',
      p_event_type => 'food_batch_finished', p_category => 'stock', p_product_id => NEW.product_id,
      p_product_name => COALESCE(v_product.name, NEW.product_id), p_product_snapshot => to_jsonb(v_product),
      p_field => 'food_batch', p_old_value => to_jsonb(OLD), p_new_value => to_jsonb(NEW),
      p_stock_before => v_before, p_stock_after => v_after, p_quantity_delta => v_delta,
      p_amount => NEW.difference, p_reason => 'Food batch finished',
      p_actor_id => auth.uid()::text, p_occurred_at => NEW.finished_at, p_created_at => v_now,
      p_shift_id => NULLIF(current_setting('kaunta.audit_shift_id', true), ''),
      p_operation_id => NEW.finish_operation_id, p_source_table => 'food_batches', p_source_id => NEW.id,
      p_metadata => to_jsonb(NEW)
    );
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS food_batches_audit_trail ON public.food_batches;
CREATE TRIGGER food_batches_audit_trail AFTER INSERT OR UPDATE ON public.food_batches
  FOR EACH ROW EXECUTE FUNCTION public.food_batch_audit_trigger();

CREATE OR REPLACE FUNCTION public.food_meal_audit_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_product public.drinks%ROWTYPE;
  v_before numeric := COALESCE(NULLIF(current_setting('kaunta.food_stock_before', true), '')::numeric, 0);
  v_after numeric := COALESCE(NULLIF(current_setting('kaunta.food_stock_after', true), '')::numeric, 0);
BEGIN
  SELECT * INTO v_product FROM public.drinks WHERE id = NEW.product_id AND bar_id = NEW.bar_id;
  PERFORM public.audit_insert(
    p_bar_id => NEW.bar_id, p_dedupe_key => 'food_meal:' || NEW.id,
    p_event_type => CASE NEW.meal_type WHEN 'staff' THEN 'staff_meal' ELSE 'owner_meal' END,
    p_category => 'money', p_product_id => NEW.product_id,
    p_product_name => COALESCE(v_product.name, NEW.product_id), p_product_snapshot => to_jsonb(v_product),
    p_field => 'food_meal', p_new_value => to_jsonb(NEW), p_stock_before => v_before,
    p_stock_after => v_after, p_quantity_delta => -NEW.quantity, p_amount => NEW.total_cost,
    p_reason => CASE NEW.meal_type WHEN 'staff' THEN 'Staff meal · bar expense' ELSE 'Owner meal · Owner takings at cost' END,
    p_actor_id => auth.uid()::text, p_occurred_at => NEW.occurred_at, p_created_at => NEW.created_at,
    p_shift_id => NEW.shift_id, p_operation_id => NEW.operation_id,
    p_source_table => 'food_meals', p_source_id => NEW.id, p_metadata => to_jsonb(NEW)
  );
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS food_meals_audit_trail ON public.food_meals;
CREATE TRIGGER food_meals_audit_trail AFTER INSERT ON public.food_meals
  FOR EACH ROW EXECUTE FUNCTION public.food_meal_audit_trigger();

-- The legacy drinks audit field list predates food_kind/food_settings. Add a
-- dedicated before/after event for those new product settings without changing
-- any legacy product audit rows.
CREATE OR REPLACE FUNCTION public.food_product_settings_audit_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.product_type = 'food_batch'
     AND (OLD.food_kind IS DISTINCT FROM NEW.food_kind
       OR OLD.food_settings IS DISTINCT FROM NEW.food_settings
       OR OLD.name IS DISTINCT FROM NEW.name) THEN
    PERFORM public.audit_insert(
      p_bar_id => NEW.bar_id, p_dedupe_key => 'food_product_settings:' || NEW.id || ':' ||
        (extract(epoch from now()) * 1000)::bigint,
      p_event_type => 'food_product_updated', p_category => 'product',
      p_product_id => NEW.id, p_product_name => NEW.name, p_product_snapshot => to_jsonb(NEW),
      p_field => 'food_product', p_old_value => to_jsonb(OLD), p_new_value => to_jsonb(NEW),
      p_stock_before => OLD.stock_ml, p_stock_after => NEW.stock_ml,
      p_reason => COALESCE(NULLIF(current_setting('kaunta.audit_reason', true), ''), 'Food product updated'),
      p_actor_id => auth.uid()::text,
      p_occurred_at => NULLIF(current_setting('kaunta.audit_occurred_at', true), '')::bigint,
      p_shift_id => NULLIF(current_setting('kaunta.audit_shift_id', true), ''),
      p_operation_id => NULLIF(current_setting('kaunta.audit_operation_id', true), ''),
      p_source_table => 'drinks', p_source_id => NEW.id, p_metadata => to_jsonb(NEW)
    );
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS drinks_food_product_settings_audit ON public.drinks;
CREATE TRIGGER drinks_food_product_settings_audit AFTER UPDATE ON public.drinks
  FOR EACH ROW EXECUTE FUNCTION public.food_product_settings_audit_trigger();

-- Prevent direct sale writes from bypassing batch metadata. The validated RPC
-- sets this transaction-local marker; normal legacy sales are unaffected.
CREATE OR REPLACE FUNCTION public.enforce_food_batch_sale_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_product public.drinks%ROWTYPE;
BEGIN
  SELECT * INTO v_product FROM public.drinks WHERE id = NEW.drink AND bar_id = NEW.bar_id;
  IF FOUND AND v_product.product_type = 'food_batch' THEN
    IF NEW.food_batch_id IS NULL OR current_setting('kaunta.food_batch_sale', true) IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'Use the validated food batch sale action';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS sales_food_batch_rules ON public.sales;
CREATE TRIGGER sales_food_batch_rules BEFORE INSERT ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.enforce_food_batch_sale_trigger();

-- A legacy sale can also arrive after a Food operation. Its changes row must
-- not reuse a Food receipt ID, and a legacy sale must not silently replay a
-- Food sale merely because both use the legacy `sale` change type.
CREATE OR REPLACE FUNCTION public.enforce_food_operation_receipt_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_receipt public.offline_operation_receipts%ROWTYPE;
BEGIN
  IF NEW.oid IS NULL OR btrim(NEW.oid) = '' THEN RETURN NEW; END IF;
  SELECT * INTO v_receipt FROM public.offline_operation_receipts
    WHERE bar_id = NEW.bar_id AND operation_id = NEW.oid;
  IF FOUND THEN
    -- Non-sale Food operations have their own tables and never write a changes
    -- row. Any legacy changes row with their ID is therefore a collision. Do
    -- not apply this rule to legacy receipt types such as barrel, whose
    -- business write intentionally records a different change type (waste).
    IF v_receipt.operation_type IN ('food_product_save', 'food_batch_create', 'food_batch_finish', 'food_meal') THEN
      RAISE EXCEPTION 'Operation ID was already used for a different transaction';
    END IF;
    -- Food sale receipts contain the normalized Food payload under the
    -- changes row's operation_payload key. Legacy sale retries do not have
    -- that key and retain their original compatibility behavior.
    IF v_receipt.operation_type = 'sale' AND v_receipt.payload ? 'batch_id'
       AND v_receipt.payload ? 'sale_kind'
       AND (NEW.type IS DISTINCT FROM 'sale'
         OR v_receipt.payload IS DISTINCT FROM NEW.payload->'operation_payload') THEN
      RAISE EXCEPTION 'Operation ID was already used for a different sale';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_food_operation_receipt_trigger()
  FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS changes_food_operation_receipt ON public.changes;
CREATE TRIGGER changes_food_operation_receipt BEFORE INSERT ON public.changes
  FOR EACH ROW EXECUTE FUNCTION public.enforce_food_operation_receipt_trigger();

-- The marker is set by a wrapper around the sale RPC. Keeping it in a wrapper
-- avoids exposing a client-callable context helper.
DROP FUNCTION IF EXISTS public.record_food_batch_sale_audited(text, text, text, integer, numeric, numeric, numeric, text, text, text, bigint, bigint, text, text);
CREATE OR REPLACE FUNCTION public.record_food_batch_sale_audited(
  p_batch_id text, p_sale_kind text, p_item text DEFAULT '', p_quantity integer DEFAULT 1,
  p_weight_kg numeric DEFAULT NULL, p_price_per_kg numeric DEFAULT NULL, p_price_total numeric DEFAULT NULL,
  p_pay text DEFAULT 'cash', p_who text DEFAULT '', p_round text DEFAULT '',
  p_occurred_at bigint DEFAULT NULL, p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL, p_operation_id text DEFAULT '',
  p_expected_weight_kg numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_result jsonb;
BEGIN
  PERFORM set_config('kaunta.food_batch_sale', 'true', true);
  v_result := public.record_food_batch_sale(
    p_batch_id, p_sale_kind, p_item, p_quantity, p_weight_kg, p_price_per_kg,
    p_price_total, p_pay, p_who, p_round, p_occurred_at, p_synced_at, p_shift_id, p_operation_id,
    p_expected_weight_kg
  );
  PERFORM set_config('kaunta.food_batch_sale', 'false', true);
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.record_food_batch_sale_audited(text, text, text, integer, numeric, numeric, numeric, text, text, text, bigint, bigint, text, text, numeric)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_food_batch_sale_audited(text, text, text, integer, numeric, numeric, numeric, text, text, text, bigint, bigint, text, text, numeric)
  TO authenticated, service_role;

-- Food dashboard data, including the owner redo list and plate suggestions.
-- Suggestions use only the last three finished batch-based plates batches;
-- unknown legacy food counts are never inferred.
CREATE OR REPLACE FUNCTION public.get_food_batches(p_bar_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_profile_bar text;
  v_owner boolean;
  v_batches jsonb;
  v_products jsonb;
  v_legacy jsonb := '[]'::jsonb;
  v_suggestions jsonb := '{}'::jsonb;
  v_product public.drinks%ROWTYPE;
  v_average numeric;
  v_count integer;
BEGIN
  SELECT bar_id INTO v_profile_bar FROM public.profiles WHERE id = v_user;
  IF v_profile_bar IS NULL OR v_profile_bar IS DISTINCT FROM p_bar_id OR NOT public.can_access_bar(p_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;
  v_owner := public.is_bar_owner(p_bar_id);
  SELECT COALESCE(jsonb_agg(row_to_json(b) ORDER BY b.created_at DESC), '[]'::jsonb)
    INTO v_batches FROM public.food_batches b WHERE b.bar_id = p_bar_id;
  SELECT COALESCE(jsonb_agg(row_to_json(d) ORDER BY d.name), '[]'::jsonb)
    INTO v_products FROM public.drinks d WHERE d.bar_id = p_bar_id AND d.product_type = 'food_batch';
  IF v_owner THEN
    SELECT COALESCE(jsonb_agg(row_to_json(d) ORDER BY d.name), '[]'::jsonb)
      INTO v_legacy FROM public.drinks d
      WHERE d.bar_id = p_bar_id AND d.product_type = 'food';
  END IF;
  FOR v_product IN SELECT * FROM public.drinks WHERE bar_id = p_bar_id AND product_type = 'food_batch' AND food_kind = 'plates' LOOP
    SELECT avg(b.expected), count(*) INTO v_average, v_count FROM (
      SELECT b.expected FROM public.food_batches b
      WHERE b.bar_id = p_bar_id AND b.product_id = v_product.id AND b.status = 'finished'
      ORDER BY b.finished_at DESC LIMIT 3
    ) b;
    IF v_count >= 3 THEN
      v_suggestions := jsonb_set(v_suggestions, ARRAY[v_product.id], to_jsonb(round(v_average)), true);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('batches', v_batches, 'products', v_products,
    'legacyFood', v_legacy, 'plateSuggestions', v_suggestions);
END;
$$;
REVOKE ALL ON FUNCTION public.get_food_batches(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_food_batches(text) TO authenticated, service_role;

-- Separate raw/roasted/combined report for the food screen and owner exports.
CREATE OR REPLACE FUNCTION public.get_food_report(
  p_bar_id text, p_from bigint, p_until bigint
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_profile_bar text;
  v_rows jsonb;
BEGIN
  SELECT bar_id INTO v_profile_bar FROM public.profiles WHERE id = v_user;
  IF v_profile_bar IS NULL OR v_profile_bar IS DISTINCT FROM p_bar_id OR NOT public.is_bar_owner(p_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF p_from IS NULL OR p_until IS NULL OR p_until <= p_from THEN RAISE EXCEPTION 'Choose a valid report period'; END IF;
  SELECT COALESCE(jsonb_agg(row_to_json(s) ORDER BY s.t, s.id), '[]'::jsonb) INTO v_rows
  FROM public.sales s WHERE s.bar_id = p_bar_id AND s.food_batch_id IS NOT NULL
    AND s.t >= p_from AND s.t < p_until;
  RETURN jsonb_build_object(
    'sales', v_rows,
    'raw', COALESCE((SELECT sum(s.price) FROM public.sales s WHERE s.bar_id = p_bar_id AND s.food_sale_kind = 'raw' AND s.t >= p_from AND s.t < p_until), 0),
    'roasted', COALESCE((SELECT sum(s.price) FROM public.sales s WHERE s.bar_id = p_bar_id AND s.food_sale_kind = 'roasted' AND s.t >= p_from AND s.t < p_until), 0),
    'combined', COALESCE((SELECT sum(s.price) FROM public.sales s WHERE s.bar_id = p_bar_id AND s.food_batch_id IS NOT NULL AND s.t >= p_from AND s.t < p_until), 0)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.get_food_report(text, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_food_report(text, bigint, bigint) TO authenticated, service_role;

-- Owner Money source extension. The existing report source remains unchanged;
-- the TypeScript loader merges these food-specific rows into the same report.
CREATE OR REPLACE FUNCTION public.get_food_report_source(
  p_bar_id text, p_from bigint, p_until bigint, p_as_of bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_profile_bar text;
  v_batches jsonb;
  v_meals jsonb;
BEGIN
  SELECT bar_id INTO v_profile_bar FROM public.profiles WHERE id = v_user;
  IF v_profile_bar IS NULL OR v_profile_bar IS DISTINCT FROM p_bar_id OR NOT public.is_bar_owner(p_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF p_from IS NULL OR p_until IS NULL OR p_until <= p_from THEN RAISE EXCEPTION 'Choose a valid report period'; END IF;
  SELECT COALESCE(jsonb_agg(row_to_json(b) ORDER BY b.created_at, b.id), '[]'::jsonb) INTO v_batches
  FROM public.food_batches b WHERE b.bar_id = p_bar_id
    AND b.created_at < p_until AND (b.finished_at IS NULL OR b.finished_at >= p_from);
  SELECT COALESCE(jsonb_agg(row_to_json(m) ORDER BY m.occurred_at, m.id), '[]'::jsonb) INTO v_meals
  FROM public.food_meals m WHERE m.bar_id = p_bar_id AND m.occurred_at >= p_from AND m.occurred_at < p_until;
  RETURN jsonb_build_object('foodBatches', v_batches, 'foodMeals', v_meals);
END;
$$;
REVOKE ALL ON FUNCTION public.get_food_report_source(text, bigint, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_food_report_source(text, bigint, bigint, bigint) TO authenticated, service_role;

COMMIT;
