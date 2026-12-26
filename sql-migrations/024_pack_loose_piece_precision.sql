-- 024: Preserve exact loose-piece quantities for every pack size.
-- Pack-equivalent quantities can be repeating decimals (for example, one
-- piece in a three-piece pack). The old numeric(14,3) waste column and local
-- variables rounded those values before the pack trigger checked them.
-- Keep the stored quantity precise, but round only the resulting physical
-- pieces when updating stock. The trigger allows a tiny JSON/JS representation
-- error while still rejecting quantities that are not whole pieces.

BEGIN;

ALTER TABLE public.waste ALTER COLUMN qty TYPE numeric;

CREATE OR REPLACE FUNCTION public.record_waste(
  p_drink text, p_qty numeric, p_note text DEFAULT '', p_oid text DEFAULT '', p_reason text DEFAULT ''
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_drink public.drinks%ROWTYPE;
  v_qty numeric := greatest(0, COALESCE(p_qty, 0)); v_ml numeric(14,3);
  v_id text := gen_random_uuid()::text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_existing jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN SELECT payload INTO v_existing FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1; IF FOUND THEN RETURN jsonb_build_object('duplicate', true); END IF; END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a quantity greater than zero'; END IF;
  SELECT * INTO v_drink FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF v_drink.product_type IS DISTINCT FROM 'pack' THEN
    v_qty := round(v_qty, 3);
  END IF;
  v_ml := CASE WHEN v_drink.product_type = 'pack' THEN round(v_qty * v_drink.size)
               WHEN v_drink.keg = 1 THEN v_qty ELSE v_qty * v_drink.size END;
  IF v_drink.stock_ml + 0.001 < v_ml THEN RAISE EXCEPTION 'Not enough stock to write off for %', v_drink.name; END IF;
  INSERT INTO public.waste (id, bar_id, drink, qty, t, note, reason)
  VALUES (v_id, v_bar_id, p_drink, v_qty, v_now, left(COALESCE(p_note, ''), 120), left(COALESCE(p_reason, ''), 40));
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_ml) WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'waste', jsonb_build_object('id', v_id, 'drink', p_drink, 'qty', v_qty,
    'note', left(COALESCE(p_note, ''), 120), 'reason', left(COALESCE(p_reason, ''), 40)),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('id', v_id, 'stock_ml', greatest(0, v_drink.stock_ml - v_ml));
END;
$$;

REVOKE ALL ON FUNCTION public.record_waste(text, numeric, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_waste(text, numeric, text, text, text) TO authenticated, service_role;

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
  v_qty numeric := greatest(0, COALESCE(p_qty, 0));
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
  IF v_drink.product_type IS DISTINCT FROM 'pack' THEN
    v_qty := round(v_qty, 3);
  END IF;
  v_ml := CASE WHEN v_drink.product_type = 'pack' THEN round(v_qty * v_drink.size)
               WHEN v_drink.keg = 1 THEN v_qty ELSE v_qty * v_drink.size END;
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

CREATE OR REPLACE FUNCTION public.enforce_pack_operation_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_drink public.drinks%ROWTYPE;
  v_key text;
  v_count numeric;
  v_pieces numeric;
BEGIN
  IF TG_TABLE_NAME = 'stocktakes' THEN
    FOR v_key IN SELECT jsonb_object_keys(COALESCE(NEW.counts, '{}'::jsonb)) LOOP
      v_drink := NULL;
      SELECT * INTO v_drink FROM public.drinks WHERE id = v_key AND bar_id = NEW.bar_id;
      IF NOT FOUND OR v_drink.product_type IS DISTINCT FROM 'pack' THEN CONTINUE; END IF;
      PERFORM public.validate_pack_product(v_drink);
      v_count := COALESCE((NEW.counts ->> v_key)::numeric, 0);
      v_pieces := v_count * v_drink.size;
      IF v_count < 0 OR abs(v_pieces - round(v_pieces)) > 0.000001 THEN
        RAISE EXCEPTION 'Pack stocktake counts must be whole packs plus whole loose pieces';
      END IF;
    END LOOP;
    RETURN NEW;
  END IF;

  v_drink := NULL;
  SELECT * INTO v_drink FROM public.drinks WHERE id = NEW.drink AND bar_id = NEW.bar_id;
  IF NOT FOUND OR v_drink.product_type IS DISTINCT FROM 'pack' THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'sales' THEN
    IF NEW.reverses_id IS NOT NULL THEN RETURN NEW; END IF;
  END IF;
  PERFORM public.validate_pack_product(v_drink);

  IF TG_TABLE_NAME = 'sales' THEN
    IF NEW.qty <= 0 OR NEW.size NOT IN ('unit', 'sub') THEN
      RAISE EXCEPTION 'Choose a valid pack portion';
    END IF;
    IF NEW.size = 'unit' AND COALESCE(v_drink.full_price, 0) <= 0 THEN
      RAISE EXCEPTION 'Set a whole-pack price first';
    END IF;
    IF NEW.size = 'sub' AND (COALESCE(v_drink.shot_ml, 0) <> 1 OR COALESCE(v_drink.shot_price, 0) <= 0) THEN
      RAISE EXCEPTION 'Set a piece price first';
    END IF;
  ELSIF TG_TABLE_NAME = 'restocks' THEN
    IF NEW.qty <= 0 OR NEW.qty <> round(NEW.qty) THEN
      RAISE EXCEPTION 'Pack restocks must be whole packs';
    END IF;
  ELSIF TG_TABLE_NAME = 'waste' THEN
    v_pieces := NEW.qty * v_drink.size;
    IF v_pieces <= 0 OR abs(v_pieces - round(v_pieces)) > 0.000001 THEN
      RAISE EXCEPTION 'Pack waste must be whole packs plus whole loose pieces';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_pack_operation_trigger() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enforce_pack_operation_trigger() TO service_role;

COMMIT;
