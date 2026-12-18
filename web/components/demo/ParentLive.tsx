'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import 'maplibre-gl/dist/maplibre-gl.css';
import Link from 'next/link';
import { track } from '@vercel/analytics';
import { Bus, Loader2, Smartphone, Volume2 } from 'lucide-react';
import type { DemoPlan } from '@/lib/demo/plan';
import { buildTimeline, clockLabel, type Timeline } from '@/lib/demo/timeline';
import { cleanChildName, joinPair, newPairCode, type PairLink, type PairMsg } from '@/lib/demo/pair';
import { chime, clearAlarmNotification, enableNotifications, keepAwake, notify, ringOnce, unlockAudio } from '@/lib/demo/alerts';
import { salesWhatsAppHref, WhatsAppIcon } from '@/components/SalesWhatsApp';
import { OSM_STYLE, collapseAttribution } from '@/lib/osm';
import { BUS_SVG } from '@/lib/bus-marker';
import { along, bearingDeg } from '@/lib/road-path';
import { ParentScreen, type PhoneState } from './DemoPhone';

type Stage = 'nocode' | 'connecting' | 'lost' | 'setup' | 'starting' | 'live' | 'idle';

const EMPTY: PhoneState = {
  pushes: [],
  feed: [],
  marks: {},
  atStop: 0,
  nextStop: 1,
  clock: '6:40 AM',
  etaSec: null,
  yourBoarded: false,
  atSchool: false,
  alarmAcked: false,
};

/**
 * The phone half of "be the parent". Follows the laptop's run over a throwaway
 * Realtime channel and plays the parent's alerts for real: sound, vibration,
 * and (on Android) system notifications. See lib/demo/pair.ts.
 */
export function ParentLive({ code }: { code: string }) {
  const [stage, setStage] = useState<Stage>(code ? 'connecting' : 'nocode');
  const [plan, setPlan] = useState<DemoPlan | null>(null);
  const [child, setChild] = useState('');
  const [phone, setPhone] = useState<PhoneState>(EMPTY);
  const [done, setDone] = useState(false);
  const [slow, setSlow] = useState(false);

  const link = useRef<PairLink | null>(null);
  const pid = useRef('');
  const stageRef = useRef(stage);
  const planRef = useRef<DemoPlan | null>(null);
  const tlRef = useRef<Timeline | null>(null);
  const runRef = useRef(-1);
  const wallRef = useRef(0);
  const pausedRef = useRef(false);
  const speedRef = useRef(1);
  const evIdx = useRef(0);
  const ringing = useRef(false);
  const ackedRef = useRef(false);
  const boardedRef = useRef(false);
  const doneRef = useRef(false);
  const pushId = useRef(0);

  useEffect(() => {
    stageRef.current = stage;
  }, [stage]);
  const tl = useMemo(() => (plan ? buildTimeline(plan) : null), [plan]);

  const stopRinging = useCallback(() => {
    ringing.current = false;
    clearAlarmNotification();
  }, []);

  const startRun = useCallback((p: DemoPlan, run: number) => {
    planRef.current = p;
    tlRef.current = buildTimeline(p);
    runRef.current = run;
    wallRef.current = 0;
    evIdx.current = 0;
    ackedRef.current = false;
    boardedRef.current = false;
    doneRef.current = false;
    ringing.current = false;
    setPlan(p);
    setPhone(EMPTY);
    setDone(false);
    setStage('live');
  }, []);

  // ── Channel ───────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!code) return;
    pid.current = newPairCode();
    const onMsg = (m: PairMsg) => {
      if (m.t === 'plan') {
        if (m.start) {
          if (stageRef.current === 'starting' || stageRef.current === 'live' || stageRef.current === 'idle') startRun(m.plan, m.run);
        } else if (!planRef.current || stageRef.current === 'connecting' || stageRef.current === 'lost') {
          planRef.current = m.plan;
          setPlan(m.plan);
          setStage('setup');
        }
      } else if (m.t === 'state') {
        if (m.run !== runRef.current) return;
        pausedRef.current = m.paused;
        speedRef.current = m.speed;
        if (Math.abs(m.wall - wallRef.current) > 1200) {
          if (m.wall > wallRef.current) stopRinging(); // the laptop moved on without "On my way"
          wallRef.current = m.wall;
        }
      } else if (m.t === 'ack' && m.from === 'laptop' && m.run === runRef.current) {
        ackedRef.current = true;
        stopRinging();
        setPhone((p) => ({ ...p, alarmAcked: true }));
      } else if (m.t === 'idle') {
        if (stageRef.current === 'live') setStage('idle');
        stopRinging();
      }
    };
    const l = joinPair(code, onMsg);
    link.current = l;

    const hello = setInterval(() => {
      if (!planRef.current) l.send({ t: 'hello', pid: pid.current });
    }, 2000);
    l.send({ t: 'hello', pid: pid.current });
    const ping = setInterval(() => l.send({ t: 'ping', pid: pid.current }), 4000);
    const lost = setTimeout(() => {
      if (!planRef.current) setStage('lost');
    }, 15000);
    track('demo_parent_joined');

    return () => {
      clearInterval(hello);
      clearInterval(ping);
      clearTimeout(lost);
      l.close();
      link.current = null;
    };
  }, [code, startRun, stopRinging]);

  // ── The parent's clock: follows the laptop, applies alerts as they fall due ─
  useEffect(() => {
    if (stage !== 'live') return;
    let last = performance.now();
    const tick = setInterval(() => {
      const now = performance.now();
      const dt = Math.min(1000, now - last);
      last = now;
      const tl = tlRef.current;
      const p = planRef.current;
      if (!tl || !p) return;
      // While the alarm rings the bus waits at the stop (the laptop holds too).
      if (!pausedRef.current && !ringing.current) wallRef.current = Math.min(tl.total, wallRef.current + dt * speedRef.current);

      const fresh: PhoneState['pushes'] = [];
      let boarded = false;
      let atSchool = false;
      while (!ringing.current && evIdx.current < tl.events.length && tl.events[evIdx.current].wall <= wallRef.current) {
        const ev = tl.events[evIdx.current++];
        if (ev.push) {
          fresh.unshift({ id: ++pushId.current, time: clockLabel(ev.sim), ...ev.push });
          if (ev.push.alarm) {
            if (!ackedRef.current && !boardedRef.current) {
              ringing.current = true;
              wallRef.current = ev.wall;
              ringOnce();
              notify(ev.push.title, ev.push.body, true);
            }
          } else {
            chime();
            notify(ev.push.title, ev.push.body);
          }
        }
        if (ev.mark && ev.mark.status === 'BOARDED') {
          const kid = p.stops[ev.mark.stop]?.kids.find((k) => k.name === ev.mark!.kid);
          if (kid?.yours) {
            boarded = true;
            boardedRef.current = true;
            stopRinging();
          }
        }
        if (ev.atStop != null && ev.atStop >= p.stops.length) atSchool = true;
      }

      const wall = wallRef.current;
      const sim = tl.simAt(wall);
      const arrival = tl.events.find((e) => e.push?.alarm)?.sim ?? null;
      setPhone((s) => ({
        ...s,
        pushes: fresh.length ? [...fresh, ...s.pushes] : s.pushes,
        yourBoarded: s.yourBoarded || boarded,
        atSchool: s.atSchool || atSchool,
        clock: clockLabel(sim),
        etaSec: arrival == null || s.yourBoarded || boarded ? null : Math.max(0, arrival - sim),
      }));

      if (wall >= tl.total && !doneRef.current) {
        doneRef.current = true;
        setDone(true);
        track('demo_parent_completed', { school: p.school.name });
      }
    }, 200);

    // The arrival alarm keeps ringing until "On my way" (or the child boards).
    const ring = setInterval(() => {
      if (ringing.current && !pausedRef.current) ringOnce();
    }, 2600);

    const wake = () => {
      if (document.visibilityState === 'visible') void keepAwake();
    };
    document.addEventListener('visibilitychange', wake);
    return () => {
      clearInterval(tick);
      clearInterval(ring);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [stage, stopRinging]);

  // ── Actions ───────────────────────────────────────────────────────────────
  const start = () => {
    unlockAudio();
    void keepAwake();
    void enableNotifications();
    const name = cleanChildName(child);
    setStage('starting');
    setSlow(false);
    link.current?.send({ t: 'ready', pid: pid.current, child: name });
    track('demo_parent_started', { school: plan?.school.name ?? '' });
    setTimeout(() => {
      if (stageRef.current === 'starting') setSlow(true);
    }, 8000);
  };

  const ack = () => {
    if (ackedRef.current) return;
    ackedRef.current = true;
    stopRinging();
    setPhone((p) => ({ ...p, alarmAcked: true }));
    link.current?.send({ t: 'ack', from: 'phone', run: runRef.current });
  };

  // ── Screens ───────────────────────────────────────────────────────────────
  if (stage === 'live' && plan) {
    return (
      <div className="relative flex h-[100dvh] flex-col bg-[#F4F5F8]">
        <div className="flex items-center justify-between gap-2 bg-night px-4 py-2 text-white">
          <span className="flex items-center gap-1.5 font-mono text-[12px] font-semibold">
            <Bus size={14} className="text-amber" aria-hidden />
            <span>
              Bus<span className="text-amber">Buzz</span>
            </span>
          </span>
          <span className="truncate font-mono text-[10.5px] uppercase tracking-[0.14em] text-white/50">Demo · {plan.school.name}</span>
        </div>
        <div className="min-h-0 flex-1">
          <ParentScreen plan={plan} s={phone} onAck={ack} map={tl && <PhoneMap plan={plan} tl={tl} wallRef={wallRef} />} />
        </div>
        {done && <PhoneEnd school={plan.school.name} />}
      </div>
    );
  }

  return (
    <div className="flex min-h-[100dvh] flex-col bg-night px-5 pb-10 pt-6 text-white">
      <Link href="/" className="flex items-center gap-2 self-start rounded focus-visible:outline-2 focus-visible:outline-amber">
        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-amber text-night">
          <Bus size={17} strokeWidth={2.4} aria-hidden />
        </span>
        <span className="font-mono text-[17px] font-semibold tracking-tight">
          Bus<span className="text-amber">Buzz</span>
        </span>
      </Link>

      <div className="mt-auto pb-4">
        <div className="hazard-stripe mb-5 h-1.5 w-16 rounded-full" aria-hidden />

        {stage === 'nocode' && (
          <>
            <h1 className="font-heading text-[30px] font-extrabold leading-[1.05]">Open the demo on a computer first.</h1>
            <p className="mt-3 text-[15px] leading-relaxed text-white/60">
              Go to busbuzz.com.ng/demo on a laptop and start a run. Then scan the code it shows with this phone, and this phone
              becomes the parent&apos;s phone.
            </p>
            <Link href="/demo" className="mt-6 inline-flex rounded-[var(--radius-btn)] bg-amber px-6 py-3.5 text-[15px] font-bold text-night">
              Or watch the demo here
            </Link>
          </>
        )}

        {(stage === 'connecting' || stage === 'lost') && (
          <>
            <h1 className="font-heading text-[30px] font-extrabold leading-[1.05]">
              {stage === 'lost' ? 'Can’t find the demo.' : 'Connecting to the demo…'}
            </h1>
            <p className="mt-3 flex items-center gap-2 text-[15px] leading-relaxed text-white/60">
              {stage === 'lost' ? (
                'Make sure the demo is still open on the laptop, then scan the code again.'
              ) : (
                <>
                  <Loader2 size={16} className="animate-spin" aria-hidden /> Finding the bus on your laptop.
                </>
              )}
            </p>
          </>
        )}

        {(stage === 'setup' || stage === 'starting') && plan && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (stage === 'setup' || slow) start();
            }}
          >
            <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-amber">Live demo · you&apos;re the parent</p>
            <h1 className="mt-2 font-heading text-[30px] font-extrabold leading-[1.05]">This phone is now a parent&apos;s phone.</h1>
            <p className="mt-3 text-[15px] leading-relaxed text-white/60">
              The laptop shows the bus. This phone gets what a {plan.school.name} parent gets, the moment it happens: the bus
              getting close, the arrival alarm, boarding, arriving at school.
            </p>
            <label className="mt-6 flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-white/70">Your child&apos;s first name</span>
              <input
                value={child}
                onChange={(e) => setChild(e.target.value)}
                placeholder="e.g. Ada"
                maxLength={24}
                autoComplete="off"
                disabled={stage === 'starting' && !slow}
                className="w-full rounded-[var(--radius-btn)] border border-white/12 bg-white/[0.06] px-4 py-3.5 text-[16px] text-white placeholder:text-white/35 focus:border-amber focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={stage === 'starting' && !slow}
              className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-[var(--radius-btn)] bg-amber px-6 py-4 text-[16px] font-bold text-night disabled:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber"
            >
              {stage === 'starting' && !slow ? (
                <>
                  <Loader2 size={18} className="animate-spin" aria-hidden /> Starting the run on the laptop…
                </>
              ) : slow ? (
                'Try again'
              ) : (
                'Start the run'
              )}
            </button>
            {slow && <p className="mt-3 text-[13.5px] text-white/60">No answer from the laptop. Is the demo still open there?</p>}
            <p className="mt-4 flex items-start gap-2 text-[13px] leading-snug text-white/45">
              <Volume2 size={15} className="mt-px shrink-0" aria-hidden /> Turn your volume up and keep this screen open. If
              your phone asks to show notifications, allow it to see alerts the way parents do.
            </p>
          </form>
        )}

        {stage === 'idle' && (
          <>
            <h1 className="font-heading text-[30px] font-extrabold leading-[1.05]">Waiting for the next run…</h1>
            <p className="mt-3 flex items-center gap-2 text-[15px] leading-relaxed text-white/60">
              <Smartphone size={16} aria-hidden /> Start another run on the laptop and this phone will follow it.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

/** The parent's live map: the bus moving along the route toward their stop. */
function PhoneMap({ plan, tl, wallRef }: { plan: DemoPlan; tl: Timeline; wallRef: React.RefObject<number> }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    let raf = 0;
    let map: import('maplibre-gl').Map | null = null;
    (async () => {
      const lib = (await import('maplibre-gl')).default;
      if (cancelled || !box.current) return;
      const m = new lib.Map({
        container: box.current,
        style: OSM_STYLE,
        center: plan.school.pos,
        zoom: 13,
        attributionControl: { compact: true },
        dragRotate: false,
        pitchWithRotate: false,
      });
      map = m;
      m.touchZoomRotate.disableRotation();
      collapseAttribution(m);
      m.once('load', () => {
        if (cancelled) return;
        const line = { type: 'Feature' as const, properties: {}, geometry: { type: 'LineString' as const, coordinates: plan.road } };
        m.addSource('route', { type: 'geojson', data: line });
        m.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0C1E3D', 'line-width': 8, 'line-opacity': 0.22 } });
        m.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#1A3360', 'line-width': 3.5 } });
        // Parents see their own stop and the school, not other families' stops.
        const yours = plan.stops.find((st) => st.kids.some((k) => k.yours));
        if (yours) {
          const el = document.createElement('div');
          el.className = 'demo-stop is-yours';
          el.innerHTML = '<b>★</b><span>Your stop</span>';
          new lib.Marker({ element: el, anchor: 'left', offset: [-13, 0] }).setLngLat(yours.pos).addTo(m);
        }
        const sch = document.createElement('div');
        sch.className = 'demo-school-pin is-fixed';
        sch.innerHTML = '<span>School</span>';
        new lib.Marker({ element: sch, anchor: 'bottom' }).setLngLat(plan.school.pos).addTo(m);

        const el = document.createElement('div');
        el.className = 'bb-bus demo-bus';
        const body = document.createElement('div');
        body.className = 'bb-bus-body';
        body.innerHTML = BUS_SVG;
        el.append(body);
        const bus = new lib.Marker({ element: el, anchor: 'center', subpixelPositioning: true }).setLngLat(plan.road[0]).addTo(m);

        const b = new lib.LngLatBounds(plan.road[0], plan.road[0]);
        plan.road.forEach((c) => b.extend(c));
        m.fitBounds(b, { padding: { top: 30, bottom: 34, left: 30, right: 30 }, duration: 0, maxZoom: 15.5 });

        let heading = Number.NaN;
        let last = 0;
        const frame = (t: number) => {
          const dt = last ? Math.min(250, t - last) : 16;
          last = t;
          const w = wallRef.current ?? 0;
          const sNow = tl.sAt(w);
          bus.setLngLat(along(plan.road, sNow).pos);
          const a = along(plan.road, Math.max(0, sNow - 3)).pos;
          const z = along(plan.road, Math.min(tl.length, sNow + 8)).pos;
          if (a[0] !== z[0] || a[1] !== z[1]) {
            const target = bearingDeg(a, z);
            if (Number.isNaN(heading)) heading = target;
            let d = target - (heading % 360);
            if (d > 180) d -= 360;
            if (d < -180) d += 360;
            heading += d * Math.min(1, dt / 220);
            body.style.transform = `rotate(${heading.toFixed(1)}deg)`;
          }
          el.classList.toggle('is-stopped', tl.sAt(w + 400) - sNow <= 0.5 && w < tl.total);
          raf = requestAnimationFrame(frame);
        };
        raf = requestAnimationFrame(frame);
      });
    })();
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      map?.remove();
    };
  }, [plan, tl, wallRef]);
  return <div ref={box} className="h-full w-full" aria-label="Live map of the bus" />;
}

function PhoneEnd({ school }: { school: string }) {
  return (
    <div className="absolute inset-x-0 bottom-0 z-10 p-3" role="dialog" aria-labelledby="parent-end-title">
      <div className="demo-pop overflow-hidden rounded-[22px] bg-night text-white shadow-[0_-10px_40px_rgba(0,0,0,0.35)]">
        <div className="hazard-stripe h-1.5" aria-hidden />
        <div className="p-5">
          <h2 id="parent-end-title" className="font-heading text-[21px] font-extrabold leading-tight">
            That&apos;s every school morning for {school} parents.
          </h2>
          <p className="mt-2 text-[14px] leading-relaxed text-white/65">
            No more waiting at the gate or calling the driver. ₦12,000 per bus a month, phones and setup included.
          </p>
          <a
            href={salesWhatsAppHref(`Hi BusBuzz, I just tried the parent demo for ${school} on my phone. I'd like to set it up.`)}
            onClick={() => track('demo_cta', { school, channel: 'whatsapp', from: 'parent-phone' })}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-[var(--radius-btn)] bg-[#1FAF38] px-6 py-3.5 text-[15px] font-bold text-white"
          >
            <WhatsAppIcon size={19} /> Get BusBuzz for {school}
          </a>
        </div>
      </div>
    </div>
  );
}
