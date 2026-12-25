-- Correct two function bodies to match the reviewed 016 migration exactly.
BEGIN;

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

COMMIT;
