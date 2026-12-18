-- Self-service account deletion.
-- Apply in Supabase SQL editor as postgres / service role. Idempotent
-- (DROP + CREATE), safe to re-run. Do NOT run this from the app.
--
-- WHY THIS FILE EXISTS: today's "Delete my account" button
-- (confirmDeleteAccount() in index.html) is a stub that deletes nothing and
-- just tells the user to email support. This gives it a real function to
-- call. See the PR description for the full user-reachable table inventory
-- this was built from and the special-case decisions below.
--
-- Security model:
--   SECURITY DEFINER, EXECUTE granted to authenticated only (never anon).
--   Takes NO parameters. The only identity it ever acts on is auth.uid() —
--   there is no p_user_id, so a signed-in caller can only ever delete their
--   own account, never someone else's.
--
-- Scope: deletes every row this repo's sql/ and index.html/coach-dashboard.html
-- show as belonging to this user, whether they appear as an athlete
-- (user_id/athlete_id) or as a coach (coach_id/author_id/sender_id/created_by).
-- A user who is both (rare, but the schema allows it) gets both halves
-- cleaned up by the same WHERE-either-column-matches approach, rather than
-- branching on "is this a coach or an athlete" — simpler and can't miss the
-- mixed case.
--
-- Order matters only where a FK could block a parent delete: children that
-- reference sessions/climbs/assignments/training_blocks/coach_athlete_notes
-- go first. Tables with an ON DELETE CASCADE from a table we do delete
-- (climb_beta_notes via climbs, coach_athlete_note_patterns via
-- coach_athlete_notes, training_block_sessions via training_blocks) are not
-- listed separately — the cascade handles them, and are called out in
-- comments so a future reader doesn't wonder why they're "missing."
--
-- Everything above the final auth.users attempt runs as one transaction
-- (this is a single PL/pgSQL function body): if any DELETE hits an
-- unexpected FK this repo doesn't know about, the WHOLE account deletion
-- rolls back rather than leaving the account half-erased. That is
-- intentional — see "Known risk" below for the one place this could
-- realistically happen.
--
-- SPECIAL CASES (decisions, not silent choices):
--
-- 1. consent_acknowledgments — DELETED, confirmed against the live database
--    (Dec 18, 2026): consent_acknowledgments.user_id has a foreign key to
--    auth.users(id) with no ON DELETE action (plain RESTRICT), so the final
--    auth.users delete below failed for any user who had ever acknowledged
--    consent — close to every signed-in user — until this row was cleared
--    first. Deleted right before the auth.users attempt, counted under
--    consent_acknowledgments in deleted_counts.
--
-- 2. Foundash admin/ops tables (foundash_admins, foundash_access_log,
--    foundash_group_members, foundash_groups, ops_tasks, ops_expenses,
--    ops_contacts, ops_settings) — INTENTIONALLY OUT OF SCOPE, not touched:
--      - ops_tasks/ops_expenses/ops_contacts/ops_settings have no user_id/
--        athlete_id/coach_id column at all (confirmed: they're the BLM
--        permit / clinic-logistics planning board, not account data).
--      - foundash_access_log is an access-log/audit trail, kept for the same
--        reason an access log normally outlives the account it logged
--        access to — deleting it would erase the very evidence an admin
--        viewed this account before it was deleted.
--      - foundash_groups/foundash_group_members are a roster-grouping tool
--        whose members are OTHER users too; unilaterally deleting a group a
--        departing admin created, or ripping them out of every group they
--        were ever added to, is a product decision about shared
--        organizational state, not "my data" — not made here.
--      - foundash_admins (the allowlist of who IS an admin) is also left
--        untouched here, but needs no manual cleanup: its user_id column is
--        REFERENCES auth.users(id) ON DELETE CASCADE (sql/foundash-coach-admin.sql),
--        so if a current Foundash admin ever self-deletes, Postgres removes
--        their foundash_admins row automatically when the final auth.users
--        delete below succeeds.
--
-- 3. Coach vs. athlete data: a coach's self-delete removes their
--    coach_athlete_links, coach_notes, coach_athlete_notes (+ patterns via
--    cascade), coach_messages, athlete_goals, assignments, pinned workouts,
--    coach_pattern_tags, and their coach_flags row — but never touches an
--    athlete's own climbs/sessions/falls/journal, which stay with the
--    athlete. An athlete's self-delete removes their own climbing data PLUS
--    their links, assignments, and any coach_notes/coach_athlete_notes
--    *about* them (athlete_id = auth.uid()), even though a coach authored
--    those rows — the note is about the athlete who is leaving, and
--    "remove ... any coach notes about them" was explicit in the brief.
--
-- GYM_CLIMBS FK RISK — NOW HANDLED: gym_climbs.created_by is a coach-owned
-- catalog; sessions.gym_climb_id references it with NO ON DELETE clause
-- (sql/sessions-gym-climb-id.sql — plain REFERENCES, i.e. RESTRICT), so
-- deleting a coach's gym_climbs row while another athlete's session still
-- points at it would previously have raised a foreign_key_violation and
-- rolled back the whole deletion. Before the gym_climbs delete below, every
-- sessions.gym_climb_id pointing at one of this coach's gym_climbs rows is
-- set to NULL first. Athletes keep the session itself (and whatever
-- climb/grade/notes they logged on it) — they only lose the link to that
-- specific gym catalog entry, which no longer exists once its author's
-- account is gone. The number of sessions touched is returned as
-- sessions_gym_link_cleared.
--
-- LIVE FK AUDIT (Dec 18, 2026) — ADDITIONAL CASES HANDLED: a live
-- pg_constraint query surfaced several NO ACTION foreign keys this repo's
-- sql/ files either don't document at all or document without an explicit
-- ON DELETE clause (same effect as RESTRICT). All of the following are now
-- cleared or deleted before the final auth.users attempt:
--
--   - sessions.logged_by, training_sessions.logged_by — set when a linked
--     coach logs a session/training session FOR an athlete. Nulled via
--     UPDATE ... SET logged_by = NULL WHERE logged_by = v_uid, before each
--     table's own DELETE. The athlete's session stays; only the "logged by
--     this departing coach" link is dropped.
--   - custom_workouts.assigned_by — set when a coach assigns a workout
--     they didn't create. Nulled the same way, before the custom_workouts
--     delete below.
--   - custom_workouts.source_template_id (self-referencing),
--     assignments.custom_workout_item_id, assignments.warmup_custom_workout_item_id,
--     training_sessions.template_id — all reference custom_workouts(id)
--     with no ON DELETE clause, so another user's row still pointing at
--     a custom_workouts row THIS user created would block the delete
--     below. All four are nulled first, scoped to custom_workouts rows
--     this user created. assignments.custom_workout_item_id's own ADD
--     COLUMN is not committed anywhere in sql/ (assignments predates
--     sql/, like sessions/climbs/profiles), so its NOT NULL status is not
--     independently verifiable here — proceeding on the "library_item_id
--     XOR custom_workout_item_id (at most one set)" design comment in
--     sql/training-sessions-custom-workouts.sql, which only makes sense
--     if both are nullable. warmup_custom_workout_item_id IS confirmed
--     nullable from its own committed ADD COLUMN
--     (sql/assignments-warmup-custom-workout.sql).
--   - projects.user_id — deleted. projects has no committed CREATE TABLE
--     anywhere in sql/ (same situation consent_acknowledgments was in
--     before this update) — the column name and FK behavior come from the
--     live pg_constraint query, not from a committed schema in this repo.
--   - invites.coach_id, invites.used_by — same no-committed-schema caveat
--     as projects. Rows this user created as a coach are deleted
--     (coach_id = v_uid); rows where this user used someone else's invite
--     have used_by nulled rather than deleted, since the invite row
--     belongs to the inviting coach, not to this user.

DROP FUNCTION IF EXISTS public.delete_my_account();

CREATE FUNCTION public.delete_my_account()
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_counts jsonb := '{}'::jsonb;
  v_n int;
  v_auth_user_deleted boolean := false;
  v_auth_delete_error text := NULL;
BEGIN
  IF v_uid IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'not_authenticated');
  END IF;

  -- ---- children of sessions (delete before sessions) ----------------------
  DELETE FROM public.falls WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('falls', v_n);

  DELETE FROM public.sends WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('sends', v_n);

  DELETE FROM public.backoffs WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('backoffs', v_n);

  -- climb_beta_notes has no user_id/device_id of its own — it cascades via
  -- its climb_id FK (ON DELETE CASCADE) when the climbs delete below runs.

  -- ---- sessions, then climbs (climb_id FK direction/cascade isn't
  --      committed in sql/, so sessions goes first either way) -------------
  -- Clear this user as the logging coach on OTHER athletes' sessions first
  -- (sessions.logged_by, no ON DELETE clause — live FK audit above). The
  -- athlete's own session row is untouched.
  UPDATE public.sessions SET logged_by = NULL WHERE logged_by = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('sessions_logged_by_cleared', v_n);

  DELETE FROM public.sessions WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('sessions', v_n);

  DELETE FROM public.climbs WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('climbs', v_n);
  -- climb_beta_notes rows owned via the climbs just deleted are gone now
  -- (ON DELETE CASCADE) — not counted separately, there's no user_id to sum by.

  -- Clear this user as the logging coach on OTHER athletes' training
  -- sessions first (training_sessions.logged_by, same situation as
  -- sessions.logged_by above).
  UPDATE public.training_sessions SET logged_by = NULL WHERE logged_by = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('training_sessions_logged_by_cleared', v_n);

  DELETE FROM public.training_sessions WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('training_sessions', v_n);

  -- ---- other athlete-owned, user_id-keyed tables ---------------------------
  DELETE FROM public.feedback WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('feedback', v_n);

  -- projects has no committed CREATE TABLE in sql/ (live FK audit above) —
  -- column name taken from the live pg_constraint query.
  DELETE FROM public.projects WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('projects', v_n);

  DELETE FROM public.training_session_drafts WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('training_session_drafts', v_n);

  DELETE FROM public.psyche_drills WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('psyche_drills', v_n);

  DELETE FROM public.push_subscriptions WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('push_subscriptions', v_n);

  DELETE FROM public.journal_entries WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('journal_entries', v_n);

  -- profiles last among athlete-owned tables (nothing else references it by FK here)
  DELETE FROM public.profiles WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('profiles', v_n);

  -- ---- shared athlete<->coach tables: delete wherever this uid appears in
  --      EITHER role column — covers a user who is both a coach and an
  --      athlete without branching on which role they are -----------------
  DELETE FROM public.athlete_goals
   WHERE athlete_id = v_uid OR author_id = v_uid OR coach_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('athlete_goals', v_n);

  -- assignments before custom_workouts/workout_library/gym_climbs: those
  -- tables can be FK targets of assignments rows (library_item_id /
  -- custom_workout_item_id / warmup_custom_workout_item_id / gym climb refs
  -- via sessions, already gone above).
  DELETE FROM public.assignments
   WHERE athlete_id = v_uid OR coach_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('assignments', v_n);

  -- training_block_sessions cascades via block_id when training_blocks is deleted.
  DELETE FROM public.training_blocks WHERE athlete_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('training_blocks', v_n);

  DELETE FROM public.coach_notes
   WHERE athlete_id = v_uid OR coach_id = v_uid OR author_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('coach_notes', v_n);

  -- coach_athlete_note_patterns cascades via note_id when coach_athlete_notes is deleted.
  DELETE FROM public.coach_athlete_notes
   WHERE coach_id = v_uid OR athlete_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('coach_athlete_notes', v_n);

  DELETE FROM public.coach_messages
   WHERE coach_id = v_uid OR athlete_id = v_uid OR sender_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('coach_messages', v_n);

  DELETE FROM public.coach_athlete_links
   WHERE coach_id = v_uid OR athlete_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('coach_athlete_links', v_n);

  DELETE FROM public.coach_athlete_pinned_workouts
   WHERE coach_id = v_uid OR athlete_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('coach_athlete_pinned_workouts', v_n);

  DELETE FROM public.coach_pattern_tags WHERE created_by = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('coach_pattern_tags', v_n);

  -- invites has no committed CREATE TABLE in sql/ (live FK audit above) —
  -- column names taken from the live pg_constraint query. A row this user
  -- used (signed up via someone else's invite link) has used_by nulled,
  -- not deleted — the invite itself belongs to the inviting coach.
  UPDATE public.invites SET used_by = NULL WHERE used_by = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('invites_used_by_cleared', v_n);

  DELETE FROM public.invites WHERE coach_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('invites', v_n);

  -- custom_workouts/workout_library after assignments (see ordering note above).
  -- Clear every NO ACTION reference INTO this user's custom_workouts rows
  -- before deleting them (live FK audit above) — otherwise another user's
  -- row still pointing at one of these templates would block the delete.
  UPDATE public.custom_workouts SET assigned_by = NULL WHERE assigned_by = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('custom_workouts_assigned_by_cleared', v_n);

  UPDATE public.assignments SET custom_workout_item_id = NULL
   WHERE custom_workout_item_id IN (SELECT id FROM public.custom_workouts WHERE created_by = v_uid);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('assignments_custom_workout_link_cleared', v_n);

  UPDATE public.assignments SET warmup_custom_workout_item_id = NULL
   WHERE warmup_custom_workout_item_id IN (SELECT id FROM public.custom_workouts WHERE created_by = v_uid);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('assignments_warmup_custom_workout_link_cleared', v_n);

  UPDATE public.training_sessions SET template_id = NULL
   WHERE template_id IN (SELECT id FROM public.custom_workouts WHERE created_by = v_uid);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('training_sessions_template_link_cleared', v_n);

  UPDATE public.custom_workouts SET source_template_id = NULL
   WHERE source_template_id IN (SELECT id FROM public.custom_workouts WHERE created_by = v_uid);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('custom_workouts_source_template_link_cleared', v_n);

  DELETE FROM public.custom_workouts WHERE created_by = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('custom_workouts', v_n);

  DELETE FROM public.workout_library WHERE created_by = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('workout_library', v_n);

  -- Clear the link from any OTHER athlete's session before deleting this
  -- coach's gym_climbs rows (see "GYM_CLIMBS FK RISK" above). This only
  -- nulls sessions.gym_climb_id — the session row itself is untouched.
  UPDATE public.sessions SET gym_climb_id = NULL
   WHERE gym_climb_id IN (SELECT id FROM public.gym_climbs WHERE created_by = v_uid);
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('sessions_gym_link_cleared', v_n);

  DELETE FROM public.gym_climbs WHERE created_by = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('gym_climbs', v_n);

  DELETE FROM public.coach_flags WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('coach_flags', v_n);

  -- consent_acknowledgments has a RESTRICT FK to auth.users with no ON
  -- DELETE action (confirmed live) — must go right before the auth.users
  -- attempt below, or that attempt always fails (special case #1 above).
  DELETE FROM public.consent_acknowledgments WHERE user_id = v_uid;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object('consent_acknowledgments', v_n);

  -- Foundash/ops tables: intentionally NOT touched (special case #2 above).

  -- ---- finally, attempt the auth.users row itself --------------------------
  -- Isolated in its own sub-block: if this fails (most likely because the
  -- role this function runs as doesn't have DELETE on auth.users, or an
  -- FK from a Foundash/ops table we deliberately didn't touch blocks it),
  -- everything deleted above STAYS deleted. We report the failure instead
  -- of silently losing it.
  BEGIN
    DELETE FROM auth.users WHERE id = v_uid;
    v_auth_user_deleted := true;
  EXCEPTION WHEN OTHERS THEN
    v_auth_user_deleted := false;
    v_auth_delete_error := SQLERRM;
  END;

  RETURN json_build_object(
    'ok', true,
    'deleted_counts', v_counts,
    'auth_user_deleted', v_auth_user_deleted,
    'auth_delete_error', v_auth_delete_error
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_my_account() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_my_account() TO authenticated;

-- If auth_user_deleted comes back false in practice (expected on most
-- Supabase projects — the SQL-editor "postgres" role commonly lacks DELETE
-- on auth.users even as a SECURITY DEFINER function owner), the auth.users
-- row needs to go via a service-role Edge Function instead, e.g.:
--
--   // supabase/functions/delete-account/index.ts (sketch, not applied here)
--   const { data: { user } } = await supabaseAdmin.auth.getUser(jwt)
--   await supabaseAdmin.rpc('delete_my_account')          // deletes public.* rows
--   await supabaseAdmin.auth.admin.deleteUser(user.id)     // service-role only
--
-- This keeps the public.* deletion logic in one place (this function) and
-- only moves the auth.users step to where it's actually permitted.
