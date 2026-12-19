-- Let a signed-in user SELECT their own consent_acknowledgments rows.
-- Apply in Supabase SQL editor as postgres / service role. Idempotent
-- (DROP + CREATE), safe to re-run. Do NOT run this from the app.
--
-- WHY THIS FILE EXISTS: index.html now has to ask, on every sign-in, "does
-- this account already have a consent_acknowledgments row at the current
-- CONSENT_VERSION" (hasServerConsentForCurrentVersion()). That is the first
-- time this app has ever run a SELECT against this table. Every previous
-- use was INSERT-only (acknowledgeConsent()), and that INSERT already works
-- today, confirmed by the small number of accounts that already have a row.
--
-- I cannot query Supabase directly from this environment to confirm whether
-- a SELECT policy already exists for this table. This file is written to be
-- safe either way:
--   - If a matching SELECT policy already exists, running this just drops
--     and recreates the same guarantee. No behavior change.
--   - If one does not exist, RLS defaults to deny-all, so the new SELECT
--     in index.html would always come back empty regardless of truth. The
--     app's failure mode for that is safe (it shows screen-consent again
--     for every signed-in user, every time, instead of silently skipping or
--     erroring), but it means the per-version check cannot actually tell
--     "already consented" from "no row" until this is applied.
--
-- Run this, then confirm with (as the signed-in user, or via the SQL editor
-- impersonating a role):
--   select * from public.consent_acknowledgments where user_id = auth.uid();
-- should return that user's own rows, and nobody else's.
--
-- No uniqueness constraint on (user_id, version) by design. acknowledgeConsent()
-- retries by inserting again on any failure, including one where the insert
-- actually succeeded server-side but the success response never reached the
-- client (a dropped connection right after the write). A unique constraint
-- would turn that retry into a 409, which looks like just another failure to
-- sbFailed(), so the user would be stuck on "Could not save, try again"
-- forever despite already having a row. A harmless duplicate row (both rows
-- still prove this account accepted this version) is a better failure mode
-- than that. Two near-simultaneous accept taps can produce duplicate rows;
-- index.html does not depend on them being deduplicated.

drop policy if exists "consent_acknowledgments_select_own" on public.consent_acknowledgments;
create policy "consent_acknowledgments_select_own"
  on public.consent_acknowledgments
  for select
  to authenticated
  using (auth.uid() = user_id);
