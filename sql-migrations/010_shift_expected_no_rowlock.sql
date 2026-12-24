-- 010: fix the close-form prefill — shift_expected_totals never worked in
-- production.
--
-- The function is declared STABLE but its first SELECT took a row lock
-- (FOR UPDATE). PostgreSQL refuses row-locking statements inside
-- non-volatile functions:
--   ERROR: 0A000: SELECT FOR UPDATE is not allowed in a non-volatile
--   function
-- so every call failed, the client swallowed the error, and the
-- pre-filled expected cash / M-Pesa / debt figures silently vanished
-- from the End-shift dialog.
--
-- The lock was pointless anyway: this function only reads, and
-- record_shift (VOLATILE) takes its own FOR UPDATE when the shift is
-- actually closed. Drop the lock; keep STABLE (a pure read).
--
-- Applied to the live project (yaxpajwdpziyqqznkxwb) on 2026-12-22;
-- safe to re-run everywhere.

CREATE OR REPLACE FUNCTION public.shift_expected_totals(p_shift_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $function$
DECLARE
  v_bar_id text;
  -- bigint epoch-ms windows (see 009); no FOR UPDATE — a STABLE
  -- function may not take row locks (0A000).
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
    FROM public.shifts WHERE id = p_shift_id;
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
$function$;
REVOKE ALL ON FUNCTION public.shift_expected_totals(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.shift_expected_totals(text) TO authenticated, service_role;
