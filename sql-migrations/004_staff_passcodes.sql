-- 004: per-staff passcodes power the staff login door (phone + passcode).
--
-- Design notes:
--   * Separate table so the passcode hash is never part of staff_roster
--     reads — dashboard queries select roster rows only, and this table
--     has NO policies for anon/authenticated: server functions touch it
--     exclusively through the service-role client.
--   * staff_id is text because staff_roster.id is text (gen_random_uuid
--     cast to text in 0000).
--   * Attempts/locked_until back the5-tries → 15-minute lockout enforced
--     in the staff_login server function.

CREATE TABLE IF NOT EXISTS public.staff_passcodes (
  staff_id text PRIMARY KEY REFERENCES public.staff_roster(id) ON DELETE CASCADE,
  passcode_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  locked_until bigint,
  updated_at bigint NOT NULL DEFAULT (extract(epoch from now()) * 1000)::bigint
);

ALTER TABLE public.staff_passcodes ENABLE ROW LEVEL SECURITY;

-- Service role only: no policies for anyone else (belt and braces on top
-- of RLS — clients must never read or write passcode material).
REVOKE ALL ON TABLE public.staff_passcodes FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.staff_passcodes TO service_role;
