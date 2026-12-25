-- Durable, idempotent execution for the device offline outbox.
--
-- This migration is intentionally additive. Existing RPC signatures remain
-- available to older clients. run_bar_operation derives the bar from auth.uid()
-- and stores one receipt per (bar, operation ID) in the same transaction as the
-- business write. A retry with the same payload returns the stored response;
-- a different payload with the same ID raises a conflict.

BEGIN;

CREATE TABLE IF NOT EXISTS public.offline_operation_receipts (
  bar_id text NOT NULL REFERENCES public.bars(id) ON DELETE CASCADE,
  operation_id text NOT NULL,
  operation_type text NOT NULL,
  payload jsonb NOT NULL,
  response jsonb,
  created_at bigint NOT NULL DEFAULT (extract(epoch from now()) * 1000)::bigint,
  completed_at bigint,
  PRIMARY KEY (bar_id, operation_id)
);

ALTER TABLE public.offline_operation_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.offline_operation_receipts FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.offline_operation_receipts TO service_role;

-- Sale is split into a small helper so a queued sale round can replay each
-- line without duplicating this parameter mapping.
CREATE OR REPLACE FUNCTION public._offline_record_sale(p_payload jsonb, p_oid text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result jsonb;
BEGIN
  EXECUTE 'SELECT to_jsonb(public.record_sale_timed($1, $2, $3::integer, $4, $5, $6, $7, $8, $9::bigint, $10::bigint, $11))'
    USING
      p_payload->>'drinkId',
      p_payload->>'size',
      p_payload->>'quantity',
      p_payload->>'payment',
      COALESCE(p_payload->>'customer', ''),
      COALESCE(p_payload->>'round', ''),
      p_oid,
      COALESCE(p_payload->>'phone', ''),
      (p_payload->>'occurredAt')::bigint,
      (p_payload->>'syncedAt')::bigint,
      NULLIF(p_payload->>'shiftId', '')
    INTO v_result;
  RETURN COALESCE(v_result, jsonb_build_object('ok', true));
END;
$$;
REVOKE ALL ON FUNCTION public._offline_record_sale(jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._offline_record_sale(jsonb, text) TO service_role;

-- Product writes previously went directly through PostgREST. These helpers
-- put the same owner/bar checks and row mapping behind the receipt transaction.
CREATE OR REPLACE FUNCTION public._offline_save_drink(p_bar_id text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_id text := NULLIF(btrim(COALESCE(p_payload->>'id', '')), '');
  v_category text := COALESCE(p_payload->>'category', '');
  v_name text := left(btrim(COALESCE(p_payload->>'name', '')), 60);
  v_size numeric(12,3) := (p_payload->>'size')::numeric;
  v_keg integer := CASE WHEN v_category = 'keg' THEN 1 ELSE 0 END;
  v_goods integer := CASE WHEN v_category = 'goods' THEN 1 ELSE 0 END;
  v_divisible integer := CASE WHEN COALESCE((p_payload->>'divisible')::boolean, true) THEN 1 ELSE 0 END;
  v_apply_stock boolean := v_id IS NULL OR COALESCE((p_payload->>'updateStock')::boolean, false);
  v_initial numeric(14,3) := COALESCE((p_payload->>'initialStock')::numeric, 0);
  v_barrels integer := COALESCE((p_payload->>'barrels')::integer, 0);
  v_existing boolean := false;
  v_row public.drinks%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  IF NOT public.is_bar_owner(p_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Product name is required'; END IF;
  IF v_category NOT IN ('bottle', 'goods', 'keg') THEN RAISE EXCEPTION 'Choose a valid product category'; END IF;
  IF v_size <= 0 OR v_size > 100000 THEN RAISE EXCEPTION 'Enter a valid product size'; END IF;
  IF v_initial < 0 OR v_barrels < 0 THEN RAISE EXCEPTION 'Stock cannot be negative'; END IF;

  IF v_id IS NOT NULL THEN
    SELECT * INTO v_row FROM public.drinks WHERE id = v_id AND bar_id = p_bar_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
    v_existing := true;
  ELSE
    v_id := gen_random_uuid()::text;
  END IF;

  IF NOT v_existing THEN
    INSERT INTO public.drinks (
      id, bar_id, name, cost, size, full_price, half_price, quarter_price,
      shot_ml, shot_price, unit, sub_unit, cups, keg, goods, divisible,
      barrel_ml, stock_ml, open, barrels
    ) VALUES (
      v_id, p_bar_id, v_name, COALESCE((p_payload->>'cost')::numeric, 0), v_size,
      COALESCE((p_payload->>'fullPrice')::integer, 0),
      COALESCE((p_payload->>'halfPrice')::integer, 0),
      COALESCE((p_payload->>'quarterPrice')::integer, 0),
      COALESCE((p_payload->>'shotMl')::numeric, 0),
      COALESCE((p_payload->>'shotPrice')::integer, 0),
      left(COALESCE(p_payload->>'unit', ''), 24),
      left(COALESCE(p_payload->>'subUnit', ''), 24),
      CASE WHEN v_category = 'keg' THEN COALESCE(p_payload->'cups', '[]'::jsonb) ELSE '[]'::jsonb END,
      v_keg, v_goods, v_divisible,
      CASE WHEN v_category = 'keg' THEN greatest(1, round(v_size)::integer) ELSE 50000 END,
      CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size ELSE v_initial * v_size END,
      CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size ELSE v_initial END,
      CASE WHEN v_category = 'keg' THEN v_barrels ELSE 0 END
    ) RETURNING * INTO v_row;
  ELSE
    UPDATE public.drinks SET
      name = v_name,
      cost = COALESCE((p_payload->>'cost')::numeric, 0),
      size = v_size,
      full_price = COALESCE((p_payload->>'fullPrice')::integer, 0),
      half_price = COALESCE((p_payload->>'halfPrice')::integer, 0),
      quarter_price = COALESCE((p_payload->>'quarterPrice')::integer, 0),
      shot_ml = COALESCE((p_payload->>'shotMl')::numeric, 0),
      shot_price = COALESCE((p_payload->>'shotPrice')::integer, 0),
      unit = left(COALESCE(p_payload->>'unit', ''), 24),
      sub_unit = left(COALESCE(p_payload->>'subUnit', ''), 24),
      cups = CASE WHEN v_category = 'keg' THEN COALESCE(p_payload->'cups', '[]'::jsonb) ELSE '[]'::jsonb END,
      keg = v_keg,
      goods = v_goods,
      divisible = v_divisible,
      barrel_ml = CASE WHEN v_category = 'keg' THEN greatest(1, round(v_size)::integer) ELSE 50000 END,
      stock_ml = CASE WHEN v_apply_stock THEN
        CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size ELSE v_initial * v_size END
        ELSE stock_ml END,
      open = CASE WHEN v_apply_stock THEN
        CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size ELSE v_initial END
        ELSE open END,
      barrels = CASE WHEN v_apply_stock THEN
        CASE WHEN v_category = 'keg' THEN v_barrels ELSE 0 END ELSE barrels END
    WHERE id = v_id AND bar_id = p_bar_id
    RETURNING * INTO v_row;
  END IF;

  RETURN to_jsonb(v_row);
END;
$$;
REVOKE ALL ON FUNCTION public._offline_save_drink(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._offline_save_drink(text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public._offline_remove_drink(p_bar_id text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id text := NULLIF(btrim(COALESCE(p_payload->>'id', '')), '');
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  IF NOT public.is_bar_owner(p_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  IF v_id IS NULL THEN RAISE EXCEPTION 'Choose a product to remove'; END IF;
  DELETE FROM public.drinks WHERE id = v_id AND bar_id = p_bar_id;
  RETURN jsonb_build_object('ok', true, 'id', v_id);
END;
$$;
REVOKE ALL ON FUNCTION public._offline_remove_drink(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._offline_remove_drink(text, jsonb) TO service_role;

-- Timed stock-loss equivalent of record_waste. The original RPC remains
-- available to older clients; this variant keeps the operator's occurrence and
-- sync times and records the shift in the audit payload.
CREATE OR REPLACE FUNCTION public.record_waste_offline(
  p_drink text,
  p_qty numeric,
  p_note text DEFAULT '',
  p_oid text DEFAULT '',
  p_reason text DEFAULT '',
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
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
  v_drink public.drinks%ROWTYPE;
  v_qty numeric(14,3) := greatest(0, COALESCE(p_qty, 0));
  v_ml numeric(14,3);
  v_id text := gen_random_uuid()::text;
  v_synced_at bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_synced_at);
  v_existing jsonb;
BEGIN
  IF v_occurred_at <= 0 OR v_occurred_at > v_synced_at THEN
    RAISE EXCEPTION 'Stock loss time cannot be in the future';
  END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' AND NOT EXISTS (
    SELECT 1 FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id
  ) THEN
    RAISE EXCEPTION 'Shift does not belong to this bar';
  END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload INTO v_existing FROM public.changes
      WHERE bar_id = v_bar_id AND oid = p_oid AND type = 'waste' LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'duplicate', true, 'id', v_existing ->> 'id', 'stock_ml', v_existing ->> 'stock_ml'
      );
    END IF;
  END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a quantity greater than zero'; END IF;
  SELECT * INTO v_drink FROM public.drinks
    WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  v_ml := CASE WHEN v_drink.keg = 1 THEN v_qty ELSE v_qty * v_drink.size END;
  IF v_drink.stock_ml + 0.001 < v_ml THEN
    RAISE EXCEPTION 'Not enough stock to write off for %', v_drink.name;
  END IF;
  INSERT INTO public.waste (id, bar_id, drink, qty, t, note, reason)
  VALUES (
    v_id, v_bar_id, p_drink, v_qty, v_occurred_at,
    left(COALESCE(p_note, ''), 120), left(COALESCE(p_reason, ''), 40)
  );
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_ml)
    WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (
    v_bar_id, 'waste',
    jsonb_build_object(
      'id', v_id, 'drink', p_drink, 'qty', v_qty,
      'note', left(COALESCE(p_note, ''), 120), 'reason', left(COALESCE(p_reason, ''), 40),
      'stock_ml', greatest(0, v_drink.stock_ml - v_ml),
      'occurred_at', v_occurred_at, 'synced_at', v_synced_at, 'shift_id', p_shift_id
    ),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_synced_at
  );
  RETURN jsonb_build_object(
    'id', v_id, 'stock_ml', greatest(0, v_drink.stock_ml - v_ml),
    't', v_occurred_at, 'occurred_at', v_occurred_at, 'synced_at', v_synced_at,
    'shift_id', p_shift_id
  );
END;
$$;
REVOKE ALL ON FUNCTION public.record_waste_offline(text, numeric, text, text, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_waste_offline(text, numeric, text, text, text, bigint, bigint, text) TO service_role;

-- Timed shelf-count equivalent of save_stocktake. Calculations use the
-- operator's occurrence window and exclude later ledger rows, while created_at
-- records when the device actually synchronized the count.
CREATE OR REPLACE FUNCTION public.save_stocktake_offline(
  p_counts jsonb,
  p_note text DEFAULT '',
  p_set_shelf boolean DEFAULT true,
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL,
  p_oid text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_synced_at bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_synced_at);
  v_row public.drinks%ROWTYPE;
  v_count numeric;
  v_base numeric;
  v_rest numeric;
  v_waste numeric;
  v_owner_ml numeric;
  v_owner_units numeric;
  v_consumed numeric;
  v_rates numeric[];
  v_min_rate numeric;
  v_max_rate numeric;
  v_band_min integer := 0;
  v_band_max integer := 0;
  v_ledger integer := 0;
  v_cogs numeric;
  v_profit_min integer := 0;
  v_profit_max integer := 0;
  v_total_min integer := 0;
  v_total_max integer := 0;
  v_total_ledger integer := 0;
  v_total_consumed numeric(14,3) := 0;
  v_total_cogs integer := 0;
  v_prev_counts jsonb := '{}'::jsonb;
  v_since bigint := 0;
  v_take_id text := gen_random_uuid()::text;
  v_counted integer := 0;
  v_costed integer := 0;
  v_totals jsonb;
  v_variance_ok boolean := true;
  v_existing jsonb;
  v_existing_type text;
BEGIN
  IF v_occurred_at <= 0 OR v_occurred_at > v_synced_at THEN
    RAISE EXCEPTION 'Shelf count time cannot be in the future';
  END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF jsonb_typeof(p_counts) IS DISTINCT FROM 'object' OR COALESCE(p_counts, '{}'::jsonb) = '{}'::jsonb THEN
    RAISE EXCEPTION 'Enter at least one shelf count';
  END IF;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' AND NOT EXISTS (
    SELECT 1 FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id
  ) THEN
    RAISE EXCEPTION 'Shift does not belong to this bar';
  END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload, type INTO v_existing, v_existing_type FROM public.changes
      WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN
      IF v_existing_type IS DISTINCT FROM 'stocktake' THEN
        RAISE EXCEPTION 'Operation ID was already used for a different transaction';
      END IF;
      RETURN jsonb_build_object(
        'duplicate', true, 'id', v_existing ->> 'id', 't', v_existing ->> 'occurred_at'
      );
    END IF;
  END IF;

  SELECT max(t) INTO v_since FROM public.stocktakes
    WHERE bar_id = v_bar_id AND t < v_occurred_at;
  v_since := COALESCE(v_since, 0);
  SELECT counts INTO v_prev_counts FROM public.stocktakes
    WHERE bar_id = v_bar_id AND t < v_occurred_at ORDER BY t DESC LIMIT 1;

  FOR v_row IN SELECT * FROM public.drinks WHERE bar_id = v_bar_id ORDER BY name LOOP
    IF p_counts ? v_row.id THEN
      v_count := greatest(0, COALESCE((p_counts ->> v_row.id)::numeric, 0));
      v_base := CASE WHEN v_prev_counts ? v_row.id
                     THEN greatest(0, COALESCE((v_prev_counts ->> v_row.id)::numeric, 0))
                     ELSE v_row.open END;
      SELECT COALESCE(sum(qty), 0) INTO v_rest FROM public.restocks
        WHERE bar_id = v_bar_id AND drink = v_row.id
          AND t > v_since AND t <= v_occurred_at;
      SELECT COALESCE(sum(qty), 0) INTO v_waste FROM public.waste
        WHERE bar_id = v_bar_id AND drink = v_row.id
          AND t > v_since AND t <= v_occurred_at;
      SELECT COALESCE(sum(CASE WHEN s.price >= 0 THEN 1 ELSE -1 END *
        CASE WHEN s.pour_ml <> 0 THEN abs(s.pour_ml) ELSE public.pour_units_of(v_row, s.size, s.qty) END), 0)
      INTO v_owner_ml FROM public.sales s
        WHERE s.bar_id = v_bar_id AND s.drink = v_row.id AND s.pay = 'owner'
          AND s.t > v_since AND s.t <= v_occurred_at;
      v_owner_units := CASE WHEN v_row.keg = 1 THEN v_owner_ml
                            ELSE v_owner_ml / greatest(0.001, v_row.size) END;
      v_consumed := greatest(0, v_base + v_rest - v_waste - v_owner_units - v_count);
      v_rates := public.drink_unit_rates(v_row);
      v_band_min := 0;
      v_band_max := 0;
      IF array_length(v_rates, 1) > 0 THEN
        SELECT min(r), max(r) INTO v_min_rate, v_max_rate FROM unnest(v_rates) AS r;
        v_band_min := round(v_consumed * v_min_rate)::integer;
        v_band_max := round(v_consumed * v_max_rate)::integer;
      END IF;
      SELECT COALESCE(sum(s.price), 0) INTO v_ledger FROM public.sales s
        WHERE s.bar_id = v_bar_id AND s.drink = v_row.id AND s.pay <> 'owner'
          AND s.t > v_since AND s.t <= v_occurred_at;
      v_cogs := 0;
      IF COALESCE(v_row.cost, 0) > 0 THEN
        v_cogs := CASE WHEN v_row.keg = 1 THEN v_row.cost * v_consumed / greatest(1, v_row.barrel_ml)
                       ELSE v_row.cost * v_consumed END;
        v_costed := v_costed + 1;
        v_profit_min := v_profit_min + (v_band_min - round(v_cogs)::integer);
        v_profit_max := v_profit_max + (v_band_max - round(v_cogs)::integer);
      END IF;
      UPDATE public.drinks
        SET open = v_count,
            stock_ml = CASE WHEN v_row.keg = 1 THEN v_count ELSE round(v_count * v_row.size, 3) END,
            sold_ml = CASE WHEN COALESCE(p_set_shelf, true) THEN 0 ELSE sold_ml END
        WHERE id = v_row.id AND bar_id = v_bar_id;
      v_totals := COALESCE(v_totals, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
        'drink', v_row.id, 'name', v_row.name, 'consumed', v_consumed,
        'expected_min', v_band_min, 'expected_max', v_band_max,
        'ledger', v_ledger, 'cogs', round(v_cogs)::integer,
        'ok', v_ledger >= v_band_min - 1 AND v_ledger <= v_band_max + 1));
      IF v_ledger < v_band_min - 1 OR v_ledger > v_band_max + 1 THEN v_variance_ok := false; END IF;
      v_total_min := v_total_min + v_band_min;
      v_total_max := v_total_max + v_band_max;
      v_total_ledger := v_total_ledger + v_ledger;
      v_total_consumed := v_total_consumed + v_consumed;
      v_total_cogs := v_total_cogs + round(v_cogs)::integer;
      v_band_min := 0;
      v_band_max := 0;
      v_ledger := 0;
      v_counted := v_counted + 1;
    END IF;
  END LOOP;
  IF v_counted = 0 THEN RAISE EXCEPTION 'Enter at least one shelf count'; END IF;
  v_totals := jsonb_build_object(
    'items_counted', v_counted, 'costed_drinks', v_costed, 'variance_ok', v_variance_ok,
    'profit_min', v_profit_min, 'profit_max', v_profit_max, 'since', v_since,
    'lines', COALESCE(v_totals, '[]'::jsonb));
  INSERT INTO public.stocktakes (
    id, bar_id, t, by_user, by_name, note, counts, totals, created_at, set_shelf,
    expected_min, expected_max, ledger, consumed_units, cogs, profit_min, profit_max
  ) VALUES (
    v_take_id, v_bar_id, v_occurred_at, auth.uid()::text, COALESCE(v_name, ''),
    left(COALESCE(p_note, ''), 120), p_counts, v_totals, v_synced_at,
    COALESCE(p_set_shelf, true), v_total_min, v_total_max, v_total_ledger,
    v_total_consumed, v_total_cogs, v_profit_min, v_profit_max
  );
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (
    v_bar_id, 'stocktake',
    jsonb_build_object(
      'id', v_take_id, 'counts', p_counts, 'note', left(COALESCE(p_note, ''), 120),
      'variance_ok', v_variance_ok, 'occurred_at', v_occurred_at,
      'synced_at', v_synced_at, 'shift_id', p_shift_id
    ),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_synced_at
  );
  RETURN jsonb_build_object(
    'id', v_take_id, 'items_counted', v_counted, 't', v_occurred_at,
    'occurred_at', v_occurred_at, 'synced_at', v_synced_at, 'shift_id', p_shift_id,
    'variance_ok', v_variance_ok, 'expected_min', v_total_min, 'expected_max', v_total_max,
    'ledger', v_total_ledger, 'consumed_units', v_total_consumed, 'cogs', v_total_cogs,
    'profit_min', v_profit_min, 'profit_max', v_profit_max, 'lines', v_totals -> 'lines'
  );
END;
$$;
REVOKE ALL ON FUNCTION public.save_stocktake_offline(jsonb, text, boolean, bigint, bigint, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_stocktake_offline(jsonb, text, boolean, bigint, bigint, text, text) TO service_role;

-- Timed debtor-phone audit equivalent of set_debt_phone. The phone value and
-- bar checks are unchanged; the audit row keeps both occurrence and sync time.
CREATE OR REPLACE FUNCTION public.set_debt_phone_offline(
  p_name text,
  p_phone text,
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL,
  p_oid text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_user_name text;
  v_synced_at bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_synced_at);
  v_phone text := NULLIF(left(btrim(COALESCE(p_phone, '')), 20), '');
  v_clean text := left(btrim(COALESCE(p_name, '')), 60);
  v_existing jsonb;
  v_existing_type text;
BEGIN
  IF v_occurred_at <= 0 OR v_occurred_at > v_synced_at THEN
    RAISE EXCEPTION 'Debtor phone update time cannot be in the future';
  END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_user_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' AND NOT EXISTS (
    SELECT 1 FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id
  ) THEN
    RAISE EXCEPTION 'Shift does not belong to this bar';
  END IF;
  IF v_clean = '' THEN RAISE EXCEPTION 'Enter the customer name'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.debts WHERE bar_id = v_bar_id AND name = v_clean) THEN
    RAISE EXCEPTION 'Customer debt was not found';
  END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload, type INTO v_existing, v_existing_type FROM public.changes
      WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN
      IF v_existing_type IS DISTINCT FROM 'debt_phone' THEN
        RAISE EXCEPTION 'Operation ID was already used for a different transaction';
      END IF;
      RETURN jsonb_build_object('duplicate', true, 'phone', v_existing ->> 'phone');
    END IF;
  END IF;
  UPDATE public.debts SET phone = v_phone WHERE bar_id = v_bar_id AND name = v_clean;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (
    v_bar_id, 'debt_phone',
    jsonb_build_object(
      'name', v_clean, 'phone', COALESCE(v_phone, ''), 'occurred_at', v_occurred_at,
      'synced_at', v_synced_at, 'shift_id', p_shift_id
    ),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_user_name, ''), v_synced_at
  );
  RETURN jsonb_build_object(
    'ok', true, 'phone', COALESCE(v_phone, ''), 'occurred_at', v_occurred_at,
    'synced_at', v_synced_at, 'shift_id', p_shift_id
  );
END;
$$;
REVOKE ALL ON FUNCTION public.set_debt_phone_offline(text, text, bigint, bigint, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_debt_phone_offline(text, text, bigint, bigint, text, text) TO service_role;

-- Timed new-day equivalent of start_new_business_day. The reset still applies
-- to the whole bar, but its open timestamp is the operator's original action.
CREATE OR REPLACE FUNCTION public.start_new_business_day_offline(
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_oid text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_synced_at bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_synced_at);
  v_existing jsonb;
  v_existing_type text;
BEGIN
  IF v_occurred_at <= 0 OR v_occurred_at > v_synced_at THEN
    RAISE EXCEPTION 'New-day time cannot be in the future';
  END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload, type INTO v_existing, v_existing_type FROM public.changes
      WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN
      IF v_existing_type IS DISTINCT FROM 'new_day' THEN
        RAISE EXCEPTION 'Operation ID was already used for a different transaction';
      END IF;
      RETURN jsonb_build_object('duplicate', true, 'started_at', v_existing ->> 'started_at');
    END IF;
  END IF;
  UPDATE public.drinks SET sold_ml = 0 WHERE bar_id = v_bar_id;
  UPDATE public.bar_meta SET open = v_occurred_at, last_sync = v_synced_at WHERE bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (
    v_bar_id, 'new_day',
    jsonb_build_object('started_at', v_occurred_at, 'occurred_at', v_occurred_at, 'synced_at', v_synced_at),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_synced_at
  );
  RETURN jsonb_build_object(
    'ok', true, 'started_at', v_occurred_at, 'occurred_at', v_occurred_at, 'synced_at', v_synced_at
  );
END;
$$;
REVOKE ALL ON FUNCTION public.start_new_business_day_offline(bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_new_business_day_offline(bigint, bigint, text) TO service_role;

-- Timed barrel controls. Stock calculations are unchanged from
-- manage_barrel_stock, but restock/waste rows retain the original occurrence
-- time and audit rows retain the sync time and operation ID.
CREATE OR REPLACE FUNCTION public.manage_barrel_stock_offline(
  p_drink_id text,
  p_action text,
  p_quantity integer DEFAULT 0,
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL,
  p_oid text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_row public.drinks%ROWTYPE;
  v_synced_at bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_synced_at);
  v_target integer;
  v_delta integer;
  v_waste numeric(14,3);
  v_new_stock numeric(14,3);
  v_new_barrel_ml integer;
  v_active_ml integer;
  v_id text := gen_random_uuid()::text;
  v_expected_type text;
  v_existing jsonb;
  v_existing_type text;
BEGIN
  IF v_occurred_at <= 0 OR v_occurred_at > v_synced_at THEN
    RAISE EXCEPTION 'Barrel update time cannot be in the future';
  END IF;
  v_expected_type := CASE p_action
    WHEN 'add' THEN 'restock_barrels'
    WHEN 'set' THEN 'set_barrels'
    WHEN 'set_ml' THEN 'set_barrel_ml'
    WHEN 'tap' THEN 'tap_barrel'
    ELSE NULL
  END;
  IF v_expected_type IS NULL THEN RAISE EXCEPTION 'Choose add, set, set_ml, or tap'; END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' AND NOT EXISTS (
    SELECT 1 FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id
  ) THEN
    RAISE EXCEPTION 'Shift does not belong to this bar';
  END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload, type INTO v_existing, v_existing_type FROM public.changes
      WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN
      IF v_existing_type IS DISTINCT FROM v_expected_type THEN
        RAISE EXCEPTION 'Operation ID was already used for a different transaction';
      END IF;
      RETURN jsonb_build_object('duplicate', true);
    END IF;
  END IF;
  SELECT * INTO v_row FROM public.drinks
    WHERE id = p_drink_id AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND OR v_row.keg <> 1 THEN RAISE EXCEPTION 'Keg product not found'; END IF;
  IF p_action = 'add' THEN
    IF COALESCE(p_quantity, 0) <= 0 THEN RAISE EXCEPTION 'Enter sealed barrels received'; END IF;
    v_target := v_row.barrels + p_quantity;
    v_new_stock := v_row.stock_ml + p_quantity * v_row.barrel_ml;
    INSERT INTO public.restocks (id, bar_id, drink, qty, t, note)
    VALUES (v_id, v_bar_id, p_drink_id, p_quantity * v_row.barrel_ml, v_occurred_at, 'Sealed barrels received');
    UPDATE public.drinks SET barrels = v_target, stock_ml = v_new_stock
      WHERE id = p_drink_id AND bar_id = v_bar_id;
    INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
    VALUES (v_bar_id, 'restock_barrels', jsonb_build_object(
      'drink', p_drink_id, 'qty', p_quantity, 'barrel_ml', v_row.barrel_ml,
      'occurred_at', v_occurred_at, 'synced_at', v_synced_at, 'shift_id', p_shift_id
    ), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_synced_at);
  ELSIF p_action = 'set' THEN
    v_target := greatest(0, COALESCE(p_quantity, 0));
    v_delta := v_target - v_row.barrels;
    v_new_stock := greatest(0, v_row.stock_ml + v_delta * v_row.barrel_ml);
    IF v_delta > 0 THEN
      INSERT INTO public.restocks (id, bar_id, drink, qty, t, note)
      VALUES (v_id, v_bar_id, p_drink_id, v_delta * v_row.barrel_ml, v_occurred_at, 'Barrel reserve adjusted');
    ELSIF v_delta < 0 THEN
      INSERT INTO public.waste (id, bar_id, drink, qty, t, reason)
      VALUES (v_id, v_bar_id, p_drink_id, abs(v_delta) * v_row.barrel_ml, v_occurred_at, 'Reserve reduction');
    END IF;
    UPDATE public.drinks SET barrels = v_target, stock_ml = v_new_stock
      WHERE id = p_drink_id AND bar_id = v_bar_id;
    INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
    VALUES (v_bar_id, 'set_barrels', jsonb_build_object(
      'drink', p_drink_id, 'barrels', v_target, 'occurred_at', v_occurred_at,
      'synced_at', v_synced_at, 'shift_id', p_shift_id
    ), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_synced_at);
  ELSIF p_action = 'set_ml' THEN
    v_new_barrel_ml := greatest(1000, COALESCE(p_quantity, 0));
    v_delta := (v_new_barrel_ml - v_row.barrel_ml) * v_row.barrels;
    v_new_stock := greatest(0, v_row.stock_ml + v_delta);
    IF v_delta > 0 THEN
      INSERT INTO public.restocks (id, bar_id, drink, qty, t, note)
      VALUES (v_id, v_bar_id, p_drink_id, v_delta, v_occurred_at, 'Barrel size adjusted');
    ELSIF v_delta < 0 THEN
      INSERT INTO public.waste (id, bar_id, drink, qty, t, reason)
      VALUES (v_id, v_bar_id, p_drink_id, -v_delta, v_occurred_at, 'Barrel size adjusted');
    END IF;
    UPDATE public.drinks SET barrel_ml = v_new_barrel_ml, stock_ml = v_new_stock
      WHERE id = p_drink_id AND bar_id = v_bar_id;
    INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
    VALUES (v_bar_id, 'set_barrel_ml', jsonb_build_object(
      'drink', p_drink_id, 'barrel_ml', v_new_barrel_ml, 'occurred_at', v_occurred_at,
      'synced_at', v_synced_at, 'shift_id', p_shift_id
    ), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_synced_at);
    v_target := v_row.barrels;
  ELSIF p_action = 'tap' THEN
    IF v_row.barrels <= 0 THEN RAISE EXCEPTION 'No sealed barrel is in reserve'; END IF;
    v_waste := greatest(0, v_row.stock_ml - v_row.barrels * v_row.barrel_ml);
    IF v_waste > 0 THEN
      INSERT INTO public.waste (id, bar_id, drink, qty, t, reason)
      VALUES (v_id, v_bar_id, p_drink_id, v_waste, v_occurred_at, 'Leftover on tapped barrel');
    END IF;
    v_active_ml := CASE WHEN COALESCE(p_quantity, 0) > 0 THEN p_quantity ELSE v_row.barrel_ml END;
    v_target := v_row.barrels - 1;
    v_new_stock := v_target * v_row.barrel_ml + v_active_ml;
    UPDATE public.drinks SET barrels = v_target, stock_ml = v_new_stock
      WHERE id = p_drink_id AND bar_id = v_bar_id;
    INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
    VALUES (v_bar_id, 'tap_barrel', jsonb_build_object(
      'drink', p_drink_id, 'waste_ml', v_waste, 'active_ml', v_active_ml,
      'barrel_ml', v_row.barrel_ml, 'occurred_at', v_occurred_at,
      'synced_at', v_synced_at, 'shift_id', p_shift_id
    ), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_synced_at);
  END IF;
  RETURN jsonb_build_object(
    'barrels', v_target, 'stock_ml', v_new_stock, 't', v_occurred_at,
    'occurred_at', v_occurred_at, 'synced_at', v_synced_at, 'shift_id', p_shift_id
  );
END;
$$;
REVOKE ALL ON FUNCTION public.manage_barrel_stock_offline(text, text, integer, bigint, bigint, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.manage_barrel_stock_offline(text, text, integer, bigint, bigint, text, text) TO service_role;

-- record_shift historically generated the shift ID on the server. The offline
-- wrapper can retain a client-generated ID so later queued sales can reference
-- that shift. It delegates all validation and ledger work to record_shift.
CREATE OR REPLACE FUNCTION public.record_shift_offline(
  p_action text,
  p_id text DEFAULT '',
  p_counts jsonb DEFAULT '{}'::jsonb,
  p_cash integer DEFAULT 0,
  p_mpesa integer DEFAULT 0,
  p_debt integer DEFAULT 0,
  p_operation_id text DEFAULT '',
  p_occurred_at bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_result jsonb;
  v_actual_id text;
  v_client_id text := NULLIF(btrim(COALESCE(p_counts->>'client_shift_id', '')), '');
  v_counts jsonb := COALESCE(p_counts, '{}'::jsonb);
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_revision_operation text;
BEGIN
  IF p_occurred_at IS NOT NULL AND p_occurred_at <= 0 THEN RAISE EXCEPTION 'Choose a valid shift time'; END IF;
  IF p_occurred_at IS NOT NULL AND p_occurred_at > v_now THEN RAISE EXCEPTION 'Shift time cannot be in the future'; END IF;
  IF v_client_id IS NOT NULL AND v_client_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'Invalid local shift ID';
  END IF;
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;

  v_result := public.record_shift(p_action, p_id, v_counts, p_cash, p_mpesa, p_debt);
  v_actual_id := COALESCE(v_result->>'id', v_result->>'shift_id', p_id);

  IF p_action = 'open' AND v_client_id IS NOT NULL THEN
    IF COALESCE((v_result->>'already_open')::boolean, false) THEN
      IF v_actual_id IS DISTINCT FROM v_client_id THEN RAISE EXCEPTION 'An open shift already exists'; END IF;
    ELSIF v_actual_id IS DISTINCT FROM v_client_id THEN
      IF EXISTS (SELECT 1 FROM public.shifts WHERE id = v_client_id AND bar_id = v_bar_id) THEN
        RAISE EXCEPTION 'The local shift ID is already in use';
      END IF;
      UPDATE public.shifts SET id = v_client_id WHERE id = v_actual_id AND bar_id = v_bar_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Could not retain the local shift ID'; END IF;
      UPDATE public.changes SET payload = jsonb_set(payload, '{id}', to_jsonb(v_client_id), true)
        WHERE bar_id = v_bar_id AND type = 'set_shift' AND payload->>'id' = v_actual_id;
      v_result := jsonb_set(v_result, '{id}', to_jsonb(v_client_id), true);
      v_actual_id := v_client_id;
    END IF;
    IF p_occurred_at IS NOT NULL THEN
      UPDATE public.shifts SET open_at = p_occurred_at, open_counted_at = COALESCE(open_counted_at, p_occurred_at)
        WHERE id = v_actual_id AND bar_id = v_bar_id;
      v_result := jsonb_set(v_result, '{open_at}', to_jsonb(p_occurred_at), true);
    END IF;
  ELSIF p_action = 'close' AND p_occurred_at IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.shifts WHERE id = v_actual_id AND bar_id = v_bar_id AND open_at > p_occurred_at) THEN
      RAISE EXCEPTION 'Shift close cannot be before it opened';
    END IF;
    UPDATE public.shifts SET close_at = p_occurred_at WHERE id = v_actual_id AND bar_id = v_bar_id;
    v_result := jsonb_set(v_result, '{close_at}', to_jsonb(p_occurred_at), true);
  ELSIF p_action = 'count' AND p_occurred_at IS NOT NULL THEN
    v_revision_operation := COALESCE(NULLIF(btrim(COALESCE(p_operation_id, '')), ''), NULLIF(btrim(COALESCE(v_counts->>'operation_id', '')), ''));
    IF v_revision_operation IS NOT NULL THEN
      UPDATE public.shift_count_revisions SET occurred_at = p_occurred_at
        WHERE bar_id = v_bar_id AND operation_id = v_revision_operation;
    END IF;
  END IF;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.record_shift_offline(text, text, jsonb, integer, integer, integer, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_shift_offline(text, text, jsonb, integer, integer, integer, text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.run_bar_operation(
  p_operation_id text,
  p_type text,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_bar_id text;
  v_existing public.offline_operation_receipts%ROWTYPE;
  v_result jsonb;
  v_one jsonb;
  v_sale jsonb;
  v_oid text;
  v_results jsonb := '[]'::jsonb;
  v_counts jsonb;
  v_rows integer;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  IF p_operation_id IS NULL OR btrim(p_operation_id) = '' OR length(p_operation_id) > 100 THEN
    RAISE EXCEPTION 'A valid operation ID is required';
  END IF;
  IF p_type NOT IN (
    'sale', 'sale_batch', 'return', 'save_return', 'restock', 'owner_cash_take',
    'debt', 'debt_phone', 'stocktake', 'waste', 'barrel', 'shift', 'shift_lock',
    'shift_unlock', 'money', 'money_cutover', 'product_save', 'product_remove', 'new_day'
  ) THEN RAISE EXCEPTION 'Unknown offline operation type'; END IF;
  IF jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Operation payload must be an object'; END IF;
  IF COALESCE(NULLIF(btrim(COALESCE(p_payload->>'operationId', '')), ''), p_operation_id) IS DISTINCT FROM p_operation_id THEN
    RAISE EXCEPTION 'Operation ID and payload ID do not match';
  END IF;

  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = v_user;
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;

  -- The insert and the business write commit or roll back together. If two
  -- devices race, the second insert waits and then reads the first receipt.
  INSERT INTO public.offline_operation_receipts (
    bar_id, operation_id, operation_type, payload
  ) VALUES (v_bar_id, p_operation_id, p_type, p_payload)
  ON CONFLICT (bar_id, operation_id) DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    SELECT * INTO v_existing FROM public.offline_operation_receipts
      WHERE bar_id = v_bar_id AND operation_id = p_operation_id;
    IF v_existing.operation_type IS DISTINCT FROM p_type OR v_existing.payload IS DISTINCT FROM p_payload THEN
      RAISE EXCEPTION 'Operation ID was already used for a different transaction';
    END IF;
    IF v_existing.response IS NULL THEN
      RAISE EXCEPTION 'The operation receipt is incomplete; review it before retrying';
    END IF;
    IF jsonb_typeof(v_existing.response) = 'object' THEN
      RETURN jsonb_set(v_existing.response, '{duplicate}', 'true'::jsonb, true);
    END IF;
    RETURN jsonb_build_object('duplicate', true, 'result', v_existing.response);
  END IF;

  CASE p_type
    WHEN 'sale' THEN
      v_result := public._offline_record_sale(p_payload, p_operation_id);
    WHEN 'sale_batch' THEN
      IF jsonb_typeof(p_payload->'sales') IS DISTINCT FROM 'array'
         OR jsonb_array_length(p_payload->'sales') = 0 THEN
        RAISE EXCEPTION 'The sale round is empty';
      END IF;
      FOR v_sale IN SELECT value FROM jsonb_array_elements(p_payload->'sales') LOOP
        v_oid := COALESCE(NULLIF(btrim(COALESCE(v_sale->>'operationId', '')), ''), gen_random_uuid()::text);
        v_one := public._offline_record_sale(v_sale, v_oid);
        v_results := v_results || jsonb_build_array(v_one);
      END LOOP;
      v_result := v_results;
    WHEN 'return' THEN
      EXECUTE 'SELECT to_jsonb(public.record_return_timed($1::bigint, $2, $3, $4, $5::bigint, $6::bigint, $7))'
        USING p_payload->>'saleId', COALESCE(p_payload->>'reason', ''), COALESCE(p_payload->>'approvedBy', ''),
          p_operation_id, (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'save_return' THEN
      EXECUTE 'SELECT to_jsonb(public.save_return_timed($1::bigint, $2, $3, $4, $5::bigint, $6::bigint, $7))'
        USING p_payload->>'saleId', COALESCE(p_payload->>'reason', ''), COALESCE(p_payload->>'approvedBy', ''),
          p_operation_id, (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'restock' THEN
      EXECUTE 'SELECT to_jsonb(public.record_restock_funded($1, $2::numeric, $3, $4, $5, $6::numeric, $7, $8::integer, $9::bigint, $10::bigint, $11))'
        USING p_payload->>'drinkId', p_payload->>'quantity', COALESCE(p_payload->>'note', ''), p_operation_id,
          COALESCE(p_payload->>'supplier', ''), (p_payload->>'unitCost')::numeric,
          COALESCE(p_payload->>'funding', CASE WHEN COALESCE((p_payload->>'paidFromDrawer')::boolean, false) THEN 'drawer' ELSE 'owner' END),
          COALESCE((p_payload->>'paidCost')::integer, 0), (p_payload->>'occurredAt')::bigint,
          (p_payload->>'syncedAt')::bigint, NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'owner_cash_take' THEN
      EXECUTE 'SELECT to_jsonb(public.record_owner_cash_take_timed($1::integer, $2, $3, $4::bigint, $5::bigint, $6))'
        USING p_payload->>'amount', COALESCE(p_payload->>'note', ''), p_operation_id,
          (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'debt' THEN
      EXECUTE 'SELECT to_jsonb(public.adjust_customer_debt_timed($1, $2::integer, $3, $4, $5, $6::bigint, $7::bigint, $8))'
        USING p_payload->>'name', p_payload->>'amount', p_payload->>'action', COALESCE(p_payload->>'method', 'cash'),
          p_operation_id, (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'debt_phone' THEN
      EXECUTE 'SELECT to_jsonb(public.set_debt_phone_offline($1, $2, $3::bigint, $4::bigint, $5, $6))'
        USING p_payload->>'name', COALESCE(p_payload->>'phone', ''),
          (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', ''), p_operation_id INTO v_result;
    WHEN 'stocktake' THEN
      EXECUTE 'SELECT to_jsonb(public.save_stocktake_offline($1, $2, true, $3::bigint, $4::bigint, $5, $6))'
        USING COALESCE(p_payload->'counts', '{}'::jsonb), COALESCE(p_payload->>'note', ''),
          (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', ''), p_operation_id INTO v_result;
    WHEN 'waste' THEN
      EXECUTE 'SELECT to_jsonb(public.record_waste_offline($1, $2::numeric, $3, $4, $5, $6::bigint, $7::bigint, $8))'
        USING p_payload->>'drinkId', p_payload->>'quantity', COALESCE(p_payload->>'note', ''),
          p_operation_id, COALESCE(p_payload->>'reason', ''), (p_payload->>'occurredAt')::bigint,
          (p_payload->>'syncedAt')::bigint, NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'barrel' THEN
      EXECUTE 'SELECT to_jsonb(public.manage_barrel_stock_offline($1, $2, $3::integer, $4::bigint, $5::bigint, $6, $7))'
        USING p_payload->>'drinkId', p_payload->>'action', COALESCE((p_payload->>'quantity')::integer, 0),
          (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', ''), p_operation_id INTO v_result;
    WHEN 'shift' THEN
      v_counts := COALESCE(p_payload->'counts', '{}'::jsonb);
      IF p_payload->>'action' = 'count' THEN
        v_counts := v_counts || jsonb_build_object('operation_id', p_operation_id);
      END IF;
      EXECUTE 'SELECT to_jsonb(public.record_shift_offline($1, $2, $3, $4::integer, $5::integer, $6::integer, $7, $8::bigint))'
        USING p_payload->>'action', COALESCE(p_payload->>'id', ''), v_counts,
          COALESCE((p_payload->>'cash')::integer, 0), COALESCE((p_payload->>'mpesa')::integer, 0),
          COALESCE((p_payload->>'debt')::integer, 0), p_operation_id, (p_payload->>'occurredAt')::bigint INTO v_result;
    WHEN 'shift_lock' THEN
      EXECUTE 'SELECT to_jsonb(public.shift_lock($1))' USING p_payload->>'shiftId' INTO v_result;
    WHEN 'shift_unlock' THEN
      EXECUTE 'SELECT to_jsonb(public.shift_unlock($1))' USING p_payload->>'shiftId' INTO v_result;
    WHEN 'money' THEN
      EXECUTE 'SELECT to_jsonb(public.record_money($1, $2, $3::bigint, $4, $5, $6::bigint, $7::bigint, $8, $9))'
        USING p_payload->>'category', p_payload->>'account', p_payload->>'amount',
          NULLIF(p_payload->>'counterAccount', ''), p_payload->>'note', (p_payload->>'occurredAt')::bigint,
          (p_payload->>'syncedAt')::bigint, NULLIF(p_payload->>'shiftId', ''), p_operation_id INTO v_result;
    WHEN 'money_cutover' THEN
      EXECUTE 'SELECT to_jsonb(public.set_money_cutover($1::bigint, $2::bigint, $3::bigint, $4))'
        USING p_payload->>'cutoverAt', p_payload->>'cashOpening', p_payload->>'mpesaOpening',
          COALESCE(p_payload->>'note', '') INTO v_result;
    WHEN 'product_save' THEN
      v_result := public._offline_save_drink(v_bar_id, p_payload);
    WHEN 'product_remove' THEN
      v_result := public._offline_remove_drink(v_bar_id, p_payload);
    WHEN 'new_day' THEN
      EXECUTE 'SELECT to_jsonb(public.start_new_business_day_offline($1::bigint, $2::bigint, $3))'
        USING (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          p_operation_id INTO v_result;
    ELSE
      RAISE EXCEPTION 'Unknown offline operation type';
  END CASE;

  IF v_result IS NULL THEN v_result := jsonb_build_object('ok', true); END IF;
  UPDATE public.offline_operation_receipts
    SET response = v_result, completed_at = (extract(epoch from now()) * 1000)::bigint
    WHERE bar_id = v_bar_id AND operation_id = p_operation_id;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.run_bar_operation(text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.run_bar_operation(text, text, jsonb) TO authenticated, service_role;

COMMIT;
