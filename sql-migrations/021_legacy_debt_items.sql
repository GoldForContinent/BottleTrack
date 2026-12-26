-- 021: itemized legacy manual-book debt entries without stock consumption.
--
-- These entries represent stock that was already sold or used before
-- BottleTrack was introduced. They increase the customer's historical debt
-- balance only; they must never decrement or otherwise change current stock.
-- The existing timed debt function remains the compatibility path for normal
-- debt adjustments and payments.

BEGIN;

ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS legacy_items jsonb;
ALTER TABLE public.debt_entries ADD COLUMN IF NOT EXISTS legacy_items jsonb;

CREATE OR REPLACE FUNCTION public.adjust_legacy_debt_timed(
  p_name text,
  p_items jsonb,
  p_oid text DEFAULT '',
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
  v_bar_id text;
  v_input_items jsonb := COALESCE(p_items, '[]'::jsonb);
  v_items jsonb := '[]'::jsonb;
  v_item jsonb;
  v_description text;
  v_quantity_number numeric;
  v_amount_number numeric;
  v_quantity integer;
  v_amount integer;
  v_total numeric := 0;
  v_total_integer integer;
  v_note text := '';
  v_result jsonb;
  v_existing jsonb;
BEGIN
  IF jsonb_typeof(v_input_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Legacy debt items must be an array';
  END IF;
  IF jsonb_array_length(v_input_items) = 0 THEN
    RAISE EXCEPTION 'Add at least one book entry';
  END IF;
  IF jsonb_array_length(v_input_items) > 50 THEN
    RAISE EXCEPTION 'Add no more than 50 book entries at a time';
  END IF;

  -- Canonicalize the payload so retries with the same operation ID compare
  -- the actual book entries, not JSON formatting or extra client fields.
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_input_items) LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Each legacy debt entry must be an object';
    END IF;
    IF jsonb_typeof(v_item->'description') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_item->'quantity') IS DISTINCT FROM 'number'
       OR jsonb_typeof(v_item->'amount') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Each book entry needs a description, quantity and amount';
    END IF;

    v_description := btrim(v_item->>'description');
    v_quantity_number := (v_item->>'quantity')::numeric;
    v_amount_number := (v_item->>'amount')::numeric;

    IF v_description = '' OR length(v_description) > 120 THEN
      RAISE EXCEPTION 'Book entry descriptions must be between 1 and 120 characters';
    END IF;
    IF v_quantity_number <= 0 OR v_quantity_number > 1000000
       OR v_quantity_number <> trunc(v_quantity_number) THEN
      RAISE EXCEPTION 'Book entry quantities must be positive whole numbers';
    END IF;
    IF v_amount_number <= 0 OR v_amount_number > 100000000
       OR v_amount_number <> trunc(v_amount_number) THEN
      RAISE EXCEPTION 'Book entry amounts must be positive whole KES amounts';
    END IF;

    v_quantity := v_quantity_number::integer;
    v_amount := v_amount_number::integer;
    v_total := v_total + v_quantity_number * v_amount_number;
    IF v_total > 2147483647 THEN
      RAISE EXCEPTION 'Legacy debt total is too large';
    END IF;

    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'description', v_description,
      'quantity', v_quantity,
      'amount', v_amount
    ));
    v_note := v_note || CASE WHEN v_note = '' THEN '' ELSE '; ' END ||
      v_quantity::text || ' x ' || v_description || ' @ KES ' || v_amount::text;
  END LOOP;

  v_total_integer := v_total::integer;
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;

  -- Reuse the existing balance, shift, ledger and idempotency checks. That
  -- function writes a _deni adjustment row and deliberately does not touch
  -- public.drinks, which is essential for pre-system stock.
  v_result := public.adjust_customer_debt_timed(
    p_name, v_total_integer, 'add', 'cash', p_oid,
    p_occurred_at, p_synced_at, p_shift_id
  );

  -- The legacy function detects duplicate operation IDs using the balance
  -- fields. Also compare the itemized payload so two different book entries
  -- cannot silently share one operation ID and total.
  IF COALESCE((v_result->>'duplicate')::boolean, false) THEN
    SELECT payload INTO v_existing
    FROM public.changes
    WHERE bar_id = v_bar_id AND type = 'debt_add'
      AND payload->>'sale_id' = v_result->>'sale_id'
    LIMIT 1;
    IF v_existing IS NULL
       OR COALESCE(v_existing->'legacy_items', '[]'::jsonb) IS DISTINCT FROM v_items THEN
      RAISE EXCEPTION 'Operation ID was already used for a different debt entry';
    END IF;
  END IF;

  -- Keep a readable fallback note for older clients and structured details
  -- for the Debt page's itemized history. No public.drinks row is updated.
  UPDATE public.sales
    SET legacy_items = v_items, note = left(v_note, 1000)
    WHERE bar_id = v_bar_id AND id = (v_result->>'sale_id')::bigint;

  UPDATE public.debt_entries
    SET legacy_items = v_items, note = left(v_note, 1000)
    WHERE bar_id = v_bar_id AND sale_id = (v_result->>'sale_id')::bigint;

  UPDATE public.changes
    SET payload = jsonb_set(payload, '{legacy_items}', v_items, true)
    WHERE bar_id = v_bar_id AND type = 'debt_add'
      AND payload->>'sale_id' = v_result->>'sale_id';

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.adjust_legacy_debt_timed(text, jsonb, text, bigint, bigint, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_legacy_debt_timed(text, jsonb, text, bigint, bigint, text)
  TO authenticated, service_role;

COMMIT;
