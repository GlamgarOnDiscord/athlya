-- Rollback for 0056_rooms_managers.sql (issue #769): room writes go back
-- to the admins of the studio, as created by 0051.

DROP POLICY IF EXISTS "rooms_insert_admin" ON "rooms";
CREATE POLICY "rooms_insert_admin" ON "rooms"
    FOR INSERT
    WITH CHECK (
        studio_id = public.app_studio_id()
        AND public.app_role() = 'admin'
    );

DROP POLICY IF EXISTS "rooms_update_admin" ON "rooms";
CREATE POLICY "rooms_update_admin" ON "rooms"
    FOR UPDATE
    USING (
        studio_id = public.app_studio_id()
        AND public.app_role() = 'admin'
    )
    WITH CHECK (
        studio_id = public.app_studio_id()
        AND public.app_role() = 'admin'
    );
