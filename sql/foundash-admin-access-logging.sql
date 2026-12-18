-- Foundash admin access logging, rebuilt from the LIVE function bodies (Dec 18, 2026).
-- Why this replaces the PR version: the live foundash_list_all_users is a full inline query,
-- not a wrapper around foundash_list_all_users_raw() (that function does not exist live), and
-- the PR kept STABLE on functions that now INSERT, which Postgres rejects at runtime.
-- Each function below = the live body, plus one INSERT into foundash_access_log right after
-- the admin check, and VOLATILE (the default) instead of STABLE.
-- foundash_custom_workout_analytics is NOT included: it does not exist in the live database.
-- Before running: save the live function definitions (you already pasted them) as your backup.

ALTER TABLE public.foundash_access_log ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.foundash_access_log DROP CONSTRAINT IF EXISTS foundash_access_log_kind_check;
ALTER TABLE public.foundash_access_log ADD CONSTRAINT foundash_access_log_kind_check
  CHECK (kind IN (
    'profile', 'messages',
    'users_summary', 'list_all_users', 'custom_workout_analytics',
    'group_members', 'report'
  ));


-- foundash_users_summary
CREATE OR REPLACE FUNCTION public.foundash_users_summary()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  result json;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'not_authenticated');
  END IF;
  IF NOT public._foundash_is_admin() THEN
    RETURN json_build_object('ok', false, 'error', 'not_admin');
  END IF;
  INSERT INTO public.foundash_access_log (admin_id, user_id, kind)
  VALUES (auth.uid(), NULL, 'users_summary');

  WITH sess AS (
    SELECT
      s.user_id,
      COUNT(*) FILTER (WHERE s.is_checkin IS NOT TRUE)::int AS climb_sessions,
      COUNT(*) FILTER (
        WHERE s.is_checkin IS NOT TRUE
          AND s.created_at >= now() - interval '30 days'
      )::int AS sessions_30d,
      COALESCE(BOOL_OR(s.is_baseline IS TRUE), false) AS baseline_set,
      MAX(s.created_at) FILTER (WHERE s.is_baseline IS TRUE) AS baseline_at
    FROM public.sessions s
    WHERE s.deleted_at IS NULL
      AND s.user_id IS NOT NULL
    GROUP BY s.user_id
  ),
  sess_last AS (
    SELECT DISTINCT ON (s.user_id)
      s.user_id,
      s.created_at AS ts,
      CASE
        WHEN s.is_baseline IS TRUE THEN 'baseline'
        WHEN s.is_checkin IS TRUE THEN 'checkin'
        ELSE 'climb'
      END AS kind
    FROM public.sessions s
    WHERE s.deleted_at IS NULL
      AND s.user_id IS NOT NULL
      AND s.created_at IS NOT NULL
    ORDER BY s.user_id, s.created_at DESC,
      CASE
        WHEN s.is_baseline IS TRUE THEN 0
        WHEN s.is_checkin IS TRUE THEN 1
        ELSE 2
      END
  ),
  trains AS (
    SELECT
      t.user_id,
      COUNT(*)::int AS training_sessions,
      COUNT(*) FILTER (
        WHERE GREATEST(t.created_at, t.started_at, t.ended_at) >= now() - interval '30 days'
      )::int AS training_30d,
      MAX(GREATEST(t.created_at, t.started_at, t.ended_at)) AS ts
    FROM public.training_sessions t
    WHERE t.deleted_at IS NULL
      AND t.user_id IS NOT NULL
    GROUP BY t.user_id
  ),
  journals AS (
    SELECT j.user_id, MAX(j.created_at) AS ts
    FROM public.journal_entries j
    WHERE j.deleted_at IS NULL
      AND j.user_id IS NOT NULL
    GROUP BY j.user_id
  ),
  psyches AS (
    SELECT d.user_id, MAX(d.created_at) AS ts
    FROM public.psyche_drills d
    WHERE d.deleted_at IS NULL
      AND d.user_id IS NOT NULL
    GROUP BY d.user_id
  ),
  climb_rows AS (
    SELECT c.user_id, COUNT(*)::int AS climbs
    FROM public.climbs c
    WHERE c.deleted_at IS NULL
      AND c.user_id IS NOT NULL
    GROUP BY c.user_id
  ),
  assigns AS (
    SELECT
      a.athlete_id AS user_id,
      COUNT(*) FILTER (WHERE a.completed_at IS NULL)::int AS assignments_open,
      COUNT(*) FILTER (
        WHERE a.completed_at IS NULL
          AND a.due_date IS NOT NULL
          AND left(a.due_date::text, 10) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          AND left(a.due_date::text, 10)::date < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date
      )::int AS assignments_overdue,
      COUNT(*) FILTER (WHERE a.completed_at IS NOT NULL)::int AS assignments_completed
    FROM public.assignments a
    WHERE a.deleted_at IS NULL
      AND a.athlete_id IS NOT NULL
    GROUP BY a.athlete_id
  ),
  coach_link_rows AS (
    SELECT
      cal.athlete_id AS user_id,
      COALESCE(json_agg(
        json_build_object(
          'user_id', cal.coach_id,
          'email', coach.email,
          'first_name', cp.first_name,
          'last_name', cp.last_name,
          'name', NULLIF(btrim(concat_ws(' ', cp.first_name, cp.last_name)), '')
        )
        ORDER BY cal.created_at
      ), '[]'::json) AS coach_links
    FROM public.coach_athlete_links cal
    LEFT JOIN auth.users coach ON coach.id = cal.coach_id
    LEFT JOIN LATERAL (
      SELECT p.first_name, p.last_name
      FROM public.profiles p
      WHERE p.user_id = cal.coach_id
      LIMIT 1
    ) cp ON true
    WHERE cal.status = 'active'
    GROUP BY cal.athlete_id
  ),
  athlete_counts AS (
    SELECT cal.coach_id AS user_id, COUNT(*)::int AS athlete_count
    FROM public.coach_athlete_links cal
    WHERE cal.status = 'active'
    GROUP BY cal.coach_id
  )
  SELECT COALESCE(json_agg(row_to_json(t) ORDER BY t.signed_up DESC NULLS LAST), '[]'::json)
  INTO result
  FROM (
    SELECT
      u.id AS user_id,
      prof.first_name,
      prof.last_name,
      u.email,
      u.created_at AS signed_up,
      COALESCE(flag.is_coach, false) AS is_coach,
      EXISTS (
        SELECT 1
        FROM public.coach_athlete_links cal
        WHERE cal.athlete_id = u.id
          AND cal.status = 'active'
      ) AS is_athlete,
      COALESCE(public._foundash_is_test_email(u.email), false) AS is_test,
      act.ts AS last_activity,
      act.kind AS last_activity_kind,
      COALESCE(sess.climb_sessions, 0) AS climb_sessions,
      COALESCE(sess.climb_sessions, 0) AS session_count,
      COALESCE(climb_rows.climbs, 0) AS climbs,
      COALESCE(climb_rows.climbs, 0) AS climb_count,
      COALESCE(trains.training_sessions, 0) AS training_sessions,
      COALESCE(sess.sessions_30d, 0) AS sessions_30d,
      COALESCE(trains.training_30d, 0) AS training_30d,
      COALESCE(sess.baseline_set, false) AS baseline_set,
      sess.baseline_at,
      COALESCE(coach_link_rows.coach_links, '[]'::json) AS coach_links,
      COALESCE(athlete_counts.athlete_count, 0) AS athlete_count,
      COALESCE(assigns.assignments_open, 0) AS assignments_open,
      COALESCE(assigns.assignments_overdue, 0) AS assignments_overdue,
      COALESCE(assigns.assignments_completed, 0) AS assignments_completed
    FROM auth.users u
    LEFT JOIN LATERAL (
      SELECT p.first_name, p.last_name
      FROM public.profiles p
      WHERE p.user_id = u.id
      LIMIT 1
    ) prof ON true
    LEFT JOIN LATERAL (
      SELECT cf.is_coach
      FROM public.coach_flags cf
      WHERE cf.user_id = u.id
      ORDER BY cf.created_at DESC NULLS LAST
      LIMIT 1
    ) flag ON true
    LEFT JOIN sess ON sess.user_id = u.id
    LEFT JOIN sess_last ON sess_last.user_id = u.id
    LEFT JOIN trains ON trains.user_id = u.id
    LEFT JOIN journals ON journals.user_id = u.id
    LEFT JOIN psyches ON psyches.user_id = u.id
    LEFT JOIN climb_rows ON climb_rows.user_id = u.id
    LEFT JOIN assigns ON assigns.user_id = u.id
    LEFT JOIN coach_link_rows ON coach_link_rows.user_id = u.id
    LEFT JOIN athlete_counts ON athlete_counts.user_id = u.id
    LEFT JOIN LATERAL (
      SELECT c.ts, c.kind
      FROM (
        SELECT sess_last.ts, sess_last.kind, 1 AS pri
        UNION ALL
        SELECT trains.ts, 'training', 2
        UNION ALL
        SELECT journals.ts, 'journal', 3
        UNION ALL
        SELECT psyches.ts, 'psyche', 4
      ) c
      WHERE c.ts IS NOT NULL
      ORDER BY c.ts DESC, c.pri ASC
      LIMIT 1
    ) act ON true
  ) t;

  RETURN json_build_object('ok', true, 'users', result);
END;
$function$
;

REVOKE ALL ON FUNCTION public.foundash_users_summary() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.foundash_users_summary() TO authenticated;

-- foundash_list_all_users
CREATE OR REPLACE FUNCTION public.foundash_list_all_users()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  result json;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'not_authenticated');
  END IF;
  IF NOT public._foundash_is_admin() THEN
    RETURN json_build_object('ok', false, 'error', 'not_admin');
  END IF;
  INSERT INTO public.foundash_access_log (admin_id, user_id, kind)
  VALUES (auth.uid(), NULL, 'list_all_users');

  SELECT COALESCE(json_agg(row_to_json(t) ORDER BY t.created_at DESC), '[]'::json)
  INTO result
  FROM (
    SELECT
      u.id AS user_id,
      u.email,
      p.first_name,
      p.last_name,
      u.created_at,
      COALESCE(cf.is_coach, false) AS is_coach,
      (
        SELECT count(*)::int FROM public.coach_athlete_links cal
        WHERE cal.coach_id = u.id AND cal.status = 'active'
      ) AS athlete_count,
      (
        SELECT json_agg(json_build_object(
                 'coach_id', coach.id,
                 'coach_email', coach.email,
                 'coach_first_name', cp.first_name,
                 'coach_last_name', cp.last_name
               ))
        FROM public.coach_athlete_links cal
        JOIN auth.users coach ON coach.id = cal.coach_id
        LEFT JOIN public.profiles cp ON cp.user_id = coach.id
        WHERE cal.athlete_id = u.id AND cal.status = 'active'
      ) AS linked_coaches,
      (
        SELECT count(*)::int FROM public.sessions s
        WHERE s.user_id = u.id AND s.deleted_at IS NULL
      ) AS session_count,
      (
        SELECT count(*)::int FROM public.sessions s
        WHERE s.user_id = u.id AND s.deleted_at IS NULL AND s.is_checkin = false
      ) AS climb_count,
      (
        SELECT max(s.created_at) FROM public.sessions s
        WHERE s.user_id = u.id AND s.deleted_at IS NULL
      ) AS last_activity_at
    FROM auth.users u
    LEFT JOIN public.profiles p ON p.user_id = u.id
    LEFT JOIN public.coach_flags cf ON cf.user_id = u.id
  ) t;

  RETURN json_build_object('ok', true, 'users', result);
END;
$function$
;

REVOKE ALL ON FUNCTION public.foundash_list_all_users() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.foundash_list_all_users() TO authenticated;

-- foundash_group_members
CREATE OR REPLACE FUNCTION public.foundash_group_members(p_group_id uuid)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_group json;
  v_members json;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'not_authenticated');
  END IF;
  IF NOT public._foundash_is_admin() THEN
    RETURN json_build_object('ok', false, 'error', 'not_admin');
  END IF;
  INSERT INTO public.foundash_access_log (admin_id, user_id, kind)
  VALUES (auth.uid(), NULL, 'group_members');
  IF p_group_id IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'group_required');
  END IF;

  SELECT json_build_object(
    'id', g.id,
    'name', g.name,
    'note', g.note,
    'created_at', g.created_at,
    'created_by', g.created_by
  )
  INTO v_group
  FROM public.foundash_groups g
  WHERE g.id = p_group_id;

  IF v_group IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'group_not_found');
  END IF;

  SELECT COALESCE(json_agg(json_build_object(
    'user_id', m.user_id,
    'email', u.email,
    'first_name', pr.first_name,
    'last_name', pr.last_name,
    'name', NULLIF(btrim(concat_ws(' ', pr.first_name, pr.last_name)), ''),
    'is_test', COALESCE(public._foundash_is_test_email(u.email), false),
    'user_exists', u.id IS NOT NULL,
    'added_at', m.added_at
  ) ORDER BY lower(COALESCE(NULLIF(btrim(concat_ws(' ', pr.first_name, pr.last_name)), ''), u.email, '')), m.added_at), '[]'::json)
  INTO v_members
  FROM public.foundash_group_members m
  LEFT JOIN auth.users u ON u.id = m.user_id
  LEFT JOIN LATERAL (
    SELECT p.first_name, p.last_name
    FROM public.profiles p
    WHERE p.user_id = m.user_id
    LIMIT 1
  ) pr ON true
  WHERE m.group_id = p_group_id;

  RETURN json_build_object('ok', true, 'group', v_group, 'members', v_members);
END;
$function$
;

REVOKE ALL ON FUNCTION public.foundash_group_members(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.foundash_group_members(uuid) TO authenticated;

-- foundash_report
CREATE OR REPLACE FUNCTION public.foundash_report(p_date_from date DEFAULT NULL::date, p_date_to date DEFAULT NULL::date, p_role text DEFAULT NULL::text, p_group_id uuid DEFAULT NULL::uuid, p_include_test boolean DEFAULT false, p_group_by text DEFAULT 'none'::text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_to date := COALESCE(p_date_to, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date);
  v_from date := COALESCE(p_date_from, COALESCE(p_date_to, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date) - 29);
  v_role text := NULLIF(lower(btrim(COALESCE(p_role, ''))), '');
  v_group_by text := COALESCE(NULLIF(lower(btrim(COALESCE(p_group_by, ''))), ''), 'none');
  v_include_test boolean := COALESCE(p_include_test, false);
  v_rows json;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'not_authenticated');
  END IF;
  IF NOT public._foundash_is_admin() THEN
    RETURN json_build_object('ok', false, 'error', 'not_admin');
  END IF;
  INSERT INTO public.foundash_access_log (admin_id, user_id, kind)
  VALUES (auth.uid(), NULL, 'report');
  IF v_role = 'all' THEN
    v_role := NULL;
  END IF;
  IF v_role IS NOT NULL AND v_role NOT IN ('coach', 'athlete', 'both', 'signed-up-only') THEN
    RETURN json_build_object('ok', false, 'error', 'bad_role');
  END IF;
  IF v_group_by NOT IN ('none', 'role', 'group', 'week') THEN
    RETURN json_build_object('ok', false, 'error', 'bad_group_by');
  END IF;
  IF v_from > v_to THEN
    RETURN json_build_object('ok', false, 'error', 'bad_date_range');
  END IF;
  IF v_to - v_from > 3660 THEN
    RETURN json_build_object('ok', false, 'error', 'range_too_long');
  END IF;
  IF p_group_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.foundash_groups g WHERE g.id = p_group_id) THEN
    RETURN json_build_object('ok', false, 'error', 'group_not_found');
  END IF;

  WITH people AS (
    SELECT
      u.id AS user_id,
      u.created_at::date AS signed_up_on,
      CASE
        WHEN COALESCE(flag.is_coach, false) AND ath.is_athlete THEN 'both'
        WHEN COALESCE(flag.is_coach, false) THEN 'coach'
        WHEN ath.is_athlete THEN 'athlete'
        ELSE 'signed-up-only'
      END AS role,
      ath.linked_at
    FROM auth.users u
    LEFT JOIN LATERAL (
      SELECT cf.is_coach
      FROM public.coach_flags cf
      WHERE cf.user_id = u.id
      ORDER BY cf.created_at DESC NULLS LAST
      LIMIT 1
    ) flag ON true
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*) > 0 AS is_athlete,
        MIN(cal.created_at) AS linked_at
      FROM public.coach_athlete_links cal
      WHERE cal.athlete_id = u.id
        AND cal.status = 'active'
    ) ath ON true
    WHERE (v_include_test OR NOT COALESCE(public._foundash_is_test_email(u.email), false))
      AND (p_group_id IS NULL OR EXISTS (
        SELECT 1 FROM public.foundash_group_members gm
        WHERE gm.group_id = p_group_id AND gm.user_id = u.id
      ))
  ),
  cohort AS (
    SELECT * FROM people p
    WHERE v_role IS NULL OR p.role = v_role
  ),
  buckets AS (
    SELECT 'all'::text AS bucket, 'All users'::text AS bucket_label,
           v_from AS b_start, v_to AS b_end, 0 AS sort_key, NULL::uuid AS group_ref, NULL::text AS role_ref
    WHERE v_group_by = 'none'
    UNION ALL
    SELECT r.role, r.role, v_from, v_to, r.ord, NULL::uuid, r.role
    FROM (VALUES ('coach', 1), ('athlete', 2), ('both', 3), ('signed-up-only', 4)) AS r(role, ord)
    WHERE v_group_by = 'role'
      AND (v_role IS NULL OR r.role = v_role)
    UNION ALL
    SELECT g.id::text, g.name, v_from, v_to,
           (ROW_NUMBER() OVER (ORDER BY lower(g.name), g.created_at))::int, g.id, NULL::text
    FROM public.foundash_groups g
    WHERE v_group_by = 'group'
      AND (p_group_id IS NULL OR g.id = p_group_id)
    UNION ALL
    SELECT to_char(w.week_start, 'YYYY-MM-DD'), 'Week of ' || to_char(w.week_start, 'YYYY-MM-DD'),
           GREATEST(w.week_start, v_from), LEAST(w.week_start + 6, v_to),
           (w.week_start - v_from), NULL::uuid, NULL::text
    FROM (
      SELECT gs::date AS week_start
      FROM generate_series(date_trunc('week', v_from::timestamp), v_to::timestamp, interval '1 week') AS gs
    ) w
    WHERE v_group_by = 'week'
  ),
  bucket_users AS (
    SELECT b.bucket, c.user_id, c.signed_up_on, c.linked_at
    FROM buckets b
    JOIN cohort c
      ON (b.role_ref IS NULL OR c.role = b.role_ref)
     AND (b.group_ref IS NULL OR EXISTS (
           SELECT 1 FROM public.foundash_group_members gm
           WHERE gm.group_id = b.group_ref AND gm.user_id = c.user_id
         ))
    WHERE c.signed_up_on <= b.b_end
  ),
  activity AS (
    SELECT s.user_id, s.created_at AS ts
    FROM public.sessions s
    WHERE s.deleted_at IS NULL AND s.created_at IS NOT NULL
      AND s.user_id IN (SELECT user_id FROM cohort)
    UNION ALL
    SELECT t.user_id, GREATEST(t.created_at, t.started_at, t.ended_at)
    FROM public.training_sessions t
    WHERE t.deleted_at IS NULL
      AND t.user_id IN (SELECT user_id FROM cohort)
    UNION ALL
    SELECT j.user_id, j.created_at
    FROM public.journal_entries j
    WHERE j.deleted_at IS NULL AND j.created_at IS NOT NULL
      AND j.user_id IN (SELECT user_id FROM cohort)
    UNION ALL
    SELECT d.user_id, d.created_at
    FROM public.psyche_drills d
    WHERE d.deleted_at IS NULL AND d.created_at IS NOT NULL
      AND d.user_id IN (SELECT user_id FROM cohort)
  ),
  results AS (
    SELECT
      b.bucket,
      b.bucket_label,
      b.b_start,
      b.b_end,
      b.sort_key,
      (SELECT COUNT(*)::int FROM bucket_users bu WHERE bu.bucket = b.bucket) AS users,
      (SELECT COUNT(DISTINCT bu.user_id)::int
         FROM bucket_users bu
         JOIN activity a ON a.user_id = bu.user_id
        WHERE bu.bucket = b.bucket
          AND a.ts >= ((b.b_end - 6)::timestamp AT TIME ZONE 'UTC')
          AND a.ts <  ((b.b_end + 1)::timestamp AT TIME ZONE 'UTC')) AS active_7d,
      (SELECT COUNT(DISTINCT bu.user_id)::int
         FROM bucket_users bu
         JOIN activity a ON a.user_id = bu.user_id
        WHERE bu.bucket = b.bucket
          AND a.ts >= ((b.b_end - 29)::timestamp AT TIME ZONE 'UTC')
          AND a.ts <  ((b.b_end + 1)::timestamp AT TIME ZONE 'UTC')) AS active_30d,
      (SELECT COUNT(*)::int
         FROM bucket_users bu
         JOIN public.sessions s ON s.user_id = bu.user_id
        WHERE bu.bucket = b.bucket
          AND s.deleted_at IS NULL
          AND s.is_checkin IS NOT TRUE
          AND s.created_at >= (b.b_start::timestamp AT TIME ZONE 'UTC')
          AND s.created_at <  ((b.b_end + 1)::timestamp AT TIME ZONE 'UTC')) AS sessions,
      (SELECT COUNT(*)::int
         FROM bucket_users bu
         JOIN public.climbs c ON c.user_id = bu.user_id
        WHERE bu.bucket = b.bucket
          AND c.deleted_at IS NULL
          AND c.created_at >= (b.b_start::timestamp AT TIME ZONE 'UTC')
          AND c.created_at <  ((b.b_end + 1)::timestamp AT TIME ZONE 'UTC')) AS climbs,
      (SELECT COUNT(*)::int
         FROM bucket_users bu
        WHERE bu.bucket = b.bucket
          AND bu.linked_at IS NOT NULL
          AND bu.linked_at < ((b.b_end + 1)::timestamp AT TIME ZONE 'UTC')) AS coach_linked_athletes
    FROM buckets b
  )
  SELECT COALESCE(json_agg(json_build_object(
    'bucket', r.bucket,
    'bucket_label', r.bucket_label,
    'bucket_start', r.b_start,
    'bucket_end', r.b_end,
    'users', r.users,
    'active_7d', r.active_7d,
    'active_30d', r.active_30d,
    'sessions', r.sessions,
    'climbs', r.climbs,
    'coach_linked_athletes', r.coach_linked_athletes
  ) ORDER BY r.sort_key, r.bucket), '[]'::json)
  INTO v_rows
  FROM results r;

  RETURN json_build_object(
    'ok', true,
    'params', json_build_object(
      'date_from', v_from,
      'date_to', v_to,
      'role', v_role,
      'group_id', p_group_id,
      'include_test', v_include_test,
      'group_by', v_group_by
    ),
    'rows', v_rows
  );
END;
$function$
;

REVOKE ALL ON FUNCTION public.foundash_report(date, date, text, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.foundash_report(date, date, text, uuid, boolean, text) TO authenticated;
