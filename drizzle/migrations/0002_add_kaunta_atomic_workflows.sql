CREATE POLICY subscriptions_read_bar_member ON public.subscriptions FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));

CREATE OR REPLACE FUNCTION public.adjust_customer_debt(p_name text, p_amount integer, p_action text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_name text := left(btrim(COALESCE(p_name, '')), 60); v_amount integer := greatest(0, COALESCE(p_amount, 0)); v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_user_name text;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_user_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF v_name = '' OR v_amount <= 0 THEN RAISE EXCEPTION 'Enter a customer and amount greater than zero'; END IF;
  IF p_action = 'add' THEN
    INSERT INTO public.debts (bar_id, name, amount) VALUES (v_bar_id, v_name, v_amount) ON CONFLICT (bar_id, name) DO UPDATE SET amount = public.debts.amount + EXCLUDED.amount;
    INSERT INTO public.regs (bar_id, name, cnt) VALUES (v_bar_id, v_name, 1) ON CONFLICT (bar_id, name) DO UPDATE SET cnt = public.regs.cnt + 1;
    INSERT INTO public.sales (bar_id, t, drink, qty, price, pay, who, note, uid, staff) VALUES (v_bar_id, v_now, '_deni', 1, v_amount, 'deni', v_name, 'Add debt', auth.uid()::text, COALESCE(v_user_name, ''));
  ELSIF p_action = 'payment' THEN
    UPDATE public.debts SET amount = greatest(0, amount - v_amount) WHERE bar_id = v_bar_id AND name = v_name;
    IF NOT FOUND THEN RAISE EXCEPTION 'Customer debt was not found'; END IF;
    INSERT INTO public.sales (bar_id, t, drink, qty, price, pay, who, note, uid, staff) VALUES (v_bar_id, v_now, '_pay', 1, v_amount, 'cash', v_name, 'Debt payment', auth.uid()::text, COALESCE(v_user_name, ''));
  ELSE RAISE EXCEPTION 'Choose add or payment'; END IF;
  INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'debt_' || p_action, jsonb_build_object('name', v_name, 'amount', v_amount), auth.uid()::text, COALESCE(v_user_name, ''), v_now);
  RETURN jsonb_build_object('ok', true);
END;
$$;
REVOKE ALL ON FUNCTION public.adjust_customer_debt(text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.adjust_customer_debt(text, integer, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.save_stocktake(p_counts jsonb, p_note text DEFAULT '')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_name text; v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_row public.drinks%ROWTYPE; v_count numeric; v_ml numeric; v_take_id text := gen_random_uuid()::text; v_counted integer := 0; v_totals jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  FOR v_row IN SELECT * FROM public.drinks WHERE bar_id = v_bar_id LOOP
    IF p_counts ? v_row.id THEN
      v_count := greatest(0, COALESCE((p_counts ->> v_row.id)::numeric, 0));
      v_ml := CASE WHEN v_row.keg = 1 THEN v_count ELSE v_count * v_row.size END;
      UPDATE public.drinks SET open = v_count, stock_ml = v_ml WHERE id = v_row.id AND bar_id = v_bar_id;
      v_counted := v_counted + 1;
    END IF;
  END LOOP;
  IF v_counted = 0 THEN RAISE EXCEPTION 'Enter at least one shelf count'; END IF;
  v_totals := jsonb_build_object('items_counted', v_counted);
  INSERT INTO public.stocktakes (id, bar_id, t, by_user, by_name, note, counts, totals, created_at)
  VALUES (v_take_id, v_bar_id, v_now, auth.uid()::text, COALESCE(v_name, ''), left(COALESCE(p_note, ''), 120), COALESCE(p_counts, '{}'::jsonb), v_totals, v_now);
  INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'stocktake', jsonb_build_object('id', v_take_id, 'counts', p_counts, 'note', left(COALESCE(p_note, ''), 120)), auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('id', v_take_id, 'items_counted', v_counted, 't', v_now);
END;
$$;
REVOKE ALL ON FUNCTION public.save_stocktake(jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_stocktake(jsonb, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.register_stk_payment(p_checkout_id text, p_phone text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_sub public.subscriptions%ROWTYPE; v_id text := gen_random_uuid()::text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
BEGIN
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Only the bar owner can pay'; END IF;
  IF COALESCE(p_checkout_id, '') = '' THEN RAISE EXCEPTION 'M-Pesa did not return a checkout reference'; END IF;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = v_bar_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Subscription not found'; END IF;
  INSERT INTO public.payments (id, bar_id, amount, checkout_id, phone, status, verified_by, created_at)
  VALUES (v_id, v_bar_id, round(v_sub.price_cents::numeric / 100)::integer, p_checkout_id, p_phone, 'pending', 'stk', v_now)
  ON CONFLICT (checkout_id) WHERE checkout_id IS NOT NULL DO NOTHING;
  RETURN jsonb_build_object('ok', true, 'payment_id', v_id, 'amount', round(v_sub.price_cents::numeric / 100)::integer);
END;
$$;
REVOKE ALL ON FUNCTION public.register_stk_payment(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.register_stk_payment(text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.apply_mpesa_callback(p_checkout_id text, p_result_code integer, p_receipt text, p_amount integer, p_phone text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_payment public.payments%ROWTYPE; v_sub public.subscriptions%ROWTYPE; v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_start bigint; v_end bigint;
BEGIN
  SELECT * INTO v_payment FROM public.payments WHERE checkout_id = p_checkout_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Pending payment not found'); END IF;
  IF v_payment.status = 'paid' THEN RETURN jsonb_build_object('ok', true, 'already', true); END IF;
  IF COALESCE(p_result_code, -1) <> 0 THEN
    UPDATE public.payments SET status = 'failed' WHERE id = v_payment.id;
    RETURN jsonb_build_object('ok', true, 'status', 'failed');
  END IF;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = v_payment.bar_id FOR UPDATE;
  IF NOT FOUND OR round(v_sub.price_cents::numeric / 100)::integer <> COALESCE(p_amount, 0) OR v_payment.amount <> COALESCE(p_amount, 0) OR COALESCE(p_receipt, '') = '' THEN
    UPDATE public.payments SET status = 'failed' WHERE id = v_payment.id;
    RETURN jsonb_build_object('ok', false, 'error', 'Payment amount or receipt did not match');
  END IF;
  IF EXISTS (SELECT 1 FROM public.payments WHERE mpesa_ref = p_receipt AND id <> v_payment.id) THEN RETURN jsonb_build_object('ok', false, 'error', 'Receipt already used'); END IF;
  v_start := greatest(v_now, COALESCE(v_sub.current_period_end, 0)); v_end := v_start + 30 * 86400000;
  UPDATE public.payments SET status = 'paid', mpesa_ref = p_receipt, phone = COALESCE(p_phone, phone), verified_by = 'webhook', period_start = v_start, period_end = v_end WHERE id = v_payment.id;
  UPDATE public.subscriptions SET current_period_end = v_end, status = 'active', updated_at = v_now WHERE bar_id = v_payment.bar_id;
  RETURN jsonb_build_object('ok', true, 'period_end', v_end);
END;
$$;
REVOKE ALL ON FUNCTION public.apply_mpesa_callback(text, integer, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_mpesa_callback(text, integer, text, integer, text) TO service_role;