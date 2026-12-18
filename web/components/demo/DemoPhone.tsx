'use client';

import type { ReactNode } from 'react';
import { BellRing, Check, MapPin, School, UserX } from 'lucide-react';
import type { DemoPlan } from '@/lib/demo/plan';
import type { View } from '@/lib/demo/timeline';

export type Push = { id: number; title: string; body: string; time: string; alarm?: boolean };
export type FeedLine = { id: number; time: string; text: string };

export type PhoneState = {
  pushes: Push[];
  feed: FeedLine[];
  marks: Record<string, 'BOARDED' | 'ABSENT'>;
  /** −1 en route, 0..n-1 at a stop, n at school. */
  atStop: number;
  /** Next stop index while en route. */
  nextStop: number;
  clock: string;
  /** Sim seconds until the bus reaches your child's stop; null once past it. */
  etaSec: number | null;
  yourBoarded: boolean;
  atSchool: boolean;
  alarmAcked: boolean;
};

const TABS: Array<{ id: View; label: string }> = [
  { id: 'parent', label: 'Parent' },
  { id: 'driver', label: 'Driver' },
  { id: 'admin', label: 'School office' },
];

export function DemoPhone({
  plan,
  state,
  view,
  onView,
  onAck,
}: {
  plan: DemoPlan;
  state: PhoneState;
  view: View;
  onView: (v: View) => void;
  onAck: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div role="tablist" aria-label="Whose screen" className="grid grid-cols-3 gap-1 rounded-[14px] border border-white/10 bg-night/92 p-1 backdrop-blur-xl">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={view === t.id}
            onClick={() => onView(t.id)}
            className={`rounded-[10px] px-2 py-2 text-[12.5px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-amber ${
              view === t.id ? 'bg-amber text-night' : 'text-white/60 hover:text-white'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Phone chrome on large screens; a plain card on small ones. */}
      <div className="lg:rounded-[38px] lg:bg-[#05070C] lg:p-[9px] lg:shadow-[0_30px_80px_-20px_rgba(0,0,0,0.8),0_0_0_1px_rgba(255,255,255,0.08)]">
        <div className="relative overflow-hidden rounded-[20px] lg:rounded-[30px] h-[430px] lg:h-[560px]">
          {view === 'parent' && <ParentScreen plan={plan} s={state} onAck={onAck} />}
          {view === 'driver' && <DriverScreen plan={plan} s={state} />}
          {view === 'admin' && <AdminScreen plan={plan} s={state} />}
        </div>
      </div>
    </div>
  );
}

// ── Parent ──────────────────────────────────────────────────────────────────
export function ParentScreen({
  plan,
  s,
  onAck,
  map,
}: {
  plan: DemoPlan;
  s: PhoneState;
  onAck: () => void;
  /** Live map under the ETA (the "be the parent" phone). */
  map?: ReactNode;
}) {
  const yourStop = plan.stops.find((st) => st.kids.some((k) => k.yours));
  const child = yourStop?.kids.find((k) => k.yours)?.name.split(' ')[0] ?? 'Your child';
  let big: string;
  let small: string;
  if (s.atSchool) {
    big = 'At school';
    small = `Arrived ${s.clock}`;
  } else if (s.yourBoarded) {
    big = 'On board';
    small = `Heading to ${plan.school.name}`;
  } else if (s.etaSec != null && s.etaSec <= 20) {
    big = 'Here';
    small = `At ${yourStop?.name ?? 'your stop'}`;
  } else if (s.etaSec != null) {
    big = `${Math.max(1, Math.round(s.etaSec / 60))} min`;
    small = `to ${yourStop?.name ?? 'your stop'}`;
  } else {
    big = '—';
    small = '';
  }
  const alarm = s.pushes.find((p) => p.alarm);

  return (
    <div className="flex h-full flex-col bg-[#F4F5F8] text-ink">
      <div className="bg-navy px-5 pb-5 pt-6 text-white">
        <p className="font-mono text-[10.5px] uppercase tracking-[0.18em] text-white/50">{child}&apos;s bus · {s.clock}</p>
        <p className="board-figure mt-2 text-[44px] leading-none text-amber" aria-live="polite">{big}</p>
        <p className="mt-1.5 text-[13px] text-white/70">{small}</p>
      </div>

      {map && <div className="relative h-[36dvh] shrink-0">{map}</div>}

      {alarm && !s.alarmAcked && !s.yourBoarded && (
        <div className="relative z-10 mx-3 -mt-3 rounded-2xl bg-amber p-3.5 text-night shadow-lg demo-ring">
          <div className="flex items-center gap-2">
            <BellRing size={18} className="demo-shake" aria-hidden />
            <p className="text-[14px] font-bold">{alarm.title}</p>
          </div>
          <p className="mt-1 text-[12.5px] leading-snug">{alarm.body}</p>
          <button
            onClick={onAck}
            className="mt-2.5 w-full rounded-xl bg-night py-2.5 text-[13px] font-bold text-white focus-visible:outline-2 focus-visible:outline-navy"
          >
            On my way
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto px-3 py-3">
        <p className="px-1 pb-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-sub">Alerts</p>
        {s.pushes.length === 0 && <p className="px-1 text-[13px] text-sub">Alerts appear here as the bus moves.</p>}
        <ul className="flex flex-col gap-2">
          {s.pushes.map((p) => (
            <li key={p.id} className="demo-pop rounded-2xl bg-white p-3 shadow-[var(--shadow-card)]">
              <div className="flex items-baseline justify-between gap-2">
                <p className="text-[13.5px] font-semibold leading-snug">{p.title}</p>
                <span className="board-figure shrink-0 text-[10.5px] text-sub">{p.time}</span>
              </div>
              <p className="mt-0.5 text-[12.5px] leading-snug text-sub">{p.body}</p>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ── Driver ──────────────────────────────────────────────────────────────────
function DriverScreen({ plan, s }: { plan: DemoPlan; s: PhoneState }) {
  const n = plan.stops.length;
  const total = plan.stops.flatMap((st) => st.kids).filter((k) => !k.absent).length;
  const boarded = Object.values(s.marks).filter((m) => m === 'BOARDED').length;

  if (s.atSchool) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-black px-6 text-center text-white">
        <School size={44} className="text-amber" aria-hidden />
        <p className="font-heading text-[26px] font-extrabold leading-tight">At school</p>
        <p className="board-figure text-[40px] text-amber">{boarded}/{total}</p>
        <p className="text-[14px] text-white/70">All children accounted for</p>
        <div className="mt-2 w-full rounded-2xl bg-amber py-4 text-[18px] font-extrabold text-black">END RUN</div>
      </div>
    );
  }

  if (s.atStop < 0) {
    const next = plan.stops[s.nextStop];
    return (
      <div className="flex h-full flex-col justify-between bg-black px-5 py-6 text-white">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-white/50">Driving · next stop</p>
          <p className="mt-3 font-heading text-[30px] font-extrabold leading-[1.05]">
            {next ? next.name : plan.school.name}
          </p>
          {next?.area && <p className="mt-1 text-[15px] text-white/60">{next.area}</p>}
        </div>
        <div className="rounded-2xl border-2 border-white/15 p-4">
          <p className="text-[13px] text-white/60">On board</p>
          <p className="board-figure text-[44px] leading-none text-amber">{boarded}/{total}</p>
        </div>
        <p className="text-center text-[12px] text-white/40">Location sent every 10 s · screen stays on</p>
      </div>
    );
  }

  const stop = plan.stops[s.atStop];
  return (
    <div className="flex h-full flex-col bg-black px-4 py-5 text-white">
      <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-amber">Stop {s.atStop + 1} of {n}</p>
      <p className="mt-1.5 font-heading text-[24px] font-extrabold leading-tight">{stop?.name}</p>
      <ul className="mt-4 flex flex-col gap-3">
        {stop?.kids.map((k) => {
          const m = s.marks[k.name];
          return (
            <li key={k.name} className="rounded-2xl border-2 border-white/15 p-3">
              <p className="text-[17px] font-bold">{k.name}</p>
              <div className="mt-2.5 grid grid-cols-2 gap-2">
                <div
                  className={`flex items-center justify-center gap-1.5 rounded-xl py-3.5 text-[15px] font-extrabold transition-colors ${
                    m === 'BOARDED' ? 'bg-green text-white demo-tap' : 'bg-white/10 text-white/70'
                  }`}
                >
                  {m === 'BOARDED' && <Check size={17} aria-hidden />} BOARDED
                </div>
                <div
                  className={`flex items-center justify-center gap-1.5 rounded-xl py-3.5 text-[15px] font-extrabold transition-colors ${
                    m === 'ABSENT' ? 'bg-red text-white demo-tap' : 'bg-white/10 text-white/70'
                  }`}
                >
                  {m === 'ABSENT' && <UserX size={17} aria-hidden />} ABSENT
                </div>
              </div>
              {k.absent && <p className="mt-2 text-[12px] text-white/50">Parent reported absent last night</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ── School office ───────────────────────────────────────────────────────────
function AdminScreen({ plan, s }: { plan: DemoPlan; s: PhoneState }) {
  const kids = plan.stops.flatMap((st) => st.kids);
  const total = kids.filter((k) => !k.absent).length;
  const boarded = Object.values(s.marks).filter((m) => m === 'BOARDED').length;
  const absent = Object.values(s.marks).filter((m) => m === 'ABSENT').length;
  const done = s.atSchool ? plan.stops.length : s.atStop >= 0 ? s.atStop : s.nextStop;

  return (
    <div className="flex h-full flex-col bg-canvas text-ink">
      <div className="border-b border-rule bg-surface px-4 pb-3 pt-5">
        <p className="font-mono text-[10.5px] uppercase tracking-[0.16em] text-sub">{plan.school.name}</p>
        <p className="mt-1 font-heading text-[19px] font-bold">Bus 1 · Morning run</p>
        <div className="mt-3 grid grid-cols-3 gap-2">
          <Stat label="On board" value={`${boarded}/${total}`} />
          <Stat label="Stops" value={`${Math.min(done, plan.stops.length)}/${plan.stops.length}`} />
          <Stat label="Absent" value={String(absent)} />
        </div>
      </div>
      <div className="flex-1 overflow-y-auto px-4 py-3">
        <p className="pb-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-sub">Live log</p>
        <ul className="flex flex-col">
          {s.feed.map((f) => (
            <li key={f.id} className="demo-pop flex gap-3 border-b border-rule py-2 last:border-0">
              <span className="board-figure w-[58px] shrink-0 pt-px text-[11px] text-sub">{f.time}</span>
              <span className="text-[13px] leading-snug">{f.text}</span>
            </li>
          ))}
        </ul>
        <p className="mt-4 flex items-center gap-1.5 text-[12px] text-sub">
          <MapPin size={13} aria-hidden /> The same view on your office computer, for every bus.
        </p>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-canvas px-2.5 py-2">
      <p className="board-figure text-[20px] leading-none">{value}</p>
      <p className="mt-1 text-[10.5px] text-sub">{label}</p>
    </div>
  );
}
