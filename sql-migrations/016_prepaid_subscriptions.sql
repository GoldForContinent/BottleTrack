-- Prepaid packages, verified M-Pesa requests, manual admin approval, and expiry rules.
-- Additive to the existing ledger. Existing subscription end dates and payment
-- history are preserved; legacy payment rows without a package are not auto-approved.
-- Run after 001-015. No payment is initiated by this migration.

BEGIN;

-- The catalog is service-role-only. Browser code receives package options through
-- the owner-only server function, never a direct table or RPC grant.
CREATE OR REPLACE FUNCTION public.list_subscription_packages()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'days', days, 'amount_ksh', amount_ksh, 'label', label
  ) ORDER BY days), '[]'::jsonb)
  FROM (VALUES
    ('1d', 1, 35, '1 day'),
    ('3d', 3, 105, '3 days'),
    ('5d', 5, 175, '5 days'),
    ('7d', 7, 240, '7 days'),
    ('30d', 30, 999, '30 days')
  ) AS packages(id, days, amount_ksh, label);
$$;
REVOKE ALL ON FUNCTION public.list_subscription_packages() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_subscription_packages() TO service_role;

CREATE OR REPLACE FUNCTION public.subscription_package(p_package_id text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT value
  FROM jsonb_array_elements(public.list_subscription_packages()) AS value
  WHERE value ->> 'id' = p_package_id;
$$;
REVOKE ALL ON FUNCTION public.subscription_package(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.subscription_package(text) TO service_role;

CREATE OR REPLACE FUNCTION public.normalize_mpesa_phone(p_phone text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  WITH digits AS (
    SELECT regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g') AS value
  )
  SELECT CASE
    WHEN value ~ '^07[0-9]{8}$' THEN '254' || substr(value, 2)
    WHEN value ~ '^7[0-9]{8}$' THEN '254' || value
    WHEN value ~ '^254[0-9]{9}$' THEN value
    ELSE ''
  END
  FROM digits;
$$;
REVOKE ALL ON FUNCTION public.normalize_mpesa_phone(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_mpesa_phone(text) TO service_role;

CREATE OR REPLACE FUNCTION public.normalize_mpesa_ref(p_ref text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT upper(regexp_replace(COALESCE(p_ref, ''), '[^A-Za-z0-9]', '', 'g'));
$$;
REVOKE ALL ON FUNCTION public.normalize_mpesa_ref(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_mpesa_ref(text) TO service_role;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS package_id text,
  ADD COLUMN IF NOT EXISTS package_days integer,
  ADD COLUMN IF NOT EXISTS owner_phone text,
  ADD COLUMN IF NOT EXISTS reviewed_by text,
  ADD COLUMN IF NOT EXISTS reviewed_at bigint,
  ADD COLUMN IF NOT EXISTS rejection_reason text;

ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE public.payments
  ADD CONSTRAINT payments_status_check
  CHECK (status IN ('pending', 'paid', 'failed', 'rejected')) NOT VALID;

-- Replace the legacy case-sensitive receipt index. The expression index also
-- normalizes punctuation and case, so one M-Pesa code cannot be reused with a
-- different spelling. Blank legacy references are not payment codes.
DROP INDEX IF EXISTS public.payments_ref_unique_idx;
DO $prepaid_payment_indexes$
BEGIN
  -- Never delete or rewrite historical rows to make an index build succeed.
  -- The RPCs still reject a reused receipt; a legacy duplicate simply remains
  -- reviewable and cannot be auto-approved.
  IF EXISTS (
    SELECT 1 FROM public.payments
    WHERE mpesa_ref IS NOT NULL AND btrim(mpesa_ref) <> ''
    GROUP BY upper(regexp_replace(mpesa_ref, '[^A-Za-z0-9]', '', 'g'))
    HAVING count(*) > 1
  ) THEN
    RAISE WARNING 'Legacy duplicate M-Pesa references preserved; receipt uniqueness is enforced by review RPCs';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS payments_receipt_unique_idx
      ON public.payments (
        upper(regexp_replace(coalesce(mpesa_ref, ''), '[^A-Za-z0-9]', '', 'g'))
      )
      WHERE mpesa_ref IS NOT NULL AND btrim(mpesa_ref) <> '';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.payments
    WHERE checkout_id IS NOT NULL AND btrim(checkout_id) <> ''
    GROUP BY checkout_id HAVING count(*) > 1
  ) THEN
    RAISE WARNING 'Legacy duplicate checkout references preserved; ambiguous rows require review';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS payments_checkout_unique_idx
      ON public.payments(checkout_id)
      WHERE checkout_id IS NOT NULL AND btrim(checkout_id) <> '';
  END IF;
END;
$prepaid_payment_indexes$;

-- Payment and subscription rows are read-only for bar members. Owners and
-- administrators can read their own/all rows through RLS; all writes go through
-- the narrowly granted functions below or the service role.
REVOKE ALL ON TABLE public.payments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.payments TO authenticated;
GRANT ALL ON TABLE public.payments TO service_role;
REVOKE ALL ON TABLE public.subscriptions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.subscriptions TO authenticated;
GRANT ALL ON TABLE public.subscriptions TO service_role;

DROP POLICY IF EXISTS subscriptions_read_bar_member ON public.subscriptions;
DROP POLICY IF EXISTS subscriptions_read_owner_admin ON public.subscriptions;
DROP POLICY IF EXISTS payments_read_owner_admin ON public.payments;
CREATE POLICY subscriptions_read_owner_admin ON public.subscriptions
  FOR SELECT TO authenticated
  USING (public.is_bar_owner(bar_id) OR public.is_admin());
CREATE POLICY payments_read_owner_admin ON public.payments
  FOR SELECT TO authenticated
  USING (public.is_bar_owner(bar_id) OR public.is_admin());

-- One timestamp source for UI, sale, report, and shift enforcement. The first
-- two days after expiry are grace; owner desk/reports lock after that. New
-- shifts lock after another two days (four days after expiry).
CREATE OR REPLACE FUNCTION public.subscription_access(p_bar_id text, p_now bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
  v_end bigint;
  v_status text;
BEGIN
  SELECT * INTO v_sub FROM public.subscriptions WHERE bar_id = p_bar_id;
  IF NOT FOUND OR v_sub.status = 'suspended' THEN
    RETURN jsonb_build_object(
      'end', 0, 'status', 'suspended', 'owner_locked', true, 'shifts_blocked', true
    );
  END IF;
  v_end := greatest(COALESCE(v_sub.current_period_end, 0), COALESCE(v_sub.trial_ends_at, 0));
  IF v_end <= 0 OR p_now IS NULL THEN
    RETURN jsonb_build_object(
      'end', 0, 'status', 'suspended', 'owner_locked', true, 'shifts_blocked', true
    );
  END IF;
  IF p_now <= v_end THEN
    v_status := CASE
      WHEN v_sub.status = 'trial' AND COALESCE(v_sub.current_period_end, 0) = 0 THEN 'trial'
      ELSE 'active'
    END;
  ELSIF p_now <= v_end + 2 * 86400000 THEN
    v_status := 'grace';
  ELSIF p_now <= v_end + 4 * 86400000 THEN
    v_status := 'owner_locked';
  ELSE
    v_status := 'shifts_blocked';
  END IF;
  RETURN jsonb_build_object(
    'end', v_end,
    'status', v_status,
    'owner_locked', v_status IN ('owner_locked', 'shifts_blocked'),
    'shifts_blocked', v_status = 'shifts_blocked'
  );
END;
$$;
REVOKE ALL ON FUNCTION public.subscription_access(text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.subscription_access(text, bigint) TO service_role;

-- Bar members may receive their own access state without receiving subscription
-- or payment rows. The bar is always derived from auth.uid(), never supplied by
-- the browser.
CREATE OR REPLACE FUNCTION public.get_subscription_access()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_access jsonb;
BEGIN
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;
  v_access := public.subscription_access(v_bar_id, (extract(epoch from now()) * 1000)::bigint);
  RETURN v_access || jsonb_build_object('bar_id', v_bar_id);
END;
$$;
REVOKE ALL ON FUNCTION public.get_subscription_access() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_subscription_access() TO authenticated, service_role;

-- Owner-only report/report-desk guard. It derives both identity and bar from
-- the authenticated profile and remains usable during the first grace window.
CREATE OR REPLACE FUNCTION public.assert_owner_subscription_access()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_access jsonb;
BEGIN
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  v_access := public.subscription_access(v_bar_id, (extract(epoch from now()) * 1000)::bigint);
  IF COALESCE((v_access ->> 'owner_locked')::boolean, true) THEN
    RAISE EXCEPTION 'Subscription expired; owner desk and reports are locked';
  END IF;
  RETURN v_access;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_owner_subscription_access() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assert_owner_subscription_access() TO authenticated, service_role;

-- Called only after the existing shift validation has selected the shift for
-- this sale. Beyond the shift-block deadline, a sale is allowed only inside a
-- currently valid shift window; this preserves sales in shifts that were open
-- already, without allowing a spoofed historical timestamp to bypass expiry.
CREATE OR REPLACE FUNCTION public.assert_sale_subscription_access(
  p_bar_id text,
  p_now bigint,
  p_shift_id text,
  p_open_at bigint,
  p_close_at bigint
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_access jsonb := public.subscription_access(p_bar_id, p_now);
BEGIN
  IF NOT COALESCE((v_access ->> 'shifts_blocked')::boolean, false) THEN
    RETURN;
  END IF;
  IF p_shift_id IS NOT NULL
     AND p_open_at <= p_now
     AND (p_close_at IS NULL OR p_now < p_close_at) THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'Subscription expired; new shifts are blocked';
END;
$$;
REVOKE ALL ON FUNCTION public.assert_sale_subscription_access(text, bigint, text, bigint, bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_sale_subscription_access(text, bigint, text, bigint, bigint)
  TO service_role;

CREATE OR REPLACE FUNCTION public.enforce_subscription_shift_access()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_access jsonb := public.subscription_access(
    NEW.bar_id, (extract(epoch from now()) * 1000)::bigint
  );
BEGIN
  -- Closing or correcting an already-closed shift remains available. Reopening
  -- a shift (or inserting a new one) is the operation gated by expiry.
  IF TG_OP = 'UPDATE' AND NEW.close_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF COALESCE((v_access ->> 'shifts_blocked')::boolean, false) THEN
    RAISE EXCEPTION 'Subscription expired; new shifts are blocked';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_subscription_shift_access() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS shifts_subscription_access ON public.shifts;
CREATE TRIGGER shifts_subscription_access
  BEFORE INSERT ON public.shifts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_subscription_shift_access();
DROP TRIGGER IF EXISTS shifts_subscription_reopen_access ON public.shifts;
CREATE TRIGGER shifts_subscription_reopen_access
  BEFORE UPDATE OF close_at ON public.shifts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_subscription_shift_access();

-- Owner-desk operations sent through the offline receipt dispatcher are also
-- locked after the report grace window. An existing receipt is left alone so
-- a completed operation can still be replayed idempotently.
CREATE OR REPLACE FUNCTION public.enforce_offline_owner_desk_access()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_access jsonb;
BEGIN
  IF NEW.operation_type NOT IN ('product_save', 'product_remove', 'money', 'money_cutover', 'new_day') THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.offline_operation_receipts
             WHERE bar_id = NEW.bar_id AND operation_id = NEW.operation_id) THEN
    RETURN NEW;
  END IF;
  IF NOT public.is_bar_owner(NEW.bar_id) THEN RETURN NEW; END IF;
  v_access := public.subscription_access(NEW.bar_id, (extract(epoch from now()) * 1000)::bigint);
  IF COALESCE((v_access ->> 'owner_locked')::boolean, true) THEN
    RAISE EXCEPTION 'Subscription expired; owner desk is locked';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_offline_owner_desk_access() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS offline_receipts_owner_desk_access ON public.offline_operation_receipts;
CREATE TRIGGER offline_receipts_owner_desk_access
  BEFORE INSERT ON public.offline_operation_receipts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_offline_owner_desk_access();

-- This trigger is a second line of defense for the legacy and offline sale
-- wrappers. The timed RPC performs the same check after its replay/shift
-- validation; internal returns and debt entries are not new counter sales.
CREATE OR REPLACE FUNCTION public.enforce_sale_subscription_access()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_shift public.shifts%ROWTYPE;
BEGIN
  -- Internal debt, owner-take, and reversal rows are not new counter sales.
  -- Every other operational sale, including a direct insert with a blank
  -- note, must pass the same expiry check as record_sale_timed.
  IF NEW.drink LIKE '\_%' ESCAPE '\'
     OR NEW.reverses_id IS NOT NULL
     OR NEW.note IN ('Add debt', 'Debt payment') THEN
    RETURN NEW;
  END IF;
  v_shift := NULL;
  IF NEW.shift_id IS NOT NULL AND btrim(NEW.shift_id) <> '' THEN
    SELECT * INTO v_shift FROM public.shifts
      WHERE id = NEW.shift_id AND bar_id = NEW.bar_id;
  END IF;
  PERFORM public.assert_sale_subscription_access(
    NEW.bar_id, v_now, v_shift.id, v_shift.open_at, v_shift.close_at
  );
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_sale_subscription_access() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS sales_subscription_access ON public.sales;
CREATE TRIGGER sales_subscription_access
  BEFORE INSERT ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.enforce_sale_subscription_access();

-- Atomically extend a bar by a server-catalog package. Missing subscription
-- rows are created for legacy bars; row locks make concurrent approvals
-- additive exactly once.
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
-- across pending, paid, failed, and rejected rows.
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

CREATE OR REPLACE FUNCTION public.attach_stk_checkout(p_payment_id text, p_checkout_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_checkout text := btrim(COALESCE(p_checkout_id, ''));
BEGIN
  IF v_checkout = '' OR length(v_checkout) > 120 THEN
    RAISE EXCEPTION 'M-Pesa did not return a valid checkout reference';
  END IF;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.bar_id IS NULL
     OR NOT public.is_bar_owner(v_payment.bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF v_payment.status <> 'pending' OR v_payment.verified_by IS DISTINCT FROM 'stk' THEN
    RAISE EXCEPTION 'Payment request is not pending';
  END IF;
  IF EXISTS (SELECT 1 FROM public.payments
             WHERE checkout_id = v_checkout AND id <> v_payment.id) THEN
    RAISE EXCEPTION 'Checkout reference is already attached';
  END IF;
  UPDATE public.payments SET checkout_id = v_checkout WHERE id = v_payment.id;
  RETURN jsonb_build_object('ok', true, 'payment_id', v_payment.id, 'checkout_id', v_checkout);
END;
$$;
REVOKE ALL ON FUNCTION public.attach_stk_checkout(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attach_stk_checkout(text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fail_stk_payment_request(p_payment_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
BEGIN
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR NOT public.is_bar_owner(v_payment.bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF v_payment.status = 'pending' AND v_payment.verified_by = 'stk' THEN
    UPDATE public.payments SET status = 'failed' WHERE id = v_payment.id;
    v_payment.status := 'failed';
  END IF;
  RETURN jsonb_build_object('ok', true, 'payment_id', v_payment.id, 'status', v_payment.status);
END;
$$;
REVOKE ALL ON FUNCTION public.fail_stk_payment_request(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fail_stk_payment_request(text) TO authenticated, service_role;

-- Service-role-only completion after the callback route has confirmed the STK
-- query. A callback by itself can never call this function as an authenticated user.
CREATE OR REPLACE FUNCTION public.apply_verified_stk_payment(
  p_checkout_id text,
  p_result_code integer,
  p_receipt text,
  p_amount integer,
  p_phone text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_package jsonb;
  v_checkout_count integer;
  v_ref text := public.normalize_mpesa_ref(p_receipt);
  v_phone text := public.normalize_mpesa_phone(p_phone);
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_period jsonb;
BEGIN
  SELECT count(*) INTO v_checkout_count FROM public.payments WHERE checkout_id = p_checkout_id;
  IF v_checkout_count = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payment request not found');
  ELSIF v_checkout_count > 1 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Checkout reference is ambiguous');
  END IF;
  SELECT * INTO v_payment FROM public.payments WHERE checkout_id = p_checkout_id FOR UPDATE;

  -- A paid row is only an idempotent replay of this same verified STK flow.
  -- Never let a callback turn a manual, legacy, or otherwise unverified row
  -- into a paid one, or let a delayed failure callback undo a paid payment.
  IF v_payment.verified_by IS DISTINCT FROM 'stk'
     AND NOT (v_payment.status = 'paid' AND v_payment.verified_by = 'stk_verified') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payment request is not an STK request');
  END IF;
  IF v_payment.status = 'paid' THEN
    IF v_payment.verified_by IS DISTINCT FROM 'stk_verified' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Payment request is not verified');
    END IF;
    IF COALESCE(p_result_code, -1) = 0 THEN
      IF length(v_ref) < 5 OR length(v_ref) > 40 OR v_phone = ''
         OR v_ref IS DISTINCT FROM public.normalize_mpesa_ref(v_payment.mpesa_ref)
         OR p_amount IS DISTINCT FROM v_payment.amount
         OR v_phone IS DISTINCT FROM public.normalize_mpesa_phone(v_payment.phone) THEN
        RETURN jsonb_build_object('ok', false, 'error', 'Payment details do not match the verified request');
      END IF;
    END IF;
    RETURN jsonb_build_object(
      'ok', true, 'already', true, 'payment_id', v_payment.id, 'period_end', v_payment.period_end::text
    );
  END IF;
  IF v_payment.status <> 'pending' OR v_payment.verified_by IS DISTINCT FROM 'stk' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payment request is not pending');
  END IF;
  IF COALESCE(p_result_code, -1) <> 0 THEN
    UPDATE public.payments SET status = 'failed' WHERE id = v_payment.id;
    RETURN jsonb_build_object('ok', true, 'status', 'failed', 'payment_id', v_payment.id);
  END IF;

  v_package := public.subscription_package(v_payment.package_id);
  IF v_package IS NULL OR v_payment.package_days IS DISTINCT FROM (v_package ->> 'days')::integer THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Legacy payment requires manual review');
  END IF;
  IF length(v_ref) < 5 OR length(v_ref) > 40 OR v_phone = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Receipt or phone is invalid');
  END IF;
  IF v_payment.amount <> (v_package ->> 'amount_ksh')::integer
     OR p_amount IS DISTINCT FROM v_payment.amount
     OR v_phone IS DISTINCT FROM public.normalize_mpesa_phone(v_payment.phone) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payment details do not match the request');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(v_ref)::bigint);
  IF EXISTS (SELECT 1 FROM public.payments
             WHERE public.normalize_mpesa_ref(mpesa_ref) = v_ref AND id <> v_payment.id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Receipt already used');
  END IF;

  v_period := public.apply_subscription_package(v_payment.bar_id, v_payment.package_id, v_now);
  UPDATE public.payments
    SET status = 'paid', mpesa_ref = v_ref, phone = v_phone,
        verified_by = 'stk_verified', period_start = (v_period ->> 'period_start')::bigint,
        period_end = (v_period ->> 'period_end')::bigint, reviewed_at = v_now,
        rejection_reason = NULL
    WHERE id = v_payment.id;
  RETURN jsonb_build_object(
    'ok', true, 'payment_id', v_payment.id, 'period_end', v_period ->> 'period_end',
    'already', false
  );
END;
$$;
REVOKE ALL ON FUNCTION public.apply_verified_stk_payment(text, integer, text, integer, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_verified_stk_payment(text, integer, text, integer, text)
  TO service_role;

-- Administrator review of a manual pending payment. Package-backed requests
-- use their original package. A legacy row without one needs an explicit
-- package choice and a matching amount; it is never auto-approved. STK rows
-- can only be completed by apply_verified_stk_payment after Daraja verification.
CREATE OR REPLACE FUNCTION public.review_manual_payment(
  p_payment_id text,
  p_action text,
  p_reason text,
  p_package_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_package jsonb;
  v_period jsonb;
  v_ref text;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_package_id text;
BEGIN
  IF NOT public.is_admin() THEN RAISE EXCEPTION 'Systems administrator access is required'; END IF;
  IF p_action NOT IN ('approve', 'reject') THEN RAISE EXCEPTION 'Choose approve or reject'; END IF;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment not found'; END IF;
  IF v_payment.status = 'paid' AND p_action = 'approve' THEN
    RETURN jsonb_build_object(
      'ok', true, 'already', true, 'payment_id', v_payment.id, 'period_end', v_payment.period_end::text
    );
  END IF;
  IF v_payment.status <> 'pending' THEN RAISE EXCEPTION 'Payment is not pending'; END IF;

  -- A pending STK request is not manual evidence. It must go through the
  -- verified callback path, even when an administrator knows its receipt.
  IF v_payment.verified_by IS NOT NULL AND v_payment.verified_by <> 'manual' THEN
    RAISE EXCEPTION 'STK payments require verified M-Pesa reconciliation';
  END IF;
  IF p_action = 'reject' THEN
    UPDATE public.payments
      SET status = 'rejected', reviewed_by = auth.uid()::text, reviewed_at = v_now,
          rejection_reason = left(COALESCE(p_reason, ''), 300)
      WHERE id = v_payment.id;
    RETURN jsonb_build_object('ok', true, 'payment_id', v_payment.id, 'status', 'rejected');
  END IF;
  v_package_id := COALESCE(p_package_id, v_payment.package_id);
  IF v_package_id IS NULL OR btrim(v_package_id) = '' THEN
    RAISE EXCEPTION 'Legacy payment requires an explicit package review; no access was changed';
  END IF;
  IF v_payment.package_id IS NOT NULL
     AND p_package_id IS NOT NULL
     AND p_package_id IS DISTINCT FROM v_payment.package_id THEN
    RAISE EXCEPTION 'Payment package cannot be changed during review';
  END IF;
  v_package := public.subscription_package(v_package_id);
  IF v_package IS NULL THEN RAISE EXCEPTION 'Choose a valid package'; END IF;
  IF v_payment.amount <> (v_package ->> 'amount_ksh')::integer THEN
    RAISE EXCEPTION 'Payment amount does not match its package';
  END IF;
  v_ref := public.normalize_mpesa_ref(v_payment.mpesa_ref);
  IF length(v_ref) < 5 OR length(v_ref) > 40 THEN
    RAISE EXCEPTION 'M-Pesa receipt code is required';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(v_ref)::bigint);
  IF EXISTS (SELECT 1 FROM public.payments
             WHERE public.normalize_mpesa_ref(mpesa_ref) = v_ref AND id <> v_payment.id) THEN
    RAISE EXCEPTION 'Receipt already used';
  END IF;

  v_period := public.apply_subscription_package(v_payment.bar_id, v_package_id, v_now);
  UPDATE public.payments
    SET status = 'paid', mpesa_ref = v_ref, package_id = v_package_id,
        package_days = (v_package ->> 'days')::integer, verified_by = 'admin',
        reviewed_by = auth.uid()::text, reviewed_at = v_now, rejection_reason = NULL,
        period_start = (v_period ->> 'period_start')::bigint,
        period_end = (v_period ->> 'period_end')::bigint
    WHERE id = v_payment.id;
  RETURN jsonb_build_object(
    'ok', true, 'payment_id', v_payment.id, 'status', 'paid',
    'package_id', v_package_id, 'period_end', v_period ->> 'period_end', 'already', false
  );
END;
$$;
REVOKE ALL ON FUNCTION public.review_manual_payment(text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_manual_payment(text, text, text, text)
  TO authenticated, service_role;

-- Keep the original three-argument RPC for older server callers. It can review
-- package-backed rows, but a legacy row still requires the explicit four-arg
-- form above.
CREATE OR REPLACE FUNCTION public.review_manual_payment(
  p_payment_id text,
  p_action text,
  p_reason text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN public.review_manual_payment(p_payment_id, p_action, p_reason, NULL);
END;
$$;
REVOKE ALL ON FUNCTION public.review_manual_payment(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_manual_payment(text, text, text)
  TO authenticated, service_role;

-- Retire old direct-confirm, monthly-plan, and unverified callback write paths.
-- Existing rows remain intact. The verified callback uses the service-only
-- function above instead of apply_mpesa_callback.
REVOKE ALL ON FUNCTION public.change_subscription_plan(text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.confirm_manual_payment(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.register_stk_payment(text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.apply_mpesa_callback(text, integer, text, integer, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.admin_set_subscription(text, text, integer, integer) FROM PUBLIC, anon, authenticated, service_role;

-- Server-mediated administrator support actions. The actor ID is supplied only
-- by a server function after it verifies the signed-in administrator; the old
-- auth.uid()-based function is not exposed to clients.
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
    v_end := greatest(v_now + 30 * 86400000, COALESCE(v_sub.current_period_end, 0),
      COALESCE(v_sub.trial_ends_at, 0));
    UPDATE public.subscriptions SET current_period_end = v_end,
      status = 'active', updated_at = v_now WHERE bar_id = p_bar_id;
  ELSIF p_action = 'suspend' THEN
    UPDATE public.subscriptions SET status = 'suspended', updated_at = v_now
      WHERE bar_id = p_bar_id;
  ELSIF p_action = 'renew' THEN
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

-- New bars start prepaid rather than receiving a monthly plan or automatic
-- trial. Keep the old arguments for RPC compatibility, but do not use them to
-- create a plan or payment preference.
CREATE OR REPLACE FUNCTION public.create_bar_account(p_name text, p_plan text DEFAULT 'small', p_pay_mode text DEFAULT 'manual')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid(); v_name text := left(btrim(COALESCE(p_name, '')), 60);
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
  INSERT INTO public.bar_meta (bar_id, open, last_sync) VALUES (v_bar_id, v_now, v_now);
  RETURN jsonb_build_object('bar_id', v_bar_id, 'bar_name', v_name, 'join_code', v_code, 'role', 'owner', 'prepaid_required', true);
END;
$$;
REVOKE ALL ON FUNCTION public.create_bar_account(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_bar_account(text, text, text) TO authenticated, service_role;

-- Replace the timed sale RPC as well as adding the trigger. The previous body
-- contained a seven-day subscription gate before shift selection; leaving that
-- gate in place would incorrectly block an already-open shift during the second
-- grace window. Replay detection remains before the access check so a retry of
-- an already-recorded operation stays idempotent.
CREATE OR REPLACE FUNCTION public.record_sale_timed(
  p_drink text,
  p_size text,
  p_qty integer,
  p_pay text,
  p_who text DEFAULT '',
  p_round text DEFAULT '',
  p_oid text DEFAULT '',
  p_phone text DEFAULT '',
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
  v_bar_id text; v_name text; v_drink public.drinks%ROWTYPE;
  v_shift public.shifts%ROWTYPE; v_cutover public.bar_money_cutover%ROWTYPE;
  v_size text := COALESCE(p_size, 'full'); v_pay text := COALESCE(p_pay, 'cash');
  v_who text := left(btrim(COALESCE(p_who, '')), 60);
  v_phone text := NULLIF(left(btrim(COALESCE(p_phone, '')), 20), '');
  v_qty integer := greatest(1, least(COALESCE(p_qty, 1), 100));
  v_rate integer; v_pour numeric(14,3); v_unit_cost numeric(14,6);
  v_now bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_now);
  v_access_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_sale_id bigint; v_existing jsonb; v_existing_type text; v_ledger_status text;
BEGIN
  IF v_occurred_at > v_now THEN RAISE EXCEPTION 'Sale time cannot be in the future'; END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);
  IF v_pay NOT IN ('cash', 'mpesa', 'deni', 'owner') THEN RAISE EXCEPTION 'Choose a valid payment type'; END IF;
  IF v_pay = 'deni' AND v_who = '' THEN RAISE EXCEPTION 'Enter the customer name'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload, type INTO v_existing, v_existing_type
      FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN
      IF v_existing_type IS DISTINCT FROM 'sale'
         OR COALESCE(v_existing ->> 'drink', '') IS DISTINCT FROM COALESCE(p_drink, '')
         OR COALESCE(v_existing ->> 'size', '') IS DISTINCT FROM COALESCE(v_size, '')
         OR COALESCE(v_existing ->> 'qty', '') IS DISTINCT FROM v_qty::text
         OR COALESCE(v_existing ->> 'pay', '') IS DISTINCT FROM COALESCE(v_pay, '')
         OR COALESCE(v_existing ->> 'who', '') IS DISTINCT FROM COALESCE(v_who, '')
         OR (v_existing ? 'phone' AND COALESCE(v_existing ->> 'phone', '') IS DISTINCT FROM COALESCE(v_phone, ''))
         OR (v_existing ? 'round' AND COALESCE(v_existing ->> 'round', '') IS DISTINCT FROM COALESCE(p_round, ''))
         OR (v_existing ? 'occurred_at' AND p_occurred_at IS NOT NULL
             AND (v_existing ->> 'occurred_at')::bigint IS DISTINCT FROM p_occurred_at)
         OR (v_existing ? 'shift_id' AND p_shift_id IS NOT NULL AND btrim(p_shift_id) <> ''
             AND v_existing ->> 'shift_id' IS DISTINCT FROM p_shift_id) THEN
        RAISE EXCEPTION 'Operation ID was already used for a different sale';
      END IF;
      RETURN jsonb_build_object('duplicate', true, 'sale_id', v_existing -> 'sale_id',
        'price', v_existing -> 'price', 'shift_id', v_existing -> 'shift_id',
        'occurred_at', v_existing -> 'occurred_at');
    END IF;
  END IF;

  v_shift := NULL;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' THEN
    SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Shift does not belong to this bar'; END IF;
  ELSE
    -- Select by the original occurrence, including a just-closed shift for an
    -- offline retry. Never fall back to another operator's open shift.
    SELECT * INTO v_shift FROM public.shifts
      WHERE bar_id = v_bar_id AND user_id = auth.uid()::text
        AND open_at <= v_occurred_at
        AND (close_at IS NULL OR v_occurred_at < close_at)
      ORDER BY open_at DESC LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Start a shift first'; END IF;
  END IF;
  PERFORM public._phase2_validate_entry_shift(v_shift, v_bar_id, v_occurred_at, auth.uid()::text);
  PERFORM public.assert_sale_subscription_access(
    v_bar_id, v_access_now, v_shift.id, v_shift.open_at, v_shift.close_at
  );

  SELECT * INTO v_drink FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  v_rate := public.portion_price_of(v_drink, v_size);
  v_pour := public.pour_units_of(v_drink, v_size, v_qty);
  IF COALESCE(v_rate, 0) <= 0 THEN RAISE EXCEPTION 'Set a price for this portion first'; END IF;
  IF v_pour <= 0 THEN RAISE EXCEPTION 'Choose a valid portion'; END IF;
  IF v_drink.stock_ml + 0.5 < v_pour THEN RAISE EXCEPTION 'Not enough stock for %', v_drink.name; END IF;
  v_unit_cost := public.stock_unit_cost(v_drink);

  INSERT INTO public.sales (
    bar_id, t, drink, size, qty, price, pay, who, note, uid, staff, round,
    pour_ml, cost_per_unit, shift_id, synced_at, operation_id
  ) VALUES (
    v_bar_id, v_occurred_at, v_drink.id, v_size, v_qty, v_rate * v_qty, v_pay, v_who,
    'Sale', auth.uid()::text, COALESCE(v_name, ''), COALESCE(p_round, ''), v_pour, v_unit_cost,
    v_shift.id, v_now, NULLIF(p_oid, '')
  ) RETURNING id INTO v_sale_id;
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_pour), sold_ml = sold_ml + v_pour
    WHERE id = v_drink.id AND bar_id = v_bar_id;
  IF v_pay = 'deni' THEN
    INSERT INTO public.debts (bar_id, name, amount, first_at, last_at, phone)
    VALUES (v_bar_id, v_who, v_rate * v_qty, v_occurred_at, v_occurred_at, v_phone)
    ON CONFLICT (bar_id, name) DO UPDATE SET amount = public.debts.amount + EXCLUDED.amount,
      first_at = least(COALESCE(public.debts.first_at, EXCLUDED.first_at), EXCLUDED.first_at),
      last_at = greatest(COALESCE(public.debts.last_at, 0), EXCLUDED.last_at),
      phone = COALESCE(EXCLUDED.phone, public.debts.phone);
    INSERT INTO public.regs (bar_id, name, cnt) VALUES (v_bar_id, v_who, 1)
    ON CONFLICT (bar_id, name) DO UPDATE SET cnt = public.regs.cnt + 1;
    INSERT INTO public.debt_entries (
      bar_id, t, kind, customer_name, amount, method, sale_id, uid, staff,
      shift_id, synced_at, operation_id
    ) VALUES (
      v_bar_id, v_occurred_at, 'charge', v_who, v_rate * v_qty, 'deni', v_sale_id,
      auth.uid()::text, COALESCE(v_name, ''), v_shift.id, v_now, NULLIF(p_oid, '')
    );
  END IF;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'sale', jsonb_build_object(
    'sale_id', v_sale_id, 'drink', v_drink.id, 'size', v_size, 'qty', v_qty,
    'price', v_rate * v_qty, 'pour_ml', v_pour, 'pay', v_pay, 'who', v_who,
    'phone', v_phone, 'round', COALESCE(p_round, ''),
    'occurred_at', v_occurred_at, 'synced_at', v_now, 'shift_id', v_shift.id
  ), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  UPDATE public.bar_meta SET last_sync = v_now WHERE bar_id = v_bar_id;

  SELECT * INTO v_cutover FROM public.bar_money_cutover WHERE bar_id = v_bar_id;
  IF NOT FOUND OR v_occurred_at < v_cutover.cutover_at THEN v_ledger_status := 'historical_only';
  ELSIF v_pay IN ('cash', 'mpesa') THEN v_ledger_status := 'recorded';
  ELSE v_ledger_status := 'not_applicable'; END IF;
  RETURN jsonb_build_object(
    'sale_id', v_sale_id, 'price', v_rate * v_qty, 'pour_ml', v_pour,
    'stock_ml', greatest(0, v_drink.stock_ml - v_pour), 'shift_id', v_shift.id,
    'occurred_at', v_occurred_at, 'synced_at', v_now, 'ledger_status', v_ledger_status
  );
END;
$$;
REVOKE ALL ON FUNCTION public.record_sale_timed(text, text, integer, text, text, text, text, text, bigint, bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_sale_timed(text, text, integer, text, text, text, text, text, bigint, bigint, text)
  TO authenticated, service_role;

-- Keep the legacy eight-argument entry point as a thin compatibility wrapper;
-- it must never retain the old monthly/subscription implementation.
CREATE OR REPLACE FUNCTION public.record_sale(
  p_drink text, p_size text, p_qty integer, p_pay text,
  p_who text DEFAULT '', p_round text DEFAULT '', p_oid text DEFAULT '',
  p_phone text DEFAULT ''
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN public.record_sale_timed(p_drink, p_size, p_qty, p_pay, p_who, p_round, p_oid, p_phone, NULL, NULL, NULL);
END;
$$;
REVOKE ALL ON FUNCTION public.record_sale(text, text, integer, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_sale(text, text, integer, text, text, text, text, text) TO authenticated, service_role;

-- Preserve the complete money-statement calculation under a private name and
-- put the owner-expiry guard in front of it. This avoids duplicating the ledger
-- query while ensuring direct RPC callers cannot bypass the report lock.
DO $rename_money_statement$
BEGIN
  IF to_regprocedure('public.get_money_statement(text,bigint,bigint)') IS NOT NULL
     AND to_regprocedure('public._prepaid_money_statement_legacy(text,bigint,bigint)') IS NULL THEN
    ALTER FUNCTION public.get_money_statement(text, bigint, bigint)
      RENAME TO _prepaid_money_statement_legacy;
  END IF;
END;
$rename_money_statement$;

CREATE OR REPLACE FUNCTION public.get_money_statement(
  p_bar_id text,
  p_from bigint,
  p_until bigint
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_access jsonb;
BEGIN
  IF p_bar_id IS NULL OR NOT public.is_bar_owner(p_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  v_access := public.subscription_access(p_bar_id, (extract(epoch from now()) * 1000)::bigint);
  IF COALESCE((v_access ->> 'owner_locked')::boolean, true) THEN
    RAISE EXCEPTION 'Subscription expired; owner desk and reports are locked';
  END IF;
  RETURN public._prepaid_money_statement_legacy(p_bar_id, p_from, p_until);
END;
$$;
REVOKE ALL ON FUNCTION public.get_money_statement(text, bigint, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_money_statement(text, bigint, bigint)
  TO authenticated, service_role;

COMMIT;
