'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronUp, PanelRightClose, PanelRightOpen, Plus } from 'lucide-react';
import { createClient } from '@/lib/supabase';
import { fetchDashboardData, type DashboardData } from '@/lib/dashboard-data';
import { BentoLiveMap, type BusFocus } from './BentoLiveMap';
import { TodaysTripsCard } from './TodaysTripsCard';
import { TripActivityChart } from './TripActivityChart';
import { AttendanceDonut } from './AttendanceDonut';
import { RoutesCard } from './RoutesCard';
import { NotificationBell } from './NotificationBell';
import { CountUp } from './CountUp';

// Refresh cadence for the panels — matches the sidebar Live card's polling
// model (no Postgres change-stream is enabled on these tables). Bus positions
// themselves are live over Realtime inside BentoLiveMap.
const REFRESH_MS = 15_000;

type Tab = 'trips' | 'insights';

// Camera padding so a focused bus lands in the visible part of the map,
// not under a panel. Desktop only; on phones the panels collapse.
const DESKTOP_PADDING = { top: 40, right: 420, bottom: 40, left: 40 };
const MOBILE_PADDING = { top: 140, right: 20, bottom: 80, left: 20 };

function Figure({ label, value, sub }: { label: string; value: number | string; sub?: string }) {
  return (
    <div className="min-w-0 px-3 py-2.5 first:pl-0 lg:first:pl-3">
      <p className="font-mono text-[9px] font-semibold uppercase tracking-[0.16em] text-white/50 truncate">{label}</p>
      <p className="board-figure text-[22px] lg:text-[26px] font-semibold leading-none text-amber mt-1.5">
        {typeof value === 'number' ? <CountUp value={value} duration={800} /> : value}
      </p>
      {sub && <p className="text-[10px] text-white/45 mt-1 truncate">{sub}</p>}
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
  // Clicking a live trip in Today's Trips focuses that bus on the map.
  const [focus, setFocus] = useState<BusFocus>(null);
  const [tab, setTab] = useState<Tab>('trips');
  const [panelOpen, setPanelOpen] = useState(true);
  const [isDesktop, setIsDesktop] = useState(true);
  const inFlight = useRef(false);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const sync = (first = false) => {
      setIsDesktop(mq.matches);
      // Phones start with the sheet folded so the map is the first thing seen.
      if (first && !mq.matches) setPanelOpen(false);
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
        // Transient network/RLS hiccup — keep the last good values, try again next tick.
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

  // Memoised so the map only re-pads when the layout actually changes.
  const padding = useMemo(
    () => (isDesktop ? { ...DESKTOP_PADDING, right: panelOpen ? DESKTOP_PADDING.right : 40 } : MOBILE_PADDING),
    [isDesktop, panelOpen],
  );
  const activeTrips = data.trips.filter((t) => t.status === 'ACTIVE').length;

  const focusBus = (busId: string) => {
    setFocus((prev) => ({ busId, n: (prev?.n ?? 0) + 1 }));
    if (!isDesktop) setPanelOpen(false); // reveal the map on phones
  };

  return (
    // Full-bleed: cancel <main>'s padding and fill the viewport under the mobile top bar.
    <div className="relative -mx-4 -mb-4 -mt-[14px] h-[calc(100dvh-56px)] lg:-m-6 lg:h-dvh overflow-hidden bg-canvas">
      <BentoLiveMap
        schoolLat={schoolLat}
        schoolLng={schoolLng}
        schoolAddress={schoolAddress}
        focus={focus}
        padding={padding}
      />

      {/* ── Destination board: who/when + the day's figures ─────────────── */}
      <section
        aria-label="Today at a glance"
        className="absolute z-20 top-3 left-3 right-3 lg:top-5 lg:left-5 lg:right-auto lg:w-[440px] rounded-[16px] bg-night text-white shadow-[0_12px_32px_-12px_rgba(12,30,61,0.55)] ring-1 ring-white/[0.06]"
      >
        <div className="flex items-start justify-between gap-3 px-4 pt-3.5 lg:px-5 lg:pt-4">
          <div className="min-w-0">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-amber/80 truncate">
              {dateLabel}
            </p>
            <h1 className="font-heading font-bold text-[18px] lg:text-[22px] tracking-tight mt-0.5 truncate">
              {greeting}
            </h1>
          </div>
          <div className="shrink-0 flex items-center gap-1.5 [&_button]:text-white/80">
            <NotificationBell />
          </div>
        </div>

        <div className="grid grid-cols-4 divide-x divide-white/10 mx-4 lg:mx-2 mt-2 border-t border-white/10">
          <Figure
            label="Buses"
            value={data.busesCount}
            sub={activeTrips > 0 ? `${activeTrips} on the road` : 'none on the road'}
          />
          <Figure label="Students" value={data.studentsCount} sub={`${data.routesCount} routes`} />
          <Figure label="Trips" value={data.totalTripsToday} sub="today" />
          <Figure
            label="On time"
            value={data.onTimePercentage !== null ? `${data.onTimePercentage}%` : '--'}
            sub="30 days"
          />
        </div>

        <div className="hidden sm:flex items-center gap-2 px-4 pb-3.5 pt-1 lg:px-5 lg:pb-4">
          <Link
            href="/dashboard/routes/new"
            className="inline-flex items-center gap-1.5 bg-amber text-navy rounded-[var(--radius-btn)] px-3.5 py-2 text-[13px] font-semibold hover:brightness-110 transition-all duration-150 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber"
          >
            <Plus size={14} strokeWidth={2.5} /> New route
          </Link>
          <Link
            href="/dashboard/students/new"
            className="inline-flex items-center gap-1.5 border border-white/20 text-white rounded-[var(--radius-btn)] px-3.5 py-2 text-[13px] font-medium hover:bg-white/10 transition-all duration-150 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber"
          >
            <Plus size={14} strokeWidth={2.5} /> Add student
          </Link>
        </div>
      </section>

      {/* ── Trips / insights panel: right column on desktop, bottom sheet on phones ── */}
      <aside
        aria-label="Trips and insights"
        className={`absolute z-20 flex flex-col bg-surface shadow-[var(--shadow-float)] ring-1 ring-rule/60 overflow-hidden
          inset-x-0 bottom-0 rounded-t-[18px] ${panelOpen ? 'max-h-[58%]' : ''}
          lg:inset-x-auto lg:right-5 lg:top-5 lg:bottom-5 lg:w-[380px] lg:max-h-none lg:rounded-[var(--radius-card)]
          ${panelOpen ? '' : 'lg:hidden'}`}
      >
        <div className="shrink-0 flex items-center gap-1 px-3 pt-2.5 pb-2 border-b border-rule">
          <div role="tablist" aria-label="Panel" className="flex items-center gap-1 bg-canvas rounded-[var(--radius-btn)] p-1">
            {(['trips', 'insights'] as Tab[]).map((t) => (
              <button
                key={t}
                role="tab"
                type="button"
                aria-selected={tab === t}
                onClick={() => {
                  setTab(t);
                  setPanelOpen(true);
                }}
                className={`px-3 py-1.5 rounded-[8px] text-[12px] font-semibold transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-ink ${
                  tab === t ? 'bg-surface text-ink shadow-sm' : 'text-sub hover:text-ink'
                }`}
              >
                {t === 'trips' ? `Today's trips${activeTrips ? ` · ${activeTrips} live` : ''}` : 'Insights'}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setPanelOpen((o) => !o)}
            className="ml-auto grid place-items-center w-8 h-8 rounded-full text-sub hover:text-ink hover:bg-canvas focus-visible:outline-2 focus-visible:outline-ink"
            aria-label={panelOpen ? 'Hide panel' : 'Show panel'}
            aria-expanded={panelOpen}
          >
            <span className="lg:hidden">{panelOpen ? <ChevronDown size={18} /> : <ChevronUp size={18} />}</span>
            <span className="hidden lg:inline"><PanelRightClose size={17} /></span>
          </button>
        </div>

        {panelOpen && (
          <div className="flex-1 min-h-0 overflow-y-auto">
            {tab === 'trips' ? (
              <div className="h-full min-h-[260px]">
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
        )}
      </aside>

      {/* Desktop: bring the panel back */}
      {!panelOpen && (
        <button
          type="button"
          onClick={() => setPanelOpen(true)}
          className="hidden lg:inline-flex absolute z-20 top-5 right-5 items-center gap-2 bg-surface text-ink rounded-[var(--radius-btn)] px-3.5 py-2.5 text-[13px] font-semibold shadow-[var(--shadow-float)] ring-1 ring-rule/60 hover:bg-canvas focus-visible:outline-2 focus-visible:outline-ink"
        >
          <PanelRightOpen size={16} /> Trips &amp; insights
          {activeTrips > 0 && (
            <span className="board-figure text-[11px] bg-green-bg text-green rounded-full px-2 py-0.5">{activeTrips} live</span>
          )}
        </button>
      )}
    </div>
  );
}
