CREATE OR REPLACE FUNCTION public.regenerate_bar_join_code()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_code text;
BEGIN
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  LOOP
    v_code := lpad(floor(random() * 1000000)::integer::text, 6, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.bars WHERE join_code = v_code AND id <> v_bar_id);
  END LOOP;
  UPDATE public.bars SET join_code = v_code, staff_failed_attempts = 0, staff_locked_until = NULL WHERE id = v_bar_id;
  RETURN jsonb_build_object('join_code', v_code);
END;
$$;
REVOKE ALL ON FUNCTION public.regenerate_bar_join_code() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.regenerate_bar_join_code() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.start_new_business_day()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_name text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  UPDATE public.drinks SET sold_ml = 0 WHERE bar_id = v_bar_id;
  UPDATE public.bar_meta SET open = v_now, last_sync = v_now WHERE bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at)
  VALUES (v_bar_id, 'new_day', '{}'::jsonb, auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('ok', true, 'started_at', v_now);
END;
$$;
REVOKE ALL ON FUNCTION public.start_new_business_day() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.start_new_business_day() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_waste(p_drink text, p_qty numeric, p_note text DEFAULT '', p_oid text DEFAULT '')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_name text; v_drink public.drinks%ROWTYPE; v_qty numeric(14,3) := greatest(0, COALESCE(p_qty, 0)); v_ml numeric(14,3); v_id text := gen_random_uuid()::text; v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_existing jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN SELECT payload INTO v_existing FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1; IF FOUND THEN RETURN jsonb_build_object('duplicate', true); END IF; END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a quantity greater than zero'; END IF;
  SELECT * INTO v_drink FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  v_ml := CASE WHEN v_drink.keg = 1 THEN v_qty ELSE v_qty * v_drink.size END;
  INSERT INTO public.waste (id, bar_id, drink, qty, t) VALUES (v_id, v_bar_id, p_drink, v_qty, v_now);
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_ml) WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'waste', jsonb_build_object('id', v_id, 'drink', p_drink, 'qty', v_qty, 'note', left(COALESCE(p_note, ''), 120)), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('id', v_id, 'stock_ml', greatest(0, v_drink.stock_ml - v_ml));
END;
$$;
REVOKE ALL ON FUNCTION public.record_waste(text, numeric, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_waste(text, numeric, text, text) TO authenticated, service_role;