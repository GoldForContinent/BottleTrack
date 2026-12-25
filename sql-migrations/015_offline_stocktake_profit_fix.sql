-- Correct the stocktake receipt totals after the initial offline migration apply.
-- The per-drink profit accumulators must be used in the stocktake JSON totals;
-- the expected-value totals remain v_total_min/v_total_max.

BEGIN;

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

COMMIT;
