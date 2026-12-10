-- =====================================================================
-- 0056: managers create and edit rooms (issue #769)
--
-- 0051 kept `rooms` writes for admins. 0052 opened the planning
-- (`classes`) to managers, and a weekly series is a set of ordinary
-- classes, so series already follow the widened `classes` policies.
-- This migration gives rooms the same split: `rooms_insert_admin` and
-- `rooms_update_admin` now accept `app_is_manager()` (admin or
-- manager) of the studio, matching the `rooms.manage` capability of
-- `@athlya/shared/roles`.
--
-- Unchanged: `rooms_read_same_studio`, the grants (SELECT, INSERT and
-- UPDATE of name, capacity and deleted_at for athlya_app; no DELETE)
-- and the policy names, so the rollback only restores the admin check.
--
-- Expand only: two policies replaced by wider ones, no column, no
-- grant, no function. An old Worker still sends admin writes only,
-- which the new policies accept.
-- =====================================================================

DROP POLICY IF EXISTS "rooms_insert_admin" ON "rooms";--> statement-breakpoint
CREATE POLICY "rooms_insert_admin" ON "rooms"
    FOR INSERT
    WITH CHECK (studio_id = public.app_studio_id() AND public.app_is_manager());
--> statement-breakpoint

DROP POLICY IF EXISTS "rooms_update_admin" ON "rooms";--> statement-breakpoint
CREATE POLICY "rooms_update_admin" ON "rooms"
    FOR UPDATE
    USING (studio_id = public.app_studio_id() AND public.app_is_manager())
    WITH CHECK (studio_id = public.app_studio_id() AND public.app_is_manager());
