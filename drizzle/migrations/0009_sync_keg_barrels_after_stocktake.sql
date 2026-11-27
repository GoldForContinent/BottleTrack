CREATE OR REPLACE FUNCTION public.sync_keg_barrels_after_stocktake()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.drinks d
  SET barrels = floor(greatest(0, COALESCE((NEW.counts ->> d.id)::numeric, 0)) / greatest(1, d.barrel_ml))::integer
  WHERE d.bar_id = NEW.bar_id AND d.keg = 1 AND NEW.counts ? d.id;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sync_keg_barrels_after_stocktake() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_keg_barrels_after_stocktake() TO service_role;
CREATE TRIGGER stocktake_sync_keg_barrels
AFTER INSERT ON public.stocktakes
FOR EACH ROW EXECUTE FUNCTION public.sync_keg_barrels_after_stocktake();