-- Per-kind SMM provider overrides for api_configs (views/likes/shares/followers/comments).
-- Each service kind can have its own SMM provider (url+key) stored in the
-- `providers` JSONB map keyed by service kind. The dispatcher picks the provider
-- for an order based on the order's kind, falling back to the main url/key.

alter table public.api_configs add column if not exists providers jsonb not null default '{}'::jsonb;
