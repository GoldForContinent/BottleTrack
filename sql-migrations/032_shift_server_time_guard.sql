-- 032: Do not reject shift opening, counting, or closing because a phone clock
-- is ahead of the database. A future device timestamp is not a valid historical
-- shift time, so use the server time instead. Valid past timestamps, including
-- timestamps replayed from an offline outbox, are retained unchanged.

BEGIN;

CREATE OR REPLACE FUNCTION public.record_shift_offline(
  p_action text,
  p_id text DEFAULT '',
  p_counts jsonb DEFAULT '{}'::jsonb,
  p_cash integer DEFAULT 0,
  p_mpesa integer DEFAULT 0,
  p_debt integer DEFAULT 0,
  p_operation_id text DEFAULT '',
  p_occurred_at bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bar_id text;
  v_result jsonb;
  v_actual_id text;
  v_client_id text := NULLIF(btrim(COALESCE(p_counts->>'client_shift_id', '')), '');
  v_counts jsonb := COALESCE(p_counts, '{}'::jsonb);
  v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_occurred_at bigint := COALESCE(p_occurred_at, v_now);
  v_revision_operation text;
BEGIN
  IF p_occurred_at IS NOT NULL AND p_occurred_at <= 0 THEN RAISE EXCEPTION 'Choose a valid shift time'; END IF;
  -- Device clocks can be ahead after sleep, a timezone change, or manual
  -- adjustment. Clamp only that invalid future value; never rewrite a valid
  -- offline occurrence time to make a report look different.
  IF v_occurred_at > v_now THEN v_occurred_at := v_now; END IF;
  IF v_client_id IS NOT NULL AND v_client_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'Invalid local shift ID';
  END IF;
  SELECT bar_id INTO v_bar_id FROM public.profiles WHERE id = auth.uid();
  IF v_bar_id IS NULL OR NOT public.can_access_bar(v_bar_id) THEN
    RAISE EXCEPTION 'Bar access is required';
  END IF;

  v_result := public.record_shift(p_action, p_id, v_counts, p_cash, p_mpesa, p_debt);
  v_actual_id := COALESCE(v_result->>'id', v_result->>'shift_id', p_id);

  IF p_action = 'open' AND v_client_id IS NOT NULL THEN
    IF COALESCE((v_result->>'already_open')::boolean, false) THEN
      IF v_actual_id IS DISTINCT FROM v_client_id THEN RAISE EXCEPTION 'An open shift already exists'; END IF;
    ELSIF v_actual_id IS DISTINCT FROM v_client_id THEN
      IF EXISTS (SELECT 1 FROM public.shifts WHERE id = v_client_id AND bar_id = v_bar_id) THEN
        RAISE EXCEPTION 'The local shift ID is already in use';
      END IF;
      UPDATE public.shifts SET id = v_client_id WHERE id = v_actual_id AND bar_id = v_bar_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Could not retain the local shift ID'; END IF;
      UPDATE public.changes SET payload = jsonb_set(payload, '{id}', to_jsonb(v_client_id), true)
        WHERE bar_id = v_bar_id AND type = 'set_shift' AND payload->>'id' = v_actual_id;
      v_result := jsonb_set(v_result, '{id}', to_jsonb(v_client_id), true);
      v_actual_id := v_client_id;
    END IF;
    IF p_occurred_at IS NOT NULL THEN
      UPDATE public.shifts SET open_at = v_occurred_at, open_counted_at = COALESCE(open_counted_at, v_occurred_at)
        WHERE id = v_actual_id AND bar_id = v_bar_id;
      v_result := jsonb_set(v_result, '{open_at}', to_jsonb(v_occurred_at), true);
    END IF;
  ELSIF p_action = 'close' AND p_occurred_at IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.shifts WHERE id = v_actual_id AND bar_id = v_bar_id AND open_at > v_occurred_at) THEN
      RAISE EXCEPTION 'Shift close cannot be before it opened';
    END IF;
    UPDATE public.shifts SET close_at = v_occurred_at WHERE id = v_actual_id AND bar_id = v_bar_id;
    v_result := jsonb_set(v_result, '{close_at}', to_jsonb(v_occurred_at), true);
  ELSIF p_action = 'count' AND p_occurred_at IS NOT NULL THEN
    v_revision_operation := COALESCE(NULLIF(btrim(COALESCE(p_operation_id, '')), ''), NULLIF(btrim(COALESCE(v_counts->>'operation_id', '')), ''));
    IF v_revision_operation IS NOT NULL THEN
      UPDATE public.shift_count_revisions SET occurred_at = v_occurred_at
        WHERE bar_id = v_bar_id AND operation_id = v_revision_operation;
    END IF;
  END IF;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.record_shift_offline(text, text, jsonb, integer, integer, integer, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_shift_offline(text, text, jsonb, integer, integer, integer, text, bigint) TO service_role;

COMMIT;
