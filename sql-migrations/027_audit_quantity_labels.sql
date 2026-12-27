-- Normalize legacy plural unit labels without rewriting stored products or events.

BEGIN;

CREATE OR REPLACE FUNCTION public.audit_unit_label(p_unit text, p_count numeric)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_unit text := COALESCE(NULLIF(btrim(p_unit), ''), 'unit');
  v_lower text := lower(v_unit);
BEGIN
  IF p_count = 1 THEN
    IF v_lower LIKE '%ies' AND length(v_unit) > 3 THEN
      RETURN left(v_unit, length(v_unit) - 3) || 'y';
    ELSIF v_lower LIKE '%ches' OR v_lower LIKE '%shes' OR v_lower LIKE '%xes'
       OR v_lower LIKE '%zes' OR v_lower LIKE '%sses' OR v_lower LIKE '%buses' THEN
      RETURN left(v_unit, length(v_unit) - 2);
    ELSIF v_lower LIKE '%s' AND v_lower NOT LIKE '%ss' THEN
      RETURN left(v_unit, length(v_unit) - 1);
    END IF;
    RETURN v_unit;
  END IF;
  IF v_lower IN ('kg', 'ml') THEN RETURN v_unit; END IF;
  IF v_lower ~ '(s|es)$' THEN RETURN v_unit; END IF;
  IF v_lower ~ '(box|ch|sh|x|z)$' THEN RETURN v_unit || 'es'; END IF;
  IF v_lower LIKE '%y' THEN RETURN left(v_unit, length(v_unit) - 1) || 'ies'; END IF;
  RETURN v_unit || 's';
END;
$$;

-- Readable quantities are stored with the event, while the numeric delta stays
-- available for exact reconciliation and exports.
CREATE OR REPLACE FUNCTION public.audit_format_quantity(p_delta numeric, p_product jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_abs numeric := abs(coalesce(p_delta, 0));
  v_sign text := CASE WHEN p_delta > 0 THEN '+' WHEN p_delta < 0 THEN '-' ELSE '' END;
  v_type text := COALESCE(p_product->>'product_type', '');
  v_size numeric := COALESCE((p_product->>'size')::numeric, 0);
  v_unit text := COALESCE(NULLIF(p_product->>'unit', ''), '');
  v_sub_unit text := COALESCE(NULLIF(p_product->>'sub_unit', ''), 'piece');
  v_packs numeric;
  v_pieces numeric;
  v_units numeric;
  v_number text;
  v_label text;
BEGIN
  IF p_delta IS NULL OR p_delta = 0 THEN RETURN '0 units'; END IF;
  v_number := public.audit_format_decimal(v_abs);
  IF v_type = 'pack' AND v_size > 0 THEN
    v_packs := floor(v_abs / v_size);
    v_pieces := v_abs - v_packs * v_size;
    v_unit := COALESCE(NULLIF(v_unit, ''), 'pack');
    IF v_packs > 0 AND v_pieces > 0 THEN
      RETURN v_sign || public.audit_format_decimal(v_packs) || ' ' ||
        public.audit_unit_label(v_unit, v_packs) || ' + ' ||
        public.audit_format_decimal(v_pieces) || ' ' ||
        public.audit_unit_label(v_sub_unit, v_pieces);
    ELSIF v_packs > 0 THEN
      RETURN v_sign || public.audit_format_decimal(v_packs) || ' ' ||
        public.audit_unit_label(v_unit, v_packs);
    ELSE
      RETURN v_sign || public.audit_format_decimal(v_pieces) || ' ' ||
        public.audit_unit_label(v_sub_unit, v_pieces);
    END IF;
  END IF;
  IF v_type = 'food' THEN
    v_unit := COALESCE(NULLIF(v_unit, ''), 'portion');
    IF v_unit = 'kg' THEN
      RETURN v_sign || v_number || ' kg';
    END IF;
    RETURN v_sign || v_number || ' ' || public.audit_unit_label(v_unit, v_abs);
  END IF;
  IF COALESCE((p_product->>'keg')::integer, 0) = 1 OR v_type = 'keg' THEN
    RETURN v_sign || v_number || ' ml';
  END IF;
  -- Legacy goods stored their unit size in size and had no product_type.
  -- Treat them like packs when a piece/sub-unit label is available.
  IF v_type = '' AND COALESCE((p_product->>'goods')::integer, 0) = 1
     AND v_size > 1 AND v_sub_unit <> 'piece' THEN
    v_packs := floor(v_abs / v_size);
    v_pieces := v_abs - v_packs * v_size;
    v_unit := COALESCE(NULLIF(v_unit, ''), 'unit');
    IF v_packs > 0 AND v_pieces > 0 THEN
      RETURN v_sign || public.audit_format_decimal(v_packs) || ' ' ||
        public.audit_unit_label(v_unit, v_packs) || ' + ' ||
        public.audit_format_decimal(v_pieces) || ' ' ||
        public.audit_unit_label(v_sub_unit, v_pieces);
    ELSIF v_packs > 0 THEN
      RETURN v_sign || public.audit_format_decimal(v_packs) || ' ' ||
        public.audit_unit_label(v_unit, v_packs);
    ELSE
      RETURN v_sign || public.audit_format_decimal(v_pieces) || ' ' ||
        public.audit_unit_label(v_sub_unit, v_pieces);
    END IF;
  END IF;
  IF v_size > 0 AND v_type NOT IN ('food', 'pack') THEN
    v_units := v_abs / v_size;
    v_number := public.audit_format_decimal(v_units);
    v_unit := COALESCE(NULLIF(v_unit, ''), 'bottle');
    RETURN v_sign || v_number || ' ' || public.audit_unit_label(v_unit, v_units);
  END IF;
  v_unit := COALESCE(NULLIF(v_unit, ''), 'unit');
  RETURN v_sign || v_number || ' ' || public.audit_unit_label(v_unit, v_abs);
END;
$$;

COMMIT;
