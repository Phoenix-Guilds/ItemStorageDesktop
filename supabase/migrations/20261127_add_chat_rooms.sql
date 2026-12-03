BEGIN;

CREATE TABLE IF NOT EXISTS public.chat_rooms (
  id text PRIMARY KEY,
  name text NOT NULL,
  is_public boolean NOT NULL DEFAULT true,
  is_default boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.chat_rooms (id, name, is_public, is_default, sort_order)
VALUES ('general', 'Общая/Флейм', true, true, 0)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    is_public = true,
    is_default = true,
    sort_order = 0;

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS room_id text;

UPDATE public.messages
SET room_id = 'general'
WHERE room_id IS NULL;

ALTER TABLE public.messages
  ALTER COLUMN room_id SET DEFAULT 'general',
  ALTER COLUMN room_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'messages_room_id_fkey'
      AND conrelid = 'public.messages'::regclass
  ) THEN
    ALTER TABLE public.messages
      ADD CONSTRAINT messages_room_id_fkey
      FOREIGN KEY (room_id) REFERENCES public.chat_rooms(id) ON DELETE RESTRICT;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS messages_room_created_at_idx
  ON public.messages (room_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.chat_room_members (
  room_id text NOT NULL REFERENCES public.chat_rooms(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, profile_id)
);

GRANT SELECT ON public.chat_rooms TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.chat_room_members TO anon, authenticated;

COMMIT;
