BEGIN;

INSERT INTO public.chat_rooms (id, name, is_public, is_default, sort_order)
VALUES ('warehouses', 'Склады', true, false, 1)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    is_public = true,
    is_default = false,
    sort_order = 1;

COMMIT;