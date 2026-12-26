-- Give each newly created bar one free seven-day trial before payments open.
-- This migration replaces functions only. It does not insert, update, or delete
-- any existing bar, subscription, payment, or ledger row. Apply after 016-019.
-- No payment is initiated by this migration.

BEGIN;

-- The access RPC already preserves trial, grace, owner-lock, and shift-lock
-- behavior. Payment activation is blocked only while that RPC reports a live
-- trial; grace and paid access can still renew, and suspension can be reversed.
CREATE OR REPLACE FUNCTION public.assert_payment_activation_allowed(p_bar_id text)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_access jsonb := public.subscription_access(
    p_bar_id, (extract(epoch from now()) * 1000)::bigint
  );
BEGIN
  IF (v_access ->> 'status') = 'trial' THEN
    RAISE EXCEPTION 'Your free trial is still active; payments open when it ends';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_payment_activation_allowed(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_payment_activation_allowed(text) TO service_role;

-- Guard the shared package-application function before it changes the
-- subscription. Manual review and verified STK completion both call this
-- function before marking a payment paid, so neither can bypass the trial.
CREATE OR REPLACE FUNCTION public.apply_subscription_package(
  p_bar_id text,
  p_package_id text,
  p_now bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_package jsonb := public.subscription_package(p_package_id);
  v_sub public.subscriptions%ROWTYPE;
  v_start bigint;
  v_end bigint;
BEGIN
  IF p_bar_id IS NULL OR btrim(p_bar_id) = '' THEN RAISE EXCEPTION 'Bar is required'; END IF;
  IF v_package IS NULL THEN RAISE EXCEPTION 'Choose a valid package'; END IF;
  PERFORM public.assert_payment_activation_allowed(p_bar_id);
  INSERT INTO public.subscriptions (
    bar_id, status, trial_ends_at, current_period_end, price_cents, plan, pay_mode, updated_at
  ) VALUES (
    p_bar_id, 'suspended', NULL, NULL, 0, 'small', 'manual', p_now
  ) ON CONFLICT (bar_id) DO NOTHING;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = p_bar_id FOR UPDATE;
  v_start := greatest(
    p_now, COALESCE(v_sub.current_period_end, 0), COALESCE(v_sub.trial_ends_at, 0)
  );
  v_end := v_start + (v_package ->> 'days')::bigint * 86400000;
  UPDATE public.subscriptions
    SET current_period_end = v_end, status = 'active', updated_at = p_now
    WHERE bar_id = p_bar_id;
  RETURN jsonb_build_object(
    'period_start', v_start, 'period_end', v_end,
    'days', (v_package ->> 'days')::integer
  );
END;
$$;
REVOKE ALL ON FUNCTION public.apply_subscription_package(text, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_subscription_package(text, text, bigint) TO service_role;

-- Manual backup: the owner creates a pending request; only an administrator can
-- approve it. Receipt normalization and the unique index make codes single-use
-- across pending, paid, failed, and rejected rows. Existing rows remain
-- idempotent, but no new request is created during a live trial.
CREATE OR REPLACE FUNCTION public.create_manual_payment_request(p_package_id text, p_ref text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_profile public.profiles%ROWTYPE;
  v_bar public.bars%ROWTYPE;
  v_package jsonb := public.subscription_package(p_package_id);
  v_ref text := public.normalize_mpesa_ref(p_ref);
  v_phone text;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_payment public.payments%ROWTYPE;
  v_id text := gen_random_uuid()::text;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_user;
  IF NOT FOUND OR v_profile.bar_id IS NULL OR NOT public.is_bar_owner(v_profile.bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  SELECT * INTO v_bar FROM public.bars WHERE id = v_profile.bar_id;
  IF v_package IS NULL THEN RAISE EXCEPTION 'Choose a valid package'; END IF;
  IF length(v_ref) < 5 OR length(v_ref) > 40 THEN
    RAISE EXCEPTION 'Enter a valid M-Pesa transaction code';
  END IF;
  v_phone := public.normalize_mpesa_phone(v_profile.phone);
  IF v_phone = '' THEN
    RAISE EXCEPTION 'Add a valid M-Pesa phone number in account settings first';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(v_ref)::bigint);
  SELECT * INTO v_payment FROM public.payments
    WHERE public.normalize_mpesa_ref(mpesa_ref) = v_ref ORDER BY created_at LIMIT 1;
  IF FOUND THEN
    IF v_payment.bar_id IS DISTINCT FROM v_bar.id THEN
      RAISE EXCEPTION 'This M-Pesa code has already been used';
    END IF;
    RETURN jsonb_build_object(
      'payment_id', v_payment.id, 'bar_id', v_payment.bar_id,
      'status', v_payment.status, 'already', true
    );
  END IF;

  PERFORM public.assert_payment_activation_allowed(v_bar.id);
  INSERT INTO public.payments (
    id, bar_id, amount, mpesa_ref, phone, status, verified_by,
    package_id, package_days, owner_phone, created_at
  ) VALUES (
    v_id, v_bar.id, (v_package ->> 'amount_ksh')::integer, v_ref, v_phone,
    'pending', 'manual', v_package ->> 'id', (v_package ->> 'days')::integer, v_phone, v_now
  ) RETURNING * INTO v_payment;

  RETURN jsonb_build_object(
    'payment_id', v_payment.id, 'bar_id', v_bar.id, 'bar_name', v_bar.name,
    'package_id', v_package ->> 'id', 'days', (v_package ->> 'days')::integer,
    'amount_ksh', (v_package ->> 'amount_ksh')::integer,
    'reference', v_ref, 'owner_phone', v_phone, 'status', v_payment.status,
    'already', false
  );
END;
$$;
REVOKE ALL ON FUNCTION public.create_manual_payment_request(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_manual_payment_request(text, text) TO authenticated, service_role;

-- Create the pending STK request before contacting Daraja. The payment ID is
-- also the idempotency key used to attach the returned CheckoutRequestID.
CREATE OR REPLACE FUNCTION public.create_stk_payment_request(p_package_id text, p_phone text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_profile public.profiles%ROWTYPE;
  v_bar public.bars%ROWTYPE;
  v_package jsonb := public.subscription_package(p_package_id);
  v_phone text := public.normalize_mpesa_phone(p_phone);
  v_owner_phone text;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_payment public.payments%ROWTYPE;
  v_id text := gen_random_uuid()::text;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_user;
  IF NOT FOUND OR v_profile.bar_id IS NULL OR NOT public.is_bar_owner(v_profile.bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  SELECT * INTO v_bar FROM public.bars WHERE id = v_profile.bar_id;
  IF v_package IS NULL THEN RAISE EXCEPTION 'Choose a valid package'; END IF;
  IF v_phone = '' THEN RAISE EXCEPTION 'Enter a valid M-Pesa phone number'; END IF;
  v_owner_phone := public.normalize_mpesa_phone(v_profile.phone);

  PERFORM public.assert_payment_activation_allowed(v_bar.id);
  INSERT INTO public.payments (
    id, bar_id, amount, phone, status, verified_by,
    package_id, package_days, owner_phone, created_at
  ) VALUES (
    v_id, v_bar.id, (v_package ->> 'amount_ksh')::integer, v_phone,
    'pending', 'stk', v_package ->> 'id', (v_package ->> 'days')::integer,
    COALESCE(NULLIF(v_owner_phone, ''), v_phone), v_now
  ) RETURNING * INTO v_payment;

  RETURN jsonb_build_object(
    'payment_id', v_payment.id, 'bar_id', v_bar.id, 'bar_name', v_bar.name,
    'package_id', v_package ->> 'id', 'days', (v_package ->> 'days')::integer,
    'amount_ksh', (v_package ->> 'amount_ksh')::integer,
    'phone', v_phone, 'status', v_payment.status
  );
END;
$$;
REVOKE ALL ON FUNCTION public.create_stk_payment_request(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_stk_payment_request(text, text) TO authenticated, service_role;

-- Keep the server-mediated administrator support actions, with the same trial
-- guard for activation and renewal. Suspending a trial remains permitted.
CREATE OR REPLACE FUNCTION public.admin_set_subscription_server(
  p_admin_id uuid,
  p_bar_id text,
  p_action text,
  p_days integer DEFAULT 30,
  p_price_ksh integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_end bigint;
  v_sub public.subscriptions%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = p_admin_id AND role = 'admin') THEN
    RAISE EXCEPTION 'Systems administrator access is required';
  END IF;
  IF p_action IN ('price', 'trial') THEN
    RAISE EXCEPTION 'Monthly plans and automatic trials are retired';
  END IF;
  IF p_price_ksh IS NOT NULL THEN RAISE EXCEPTION 'Monthly price editing is retired'; END IF;
  INSERT INTO public.subscriptions (
    bar_id, status, trial_ends_at, current_period_end, price_cents, plan, pay_mode, updated_at
  ) VALUES (
    p_bar_id, 'suspended', NULL, NULL, 0, 'small', 'manual', v_now
  ) ON CONFLICT (bar_id) DO NOTHING;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = p_bar_id FOR UPDATE;
  IF p_action = 'activate' THEN
    PERFORM public.assert_payment_activation_allowed(p_bar_id);
    v_end := greatest(v_now + 30 * 86400000, COALESCE(v_sub.current_period_end, 0),
      COALESCE(v_sub.trial_ends_at, 0));
    UPDATE public.subscriptions SET current_period_end = v_end,
      status = 'active', updated_at = v_now WHERE bar_id = p_bar_id;
  ELSIF p_action = 'suspend' THEN
    UPDATE public.subscriptions SET status = 'suspended', updated_at = v_now
      WHERE bar_id = p_bar_id;
  ELSIF p_action = 'renew' THEN
    PERFORM public.assert_payment_activation_allowed(p_bar_id);
    v_end := greatest(v_now, COALESCE(v_sub.current_period_end, 0), COALESCE(v_sub.trial_ends_at, 0))
      + greatest(1, least(COALESCE(p_days, 30), 3650)) * 86400000;
    UPDATE public.subscriptions SET current_period_end = v_end,
      status = 'active', updated_at = v_now WHERE bar_id = p_bar_id;
  ELSE
    RAISE EXCEPTION 'Unknown subscription action';
  END IF;
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = p_bar_id;
  RETURN to_jsonb(v_sub);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_set_subscription_server(uuid, text, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_subscription_server(uuid, text, text, integer, integer)
  TO service_role;

-- Start the trial atomically with the new bar. Legacy plan/payment arguments
-- remain in the signature for RPC compatibility but are deliberately ignored.
-- There is deliberately no backfill or trial in the staff-joiner path.
CREATE OR REPLACE FUNCTION public.create_bar_account(p_name text, p_plan text DEFAULT 'small', p_pay_mode text DEFAULT 'manual')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid(); v_name text := left(btrim(COALESCE(p_name, '')), 60);
  v_bar_id text := gen_random_uuid()::text; v_slug text; v_code text;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_trial_end bigint := v_now + 7 * 86400000;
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
  INSERT INTO public.subscriptions (
    bar_id, status, trial_ends_at, current_period_end, price_cents, plan, pay_mode, updated_at
  ) VALUES (
    v_bar_id, 'trial', v_trial_end, NULL, 0, 'small', 'manual', v_now
  );
  INSERT INTO public.bar_meta (bar_id, open, last_sync) VALUES (v_bar_id, v_now, v_now);
  RETURN jsonb_build_object(
    'bar_id', v_bar_id, 'bar_name', v_name, 'join_code', v_code, 'role', 'owner',
    'prepaid_required', true, 'status', 'trial', 'trial_days', 7,
    'trial_ends_at', v_trial_end
  );
END;
$$;
REVOKE ALL ON FUNCTION public.create_bar_account(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_bar_account(text, text, text) TO authenticated, service_role;

COMMIT;
