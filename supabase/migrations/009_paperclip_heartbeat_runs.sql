-- One row per Paperclip heartbeat run we accepted. The primary key is the claim: a second
-- delivery of the same run id fails the insert, so it can't run the brain or post twice.
-- Only the service role touches it (RLS on, no policies).
create table if not exists paperclip_heartbeat_runs (
  run_id text primary key,
  agent_id text not null,
  task_id text,
  status text not null default 'running' check (status in ('running', 'done', 'failed')),
  error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);

alter table paperclip_heartbeat_runs enable row level security;

-- New Supabase projects don't grant tables to the API roles automatically.
grant select, insert, update on paperclip_heartbeat_runs to service_role;
