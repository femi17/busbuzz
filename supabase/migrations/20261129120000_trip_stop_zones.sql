-- ZONE-stage geofence notifications ("the bus is in your zone — get ready",
-- bus within ~300m), one per stop per trip. Sits between the APPROACH stage
-- (trip_stop_approaches, ~5 min away) and the ARRIVE stage
-- (trip_stop_triggers, bus actually at the stop). Written by gps-update with
-- the service role only — RLS on with no policies.
create table if not exists trip_stop_zones (
  id          uuid primary key default gen_random_uuid(),
  trip_id     uuid not null references trips(id) on delete cascade,
  stop_id     uuid not null references stops(id) on delete cascade,
  notified_at timestamptz not null default now(),
  unique (trip_id, stop_id)
);
alter table trip_stop_zones enable row level security;
