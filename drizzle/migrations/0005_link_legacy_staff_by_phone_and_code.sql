CREATE UNIQUE INDEX staff_roster_source_user_unique_idx ON public.staff_roster(bar_id, source_user_id) WHERE source_user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.claim_staff_account(p_join_code text, p_name text, p_phone text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid(); v_bar public.bars%ROWTYPE; v_profile public.profiles%ROWTYPE;
  v_phone text := right(regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g'), 9);
  v_name text := left(btrim(COALESCE(p_name, '')), 60); v_now bigint := (extract(epoch from now()) * 1000)::bigint;
  v_attempts integer; v_roster public.staff_roster%ROWTYPE; v_source_user_id text;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_user FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Account profile not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = v_user) THEN RAISE EXCEPTION 'This account already belongs to a bar'; END IF;
  IF v_profile.staff_claim_locked_until IS NOT NULL AND v_now < v_profile.staff_claim_locked_until THEN RETURN jsonb_build_object('error', 'Too many attempts. Try again later.'); END IF;
  IF v_phone = '' OR length(v_phone) < 7 THEN RAISE EXCEPTION 'Enter a valid phone number'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Enter your name'; END IF;
  SELECT * INTO v_bar FROM public.bars WHERE join_code = btrim(COALESCE(p_join_code, ''));
  IF NOT FOUND THEN
    v_attempts := v_profile.staff_claim_attempts + 1;
    UPDATE public.profiles SET staff_claim_attempts = v_attempts, staff_claim_locked_until = CASE WHEN v_attempts >= 5 THEN v_now + 15 * 60000 ELSE NULL END WHERE id = v_user;
    RETURN jsonb_build_object('error', CASE WHEN v_attempts >= 5 THEN 'Too many attempts. Try again in 15 minutes.' ELSE 'That join code is not valid.' END);
  END IF;
  IF v_bar.staff_locked_until IS NOT NULL AND v_now < v_bar.staff_locked_until THEN RETURN jsonb_build_object('error', 'Staff access for this bar is temporarily locked.'); END IF;
  SELECT * INTO v_roster FROM public.staff_roster WHERE bar_id = v_bar.id AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = v_phone LIMIT 1 FOR UPDATE;
  IF FOUND AND v_roster.auth_user_id IS NOT NULL AND v_roster.auth_user_id <> v_user THEN RAISE EXCEPTION 'That phone is already linked to another staff account'; END IF;
  IF FOUND THEN
    v_source_user_id := v_roster.source_user_id;
    UPDATE public.staff_roster SET auth_user_id = v_user, full_name = v_name, phone = v_phone WHERE id = v_roster.id;
  ELSE
    v_source_user_id := NULL;
    INSERT INTO public.staff_roster (bar_id, auth_user_id, full_name, phone) VALUES (v_bar.id, v_user, v_name, v_phone);
  END IF;
  UPDATE public.profiles SET source_user_id = COALESCE(v_source_user_id, source_user_id), full_name = v_name, phone = v_phone, bar_id = v_bar.id, staff_claim_attempts = 0, staff_claim_locked_until = NULL, updated_at = v_now WHERE id = v_user;
  INSERT INTO public.user_roles (user_id, role) VALUES (v_user, 'staff');
  IF v_source_user_id IS NOT NULL THEN UPDATE public.legacy_users SET claimed_user_id = v_user, claimed_at = v_now WHERE source_user_id = v_source_user_id; END IF;
  UPDATE public.bars SET staff_failed_attempts = 0, staff_locked_until = NULL WHERE id = v_bar.id;
  RETURN jsonb_build_object('bar_id', v_bar.id, 'bar_name', v_bar.name, 'role', 'staff', 'source_user_id', v_source_user_id);
END;
$$;
REVOKE ALL ON FUNCTION public.claim_staff_account(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_staff_account(text, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.claim_legacy_account()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid := auth.uid(); v_email text; v_confirmed timestamptz; v_count integer;
  v_legacy public.legacy_users%ROWTYPE; v_bar_id text; v_now bigint := (extract(epoch from now()) * 1000)::bigint;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Sign in is required'; END IF;
  SELECT email, email_confirmed_at INTO v_email, v_confirmed FROM auth.users WHERE id = v_user;
  IF v_email IS NULL OR v_confirmed IS NULL THEN RAISE EXCEPTION 'Verify your email before claiming an existing account'; END IF;
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = v_user AND source_user_id IS NOT NULL) THEN RETURN jsonb_build_object('matched', true, 'already_claimed', true); END IF;
  SELECT count(*) INTO v_count FROM public.legacy_users WHERE lower(email) = lower(v_email) AND claimed_user_id IS NULL;
  IF v_count = 0 THEN RETURN jsonb_build_object('matched', false); END IF;
  IF v_count > 1 THEN RAISE EXCEPTION 'More than one old account uses this email; an administrator must resolve it'; END IF;
  SELECT * INTO v_legacy FROM public.legacy_users WHERE lower(email) = lower(v_email) AND claimed_user_id IS NULL LIMIT 1 FOR UPDATE;
  IF v_legacy.source_role IN ('owner', 'staff') THEN
    IF v_legacy.source_bar_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.bars WHERE id = v_legacy.source_bar_id) THEN RAISE EXCEPTION 'The original bar record is not available'; END IF;
    v_bar_id := v_legacy.source_bar_id;
  END IF;
  UPDATE public.profiles SET source_user_id = v_legacy.source_user_id, full_name = COALESCE(NULLIF(v_legacy.full_name, ''), full_name), phone = COALESCE(NULLIF(v_legacy.phone, ''), phone), bar_id = v_bar_id, updated_at = v_now WHERE id = v_user;
  INSERT INTO public.user_roles (user_id, role) VALUES (v_user, v_legacy.source_role);
  IF v_legacy.source_role = 'owner' THEN
    UPDATE public.bars SET owner_id = v_user, owner_source_user_id = v_legacy.source_user_id WHERE id = v_bar_id AND (owner_id IS NULL OR owner_id = v_user);
  ELSIF v_legacy.source_role = 'staff' THEN
    UPDATE public.staff_roster SET auth_user_id = v_user WHERE source_user_id = v_legacy.source_user_id AND bar_id = v_bar_id;
    IF NOT FOUND THEN
      INSERT INTO public.staff_roster (bar_id, source_user_id, auth_user_id, full_name, phone)
      VALUES (v_bar_id, v_legacy.source_user_id, v_user, COALESCE(v_legacy.full_name, ''), right(regexp_replace(COALESCE(v_legacy.phone, ''), '[^0-9]', '', 'g'), 9));
    END IF;
  END IF;
  UPDATE public.legacy_users SET claimed_user_id = v_user, claimed_at = v_now WHERE source_user_id = v_legacy.source_user_id;
  RETURN jsonb_build_object('matched', true, 'role', v_legacy.source_role, 'bar_id', v_bar_id);
END;
$$;
REVOKE ALL ON FUNCTION public.claim_legacy_account() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_legacy_account() TO authenticated, service_role;