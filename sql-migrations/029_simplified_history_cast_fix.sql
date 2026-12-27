BEGIN;
CREATE OR REPLACE FUNCTION public.history_legacy_event(
  p_bar_id text,
  p_source_table text,
  p_source_id text,
  p_row jsonb,
  p_event_type text,
  p_category text,
  p_view text,
  p_overrides jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row jsonb := COALESCE(p_row, '{}'::jsonb) || COALESCE(p_overrides, '{}'::jsonb);
  v_id text := p_source_table || ':' || p_source_id;
  v_dedupe text := COALESCE(NULLIF(v_row->>'dedupeKey', ''), NULLIF(v_row->>'dedupe_key', ''), v_id);
  v_occurred bigint := COALESCE(
    NULLIF(v_row->>'occurredAt', '')::bigint,
    NULLIF(v_row->>'occurred_at', '')::bigint,
    NULLIF(v_row->>'t', '')::bigint,
    NULLIF(v_row->>'open_at', '')::bigint,
    NULLIF(v_row->>'close_at', '')::bigint,
    NULLIF(v_row->>'created_at', '')::bigint,
    0
  );
  v_created bigint := COALESCE(
    NULLIF(v_row->>'createdAt', '')::bigint,
    NULLIF(v_row->>'synced_at', '')::bigint,
    NULLIF(v_row->>'created_at', '')::bigint,
    v_occurred
  );
  v_shift_id text := NULLIF(COALESCE(
    NULLIF(v_row->>'shiftId', ''), NULLIF(v_row->>'shift_id', ''),
    CASE WHEN p_source_table = 'shifts' THEN NULLIF(v_row->>'id', '') END,
    CASE WHEN p_source_table = 'changes'
      AND p_event_type IN ('set_shift', 'shift_opened', 'shift_closed')
      THEN NULLIF(v_row->>'id', '') END
  ), '');
  v_actor_id text := NULLIF(COALESCE(
    NULLIF(v_row->>'actorId', ''), NULLIF(v_row->>'actor_id', ''),
    NULLIF(v_row->>'uid', ''), NULLIF(v_row->>'user_id', ''),
    NULLIF(v_row->>'by_user', '')
  ), '');
  v_actor_name text := NULLIF(COALESCE(
    NULLIF(v_row->>'actorName', ''), NULLIF(v_row->>'actor_name', ''),
    NULLIF(v_row->>'staff', ''), NULLIF(v_row->>'user_name', ''),
    NULLIF(v_row->>'uname', ''), NULLIF(v_row->>'by_name', '')
  ), '');
  v_actor_role text := COALESCE(
    NULLIF(v_row->>'actorRole', ''), NULLIF(v_row->>'actor_role', ''),
    (SELECT r.role FROM public.user_roles r WHERE r.user_id::text = v_actor_id LIMIT 1),
    ''
  );
  v_product_id text := NULLIF(COALESCE(
    NULLIF(v_row->>'productId', ''), NULLIF(v_row->>'product_id', ''),
    CASE WHEN NULLIF(v_row->>'drink', '') IS NOT NULL
      AND left(v_row->>'drink', 1) <> '_' THEN v_row->>'drink' END
  ), '');
  v_product_name text := COALESCE(
    NULLIF(v_row->>'productName', ''), NULLIF(v_row->>'product_name', ''),
    v_product_id, ''
  );
  v_shift_open_at bigint;
  v_shift_user_id text;
  v_shift_user_name text;
  v_projection jsonb;
BEGIN
  IF v_shift_id IS NOT NULL THEN
    SELECT s.open_at, s.user_id, s.user_name
    INTO v_shift_open_at, v_shift_user_id, v_shift_user_name
    FROM public.shifts s
    WHERE s.id = v_shift_id AND s.bar_id = p_bar_id;
  END IF;
  RETURN jsonb_build_object(
    'id', v_id,
    'bar_id', p_bar_id,
    'dedupe_key', v_dedupe,
    'event_type', p_event_type,
    'category', p_category,
    'history_view', p_view,
    'product_id', v_product_id,
    'product_name', v_product_name,
    'field', COALESCE(NULLIF(v_row->>'field', ''), p_source_table),
    'stock_before', v_row->'stockBefore',
    'stock_after', v_row->'stockAfter',
    'quantity_delta', v_row->'quantityDelta',
    'quantity_label', COALESCE(NULLIF(v_row->>'quantityLabel', ''), ''),
    'amount', v_row->'amount',
    'reason', COALESCE(NULLIF(v_row->>'reason', ''), NULLIF(v_row->>'note', ''), ''),
    'actor_id', COALESCE(v_actor_id, ''),
    'actor_name', COALESCE(v_actor_name, ''),
    'actor_role', COALESCE(v_actor_role, ''),
    'occurred_at', v_occurred,
    'created_at', v_created,
    'shift_id', v_shift_id,
    'shift_open_at', v_shift_open_at,
    'shift_user_id', v_shift_user_id,
    'shift_user_name', COALESCE(v_shift_user_name, ''),
    'operation_id', NULLIF(COALESCE(
      NULLIF(v_row->>'operationId', ''), NULLIF(v_row->>'operation_id', ''),
      NULLIF(v_row->>'oid', '')
    ), ''),
    'source_table', p_source_table,
    'source_id', p_source_id,
    'old_value', v_row->'oldValue',
    'new_value', v_row,
    'product_snapshot', COALESCE(v_row->'productSnapshot', '{}'::jsonb),
    'metadata', v_row,
    'details', v_row,
    'history_details', v_row->'history_details',
    'late_sync', v_row->'owner_flagged'
  );
END;
$$;
COMMIT;
