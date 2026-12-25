-- Match the reviewed sale-trigger escape sequence exactly.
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
COMMIT;
