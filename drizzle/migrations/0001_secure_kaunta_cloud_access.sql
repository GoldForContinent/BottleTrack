CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$ SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = _role) $$;
REVOKE ALL ON FUNCTION public.has_role(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$ SELECT public.has_role(auth.uid(), 'admin') $$;
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.can_access_bar(_bar_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT public.is_admin() OR EXISTS (
    SELECT 1 FROM public.profiles p JOIN public.user_roles r ON r.user_id = p.id
    WHERE p.id = auth.uid() AND p.bar_id = _bar_id AND r.role IN ('owner', 'staff')
  )
$$;
REVOKE ALL ON FUNCTION public.can_access_bar(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_access_bar(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_bar_owner(_bar_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT public.is_admin() OR EXISTS (
    SELECT 1 FROM public.profiles p JOIN public.user_roles r ON r.user_id = p.id
    WHERE p.id = auth.uid() AND p.bar_id = _bar_id AND r.role = 'owner'
  )
$$;
REVOKE ALL ON FUNCTION public.is_bar_owner(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_bar_owner(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.profiles (id, email, full_name, phone)
  VALUES (NEW.id, COALESCE(NEW.email, ''), COALESCE(NEW.raw_user_meta_data ->> 'full_name', NEW.raw_user_meta_data ->> 'name', ''), COALESCE(NEW.phone, NEW.raw_user_meta_data ->> 'phone', ''))
  ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.handle_new_auth_user() FROM PUBLIC;
CREATE TRIGGER on_auth_user_created_profile AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_auth_user();

CREATE OR REPLACE FUNCTION public.create_bar_account(p_name text, p_plan text DEFAULT 'small', p_pay_mode text DEFAULT 'manual')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid(); v_name text := left(btrim(COALESCE(p_name, '')), 60);
  v_plan text := CASE WHEN p_plan = 'club' THEN 'club' ELSE 'small' END;
  v_mode text := CASE WHEN p_pay_mode = 'stk' THEN 'stk' ELSE 'manual' END;
  v_bar_id text := gen_random_uuid()::text; v_slug text; v_code text;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Enter the bar name'; END IF;
  IF EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = v_user) THEN RAISE EXCEPTION 'This account already has a bar role'; END IF;
  v_slug := regexp_replace(lower(regexp_replace(v_name, '[^a-zA-Z0-9]+', '-', 'g')), '(^-+|-+$)', '', 'g');
  IF v_slug = '' THEN v_slug := 'bar'; END IF;
  v_slug := left(v_slug, 36) || '-' || left(replace(v_bar_id, '-', ''), 6);
  LOOP
    v_code := lpad(floor(random() * 1000000)::integer::text, 6, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.bars WHERE join_code = v_code);
  END LOOP;
  INSERT INTO public.bars (id, name, slug, join_code, owner_id, created_at) VALUES (v_bar_id, v_name, v_slug, v_code, v_user, v_now);
  UPDATE public.profiles SET full_name = COALESCE(NULLIF(full_name, ''), v_name), bar_id = v_bar_id, updated_at = v_now WHERE id = v_user;
  INSERT INTO public.user_roles (user_id, role) VALUES (v_user, 'owner');
  INSERT INTO public.subscriptions (bar_id, status, trial_ends_at, price_cents, plan, pay_mode, updated_at)
  VALUES (v_bar_id, 'trial', v_now + 7 * 86400000, CASE WHEN v_plan = 'club' THEN 199900 ELSE 99900 END, v_plan, v_mode, v_now);
  INSERT INTO public.bar_meta (bar_id, open, last_sync) VALUES (v_bar_id, v_now, v_now);
  RETURN jsonb_build_object('bar_id', v_bar_id, 'bar_name', v_name, 'join_code', v_code, 'role', 'owner');
END;
$$;
REVOKE ALL ON FUNCTION public.create_bar_account(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_bar_account(text, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.claim_staff_account(p_join_code text, p_name text, p_phone text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid(); v_bar public.bars%ROWTYPE; v_profile public.profiles%ROWTYPE;
  v_phone text := right(regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g'), 9);
  v_name text := left(btrim(COALESCE(p_name, '')), 60);
  v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_attempts integer; v_roster public.staff_roster%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_user FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Account profile not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = v_user) THEN RAISE EXCEPTION 'This account already belongs to a bar'; END IF;
  IF v_profile.staff_claim_locked_until IS NOT NULL AND v_now < v_profile.staff_claim_locked_until THEN RETURN jsonb_build_object('error', 'Too many attempts. Try again later.'); END IF;
  IF v_phone = '' OR length(v_phone) < 7 THEN RAISE EXCEPTION 'Enter a valid phone number'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Enter your name'; END IF;
  SELECT * INTO v_bar FROM public.bars WHERE join_code = btrim(COALESCE(p_join_code, ''));
  IF NOT FOUND THEN
    v_attempts := v_profile.staff_claim_attempts + 1;
    UPDATE public.profiles SET staff_claim_attempts = v_attempts, staff_claim_locked_until = CASE WHEN v_attempts >= 5 THEN v_now + 15 * 60000 ELSE NULL END WHERE id = v_user;
    RETURN jsonb_build_object('error', CASE WHEN v_attempts >= 5 THEN 'Too many attempts. Try again in 15 minutes.' ELSE 'That join code is not valid.' END);
  END IF;
  IF v_bar.staff_locked_until IS NOT NULL AND v_now < v_bar.staff_locked_until THEN RETURN jsonb_build_object('error', 'Staff access for this bar is temporarily locked.'); END IF;
  SELECT * INTO v_roster FROM public.staff_roster WHERE bar_id = v_bar.id AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = v_phone LIMIT 1 FOR UPDATE;
  IF FOUND AND v_roster.auth_user_id IS NOT NULL AND v_roster.auth_user_id <> v_user THEN RAISE EXCEPTION 'That phone is already linked to another staff account'; END IF;
  IF FOUND THEN UPDATE public.staff_roster SET auth_user_id = v_user, full_name = v_name, phone = v_phone WHERE id = v_roster.id;
  ELSE INSERT INTO public.staff_roster (bar_id, auth_user_id, full_name, phone) VALUES (v_bar.id, v_user, v_name, v_phone); END IF;
  UPDATE public.profiles SET full_name = v_name, phone = v_phone, bar_id = v_bar.id, staff_claim_attempts = 0, staff_claim_locked_until = NULL, updated_at = v_now WHERE id = v_user;
  INSERT INTO public.user_roles (user_id, role) VALUES (v_user, 'staff');
  UPDATE public.bars SET staff_failed_attempts = 0, staff_locked_until = NULL WHERE id = v_bar.id;
  RETURN jsonb_build_object('bar_id', v_bar.id, 'bar_name', v_bar.name, 'role', 'staff');
END;
$$;
REVOKE ALL ON FUNCTION public.claim_staff_account(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_staff_account(text, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.claim_legacy_account()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid(); v_email text; v_confirmed timestamptz; v_count integer;
  v_legacy public.legacy_users%ROWTYPE; v_bar_id text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  SELECT email, email_confirmed_at INTO v_email, v_confirmed FROM auth.users WHERE id = v_user;
  IF v_email IS NULL OR v_confirmed IS NULL THEN RAISE EXCEPTION 'Verify your email before claiming an existing account'; END IF;
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = v_user AND source_user_id IS NOT NULL) THEN RETURN jsonb_build_object('matched', true, 'already_claimed', true); END IF;
  SELECT count(*) INTO v_count FROM public.legacy_users WHERE lower(email) = lower(v_email) AND claimed_user_id IS NULL;
  IF v_count = 0 THEN RETURN jsonb_build_object('matched', false); END IF;
  IF v_count > 1 THEN RAISE EXCEPTION 'More than one old account uses this email; an administrator must resolve it'; END IF;
  SELECT * INTO v_legacy FROM public.legacy_users WHERE lower(email) = lower(v_email) AND claimed_user_id IS NULL LIMIT 1 FOR UPDATE;
  IF v_legacy.source_role IN ('owner', 'staff') THEN
    IF v_legacy.source_bar_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.bars WHERE id = v_legacy.source_bar_id) THEN RAISE EXCEPTION 'The original bar record is not available'; END IF;
    v_bar_id := v_legacy.source_bar_id;
  END IF;
  UPDATE public.profiles SET source_user_id = v_legacy.source_user_id, full_name = COALESCE(NULLIF(v_legacy.full_name, ''), full_name), phone = COALESCE(NULLIF(v_legacy.phone, ''), phone), bar_id = v_bar_id, updated_at = v_now WHERE id = v_user;
  INSERT INTO public.user_roles (user_id, role) VALUES (v_user, v_legacy.source_role);
  IF v_legacy.source_role = 'owner' THEN
    UPDATE public.bars SET owner_id = v_user, owner_source_user_id = v_legacy.source_user_id WHERE id = v_bar_id AND (owner_id IS NULL OR owner_id = v_user);
  ELSIF v_legacy.source_role = 'staff' THEN
    UPDATE public.staff_roster SET auth_user_id = v_user WHERE source_user_id = v_legacy.source_user_id AND bar_id = v_bar_id;
  END IF;
  UPDATE public.legacy_users SET claimed_user_id = v_user, claimed_at = v_now WHERE source_user_id = v_legacy.source_user_id;
  RETURN jsonb_build_object('matched', true, 'role', v_legacy.source_role, 'bar_id', v_bar_id);
END;
$$;
REVOKE ALL ON FUNCTION public.claim_legacy_account() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_legacy_account() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.update_account_profile(p_name text, p_phone text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_user uuid := auth.uid(); v_phone text := right(regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g'), 9); v_name text := left(btrim(COALESCE(p_name, '')), 60);
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Enter your name'; END IF;
  UPDATE public.profiles SET full_name = v_name, phone = v_phone, updated_at = (extract(epoch from now()) * 1000)::bigint WHERE id = v_user;
  RETURN jsonb_build_object('ok', true);
END;
$$;
REVOKE ALL ON FUNCTION public.update_account_profile(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_account_profile(text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.change_subscription_plan(p_plan text, p_pay_mode text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_plan text := CASE WHEN p_plan = 'club' THEN 'club' ELSE 'small' END; v_mode text := CASE WHEN p_pay_mode = 'stk' THEN 'stk' ELSE 'manual' END; v_price integer;
BEGIN
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  v_price := CASE WHEN v_plan = 'club' THEN 199900 ELSE 99900 END;
  UPDATE public.subscriptions SET plan = v_plan, pay_mode = v_mode, price_cents = v_price, updated_at = (extract(epoch from now()) * 1000)::bigint WHERE bar_id = v_bar_id;
  RETURN jsonb_build_object('plan', v_plan, 'pay_mode', v_mode, 'price_cents', v_price);
END;
$$;
REVOKE ALL ON FUNCTION public.change_subscription_plan(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.change_subscription_plan(text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_sale(p_drink text, p_size text, p_qty integer, p_pay text, p_who text DEFAULT '', p_round text DEFAULT '', p_oid text DEFAULT '')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_role text; v_drink public.drinks%ROWTYPE; v_sub public.subscriptions%ROWTYPE;
  v_size text := COALESCE(p_size, 'full'); v_pay text := COALESCE(p_pay, 'cash');
  v_who text := left(btrim(COALESCE(p_who, '')), 60); v_qty integer := greatest(1, least(COALESCE(p_qty, 1), 100));
  v_rate integer; v_pour numeric(14,3) := 0; v_idx integer; v_cup jsonb;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_sale_id bigint; v_existing jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  SELECT role INTO v_role FROM public.user_roles WHERE user_id = auth.uid();
  IF v_pay NOT IN ('cash', 'mpesa', 'deni', 'owner') THEN RAISE EXCEPTION 'Choose a valid payment type'; END IF;
  IF v_pay = 'owner' AND v_role <> 'owner' THEN RAISE EXCEPTION 'Only the owner can record an owner take'; END IF;
  IF v_pay = 'deni' AND v_who = '' THEN RAISE EXCEPTION 'Enter the customer name'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload INTO v_existing FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN RETURN jsonb_build_object('duplicate', true, 'sale_id', v_existing ->> 'sale_id', 'price', v_existing ->> 'price'); END IF;
  END IF;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = v_bar_id;
  IF NOT FOUND OR greatest(COALESCE(v_sub.current_period_end, 0), COALESCE(v_sub.trial_ends_at, 0)) + 7 * 86400000 < v_now THEN RAISE EXCEPTION 'Subscription is suspended'; END IF;
  SELECT * INTO v_drink FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF v_drink.keg = 1 THEN
    IF v_size !~ '^cup[0-9]+$' THEN RAISE EXCEPTION 'Choose a cup size'; END IF;
    v_idx := substring(v_size from 4)::integer; v_cup := v_drink.cups -> v_idx;
    IF v_cup IS NULL THEN RAISE EXCEPTION 'Cup size not found'; END IF;
    v_rate := COALESCE((v_cup ->> 'price')::integer, 0); v_pour := COALESCE((v_cup ->> 'ml')::numeric, 0) * v_qty;
  ELSIF v_drink.goods = 1 THEN
    IF v_size = 'unit' THEN v_rate := v_drink.full_price; v_pour := v_drink.size * v_qty;
    ELSIF v_size = 'sub' AND v_drink.shot_ml > 0 THEN v_rate := v_drink.shot_price; v_pour := v_drink.shot_ml * v_qty;
    ELSE RAISE EXCEPTION 'Choose a valid item size'; END IF;
  ELSIF v_size = 'full' THEN v_rate := v_drink.full_price; v_pour := v_drink.size * v_qty;
  ELSIF v_size = 'half' AND v_drink.divisible = 1 THEN v_rate := v_drink.half_price; v_pour := v_drink.size * 0.5 * v_qty;
  ELSIF v_size = 'quarter' AND v_drink.divisible = 1 THEN v_rate := v_drink.quarter_price; v_pour := v_drink.size * 0.25 * v_qty;
  ELSIF v_size = 'shot' AND v_drink.shot_ml > 0 THEN v_rate := v_drink.shot_price; v_pour := v_drink.shot_ml * v_qty;
  ELSE RAISE EXCEPTION 'Choose a valid portion'; END IF;
  IF COALESCE(v_rate, 0) <= 0 THEN RAISE EXCEPTION 'Set a price for this portion first'; END IF;
  INSERT INTO public.sales (bar_id, t, drink, size, qty, price, pay, who, note, uid, staff, round)
  VALUES (v_bar_id, v_now, v_drink.id, v_size, v_qty, v_rate * v_qty, v_pay, v_who, 'Sale', auth.uid()::text, COALESCE(v_name, ''), COALESCE(p_round, '')) RETURNING id INTO v_sale_id;
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_pour), sold_ml = sold_ml + v_pour WHERE id = v_drink.id AND bar_id = v_bar_id;
  IF v_pay = 'deni' THEN
    INSERT INTO public.debts (bar_id, name, amount) VALUES (v_bar_id, v_who, v_rate * v_qty) ON CONFLICT (bar_id, name) DO UPDATE SET amount = public.debts.amount + EXCLUDED.amount;
    INSERT INTO public.regs (bar_id, name, cnt) VALUES (v_bar_id, v_who, 1) ON CONFLICT (bar_id, name) DO UPDATE SET cnt = public.regs.cnt + 1;
  END IF;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'sale', jsonb_build_object('sale_id', v_sale_id, 'drink', v_drink.id, 'size', v_size, 'qty', v_qty, 'price', v_rate * v_qty, 'pay', v_pay, 'who', v_who), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  UPDATE public.bar_meta SET last_sync = v_now WHERE bar_id = v_bar_id;
  RETURN jsonb_build_object('sale_id', v_sale_id, 'price', v_rate * v_qty, 'stock_ml', greatest(0, v_drink.stock_ml - v_pour));
END;
$$;
REVOKE ALL ON FUNCTION public.record_sale(text, text, integer, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_sale(text, text, integer, text, text, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_return(p_sale_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_original public.sales%ROWTYPE; v_drink public.drinks%ROWTYPE; v_return_id bigint; v_ml numeric(14,3) := 0; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
BEGIN
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  SELECT * INTO v_original FROM public.sales WHERE id = p_sale_id AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND OR v_original.price < 0 OR v_original.reverses_id IS NOT NULL THEN RAISE EXCEPTION 'Sale cannot be returned'; END IF;
  IF EXISTS (SELECT 1 FROM public.sales WHERE reverses_id = v_original.id) THEN RAISE EXCEPTION 'This sale was already returned'; END IF;
  SELECT * INTO v_drink FROM public.drinks WHERE id = v_original.drink AND bar_id = v_bar_id;
  IF FOUND THEN
    IF v_drink.keg = 1 AND v_original.size ~ '^cup[0-9]+$' THEN v_ml := COALESCE(((v_drink.cups -> substring(v_original.size from 4)::integer) ->> 'ml')::numeric, 0) * v_original.qty;
    ELSIF v_drink.goods = 1 AND v_original.size = 'unit' THEN v_ml := v_drink.size * v_original.qty;
    ELSIF v_drink.goods = 1 AND v_original.size = 'sub' THEN v_ml := v_drink.shot_ml * v_original.qty;
    ELSIF v_original.size = 'full' THEN v_ml := v_drink.size * v_original.qty;
    ELSIF v_original.size = 'half' THEN v_ml := v_drink.size * 0.5 * v_original.qty;
    ELSIF v_original.size = 'quarter' THEN v_ml := v_drink.size * 0.25 * v_original.qty;
    ELSIF v_original.size = 'shot' THEN v_ml := v_drink.shot_ml * v_original.qty; END IF;
    UPDATE public.drinks SET stock_ml = stock_ml + v_ml, sold_ml = greatest(0, sold_ml - v_ml) WHERE id = v_drink.id AND bar_id = v_bar_id;
  END IF;
  INSERT INTO public.sales (bar_id, t, drink, size, qty, price, pay, who, note, uid, staff, round, reverses_id)
  VALUES (v_bar_id, v_now, v_original.drink, v_original.size, v_original.qty, -v_original.price, v_original.pay, v_original.who, 'Return', auth.uid()::text, COALESCE((SELECT full_name FROM public.profiles WHERE id = auth.uid()), ''), v_original.round, v_original.id) RETURNING id INTO v_return_id;
  IF v_original.pay = 'deni' THEN UPDATE public.debts SET amount = greatest(0, amount - v_original.price) WHERE bar_id = v_bar_id AND name = v_original.who; END IF;
  INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'return_sale', jsonb_build_object('sale_id', v_return_id, 'reverses_id', v_original.id, 'drink', v_original.drink), auth.uid()::text, COALESCE((SELECT full_name FROM public.profiles WHERE id = auth.uid()), ''), v_now);
  RETURN jsonb_build_object('return_id', v_return_id, 'reverses_id', v_original.id);
END;
$$;
REVOKE ALL ON FUNCTION public.record_return(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_return(bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_restock(p_drink text, p_qty numeric, p_note text DEFAULT '', p_oid text DEFAULT '')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_name text; v_drink_row public.drinks%ROWTYPE; v_qty numeric(14,3) := greatest(0, COALESCE(p_qty, 0)); v_ml numeric(14,3); v_id text := gen_random_uuid()::text; v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_existing jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN SELECT payload INTO v_existing FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1; IF FOUND THEN RETURN jsonb_build_object('duplicate', true); END IF; END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a stock quantity greater than zero'; END IF;
  SELECT * INTO v_drink_row FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  v_ml := CASE WHEN v_drink_row.keg = 1 THEN v_qty ELSE v_qty * v_drink_row.size END;
  INSERT INTO public.restocks (id, bar_id, drink, qty, t) VALUES (v_id, v_bar_id, p_drink, v_qty, v_now);
  UPDATE public.drinks SET stock_ml = stock_ml + v_ml WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at) VALUES (v_bar_id, 'restock', jsonb_build_object('id', v_id, 'drink', p_drink, 'qty', v_qty, 'note', left(COALESCE(p_note, ''), 120)), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('id', v_id, 'stock_ml', v_drink_row.stock_ml + v_ml);
END;
$$;
REVOKE ALL ON FUNCTION public.record_restock(text, numeric, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_restock(text, numeric, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.confirm_manual_payment(p_ref text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_sub public.subscriptions%ROWTYPE; v_ref text := left(btrim(COALESCE(p_ref, '')), 40); v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_start bigint; v_end bigint; v_pay_id text;
BEGIN
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Only the bar owner can confirm payment'; END IF;
  IF v_ref = '' THEN RAISE EXCEPTION 'Enter the M-Pesa transaction code'; END IF;
  IF EXISTS (SELECT 1 FROM public.payments WHERE mpesa_ref = v_ref) THEN RETURN jsonb_build_object('ok', true, 'already', true); END IF;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Subscription not found'; END IF;
  v_start := greatest(v_now, COALESCE(v_sub.current_period_end, 0)); v_end := v_start + 30 * 86400000; v_pay_id := gen_random_uuid()::text;
  INSERT INTO public.payments (id, bar_id, amount, mpesa_ref, status, verified_by, period_start, period_end, created_at)
  VALUES (v_pay_id, v_bar_id, round(v_sub.price_cents::numeric / 100)::integer, v_ref, 'paid', 'manual', v_start, v_end, v_now);
  UPDATE public.subscriptions SET current_period_end = v_end, status = 'active', updated_at = v_now WHERE bar_id = v_bar_id;
  RETURN jsonb_build_object('ok', true, 'subscription_end', v_end, 'payment_id', v_pay_id);
END;
$$;
REVOKE ALL ON FUNCTION public.confirm_manual_payment(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.confirm_manual_payment(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_set_subscription(p_bar_id text, p_action text, p_days integer DEFAULT 30, p_price_ksh integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_end bigint; v_sub public.subscriptions%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'Systems administrator access is required'; END IF;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = p_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Subscription not found'; END IF;
  IF p_action = 'trial' THEN UPDATE public.subscriptions SET trial_ends_at = v_now + 7 * 86400000, current_period_end = NULL, status = 'trial', updated_at = v_now WHERE bar_id = p_bar_id;
  ELSIF p_action = 'activate' THEN UPDATE public.subscriptions SET current_period_end = v_now + 30 * 86400000, trial_ends_at = NULL, status = 'active', updated_at = v_now WHERE bar_id = p_bar_id;
  ELSIF p_action = 'suspend' THEN UPDATE public.subscriptions SET current_period_end = NULL, trial_ends_at = NULL, status = 'suspended', updated_at = v_now WHERE bar_id = p_bar_id;
  ELSIF p_action = 'renew' THEN
    v_end := greatest(v_now, COALESCE(v_sub.current_period_end, 0)) + greatest(1, least(COALESCE(p_days, 30), 3650)) * 86400000;
    UPDATE public.subscriptions SET current_period_end = v_end, trial_ends_at = NULL, status = 'active', updated_at = v_now WHERE bar_id = p_bar_id;
  ELSIF p_action = 'price' THEN
    IF p_price_ksh IS NULL OR p_price_ksh <= 0 THEN RAISE EXCEPTION 'Enter a price greater than zero'; END IF;
    UPDATE public.subscriptions SET price_cents = p_price_ksh * 100, updated_at = v_now WHERE bar_id = p_bar_id;
  ELSE RAISE EXCEPTION 'Unknown subscription action'; END IF;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = p_bar_id;
  RETURN to_jsonb(v_sub);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_set_subscription(text, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_set_subscription(text, text, integer, integer) TO authenticated, service_role;

CREATE POLICY bars_read_member_or_admin ON public.bars FOR SELECT TO authenticated USING (public.can_access_bar(id) OR public.is_admin());
CREATE POLICY bars_update_owner_or_admin ON public.bars FOR UPDATE TO authenticated USING (public.is_bar_owner(id)) WITH CHECK (public.is_bar_owner(id));
CREATE POLICY profiles_read_self_owner_admin ON public.profiles FOR SELECT TO authenticated USING (id = auth.uid() OR public.is_admin() OR (bar_id IS NOT NULL AND public.is_bar_owner(bar_id)));
CREATE POLICY roles_read_self_owner_admin ON public.user_roles FOR SELECT TO authenticated USING (user_id = auth.uid() OR public.is_admin() OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = user_roles.user_id AND p.bar_id IS NOT NULL AND public.is_bar_owner(p.bar_id)));
CREATE POLICY staff_roster_read_owner_or_linked ON public.staff_roster FOR SELECT TO authenticated USING (public.is_bar_owner(bar_id) OR auth_user_id = auth.uid());
CREATE POLICY staff_roster_add_owner ON public.staff_roster FOR INSERT TO authenticated WITH CHECK (public.is_bar_owner(bar_id));
CREATE POLICY staff_roster_edit_owner ON public.staff_roster FOR UPDATE TO authenticated USING (public.is_bar_owner(bar_id)) WITH CHECK (public.is_bar_owner(bar_id));
CREATE POLICY staff_roster_remove_owner ON public.staff_roster FOR DELETE TO authenticated USING (public.is_bar_owner(bar_id));
CREATE POLICY subscriptions_read_owner_admin ON public.subscriptions FOR SELECT TO authenticated USING (public.is_bar_owner(bar_id));
CREATE POLICY payments_read_owner_admin ON public.payments FOR SELECT TO authenticated USING (public.is_bar_owner(bar_id));
CREATE POLICY changes_read_owner_admin ON public.changes FOR SELECT TO authenticated USING (public.is_bar_owner(bar_id));
CREATE POLICY changes_add_member ON public.changes FOR INSERT TO authenticated WITH CHECK (public.can_access_bar(bar_id));
CREATE POLICY drinks_read_member ON public.drinks FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));
CREATE POLICY drinks_add_owner ON public.drinks FOR INSERT TO authenticated WITH CHECK (public.is_bar_owner(bar_id));
CREATE POLICY drinks_edit_owner ON public.drinks FOR UPDATE TO authenticated USING (public.is_bar_owner(bar_id)) WITH CHECK (public.is_bar_owner(bar_id));
CREATE POLICY drinks_remove_owner ON public.drinks FOR DELETE TO authenticated USING (public.is_bar_owner(bar_id));
CREATE POLICY sales_read_member ON public.sales FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));
CREATE POLICY sales_add_member ON public.sales FOR INSERT TO authenticated WITH CHECK (public.can_access_bar(bar_id));
CREATE POLICY sales_edit_owner ON public.sales FOR UPDATE TO authenticated USING (public.is_bar_owner(bar_id)) WITH CHECK (public.is_bar_owner(bar_id));
CREATE POLICY sales_remove_owner ON public.sales FOR DELETE TO authenticated USING (public.is_bar_owner(bar_id));
CREATE POLICY debts_member_all ON public.debts FOR ALL TO authenticated USING (public.can_access_bar(bar_id)) WITH CHECK (public.can_access_bar(bar_id));
CREATE POLICY regs_member_all ON public.regs FOR ALL TO authenticated USING (public.can_access_bar(bar_id)) WITH CHECK (public.can_access_bar(bar_id));
CREATE POLICY bar_meta_member_all ON public.bar_meta FOR ALL TO authenticated USING (public.can_access_bar(bar_id)) WITH CHECK (public.can_access_bar(bar_id));
CREATE POLICY announcements_read_public ON public.announcements FOR SELECT TO anon, authenticated USING (bar_id IS NULL AND active = true);
CREATE POLICY announcements_read_bar_member ON public.announcements FOR SELECT TO authenticated USING (bar_id IS NOT NULL AND public.can_access_bar(bar_id));
CREATE POLICY announcements_admin_add ON public.announcements FOR INSERT TO authenticated WITH CHECK (public.is_admin());
CREATE POLICY announcements_admin_edit ON public.announcements FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());
CREATE POLICY announcements_admin_remove ON public.announcements FOR DELETE TO authenticated USING (public.is_admin());
CREATE POLICY shifts_member_all ON public.shifts FOR ALL TO authenticated USING (public.can_access_bar(bar_id)) WITH CHECK (public.can_access_bar(bar_id));
CREATE POLICY restocks_member_all ON public.restocks FOR ALL TO authenticated USING (public.can_access_bar(bar_id)) WITH CHECK (public.can_access_bar(bar_id));
CREATE POLICY stocktakes_owner_all ON public.stocktakes FOR ALL TO authenticated USING (public.is_bar_owner(bar_id)) WITH CHECK (public.is_bar_owner(bar_id));
CREATE POLICY waste_member_all ON public.waste FOR ALL TO authenticated USING (public.can_access_bar(bar_id)) WITH CHECK (public.can_access_bar(bar_id));