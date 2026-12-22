-- ------------------------------------------------------------------
-- 003_repair_return_and_shift_functions.sql
-- Repairs functions from 001/002 that fail at runtime. Verified
-- against the live schema (sales.id/t are bigint, sales has no
-- customer_name column, bars.owner_id is uuid, shifts.open_at is
-- bigint). Safe to run repeatedly.
-- ------------------------------------------------------------------

-- ------------------------------------------------------------------
-- 1. sale_age_hours: bigint id comparison + epoch-ms maths
--    Old body: WHERE id = p_sale_id (bigint = text → operator does
--    not exist) and v_sale.t AT TIME ZONE (bigint → error).
-- ------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.sale_age_hours(text);
CREATE OR REPLACE FUNCTION public.sale_age_hours(p_sale_id bigint)
RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_t bigint;
BEGIN
  SELECT t INTO v_t FROM public.sales WHERE id = p_sale_id LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- sales.t is epoch milliseconds; truncate to whole hours so a sale
  -- 24.9h old still counts as 24 (inside the 24-hour return window).
  RETURN (((extract(epoch from now()) * 1000)::bigint - v_t) / 3600000)::integer;
END;
$$;
REVOKE ALL ON FUNCTION public.sale_age_hours(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sale_age_hours(bigint) TO authenticated, service_role;

-- ------------------------------------------------------------------
-- 2. save_return: proper types, bar access, reversal row, reason audit
--    Old body failed on: id = p_sale_id (bigint = text), missing
--    sales.customer_name column, no bar-access check (any signed-in
--    user could return any bar's sale), no reversal sale row (so no
--    double-return guard and no history/CSV entry), and it credited
--    debt for cash sales. Rebuilt to mirror the working
--    public.record_return, plus reason/approval audit rows.
-- ------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.save_return(text, text, text);
CREATE OR REPLACE FUNCTION public.save_return(
  p_sale_id bigint,
  p_reason text,
  p_approved_by text DEFAULT ''
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text;
  v_original public.sales%ROWTYPE;
  v_drink public.drinks%ROWTYPE;
  v_return_id bigint;
  v_pour numeric(14,3) := 0;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_reason text := left(btrim(COALESCE(p_reason, '')), 120);
  v_approved text := left(btrim(COALESCE(p_approved_by, '')), 60);
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;

  SELECT * INTO v_original FROM public.sales
    WHERE id = p_sale_id AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND OR v_original.price <= 0 OR v_original.reverses_id IS NOT NULL
     OR left(v_original.drink, 1) = '_' THEN
    RAISE EXCEPTION 'Sale cannot be returned';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales WHERE reverses_id = v_original.id) THEN
    RAISE EXCEPTION 'This sale was already returned';
  END IF;
  IF COALESCE(public.sale_age_hours(p_sale_id), 0) > 24 THEN
    RAISE EXCEPTION 'Return window expired; returns only allowed within 24 hours of sale';
  END IF;

  SELECT * INTO v_drink FROM public.drinks WHERE id = v_original.drink AND bar_id = v_bar_id;
  IF FOUND THEN
    v_pour := CASE WHEN v_original.pour_ml > 0 THEN v_original.pour_ml
                   ELSE public.pour_units_of(v_drink, v_original.size, v_original.qty) END;
    UPDATE public.drinks SET stock_ml = stock_ml + v_pour,
      sold_ml = greatest(0, sold_ml - v_pour)
    WHERE id = v_drink.id AND bar_id = v_bar_id;
  END IF;

  INSERT INTO public.sales (bar_id, t, drink, size, qty, price, pay, who, note, uid, staff, round,
                            reverses_id, pour_ml, cost_per_unit)
  VALUES (v_bar_id, v_now, v_original.drink, v_original.size, v_original.qty, -v_original.price,
          v_original.pay, v_original.who,
          CASE WHEN v_reason = '' THEN 'Return' ELSE 'Return: ' || v_reason END,
          auth.uid()::text, COALESCE(v_name, ''), v_original.round, v_original.id, -v_pour,
          v_original.cost_per_unit)
  RETURNING id INTO v_return_id;

  IF v_original.pay = 'deni' AND v_original.who <> '' THEN
    UPDATE public.debts SET amount = greatest(0, amount - v_original.price)
      WHERE bar_id = v_bar_id AND name = v_original.who;
    INSERT INTO public.debt_entries (bar_id, t, kind, customer_name, amount, method, sale_id, note, uid, staff)
    VALUES (v_bar_id, v_now, 'return', v_original.who, -v_original.price, 'deni', v_return_id,
            v_reason, auth.uid()::text, COALESCE(v_name, ''));
  END IF;

  INSERT INTO public.returns (bar_id, t, kind, note, reason, approved_by, approved_at)
  VALUES (v_bar_id, v_now, 'sale_return', 'Return recorded', v_reason,
          CASE WHEN v_approved = '' THEN NULL ELSE v_approved END,
          CASE WHEN v_approved = '' THEN NULL ELSE v_now END);

  INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at)
  VALUES (v_bar_id, 'return_sale',
          jsonb_build_object('sale_id', v_return_id, 'reverses_id', v_original.id,
                             'drink', v_original.drink, 'pour_ml', -v_pour, 'reason', v_reason),
          auth.uid()::text, COALESCE(v_name, ''), v_now);

  RETURN jsonb_build_object('return_id', v_return_id, 'reverses_id', v_original.id,
                            'pour_ml', -v_pour, 'reason', v_reason);
END;
$$;
REVOKE ALL ON FUNCTION public.save_return(bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_return(bigint, text, text) TO authenticated, service_role;

-- ------------------------------------------------------------------
-- 3. shift_lock / shift_unlock: uuid owner check
--    Old body compared auth.uid()::text (text) with bars.owner_id
--    (uuid) → "operator does not exist: text <> uuid" on every call.
--    Also marked STABLE while performing UPDATEs.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shift_lock(p_shift_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_shift public.shifts%ROWTYPE;
  v_owner uuid;
BEGIN
  SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id FOR UPDATE;
  IF v_shift.id IS NULL THEN RAISE EXCEPTION 'Shift not found'; END IF;
  SELECT owner_id INTO v_owner FROM public.bars WHERE id = v_shift.bar_id;
  IF v_owner IS NULL OR auth.uid() IS NULL OR auth.uid() <> v_owner THEN
    RAISE EXCEPTION 'Only the bar owner can lock shifts';
  END IF;
  IF v_shift.status = 'locked' THEN
    RAISE EXCEPTION 'Shift is already locked';
  END IF;
  UPDATE public.shifts SET status = 'locked' WHERE id = p_shift_id;
  RETURN jsonb_build_object('locked', true, 'message', 'Shift locked by owner');
END;
$$;
REVOKE ALL ON FUNCTION public.shift_lock(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.shift_lock(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.shift_unlock(p_shift_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_shift public.shifts%ROWTYPE;
  v_owner uuid;
BEGIN
  SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id FOR UPDATE;
  IF v_shift.id IS NULL THEN RAISE EXCEPTION 'Shift not found'; END IF;
  SELECT owner_id INTO v_owner FROM public.bars WHERE id = v_shift.bar_id;
  IF v_owner IS NULL OR auth.uid() IS NULL OR auth.uid() <> v_owner THEN
    RAISE EXCEPTION 'Only the bar owner can unlock shifts';
  END IF;
  UPDATE public.shifts SET status = 'open' WHERE id = p_shift_id;
  RETURN jsonb_build_object('unlocked', true, 'message', 'Shift unlocked by owner');
END;
$$;
REVOKE ALL ON FUNCTION public.shift_unlock(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.shift_unlock(text) TO authenticated, service_role;

-- ------------------------------------------------------------------
-- 4. verify_shift_pin: drop the needless FOR UPDATE row lock (this
--    is a read-only check and used to block lock/unlock). Semantics
--    kept: no PIN set → TRUE (backwards compatible). Known limitation:
--    staff_pin_hash is compared as-is — hashing/throttling belongs to
--    the planned staff-PIN feature, not this repair.
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.verify_shift_pin(p_shift_id text, p_pin text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_shift public.shifts%ROWTYPE;
BEGIN
  SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id;
  IF v_shift.id IS NULL THEN RETURN FALSE; END IF;
  IF v_shift.staff_pin_hash = '' THEN RETURN TRUE; END IF;
  RETURN COALESCE(v_shift.staff_pin_hash = p_pin, false);
END;
$$;
REVOKE ALL ON FUNCTION public.verify_shift_pin(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.verify_shift_pin(text, text) TO authenticated, service_role;

-- ------------------------------------------------------------------
-- 5. shift_expected_totals: bigint timestamps + real owner/operator
--    check. Old body assigned bigint open_at into timestamptz
--    variables, compared bigint t with timestamptz, and selected
--    user_id from public.bars (no such column; wrong table).
-- ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shift_expected_totals(p_shift_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_operator text;
  v_open_at bigint;
  v_close_at bigint;
  v_owner uuid;
  v_allowed boolean;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_cash integer := 0;
  v_mpesa integer := 0;
  v_deni integer := 0;
  v_owner_takes integer := 0;
BEGIN
  SELECT bar_id, user_id, open_at, close_at
    INTO v_bar_id, v_operator, v_open_at, v_close_at
    FROM public.shifts WHERE id = p_shift_id;
  IF v_bar_id IS NULL THEN RAISE EXCEPTION 'Shift not found'; END IF;

  SELECT owner_id INTO v_owner FROM public.bars WHERE id = v_bar_id;
  v_allowed :=
    (v_owner IS NOT NULL AND auth.uid() IS NOT NULL AND auth.uid() = v_owner)
    OR (COALESCE(v_operator, '') <> '' AND auth.uid() IS NOT NULL
        AND v_operator = auth.uid()::text);
  IF NOT COALESCE(v_allowed, false) THEN
    RAISE EXCEPTION 'Not this shift''s operator';
  END IF;

  SELECT
    COALESCE(sum(CASE WHEN pay = 'cash' AND price > 0 AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'mpesa' AND price > 0 AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'deni' AND price > 0 THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'owner' THEN price ELSE 0 END), 0)
  INTO v_cash, v_mpesa, v_deni, v_owner_takes
  FROM public.sales
  WHERE bar_id = v_bar_id AND t >= v_open_at AND t < COALESCE(v_close_at, v_now);

  RETURN jsonb_build_object('expected_cash', v_cash, 'expected_mpesa', v_mpesa,
                            'expected_deni', v_deni, 'expected_owner', v_owner_takes);
END;
$$;
REVOKE ALL ON FUNCTION public.shift_expected_totals(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.shift_expected_totals(text) TO authenticated, service_role;
