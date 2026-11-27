CREATE OR REPLACE FUNCTION public.record_shift(p_action text, p_id text DEFAULT '', p_counts jsonb DEFAULT '{}'::jsonb, p_cash integer DEFAULT 0, p_mpesa integer DEFAULT 0, p_debt integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE v_bar_id text; v_name text; v_now bigint := (extract(epoch from now()) * 1000)::bigint; v_shift public.shifts%ROWTYPE;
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
    UPDATE public.shifts SET close_at = v_now, close_counts = COALESCE(p_counts, '{}'::jsonb), close_cash = greatest(0, COALESCE(p_cash, 0)), close_mpesa = greatest(0, COALESCE(p_mpesa, 0)), close_deni = greatest(0, COALESCE(p_debt, 0)) WHERE id = v_shift.id;
    INSERT INTO public.changes (bar_id, type, payload, uid, uname, created_at) VALUES (v_bar_id, 'set_shift', jsonb_build_object('action', 'close', 'id', v_shift.id), auth.uid()::text, COALESCE(v_name, ''), v_now);
    RETURN jsonb_build_object('id', v_shift.id, 'close_at', v_now);
  END IF;
  RAISE EXCEPTION 'Choose open or close';
END;
$$;
REVOKE ALL ON FUNCTION public.record_shift(text, text, jsonb, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_shift(text, text, jsonb, integer, integer, integer) TO authenticated, service_role;

CREATE POLICY debts_read_member ON public.debts FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));
CREATE POLICY regs_read_member ON public.regs FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));
CREATE POLICY bar_meta_read_member ON public.bar_meta FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));
CREATE POLICY shifts_read_member ON public.shifts FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));
CREATE POLICY restocks_read_member ON public.restocks FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));
CREATE POLICY stocktakes_read_owner ON public.stocktakes FOR SELECT TO authenticated USING (public.is_bar_owner(bar_id));
CREATE POLICY waste_read_member ON public.waste FOR SELECT TO authenticated USING (public.can_access_bar(bar_id));

REVOKE INSERT, UPDATE, DELETE ON public.sales FROM authenticated;
REVOKE USAGE, SELECT ON SEQUENCE public.sales_id_seq FROM authenticated;
REVOKE INSERT ON public.changes FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.debts, public.regs, public.bar_meta, public.shifts, public.restocks, public.stocktakes, public.waste FROM authenticated;
DROP POLICY sales_add_member ON public.sales;
DROP POLICY sales_edit_owner ON public.sales;
DROP POLICY sales_remove_owner ON public.sales;
DROP POLICY changes_add_member ON public.changes;
DROP POLICY debts_member_all ON public.debts;
DROP POLICY regs_member_all ON public.regs;
DROP POLICY bar_meta_member_all ON public.bar_meta;
DROP POLICY shifts_member_all ON public.shifts;
DROP POLICY restocks_member_all ON public.restocks;
DROP POLICY stocktakes_owner_all ON public.stocktakes;
DROP POLICY waste_member_all ON public.waste;