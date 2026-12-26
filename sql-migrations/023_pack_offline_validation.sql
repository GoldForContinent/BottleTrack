-- 023: Harden pack product writes used by offline receipt replay.
-- 022 is already applied in the live project; this additive follow-up keeps
-- online and queued product saves subject to the same whole-number rules.
-- It also initializes the first online stocktake window to zero so its sale
-- ledger and pack COGS/profit are not silently discarded.

BEGIN;

CREATE OR REPLACE FUNCTION public.save_stocktake(
  p_counts jsonb, p_note text DEFAULT '', p_set_shelf boolean DEFAULT true
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_row public.drinks%ROWTYPE; v_count numeric; v_base numeric; v_rest numeric; v_waste numeric;
  v_owner_ml numeric; v_owner_units numeric; v_consumed numeric; v_rates numeric[];
  v_min_rate numeric; v_max_rate numeric; v_band_min integer := 0; v_band_max integer := 0;
  v_ledger integer := 0; v_cogs numeric; v_profit_min integer := 0; v_profit_max integer := 0;
  v_total_min integer := 0; v_total_max integer := 0; v_total_ledger integer := 0;
  v_total_consumed numeric(14,3) := 0; v_total_cogs integer := 0;
  v_prev_counts jsonb := '{}'::jsonb; v_since bigint := 0;
  v_take_id text := gen_random_uuid()::text; v_counted integer := 0; v_costed integer := 0;
  v_totals jsonb; v_variance_ok boolean := true;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  IF COALESCE(p_counts, '{}'::jsonb) = '{}'::jsonb THEN RAISE EXCEPTION 'Enter at least one shelf count'; END IF;
  SELECT max(t) INTO v_since FROM public.stocktakes WHERE bar_id = v_bar_id AND t < v_now;
  v_since := COALESCE(v_since, 0);
  SELECT counts INTO v_prev_counts FROM public.stocktakes WHERE bar_id = v_bar_id ORDER BY t DESC LIMIT 1;

  FOR v_row IN SELECT * FROM public.drinks WHERE bar_id = v_bar_id ORDER BY name LOOP
    IF p_counts ? v_row.id THEN
      v_count := greatest(0, COALESCE((p_counts ->> v_row.id)::numeric, 0));
      v_base := CASE WHEN v_prev_counts ? v_row.id
                     THEN greatest(0, COALESCE((v_prev_counts ->> v_row.id)::numeric, 0))
                     ELSE v_row.open END;
      SELECT COALESCE(sum(qty), 0) INTO v_rest FROM public.restocks
      WHERE bar_id = v_bar_id AND drink = v_row.id AND t > v_since;
      SELECT COALESCE(sum(qty), 0) INTO v_waste FROM public.waste
      WHERE bar_id = v_bar_id AND drink = v_row.id AND t > v_since;
      SELECT COALESCE(sum(CASE WHEN s.price >= 0 THEN 1 ELSE -1 END *
        CASE WHEN s.pour_ml <> 0 THEN abs(s.pour_ml) ELSE public.pour_units_of(v_row, s.size, s.qty) END), 0)
      INTO v_owner_ml FROM public.sales s
      WHERE s.bar_id = v_bar_id AND s.drink = v_row.id AND s.pay = 'owner' AND s.t > v_since;
      v_owner_units := CASE WHEN v_row.keg = 1 THEN v_owner_ml
                            ELSE v_owner_ml / greatest(0.001, v_row.size) END;
      v_consumed := greatest(0, v_base + v_rest - v_waste - v_owner_units - v_count);
      v_rates := public.drink_unit_rates(v_row);
      v_band_min := 0; v_band_max := 0;
      IF array_length(v_rates, 1) > 0 THEN
        SELECT min(r), max(r) INTO v_min_rate, v_max_rate FROM unnest(v_rates) AS r;
        v_band_min := round(v_consumed * v_min_rate)::integer;
        v_band_max := round(v_consumed * v_max_rate)::integer;
      END IF;
      SELECT COALESCE(sum(s.price), 0) INTO v_ledger FROM public.sales s
      WHERE s.bar_id = v_bar_id AND s.drink = v_row.id AND s.pay <> 'owner' AND s.t > v_since;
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
      v_band_min := 0; v_band_max := 0; v_ledger := 0;
      v_counted := v_counted + 1;
    END IF;
  END LOOP;
  IF v_counted = 0 THEN RAISE EXCEPTION 'Enter at least one shelf count'; END IF;
  v_totals := jsonb_build_object(
    'items_counted', v_counted,
    'costed_drinks', v_costed,
    'variance_ok', v_variance_ok,
    'profit_min', v_profit_min,
    'profit_max', v_profit_max,
    'since', v_since,
    'lines', COALESCE(v_totals, '[]'::jsonb));
  INSERT INTO public.stocktakes (id, bar_id, t, by_user, by_name, note, counts, totals, created_at,
    set_shelf, expected_min, expected_max, ledger, consumed_units, cogs, profit_min, profit_max)
  VALUES (v_take_id, v_bar_id, v_now, auth.uid()::text, COALESCE(v_name, ''),
    left(COALESCE(p_note, ''), 120), COALESCE(p_counts, '{}'::jsonb), v_totals, v_now,
    COALESCE(p_set_shelf, true), v_total_min, v_total_max, v_total_ledger,
    v_total_consumed, v_total_cogs, v_profit_min, v_profit_max);
  INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at)
  VALUES (v_bar_id, 'stocktake', jsonb_build_object('id', v_take_id, 'counts', p_counts,
    'note', left(COALESCE(p_note, ''), 120), 'variance_ok', v_variance_ok),
    auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('id', v_take_id, 'items_counted', v_counted, 't', v_now,
    'variance_ok', v_variance_ok, 'expected_min', v_total_min, 'expected_max', v_total_max,
    'ledger', v_total_ledger, 'consumed_units', v_total_consumed,
    'cogs', v_total_cogs, 'profit_min', v_profit_min, 'profit_max', v_profit_max,
    'lines', v_totals -> 'lines');
END;
$$;

REVOKE ALL ON FUNCTION public.save_stocktake(jsonb, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_stocktake(jsonb, text, boolean) TO authenticated, service_role;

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
  v_size numeric := (p_payload->>'size')::numeric;
  v_keg integer := CASE WHEN v_category = 'keg' THEN 1 ELSE 0 END;
  v_goods integer := CASE WHEN v_category IN ('goods', 'pack') THEN 1 ELSE 0 END;
  v_divisible integer := CASE WHEN COALESCE((p_payload->>'divisible')::boolean, true) THEN 1 ELSE 0 END;
  v_apply_stock boolean := v_id IS NULL OR COALESCE((p_payload->>'updateStock')::boolean, false);
  v_initial numeric := COALESCE((p_payload->>'initialStock')::numeric, 0);
  v_initial_pieces numeric := COALESCE((p_payload->>'initialPieces')::numeric, 0);
  v_barrels integer := COALESCE((p_payload->>'barrels')::integer, 0);
  v_product_type text;
  v_sell_single boolean;
  v_sell_pack boolean;
  v_full_price integer;
  v_shot_ml numeric(12,3);
  v_shot_price integer;
  v_full_price_input numeric := COALESCE((p_payload->>'fullPrice')::numeric, 0);
  v_shot_ml_input numeric := COALESCE((p_payload->>'shotMl')::numeric, 0);
  v_shot_price_input numeric := COALESCE((p_payload->>'shotPrice')::numeric, 0);
  v_existing boolean := false;
  v_row public.drinks%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  IF NOT public.is_bar_owner(p_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Product name is required'; END IF;
  IF v_category NOT IN ('bottle', 'goods', 'keg', 'pack') THEN RAISE EXCEPTION 'Choose a valid product category'; END IF;
  IF v_size <= 0 OR v_size > 100000 THEN RAISE EXCEPTION 'Enter a valid product size'; END IF;
  IF v_initial < 0 OR v_barrels < 0 THEN RAISE EXCEPTION 'Stock cannot be negative'; END IF;

  v_product_type := CASE WHEN v_category = 'pack' THEN 'pack'
    WHEN v_category = 'goods' THEN NULL ELSE v_category END;
  v_sell_single := CASE WHEN v_category = 'pack' THEN COALESCE(
    (p_payload->>'sellSingle')::boolean,
    COALESCE((p_payload->>'shotMl')::numeric, 0) > 0 AND COALESCE((p_payload->>'shotPrice')::integer, 0) > 0
  ) ELSE false END;
  v_sell_pack := CASE WHEN v_category = 'pack' THEN COALESCE(
    (p_payload->>'sellPack')::boolean, COALESCE((p_payload->>'fullPrice')::integer, 0) > 0
  ) ELSE false END;
  IF v_category = 'pack' THEN
    IF v_size IS NULL OR v_size <= 0 OR v_size > 100000 OR v_size <> round(v_size) THEN
      RAISE EXCEPTION 'Pieces inside must be a positive whole number';
    END IF;
    IF v_initial IS NULL OR v_initial < 0 OR v_initial > 1000000 OR v_initial <> round(v_initial)
       OR v_initial_pieces IS NULL OR v_initial_pieces < 0 OR v_initial_pieces > 1000000
       OR v_initial_pieces <> round(v_initial_pieces) THEN
      RAISE EXCEPTION 'Pack stock must use whole packs and whole loose pieces';
    END IF;
    IF v_full_price_input <> round(v_full_price_input)
       OR v_shot_price_input <> round(v_shot_price_input)
       OR (v_sell_single AND v_shot_ml_input <> round(v_shot_ml_input)) THEN
      RAISE EXCEPTION 'Pack prices and piece consumption must be whole numbers';
    END IF;
    IF btrim(COALESCE(p_payload->>'unit', '')) = '' THEN
      RAISE EXCEPTION 'Enter a packet or box name';
    END IF;
    IF (p_payload ? 'sellSingle') AND (p_payload ? 'sellPack')
       AND NOT v_sell_single AND NOT v_sell_pack THEN
      RAISE EXCEPTION 'Choose Single pieces or Whole pack';
    END IF;
    IF v_sell_single AND (
      COALESCE((p_payload->>'shotMl')::numeric, 0) <> 1
      OR COALESCE((p_payload->>'shotPrice')::integer, 0) <= 0
      OR btrim(COALESCE(p_payload->>'subUnit', '')) = ''
    ) THEN
      RAISE EXCEPTION 'Single-piece selling needs one piece, a piece name, and a positive price';
    END IF;
    IF v_sell_pack AND COALESCE((p_payload->>'fullPrice')::integer, 0) <= 0 THEN
      RAISE EXCEPTION 'Enter a positive whole-pack price';
    END IF;
    IF v_initial_pieces < 0 OR v_initial_pieces >= v_size THEN
      RAISE EXCEPTION 'Loose pieces must be fewer than the pieces inside a pack';
    END IF;
  END IF;
  v_full_price := CASE WHEN v_category = 'pack' AND NOT v_sell_pack THEN 0
    ELSE COALESCE((p_payload->>'fullPrice')::integer, 0) END;
  v_shot_ml := CASE WHEN v_category = 'pack' THEN CASE WHEN v_sell_single THEN 1 ELSE 0 END
    ELSE COALESCE((p_payload->>'shotMl')::numeric, 0) END;
  v_shot_price := CASE WHEN v_category = 'pack' AND NOT v_sell_single THEN 0
    ELSE COALESCE((p_payload->>'shotPrice')::integer, 0) END;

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
      barrel_ml, stock_ml, open, barrels, product_type
    ) VALUES (
      v_id, p_bar_id, v_name, COALESCE((p_payload->>'cost')::numeric, 0), v_size,
      v_full_price,
      COALESCE((p_payload->>'halfPrice')::integer, 0),
      COALESCE((p_payload->>'quarterPrice')::integer, 0),
      v_shot_ml,
      v_shot_price,
      left(COALESCE(p_payload->>'unit', ''), 24),
      left(COALESCE(p_payload->>'subUnit', ''), 24),
      CASE WHEN v_category = 'keg' THEN COALESCE(p_payload->'cups', '[]'::jsonb) ELSE '[]'::jsonb END,
      v_keg, v_goods, v_divisible,
      CASE WHEN v_category = 'keg' THEN greatest(1, round(v_size)::integer) ELSE 50000 END,
      CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size WHEN v_category = 'pack' THEN v_initial * v_size + v_initial_pieces ELSE v_initial * v_size END,
      CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size WHEN v_category = 'pack' THEN v_initial + v_initial_pieces / v_size ELSE v_initial END,
      CASE WHEN v_category = 'keg' THEN v_barrels ELSE 0 END, v_product_type
    ) RETURNING * INTO v_row;
  ELSE
    UPDATE public.drinks SET
      name = v_name,
      cost = COALESCE((p_payload->>'cost')::numeric, 0),
      size = v_size,
      full_price = v_full_price,
      half_price = COALESCE((p_payload->>'halfPrice')::integer, 0),
      quarter_price = COALESCE((p_payload->>'quarterPrice')::integer, 0),
      shot_ml = v_shot_ml,
      shot_price = v_shot_price,
      unit = left(COALESCE(p_payload->>'unit', ''), 24),
      sub_unit = left(COALESCE(p_payload->>'subUnit', ''), 24),
      cups = CASE WHEN v_category = 'keg' THEN COALESCE(p_payload->'cups', '[]'::jsonb) ELSE '[]'::jsonb END,
      keg = v_keg,
      goods = v_goods,
      product_type = v_product_type,
      divisible = v_divisible,
      barrel_ml = CASE WHEN v_category = 'keg' THEN greatest(1, round(v_size)::integer) ELSE 50000 END,
      stock_ml = CASE WHEN v_apply_stock THEN
        CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size WHEN v_category = 'pack' THEN v_initial * v_size + v_initial_pieces ELSE v_initial * v_size END
        ELSE stock_ml END,
      open = CASE WHEN v_apply_stock THEN
        CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size WHEN v_category = 'pack' THEN v_initial + v_initial_pieces / v_size ELSE v_initial END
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

COMMIT;
