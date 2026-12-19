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

drop policy if exists "consent_acknowledgments_select_own" on public.consent_acknowledgments;
create policy "consent_acknowledgments_select_own"
  on public.consent_acknowledgments
  for select
  to authenticated
  using (auth.uid() = user_id);

-- Optional, recommended: without this, two near-simultaneous accept taps
-- (a double tap, or two tabs open to screen-consent at once) could each pass
-- the "no row yet" check before either insert lands, producing two rows for
-- the same user and version. That is harmless to the per-account fix itself
-- (both rows still prove this account accepted this version), just untidy.
-- index.html does not depend on this index existing; it is safe to apply
-- later, or never.
create unique index if not exists consent_acknowledgments_user_version_idx
  on public.consent_acknowledgments (user_id, version);
