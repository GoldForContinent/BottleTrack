--007: honest handover — pre-filled expected totals + required variance note.
--
-- 1) shift_expected_totals: two real bugs fixed —
--      a) the operator check compared a SHIFT id against bars.id (never
--         matched, so the guard never fired and any signed-in user could
--         read any bar's expected till numbers);
--      b) v_bar_id was never assigned, so the sales sum matched nothing
--         and the function always returned zeros.
--    Now: bar taken from the shift row, operator = the shift's own user.
--
-- 2) record_shift (close): computes the expected cash/mpesa/deni for the
--    shift's window server-side. If any counted total differs from the
--    system's expectation, a short explanation (p_counts.variance_note)
--    is REQUIRED. The computed expectations and variances are merged
--    into close_counts so reports can show them later.
--    The client pre-fills the close form from shift_expected_totals —
--    the human still counts; the system does the math.
--
-- Signatures unchanged; safe to re-run.

CREATE OR REPLACE FUNCTION public.shift_expected_totals(p_shift_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_shift_open_at timestamptz;
  v_shift_close_at timestamptz;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_cash integer := 0;
  v_mpesa integer := 0;
  v_deni integer := 0;
  v_owner integer := 0;
BEGIN
  SELECT bar_id, open_at, close_at INTO v_bar_id, v_shift_open_at, v_shift_close_at
    FROM public.shifts WHERE id = p_shift_id FOR UPDATE;
  IF v_shift_open_at IS NULL THEN RAISE EXCEPTION 'Shift not found'; END IF;
  IF auth.uid()::text <> (SELECT user_id FROM public.shifts WHERE id = p_shift_id) THEN
    RAISE EXCEPTION 'Not this shift''s operator';
  END IF;

  SELECT COALESCE(sum(CASE WHEN pay = 'cash' AND price > 0 AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'mpesa' AND price > 0 AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'deni' AND price > 0 THEN price ELSE 0 END), 0),
    COALESCE(sum(CASE WHEN pay = 'owner' THEN price ELSE 0 END), 0)
  INTO v_cash, v_mpesa, v_deni, v_owner
  FROM public.sales
  WHERE bar_id = v_bar_id AND t >= v_shift_open_at AND t < COALESCE(v_shift_close_at, v_now);

  RETURN jsonb_build_object('expected_cash', v_cash, 'expected_mpesa', v_mpesa, 'expected_deni', v_deni, 'expected_owner', v_owner);
END;
$$;
REVOKE ALL ON FUNCTION public.shift_expected_totals(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.shift_expected_totals(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_shift(p_action text, p_id text DEFAULT '', p_counts jsonb DEFAULT '{}'::jsonb, p_cash integer DEFAULT 0, p_mpesa integer DEFAULT 0, p_debt integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_name text; v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_shift public.shifts%ROWTYPE;
  v_ec integer := 0; v_em integer := 0; v_ed integer := 0;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF p_action = 'open' THEN
    SELECT * INTO v_shift FROM public.shifts WHERE bar_id = v_bar_id AND user_id = auth.uid()::text AND close_at IS NULL ORDER BY open_at DESC LIMIT 1 FOR UPDATE;
    IF FOUND THEN RETURN jsonb_build_object('id', v_shift.id, 'open_at', v_shift.open_at, 'already_open', true); END IF;
    INSERT INTO public.shifts (bar_id, user_id, user_name, open_at) VALUES (v_bar_id, auth.uid()::text, COALESCE(v_name, ''), v_now) RETURNING * INTO v_shift;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'set_shift', jsonb_build_object('action', 'open', 'id', v_shift.id), auth.uid()::text, COALESCE(v_name, ''), v_now);
    RETURN jsonb_build_object('id', v_shift.id, 'open_at', v_shift.open_at);
  ELSIF p_action = 'close' THEN
    SELECT * INTO v_shift FROM public.shifts WHERE id = p_id AND bar_id = v_bar_id AND user_id = auth.uid()::text AND close_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Open shift not found'; END IF;
    -- Expected totals for this shift's window, computed server-side so the
    -- client cannot smuggle its own "expected" numbers past the check.
    SELECT
      COALESCE(sum(CASE WHEN pay = 'cash' AND price > 0 AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
      COALESCE(sum(CASE WHEN pay = 'mpesa' AND price > 0 AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0),
      COALESCE(sum(CASE WHEN pay = 'deni' AND price > 0 THEN price ELSE 0 END), 0)
    INTO v_ec, v_em, v_ed
    FROM public.sales
    WHERE bar_id = v_bar_id AND t >= v_shift.open_at AND t < v_now;
    IF (COALESCE(p_cash, 0) <> v_ec OR COALESCE(p_mpesa, 0) <> v_em OR COALESCE(p_debt, 0) <> v_ed)
       AND COALESCE(p_counts ->> 'variance_note', '') = '' THEN
      RAISE EXCEPTION 'Counted totals differ from the system — add a short explanation';
    END IF;
    UPDATE public.shifts SET close_at = v_now,
      close_counts = COALESCE(p_counts, '{}'::jsonb) || jsonb_build_object(
        'expected_cash', v_ec, 'expected_mpesa', v_em, 'expected_deni', v_ed,
        'variance_cash', COALESCE(p_cash, 0) - v_ec,
        'variance_mpesa', COALESCE(p_mpesa, 0) - v_em,
        'variance_deni', COALESCE(p_debt, 0) - v_ed),
      close_cash = greatest(0, COALESCE(p_cash, 0)), close_mpesa = greatest(0, COALESCE(p_mpesa, 0)), close_deni = greatest(0, COALESCE(p_debt, 0)) WHERE id = v_shift.id;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'set_shift', jsonb_build_object('action', 'close', 'id', v_shift.id), auth.uid()::text, COALESCE(v_name, ''), v_now);
    RETURN jsonb_build_object('id', v_shift.id, 'close_at', v_now);
  END IF;
  RAISE EXCEPTION 'Choose open or close';
END;
$$;
REVOKE ALL ON FUNCTION public.record_shift(text, text, jsonb, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_shift(text, text, jsonb, integer, integer, integer) TO authenticated, service_role;
