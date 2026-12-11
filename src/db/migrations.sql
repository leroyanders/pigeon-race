-- Append-only event log (DECISIONS §1). Idempotent: safe to run on every startup.
create table if not exists events (
  id          bigserial   primary key,
  dedup_key   text        not null unique,       -- dedupKey() from src/protocol.ts (DECISIONS §2)
  type        text        not null,
  race_id     text,                              -- set for `race` events only; arrival race_id is not trusted (§4)
  payload     jsonb       not null,
  received_at timestamptz not null default now()
);

-- loadRaceInput reads all timer events and all ring replacements by type.
create index if not exists events_type_idx on events (type);
-- The race itself is found by its dedup key (unique index); this one helps ad-hoc queries per race.
create index if not exists events_race_id_idx on events (race_id) where race_id is not null;
