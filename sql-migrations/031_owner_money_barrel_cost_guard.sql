-- 031: Never price a backdated barrel movement from the product's current row.
--
-- Migration 030 protects waste rows and their receipt snapshots. Barrel taps
-- and reserve reductions also create waste, but their audit fallback is a
-- barrel event rather than a waste event. A later product-price edit must not
-- become the historical cost of that earlier movement. Current online barrel
-- operations (occurred_at = created_at) keep their exact product snapshot.

BEGIN;

CREATE OR REPLACE FUNCTION public.capture_stock_value_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_product jsonb := COALESCE(NEW.product_snapshot, '{}'::jsonb);
  v_unit_cost numeric;
  v_name text := COALESCE(NEW.product_name, '');
  v_waste_id text;
  v_is_waste boolean := NEW.event_type = 'waste' OR NEW.field = 'waste';
  v_is_barrel boolean := NEW.source_table = 'changes' AND NEW.event_type IN (
    'restock_barrels', 'set_barrels', 'set_barrel_ml', 'tap_barrel'
  );
  v_backdated_barrel boolean := v_is_barrel AND NEW.occurred_at < NEW.created_at;
BEGIN
  IF NEW.product_id IS NULL OR NEW.stock_after IS NULL THEN RETURN NEW; END IF;
  IF v_backdated_barrel THEN
    -- The audit fallback has only the product row as it exists at sync time.
    -- Keep the quantity marker, but make both cost evidence fields unknown so
    -- the report cannot derive a price or pack structure from that row.
    v_product := '{}'::jsonb;
    v_unit_cost := NULL;
  ELSIF v_is_waste THEN
    -- The operational audit trigger also carries the current drinks row. For
    -- waste, only the cost saved on the waste row is eligible; otherwise an
    -- unknown snapshot is retained so the report cannot borrow today's cost.
    v_waste_id := COALESCE(
      CASE WHEN NEW.source_table = 'waste' THEN NEW.source_id END,
      NULLIF(NEW.new_value->>'id', ''),
      NULLIF(NEW.metadata->>'id', '')
    );
    SELECT COALESCE(w.cost_snapshot, '{}'::jsonb), w.unit_cost
      INTO v_product, v_unit_cost
      FROM public.waste w
      WHERE w.bar_id = NEW.bar_id AND w.id = v_waste_id;
    IF NOT FOUND THEN
      v_product := '{}'::jsonb;
      v_unit_cost := NULL;
    END IF;
  ELSE
    v_unit_cost := public.money_product_unit_cost(v_product);
  END IF;
  -- Empty snapshots are not evidence of a zero buying price. Waste and
  -- backdated barrel movements are the exceptions: retain an unknown marker
  -- rather than silently losing the movement and leaving an earlier balance
  -- looking current.
  IF v_product = '{}'::jsonb AND NOT v_is_waste AND NOT v_backdated_barrel THEN RETURN NEW; END IF;
  IF v_name = '' AND NEW.product_id IS NOT NULL THEN v_name := NEW.product_id; END IF;
  INSERT INTO public.stock_value_snapshots (
    bar_id, product_id, product_name, snapshot_at, created_at,
    stock_ml, unit_cost, product_snapshot, dedupe_key
  ) VALUES (
    NEW.bar_id, NEW.product_id, COALESCE(v_name, NEW.product_id),
    NEW.occurred_at, NEW.created_at, NEW.stock_after,
    CASE WHEN v_product = '{}'::jsonb AND v_unit_cost IS NULL THEN NULL
      ELSE COALESCE(v_unit_cost, public.money_product_unit_cost(v_product)) END,
    v_product, 'audit:' || NEW.id::text
  ) ON CONFLICT (bar_id, dedupe_key) DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_stock_value_snapshot() FROM PUBLIC, anon, authenticated, service_role;

-- Repair snapshots written by 030 before this guard existed. The audit trail
-- remains append-only; only the derived snapshot's cost evidence is cleared.
DO $owner_money_barrel_backfill$
BEGIN
  IF to_regclass('public.audit_events') IS NOT NULL
     AND to_regclass('public.stock_value_snapshots') IS NOT NULL THEN
    UPDATE public.stock_value_snapshots s
    SET unit_cost = NULL,
        product_snapshot = '{}'::jsonb
    FROM public.audit_events a
    WHERE s.dedupe_key = 'audit:' || a.id::text
      AND a.source_table = 'changes'
      AND a.event_type IN ('restock_barrels', 'set_barrels', 'set_barrel_ml', 'tap_barrel')
      AND a.occurred_at < a.created_at
      AND a.product_id IS NOT NULL
      AND a.stock_after IS NOT NULL;

    -- Also cover installations which applied 030 before the audit migration.
    DROP TRIGGER IF EXISTS audit_stock_value_snapshot ON public.audit_events;
    CREATE TRIGGER audit_stock_value_snapshot
      AFTER INSERT ON public.audit_events
      FOR EACH ROW EXECUTE FUNCTION public.capture_stock_value_snapshot();
  END IF;
END;
$owner_money_barrel_backfill$;

COMMIT;
