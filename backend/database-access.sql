-- The Express backend connects directly using the application table owner.
-- Keep these tables private to database roles trusted by the backend.
DO $database_access$
DECLARE
  app_table record;
  app_sequence record;
  api_grantees text;
BEGIN
  SELECT concat_ws(', ', 'PUBLIC', string_agg(quote_ident(rolname), ', ' ORDER BY rolname))
  INTO api_grantees
  FROM pg_roles
  WHERE rolname IN ('anon', 'authenticated');

  -- Older deployments may not have every table yet.
  FOR app_table IN
    SELECT c.oid, c.relname, c.relrowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND c.relname IN (
        'account_audit_events', 'api_rate_limit_buckets', 'demo_instance',
        'elo_history', 'folders', 'problem_solution_images', 'problem_solutions', 'problem_tags', 'problems', 'revoked_auth_sessions',
        'source_documents', 'student_tag_elo', 'tags', 'teacher_settings',
        'test_attempts', 'test_problem_pdf_locations', 'test_problem_snapshots',
        'test_roster', 'test_sessions', 'tests', 'uploads', 'users'
      )
    ORDER BY c.relname
  LOOP
    IF NOT app_table.relrowsecurity THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', app_table.relname);
    END IF;
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM %s', app_table.relname, api_grantees);

    FOR app_sequence IN
      SELECT n.nspname, c.relname
      FROM pg_depend d
      JOIN pg_class c ON c.oid = d.objid AND c.relkind = 'S'
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
        AND d.refobjid = app_table.oid AND d.deptype IN ('a', 'i')
    LOOP
      EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %I.%I FROM %s',
        app_sequence.nspname, app_sequence.relname, api_grantees);
    END LOOP;
  END LOOP;
END;
$database_access$;
