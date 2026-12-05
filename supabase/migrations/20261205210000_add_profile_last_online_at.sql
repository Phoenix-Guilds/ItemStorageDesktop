ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS last_online_at timestamptz;
