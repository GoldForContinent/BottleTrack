--006: no sales or stock receipts without an open shift (owner or staff).
--
-- record_sale  : the caller must have their OWN open shift (shifts are
--                per-person), so every sale falls inside a shift window and
--                shift_expected_totals — which sums sales by time window —
--                stays truthful. Also drops the owner-only restriction on
--                pay = 'owner' so the bartender can record an owner take
--                (the UI has offered the option to staff since PR #9; this
--                server check was the remaining blocker).
-- record_restock: same open-shift requirement for receiving stock.
--
-- Deliberately NOT gated: stock counts (the audit tool), waste entries,
-- returns, and debt payments.
-- Signatures and grants are unchanged; safe to re-run.

CREATE OR REPLACE FUNCTION public.record_sale(
  p_drink text, p_size text, p_qty integer, p_pay text,
  p_who text DEFAULT '', p_round text DEFAULT '', p_oid text DEFAULT ''
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_role text; v_drink public.drinks%ROWTYPE; v_sub public.subscriptions%ROWTYPE;
  v_size text := COALESCE(p_size, 'full'); v_pay text := COALESCE(p_pay, 'cash');
  v_who text := left(btrim(COALESCE(p_who, '')), 60); v_qty integer := greatest(1, least(COALESCE(p_qty, 1), 100));
  v_rate integer; v_pour numeric(14,3); v_unit_cost numeric(14,6);
  v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_sale_id bigint; v_existing jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  SELECT role INTO v_role FROM public.user_roles WHERE user_id = auth.uid();
  IF v_pay NOT IN ('cash', 'mpesa', 'deni', 'owner') THEN RAISE EXCEPTION 'Choose a valid payment type'; END IF;
  IF v_pay = 'deni' AND v_who = '' THEN RAISE EXCEPTION 'Enter the customer name'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload INTO v_existing FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN RETURN jsonb_build_object('duplicate', true, 'sale_id', v_existing ->> 'sale_id', 'price', v_existing ->> 'price'); END IF;
  END IF;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = v_bar_id;
  IF NOT FOUND OR greatest(COALESCE(v_sub.current_period_end, 0), COALESCE(v_sub.trial_ends_at, 0)) + 7 * 86400000 < v_now THEN RAISE EXCEPTION 'Subscription is suspended'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.shifts
    WHERE bar_id = v_bar_id AND user_id = auth.uid()::text AND close_at IS NULL
  ) THEN RAISE EXCEPTION 'Start a shift first'; END IF;
  SELECT * INTO v_drink FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  v_rate := public.portion_price_of(v_drink, v_size);
  v_pour := public.pour_units_of(v_drink, v_size, v_qty);
  IF COALESCE(v_rate, 0) <= 0 THEN RAISE EXCEPTION 'Set a price for this portion first'; END IF;
  IF v_pour <= 0 THEN RAISE EXCEPTION 'Choose a valid portion'; END IF;
  IF v_drink.stock_ml + 0.5 < v_pour THEN RAISE EXCEPTION 'Not enough stock for %', v_drink.name; END IF;
  v_unit_cost := public.stock_unit_cost(v_drink);
  INSERT INTO public.sales (bar_id, t, drink, size, qty, price, pay, who, note, uid, staff, round, pour_ml, cost_per_unit)
  VALUES (v_bar_id, v_now, v_drink.id, v_size, v_qty, v_rate * v_qty, v_pay, v_who,
          'Sale', auth.uid()::text, COALESCE(v_name, ''), COALESCE(p_round, ''), v_pour, v_unit_cost)
  RETURNING id INTO v_sale_id;
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_pour), sold_ml = sold_ml + v_pour
  WHERE id = v_drink.id AND bar_id = v_bar_id;
  IF v_pay = 'deni' THEN
    INSERT INTO public.debts (bar_id, name, amount, first_at, last_at)
    VALUES (v_bar_id, v_who, v_rate * v_qty, v_now, v_now)
    ON CONFLICT (bar_id, name) DO UPDATE SET amount = public.debts.amount + EXCLUDED.amount,
      first_at = least(COALESCE(public.debts.first_at, EXCLUDED.first_at), EXCLUDED.first_at),
      last_at = greatest(COALESCE(public.debts.last_at, 0), EXCLUDED.last_at);
    INSERT INTO public.regs (bar_id, name, cnt) VALUES (v_bar_id, v_who, 1)
    ON CONFLICT (bar_id, name) DO UPDATE SET cnt = public.regs.cnt + 1;
    INSERT INTO public.debt_entries (bar_id, t, kind, customer_name, amount, method, sale_id, uid, staff)
    VALUES (v_bar_id, v_now, 'charge', v_who, v_rate * v_qty, 'deni', v_sale_id, auth.uid()::text, COALESCE(v_name, ''));
  END IF;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'sale', jsonb_build_object('sale_id', v_sale_id, 'drink', v_drink.id,
    'size', v_size, 'qty', v_qty, 'price', v_rate * v_qty, 'pour_ml', v_pour, 'pay', v_pay, 'who', v_who),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  UPDATE public.bar_meta SET last_sync = v_now WHERE bar_id = v_bar_id;
  RETURN jsonb_build_object('sale_id', v_sale_id, 'price', v_rate * v_qty,
    'pour_ml', v_pour, 'stock_ml', greatest(0, v_drink.stock_ml - v_pour));
END;
$$;
REVOKE ALL ON FUNCTION public.record_sale(text, text, integer, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_sale(text, text, integer, text, text, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_restock(
  p_drink text, p_qty numeric, p_note text DEFAULT '', p_oid text DEFAULT '',
  p_supplier text DEFAULT '', p_unit_cost numeric DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_drink_row public.drinks%ROWTYPE;
  v_qty numeric(14,3) := greatest(0, COALESCE(p_qty, 0)); v_ml numeric(14,3);
  v_id text := gen_random_uuid()::text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_existing jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN SELECT payload INTO v_existing FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1; IF FOUND THEN RETURN jsonb_build_object('duplicate', true); END IF; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.shifts
    WHERE bar_id = v_bar_id AND user_id = auth.uid()::text AND close_at IS NULL
  ) THEN RAISE EXCEPTION 'Start a shift first'; END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a stock quantity greater than zero'; END IF;
  SELECT * INTO v_drink_row FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  v_ml := CASE WHEN v_drink_row.keg = 1 THEN v_qty ELSE v_qty * v_drink_row.size END;
  INSERT INTO public.restocks (id, bar_id, drink, qty, t, note, supplier, unit_cost)
  VALUES (v_id, v_bar_id, p_drink, v_qty, v_now, left(COALESCE(p_note, ''), 120),
          left(COALESCE(p_supplier, ''), 60), greatest(0, p_unit_cost));
  UPDATE public.drinks SET stock_ml = stock_ml + v_ml WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'restock', jsonb_build_object('id', v_id, 'drink', p_drink, 'qty', v_qty,
    'note', left(COALESCE(p_note, ''), 120), 'supplier', left(COALESCE(p_supplier, ''), 60)),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('id', v_id, 'stock_ml', v_drink_row.stock_ml + v_ml);
END;
$$;
REVOKE ALL ON FUNCTION public.record_restock(text, numeric, text, text, text, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_restock(text, numeric, text, text, text, numeric) TO authenticated, service_role;
