-- 022: Phase 1 pack items. Additive only: no stock, price, sale, or debt rows
-- are rewritten. Existing goods rows remain readable as legacy goods; new pack
-- rows use product_type='pack' and store stock_ml as physical pieces.

BEGIN;

ALTER TABLE public.drinks ADD COLUMN IF NOT EXISTS product_type text;

-- Label old bottle/keg rows, but deliberately leave legacy goods null so their
-- old portion labels and behavior remain compatible.
UPDATE public.drinks
SET product_type = CASE WHEN keg = 1 THEN 'keg' ELSE 'bottle' END
WHERE product_type IS NULL AND goods = 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'drinks_product_type_check'
  ) THEN
    ALTER TABLE public.drinks ADD CONSTRAINT drinks_product_type_check
      CHECK (product_type IS NULL OR product_type IN ('bottle', 'keg', 'pack', 'food'));
  END IF;
END;
$$;

-- A positive pack size is mandatory even for whole-pack-only items. No sale,
-- restock, waste, or stocktake path may silently divide by a missing/zero size.
CREATE OR REPLACE FUNCTION public.validate_pack_product(p_drink public.drinks)
RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_drink.product_type IS DISTINCT FROM 'pack' THEN RETURN; END IF;
  IF p_drink.goods IS DISTINCT FROM 1 OR p_drink.keg IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'Pack items must use the goods stock representation';
  END IF;
  IF p_drink.size IS NULL OR p_drink.size <= 0 OR p_drink.size <> round(p_drink.size) THEN
    RAISE EXCEPTION 'Pieces inside must be a positive whole number';
  END IF;
  IF btrim(COALESCE(p_drink.unit, '')) = '' THEN
    RAISE EXCEPTION 'Enter a packet or box name';
  END IF;
  IF COALESCE(p_drink.shot_ml, 0) NOT IN (0, 1) THEN
    RAISE EXCEPTION 'A pack piece sale must consume exactly one piece';
  END IF;
  IF COALESCE(p_drink.shot_ml, 0) = 1 AND (
    COALESCE(p_drink.shot_price, 0) <= 0 OR btrim(COALESCE(p_drink.sub_unit, '')) = ''
  ) THEN
    RAISE EXCEPTION 'Single-piece selling needs a piece name and a positive price';
  END IF;
  IF COALESCE(p_drink.shot_ml, 0) = 0 AND COALESCE(p_drink.shot_price, 0) <> 0 THEN
    RAISE EXCEPTION 'A disabled piece sale cannot retain a piece price';
  END IF;
  IF COALESCE(p_drink.full_price, 0) < 0 OR COALESCE(p_drink.shot_price, 0) < 0 THEN
    RAISE EXCEPTION 'Selling prices cannot be negative';
  END IF;
  -- Both prices may be zero temporarily so an owner can repair an existing
  -- item from the repair list. The counter continues to treat it as unsellable.
END;
$$;
REVOKE ALL ON FUNCTION public.validate_pack_product(public.drinks) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.validate_pack_product(public.drinks) TO service_role;

CREATE OR REPLACE FUNCTION public.enforce_pack_product_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public.validate_pack_product(NEW);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS drinks_pack_rules ON public.drinks;
CREATE TRIGGER drinks_pack_rules
  BEFORE INSERT OR UPDATE ON public.drinks
  FOR EACH ROW EXECUTE FUNCTION public.enforce_pack_product_trigger();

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
  v_size numeric(12,3) := (p_payload->>'size')::numeric;
  v_keg integer := CASE WHEN v_category = 'keg' THEN 1 ELSE 0 END;
  v_goods integer := CASE WHEN v_category IN ('goods', 'pack') THEN 1 ELSE 0 END;
  v_divisible integer := CASE WHEN COALESCE((p_payload->>'divisible')::boolean, true) THEN 1 ELSE 0 END;
  v_apply_stock boolean := v_id IS NULL OR COALESCE((p_payload->>'updateStock')::boolean, false);
  v_initial numeric(14,3) := COALESCE((p_payload->>'initialStock')::numeric, 0);
  v_initial_pieces numeric(14,3) := COALESCE((p_payload->>'initialPieces')::numeric, 0);
  v_barrels integer := COALESCE((p_payload->>'barrels')::integer, 0);
  v_product_type text;
  v_sell_single boolean;
  v_sell_pack boolean;
  v_full_price integer;
  v_shot_ml numeric(12,3);
  v_shot_price integer;
  v_existing boolean := false;
  v_row public.drinks%ROWTYPE;
BEGIN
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
    IF v_size <= 0 OR v_size <> round(v_size) THEN
      RAISE EXCEPTION 'Pieces inside must be a positive whole number';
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


-- Operation triggers cover both the online RPCs and the service-role offline
-- replay path. Returns are exempt from current-price checks: their original
-- pour and cost snapshots are authoritative and must remain reversible.
CREATE OR REPLACE FUNCTION public.enforce_pack_operation_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_drink public.drinks%ROWTYPE;
  v_key text;
  v_count numeric;
  v_pieces numeric;
BEGIN
  IF TG_TABLE_NAME = 'stocktakes' THEN
    FOR v_key IN SELECT jsonb_object_keys(COALESCE(NEW.counts, '{}'::jsonb)) LOOP
      v_drink := NULL;
      SELECT * INTO v_drink FROM public.drinks WHERE id = v_key AND bar_id = NEW.bar_id;
      IF NOT FOUND OR v_drink.product_type IS DISTINCT FROM 'pack' THEN CONTINUE; END IF;
      PERFORM public.validate_pack_product(v_drink);
      v_count := COALESCE((NEW.counts ->> v_key)::numeric, 0);
      v_pieces := v_count * v_drink.size;
      IF v_count < 0 OR v_pieces <> round(v_pieces) THEN
        RAISE EXCEPTION 'Pack stocktake counts must be whole packs plus whole loose pieces';
      END IF;
    END LOOP;
    RETURN NEW;
  END IF;

  v_drink := NULL;
  SELECT * INTO v_drink FROM public.drinks WHERE id = NEW.drink AND bar_id = NEW.bar_id;
  IF NOT FOUND OR v_drink.product_type IS DISTINCT FROM 'pack' THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'sales' THEN
    IF NEW.reverses_id IS NOT NULL THEN RETURN NEW; END IF;
  END IF;
  PERFORM public.validate_pack_product(v_drink);

  IF TG_TABLE_NAME = 'sales' THEN
    IF NEW.qty <= 0 OR NEW.size NOT IN ('unit', 'sub') THEN
      RAISE EXCEPTION 'Choose a valid pack portion';
    END IF;
    IF NEW.size = 'unit' AND COALESCE(v_drink.full_price, 0) <= 0 THEN
      RAISE EXCEPTION 'Set a whole-pack price first';
    END IF;
    IF NEW.size = 'sub' AND (COALESCE(v_drink.shot_ml, 0) <> 1 OR COALESCE(v_drink.shot_price, 0) <= 0) THEN
      RAISE EXCEPTION 'Set a piece price first';
    END IF;
  ELSIF TG_TABLE_NAME = 'restocks' THEN
    IF NEW.qty <= 0 OR NEW.qty <> round(NEW.qty) THEN
      RAISE EXCEPTION 'Pack restocks must be whole packs';
    END IF;
  ELSIF TG_TABLE_NAME = 'waste' THEN
    v_pieces := NEW.qty * v_drink.size;
    IF v_pieces <= 0 OR v_pieces <> round(v_pieces) THEN
      RAISE EXCEPTION 'Pack waste must be whole packs plus whole loose pieces';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_pack_operation_trigger() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enforce_pack_operation_trigger() TO service_role;

DROP TRIGGER IF EXISTS sales_pack_rules ON public.sales;
CREATE TRIGGER sales_pack_rules BEFORE INSERT ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.enforce_pack_operation_trigger();
DROP TRIGGER IF EXISTS restocks_pack_rules ON public.restocks;
CREATE TRIGGER restocks_pack_rules BEFORE INSERT ON public.restocks
  FOR EACH ROW EXECUTE FUNCTION public.enforce_pack_operation_trigger();
DROP TRIGGER IF EXISTS waste_pack_rules ON public.waste;
CREATE TRIGGER waste_pack_rules BEFORE INSERT ON public.waste
  FOR EACH ROW EXECUTE FUNCTION public.enforce_pack_operation_trigger();
DROP TRIGGER IF EXISTS stocktakes_pack_rules ON public.stocktakes;
CREATE TRIGGER stocktakes_pack_rules BEFORE INSERT ON public.stocktakes
  FOR EACH ROW EXECUTE FUNCTION public.enforce_pack_operation_trigger();

COMMIT;
