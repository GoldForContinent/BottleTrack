-- 025: Food sold by raw weight or by fractional full-portion equivalents.
-- Food reuses the existing drinks, sales, restocks, waste, stocktakes and
-- money ledger. stock_ml is canonical food stock: raw kg for weight food or
-- full-portion equivalents for portion food. cups contains at most eight
-- { label, ml, price, customWeight? } selling definitions; ml is the canonical
-- stock quantity consumed by one sale unit (kg or full-portion equivalents).

BEGIN;

ALTER TABLE public.drinks ADD COLUMN IF NOT EXISTS food_mode text;
ALTER TABLE public.drinks ADD COLUMN IF NOT EXISTS food_unit_cost numeric(14,6);
-- Keep the legacy numeric typmods unchanged. Food input is validated to 0.001
-- stock units (and cost snapshots to 0.000001), so no legacy value is reformatted.
ALTER TABLE public.restocks ADD COLUMN IF NOT EXISTS total_cost numeric;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'drinks_food_mode_check') THEN
    ALTER TABLE public.drinks ADD CONSTRAINT drinks_food_mode_check
      CHECK (food_mode IS NULL OR food_mode IN ('weight', 'portion'));
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_food_sizes(p_mode text, p_sizes jsonb)
RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $$
DECLARE
  v_entry jsonb;
  v_label text;
  v_ml numeric;
  v_price numeric;
  v_custom boolean;
  v_custom_count integer := 0;
  v_labels text[] := ARRAY[]::text[];
BEGIN
  IF p_mode NOT IN ('weight', 'portion') THEN
    RAISE EXCEPTION 'Choose By weight or By portion for food';
  END IF;
  IF jsonb_typeof(p_sizes) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_sizes) < 1 OR jsonb_array_length(p_sizes) > 8 THEN
    RAISE EXCEPTION 'Food needs between 1 and 8 selling sizes';
  END IF;
  FOR v_entry IN SELECT value FROM jsonb_array_elements(p_sizes) LOOP
    IF jsonb_typeof(v_entry) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Each food size must be an object';
    END IF;
    v_label := btrim(COALESCE(v_entry ->> 'label', ''));
    v_ml := COALESCE((v_entry ->> 'ml')::numeric, 0);
    v_price := COALESCE((v_entry ->> 'price')::numeric, 0);
    v_custom := COALESCE((v_entry ->> 'customWeight')::boolean, false);
    IF v_label = '' THEN RAISE EXCEPTION 'Every food size needs a name'; END IF;
    IF lower(v_label) = ANY(v_labels) THEN
      RAISE EXCEPTION 'Food size names must be unique';
    END IF;
    v_labels := array_append(v_labels, lower(v_label));
    IF v_ml <= 0 OR v_ml > 1000000 THEN
      RAISE EXCEPTION 'Every food size needs a positive stock quantity or conversion';
    END IF;
    IF v_ml <> round(v_ml, 3) THEN
      RAISE EXCEPTION 'Food weights and conversion factors support up to 0.001 stock units';
    END IF;
    IF v_price <= 0 OR v_price > 1000000 OR v_price <> round(v_price) THEN
      RAISE EXCEPTION 'Every food size needs a positive whole-number price';
    END IF;
    IF v_custom THEN
      v_custom_count := v_custom_count + 1;
      IF p_mode IS DISTINCT FROM 'weight' OR v_ml <> 1 THEN
        RAISE EXCEPTION 'Weight-at-sale is only available for one per-kg food size';
      END IF;
    END IF;
  END LOOP;
  IF v_custom_count > 0 AND (v_custom_count <> 1 OR jsonb_array_length(p_sizes) <> 1) THEN
    RAISE EXCEPTION 'Weight-at-sale needs exactly one per-kg selling size';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.validate_food_sizes(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.validate_food_sizes(text, jsonb) TO service_role;

-- Prices are deliberately excluded: owners may change selling prices after a
-- sale without rewriting the price and cost snapshots on historical rows.
CREATE OR REPLACE FUNCTION public.food_structure(p_sizes jsonb)
RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'label', v_entry ->> 'label',
        'ml', (v_entry ->> 'ml')::numeric,
        'customWeight', COALESCE((v_entry ->> 'customWeight')::boolean, false)
      ) ORDER BY v_ord
    ), '[]'::jsonb
  )
  FROM jsonb_array_elements(COALESCE(p_sizes, '[]'::jsonb)) WITH ORDINALITY AS v(v_entry, v_ord);
$$;
REVOKE ALL ON FUNCTION public.food_structure(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.food_structure(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.validate_food_product(p_drink public.drinks)
RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_drink.product_type IS DISTINCT FROM 'food' THEN RETURN; END IF;
  PERFORM public.validate_food_sizes(p_drink.food_mode, p_drink.cups);
  IF p_drink.size IS DISTINCT FROM 1 OR p_drink.goods IS DISTINCT FROM 1
     OR p_drink.keg IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'Food must use the canonical food stock representation';
  END IF;
  IF p_drink.unit IS DISTINCT FROM (CASE WHEN p_drink.food_mode = 'weight' THEN 'kg' ELSE 'portion' END) THEN
    RAISE EXCEPTION 'Food stock unit does not match its selling mode';
  END IF;
  IF COALESCE(p_drink.stock_ml, 0) < 0 OR COALESCE(p_drink.open, 0) < 0
     OR COALESCE(p_drink.cost, 0) < 0 OR COALESCE(p_drink.food_unit_cost, 0) < 0 THEN
    RAISE EXCEPTION 'Food stock and cost cannot be negative';
  END IF;
  IF COALESCE(p_drink.stock_ml, 0) <> round(COALESCE(p_drink.stock_ml, 0), 3)
     OR COALESCE(p_drink.open, 0) <> round(COALESCE(p_drink.open, 0), 3) THEN
    RAISE EXCEPTION 'Food stock supports up to 0.001 kg or full-portion equivalents';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.validate_food_product(public.drinks) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.validate_food_product(public.drinks) TO service_role;

CREATE OR REPLACE FUNCTION public.enforce_food_product_trigger()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.product_type = 'food' THEN PERFORM public.validate_food_product(NEW); END IF;
  IF TG_OP = 'UPDATE' AND (OLD.product_type = 'food' OR NEW.product_type = 'food') AND EXISTS (
    SELECT 1 FROM public.sales WHERE bar_id = OLD.bar_id AND drink = OLD.id
  ) THEN
    IF NEW.product_type IS DISTINCT FROM 'food'
       OR NEW.bar_id IS DISTINCT FROM OLD.bar_id
       OR NEW.food_mode IS DISTINCT FROM OLD.food_mode
       OR NEW.unit IS DISTINCT FROM OLD.unit
       OR NEW.size IS DISTINCT FROM OLD.size
       OR NEW.goods IS DISTINCT FROM OLD.goods
       OR NEW.keg IS DISTINCT FROM OLD.keg
       OR public.food_structure(NEW.cups) IS DISTINCT FROM public.food_structure(OLD.cups) THEN
      RAISE EXCEPTION 'Food selling method, stock unit, and size conversions are locked after the first sale; create a new product';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_food_product_trigger() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS drinks_food_rules ON public.drinks;
CREATE TRIGGER drinks_food_rules
  BEFORE INSERT OR UPDATE ON public.drinks
  FOR EACH ROW EXECUTE FUNCTION public.enforce_food_product_trigger();

CREATE OR REPLACE FUNCTION public.enforce_food_product_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.product_type = 'food' AND EXISTS (
    SELECT 1 FROM public.sales WHERE bar_id = OLD.bar_id AND drink = OLD.id
  ) THEN
    RAISE EXCEPTION 'Food with sales history cannot be removed; create a new product for structural changes';
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_food_product_delete() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS drinks_food_delete_rules ON public.drinks;
CREATE TRIGGER drinks_food_delete_rules
  BEFORE DELETE ON public.drinks
  FOR EACH ROW EXECUTE FUNCTION public.enforce_food_product_delete();


-- Shared conversion and cost helpers.

CREATE OR REPLACE FUNCTION public.portion_price_of(p_drink public.drinks, p_size text)
RETURNS integer LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $$
DECLARE
  v_size text := COALESCE(p_size, 'full');
  v_idx integer;
  v_cup jsonb;
BEGIN
  IF p_drink.product_type = 'food' THEN
    IF v_size !~ '^food[0-9]+$' THEN RETURN 0; END IF;
    v_cup := p_drink.cups -> substring(v_size from 5)::integer;
    IF v_cup IS NULL THEN RETURN 0; END IF;
    RETURN COALESCE((v_cup ->> 'price')::integer, 0);
  END IF;
  IF p_drink.keg = 1 THEN
    IF v_size !~ '^cup[0-9]+$' THEN RETURN 0; END IF;
    v_idx := substring(v_size from 4)::integer;
    v_cup := p_drink.cups -> v_idx;
    IF v_cup IS NULL THEN RETURN 0; END IF;
    RETURN COALESCE((v_cup ->> 'price')::integer, 0);
  ELSIF p_drink.goods = 1 THEN
    IF v_size = 'unit' THEN RETURN COALESCE(p_drink.full_price, 0);
    ELSIF v_size = 'sub' AND COALESCE(p_drink.shot_ml, 0) > 0 THEN RETURN COALESCE(p_drink.shot_price, 0);
    END IF;
    RETURN 0;
  ELSIF v_size = 'full' THEN RETURN COALESCE(p_drink.full_price, 0);
  ELSIF v_size = 'half' AND p_drink.divisible = 1 THEN RETURN COALESCE(p_drink.half_price, 0);
  ELSIF v_size = 'quarter' AND p_drink.divisible = 1 THEN RETURN COALESCE(p_drink.quarter_price, 0);
  ELSIF v_size = 'shot' AND COALESCE(p_drink.shot_ml, 0) > 0 THEN RETURN COALESCE(p_drink.shot_price, 0);
  END IF;
  RETURN 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.pour_units_of(p_drink public.drinks, p_size text, p_qty integer)
RETURNS numeric LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $$
DECLARE
  v_qty integer := greatest(1, COALESCE(p_qty, 1));
  v_size text := COALESCE(p_size, 'full');
  v_idx integer;
  v_cup jsonb;
BEGIN
  IF p_drink.product_type = 'food' THEN
    IF v_size !~ '^food[0-9]+$' THEN RETURN 0; END IF;
    v_cup := p_drink.cups -> substring(v_size from 5)::integer;
    IF v_cup IS NULL THEN RETURN 0; END IF;
    -- No numeric(14,3) rounding: raw kg and fractional portions stay exact.
    RETURN COALESCE((v_cup ->> 'ml')::numeric, 0) * v_qty;
  END IF;
  IF p_drink.keg = 1 THEN
    IF v_size !~ '^cup[0-9]+$' THEN RETURN 0; END IF;
    v_idx := substring(v_size from 4)::integer;
    v_cup := p_drink.cups -> v_idx;
    IF v_cup IS NULL THEN RETURN 0; END IF;
    RETURN round(COALESCE((v_cup ->> 'ml')::numeric, 0) * v_qty, 3);
  ELSIF p_drink.goods = 1 THEN
    IF v_size = 'unit' THEN RETURN round(p_drink.size * v_qty, 3);
    ELSIF v_size = 'sub' THEN RETURN round(COALESCE(p_drink.shot_ml, 0) * v_qty, 3);
    END IF;
    RETURN 0;
  ELSIF v_size = 'full' THEN RETURN round(p_drink.size * v_qty, 3);
  ELSIF v_size = 'half' AND p_drink.divisible = 1 THEN RETURN round(p_drink.size * 0.5 * v_qty, 3);
  ELSIF v_size = 'quarter' AND p_drink.divisible = 1 THEN RETURN round(p_drink.size * 0.25 * v_qty, 3);
  ELSIF v_size = 'shot' AND COALESCE(p_drink.shot_ml, 0) > 0 THEN RETURN round(p_drink.shot_ml * v_qty, 3);
  END IF;
  RETURN 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.drink_unit_rates(p_drink public.drinks)
RETURNS numeric[] LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $$
DECLARE
  v_rates numeric[] := ARRAY[]::numeric[];
  v_cup jsonb;
  v_shots numeric;
BEGIN
  IF p_drink.product_type = 'food' THEN
    FOR v_cup IN SELECT value FROM jsonb_array_elements(COALESCE(p_drink.cups, '[]'::jsonb)) LOOP
      IF COALESCE((v_cup ->> 'ml')::numeric, 0) > 0 AND COALESCE((v_cup ->> 'price')::numeric, 0) > 0 THEN
        v_rates := array_append(v_rates,
          (v_cup ->> 'price')::numeric / (v_cup ->> 'ml')::numeric);
      END IF;
    END LOOP;
    RETURN v_rates;
  END IF;
  IF p_drink.keg = 1 THEN
    FOR v_cup IN SELECT value FROM jsonb_array_elements(COALESCE(p_drink.cups, '[]'::jsonb)) LOOP
      IF COALESCE((v_cup ->> 'ml')::numeric, 0) > 0 AND COALESCE((v_cup ->> 'price')::numeric, 0) > 0 THEN
        v_rates := array_append(v_rates,
          (v_cup ->> 'price')::numeric / (v_cup ->> 'ml')::numeric * greatest(1, p_drink.barrel_ml));
      END IF;
    END LOOP;
  ELSIF p_drink.goods = 1 THEN
    IF COALESCE(p_drink.full_price, 0) > 0 THEN
      v_rates := array_append(v_rates, p_drink.full_price::numeric);
    END IF;
    IF COALESCE(p_drink.shot_ml, 0) > 0 AND COALESCE(p_drink.shot_price, 0) > 0 THEN
      v_shots := floor(p_drink.size / p_drink.shot_ml);
      IF v_shots > 0 THEN v_rates := array_append(v_rates, v_shots * p_drink.shot_price::numeric); END IF;
    END IF;
  ELSE
    IF (COALESCE(p_drink.shot_ml, 0) <= 0 OR COALESCE(p_drink.shot_price, 0) <= 0 OR p_drink.divisible = 1)
       AND COALESCE(p_drink.full_price, 0) > 0 THEN
      v_rates := array_append(v_rates, p_drink.full_price::numeric);
    END IF;
    IF p_drink.divisible = 1 THEN
      IF COALESCE(p_drink.half_price, 0) > 0 THEN v_rates := array_append(v_rates, 2 * p_drink.half_price::numeric); END IF;
      IF COALESCE(p_drink.quarter_price, 0) > 0 THEN v_rates := array_append(v_rates, 4 * p_drink.quarter_price::numeric); END IF;
    END IF;
    IF COALESCE(p_drink.shot_ml, 0) > 0 AND COALESCE(p_drink.shot_price, 0) > 0 THEN
      v_shots := floor(p_drink.size / p_drink.shot_ml);
      IF v_shots > 0 THEN v_rates := array_append(v_rates, v_shots * p_drink.shot_price::numeric); END IF;
    END IF;
  END IF;
  RETURN v_rates;
END;
$$;

CREATE OR REPLACE FUNCTION public.stock_unit_cost(p_drink public.drinks)
RETURNS numeric LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_drink.product_type = 'food' THEN RETURN COALESCE(p_drink.food_unit_cost, p_drink.cost, 0); END IF;
  IF COALESCE(p_drink.cost, 0) <= 0 THEN RETURN 0; END IF;
  IF p_drink.keg = 1 THEN RETURN p_drink.cost / greatest(1, p_drink.barrel_ml); END IF;
  RETURN p_drink.cost / greatest(0.001, p_drink.size);
END;
$$;

-- Food operation checks complement the RPCs and also protect direct writes.
CREATE OR REPLACE FUNCTION public.enforce_food_operation_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_drink public.drinks%ROWTYPE;
  v_key text;
  v_count numeric;
  v_entry jsonb;
  v_index integer;
  v_expected_pour numeric;
  v_expected_price integer;
BEGIN
  IF TG_TABLE_NAME = 'stocktakes' THEN
    FOR v_key IN SELECT jsonb_object_keys(COALESCE(NEW.counts, '{}'::jsonb)) LOOP
      SELECT * INTO v_drink FROM public.drinks WHERE id = v_key AND bar_id = NEW.bar_id;
      IF FOUND AND v_drink.product_type = 'food' THEN
        v_count := COALESCE((NEW.counts ->> v_key)::numeric, 0);
        IF v_count < 0 THEN RAISE EXCEPTION 'Food stock counts cannot be negative'; END IF;
        IF v_count <> round(v_count, 3) THEN
          RAISE EXCEPTION 'Food stock counts support up to 0.001 kg or full-portion equivalents';
        END IF;
      END IF;
    END LOOP;
    RETURN NEW;
  END IF;

  SELECT * INTO v_drink FROM public.drinks WHERE id = NEW.drink AND bar_id = NEW.bar_id;
  IF NOT FOUND OR v_drink.product_type IS DISTINCT FROM 'food' THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'sales' THEN
    IF NEW.reverses_id IS NOT NULL THEN RETURN NEW; END IF;
    PERFORM public.validate_food_product(v_drink);
    IF NEW.qty <= 0 OR NEW.size !~ '^food[0-9]+$' OR COALESCE(NEW.pour_ml, 0) <= 0 THEN
      RAISE EXCEPTION 'Choose a valid food selling size and quantity';
    END IF;
    v_index := substring(NEW.size from 5)::integer;
    v_entry := v_drink.cups -> v_index;
    IF v_entry IS NULL THEN RAISE EXCEPTION 'Food selling size no longer exists'; END IF;
    IF COALESCE((v_entry ->> 'customWeight')::boolean, false) THEN
      IF NEW.qty <> 1 OR v_index <> 0 THEN
        RAISE EXCEPTION 'Weight-at-sale needs one per-kg food sale';
      END IF;
      v_expected_pour := NEW.pour_ml;
      v_expected_price := round(COALESCE((v_entry ->> 'price')::numeric, 0) * NEW.pour_ml)::integer;
      IF NEW.price <= 0 THEN RAISE EXCEPTION 'The weighed sale total must be at least KES 1'; END IF;
    ELSE
      v_expected_pour := COALESCE((v_entry ->> 'ml')::numeric, 0) * NEW.qty;
      v_expected_price := COALESCE((v_entry ->> 'price')::integer, 0) * NEW.qty;
      IF abs(NEW.pour_ml - v_expected_pour) > 0.000000001 THEN
        RAISE EXCEPTION 'Food sale quantity does not match its stock conversion';
      END IF;
    END IF;
    IF NEW.price IS DISTINCT FROM v_expected_price THEN
      RAISE EXCEPTION 'Food sale price does not match the current selling size';
    END IF;
    IF v_drink.stock_ml + 0.000000001 < NEW.pour_ml THEN
      RAISE EXCEPTION 'Not enough food stock for %', v_drink.name;
    END IF;
  ELSIF TG_TABLE_NAME = 'restocks' THEN
    IF NEW.qty <= 0 OR NEW.qty <> round(NEW.qty, 3)
       OR COALESCE(NEW.unit_cost, 0) < 0 OR COALESCE(NEW.total_cost, 0) < 0 THEN
      RAISE EXCEPTION 'Food restock quantity and total paid must be valid';
    END IF;
    IF NEW.total_cost IS NULL THEN RAISE EXCEPTION 'Enter the total paid for this food restock'; END IF;
    IF NEW.funding_method IN ('drawer', 'mpesa') AND COALESCE(NEW.funding_amount, 0) <= 0 THEN
      RAISE EXCEPTION 'Enter the amount paid from this account';
    END IF;
  ELSIF TG_TABLE_NAME = 'waste' THEN
    IF NEW.qty <= 0 OR NEW.qty <> round(NEW.qty, 3) THEN
      RAISE EXCEPTION 'Enter a food waste quantity greater than zero with up to 0.001 precision';
    END IF;
    IF btrim(COALESCE(NEW.reason, '')) = '' THEN
      RAISE EXCEPTION 'A reason is required for food leftover or spoilage';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_food_operation_trigger() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS sales_food_rules ON public.sales;
CREATE TRIGGER sales_food_rules BEFORE INSERT ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.enforce_food_operation_trigger();
DROP TRIGGER IF EXISTS restocks_food_rules ON public.restocks;
CREATE TRIGGER restocks_food_rules BEFORE INSERT ON public.restocks
  FOR EACH ROW EXECUTE FUNCTION public.enforce_food_operation_trigger();
DROP TRIGGER IF EXISTS waste_food_rules ON public.waste;
CREATE TRIGGER waste_food_rules BEFORE INSERT ON public.waste
  FOR EACH ROW EXECUTE FUNCTION public.enforce_food_operation_trigger();
DROP TRIGGER IF EXISTS stocktakes_food_rules ON public.stocktakes;
CREATE TRIGGER stocktakes_food_rules BEFORE INSERT ON public.stocktakes
  FOR EACH ROW EXECUTE FUNCTION public.enforce_food_operation_trigger();



-- Precise stock-loss functions.

CREATE OR REPLACE FUNCTION public.record_waste(
  p_drink text, p_qty numeric, p_note text DEFAULT '', p_oid text DEFAULT '', p_reason text DEFAULT ''
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_drink public.drinks%ROWTYPE;
  v_qty numeric := greatest(0, COALESCE(p_qty, 0)); v_ml numeric;
  v_id text := gen_random_uuid()::text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_existing jsonb;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN SELECT payload INTO v_existing FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1; IF FOUND THEN RETURN jsonb_build_object('duplicate', true); END IF; END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a quantity greater than zero'; END IF;
  SELECT * INTO v_drink FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF v_drink.product_type = 'food' AND btrim(COALESCE(p_reason, '')) = '' THEN
    p_reason := left(COALESCE(p_note, ''), 40);
  END IF;
  IF v_drink.product_type IS DISTINCT FROM 'pack'
     AND v_drink.product_type IS DISTINCT FROM 'food' THEN
    v_qty := round(v_qty, 3);
  END IF;
  v_ml := CASE WHEN v_drink.product_type = 'food' THEN v_qty
               WHEN v_drink.product_type = 'pack' THEN round(v_qty * v_drink.size)
               WHEN v_drink.keg = 1 THEN v_qty
               ELSE round(v_qty * v_drink.size, 3) END;
  IF (v_drink.product_type = 'food' AND v_drink.stock_ml + 0.000000001 < v_ml)
     OR (v_drink.product_type IS DISTINCT FROM 'food' AND v_drink.stock_ml + 0.001 < v_ml) THEN RAISE EXCEPTION 'Not enough stock to write off for %', v_drink.name; END IF;
  INSERT INTO public.waste (id, bar_id, drink, qty, t, note, reason)
  VALUES (v_id, v_bar_id, p_drink, v_qty, v_now, left(COALESCE(p_note, ''), 120), left(COALESCE(p_reason, ''), 40));
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_ml) WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'waste', jsonb_build_object('id', v_id, 'drink', p_drink, 'qty', v_qty,
    'note', left(COALESCE(p_note, ''), 120), 'reason', left(COALESCE(p_reason, ''), 40)),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('id', v_id, 'stock_ml', greatest(0, v_drink.stock_ml - v_ml));
END;
$$;


CREATE OR REPLACE FUNCTION public.record_waste_offline(
  p_drink text,
  p_qty numeric,
  p_note text DEFAULT '',
  p_oid text DEFAULT '',
  p_reason text DEFAULT '',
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
  v_name text;
  v_drink public.drinks%ROWTYPE;
  v_qty numeric := greatest(0, COALESCE(p_qty, 0));
  v_ml numeric;
  v_id text := gen_random_uuid()::text;
  v_synced_at bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_synced_at);
  v_existing jsonb;
BEGIN
  IF v_occurred_at <= 0 OR v_occurred_at > v_synced_at THEN
    RAISE EXCEPTION 'Stock loss time cannot be in the future';
  END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' AND NOT EXISTS (
    SELECT 1 FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id
  ) THEN
    RAISE EXCEPTION 'Shift does not belong to this bar';
  END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload INTO v_existing FROM public.changes
      WHERE bar_id = v_bar_id AND oid = p_oid AND type = 'waste' LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'duplicate', true, 'id', v_existing ->> 'id', 'stock_ml', v_existing ->> 'stock_ml'
      );
    END IF;
  END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a quantity greater than zero'; END IF;
  SELECT * INTO v_drink FROM public.drinks
    WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF v_drink.product_type = 'food' AND btrim(COALESCE(p_reason, '')) = '' THEN
    p_reason := left(COALESCE(p_note, ''), 40);
  END IF;
  IF v_drink.product_type IS DISTINCT FROM 'pack'
     AND v_drink.product_type IS DISTINCT FROM 'food' THEN
    v_qty := round(v_qty, 3);
  END IF;
  v_ml := CASE WHEN v_drink.product_type = 'food' THEN v_qty
               WHEN v_drink.product_type = 'pack' THEN round(v_qty * v_drink.size)
               WHEN v_drink.keg = 1 THEN v_qty
               ELSE round(v_qty * v_drink.size, 3) END;
  IF (v_drink.product_type = 'food' AND v_drink.stock_ml + 0.000000001 < v_ml)
     OR (v_drink.product_type IS DISTINCT FROM 'food' AND v_drink.stock_ml + 0.001 < v_ml) THEN
    RAISE EXCEPTION 'Not enough stock to write off for %', v_drink.name;
  END IF;
  INSERT INTO public.waste (id, bar_id, drink, qty, t, note, reason)
  VALUES (
    v_id, v_bar_id, p_drink, v_qty, v_occurred_at,
    left(COALESCE(p_note, ''), 120), left(COALESCE(p_reason, ''), 40)
  );
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_ml)
    WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (
    v_bar_id, 'waste',
    jsonb_build_object(
      'id', v_id, 'drink', p_drink, 'qty', v_qty,
      'note', left(COALESCE(p_note, ''), 120), 'reason', left(COALESCE(p_reason, ''), 40),
      'stock_ml', greatest(0, v_drink.stock_ml - v_ml),
      'occurred_at', v_occurred_at, 'synced_at', v_synced_at, 'shift_id', p_shift_id
    ),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_synced_at
  );
  RETURN jsonb_build_object(
    'id', v_id, 'stock_ml', greatest(0, v_drink.stock_ml - v_ml),
    't', v_occurred_at, 'occurred_at', v_occurred_at, 'synced_at', v_synced_at,
    'shift_id', p_shift_id
  );
END;
$$;

-- Funded restocks and food cost tracking.

CREATE OR REPLACE FUNCTION public.record_restock_funded(
  p_drink text,
  p_qty numeric,
  p_note text DEFAULT '',
  p_oid text DEFAULT '',
  p_supplier text DEFAULT '',
  p_unit_cost numeric DEFAULT NULL,
  p_funding text DEFAULT 'owner',
  p_amount integer DEFAULT 0,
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
  v_bar_id text; v_name text; v_drink_row public.drinks%ROWTYPE; v_shift public.shifts%ROWTYPE;
  v_qty numeric := greatest(0, COALESCE(p_qty, 0)); v_ml numeric;
  v_id text := gen_random_uuid()::text;
  v_now bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_now);
  v_funding text := COALESCE(p_funding, 'owner'); v_amount integer := COALESCE(p_amount, 0);
  v_existing jsonb; v_existing_type text; v_cutover public.bar_money_cutover%ROWTYPE; v_ledger_status text;
BEGIN
  IF v_occurred_at > v_now THEN RAISE EXCEPTION 'Restock time cannot be in the future'; END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);
  IF v_funding NOT IN ('drawer', 'mpesa', 'owner') THEN RAISE EXCEPTION 'Choose a valid funding source'; END IF;
  IF v_funding IN ('drawer', 'mpesa') AND v_amount <= 0 THEN
    RAISE EXCEPTION 'Enter the amount paid from this account';
  END IF;
  IF v_amount < 0 THEN RAISE EXCEPTION 'Amount cannot be negative'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload, type INTO v_existing, v_existing_type
      FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN
      IF v_existing_type IS DISTINCT FROM 'restock'
         OR COALESCE(v_existing ->> 'drink', '') IS DISTINCT FROM COALESCE(p_drink, '')
         OR (v_existing ? 'qty' AND (v_existing ->> 'qty')::numeric IS DISTINCT FROM v_qty)
         OR COALESCE(v_existing ->> 'note', '') IS DISTINCT FROM left(COALESCE(p_note, ''), 120)
         OR COALESCE(v_existing ->> 'supplier', '') IS DISTINCT FROM left(COALESCE(p_supplier, ''), 60)
         OR (v_existing ? 'unit_cost' AND COALESCE((v_existing ->> 'unit_cost')::numeric, 0)
             IS DISTINCT FROM COALESCE(greatest(0, p_unit_cost), 0))
         OR COALESCE(v_existing ->> 'funding_method', '') IS DISTINCT FROM COALESCE(v_funding, '')
         OR COALESCE(v_existing ->> 'funding_amount', '') IS DISTINCT FROM COALESCE(p_amount, 0)::text
         OR (v_existing ? 'occurred_at' AND p_occurred_at IS NOT NULL
             AND (v_existing ->> 'occurred_at')::bigint IS DISTINCT FROM p_occurred_at)
         OR (v_existing ? 'shift_id' AND p_shift_id IS NOT NULL AND btrim(p_shift_id) <> ''
             AND v_existing ->> 'shift_id' IS DISTINCT FROM p_shift_id) THEN
        RAISE EXCEPTION 'Operation ID was already used for a different restock';
      END IF;
      RETURN jsonb_build_object('duplicate', true, 'id', v_existing ->> 'id',
        'shift_id', v_existing -> 'shift_id', 'occurred_at', v_existing -> 'occurred_at');
    END IF;
  END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a stock quantity greater than zero'; END IF;

  v_shift := NULL;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' THEN
    SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Shift does not belong to this bar'; END IF;
  ELSE
    SELECT * INTO v_shift FROM public.shifts
      WHERE bar_id = v_bar_id AND user_id = auth.uid()::text
        AND open_at <= v_occurred_at
        AND (close_at IS NULL OR v_occurred_at < close_at)
      ORDER BY open_at DESC LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Start a shift first'; END IF;
  END IF;
  PERFORM public._phase2_validate_entry_shift(v_shift, v_bar_id, v_occurred_at, auth.uid()::text);

  SELECT * INTO v_drink_row FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF v_drink_row.product_type = 'food' THEN
    RAISE EXCEPTION 'Use the food restock RPC with the total paid';
  END IF;
  v_qty := round(v_qty, 3);
  v_ml := CASE WHEN v_drink_row.keg = 1 THEN v_qty
               ELSE round(v_qty * v_drink_row.size, 3) END;
  INSERT INTO public.restocks (
    id, bar_id, drink, qty, t, note, supplier, unit_cost, total_cost, paid_from_drawer, paid_cost,
    funding_method, funding_amount, uid, staff, shift_id, synced_at, operation_id
  ) VALUES (
    v_id, v_bar_id, p_drink, v_qty, v_occurred_at, left(COALESCE(p_note, ''), 120),
    left(COALESCE(p_supplier, ''), 60), greatest(0, p_unit_cost),
    CASE WHEN v_drink_row.product_type = 'food' THEN greatest(0, p_unit_cost) * v_qty ELSE NULL END,
    v_funding = 'drawer', CASE WHEN v_funding = 'drawer' THEN v_amount ELSE 0 END,
    v_funding, v_amount, auth.uid()::text, COALESCE(v_name, ''), v_shift.id, v_now, NULLIF(p_oid, '')
  );
  UPDATE public.drinks SET stock_ml = stock_ml + v_ml WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'restock', jsonb_build_object(
    'id', v_id, 'drink', p_drink, 'qty', v_qty, 'note', left(COALESCE(p_note, ''), 120),
    'supplier', left(COALESCE(p_supplier, ''), 60), 'unit_cost', greatest(0, p_unit_cost),
    'total_cost', CASE WHEN v_drink_row.product_type = 'food' THEN greatest(0, p_unit_cost) * v_qty ELSE NULL END,
    'funding_method', v_funding, 'funding_amount', v_amount, 'paid_from_drawer', v_funding = 'drawer',
    'paid_cost', CASE WHEN v_funding = 'drawer' THEN v_amount ELSE 0 END,
    'occurred_at', v_occurred_at, 'synced_at', v_now, 'shift_id', v_shift.id
  ), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);

  SELECT * INTO v_cutover FROM public.bar_money_cutover WHERE bar_id = v_bar_id;
  IF NOT FOUND OR v_occurred_at < v_cutover.cutover_at THEN v_ledger_status := 'historical_only';
  ELSIF v_funding = 'owner' THEN v_ledger_status := 'not_applicable';
  ELSE v_ledger_status := 'recorded'; END IF;
  RETURN jsonb_build_object(
    'id', v_id, 'stock_ml', v_drink_row.stock_ml + v_ml, 'funding_method', v_funding,
    'funding_amount', v_amount, 'paid_from_drawer', v_funding = 'drawer',
    'paid_cost', CASE WHEN v_funding = 'drawer' THEN v_amount ELSE 0 END,
    'shift_id', v_shift.id, 'occurred_at', v_occurred_at, 'synced_at', v_now,
    'ledger_status', v_ledger_status
  );
END;
$$;



CREATE OR REPLACE FUNCTION public.record_food_restock_funded(
  p_drink text,
  p_qty numeric,
  p_note text DEFAULT '',
  p_oid text DEFAULT '',
  p_supplier text DEFAULT '',
  p_total_cost numeric DEFAULT 0,
  p_funding text DEFAULT 'owner',
  p_amount integer DEFAULT 0,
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
  v_bar_id text; v_name text; v_drink_row public.drinks%ROWTYPE; v_shift public.shifts%ROWTYPE;
  v_qty numeric := greatest(0, COALESCE(p_qty, 0)); v_ml numeric;
  v_id text := gen_random_uuid()::text;
  v_now bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_now);
  v_funding text := COALESCE(p_funding, 'owner'); v_amount integer := COALESCE(p_amount, 0);
  v_existing jsonb; v_existing_type text; v_cutover public.bar_money_cutover%ROWTYPE; v_ledger_status text;
BEGIN
  IF v_occurred_at > v_now THEN RAISE EXCEPTION 'Restock time cannot be in the future'; END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext(v_bar_id)::bigint);
  IF v_funding NOT IN ('drawer', 'mpesa', 'owner') THEN RAISE EXCEPTION 'Choose a valid funding source'; END IF;
  IF v_funding IN ('drawer', 'mpesa') AND (v_amount <= 0 OR p_total_cost <= 0 OR v_amount <> p_total_cost) THEN
    RAISE EXCEPTION 'The funding amount must equal the total food paid';
  END IF;
  IF v_funding = 'owner' AND v_amount <> 0 THEN
    RAISE EXCEPTION 'Owner-funded food does not create a till movement';
  END IF;
  IF p_total_cost IS NULL OR p_total_cost < 0 OR p_total_cost <> round(p_total_cost) THEN
    RAISE EXCEPTION 'Enter the total food paid as a non-negative whole KES amount';
  END IF;
  IF v_amount < 0 THEN RAISE EXCEPTION 'Amount cannot be negative'; END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload, type INTO v_existing, v_existing_type
      FROM public.changes WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN
      IF v_existing_type IS DISTINCT FROM 'restock'
         OR COALESCE(v_existing ->> 'drink', '') IS DISTINCT FROM COALESCE(p_drink, '')
         OR (v_existing ? 'qty' AND (v_existing ->> 'qty')::numeric IS DISTINCT FROM v_qty)
         OR COALESCE(v_existing ->> 'note', '') IS DISTINCT FROM left(COALESCE(p_note, ''), 120)
         OR COALESCE(v_existing ->> 'supplier', '') IS DISTINCT FROM left(COALESCE(p_supplier, ''), 60)
         OR COALESCE((v_existing ->> 'total_cost')::numeric, 0) IS DISTINCT FROM COALESCE(p_total_cost, 0)
         OR COALESCE(v_existing ->> 'funding_method', '') IS DISTINCT FROM COALESCE(v_funding, '')
         OR COALESCE(v_existing ->> 'funding_amount', '') IS DISTINCT FROM COALESCE(p_amount, 0)::text
         OR (v_existing ? 'occurred_at' AND p_occurred_at IS NOT NULL
             AND (v_existing ->> 'occurred_at')::bigint IS DISTINCT FROM p_occurred_at)
         OR (v_existing ? 'shift_id' AND p_shift_id IS NOT NULL AND btrim(p_shift_id) <> ''
             AND v_existing ->> 'shift_id' IS DISTINCT FROM p_shift_id) THEN
        RAISE EXCEPTION 'Operation ID was already used for a different restock';
      END IF;
      RETURN jsonb_build_object('duplicate', true, 'id', v_existing ->> 'id',
        'shift_id', v_existing -> 'shift_id', 'occurred_at', v_existing -> 'occurred_at');
    END IF;
  END IF;
  IF v_qty <= 0 THEN RAISE EXCEPTION 'Enter a stock quantity greater than zero'; END IF;

  v_shift := NULL;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' THEN
    SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Shift does not belong to this bar'; END IF;
  ELSE
    SELECT * INTO v_shift FROM public.shifts
      WHERE bar_id = v_bar_id AND user_id = auth.uid()::text
        AND open_at <= v_occurred_at
        AND (close_at IS NULL OR v_occurred_at < close_at)
      ORDER BY open_at DESC LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Start a shift first'; END IF;
  END IF;
  PERFORM public._phase2_validate_entry_shift(v_shift, v_bar_id, v_occurred_at, auth.uid()::text);

  SELECT * INTO v_drink_row FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
  IF v_drink_row.product_type IS DISTINCT FROM 'food' THEN RAISE EXCEPTION 'Food product not found'; END IF;
  IF v_drink_row.product_type = 'food' AND v_qty <> round(v_qty, 3) THEN
    RAISE EXCEPTION 'Food restock quantity supports up to 0.001 kg or full-portion equivalents';
  ELSIF v_drink_row.product_type IS DISTINCT FROM 'food' THEN
    v_qty := round(v_qty, 3);
  END IF;
  v_ml := CASE WHEN v_drink_row.product_type = 'food' THEN v_qty
               WHEN v_drink_row.keg = 1 THEN v_qty
               ELSE round(v_qty * v_drink_row.size, 3) END;
  INSERT INTO public.restocks (
    id, bar_id, drink, qty, t, note, supplier, unit_cost, total_cost, paid_from_drawer, paid_cost,
    funding_method, funding_amount, uid, staff, shift_id, synced_at, operation_id
  ) VALUES (
    v_id, v_bar_id, p_drink, v_qty, v_occurred_at, left(COALESCE(p_note, ''), 120),
    left(COALESCE(p_supplier, ''), 60), round(greatest(0, p_total_cost) / NULLIF(v_qty, 0), 2),
    greatest(0, p_total_cost),
    v_funding = 'drawer', CASE WHEN v_funding = 'drawer' THEN v_amount ELSE 0 END,
    v_funding, v_amount, auth.uid()::text, COALESCE(v_name, ''), v_shift.id, v_now, NULLIF(p_oid, '')
  );
  UPDATE public.drinks SET stock_ml = stock_ml + v_ml WHERE id = p_drink AND bar_id = v_bar_id;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'restock', jsonb_build_object(
    'id', v_id, 'drink', p_drink, 'qty', v_qty, 'note', left(COALESCE(p_note, ''), 120),
    'supplier', left(COALESCE(p_supplier, ''), 60), 'unit_cost', round(greatest(0, p_total_cost) / NULLIF(v_qty, 0), 2),
    'total_cost', greatest(0, p_total_cost),
    'funding_method', v_funding, 'funding_amount', v_amount, 'paid_from_drawer', v_funding = 'drawer',
    'paid_cost', CASE WHEN v_funding = 'drawer' THEN v_amount ELSE 0 END,
    'occurred_at', v_occurred_at, 'synced_at', v_now, 'shift_id', v_shift.id
  ), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);

  SELECT * INTO v_cutover FROM public.bar_money_cutover WHERE bar_id = v_bar_id;
  IF NOT FOUND OR v_occurred_at < v_cutover.cutover_at THEN v_ledger_status := 'historical_only';
  ELSIF v_funding = 'owner' THEN v_ledger_status := 'not_applicable';
  ELSE v_ledger_status := 'recorded'; END IF;
  RETURN jsonb_build_object(
    'id', v_id, 'stock_ml', v_drink_row.stock_ml + v_ml, 'funding_method', v_funding,
    'funding_amount', v_amount, 'paid_from_drawer', v_funding = 'drawer',
    'paid_cost', CASE WHEN v_funding = 'drawer' THEN v_amount ELSE 0 END,
    'total_cost', greatest(0, p_total_cost), 'shift_id', v_shift.id, 'occurred_at', v_occurred_at, 'synced_at', v_now,
    'ledger_status', v_ledger_status
  );
END;
$$;
REVOKE ALL ON FUNCTION public.record_food_restock_funded(text, numeric, text, text, text, numeric, text, integer, bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_food_restock_funded(text, numeric, text, text, text, numeric, text, integer, bigint, bigint, text) TO authenticated, service_role;

-- Weighted-average cost per canonical kg/full-portion equivalent. The restock
-- row is inserted before the RPC adds stock, so old stock is the correct base.
CREATE OR REPLACE FUNCTION public.update_food_restock_cost()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_drink public.drinks%ROWTYPE;
  v_old_stock numeric;
  v_new_stock numeric;
  v_unit_cost numeric;
  v_old_unit_cost numeric;
BEGIN
  SELECT * INTO v_drink FROM public.drinks WHERE id = NEW.drink AND bar_id = NEW.bar_id;
  IF NOT FOUND OR v_drink.product_type IS DISTINCT FROM 'food' THEN RETURN NEW; END IF;
  v_unit_cost := COALESCE(NEW.total_cost / NULLIF(NEW.qty, 0), NEW.unit_cost, 0);
  v_old_unit_cost := COALESCE(v_drink.food_unit_cost, v_drink.cost, 0);
  v_old_stock := greatest(0, v_drink.stock_ml);
  v_new_stock := v_old_stock + greatest(0, NEW.qty);
  IF v_new_stock > 0 THEN
    UPDATE public.drinks SET
      food_unit_cost =
        (v_old_stock * greatest(0, v_old_unit_cost) + greatest(0, NEW.qty) * greatest(0, v_unit_cost))
        / v_new_stock,
      cost = round(
        (v_old_stock * greatest(0, v_old_unit_cost) + greatest(0, NEW.qty) * greatest(0, v_unit_cost))
        / v_new_stock, 2
      )
    WHERE id = v_drink.id AND bar_id = v_drink.bar_id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.update_food_restock_cost() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS restocks_food_cost ON public.restocks;
CREATE TRIGGER restocks_food_cost
  AFTER INSERT ON public.restocks
  FOR EACH ROW EXECUTE FUNCTION public.update_food_restock_cost();



-- Precise food sale implementation and compatibility wrapper.

CREATE OR REPLACE FUNCTION public.record_food_sale_timed(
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
  p_shift_id text DEFAULT NULL,
  p_weight numeric DEFAULT NULL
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
  v_qty integer := COALESCE(p_qty, 1);
  v_rate integer; v_price integer; v_pour numeric; v_unit_cost numeric; v_custom boolean := false; v_entry jsonb;
  v_now bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_now);
  v_access_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_sale_id bigint; v_existing jsonb; v_existing_type text; v_ledger_status text;
BEGIN
  IF v_qty < 1 OR v_qty > 100 THEN RAISE EXCEPTION 'Sale quantity must be between 1 and 100'; END IF;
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
             AND v_existing ->> 'shift_id' IS DISTINCT FROM p_shift_id)
         OR COALESCE((v_existing ->> 'weight_kg')::numeric, 0) IS DISTINCT FROM COALESCE(p_weight, 0) THEN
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
  IF v_drink.product_type IS DISTINCT FROM 'food' THEN RAISE EXCEPTION 'Food product not found'; END IF;
  v_entry := v_drink.cups -> 0;
  v_custom := COALESCE((v_entry ->> 'customWeight')::boolean, false);
  v_rate := public.portion_price_of(v_drink, v_size);
  IF COALESCE(v_rate, 0) <= 0 THEN RAISE EXCEPTION 'Set a price for this food portion first'; END IF;
  IF v_custom THEN
    IF v_drink.food_mode IS DISTINCT FROM 'weight' OR jsonb_array_length(v_drink.cups) <> 1
       OR v_size IS DISTINCT FROM 'food0' OR v_qty <> 1 THEN
      RAISE EXCEPTION 'Weight-at-sale needs one per-kg food size and one sale';
    END IF;
    IF p_weight IS NULL OR p_weight <= 0 OR p_weight > 100000
       OR p_weight <> round(p_weight, 3) THEN
      RAISE EXCEPTION 'Enter a weight in kg with up to 0.001 precision';
    END IF;
    v_pour := p_weight;
    v_price := round(v_rate * p_weight)::integer;
    IF v_price <= 0 THEN RAISE EXCEPTION 'The weighed sale total must be at least KES 1'; END IF;
  ELSE
    IF p_weight IS NOT NULL THEN RAISE EXCEPTION 'This food size has a predefined weight'; END IF;
    v_price := v_rate * v_qty;
    v_pour := public.pour_units_of(v_drink, v_size, v_qty);
  END IF;
  IF v_pour <= 0 THEN RAISE EXCEPTION 'Choose a valid food portion or enter its weight'; END IF;
  IF v_pour <> round(v_pour, 3) THEN
    RAISE EXCEPTION 'Food sale quantity supports up to 0.001 kg or full-portion equivalents';
  END IF;
  IF v_drink.stock_ml + 0.000000001 < v_pour THEN RAISE EXCEPTION 'Not enough stock for %', v_drink.name; END IF;
  v_unit_cost := public.stock_unit_cost(v_drink);

  INSERT INTO public.sales (
    bar_id, t, drink, size, qty, price, pay, who, note, uid, staff, round,
    pour_ml, cost_per_unit, shift_id, synced_at, operation_id
  ) VALUES (
    v_bar_id, v_occurred_at, v_drink.id, v_size, v_qty, v_price, v_pay, v_who,
    'Sale', auth.uid()::text, COALESCE(v_name, ''), COALESCE(p_round, ''), v_pour, v_unit_cost,
    v_shift.id, v_now, NULLIF(p_oid, '')
  ) RETURNING id INTO v_sale_id;
  UPDATE public.drinks SET stock_ml = greatest(0, stock_ml - v_pour), sold_ml = sold_ml + v_pour
    WHERE id = v_drink.id AND bar_id = v_bar_id;
  IF v_pay = 'deni' THEN
    INSERT INTO public.debts (bar_id, name, amount, first_at, last_at, phone)
    VALUES (v_bar_id, v_who, v_price, v_occurred_at, v_occurred_at, v_phone)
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
      v_bar_id, v_occurred_at, 'charge', v_who, v_price, 'deni', v_sale_id,
      auth.uid()::text, COALESCE(v_name, ''), v_shift.id, v_now, NULLIF(p_oid, '')
    );
  END IF;
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (v_bar_id, 'sale', jsonb_build_object(
    'sale_id', v_sale_id, 'drink', v_drink.id, 'size', v_size, 'qty', v_qty,
    'price', v_price, 'pour_ml', v_pour, 'weight_kg', p_weight, 'pay', v_pay, 'who', v_who,
    'phone', v_phone, 'round', COALESCE(p_round, ''),
    'occurred_at', v_occurred_at, 'synced_at', v_now, 'shift_id', v_shift.id
  ), NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_now);
  UPDATE public.bar_meta SET last_sync = v_now WHERE bar_id = v_bar_id;

  SELECT * INTO v_cutover FROM public.bar_money_cutover WHERE bar_id = v_bar_id;
  IF NOT FOUND OR v_occurred_at < v_cutover.cutover_at THEN v_ledger_status := 'historical_only';
  ELSIF v_pay IN ('cash', 'mpesa') THEN v_ledger_status := 'recorded';
  ELSE v_ledger_status := 'not_applicable'; END IF;
  RETURN jsonb_build_object(
    'sale_id', v_sale_id, 'price', v_price, 'pour_ml', v_pour,
    'stock_ml', greatest(0, v_drink.stock_ml - v_pour), 'shift_id', v_shift.id,
    'occurred_at', v_occurred_at, 'synced_at', v_now, 'ledger_status', v_ledger_status
  );
END;
$$;



-- Keep the original RPC signature and function identity for every existing
-- client. Food is routed to the precise implementation; all other products
-- use the legacy body from migration 017 without a rename or cached-OID hazard.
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
  v_bar_id text; v_name text; v_type text; v_drink public.drinks%ROWTYPE;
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
  SELECT product_type INTO v_type FROM public.drinks WHERE id = p_drink AND bar_id = v_bar_id;
  IF v_type = 'food' THEN
    RETURN public.record_food_sale_timed(
      p_drink, p_size, p_qty, p_pay, p_who, p_round, p_oid, p_phone,
      p_occurred_at, p_synced_at, p_shift_id, NULL
    );
  END IF;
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
REVOKE ALL ON FUNCTION public.record_food_sale_timed(text, text, integer, text, text, text, text, text, bigint, bigint, text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_food_sale_timed(text, text, integer, text, text, text, text, text, bigint, bigint, text, numeric) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public._offline_record_sale(p_payload jsonb, p_oid text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_result jsonb;
BEGIN
  IF p_payload ? 'foodMode' OR p_payload ? 'weightKg' THEN
    EXECUTE 'SELECT to_jsonb(public.record_food_sale_timed($1, $2, $3::integer, $4, $5, $6, $7, $8, $9::bigint, $10::bigint, $11, $12::numeric))'
      USING p_payload->>'drinkId', p_payload->>'size', p_payload->>'quantity',
        p_payload->>'payment', COALESCE(p_payload->>'customer', ''),
        COALESCE(p_payload->>'round', ''), p_oid, COALESCE(p_payload->>'phone', ''),
        (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
        NULLIF(p_payload->>'shiftId', ''), (p_payload->>'weightKg')::numeric
      INTO v_result;
  ELSE
    EXECUTE 'SELECT to_jsonb(public.record_sale_timed($1, $2, $3::integer, $4, $5, $6, $7, $8, $9::bigint, $10::bigint, $11))'
      USING p_payload->>'drinkId', p_payload->>'size', p_payload->>'quantity',
        p_payload->>'payment', COALESCE(p_payload->>'customer', ''),
        COALESCE(p_payload->>'round', ''), p_oid, COALESCE(p_payload->>'phone', ''),
        (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
        NULLIF(p_payload->>'shiftId', '')
      INTO v_result;
  END IF;
  RETURN COALESCE(v_result, jsonb_build_object('ok', true));
END;
$$;
REVOKE ALL ON FUNCTION public._offline_record_sale(jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._offline_record_sale(jsonb, text) TO service_role;



-- Product writes through the existing receipt path.




CREATE OR REPLACE FUNCTION public._offline_save_food_drink(p_bar_id text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_id text := NULLIF(btrim(COALESCE(p_payload->>'id', '')), '');
  v_name text := left(btrim(COALESCE(p_payload->>'name', '')), 60);
  v_mode text := COALESCE(p_payload->>'foodMode', '');
  v_sizes jsonb := COALESCE(p_payload->'cups', '[]'::jsonb);
  v_initial numeric := COALESCE((p_payload->>'initialStock')::numeric, 0);
  v_total_cost numeric := COALESCE((p_payload->>'foodTotalCost')::numeric, 0);
  v_apply_stock boolean := v_id IS NULL OR COALESCE((p_payload->>'updateStock')::boolean, false);
  v_unit text := CASE WHEN v_mode = 'weight' THEN 'kg' ELSE 'portion' END;
  v_full_price integer := COALESCE((v_sizes -> 0 ->> 'price')::integer, 0);
  v_cost numeric := 0;
  v_existing boolean := false;
  v_row public.drinks%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  IF NOT public.is_bar_owner(p_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Product name is required'; END IF;
  PERFORM public.validate_food_sizes(v_mode, v_sizes);
  IF v_initial < 0 OR v_initial > 1000000 OR v_total_cost < 0 OR v_total_cost > 1000000000 THEN
    RAISE EXCEPTION 'Food stock and total paid must be valid';
  END IF;
  IF v_initial = 0 AND v_total_cost <> 0 THEN
    RAISE EXCEPTION 'Enter zero total paid when no opening food stock is counted';
  END IF;
  IF v_initial <> round(v_initial, 3) THEN
    RAISE EXCEPTION 'Food opening stock supports up to 0.001 kg or full-portion equivalents';
  END IF;

  IF v_id IS NOT NULL THEN
    SELECT * INTO v_row FROM public.drinks WHERE id = v_id AND bar_id = p_bar_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
    v_existing := true;
  ELSE
    v_id := gen_random_uuid()::text;
  END IF;
  IF NOT v_existing OR v_apply_stock THEN
    v_cost := CASE WHEN v_initial > 0 THEN v_total_cost / v_initial ELSE 0 END;
  ELSE
    v_cost := v_row.cost;
  END IF;

  IF NOT v_existing THEN
    INSERT INTO public.drinks (
      id, bar_id, name, cost, size, full_price, half_price, quarter_price,
      shot_ml, shot_price, unit, sub_unit, cups, keg, goods, divisible,
      barrel_ml, stock_ml, open, barrels, product_type, food_mode, food_unit_cost
    ) VALUES (
      v_id, p_bar_id, v_name, v_cost, 1, v_full_price, 0, 0, 0, 0,
      v_unit, '', v_sizes, 0, 1, 0, 50000, v_initial, v_initial, 0, 'food', v_mode, v_cost
    ) RETURNING * INTO v_row;
  ELSE
    UPDATE public.drinks SET
      name = v_name,
      cost = CASE WHEN v_apply_stock THEN v_cost ELSE cost END,
      food_unit_cost = CASE WHEN v_apply_stock THEN v_cost ELSE food_unit_cost END,
      size = 1, full_price = v_full_price,
      half_price = 0, quarter_price = 0, shot_ml = 0, shot_price = 0,
      unit = v_unit, sub_unit = '', cups = v_sizes, keg = 0, goods = 1,
      divisible = 0, barrel_ml = 50000, product_type = 'food', food_mode = v_mode,
      stock_ml = CASE WHEN v_apply_stock THEN v_initial ELSE stock_ml END,
      open = CASE WHEN v_apply_stock THEN v_initial ELSE open END,
      barrels = CASE WHEN v_apply_stock THEN 0 ELSE barrels END
    WHERE id = v_id AND bar_id = p_bar_id
    RETURNING * INTO v_row;
  END IF;
  RETURN to_jsonb(v_row);
END;
$$;
REVOKE ALL ON FUNCTION public._offline_save_food_drink(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._offline_save_food_drink(text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public._offline_save_drink(p_bar_id text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_id text := NULLIF(btrim(COALESCE(p_payload->>'id', '')), '');
  v_category text := COALESCE(p_payload->>'category', '');
  v_name text := left(btrim(COALESCE(p_payload->>'name', '')), 60);
  v_size numeric := (p_payload->>'size')::numeric;
  v_keg integer := CASE WHEN v_category = 'keg' THEN 1 ELSE 0 END;
  v_goods integer := CASE WHEN v_category IN ('goods', 'pack') THEN 1 ELSE 0 END;
  v_divisible integer := CASE WHEN COALESCE((p_payload->>'divisible')::boolean, true) THEN 1 ELSE 0 END;
  v_apply_stock boolean := v_id IS NULL OR COALESCE((p_payload->>'updateStock')::boolean, false);
  v_initial numeric := COALESCE((p_payload->>'initialStock')::numeric, 0);
  v_initial_pieces numeric := COALESCE((p_payload->>'initialPieces')::numeric, 0);
  v_barrels integer := COALESCE((p_payload->>'barrels')::integer, 0);
  v_product_type text;
  v_sell_single boolean;
  v_sell_pack boolean;
  v_full_price integer;
  v_shot_ml numeric(12,3);
  v_shot_price integer;
  v_full_price_input numeric := COALESCE((p_payload->>'fullPrice')::numeric, 0);
  v_shot_ml_input numeric := COALESCE((p_payload->>'shotMl')::numeric, 0);
  v_shot_price_input numeric := COALESCE((p_payload->>'shotPrice')::numeric, 0);
  v_existing boolean := false;
  v_row public.drinks%ROWTYPE;
BEGIN
  IF COALESCE(p_payload->>'category', '') = 'food' THEN
    RETURN public._offline_save_food_drink(p_bar_id, p_payload);
  END IF;
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  IF NOT public.is_bar_owner(p_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Product name is required'; END IF;
  IF v_category NOT IN ('bottle', 'goods', 'keg', 'pack') THEN RAISE EXCEPTION 'Choose a valid product category'; END IF;
  IF v_size <= 0 OR v_size > 100000 THEN RAISE EXCEPTION 'Enter a valid product size'; END IF;
  IF v_initial < 0 OR v_barrels < 0 THEN RAISE EXCEPTION 'Stock cannot be negative'; END IF;

  v_product_type := CASE WHEN v_category = 'pack' THEN 'pack'
    WHEN v_category = 'goods' THEN NULL ELSE v_category END;
  v_sell_single := CASE WHEN v_category = 'pack' THEN COALESCE(
    (p_payload->>'sellSingle')::boolean,
    COALESCE((p_payload->>'shotMl')::numeric, 0) > 0 AND COALESCE((p_payload->>'shotPrice')::integer, 0) > 0
  ) ELSE false END;
  v_sell_pack := CASE WHEN v_category = 'pack' THEN COALESCE(
    (p_payload->>'sellPack')::boolean, COALESCE((p_payload->>'fullPrice')::integer, 0) > 0
  ) ELSE false END;
  IF v_category = 'pack' THEN
    IF v_size IS NULL OR v_size <= 0 OR v_size > 100000 OR v_size <> round(v_size) THEN
      RAISE EXCEPTION 'Pieces inside must be a positive whole number';
    END IF;
    IF v_initial IS NULL OR v_initial < 0 OR v_initial > 1000000 OR v_initial <> round(v_initial)
       OR v_initial_pieces IS NULL OR v_initial_pieces < 0 OR v_initial_pieces > 1000000
       OR v_initial_pieces <> round(v_initial_pieces) THEN
      RAISE EXCEPTION 'Pack stock must use whole packs and whole loose pieces';
    END IF;
    IF v_full_price_input <> round(v_full_price_input)
       OR v_shot_price_input <> round(v_shot_price_input)
       OR (v_sell_single AND v_shot_ml_input <> round(v_shot_ml_input)) THEN
      RAISE EXCEPTION 'Pack prices and piece consumption must be whole numbers';
    END IF;
    IF btrim(COALESCE(p_payload->>'unit', '')) = '' THEN
      RAISE EXCEPTION 'Enter a packet or box name';
    END IF;
    IF (p_payload ? 'sellSingle') AND (p_payload ? 'sellPack')
       AND NOT v_sell_single AND NOT v_sell_pack THEN
      RAISE EXCEPTION 'Choose Single pieces or Whole pack';
    END IF;
    IF v_sell_single AND (
      COALESCE((p_payload->>'shotMl')::numeric, 0) <> 1
      OR COALESCE((p_payload->>'shotPrice')::integer, 0) <= 0
      OR btrim(COALESCE(p_payload->>'subUnit', '')) = ''
    ) THEN
      RAISE EXCEPTION 'Single-piece selling needs one piece, a piece name, and a positive price';
    END IF;
    IF v_sell_pack AND COALESCE((p_payload->>'fullPrice')::integer, 0) <= 0 THEN
      RAISE EXCEPTION 'Enter a positive whole-pack price';
    END IF;
    IF v_initial_pieces < 0 OR v_initial_pieces >= v_size THEN
      RAISE EXCEPTION 'Loose pieces must be fewer than the pieces inside a pack';
    END IF;
  END IF;
  v_full_price := CASE WHEN v_category = 'pack' AND NOT v_sell_pack THEN 0
    ELSE COALESCE((p_payload->>'fullPrice')::integer, 0) END;
  v_shot_ml := CASE WHEN v_category = 'pack' THEN CASE WHEN v_sell_single THEN 1 ELSE 0 END
    ELSE COALESCE((p_payload->>'shotMl')::numeric, 0) END;
  v_shot_price := CASE WHEN v_category = 'pack' AND NOT v_sell_single THEN 0
    ELSE COALESCE((p_payload->>'shotPrice')::integer, 0) END;

  IF v_id IS NOT NULL THEN
    SELECT * INTO v_row FROM public.drinks WHERE id = v_id AND bar_id = p_bar_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
    v_existing := true;
  ELSE
    v_id := gen_random_uuid()::text;
  END IF;

  IF NOT v_existing THEN
    INSERT INTO public.drinks (
      id, bar_id, name, cost, size, full_price, half_price, quarter_price,
      shot_ml, shot_price, unit, sub_unit, cups, keg, goods, divisible,
      barrel_ml, stock_ml, open, barrels, product_type
    ) VALUES (
      v_id, p_bar_id, v_name, COALESCE((p_payload->>'cost')::numeric, 0), v_size,
      v_full_price,
      COALESCE((p_payload->>'halfPrice')::integer, 0),
      COALESCE((p_payload->>'quarterPrice')::integer, 0),
      v_shot_ml,
      v_shot_price,
      left(COALESCE(p_payload->>'unit', ''), 24),
      left(COALESCE(p_payload->>'subUnit', ''), 24),
      CASE WHEN v_category = 'keg' THEN COALESCE(p_payload->'cups', '[]'::jsonb) ELSE '[]'::jsonb END,
      v_keg, v_goods, v_divisible,
      CASE WHEN v_category = 'keg' THEN greatest(1, round(v_size)::integer) ELSE 50000 END,
      CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size WHEN v_category = 'pack' THEN v_initial * v_size + v_initial_pieces ELSE v_initial * v_size END,
      CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size WHEN v_category = 'pack' THEN v_initial + v_initial_pieces / v_size ELSE v_initial END,
      CASE WHEN v_category = 'keg' THEN v_barrels ELSE 0 END, v_product_type
    ) RETURNING * INTO v_row;
  ELSE
    UPDATE public.drinks SET
      name = v_name,
      cost = COALESCE((p_payload->>'cost')::numeric, 0),
      size = v_size,
      full_price = v_full_price,
      half_price = COALESCE((p_payload->>'halfPrice')::integer, 0),
      quarter_price = COALESCE((p_payload->>'quarterPrice')::integer, 0),
      shot_ml = v_shot_ml,
      shot_price = v_shot_price,
      unit = left(COALESCE(p_payload->>'unit', ''), 24),
      sub_unit = left(COALESCE(p_payload->>'subUnit', ''), 24),
      cups = CASE WHEN v_category = 'keg' THEN COALESCE(p_payload->'cups', '[]'::jsonb) ELSE '[]'::jsonb END,
      keg = v_keg,
      goods = v_goods,
      product_type = v_product_type,
      divisible = v_divisible,
      barrel_ml = CASE WHEN v_category = 'keg' THEN greatest(1, round(v_size)::integer) ELSE 50000 END,
      stock_ml = CASE WHEN v_apply_stock THEN
        CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size WHEN v_category = 'pack' THEN v_initial * v_size + v_initial_pieces ELSE v_initial * v_size END
        ELSE stock_ml END,
      open = CASE WHEN v_apply_stock THEN
        CASE WHEN v_category = 'keg' THEN v_initial + v_barrels * v_size WHEN v_category = 'pack' THEN v_initial + v_initial_pieces / v_size ELSE v_initial END
        ELSE open END,
      barrels = CASE WHEN v_apply_stock THEN
        CASE WHEN v_category = 'keg' THEN v_barrels ELSE 0 END ELSE barrels END
    WHERE id = v_id AND bar_id = p_bar_id
    RETURNING * INTO v_row;
  END IF;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public._offline_save_drink(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._offline_save_drink(text, jsonb) TO service_role;



-- Food-aware stocktake calculations.

CREATE OR REPLACE FUNCTION public.save_stocktake(
  p_counts jsonb, p_note text DEFAULT '', p_set_shelf boolean DEFAULT true
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text; v_name text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_row public.drinks%ROWTYPE; v_count numeric; v_base numeric; v_rest numeric; v_waste numeric;
  v_owner_ml numeric; v_owner_units numeric; v_consumed numeric; v_rates numeric[];
  v_min_rate numeric; v_max_rate numeric; v_band_min integer := 0; v_band_max integer := 0;
  v_ledger integer := 0; v_cogs numeric; v_profit_min integer := 0; v_profit_max integer := 0;
  v_total_min integer := 0; v_total_max integer := 0; v_total_ledger integer := 0;
  v_total_consumed numeric := 0; v_total_cogs integer := 0;
  v_prev_counts jsonb := '{}'::jsonb; v_since bigint := 0;
  v_take_id text := gen_random_uuid()::text; v_counted integer := 0; v_costed integer := 0;
  v_totals jsonb; v_variance_ok boolean := true;
BEGIN
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN RAISE EXCEPTION 'Owner access is required'; END IF;
  IF COALESCE(p_counts, '{}'::jsonb) = '{}'::jsonb THEN RAISE EXCEPTION 'Enter at least one shelf count'; END IF;
  SELECT max(t) INTO v_since FROM public.stocktakes WHERE bar_id = v_bar_id AND t < v_now;
  v_since := COALESCE(v_since, 0);
  SELECT counts INTO v_prev_counts FROM public.stocktakes WHERE bar_id = v_bar_id ORDER BY t DESC LIMIT 1;

  FOR v_row IN SELECT * FROM public.drinks WHERE bar_id = v_bar_id ORDER BY name LOOP
    IF p_counts ? v_row.id THEN
      v_count := greatest(0, COALESCE((p_counts ->> v_row.id)::numeric, 0));
      v_base := CASE WHEN v_prev_counts ? v_row.id
                     THEN greatest(0, COALESCE((v_prev_counts ->> v_row.id)::numeric, 0))
                     ELSE v_row.open END;
      SELECT COALESCE(sum(qty), 0) INTO v_rest FROM public.restocks
      WHERE bar_id = v_bar_id AND drink = v_row.id AND t > v_since;
      SELECT COALESCE(sum(qty), 0) INTO v_waste FROM public.waste
      WHERE bar_id = v_bar_id AND drink = v_row.id AND t > v_since;
      SELECT COALESCE(sum(CASE WHEN s.price >= 0 THEN 1 ELSE -1 END *
        CASE WHEN s.pour_ml <> 0 THEN abs(s.pour_ml) ELSE public.pour_units_of(v_row, s.size, s.qty) END), 0)
      INTO v_owner_ml FROM public.sales s
      WHERE s.bar_id = v_bar_id AND s.drink = v_row.id AND s.pay = 'owner' AND s.t > v_since;
      v_owner_units := CASE WHEN v_row.product_type = 'food' OR v_row.keg = 1 THEN v_owner_ml
                            ELSE v_owner_ml / greatest(0.001, v_row.size) END;
      v_consumed := greatest(0, v_base + v_rest - v_waste - v_owner_units - v_count);
      v_rates := public.drink_unit_rates(v_row);
      v_band_min := 0; v_band_max := 0;
      IF array_length(v_rates, 1) > 0 THEN
        SELECT min(r), max(r) INTO v_min_rate, v_max_rate FROM unnest(v_rates) AS r;
        v_band_min := round(v_consumed * v_min_rate)::integer;
        v_band_max := round(v_consumed * v_max_rate)::integer;
      END IF;
      SELECT COALESCE(sum(s.price), 0) INTO v_ledger FROM public.sales s
      WHERE s.bar_id = v_bar_id AND s.drink = v_row.id AND s.pay <> 'owner' AND s.t > v_since;
      v_cogs := 0;
      IF COALESCE(v_row.cost, 0) > 0
         OR (v_row.product_type = 'food' AND COALESCE(v_row.food_unit_cost, 0) > 0) THEN
        v_cogs := CASE WHEN v_row.product_type = 'food' THEN public.stock_unit_cost(v_row) * v_consumed
                       WHEN v_row.keg = 1 THEN v_row.cost * v_consumed / greatest(1, v_row.barrel_ml)
                       ELSE v_row.cost * v_consumed END;
        v_costed := v_costed + 1;
        v_profit_min := v_profit_min + (v_band_min - round(v_cogs)::integer);
        v_profit_max := v_profit_max + (v_band_max - round(v_cogs)::integer);
      END IF;
      UPDATE public.drinks
      SET open = v_count,
          stock_ml = CASE WHEN v_row.product_type = 'food' OR v_row.keg = 1 THEN v_count ELSE round(v_count * v_row.size, 3) END,
          sold_ml = CASE WHEN COALESCE(p_set_shelf, true) THEN 0 ELSE sold_ml END
      WHERE id = v_row.id AND bar_id = v_bar_id;
      v_totals := COALESCE(v_totals, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
        'drink', v_row.id, 'name', v_row.name, 'consumed', v_consumed,
        'expected_min', v_band_min, 'expected_max', v_band_max,
        'ledger', v_ledger, 'cogs', round(v_cogs)::integer,
        'ok', v_ledger >= v_band_min - 1 AND v_ledger <= v_band_max + 1));
      IF v_ledger < v_band_min - 1 OR v_ledger > v_band_max + 1 THEN v_variance_ok := false; END IF;
      v_total_min := v_total_min + v_band_min;
      v_total_max := v_total_max + v_band_max;
      v_total_ledger := v_total_ledger + v_ledger;
      v_total_consumed := v_total_consumed + v_consumed;
      v_total_cogs := v_total_cogs + round(v_cogs)::integer;
      v_band_min := 0; v_band_max := 0; v_ledger := 0;
      v_counted := v_counted + 1;
    END IF;
  END LOOP;
  IF v_counted = 0 THEN RAISE EXCEPTION 'Enter at least one shelf count'; END IF;
  v_totals := jsonb_build_object(
    'items_counted', v_counted,
    'costed_drinks', v_costed,
    'variance_ok', v_variance_ok,
    'profit_min', v_profit_min,
    'profit_max', v_profit_max,
    'since', v_since,
    'lines', COALESCE(v_totals, '[]'::jsonb));
  INSERT INTO public.stocktakes (id, bar_id, t, by_user, by_name, note, counts, totals, created_at,
    set_shelf, expected_min, expected_max, ledger, consumed_units, cogs, profit_min, profit_max)
  VALUES (v_take_id, v_bar_id, v_now, auth.uid()::text, COALESCE(v_name, ''),
    left(COALESCE(p_note, ''), 120), COALESCE(p_counts, '{}'::jsonb), v_totals, v_now,
    COALESCE(p_set_shelf, true), v_total_min, v_total_max, v_total_ledger,
    v_total_consumed, v_total_cogs, v_profit_min, v_profit_max);
  INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at)
  VALUES (v_bar_id, 'stocktake', jsonb_build_object('id', v_take_id, 'counts', p_counts,
    'note', left(COALESCE(p_note, ''), 120), 'variance_ok', v_variance_ok),
    auth.uid()::text, COALESCE(v_name, ''), v_now);
  RETURN jsonb_build_object('id', v_take_id, 'items_counted', v_counted, 't', v_now,
    'variance_ok', v_variance_ok, 'expected_min', v_total_min, 'expected_max', v_total_max,
    'ledger', v_total_ledger, 'consumed_units', v_total_consumed,
    'cogs', v_total_cogs, 'profit_min', v_profit_min, 'profit_max', v_profit_max,
    'lines', v_totals -> 'lines');
END;
$$;


CREATE OR REPLACE FUNCTION public.save_stocktake_offline(
  p_counts jsonb,
  p_note text DEFAULT '',
  p_set_shelf boolean DEFAULT true,
  p_occurred_at bigint DEFAULT NULL,
  p_synced_at bigint DEFAULT NULL,
  p_shift_id text DEFAULT NULL,
  p_oid text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_name text;
  v_synced_at bigint := COALESCE(p_synced_at, (extract(epoch from now()) * 1000)::bigint);
  v_occurred_at bigint := COALESCE(p_occurred_at, v_synced_at);
  v_row public.drinks%ROWTYPE;
  v_count numeric;
  v_base numeric;
  v_rest numeric;
  v_waste numeric;
  v_owner_ml numeric;
  v_owner_units numeric;
  v_consumed numeric;
  v_rates numeric[];
  v_min_rate numeric;
  v_max_rate numeric;
  v_band_min integer := 0;
  v_band_max integer := 0;
  v_ledger integer := 0;
  v_cogs numeric;
  v_profit_min integer := 0;
  v_profit_max integer := 0;
  v_total_min integer := 0;
  v_total_max integer := 0;
  v_total_ledger integer := 0;
  v_total_consumed numeric := 0;
  v_total_cogs integer := 0;
  v_prev_counts jsonb := '{}'::jsonb;
  v_since bigint := 0;
  v_take_id text := gen_random_uuid()::text;
  v_counted integer := 0;
  v_costed integer := 0;
  v_totals jsonb;
  v_variance_ok boolean := true;
  v_existing jsonb;
  v_existing_type text;
BEGIN
  IF v_occurred_at <= 0 OR v_occurred_at > v_synced_at THEN
    RAISE EXCEPTION 'Shelf count time cannot be in the future';
  END IF;
  SELECT bar_id, full_name INTO v_bar_id, v_name FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.is_bar_owner(v_bar_id) THEN
    RAISE EXCEPTION 'Owner access is required';
  END IF;
  IF jsonb_typeof(p_counts) IS DISTINCT FROM 'object' OR COALESCE(p_counts, '{}'::jsonb) = '{}'::jsonb THEN
    RAISE EXCEPTION 'Enter at least one shelf count';
  END IF;
  IF p_shift_id IS NOT NULL AND btrim(p_shift_id) <> '' AND NOT EXISTS (
    SELECT 1 FROM public.shifts WHERE id = p_shift_id AND bar_id = v_bar_id
  ) THEN
    RAISE EXCEPTION 'Shift does not belong to this bar';
  END IF;
  IF COALESCE(p_oid, '') <> '' THEN
    SELECT payload, type INTO v_existing, v_existing_type FROM public.changes
      WHERE bar_id = v_bar_id AND oid = p_oid LIMIT 1;
    IF FOUND THEN
      IF v_existing_type IS DISTINCT FROM 'stocktake' THEN
        RAISE EXCEPTION 'Operation ID was already used for a different transaction';
      END IF;
      RETURN jsonb_build_object(
        'duplicate', true, 'id', v_existing ->> 'id', 't', v_existing ->> 'occurred_at'
      );
    END IF;
  END IF;

  SELECT max(t) INTO v_since FROM public.stocktakes
    WHERE bar_id = v_bar_id AND t < v_occurred_at;
  v_since := COALESCE(v_since, 0);
  SELECT counts INTO v_prev_counts FROM public.stocktakes
    WHERE bar_id = v_bar_id AND t < v_occurred_at ORDER BY t DESC LIMIT 1;

  FOR v_row IN SELECT * FROM public.drinks WHERE bar_id = v_bar_id ORDER BY name LOOP
    IF p_counts ? v_row.id THEN
      v_count := greatest(0, COALESCE((p_counts ->> v_row.id)::numeric, 0));
      v_base := CASE WHEN v_prev_counts ? v_row.id
                     THEN greatest(0, COALESCE((v_prev_counts ->> v_row.id)::numeric, 0))
                     ELSE v_row.open END;
      SELECT COALESCE(sum(qty), 0) INTO v_rest FROM public.restocks
        WHERE bar_id = v_bar_id AND drink = v_row.id
          AND t > v_since AND t <= v_occurred_at;
      SELECT COALESCE(sum(qty), 0) INTO v_waste FROM public.waste
        WHERE bar_id = v_bar_id AND drink = v_row.id
          AND t > v_since AND t <= v_occurred_at;
      SELECT COALESCE(sum(CASE WHEN s.price >= 0 THEN 1 ELSE -1 END *
        CASE WHEN s.pour_ml <> 0 THEN abs(s.pour_ml) ELSE public.pour_units_of(v_row, s.size, s.qty) END), 0)
      INTO v_owner_ml FROM public.sales s
        WHERE s.bar_id = v_bar_id AND s.drink = v_row.id AND s.pay = 'owner'
          AND s.t > v_since AND s.t <= v_occurred_at;
      v_owner_units := CASE WHEN v_row.product_type = 'food' OR v_row.keg = 1 THEN v_owner_ml
                            ELSE v_owner_ml / greatest(0.001, v_row.size) END;
      v_consumed := greatest(0, v_base + v_rest - v_waste - v_owner_units - v_count);
      v_rates := public.drink_unit_rates(v_row);
      v_band_min := 0;
      v_band_max := 0;
      IF array_length(v_rates, 1) > 0 THEN
        SELECT min(r), max(r) INTO v_min_rate, v_max_rate FROM unnest(v_rates) AS r;
        v_band_min := round(v_consumed * v_min_rate)::integer;
        v_band_max := round(v_consumed * v_max_rate)::integer;
      END IF;
      SELECT COALESCE(sum(s.price), 0) INTO v_ledger FROM public.sales s
        WHERE s.bar_id = v_bar_id AND s.drink = v_row.id AND s.pay <> 'owner'
          AND s.t > v_since AND s.t <= v_occurred_at;
      v_cogs := 0;
      IF COALESCE(v_row.cost, 0) > 0
         OR (v_row.product_type = 'food' AND COALESCE(v_row.food_unit_cost, 0) > 0) THEN
        v_cogs := CASE WHEN v_row.product_type = 'food' THEN public.stock_unit_cost(v_row) * v_consumed
                       WHEN v_row.keg = 1 THEN v_row.cost * v_consumed / greatest(1, v_row.barrel_ml)
                       ELSE v_row.cost * v_consumed END;
        v_costed := v_costed + 1;
        v_profit_min := v_profit_min + (v_band_min - round(v_cogs)::integer);
        v_profit_max := v_profit_max + (v_band_max - round(v_cogs)::integer);
      END IF;
      UPDATE public.drinks
        SET open = v_count,
            stock_ml = CASE WHEN v_row.product_type = 'food' OR v_row.keg = 1 THEN v_count ELSE round(v_count * v_row.size, 3) END,
            sold_ml = CASE WHEN COALESCE(p_set_shelf, true) THEN 0 ELSE sold_ml END
        WHERE id = v_row.id AND bar_id = v_bar_id;
      v_totals := COALESCE(v_totals, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
        'drink', v_row.id, 'name', v_row.name, 'consumed', v_consumed,
        'expected_min', v_band_min, 'expected_max', v_band_max,
        'ledger', v_ledger, 'cogs', round(v_cogs)::integer,
        'ok', v_ledger >= v_band_min - 1 AND v_ledger <= v_band_max + 1));
      IF v_ledger < v_band_min - 1 OR v_ledger > v_band_max + 1 THEN v_variance_ok := false; END IF;
      v_total_min := v_total_min + v_band_min;
      v_total_max := v_total_max + v_band_max;
      v_total_ledger := v_total_ledger + v_ledger;
      v_total_consumed := v_total_consumed + v_consumed;
      v_total_cogs := v_total_cogs + round(v_cogs)::integer;
      v_band_min := 0;
      v_band_max := 0;
      v_ledger := 0;
      v_counted := v_counted + 1;
    END IF;
  END LOOP;
  IF v_counted = 0 THEN RAISE EXCEPTION 'Enter at least one shelf count'; END IF;
  v_totals := jsonb_build_object(
    'items_counted', v_counted, 'costed_drinks', v_costed, 'variance_ok', v_variance_ok,
    'profit_min', v_profit_min, 'profit_max', v_profit_max, 'since', v_since,
    'lines', COALESCE(v_totals, '[]'::jsonb));
  INSERT INTO public.stocktakes (
    id, bar_id, t, by_user, by_name, note, counts, totals, created_at, set_shelf,
    expected_min, expected_max, ledger, consumed_units, cogs, profit_min, profit_max
  ) VALUES (
    v_take_id, v_bar_id, v_occurred_at, auth.uid()::text, COALESCE(v_name, ''),
    left(COALESCE(p_note, ''), 120), p_counts, v_totals, v_synced_at,
    COALESCE(p_set_shelf, true), v_total_min, v_total_max, v_total_ledger,
    v_total_consumed, v_total_cogs, v_profit_min, v_profit_max
  );
  INSERT INTO public.changes (bar_id, type, payload, oid, uid, uname, created_at)
  VALUES (
    v_bar_id, 'stocktake',
    jsonb_build_object(
      'id', v_take_id, 'counts', p_counts, 'note', left(COALESCE(p_note, ''), 120),
      'variance_ok', v_variance_ok, 'occurred_at', v_occurred_at,
      'synced_at', v_synced_at, 'shift_id', p_shift_id
    ),
    NULLIF(p_oid, ''), auth.uid()::text, COALESCE(v_name, ''), v_synced_at
  );
  RETURN jsonb_build_object(
    'id', v_take_id, 'items_counted', v_counted, 't', v_occurred_at,
    'occurred_at', v_occurred_at, 'synced_at', v_synced_at, 'shift_id', p_shift_id,
    'variance_ok', v_variance_ok, 'expected_min', v_total_min, 'expected_max', v_total_max,
    'ledger', v_total_ledger, 'consumed_units', v_total_consumed, 'cogs', v_total_cogs,
    'profit_min', v_profit_min, 'profit_max', v_profit_max, 'lines', v_totals -> 'lines'
  );
END;
$$;

-- Receipt routing for total-paid food restocks.

CREATE OR REPLACE FUNCTION public.run_bar_operation(
  p_operation_id text,
  p_type text,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_bar_id text;
  v_existing public.offline_operation_receipts%ROWTYPE;
  v_result jsonb;
  v_one jsonb;
  v_sale jsonb;
  v_oid text;
  v_results jsonb := '[]'::jsonb;
  v_counts jsonb;
  v_rows integer;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  IF p_operation_id IS NULL OR btrim(p_operation_id) = '' OR length(p_operation_id) > 100 THEN
    RAISE EXCEPTION 'A valid operation ID is required';
  END IF;
  IF p_type NOT IN (
    'sale', 'sale_batch', 'return', 'save_return', 'restock', 'owner_cash_take',
    'debt', 'debt_phone', 'stocktake', 'waste', 'barrel', 'shift', 'shift_lock',
    'shift_unlock', 'money', 'money_cutover', 'product_save', 'product_remove', 'new_day'
  ) THEN RAISE EXCEPTION 'Unknown offline operation type'; END IF;
  IF jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Operation payload must be an object'; END IF;
  IF COALESCE(NULLIF(btrim(COALESCE(p_payload->>'operationId', '')), ''), p_operation_id) IS DISTINCT FROM p_operation_id THEN
    RAISE EXCEPTION 'Operation ID and payload ID do not match';
  END IF;

  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = v_user;
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN RAISE EXCEPTION 'Bar access is required'; END IF;

  -- The insert and the business write commit or roll back together. If two
  -- devices race, the second insert waits and then reads the first receipt.
  INSERT INTO public.offline_operation_receipts (
    bar_id, operation_id, operation_type, payload
  ) VALUES (v_bar_id, p_operation_id, p_type, p_payload)
  ON CONFLICT (bar_id, operation_id) DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    SELECT * INTO v_existing FROM public.offline_operation_receipts
      WHERE bar_id = v_bar_id AND operation_id = p_operation_id;
    IF v_existing.operation_type IS DISTINCT FROM p_type OR v_existing.payload IS DISTINCT FROM p_payload THEN
      RAISE EXCEPTION 'Operation ID was already used for a different transaction';
    END IF;
    IF v_existing.response IS NULL THEN
      RAISE EXCEPTION 'The operation receipt is incomplete; review it before retrying';
    END IF;
    IF jsonb_typeof(v_existing.response) = 'object' THEN
      RETURN jsonb_set(v_existing.response, '{duplicate}', 'true'::jsonb, true);
    END IF;
    RETURN jsonb_build_object('duplicate', true, 'result', v_existing.response);
  END IF;

  CASE p_type
    WHEN 'sale' THEN
      v_result := public._offline_record_sale(p_payload, p_operation_id);
    WHEN 'sale_batch' THEN
      IF jsonb_typeof(p_payload->'sales') IS DISTINCT FROM 'array'
         OR jsonb_array_length(p_payload->'sales') = 0 THEN
        RAISE EXCEPTION 'The sale round is empty';
      END IF;
      FOR v_sale IN SELECT value FROM jsonb_array_elements(p_payload->'sales') LOOP
        v_oid := COALESCE(NULLIF(btrim(COALESCE(v_sale->>'operationId', '')), ''), gen_random_uuid()::text);
        v_one := public._offline_record_sale(v_sale, v_oid);
        v_results := v_results || jsonb_build_array(v_one);
      END LOOP;
      v_result := v_results;
    WHEN 'return' THEN
      EXECUTE 'SELECT to_jsonb(public.record_return_timed($1::bigint, $2, $3, $4, $5::bigint, $6::bigint, $7))'
        USING p_payload->>'saleId', COALESCE(p_payload->>'reason', ''), COALESCE(p_payload->>'approvedBy', ''),
          p_operation_id, (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'save_return' THEN
      EXECUTE 'SELECT to_jsonb(public.save_return_timed($1::bigint, $2, $3, $4, $5::bigint, $6::bigint, $7))'
        USING p_payload->>'saleId', COALESCE(p_payload->>'reason', ''), COALESCE(p_payload->>'approvedBy', ''),
          p_operation_id, (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'restock' THEN
      IF p_payload ? 'totalCost' THEN
        EXECUTE 'SELECT to_jsonb(public.record_food_restock_funded($1, $2::numeric, $3, $4, $5, $6::numeric, $7, $8::integer, $9::bigint, $10::bigint, $11))'
          USING p_payload->>'drinkId', p_payload->>'quantity', COALESCE(p_payload->>'note', ''), p_operation_id,
            COALESCE(p_payload->>'supplier', ''), (p_payload->>'totalCost')::numeric,
            COALESCE(p_payload->>'funding', CASE WHEN COALESCE((p_payload->>'paidFromDrawer')::boolean, false) THEN 'drawer' ELSE 'owner' END),
            COALESCE((p_payload->>'paidCost')::integer, 0), (p_payload->>'occurredAt')::bigint,
            (p_payload->>'syncedAt')::bigint, NULLIF(p_payload->>'shiftId', '') INTO v_result;
      ELSE
        EXECUTE 'SELECT to_jsonb(public.record_restock_funded($1, $2::numeric, $3, $4, $5, $6::numeric, $7, $8::integer, $9::bigint, $10::bigint, $11))'
          USING p_payload->>'drinkId', p_payload->>'quantity', COALESCE(p_payload->>'note', ''), p_operation_id,
            COALESCE(p_payload->>'supplier', ''), (p_payload->>'unitCost')::numeric,
            COALESCE(p_payload->>'funding', CASE WHEN COALESCE((p_payload->>'paidFromDrawer')::boolean, false) THEN 'drawer' ELSE 'owner' END),
            COALESCE((p_payload->>'paidCost')::integer, 0), (p_payload->>'occurredAt')::bigint,
            (p_payload->>'syncedAt')::bigint, NULLIF(p_payload->>'shiftId', '') INTO v_result;
      END IF;
    WHEN 'owner_cash_take' THEN
      EXECUTE 'SELECT to_jsonb(public.record_owner_cash_take_timed($1::integer, $2, $3, $4::bigint, $5::bigint, $6))'
        USING p_payload->>'amount', COALESCE(p_payload->>'note', ''), p_operation_id,
          (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'debt' THEN
      EXECUTE 'SELECT to_jsonb(public.adjust_customer_debt_timed($1, $2::integer, $3, $4, $5, $6::bigint, $7::bigint, $8))'
        USING p_payload->>'name', p_payload->>'amount', p_payload->>'action', COALESCE(p_payload->>'method', 'cash'),
          p_operation_id, (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'debt_phone' THEN
      EXECUTE 'SELECT to_jsonb(public.set_debt_phone_offline($1, $2, $3::bigint, $4::bigint, $5, $6))'
        USING p_payload->>'name', COALESCE(p_payload->>'phone', ''),
          (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', ''), p_operation_id INTO v_result;
    WHEN 'stocktake' THEN
      EXECUTE 'SELECT to_jsonb(public.save_stocktake_offline($1, $2, true, $3::bigint, $4::bigint, $5, $6))'
        USING COALESCE(p_payload->'counts', '{}'::jsonb), COALESCE(p_payload->>'note', ''),
          (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', ''), p_operation_id INTO v_result;
    WHEN 'waste' THEN
      EXECUTE 'SELECT to_jsonb(public.record_waste_offline($1, $2::numeric, $3, $4, $5, $6::bigint, $7::bigint, $8))'
        USING p_payload->>'drinkId', p_payload->>'quantity', COALESCE(p_payload->>'note', ''),
          p_operation_id, COALESCE(p_payload->>'reason', ''), (p_payload->>'occurredAt')::bigint,
          (p_payload->>'syncedAt')::bigint, NULLIF(p_payload->>'shiftId', '') INTO v_result;
    WHEN 'barrel' THEN
      EXECUTE 'SELECT to_jsonb(public.manage_barrel_stock_offline($1, $2, $3::integer, $4::bigint, $5::bigint, $6, $7))'
        USING p_payload->>'drinkId', p_payload->>'action', COALESCE((p_payload->>'quantity')::integer, 0),
          (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          NULLIF(p_payload->>'shiftId', ''), p_operation_id INTO v_result;
    WHEN 'shift' THEN
      v_counts := COALESCE(p_payload->'counts', '{}'::jsonb);
      IF p_payload->>'action' = 'count' THEN
        v_counts := v_counts || jsonb_build_object('operation_id', p_operation_id);
      END IF;
      EXECUTE 'SELECT to_jsonb(public.record_shift_offline($1, $2, $3, $4::integer, $5::integer, $6::integer, $7, $8::bigint))'
        USING p_payload->>'action', COALESCE(p_payload->>'id', ''), v_counts,
          COALESCE((p_payload->>'cash')::integer, 0), COALESCE((p_payload->>'mpesa')::integer, 0),
          COALESCE((p_payload->>'debt')::integer, 0), p_operation_id, (p_payload->>'occurredAt')::bigint INTO v_result;
    WHEN 'shift_lock' THEN
      EXECUTE 'SELECT to_jsonb(public.shift_lock($1))' USING p_payload->>'shiftId' INTO v_result;
    WHEN 'shift_unlock' THEN
      EXECUTE 'SELECT to_jsonb(public.shift_unlock($1))' USING p_payload->>'shiftId' INTO v_result;
    WHEN 'money' THEN
      EXECUTE 'SELECT to_jsonb(public.record_money($1, $2, $3::bigint, $4, $5, $6::bigint, $7::bigint, $8, $9))'
        USING p_payload->>'category', p_payload->>'account', p_payload->>'amount',
          NULLIF(p_payload->>'counterAccount', ''), p_payload->>'note', (p_payload->>'occurredAt')::bigint,
          (p_payload->>'syncedAt')::bigint, NULLIF(p_payload->>'shiftId', ''), p_operation_id INTO v_result;
    WHEN 'money_cutover' THEN
      EXECUTE 'SELECT to_jsonb(public.set_money_cutover($1::bigint, $2::bigint, $3::bigint, $4))'
        USING p_payload->>'cutoverAt', p_payload->>'cashOpening', p_payload->>'mpesaOpening',
          COALESCE(p_payload->>'note', '') INTO v_result;
    WHEN 'product_save' THEN
      v_result := public._offline_save_drink(v_bar_id, p_payload);
    WHEN 'product_remove' THEN
      v_result := public._offline_remove_drink(v_bar_id, p_payload);
    WHEN 'new_day' THEN
      EXECUTE 'SELECT to_jsonb(public.start_new_business_day_offline($1::bigint, $2::bigint, $3))'
        USING (p_payload->>'occurredAt')::bigint, (p_payload->>'syncedAt')::bigint,
          p_operation_id INTO v_result;
    ELSE
      RAISE EXCEPTION 'Unknown offline operation type';
  END CASE;

  IF v_result IS NULL THEN v_result := jsonb_build_object('ok', true); END IF;
  UPDATE public.offline_operation_receipts
    SET response = v_result, completed_at = (extract(epoch from now()) * 1000)::bigint
    WHERE bar_id = v_bar_id AND operation_id = p_operation_id;
  RETURN v_result;
END;
$$;

COMMIT;
