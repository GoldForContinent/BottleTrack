--005: owner-visible passcodes.
-- The owner assigns each staff member a 6-digit code and must be able to
-- reveal it again from the roster (it is the owner's own credential to
-- hand out). The plain code now travels with the roster row, which is
-- already tenant-isolated by staff_roster's RLS: only the bar's owner or
-- the linked staff member (their own row) can read it. Login verification
-- keeps using the PBKDF2 hash in the service-role-only staff_passcodes
-- table from 004.

ALTER TABLE public.staff_roster ADD COLUMN IF NOT EXISTS passcode_plain text;
