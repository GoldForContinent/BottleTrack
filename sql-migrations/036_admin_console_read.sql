-- Server-side read model for the Stage 1 admin console. All aggregates are
-- calculated in Postgres over complete tables; there are no row limits here.
BEGIN;

CREATE OR REPLACE FUNCTION public.get_admin_console(p_now bigint)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
WITH
params AS (
  SELECT p_now, public.admin_nairobi_day_start(p_now) AS day_start
),
bar_rows AS (
  SELECT
    b.id, b.name, b.slug, b.join_code, b.created_at,
    p.full_name AS owner_name, p.phone AS owner_phone, p.email AS owner_email,
    public.normalize_mpesa_phone(p.phone) AS normalized_phone,
    (access.value->>'status') AS status,
    (access.value->>'end')::bigint AS access_end,
    params.day_start,
    (SELECT count(*) FROM public.drinks d
      WHERE d.bar_id = b.id AND left(d.id, 1) <> '_') AS product_count,
    (SELECT count(*) FROM public.staff_roster sr WHERE sr.bar_id = b.id) AS staff_count,
    (SELECT min(s.open_at) FROM public.shifts s WHERE s.bar_id = b.id) AS first_shift_at,
    (SELECT min(s.t) FROM public.sales s
      WHERE s.bar_id = b.id AND public.admin_valid_sale(s.drink, s.note, s.pay, s.price, s.reverses_id)
    ) AS first_sale_at,
    (SELECT max(s.t) FROM public.sales s
      WHERE s.bar_id = b.id AND public.admin_valid_sale(s.drink, s.note, s.pay, s.price, s.reverses_id)
    ) AS last_sale_at,
    (SELECT count(DISTINCT public.admin_nairobi_day_start(s.t)) FROM public.sales s
      WHERE s.bar_id = b.id
        AND public.admin_valid_sale(s.drink, s.note, s.pay, s.price, s.reverses_id)
        AND s.t >= params.day_start - 6 * 86400000
        AND s.t < params.day_start + 86400000
    ) AS days_active_7,
    (SELECT COALESCE(sum(pay.amount), 0) FROM public.payments pay
      WHERE pay.bar_id = b.id AND pay.status = 'paid'
    ) AS total_paid,
    (SELECT min(f.due_at) FROM public.admin_follow_ups f
      WHERE f.bar_id = b.id AND NOT EXISTS (
        SELECT 1 FROM public.admin_task_completions c
        WHERE c.bar_id = f.bar_id
          AND c.task_key = 'follow-up:' || f.id::text
          AND c.condition_key = 'due:' || f.due_at::text
          AND c.undone_at IS NULL
      )
    ) AS next_follow_up_at
  FROM public.bars b
  LEFT JOIN public.profiles p ON p.id = b.owner_id
  CROSS JOIN params
  CROSS JOIN LATERAL (
    SELECT public.subscription_access(b.id, p_now) AS value
  ) AS access
),
bars_json AS (
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'name', name, 'slug', slug, 'join_code', join_code, 'created_at', created_at,
    'owner_name', COALESCE(owner_name, 'Owner missing'),
    'owner_phone', owner_phone, 'owner_email', owner_email, 'normalized_phone', normalized_phone,
    'status', status, 'access_end', access_end,
    'days_left', CASE WHEN access_end > 0 THEN
      GREATEST(0, CEIL((access_end - p_now) / 86400000.0)::integer) ELSE 0 END,
    'last_sale_at', last_sale_at, 'days_active_7', days_active_7, 'total_paid', total_paid,
    'product_count', product_count, 'staff_count', staff_count,
    'first_shift_at', first_shift_at, 'first_sale_at', first_sale_at,
    'has_ever_sale', first_sale_at IS NOT NULL, 'not_set_up', first_sale_at IS NULL,
    'is_quiet', first_sale_at IS NOT NULL AND last_sale_at < day_start - 2 * 86400000,
    'next_follow_up_at', next_follow_up_at
  ) ORDER BY created_at DESC), '[]'::jsonb) AS value
  FROM bar_rows
),
payment_rows AS (
  SELECT p.* FROM public.payments p WHERE p.status IN ('pending', 'failed', 'rejected')
),
payment_json AS (
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', p.id, 'bar_id', p.bar_id, 'bar_name', br.name, 'amount', p.amount,
    'status', p.status, 'verified_by', p.verified_by, 'package_id', p.package_id,
    'package_days', p.package_days, 'mpesa_ref', p.mpesa_ref, 'checkout_id', p.checkout_id,
    'created_at', p.created_at, 'reviewed_at', p.reviewed_at,
    'rejection_reason', p.rejection_reason
  ) ORDER BY p.created_at DESC), '[]'::jsonb) AS value
  FROM payment_rows p JOIN bar_rows br ON br.id = p.bar_id
),
task_candidates AS (
  SELECT
    'payment:pending:' || p.id AS task_key, p.bar_id,
    p.status || ':' || COALESCE(p.verified_by, '') AS condition_key,
    'payment_pending' AS kind, 'Payment awaiting approval' AS task_label,
    CASE WHEN p.verified_by = 'stk' THEN 'M-Pesa verification is still pending'
      ELSE 'Manual payment awaiting review' END AS reason,
    40 AS urgency, p.created_at AS due_at, p.id AS payment_id, p.amount, p.status
  FROM payment_rows p WHERE p.status = 'pending'
  UNION ALL
  SELECT
    'payment:failed:' || p.id, p.bar_id, p.status || ':' || COALESCE(p.rejection_reason, ''),
    'payment_failed', 'Failed payment',
    COALESCE(NULLIF(p.rejection_reason, ''), 'Payment failed — contact the owner'),
    10, p.created_at, p.id, p.amount, p.status
  FROM payment_rows p WHERE p.status IN ('failed', 'rejected')
  UNION ALL
  SELECT
    'access:' || br.id, br.id, br.status, 'access',
    CASE br.status WHEN 'grace' THEN 'Grace period' WHEN 'owner_locked' THEN 'Owner locked'
      WHEN 'shifts_blocked' THEN 'Shifts blocked' ELSE 'Suspended bar' END,
    CASE br.status WHEN 'grace' THEN 'Grace period — follow up on access'
      WHEN 'owner_locked' THEN 'Owner reports are locked'
      WHEN 'shifts_blocked' THEN 'New shifts are blocked'
      ELSE 'Bar is suspended — confirm whether reactivation is needed' END,
    CASE br.status WHEN 'shifts_blocked' THEN 20 WHEN 'owner_locked' THEN 20
      WHEN 'suspended' THEN 25 ELSE 30 END,
    br.access_end, NULL::text, NULL::integer, br.status
  FROM bar_rows br
  WHERE br.status IN ('grace', 'owner_locked', 'shifts_blocked', 'suspended')
  UNION ALL
  SELECT
    'trial:' || br.id, br.id, br.access_end::text, 'trial', 'Trial ending soon',
    'Trial ends within two days', 50, br.access_end, NULL::text, NULL::integer, br.status
  FROM bar_rows br
  WHERE br.status = 'trial' AND br.access_end > p_now AND br.access_end <= p_now + 2 * 86400000
  UNION ALL
  SELECT
    'setup:no_products:' || br.id, br.id, 'products:' || br.product_count,
    'setup', 'No products', 'No products have been added', 80, br.created_at,
    NULL::text, NULL::integer, br.status
  FROM bar_rows br WHERE br.product_count = 0
  UNION ALL
  SELECT
    'setup:no_sale_24h:' || br.id, br.id, 'never-sold', 'setup', 'No sale after 24 hours',
    'No valid sale since signup (24 hours)', 70, br.created_at + 86400000,
    NULL::text, NULL::integer, br.status
  FROM bar_rows br
  WHERE br.first_sale_at IS NULL AND br.created_at + 86400000 <= p_now
  UNION ALL
  SELECT
    'usage:quiet:' || br.id, br.id, 'last-sale:' || COALESCE(br.last_sale_at, 0),
    'quiet', 'No sale for 3 days', 'No valid sale in the last 3 Nairobi days', 90,
    br.last_sale_at, NULL::text, NULL::integer, br.status
  FROM bar_rows br
  WHERE br.first_sale_at IS NOT NULL AND br.last_sale_at < br.day_start - 2 * 86400000
  UNION ALL
  SELECT
    'follow-up:' || f.id, f.bar_id, 'due:' || f.due_at, 'follow_up', 'Follow-up due',
    COALESCE(NULLIF(f.note, ''), 'Follow-up is due'), 60, f.due_at,
    NULL::text, NULL::integer, NULL::text
  FROM public.admin_follow_ups f WHERE f.due_at <= p_now
),
active_tasks AS (
  SELECT t.*, br.name AS bar_name, br.owner_name, br.owner_phone, br.normalized_phone
  FROM task_candidates t JOIN bar_rows br ON br.id = t.bar_id
  WHERE NOT EXISTS (
    SELECT 1 FROM public.admin_task_completions c
    WHERE c.task_key = t.task_key AND c.bar_id = t.bar_id
      AND c.condition_key = t.condition_key AND c.undone_at IS NULL
  )
),
tasks_json AS (
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'task_key', task_key, 'bar_id', bar_id, 'condition_key', condition_key, 'kind', kind,
    'task_label', task_label, 'reason', reason, 'urgency', urgency, 'due_at', due_at,
    'payment_id', payment_id, 'amount', amount, 'status', status, 'bar_name', bar_name,
    'owner_name', owner_name, 'owner_phone', owner_phone, 'normalized_phone', normalized_phone
  ) ORDER BY urgency, due_at, bar_name), '[]'::jsonb) AS value
  FROM active_tasks
),
recent_done AS (
  SELECT c.id, c.task_key, c.condition_key, c.bar_id, c.task_label, c.reason, c.note,
    c.dismissed_at, b.name AS bar_name, p.full_name AS owner_name, p.phone AS owner_phone,
    public.normalize_mpesa_phone(p.phone) AS normalized_phone
  FROM public.admin_task_completions c
  JOIN public.bars b ON b.id = c.bar_id
  LEFT JOIN public.profiles p ON p.id = b.owner_id
  WHERE c.undone_at IS NULL AND c.dismissed_at >= p_now - 86400000
  ORDER BY c.dismissed_at DESC, c.id DESC
),
recent_done_json AS (
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'task_key', task_key, 'condition_key', condition_key, 'bar_id', bar_id,
    'task_label', task_label, 'reason', reason, 'note', note, 'dismissed_at', dismissed_at,
    'bar_name', bar_name, 'owner_name', owner_name, 'owner_phone', owner_phone,
    'normalized_phone', normalized_phone
  )), '[]'::jsonb) AS value FROM recent_done
)
SELECT jsonb_build_object(
  'generated_at', p_now, 'timezone', 'Africa/Nairobi',
  'bars', bars_json.value, 'tasks', tasks_json.value,
  'payments', payment_json.value, 'recently_done', recent_done_json.value
)
FROM bars_json CROSS JOIN payment_json CROSS JOIN tasks_json CROSS JOIN recent_done_json;
$$;
REVOKE ALL ON FUNCTION public.get_admin_console(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_console(bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.get_admin_bar_detail(p_bar_id text, p_now bigint)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
WITH console AS (
  SELECT public.get_admin_console(p_now) AS data
),
selected_bar AS (
  SELECT value AS bar FROM console, jsonb_array_elements(console.data->'bars') AS value
  WHERE value->>'id' = p_bar_id
)
SELECT jsonb_build_object(
  'bar', (SELECT bar FROM selected_bar),
  'tasks', COALESCE((
    SELECT jsonb_agg(value) FROM console, jsonb_array_elements(console.data->'tasks') AS value
    WHERE value->>'bar_id' = p_bar_id
  ), '[]'::jsonb),
  'payments', COALESCE((
    SELECT jsonb_agg(to_jsonb(p) ORDER BY p.created_at DESC)
    FROM public.payments p WHERE p.bar_id = p_bar_id
  ), '[]'::jsonb),
  'notes', COALESCE((
    SELECT jsonb_agg(to_jsonb(n) ORDER BY n.created_at DESC)
    FROM public.admin_bar_notes n WHERE n.bar_id = p_bar_id
  ), '[]'::jsonb),
  'follow_ups', COALESCE((
    SELECT jsonb_agg(to_jsonb(f) ORDER BY f.due_at) FROM public.admin_follow_ups f
    WHERE f.bar_id = p_bar_id
  ), '[]'::jsonb),
  'audit', COALESCE((
    SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at DESC, a.id DESC)
    FROM public.admin_action_log a WHERE a.bar_id = p_bar_id
  ), '[]'::jsonb)
);
$$;
REVOKE ALL ON FUNCTION public.get_admin_bar_detail(text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_bar_detail(text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_preview_message(
  p_admin_id uuid,
  p_audience text,
  p_bar_id text,
  p_now bigint
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_data jsonb;
  v_bars jsonb;
BEGIN
  PERFORM public.admin_assert_admin(p_admin_id);
  IF COALESCE(p_audience, '') NOT IN ('all', 'trial', 'late', 'quiet', 'one') THEN
    RAISE EXCEPTION 'Choose a valid message audience';
  END IF;
  IF p_audience = 'one' AND btrim(COALESCE(p_bar_id, '')) = '' THEN
    RAISE EXCEPTION 'Choose one bar';
  END IF;
  v_data := public.get_admin_console(p_now);
  SELECT COALESCE(jsonb_agg(value ORDER BY value->>'name'), '[]'::jsonb) INTO v_bars
  FROM jsonb_array_elements(v_data->'bars') AS value
  WHERE CASE p_audience
    WHEN 'all' THEN TRUE
    WHEN 'trial' THEN value->>'status' = 'trial'
    WHEN 'late' THEN value->>'status' IN ('grace', 'owner_locked', 'shifts_blocked')
    WHEN 'quiet' THEN COALESCE((value->>'has_ever_sale')::boolean, false)
      AND COALESCE((value->>'last_sale_at')::bigint, 0)
        < public.admin_nairobi_day_start(p_now) - 2 * 86400000
    WHEN 'one' THEN value->>'id' = p_bar_id
    ELSE FALSE
  END;
  IF p_audience = 'one' AND jsonb_array_length(v_bars) = 0 THEN
    RAISE EXCEPTION 'Bar not found';
  END IF;
  RETURN jsonb_build_object(
    'bars', v_bars, 'recipient_count', jsonb_array_length(v_bars),
    'missing_phones', (
      SELECT count(*) FROM jsonb_array_elements(v_bars) AS b(value)
      WHERE COALESCE(b.value->>'normalized_phone', '') = ''
    )
  );
END;
$$;
REVOKE ALL ON FUNCTION public.admin_preview_message(uuid, text, text, bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_preview_message(uuid, text, text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_send_message(
  p_admin_id uuid,
  p_audience text,
  p_bar_id text,
  p_body text,
  p_now bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_preview jsonb;
  v_target record;
  v_body text := left(btrim(COALESCE(p_body, '')), 500);
  v_email text;
  v_count integer;
BEGIN
  PERFORM public.admin_assert_admin(p_admin_id);
  IF v_body = '' THEN RAISE EXCEPTION 'Enter a message'; END IF;
  v_preview := public.admin_preview_message(p_admin_id, p_audience, p_bar_id, p_now);
  v_count := jsonb_array_length(v_preview->'bars');
  IF v_count = 0 THEN RAISE EXCEPTION 'No recipients match this audience'; END IF;
  SELECT email INTO v_email FROM public.profiles WHERE id = p_admin_id;
  FOR v_target IN SELECT value FROM jsonb_array_elements(v_preview->'bars') AS t(value) LOOP
    INSERT INTO public.announcements (body, posted_by, active, bar_id, created_at)
    VALUES (v_body, COALESCE(v_email, p_admin_id::text), true, v_target.value->>'id', p_now);
  END LOOP;
  PERFORM public.admin_log_action(
    p_admin_id, 'message_sent', 'message', NULL,
    CASE WHEN p_audience = 'one' THEN p_bar_id ELSE NULL END, '',
    jsonb_build_object('audience', p_audience, 'recipient_count', v_count,
      'missing_phones', v_preview->'missing_phones', 'body', v_body)
  );
  RETURN jsonb_build_object(
    'ok', true, 'recipient_count', v_count, 'missing_phones', v_preview->'missing_phones'
  );
END;
$$;
REVOKE ALL ON FUNCTION public.admin_send_message(uuid, text, text, text, bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_send_message(uuid, text, text, text, bigint) TO service_role;

COMMIT;
