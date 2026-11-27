CREATE OR REPLACE FUNCTION public.manage_barrel_stock(p_drink_id text, p_action text, p_quantity integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_row public.drinks%ROWTYPE; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_target integer; v_delta integer; v_waste numeric(14,3); v_new_stock numeric(14,3); v_id text := gen_random_uuid()::text;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  SELECT * INTO v_row FROM public.drinks WHERE id = p_drink_id AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND OR v_row.keg <> 1 THEN RAISE EXCEPTION 'Keg product not found'; END IF;
  IF p_action = 'add' THEN
    IF COALESCE(p_quantity, 0) <= 0 THEN RAISE EXCEPTION 'Enter sealed barrels received'; END IF;
    v_target := v_row.barrels + p_quantity;
    v_new_stock := v_row.stock_ml + p_quantity * v_row.barrel_ml;
    INSERT INTO public.restocks (id, bar_id, drink, qty, t) VALUES (v_id, v_bar_id, p_drink_id, p_quantity * v_row.barrel_ml, v_now);
    UPDATE public.drinks SET barrels = v_target, stock_ml = v_new_stock WHERE id = p_drink_id AND bar_id = v_bar_id;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'restock_barrels', jsonb_build_object('drink', p_drink_id, 'qty', p_quantity, 'barrel_ml', v_row.barrel_ml), auth.uid()::text, COALESCE(v_name, ''), v_now);
  ELSIF p_action = 'set' THEN
    v_target := greatest(0, COALESCE(p_quantity, 0));
    v_delta := v_target - v_row.barrels;
    v_new_stock := greatest(0, v_row.stock_ml + v_delta * v_row.barrel_ml);
    IF v_delta > 0 THEN
      INSERT INTO public.restocks (id, bar_id, drink, qty, t) VALUES (v_id, v_bar_id, p_drink_id, v_delta * v_row.barrel_ml, v_now);
    ELSIF v_delta < 0 THEN
      INSERT INTO public.waste (id, bar_id, drink, qty, t) VALUES (v_id, v_bar_id, p_drink_id, abs(v_delta) * v_row.barrel_ml, v_now);
    END IF;
    UPDATE public.drinks SET barrels = v_target, stock_ml = v_new_stock WHERE id = p_drink_id AND bar_id = v_bar_id;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'set_barrels', jsonb_build_object('drink', p_drink_id, 'barrels', v_target), auth.uid()::text, COALESCE(v_name, ''), v_now);
  ELSIF p_action = 'tap' THEN
    IF v_row.barrels <= 0 THEN RAISE EXCEPTION 'No sealed barrel is in reserve'; END IF;
    v_waste := greatest(0, v_row.stock_ml - v_row.barrels * v_row.barrel_ml);
    IF v_waste > 0 THEN INSERT INTO public.waste (id, bar_id, drink, qty, t) VALUES (v_id, v_bar_id, p_drink_id, v_waste, v_now); END IF;
    v_target := v_row.barrels - 1;
    v_new_stock := v_target * v_row.barrel_ml + v_row.barrel_ml;
    UPDATE public.drinks SET barrels = v_target, stock_ml = v_new_stock WHERE id = p_drink_id AND bar_id = v_bar_id;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'tap_barrel', jsonb_build_object('drink', p_drink_id, 'waste_ml', v_waste, 'barrel_ml', v_row.barrel_ml), auth.uid()::text, COALESCE(v_name, ''), v_now);
  ELSE RAISE EXCEPTION 'Choose add, set, or tap'; END IF;
  RETURN jsonb_build_object('barrels', v_target, 'stock_ml', v_new_stock);
END;
$$;
REVOKE ALL ON FUNCTION public.manage_barrel_stock(text, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.manage_barrel_stock(text, text, integer) TO authenticated, service_role;