-- 033: Preserve opening M-Pesa on legacy shifts.
--
-- Before this migration, record_shift saved only open_float for a legacy bar
-- and discarded the separately submitted counts.mpesa value. The UI therefore
-- showed Cash correctly but calculated the next shift's opening M-Pesa as zero.
-- New legacy shifts retain open_mpesa, and the legacy expected-total equation
-- includes it. open_cash stays NULL on legacy shifts so their existing
-- count-first staff flow is not accidentally switched to Phase 2.
--
-- Existing rows are deliberately not backfilled: a missing historical opening
-- count cannot be inferred safely from a different shift or from sales.

BEGIN;

CREATE OR REPLACE FUNCTION public._phase2_expected_for_shift(p_shift_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_shift public.shifts%ROWTYPE;
  v_cutover public.bar_money_cutover%ROWTYPE;
  v_phase2 boolean := false;
  v_until bigint;
  v_cash bigint := 0;
  v_mpesa bigint := 0;
  v_debt bigint := 0;
  v_debt_change bigint := 0;
  v_owner bigint := 0;
  v_owner_cash bigint := 0;
  v_till bigint := 0;
  v_revisions bigint := 0;
BEGIN
  SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Shift not found'; END IF;
  SELECT * INTO v_cutover FROM public.bar_money_cutover WHERE bar_id = v_shift.bar_id;
  v_phase2 := v_cutover.bar_id IS NOT NULL AND v_shift.open_at >= v_cutover.cutover_at;
  v_until := COALESCE(v_shift.close_at, (extract(epoch from now()) * 1000)::bigint);

  IF NOT v_phase2 THEN
    -- Preserve the established pre-cutover equation for old shifts.
    SELECT COALESCE(sum(CASE WHEN pay = 'cash' AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0)
      INTO v_cash FROM public.sales
      WHERE bar_id = v_shift.bar_id AND t >= v_shift.open_at AND t < v_until;
    SELECT COALESCE(sum(CASE WHEN pay = 'mpesa' AND left(drink, 1) <> '_' THEN price ELSE 0 END), 0)
      INTO v_mpesa FROM public.sales
      WHERE bar_id = v_shift.bar_id AND t >= v_shift.open_at AND t < v_until;
    SELECT COALESCE(sum(CASE WHEN pay = 'deni' THEN price ELSE 0 END), 0)
      INTO v_debt FROM public.sales
      WHERE bar_id = v_shift.bar_id AND t >= v_shift.open_at AND t < v_until;
    SELECT COALESCE(sum(CASE WHEN pay = 'owner' THEN price ELSE 0 END), 0)
      INTO v_owner FROM public.sales
      WHERE bar_id = v_shift.bar_id AND t >= v_shift.open_at AND t < v_until;
    SELECT COALESCE(sum(price), 0) INTO v_owner_cash FROM public.sales
      WHERE bar_id = v_shift.bar_id AND drink = '_owner_cash'
        AND t >= v_shift.open_at AND t < v_until;
    SELECT COALESCE(sum(price), 0) INTO v_till FROM public.sales
      WHERE bar_id = v_shift.bar_id AND drink = '_pay' AND pay = 'cash'
        AND t >= v_shift.open_at AND t < v_until;
    v_cash := v_cash + v_till + COALESCE(v_shift.open_float, 0) - v_owner_cash;
    -- Legacy shifts can carry a separately counted M-Pesa opening balance.
    v_mpesa := v_mpesa + COALESCE(v_shift.open_mpesa, 0)
      + COALESCE((SELECT sum(price) FROM public.sales
      WHERE bar_id = v_shift.bar_id AND drink = '_pay' AND pay = 'mpesa'
        AND t >= v_shift.open_at AND t < v_until), 0);
    SELECT COALESCE(sum(paid_cost), 0) INTO v_till FROM public.restocks
      WHERE bar_id = v_shift.bar_id AND paid_from_drawer
        AND t >= v_shift.open_at AND t < v_until;
    v_cash := v_cash - v_till;
    v_debt_change := v_debt;
  ELSE
    -- A transfer is one immutable source row with two statement legs. Include
    -- both legs here as well as in get_money_statement.
    WITH legs AS (
      SELECT account AS leg_account, amount AS effect
      FROM public.money_entries
      WHERE bar_id = v_shift.bar_id AND shift_id = v_shift.id
      UNION ALL
      SELECT counter_account, -amount
      FROM public.money_entries
      WHERE bar_id = v_shift.bar_id AND shift_id = v_shift.id
        AND category = 'Moved between cash and M-Pesa' AND counter_account IS NOT NULL
    )
    SELECT COALESCE(sum(effect) FILTER (WHERE leg_account = 'cash'), 0),
      COALESCE(sum(effect) FILTER (WHERE leg_account = 'mpesa'), 0)
      INTO v_cash, v_mpesa FROM legs;
    v_cash := v_cash + COALESCE(v_shift.open_cash, 0);
    v_mpesa := v_mpesa + COALESCE(v_shift.open_mpesa, 0);

    -- Debt is the outstanding customer balance at handover. debt_entries
    -- stores charges positive and payments/returns negative.
    SELECT COALESCE(sum(amount), 0) INTO v_debt_change FROM public.debt_entries
      WHERE bar_id = v_shift.bar_id AND shift_id = v_shift.id;
    v_debt := COALESCE(v_shift.open_debt, 0) + v_debt_change;

    SELECT COALESCE(sum(amount), 0) INTO v_till FROM public.money_entries
      WHERE bar_id = v_shift.bar_id AND shift_id = v_shift.id
        AND account = 'cash' AND category = 'Stock bought';
    SELECT COALESCE(sum(amount), 0) INTO v_owner_cash FROM public.money_entries
      WHERE bar_id = v_shift.bar_id AND shift_id = v_shift.id
        AND account = 'cash' AND category = 'Owner took';
    SELECT COUNT(*) INTO v_revisions FROM public.shift_count_revisions
      WHERE shift_id = v_shift.id;
  END IF;

  RETURN jsonb_build_object(
    'shift_id', v_shift.id,
    'open_at', v_shift.open_at,
    'close_at', v_shift.close_at,
    'expected_cash', v_cash,
    'expected_mpesa', v_mpesa,
    'expected_deni', v_debt,
    'expected_debt', v_debt,
    'expected_debt_change', v_debt_change,
    'open_cash', COALESCE(v_shift.open_cash, 0),
    'open_mpesa', COALESCE(v_shift.open_mpesa, 0),
    'open_debt', COALESCE(v_shift.open_debt, 0),
    'open_float', COALESCE(v_shift.open_float, 0),
    'till_restocks', v_till,
    'owner_cash', v_owner_cash,
    'expected_owner', v_owner,
    'variance_adjustments', v_revisions,
    'phase2', v_phase2
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_shift(
  p_action text,
  p_id text DEFAULT '',
  p_counts jsonb DEFAULT '{}'::jsonb,
  p_cash integer DEFAULT 0,
  p_mpesa integer DEFAULT 0,
  p_debt integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_shift public.shifts%ROWTYPE;
  v_cutover public.bar_money_cutover%ROWTYPE;
  v_phase2 boolean := false;
  v_float bigint := 0;
  v_open_cash bigint := 0;
  v_open_mpesa bigint := 0;
  v_open_debt bigint := 0;
  v_expected jsonb;
  v_ec bigint;
  v_em bigint;
  v_ed bigint;
  v_revision integer;
  v_operation_id text;
  v_existing_count public.shift_count_revisions%ROWTYPE;
  v_counts jsonb := CASE WHEN jsonb_typeof(p_counts) = 'object' THEN p_counts ELSE '{}'::jsonb END;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;
  SELECT * INTO v_cutover FROM public.bar_money_cutover WHERE bar_id = v_bar_id;
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);

  IF p_action = 'open' THEN
    PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);
    SELECT * INTO v_shift FROM public.shifts
      WHERE bar_id = v_bar_id AND user_id = auth.uid()::text AND close_at IS NULL
      ORDER BY open_at DESC LIMIT 1 FOR UPDATE;
    IF FOUND THEN
      RETURN jsonb_build_object('id', v_shift.id, 'open_at', v_shift.open_at, 'already_open', true);
    END IF;
    v_phase2 := v_cutover.bar_id IS NOT NULL;
    IF v_phase2 THEN
      IF COALESCE(v_counts ->> 'cash', '') !~ '^[0-9]+$'
         OR COALESCE(v_counts ->> 'mpesa', '') !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'Enter the counted opening Cash and M-Pesa balances';
      END IF;
      v_open_cash := (v_counts ->> 'cash')::bigint;
      v_open_mpesa := (v_counts ->> 'mpesa')::bigint;
      v_float := v_open_cash;
      SELECT COALESCE(sum(amount), 0) INTO v_open_debt FROM public.debts WHERE bar_id = v_bar_id;
    ELSE
      -- Legacy bars still use open_float for Cash, but the UI also submits
      -- a separate opening M-Pesa count. Persist it instead of dropping it;
      -- open_cash remains NULL so the legacy count-first flow is unchanged.
      v_float := COALESCE((v_counts ->> 'open_float')::bigint, 0);
      IF COALESCE(NULLIF(v_counts ->> 'mpesa', ''), '0') !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'Enter a valid opening M-Pesa balance';
      END IF;
      v_open_mpesa := COALESCE(NULLIF(v_counts ->> 'mpesa', ''), '0')::bigint;
    END IF;
    INSERT INTO public.shifts (
      bar_id, user_id, user_name, open_at, open_float,
      open_cash, open_mpesa, open_debt, open_counted_at, open_reason
    ) VALUES (
      v_bar_id, auth.uid()::text, COALESCE(v_name, ''), v_now, v_float,
      CASE WHEN v_phase2 THEN v_open_cash ELSE NULL END,
      v_open_mpesa,
      CASE WHEN v_phase2 THEN v_open_debt ELSE NULL END,
      CASE WHEN v_phase2 THEN v_now ELSE NULL END,
      CASE WHEN v_phase2 THEN COALESCE(NULLIF(left(btrim(v_counts ->> 'reason'), 300), ''), 'Opening count') ELSE '' END
    ) RETURNING * INTO v_shift;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at)
    VALUES (v_bar_id, 'set_shift', jsonb_build_object(
      'action', 'open', 'id', v_shift.id, 'open_float', v_float,
      'open_cash', CASE WHEN v_phase2 THEN v_open_cash ELSE NULL END,
      'open_mpesa', v_open_mpesa,
      'open_debt', CASE WHEN v_phase2 THEN v_open_debt ELSE NULL END,
      'phase2', v_phase2
    ), auth.uid()::text, COALESCE(v_name, ''), v_now);
    RETURN jsonb_build_object(
      'id', v_shift.id, 'open_at', v_shift.open_at, 'open_float', v_float,
      'open_cash', v_open_cash, 'open_mpesa', v_open_mpesa, 'open_debt', v_open_debt,
      'phase2', v_phase2
    );

  ELSIF p_action = 'close' THEN
    SELECT * INTO v_shift FROM public.shifts
      WHERE id = p_id AND bar_id = v_bar_id AND close_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Open shift not found'; END IF;
    IF v_shift.user_id IS DISTINCT FROM auth.uid()::text AND NOT public.is_bar_owner(v_bar_id) THEN
      RAISE EXCEPTION 'Not this shift''s operator';
    END IF;
    v_phase2 := v_cutover.bar_id IS NOT NULL AND v_shift.open_at >= v_cutover.cutover_at;
    IF v_phase2 AND NOT public.is_bar_owner(v_bar_id)
       AND NOT EXISTS (SELECT 1 FROM public.shift_count_revisions WHERE shift_id = v_shift.id) THEN
      RAISE EXCEPTION 'Save a physical count before closing this shift';
    END IF;
    v_expected := public._phase2_expected_for_shift(v_shift.id);
    v_ec := (v_expected ->> 'expected_cash')::bigint;
    v_em := (v_expected ->> 'expected_mpesa')::bigint;
    v_ed := (v_expected ->> 'expected_debt')::bigint;
    IF COALESCE(p_cash, 0) < 0 OR COALESCE(p_mpesa, 0) < 0 OR COALESCE(p_debt, 0) < 0 THEN
      RAISE EXCEPTION 'Counts cannot be negative';
    END IF;
    IF (COALESCE(p_cash, 0) <> v_ec OR COALESCE(p_mpesa, 0) <> v_em OR COALESCE(p_debt, 0) <> v_ed)
       AND btrim(COALESCE(v_counts ->> 'variance_note', '')) = '' THEN
      RAISE EXCEPTION 'Counted totals differ from the system — add a short explanation';
    END IF;
    UPDATE public.shifts SET close_at = v_now,
      close_counts = COALESCE(v_counts, '{}'::jsonb) || jsonb_build_object(
        'open_float', COALESCE(v_shift.open_float, 0),
        'open_cash', COALESCE(v_shift.open_cash, 0),
        'open_mpesa', COALESCE(v_shift.open_mpesa, 0),
        'open_debt', COALESCE(v_shift.open_debt, 0),
        'expected_cash', v_ec, 'expected_mpesa', v_em,
        'expected_deni', v_ed, 'expected_debt', v_ed,
        'variance_cash', COALESCE(p_cash, 0) - v_ec,
        'variance_mpesa', COALESCE(p_mpesa, 0) - v_em,
        'variance_deni', COALESCE(p_debt, 0) - v_ed,
        'variance_debt', COALESCE(p_debt, 0) - v_ed,
        'late_entries', 0, 'phase2', v_phase2
      ),
      close_cash = COALESCE(p_cash, 0), close_mpesa = COALESCE(p_mpesa, 0),
      close_deni = COALESCE(p_debt, 0)
      WHERE id = v_shift.id;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at)
    VALUES (v_bar_id, 'set_shift', jsonb_build_object(
      'action', 'close', 'id', v_shift.id, 'phase2', v_phase2
    ), auth.uid()::text, COALESCE(v_name, ''), v_now);
    RETURN jsonb_build_object(
      'id', v_shift.id, 'close_at', v_now, 'phase2', v_phase2,
      'cash', p_cash, 'mpesa', p_mpesa, 'debt', p_debt
    );

  ELSIF p_action = 'count' THEN
    SELECT * INTO v_shift FROM public.shifts
      WHERE id = p_id AND bar_id = v_bar_id AND close_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Open shift not found'; END IF;
    IF v_shift.user_id IS DISTINCT FROM auth.uid()::text AND NOT public.is_bar_owner(v_bar_id) THEN
      RAISE EXCEPTION 'Not this shift''s operator';
    END IF;
    v_phase2 := v_cutover.bar_id IS NOT NULL AND v_shift.open_at >= v_cutover.cutover_at;
    IF NOT v_phase2 THEN RAISE EXCEPTION 'Count revisions start with the Phase 2 shift'; END IF;
    IF COALESCE(p_cash, -1) < 0 OR COALESCE(p_mpesa, -1) < 0 OR COALESCE(p_debt, -1) < 0 THEN
      RAISE EXCEPTION 'Counts cannot be negative';
    END IF;
    v_operation_id := NULLIF(btrim(COALESCE(v_counts ->> 'operation_id', '')), '');
    IF v_operation_id IS NOT NULL THEN
      SELECT * INTO v_existing_count FROM public.shift_count_revisions
        WHERE bar_id = v_bar_id AND operation_id = v_operation_id;
      IF FOUND THEN
        IF v_existing_count.shift_id IS DISTINCT FROM p_id
           OR v_existing_count.counted_cash IS DISTINCT FROM COALESCE(p_cash, 0)
           OR v_existing_count.counted_mpesa IS DISTINCT FROM COALESCE(p_mpesa, 0)
           OR v_existing_count.counted_debt IS DISTINCT FROM COALESCE(p_debt, 0)
           OR v_existing_count.reason IS DISTINCT FROM left(COALESCE(v_counts ->> 'reason', ''), 300) THEN
          RAISE EXCEPTION 'Operation ID was already used for a different count';
        END IF;
        RETURN jsonb_build_object('duplicate', true, 'shift_id', v_existing_count.shift_id,
          'revision', v_existing_count.revision);
      END IF;
    END IF;
    v_expected := public._phase2_expected_for_shift(p_id);
    v_ec := (v_expected ->> 'expected_cash')::bigint;
    v_em := (v_expected ->> 'expected_mpesa')::bigint;
    v_ed := (v_expected ->> 'expected_debt')::bigint;
    SELECT COALESCE(max(revision), 0) INTO v_revision
      FROM public.shift_count_revisions WHERE shift_id = p_id;
    v_revision := v_revision + 1;
    v_operation_id := COALESCE(v_operation_id, p_id || ':count:' || v_revision);
    INSERT INTO public.shift_count_revisions (
      shift_id, bar_id, revision, expected_cash, expected_mpesa, expected_debt,
      counted_cash, counted_mpesa, counted_debt, variance_cash, variance_mpesa, variance_debt,
      reason, user_id, user_name, occurred_at, operation_id
    ) VALUES (
      p_id, v_bar_id, v_revision, v_ec, v_em, v_ed, p_cash, p_mpesa, p_debt,
      p_cash - v_ec, p_mpesa - v_em, p_debt - v_ed,
      left(COALESCE(v_counts ->> 'reason', ''), 300), auth.uid()::text, COALESCE(v_name, ''),
      v_now, v_operation_id
    );
    UPDATE public.shifts SET count_revision = v_revision WHERE id = p_id;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at)
    VALUES (v_bar_id, 'shift_count', jsonb_build_object(
      'shift_id', p_id, 'revision', v_revision, 'cash', p_cash, 'mpesa', p_mpesa,
      'debt', p_debt, 'reason', left(COALESCE(v_counts ->> 'reason', ''), 300)
    ), auth.uid()::text, COALESCE(v_name, ''), v_now);
    RETURN jsonb_build_object(
      'shift_id', p_id, 'revision', v_revision,
      'expected_cash', v_ec, 'expected_mpesa', v_em, 'expected_debt', v_ed,
      'variance_cash', p_cash - v_ec, 'variance_mpesa', p_mpesa - v_em,
      'variance_debt', p_debt - v_ed
    );
  END IF;
  RAISE EXCEPTION 'Choose open, count, or close';
END;
$$;

REVOKE ALL ON FUNCTION public._phase2_expected_for_shift(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.record_shift(text, text, jsonb, integer, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._phase2_expected_for_shift(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_shift(text, text, jsonb, integer, integer, integer) TO authenticated, service_role;

COMMIT;
