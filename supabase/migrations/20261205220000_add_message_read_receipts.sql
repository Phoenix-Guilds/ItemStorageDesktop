BEGIN;

CREATE TABLE IF NOT EXISTS public.message_reads (
  message_id bigint NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, profile_id)
);

CREATE INDEX IF NOT EXISTS message_reads_profile_id_idx
  ON public.message_reads (profile_id);

GRANT SELECT, INSERT ON public.message_reads TO anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'message_reads'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.message_reads;
  END IF;
END
$$;

COMMIT;
