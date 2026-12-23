--009: the complete drawer cash equation — till restocks, owner cash takes,
-- cash debt repayments and cash refunds all finally count.
--
-- The physical drawer during a shift is:
--      opening drawer (carried cash from the previous shift + float)
--    + cash sales (net of cash refunds)
--    + cash debt repayments
--    - stock paid for with drawer cash
--    - owner cash takes
-- M-Pesa sales, deni (credit) and owner stock takes never touch drawer cash.
--
-- * restocks.paid_from_drawer / restocks.paid_cost — set when the restock
--   form says the money came out of the drawer.
-- * record_restock gains p_paid_from_drawer / p_paid_cost; the amount is
--   required when the payment is drawer cash. Shift gate from 006 kept.
-- * record_owner_cash_take — owner-only on purpose: a staff-recordable
--   "owner cash take" would be an invisible way to balance a shortage the
--   variance gate must catch. Deliberately not shift-gated (same class as
--   returns and debt payments): the row lands in whatever shift window is
--   open by time; if none is open, the next shift's counted float already
--   reflects the physical drawer.
-- * shift_expected_totals — full equation. ALSO fixes the 007 regression:
--   shifts.open_at/close_at are bigint (epoch ms), but 007/008 declared the
--   window variables timestamptz, which made this prefill call fail.
-- * record_shift (close) — the same equation server-side; stores
--   till_restocks and owner_cash_takes into close_counts for the handover
--   lines in the owner desk.
--
-- Safe to re-run: column adds are guarded, functions are CREATE OR REPLACE
-- (record_restock's signature changes, so the old signature is dropped).

-- ---------------------------------------------------------------------------
-- 1. Restocks: where the money came from
-- ---------------------------------------------------------------------------

ALTER TABLE public.restocks
  ADD COLUMN IF NOT EXISTS paid_from_drawer boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS paid_cost integer NOT NULL DEFAULT 0;

DROP FUNCTION IF EXISTS public.record_restock(text, numeric, text, text, text, numeric);
CREATE OR REPLACE FUNCTION public.record_restock(
  p_drink text, p_qty numeric, p_note text DEFAULT '', p_oid text DEFAULT '',
  p_supplier text DEFAULT '', p_unit_cost numeric DEFAULT NULL,
  p_paid_from_drawer boolean DEFAULT false, p_paid_cost integer DEFAULT 0
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_drink_row public.drinks%ROWTYPE;
  v_qty numeric(14,3) := greatest(0, COALESCE(p_qty, 0)); v_ml numeric(14,3);
  v_id text := gen_random_uuid()::text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_existing jsonb; v_till boolean := COALESCE(p_paid_from_drawer, false);
  v_paid integer := CASE WHEN v_till THEN greatest(0, COALESCE(p_paid_cost, 0)) ELSE 0 END;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF v_till AND v_paid <= 0 THEN RAISE EXCEPTION 'Enter the cash paid from the drawer'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN SELECT payload INTO v_existing FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1; IF FOUND THEN RETURN jsonb_build_object('duplicate', true); END IF; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.shifts
    WHERE bar_id = v_bar_id AND user_id = auth.uid()::text AND close_at IS NULL
  ) THEN RAISE EXCEPTION 'Start a shift first'; END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a stock quantity greater than zero'; END IF;
  SELECT * INTO v_drink_row FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  v_ml := CASE WHEN v_drink_row.keg = 1 THEN v_qty ELSE v_qty * v_drink_row.size END;
  INSERT INTO public.restocks (id, bar_id, drink, qty, t, note, supplier, unit_cost, paid_from_drawer, paid_cost)
  VALUES (v_id, v_bar_id, p_drink, v_qty, v_now, left(COALESCE(p_note, ''), 120),
          left(COALESCE(p_supplier, ''), 60), greatest(0, p_unit_cost), v_till, v_paid);
  UPDATE public.drinks SET stock_ml = stock_ml + v_ml WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'restock', jsonb_build_object('id', v_id, 'drink', p_drink, 'qty', v_qty,
    'note', left(COALESCE(p_note, ''), 120), 'supplier', left(COALESCE(p_supplier, ''), 60),
    'paid_from_drawer', v_till, 'paid_cost', v_paid),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('id', v_id, 'stock_ml', v_drink_row.stock_ml + v_ml,
    'paid_from_drawer', v_till, 'paid_cost', v_paid);
END;
$$;
REVOKE ALL ON FUNCTION public.record_restock(text, numeric, text, text, text, numeric, boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_restock(text, numeric, text, text, text, numeric, boolean, integer) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. Owner cash take — money physically out of the drawer
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_owner_cash_take(
  p_amount integer, p_note text DEFAULT '', p_oid text DEFAULT ''
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_role text;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_sale_id bigint; v_existing jsonb; v_note text;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  SELECT role INTO v_role FROM public.user_roles WHERE user_id = auth.uid();
  IF v_role <> 'owner' THEN RAISE EXCEPTION 'Only the owner can record a cash take'; END IF;
  IF COALESCE(p_amount, 0) <= 0 THEN RAISE EXCEPTION 'Enter an amount greater than zero'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload INTO v_existing FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN RETURN jsonb_build_object('duplicate', true, 'sale_id', v_existing ->> 'sale_id'); END IF;
  END IF;
  v_note := COALESCE(NULLIF(left(btrim(COALESCE(p_note, '')), 120), ''), 'Owner cash take');
  INSERT INTO public.sales (bar_id, t, drink, qty, price, pay, who, note, uid, staff)
  VALUES (v_bar_id, v_now, '_owner_cash', 1, p_amount, 'owner', '', v_note,
          auth.uid()::text, COALESCE(v_name, ''))
  RETURNING id INTO v_sale_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'owner_cash_take',
          jsonb_build_object('sale_id', v_sale_id, 'amount', p_amount, 'note', v_note),
          NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('sale_id', v_sale_id, 'amount', p_amount);
END;
$$;
REVOKE ALL ON FUNCTION public.record_owner_cash_take(integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_owner_cash_take(integer, text, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Expected totals — the full equation (and the bigint window fix)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.shift_expected_totals(p_shift_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  -- shifts.open_at / close_at are bigint epoch-ms; timestamptz here (007/008)
  -- made this function fail at runtime and broke the close-form prefill.
  v_shift_open_at bigint;
  v_shift_close_at bigint;
  v_float integer := 0;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_cash integer := 0;
  v_mpesa integer := 0;
  v_deni integer := 0;
  v_owner integer := 0;
  v_pay_cash integer := 0;
  v_pay_mpesa integer := 0;
  v_owner_cash integer := 0;
  v_till_restocks integer := 0;
BEGIN
  SELECT bar_id, open_at, close_at, open_float INTO v_bar_id, v_shift_open_at, v_shift_close_at, v_float
    FROM public.shifts WHERE id = p_shift_id FOR UPDATE;
  IF v_shift_open_at IS NULL THEN RAISE EXCEPTION 'Shift not found'; END IF;
  IF auth.uid()::text <> (SELECT user_id FROM public.shifts WHERE id = p_shift_id) THEN
    RAISE EXCEPTION 'Not this shift''s operator';
  END IF;

  -- Drink rows are summed with their sign, so a cash/mpesa refund (negative
  -- row) correctly comes out. Deni is net credit issued; owner rows are net
  -- owner takes (stock value + cash takes).
  SELECT
    COALESCE(sum(CASE WHEN pay = 'cash' AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'mpesa' AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'deni' THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'owner' THEN price ELSE 0 END), 0)
  INTO v_cash, v_mpesa, v_deni, v_owner
  FROM public.sales
  WHERE bar_id = v_bar_id AND t >= v_shift_open_at AND t < COALESCE(v_shift_close_at, v_now);

  -- Debt repayments ('_pay') are money in that is not a drink sale: it
  -- physically enters the drawer (cash) or the phone (M-Pesa).
  SELECT
    COALESCE(sum(CASE WHEN pay = 'cash' THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'mpesa' THEN price ELSE 0 END), 0)
  INTO v_pay_cash, v_pay_mpesa
  FROM public.sales
  WHERE bar_id = v_bar_id AND drink = '_pay'
    AND t >= v_shift_open_at AND t < COALESCE(v_shift_close_at, v_now);

  -- Owner cash takes: money physically out of the drawer.
  SELECT COALESCE(sum(price), 0) INTO v_owner_cash
  FROM public.sales
  WHERE bar_id = v_bar_id AND drink = '_owner_cash'
    AND t >= v_shift_open_at AND t < COALESCE(v_shift_close_at, v_now);

  -- Stock bought with drawer cash: money physically out of the drawer.
  SELECT COALESCE(sum(paid_cost), 0) INTO v_till_restocks
  FROM public.restocks
  WHERE bar_id = v_bar_id AND paid_from_drawer
    AND t >= v_shift_open_at AND t < COALESCE(v_shift_close_at, v_now);

  -- The float includes cash carried over from the previous shift; it is
  -- physical cash and belongs in the expected drawer total.
  v_cash := v_cash + v_pay_cash + COALESCE(v_float, 0) - v_owner_cash - v_till_restocks;
  v_mpesa := v_mpesa + v_pay_mpesa;

  RETURN jsonb_build_object(
    'expected_cash', v_cash, 'expected_mpesa', v_mpesa,
    'expected_deni', v_deni, 'expected_owner', v_owner,
    'till_restocks', v_till_restocks, 'owner_cash', v_owner_cash);
END;
$$;
REVOKE ALL ON FUNCTION public.shift_expected_totals(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.shift_expected_totals(text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. record_shift — open unchanged; close runs the same equation server-side
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_shift(p_action text, p_id text DEFAULT '', p_counts jsonb DEFAULT '{}'::jsonb, p_cash integer DEFAULT 0, p_mpesa integer DEFAULT 0, p_debt integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_name text; v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_shift public.shifts%ROWTYPE;
  v_ec integer := 0; v_em integer := 0; v_ed integer := 0; v_float integer := 0;
  v_pc integer := 0; v_pm integer := 0; v_oc integer := 0; v_tr integer := 0;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF p_action = 'open' THEN
    SELECT * INTO v_shift FROM public.shifts WHERE bar_id = v_bar_id AND user_id = auth.uid()::text AND close_at IS NULL ORDER BY open_at DESC LIMIT 1 FOR UPDATE;
    IF FOUND THEN RETURN jsonb_build_object('id', v_shift.id, 'open_at', v_shift.open_at, 'already_open', true); END IF;
    IF COALESCE(p_counts ->> 'open_float', '') ~ '^[0-9]+$' THEN
      v_float := (p_counts ->> 'open_float')::integer;
    END IF;
    INSERT INTO public.shifts (bar_id, user_id, user_name, open_at, open_float) VALUES (v_bar_id, auth.uid()::text, COALESCE(v_name, ''), v_now, v_float) RETURNING * INTO v_shift;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'set_shift', jsonb_build_object('action', 'open', 'id', v_shift.id, 'open_float', v_float), auth.uid()::text, COALESCE(v_name, ''), v_now);
    RETURN jsonb_build_object('id', v_shift.id, 'open_at', v_shift.open_at, 'open_float', v_float);
  ELSIF p_action = 'close' THEN
    SELECT * INTO v_shift FROM public.shifts WHERE id = p_id AND bar_id = v_bar_id AND user_id = auth.uid()::text AND close_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Open shift not found'; END IF;
    -- Expected totals for this shift's window, computed server-side so the
    -- client cannot smuggle its own "expected" numbers past the check.
    -- Same equation as shift_expected_totals (keep the two in step).
    SELECT
      COALESCE(sum(CASE WHEN pay = 'cash' AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
      COALESCE(sum(CASE WHEN pay = 'mpesa' AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
      COALESCE(sum(CASE WHEN pay = 'deni' THEN price ELSE 0 END), 0)
    INTO v_ec, v_em, v_ed
    FROM public.sales
    WHERE bar_id = v_bar_id AND t >= v_shift.open_at AND t < v_now;
    SELECT
      COALESCE(sum(CASE WHEN pay = 'cash' THEN price ELSE 0 END), 0),
      COALESCE(sum(CASE WHEN pay = 'mpesa' THEN price ELSE 0 END), 0)
    INTO v_pc, v_pm
    FROM public.sales
    WHERE bar_id = v_bar_id AND drink = '_pay' AND t >= v_shift.open_at AND t < v_now;
    SELECT COALESCE(sum(price), 0) INTO v_oc
    FROM public.sales
    WHERE bar_id = v_bar_id AND drink = '_owner_cash' AND t >= v_shift.open_at AND t < v_now;
    SELECT COALESCE(sum(paid_cost), 0) INTO v_tr
    FROM public.restocks
    WHERE bar_id = v_bar_id AND paid_from_drawer AND t >= v_shift.open_at AND t < v_now;
    -- Drawer equation: float (incl. carried cash) + sales + repayments
    -- - owner cash takes - till restocks.
    v_ec := v_ec + v_pc + COALESCE(v_shift.open_float, 0) - v_oc - v_tr;
    v_em := v_em + v_pm;
    IF (COALESCE(p_cash, 0) <> v_ec OR COALESCE(p_mpesa, 0) <> v_em OR COALESCE(p_debt, 0) <> v_ed)
       AND COALESCE(p_counts ->> 'variance_note', '') = '' THEN
      RAISE EXCEPTION 'Counted totals differ from the system — add a short explanation';
    END IF;
    UPDATE public.shifts SET close_at = v_now,
      close_counts = COALESCE(p_counts, '{}'::jsonb) || jsonb_build_object(
        'open_float', COALESCE(v_shift.open_float, 0),
        'expected_cash', v_ec, 'expected_mpesa', v_em, 'expected_deni', v_ed,
        'variance_cash', COALESCE(p_cash, 0) - v_ec,
        'variance_mpesa', COALESCE(p_mpesa, 0) - v_em,
        'variance_deni', COALESCE(p_debt, 0) - v_ed,
        'till_restocks', v_tr, 'owner_cash_takes', v_oc),
      close_cash = greatest(0, COALESCE(p_cash, 0)), close_mpesa = greatest(0, COALESCE(p_mpesa, 0)), close_deni = greatest(0, COALESCE(p_debt, 0)) WHERE id = v_shift.id;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'set_shift', jsonb_build_object('action', 'close', 'id', v_shift.id), auth.uid()::text, COALESCE(v_name, ''), v_now);
    RETURN jsonb_build_object('id', v_shift.id, 'close_at', v_now);
  END IF;
  RAISE EXCEPTION 'Choose open or close';
END;
$$;
REVOKE ALL ON FUNCTION public.record_shift(text, text, jsonb, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_shift(text, text, jsonb, integer, integer, integer) TO authenticated, service_role;
