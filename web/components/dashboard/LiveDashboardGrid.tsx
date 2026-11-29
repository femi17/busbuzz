'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { BarChart3, Bus, ListChecks, MapPin, Menu, Plus, RotateCcw, X } from 'lucide-react';
import { createClient } from '@/lib/supabase';
import { fetchDashboardData, type DashboardData } from '@/lib/dashboard-data';
import { BentoLiveMap, type BusFocus, type FleetStatus } from './BentoLiveMap';
import { TodaysTripsCard } from './TodaysTripsCard';
import { TripActivityChart } from './TripActivityChart';
import { AttendanceDonut } from './AttendanceDonut';
import { RoutesCard } from './RoutesCard';
import { NotificationBell } from './NotificationBell';
import { openNav } from './DashboardShell';

/**
 * School-admin home: the whole screen is the live map (like Loota's play
 * page). A HUD floats on it: the top bar (menu, fleet status, add, alerts),
 * the day's figures as chips on the left, tools on the right that open the
 * Trips / Insights cards. Panels refresh on a poll; bus positions are live
 * over Realtime inside BentoLiveMap.
 */
const REFRESH_MS = 15_000;

type Panel = 'trips' | 'insights' | null;

// HUD pieces (one look everywhere, as in Loota: dark rounded pills on the map).
const hudShadow = 'shadow-[0_6px_18px_-6px_rgba(12,30,61,0.55)]';
const tool = `pointer-events-auto relative flex size-11 shrink-0 items-center justify-center rounded-xl bg-night text-white ${hudShadow} hover:bg-[#13294f] transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber`;
const chip = `pointer-events-auto flex h-8 items-center gap-1.5 rounded-lg bg-night px-2.5 text-xs font-semibold text-white ${hudShadow}`;
const badge = 'absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11px] font-bold leading-none';

function relativeTime(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}

function Figure({ label, value, title }: { label: string; value: ReactNode; title?: string }) {
  return (
    <div className={chip} title={title}>
      <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-white/55">{label}</span>
      <span className="board-figure text-[14px] text-amber">{value}</span>
    </div>
  );
}

export function LiveDashboardGrid({
  initial,
  schoolLat,
  schoolLng,
  schoolAddress,
  greeting,
  dateLabel,
}: {
  initial: DashboardData;
  schoolLat: number | null;
  schoolLng: number | null;
  schoolAddress: string | null;
  greeting: string;
  dateLabel: string;
}) {
  const [data, setData] = useState<DashboardData>(initial);
  const [focus, setFocus] = useState<BusFocus>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [isDesktop, setIsDesktop] = useState(true);
  const [fleet, setFleet] = useState<FleetStatus | null>(null);
  const [, setTick] = useState(0);
  const inFlight = useRef(false);

  // Desktop opens on Today's trips; phones start on the bare map.
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const sync = (first = false) => {
      setIsDesktop(mq.matches);
      if (first && mq.matches) setPanel('trips');
    };
    sync(true);
    const onChange = () => sync();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const supabase = createClient();
    async function refresh() {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        const next = await fetchDashboardData(supabase);
        if (!cancelled) setData(next);
      } catch {
        // Transient network/RLS hiccup — keep the last good values.
      } finally {
        inFlight.current = false;
      }
    }
    refresh();
    const interval = setInterval(refresh, REFRESH_MS);
    const onVisible = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  // "4s ago" in the top bar.
  useEffect(() => {
    if (!fleet?.lastFix) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [fleet?.lastFix]);

  // Camera padding keeps a followed bus clear of the HUD.
  const padding = useMemo(() => {
    if (isDesktop) return { top: 120, right: panel ? 460 : 80, bottom: 30, left: 30 };
    return { top: 130, right: 64, bottom: panel ? 380 : 30, left: 16 };
  }, [isDesktop, panel]);

  const activeTrips = data.trips.filter((t) => t.status === 'ACTIVE').length;
  const toggle = (p: Exclude<Panel, null>) => setPanel((cur) => (cur === p ? null : p));
  const focusBus = (busId: string) => {
    setFocus((prev) => ({ busId, n: (prev?.n ?? 0) + 1 }));
    if (!isDesktop) setPanel(null); // show the map on phones
  };

  return (
    <div className="relative h-dvh w-full overflow-hidden bg-canvas">
      <BentoLiveMap
        schoolLat={schoolLat}
        schoolLng={schoolLng}
        schoolAddress={schoolAddress}
        focus={focus}
        padding={padding}
        onStatus={setFleet}
      />

      <div
        className="pointer-events-none absolute inset-x-2 top-2 z-20 flex flex-col gap-2 sm:inset-x-3 sm:top-3"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        {/* ── Top bar: menu, fleet status, add, alerts ── */}
        <div className="flex items-center justify-between gap-1.5">
          <button
            type="button"
            onClick={openNav}
            aria-label="Open menu"
            title="Menu"
            className={`${tool} w-auto gap-2 pl-3 pr-3.5`}
          >
            <Menu size={18} strokeWidth={2.2} />
            <span className="hidden sm:inline font-mono font-semibold tracking-tight text-[15px]">
              Bus<span className="text-amber">Buzz</span>
            </span>
          </button>

          <div className="flex min-w-0 flex-1 justify-center">
            <div
              className={`pointer-events-auto flex h-11 min-w-0 items-center gap-2 rounded-xl bg-night pl-3.5 pr-1.5 text-white ${hudShadow}`}
              aria-live="polite"
            >
              <span
                className={`size-2 shrink-0 rounded-full ${fleet && fleet.busCount > 0 ? 'bg-green animate-pulse-dot' : 'bg-white/30'}`}
                aria-hidden
              />
              <span className="truncate text-[13px] font-semibold">
                {!fleet || fleet.loading
                  ? 'Finding buses…'
                  : fleet.busCount === 0
                    ? 'No buses on the road'
                    : `${fleet.busCount} ${fleet.busCount === 1 ? 'bus' : 'buses'} on the road`}
              </span>
              {fleet?.lastFix && (
                <span className="board-figure hidden shrink-0 text-[11px] text-white/55 sm:inline">
                  · {relativeTime(fleet.lastFix)}
                </span>
              )}
              <button
                type="button"
                onClick={() => fleet?.refresh()}
                aria-label="Refresh buses"
                title="Refresh buses"
                className="grid size-8 shrink-0 place-items-center rounded-lg text-white/70 hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-amber"
              >
                <RotateCcw size={14} />
              </button>
            </div>
          </div>

          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button type="button" className={`${tool} bg-amber text-navy hover:bg-amber hover:brightness-110`} aria-label="Add" title="Add">
                <Plus size={20} strokeWidth={2.5} />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={6}
                className="z-50 min-w-[170px] rounded-[var(--radius-btn)] border border-rule bg-surface py-1 shadow-[var(--shadow-float)] outline-none"
              >
                {[
                  { href: '/dashboard/routes/new', label: 'New route' },
                  { href: '/dashboard/students/new', label: 'Add student' },
                  { href: '/dashboard/buses', label: 'Add bus' },
                ].map((i) => (
                  <DropdownMenu.Item key={i.href} asChild>
                    <Link
                      href={i.href}
                      className="mx-1 flex cursor-pointer items-center rounded-sm px-3 py-2 text-[13px] font-medium text-ink outline-none hover:bg-canvas focus:bg-canvas"
                    >
                      {i.label}
                    </Link>
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>

          <div className={`${tool} [&_button]:!text-white/85 [&_button:hover]:!text-white`}>
            <NotificationBell />
          </div>
        </div>

        <div className="flex items-start gap-2">
          {/* ── Left: the day at a glance, as chips ── */}
          <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
            <div className={`${chip} max-w-full`}>
              <span className="truncate">{greeting}</span>
              <span className="hidden truncate font-normal text-white/55 sm:inline">· {dateLabel}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Figure
                label="Buses"
                value={activeTrips > 0 ? `${activeTrips}/${data.busesCount}` : data.busesCount}
                title={`${data.busesCount} buses, ${activeTrips} on a run now`}
              />
              <Figure label="Students" value={data.studentsCount} title={`across ${data.routesCount} routes`} />
              <Figure label="Trips today" value={data.totalTripsToday} />
              <Figure
                label="On time"
                value={data.onTimePercentage !== null ? `${data.onTimePercentage}%` : '--'}
                title="last 30 days"
              />
            </div>
          </div>

          {/* ── Right: tools ── */}
          <div className="flex shrink-0 flex-col gap-2">
            <button
              type="button"
              onClick={() => toggle('trips')}
              aria-pressed={panel === 'trips'}
              aria-label="Today's trips"
              title="Today's trips"
              className={`${tool} ${panel === 'trips' ? 'ring-2 ring-amber' : ''}`}
            >
              <ListChecks size={19} />
              {activeTrips > 0 && <span className={`${badge} bg-green text-white`}>{activeTrips}</span>}
            </button>
            <button
              type="button"
              onClick={() => toggle('insights')}
              aria-pressed={panel === 'insights'}
              aria-label="Insights"
              title="Insights: trip activity, attendance, routes"
              className={`${tool} ${panel === 'insights' ? 'ring-2 ring-amber' : ''}`}
            >
              <BarChart3 size={19} />
            </button>
            <Link href="/dashboard/live" aria-label="Live map with bus list" title="Live map with bus list" className={tool}>
              <MapPin size={19} />
            </Link>
            <Link href="/dashboard/buses" aria-label="Buses" title="Buses" className={tool}>
              <Bus size={19} />
            </Link>
          </div>
        </div>
      </div>

      {/* ── The open card: beside the tools on desktop, a sheet on phones ── */}
      {panel && (
        <aside
          aria-label={panel === 'trips' ? "Today's trips" : 'Insights'}
          className="absolute z-20 flex flex-col overflow-hidden rounded-2xl bg-surface shadow-[var(--shadow-float)] ring-1 ring-rule/60
            inset-x-2 bottom-2 max-h-[60%]
            lg:inset-x-auto lg:bottom-3 lg:right-[68px] lg:top-[64px] lg:max-h-none lg:w-[370px]"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-rule py-2 pl-5 pr-2">
            <span className="text-[14px] font-semibold text-ink">
              {panel === 'trips' ? "Today's trips" : 'Insights'}
            </span>
            <button
              type="button"
              onClick={() => setPanel(null)}
              aria-label="Close"
              className="grid size-8 place-items-center rounded-full text-sub hover:bg-canvas hover:text-ink focus-visible:outline-2 focus-visible:outline-ink"
            >
              <X size={17} />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {panel === 'trips' ? (
              <div className="h-full min-h-[240px]">
                <TodaysTripsCard bare trips={data.trips} onFocusBus={focusBus} />
              </div>
            ) : (
              <div className="divide-y divide-rule">
                <TripActivityChart bare data={data.weeklyChartData} weekTotal={data.weekTotal} />
                <AttendanceDonut bare boarded={data.boardedCount} absent={data.absentCount} />
                <RoutesCard bare routes={data.routeItems} />
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
