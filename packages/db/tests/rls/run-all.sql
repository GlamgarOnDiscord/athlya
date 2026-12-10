-- =====================================================================
-- run-all.sql — entry point for the pgTAP RLS suite (task 2.6)
--
-- Source order:
--   1. 00_bootstrap.sql installs the `pgtap` extension, seeds two
--      studios / six users / deterministic rows, and declares the
--      `test_set_tenant` / `test_unset_tenant` helper functions.
--   2. Each per-table file runs in its own transaction rolled back at
--      the end, so a second invocation in the same psql session
--      operates against identical seed data.
--
-- Usage: `pnpm --filter @athlya/db test:rls` (scripts/test-rls.sh)
-- applies every forward migration, then sources this file.
-- =====================================================================

\set ON_ERROR_STOP on

-- 1. Bootstrap (extensions, seed data, helpers)
\i tests/rls/00_bootstrap.sql

-- 2. Per-table test files
\i tests/rls/studios.sql
\i tests/rls/studios_runtime.sql
\i tests/rls/users.sql
\i tests/rls/classes.sql
\i tests/rls/reservations.sql
\i tests/rls/capacity_guard.sql
\i tests/rls/workout_sessions.sql
\i tests/rls/workout_sessions_idempotency.sql
\i tests/rls/workout_sessions_cardio.sql
\i tests/rls/workout_sessions_external_source.sql
\i tests/rls/audit_log.sql
\i tests/rls/audit_anonymization.sql
\i tests/rls/audit_anonymization_scalar_guard.sql
\i tests/rls/push_tokens.sql
\i tests/rls/idempotency_keys.sql
\i tests/rls/idempotency_purge.sql
\i tests/rls/outbox.sql
\i tests/rls/export_jobs.sql
\i tests/rls/email_partial_unique.sql
\i tests/rls/password_reset_one_active.sql
\i tests/rls/service_functions.sql
\i tests/rls/runtime_rls_gaps.sql
\i tests/rls/reservation_waitlist_runtime.sql
\i tests/rls/booking_holds_fencing.sql
\i tests/rls/checkin_runtime.sql
\i tests/rls/class_rooms_series.sql
\i tests/rls/auth_event_recording.sql
\i tests/rls/auth_password_reset_outbox.sql
\i tests/rls/export_runtime.sql
\i tests/rls/outbox_lease.sql
\i tests/rls/billing_runtime.sql
\i tests/rls/cron_role.sql
\i tests/rls/users_email_nullable.sql
\i tests/rls/training_programs.sql
\i tests/rls/constraints.sql
\i tests/rls/team_roles.sql
\i tests/rls/white_label.sql
\i tests/rls/notification_preferences.sql
\i tests/rls/studio_settings_webhooks.sql
\i tests/rls/rooms_managers.sql
