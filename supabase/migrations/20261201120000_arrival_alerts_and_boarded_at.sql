-- Buzz-until-acknowledged arrival alerts + a durable boarding time.
--
-- 1. attendance.boarded_at — the moment the driver marked the child BOARDED.
--    attendance is one row per (trip, student) and mark-attendance upserts
--    status/marked_at, so on a morning run the DROPPED_OFF-at-school tap
--    overwrote the boarding time and the On-Time award lost that pickup.
--    boarded_at is only written on BOARDED and survives later status changes.
--
-- 2. arrival_alerts — one row per (trip, student) on PICKUP runs. gps-update
--    opens it when the bus reaches the child's stop and re-sends the arrival
--    push every ~20s until it is resolved: parent taps "on the way" (ACK),
--    driver marks BOARDED / ABSENT, the bus leaves the stop (LEFT_STOP) or the
--    cap runs out (TIMEOUT). It is also the dispute record ("rang 6 times,
--    never acknowledged") and holds the arrival → boarded wait for gamification.

alter table attendance add column if not exists boarded_at timestamptz;

-- Backfill: rows still BOARDED keep their marked_at.
update attendance set boarded_at = marked_at
where status = 'BOARDED' and boarded_at is null;

-- Backfill: rows already overwritten to DROPPED_OFF — recover the boarding time
-- from the "X has boarded the bus" notification send-push logged at the time.
update attendance a set boarded_at = n.first_at
from (
  select (data->>'tripId')::uuid as trip_id,
         (data->>'studentId')::uuid as student_id,
         min(created_at) as first_at
  from notifications
  where data->>'type' = 'attendance' and data->>'status' = 'BOARDED'
    and data->>'tripId' ~* '^[0-9a-f-]{36}$' and data->>'studentId' ~* '^[0-9a-f-]{36}$'
  group by 1, 2
) n
where a.trip_id = n.trip_id and a.student_id = n.student_id
  and a.boarded_at is null and a.status = 'DROPPED_OFF';

create table if not exists arrival_alerts (
  id               uuid primary key default gen_random_uuid(),
  trip_id          uuid not null references trips(id) on delete cascade,
  stop_id          uuid not null references stops(id) on delete cascade,
  student_id       uuid not null references students(id) on delete cascade,
  -- Unguessable token carried in the push so the notification's
  -- "On the way" button can acknowledge without a session (service worker).
  ack_token        uuid not null default gen_random_uuid() unique,
  arrived_at       timestamptz not null default now(),
  last_rung_at     timestamptz not null default now(),
  ring_count       int not null default 1,
  acknowledged_at  timestamptz,
  acknowledged_by  uuid references profiles(id) on delete set null,
  ack_via          text check (ack_via in ('APP', 'NOTIFICATION')),
  resolved_at      timestamptz,
  resolved_reason  text check (resolved_reason in ('ACK', 'BOARDED', 'ABSENT', 'LEFT_STOP', 'TIMEOUT', 'TRIP_ENDED')),
  boarded_at       timestamptz,
  created_at       timestamptz not null default now(),
  unique (trip_id, student_id)
);

create index if not exists arrival_alerts_open_idx
  on arrival_alerts (trip_id) where resolved_at is null;
create index if not exists arrival_alerts_student_idx
  on arrival_alerts (student_id, arrived_at desc);

alter table arrival_alerts enable row level security;

-- Writes are service-role only (gps-update, ack-arrival, mark-attendance).
-- Reads: the child's parents, the school's admins, super admins.
drop policy if exists arrival_alerts_select_parent on arrival_alerts;
create policy arrival_alerts_select_parent on arrival_alerts for select
  to authenticated
  using (busbuzz_is_parent_of_student(student_id));

drop policy if exists arrival_alerts_select_admin on arrival_alerts;
create policy arrival_alerts_select_admin on arrival_alerts for select
  to authenticated
  using (
    busbuzz_auth_role() = 'SUPER_ADMIN'
    or (
      busbuzz_auth_role() = 'SCHOOL_ADMIN'
      and exists (
        select 1 from students s
        where s.id = arrival_alerts.student_id
          and s.school_id = busbuzz_auth_school_id()
      )
    )
  );

-- The ack token must never be readable from the client — only the push carries it.
revoke all on arrival_alerts from anon, authenticated;
grant select (id, trip_id, stop_id, student_id, arrived_at, last_rung_at, ring_count,
              acknowledged_at, ack_via, resolved_at, resolved_reason, boarded_at, created_at)
  on arrival_alerts to authenticated;
