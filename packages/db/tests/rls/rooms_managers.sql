-- =====================================================================
-- rooms_managers.sql: migration 0056 under the real athlya_app role
-- (issue #769)
--
-- Asserts that:
--   - a manager creates and edits the rooms of their own studio, never
--     another studio's;
--   - the front desk (accueil) and a coach still create and edit none;
--   - an admin keeps both rights.
--
-- Writes and their read-backs are separate statements (STABLE snapshot,
-- see CLAUDE.md pgTAP note).
-- =====================================================================

BEGIN;
SELECT plan(9);

-- ---------- seed (migration superuser) ----------

INSERT INTO rooms (id, studio_id, name, capacity) VALUES
    ('a0560000-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Main hall', 20),
    ('a0560000-0000-4000-8000-000000000002', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Other hall', 12);

SET LOCAL ROLE athlya_app;

-- ---------- manager A ----------

SELECT test_set_tenant('a0560000-0000-4000-8000-0000000000a1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'manager');

SELECT lives_ok(
    $$ INSERT INTO rooms (id, studio_id, name, capacity)
       VALUES ('a0560000-0000-4000-8000-000000000003', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Manager room', 8) $$,
    'rooms_insert_admin: a manager creates a room in their studio'
);
SELECT throws_ok(
    $$ INSERT INTO rooms (studio_id, name) VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Planted') $$,
    '42501', NULL,
    'rooms_insert_admin: a manager cannot create a room in another studio'
);
SELECT isnt_empty(
    $$ UPDATE rooms SET capacity = 25 WHERE id = 'a0560000-0000-4000-8000-000000000001' RETURNING id $$,
    'rooms_update_admin: a manager edits a room of their studio'
);
SELECT is_empty(
    $$ UPDATE rooms SET name = 'Hijacked' WHERE id = 'a0560000-0000-4000-8000-000000000002' RETURNING id $$,
    'rooms_update_admin: a manager cannot edit a room of another studio'
);
SELECT isnt_empty(
    $$ UPDATE rooms SET deleted_at = now() WHERE id = 'a0560000-0000-4000-8000-000000000003' RETURNING id $$,
    'rooms_update_admin: a manager archives a room of their studio'
);

-- ---------- accueil A ----------

SELECT test_set_tenant('a0560000-0000-4000-8000-0000000000a2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'accueil');

SELECT throws_ok(
    $$ INSERT INTO rooms (studio_id, name) VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Front desk room') $$,
    '42501', NULL,
    'rooms_insert_admin: the front desk cannot create a room'
);
SELECT is_empty(
    $$ UPDATE rooms SET name = 'Front desk edit' WHERE id = 'a0560000-0000-4000-8000-000000000001' RETURNING id $$,
    'rooms_update_admin: the front desk update matches no row'
);

-- ---------- coach A ----------

SELECT test_set_tenant('a0560000-0000-4000-8000-0000000000a3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'coach');

SELECT is_empty(
    $$ UPDATE rooms SET name = 'Coach edit' WHERE id = 'a0560000-0000-4000-8000-000000000001' RETURNING id $$,
    'rooms_update_admin: a coach update matches no row'
);

-- ---------- admin A ----------

SELECT test_set_tenant('a0560000-0000-4000-8000-0000000000a4', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'admin');

SELECT isnt_empty(
    $$ UPDATE rooms SET name = 'Main hall A' WHERE id = 'a0560000-0000-4000-8000-000000000001' RETURNING id $$,
    'rooms_update_admin: an admin still edits a room of their studio'
);

SELECT * FROM finish();
ROLLBACK;
