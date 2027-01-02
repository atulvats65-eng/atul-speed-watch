-- ATUL Speed Watch — extra_providers column add karein
-- Isse multiple providers save honge database mein
alter table public.api_configs add column if not exists extra_providers jsonb not null default '[]'::jsonb;