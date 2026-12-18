'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import type { Map as MapLibreMap, Marker } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { track } from '@vercel/analytics';
import { salesWhatsAppHref, WhatsAppIcon } from '@/components/SalesWhatsApp';
import { ArrowRight, Bus, Copy, Gauge, Loader2, MapPin, Pause, Play, RotateCcw, Smartphone } from 'lucide-react';
import { OSM_STYLE, collapseAttribution } from '@/lib/osm';
import { BUS_SVG } from '@/lib/bus-marker';
import { along, bearingDeg, type LngLat } from '@/lib/road-path';
import { planRun, suggestAddress, type DemoPlan, type Suggestion } from '@/lib/demo/plan';
import { buildTimeline, clockLabel, type DemoEvent, type View } from '@/lib/demo/timeline';
import { joinPair, newPairCode, packPlan, withChild, type PairLink } from '@/lib/demo/pair';
import { DemoPhone, type PhoneState } from './DemoPhone';
import { PairQr } from './PairQr';

type Stage = 'setup' | 'pin' | 'planning' | 'run';
/** The visitor's phone, paired by QR code: none → joining (run held) → live. */
type PhoneLink = 'none' | 'joining' | 'live';
type Sync = { wall: number; paused: boolean; speed: number };
const loadMaplibre = async () => (await import('maplibre-gl')).default;
type Maplibre = Awaited<ReturnType<typeof loadMaplibre>>;

const LAGOS: LngLat = [3.3792, 6.5244];

const isDesktop = () => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches;
const reducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function DemoExperience({
  initialSchool,
  initialAddress,
  initialPos,
}: {
  initialSchool: string;
  initialAddress: string;
  initialPos: LngLat | null;
}) {
  const mapBox = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const libRef = useRef<Maplibre | null>(null);
  const pinRef = useRef<Marker | null>(null);
  const [ml, setMl] = useState<{ map: MapLibreMap; lib: Maplibre } | null>(null);
  const mapReady = ml != null;
  const [runKey, setRunKey] = useState(0);

  const [stage, setStage] = useState<Stage>('setup');
  const [school, setSchool] = useState(initialSchool);
  const [address, setAddress] = useState(initialAddress);
  const [pos, setPos] = useState<LngLat | null>(initialPos);
  const [basePlan, setBasePlan] = useState<DemoPlan | null>(null);
  const [childName, setChildName] = useState('');
  const plan = useMemo(() => (basePlan ? withChild(basePlan, childName) : null), [basePlan, childName]);
  const [error, setError] = useState<string | null>(null);
  const [clock, setClock] = useState<string | null>(null);

  // ── "Be the parent": pair a phone by QR code (lib/demo/pair.ts) ────────────
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [phoneLink, setPhoneLink] = useState<PhoneLink>('none');
  const linkRef = useRef<PairLink | null>(null);
  const lastSeen = useRef(0);
  const syncRef = useRef<Sync>({ wall: 0, paused: false, speed: 1 });
  const remoteAckRef = useRef(0);
  const cur = useRef({ plan, runKey, stage, phoneLink });
  useEffect(() => {
    cur.current = { plan, runKey, stage, phoneLink };
  }, [plan, runKey, stage, phoneLink]);

  useEffect(() => {
    if (!pairCode) return;
    const l = joinPair(pairCode, (m) => {
      const c = cur.current;
      if (m.t === 'hello' || m.t === 'ping' || m.t === 'ready') lastSeen.current = Date.now();
      if (m.t === 'hello') {
        if (c.stage !== 'run' || !c.plan) return;
        if (c.phoneLink === 'none') track('demo_parent_scanned', { school: c.plan.school.name });
        // Hold the run until the parent has set up, so they never miss it.
        setPhoneLink('joining');
        l.send({ t: 'plan', plan: packPlan(c.plan), run: c.runKey, start: false });
      } else if (m.t === 'ready') {
        if (c.stage !== 'run') return;
        // Restart from the top with their child, so the phone gets every alert.
        setChildName(m.child);
        setRunKey((k) => k + 1);
        setPhoneLink('live');
        track('demo_parent_paired', { school: c.plan?.school.name ?? '' });
      } else if (m.t === 'ack' && m.from === 'phone' && m.run === c.runKey) {
        remoteAckRef.current += 1;
      }
    });
    linkRef.current = l;
    const beat = setInterval(() => {
      const c = cur.current;
      if (c.phoneLink === 'none') return;
      if (Date.now() - lastSeen.current > 15_000) {
        setPhoneLink('none'); // phone closed or out of signal
        return;
      }
      if (c.stage === 'run') l.send({ t: 'state', run: c.runKey, ...syncRef.current });
    }, 1000);
    return () => {
      clearInterval(beat);
      l.close();
      linkRef.current = null;
    };
  }, [pairCode]);

  // A paired phone starts every new run together with the laptop.
  useEffect(() => {
    if (phoneLink === 'live' && plan && stage === 'run') linkRef.current?.send({ t: 'plan', plan: packPlan(plan), run: runKey, start: true });
    if (phoneLink === 'live' && stage !== 'run') linkRef.current?.send({ t: 'idle' });
  }, [phoneLink, plan, runKey, stage]);

  const sendSync = useCallback((s: Partial<Sync>) => {
    syncRef.current = { ...syncRef.current, ...s };
    if (cur.current.phoneLink !== 'none') linkRef.current?.send({ t: 'state', run: cur.current.runKey, ...syncRef.current });
  }, []);
  const sendAck = useCallback(() => {
    if (cur.current.phoneLink === 'live') linkRef.current?.send({ t: 'ack', from: 'laptop', run: cur.current.runKey });
  }, []);

  // ── Pin stage: a draggable pin on the school gate ─────────────────────────
  const placePin = useCallback((p: LngLat) => {
    const map = mapRef.current;
    const lib = libRef.current;
    if (!map || !lib) return;
    pinRef.current?.remove();
    const el = document.createElement('div');
    el.className = 'demo-school-pin';
    el.innerHTML = '<span>School</span>';
    const marker = new lib.Marker({ element: el, draggable: true, anchor: 'bottom' }).setLngLat(p).addTo(map);
    marker.on('dragend', () => {
      const ll = marker.getLngLat();
      setPos([ll.lng, ll.lat]);
    });
    pinRef.current = marker;
    map.flyTo({ center: p, zoom: 16, duration: reducedMotion() ? 0 : 1400, padding: isDesktop() ? { left: 480, top: 0, right: 0, bottom: 0 } : { left: 0, top: 0, right: 0, bottom: 0 } });
  }, []);

  // ── Map, created once ─────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const maplibregl = await loadMaplibre();
      if (cancelled || !mapBox.current) return;
      libRef.current = maplibregl;
      const map = new maplibregl.Map({
        container: mapBox.current,
        style: OSM_STYLE,
        center: initialPos ?? LAGOS,
        zoom: initialPos ? 15 : 10.5,
        attributionControl: { compact: true },
        dragRotate: false,
        pitchWithRotate: false,
      });
      map.touchZoomRotate.disableRotation();
      collapseAttribution(map);
      mapRef.current = map;
      map.once('load', () => {
        if (cancelled) return;
        setMl({ map, lib: maplibregl });
        // Deep link with coordinates → straight to the pin check.
        if (initialPos) {
          setStage('pin');
          placePin(initialPos);
        } else if (initialAddress) {
          suggestAddress(initialAddress).then(([hit]) => {
            if (!hit || cancelled) return;
            setPos(hit.pos);
            setStage('pin');
            placePin(hit.pos);
          });
        }
      });
    })();
    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = (s: Suggestion) => {
    setAddress(s.label);
    setPos(s.pos);
    setError(null);
    setStage('pin');
    placePin(s.pos);
  };

  const plot = async () => {
    if (!pos) return;
    setStage('planning');
    setError(null);
    const name = school.trim() || 'Your school';
    track('demo_plan', { school: name });
    try {
      const p = await planRun(name, pos);
      pinRef.current?.remove();
      pinRef.current = null;
      setBasePlan(p);
      setStage('run');
      if (isDesktop()) setPairCode((c) => c ?? newPairCode());
      track('demo_started', { school: name, stops: p.stops.length });
    } catch {
      setError('We couldn’t plan a route from here. Check your connection and try again.');
      setStage('pin');
    }
  };

  const reset = () => {
    setBasePlan(null);
    setClock(null);
    setStage('setup');
    pinRef.current?.remove();
    pinRef.current = null;
    mapRef.current?.flyTo({ center: LAGOS, zoom: 10.5, duration: 0 });
  };

  return (
    <div className="relative flex min-h-[100dvh] flex-col bg-night text-white lg:block lg:h-[100dvh] lg:overflow-hidden">
      {/* Top bar: the destination board */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 bg-night/95 px-4 backdrop-blur lg:absolute lg:inset-x-0 lg:top-0 lg:px-6">
        <Link href="/" className="flex items-center gap-2 rounded focus-visible:outline-2 focus-visible:outline-amber">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-amber text-night">
            <Bus size={17} strokeWidth={2.4} aria-hidden />
          </span>
          <span className="font-mono text-[17px] font-semibold tracking-tight">
            Bus<span className="text-amber">Buzz</span>
          </span>
        </Link>
        <div className="demo-board min-w-0 flex-1 overflow-hidden rounded-lg px-3 py-1.5 sm:flex-none">
          <p className="truncate font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-amber sm:text-[12px]">
            {stage === 'run' && plan ? (
              <>
                Morning run <span className="text-white/35">·</span> {plan.school.name}{' '}
                <span className="text-white/35">·</span> <span className="board-figure text-white">{clock ?? '6:40 AM'}</span>
              </>
            ) : (
              <>Live demo <span className="text-white/35">·</span> your school, your streets</>
            )}
          </p>
        </div>
      </header>

      {/* Map */}
      <div className="relative h-[50dvh] shrink-0 lg:absolute lg:inset-0 lg:h-auto">
        <div ref={mapBox} className="h-full w-full" aria-label="Map" />
        {!mapReady && <div className="absolute inset-0 animate-pulse bg-night-2" />}
      </div>

      {/* Panels */}
      {stage !== 'run' && (
        <SetupCard
          stage={stage}
          school={school}
          address={address}
          error={error}
          onSchool={setSchool}
          onAddress={setAddress}
          onChoose={choose}
          onPlot={plot}
          onChange={() => {
            setStage('setup');
            pinRef.current?.remove();
            pinRef.current = null;
          }}
        />
      )}
      {stage === 'run' && plan && ml && (
        <RunStage
          key={runKey}
          map={ml.map}
          lib={ml.lib}
          plan={plan}
          onClock={setClock}
          onReset={reset}
          onReplay={() => setRunKey((k) => k + 1)}
          hold={phoneLink === 'joining'}
          phoneLive={phoneLink === 'live'}
          pairCode={pairCode}
          syncRef={syncRef}
          remoteAckRef={remoteAckRef}
          onSync={sendSync}
          onLocalAck={sendAck}
        />
      )}
      {stage === 'run' && plan && pairCode && <PairCard code={pairCode} link={phoneLink} plan={plan} />}
      {stage === 'run' && phoneLink === 'joining' && <HoldBanner onContinue={() => setPhoneLink('none')} />}
    </div>
  );
}

// ── Setup ───────────────────────────────────────────────────────────────────
function SetupCard({
  stage,
  school,
  address,
  error,
  onSchool,
  onAddress,
  onChoose,
  onPlot,
  onChange,
}: {
  stage: Stage;
  school: string;
  address: string;
  error: string | null;
  onSchool: (v: string) => void;
  onAddress: (v: string) => void;
  onChoose: (s: Suggestion) => void;
  onPlot: () => void;
  onChange: () => void;
}) {
  const [list, setList] = useState<Suggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abort = useRef<AbortController | null>(null);

  const type = (v: string) => {
    onAddress(v);
    setActive(-1);
    if (timer.current) clearTimeout(timer.current);
    if (v.trim().length < 3) {
      setList([]);
      return;
    }
    timer.current = setTimeout(async () => {
      abort.current?.abort();
      const c = new AbortController();
      abort.current = c;
      const r = await suggestAddress(v, c.signal);
      if (!c.signal.aborted) {
        setList(r);
        setOpen(true);
      }
    }, 280);
  };

  const field =
    'w-full rounded-[var(--radius-btn)] border border-white/12 bg-white/[0.06] px-4 py-3 text-[15px] text-white placeholder:text-white/35 focus:border-amber focus:outline-none focus-visible:ring-2 focus-visible:ring-amber/40';

  return (
    <section className="z-20 flex-1 bg-night px-4 pb-10 pt-6 lg:absolute lg:left-6 lg:top-20 lg:w-[440px] lg:flex-none lg:rounded-[var(--radius-card)] lg:border lg:border-white/10 lg:bg-night/92 lg:p-7 lg:shadow-[0_30px_80px_-20px_rgba(0,0,0,0.7)] lg:backdrop-blur-xl">
      <div className="hazard-stripe mb-5 h-1.5 w-16 rounded-full" aria-hidden />
      {stage === 'setup' && (
        <>
          <h1 className="font-heading text-[30px] font-extrabold leading-[1.05] sm:text-[34px]">
            Watch a morning run on your school&apos;s own streets.
          </h1>
          <p className="mt-3 text-[15px] leading-relaxed text-white/60">
            Enter your school&apos;s address. We&apos;ll plan a bus route through the roads around it and play the run:
            what the driver taps, what parents receive, what your office sees. About three minutes.
          </p>
          <form
            className="mt-6 flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              const pick = list[active >= 0 ? active : 0];
              if (pick) onChoose(pick);
            }}
          >
            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-white/70">School name</span>
              <input className={field} value={school} onChange={(e) => onSchool(e.target.value)} placeholder="e.g. Greenfield Academy" autoComplete="organization" />
            </label>
            <div className="relative flex flex-col gap-1.5">
              <label htmlFor="demo-address" className="text-[13px] font-medium text-white/70">School address</label>
              <input
                id="demo-address"
                className={field}
                value={address}
                onChange={(e) => type(e.target.value)}
                onFocus={() => list.length && setOpen(true)}
                onBlur={() => setTimeout(() => setOpen(false), 150)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActive((a) => Math.min(list.length - 1, a + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActive((a) => Math.max(0, a - 1));
                  }
                }}
                placeholder="Street, area — e.g. 12 Admiralty Way, Lekki"
                autoComplete="off"
                role="combobox"
                aria-expanded={open && list.length > 0}
                aria-controls="demo-address-list"
              />
              {open && list.length > 0 && (
                <ul id="demo-address-list" role="listbox" className="absolute left-0 right-0 top-full z-10 mt-1 overflow-hidden rounded-[var(--radius-btn)] border border-white/10 bg-night-2 shadow-2xl">
                  {list.map((s, i) => (
                    <li key={s.label + i} role="option" aria-selected={i === active}>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => onChoose(s)}
                        className={`flex w-full items-start gap-2 px-4 py-2.5 text-left text-[14px] leading-snug ${i === active ? 'bg-white/10' : 'hover:bg-white/[0.06]'}`}
                      >
                        <MapPin size={15} className="mt-0.5 shrink-0 text-amber" aria-hidden />
                        {s.label}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <button
              type="submit"
              disabled={list.length === 0}
              className="mt-2 inline-flex items-center justify-center gap-2 rounded-[var(--radius-btn)] bg-amber px-6 py-3.5 text-[15px] font-bold text-night transition hover:brightness-105 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber"
            >
              Find my school <ArrowRight size={17} aria-hidden />
            </button>
            {address.trim().length >= 3 && list.length === 0 && (
              <p className="text-[13px] text-white/50">No match yet. Try the area name, like &ldquo;Ikeja GRA&rdquo; or &ldquo;Magodo Phase 2&rdquo;.</p>
            )}
          </form>
        </>
      )}

      {(stage === 'pin' || stage === 'planning') && (
        <>
          <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-amber">Check the pin</p>
          <h2 className="mt-2 font-heading text-[26px] font-extrabold leading-tight">Is the pin on your school gate?</h2>
          <p className="mt-2 text-[15px] leading-relaxed text-white/60">
            Drag it if it&apos;s off. The bus will finish its run there.
          </p>
          {address && <p className="mt-3 truncate text-[13px] text-white/40">{address}</p>}
          {error && <p role="alert" className="mt-3 rounded-lg bg-red/15 px-3 py-2 text-[13.5px] text-red-200">{error}</p>}
          <div className="mt-6 flex flex-col gap-2.5">
            <button
              onClick={onPlot}
              disabled={stage === 'planning'}
              className="inline-flex items-center justify-center gap-2 rounded-[var(--radius-btn)] bg-amber px-6 py-3.5 text-[15px] font-bold text-night transition hover:brightness-105 disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber"
            >
              {stage === 'planning' ? (
                <>
                  <Loader2 size={17} className="animate-spin" aria-hidden /> Planning the route…
                </>
              ) : (
                <>
                  Plan the morning run <ArrowRight size={17} aria-hidden />
                </>
              )}
            </button>
            <button
              onClick={onChange}
              disabled={stage === 'planning'}
              className="rounded-[var(--radius-btn)] px-6 py-3 text-[14px] font-medium text-white/60 hover:text-white focus-visible:outline-2 focus-visible:outline-amber"
            >
              Change address
            </button>
          </div>
        </>
      )}
    </section>
  );
}

// ── The run ─────────────────────────────────────────────────────────────────
const SPEEDS = [1, 2, 4] as const;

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

function RunStage({
  map,
  lib,
  plan,
  onClock,
  onReset,
  onReplay,
  hold,
  phoneLive,
  pairCode,
  syncRef,
  remoteAckRef,
  onSync,
  onLocalAck,
}: {
  map: MapLibreMap;
  lib: Maplibre;
  plan: DemoPlan;
  onClock: (c: string) => void;
  onReset: () => void;
  onReplay: () => void;
  /** Paused while a phone that just scanned the QR code sets up. */
  hold: boolean;
  /** A phone is the parent: it acknowledges the alarm, not the demo. */
  phoneLive: boolean;
  pairCode: string | null;
  syncRef: React.RefObject<Sync>;
  remoteAckRef: React.RefObject<number>;
  onSync: (s: Partial<Sync>) => void;
  onLocalAck: () => void;
}) {
  const tl = useMemo(() => buildTimeline(plan), [plan]);
  const yourArrival = useMemo(() => tl.events.find((e) => e.push?.alarm)?.sim ?? null, [tl]);

  const [phone, setPhone] = useState<PhoneState>(EMPTY);
  const [view, setView] = useState<View>('driver');
  const [guide, setGuide] = useState('');
  const [paused, setPaused] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [progress, setProgress] = useState(0);
  const [done, setDone] = useState(false);

  const pausedRef = useRef(paused);
  const speedRef = useRef<number>(speed);
  const manualViewAt = useRef(-Infinity);
  const ackRef = useRef(false);
  const wallRef = useRef(0);
  const holdRef = useRef(hold);
  const phoneLiveRef = useRef(phoneLive);
  useEffect(() => {
    pausedRef.current = paused;
    speedRef.current = speed;
    holdRef.current = hold;
    phoneLiveRef.current = phoneLive;
    onSync({ paused: paused || hold, speed });
  }, [paused, speed, hold, phoneLive, onSync]);

  // Static layers: route, stops, school.
  useEffect(() => {
    const coords = plan.road;
    map.addSource('demo-route', { type: 'geojson', data: line(coords) });
    map.addSource('demo-trail', { type: 'geojson', data: line([coords[0], coords[0]]) });
    map.addLayer({ id: 'demo-route-casing', type: 'line', source: 'demo-route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0C1E3D', 'line-width': 9, 'line-opacity': 0.25 } });
    map.addLayer({ id: 'demo-route', type: 'line', source: 'demo-route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#1A3360', 'line-width': 4, 'line-dasharray': [1.2, 1.4] } });
    map.addLayer({ id: 'demo-trail-casing', type: 'line', source: 'demo-trail', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0C1E3D', 'line-width': 10 } });
    map.addLayer({ id: 'demo-trail', type: 'line', source: 'demo-trail', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#FFC900', 'line-width': 6 } });

    const markers: Marker[] = [];
    plan.stops.forEach((s, i) => {
      const el = document.createElement('div');
      el.className = 'demo-stop';
      el.innerHTML = `<b>${i + 1}</b><span>${escapeHtml(s.name)}</span>`;
      if (s.kids.some((k) => k.yours)) el.classList.add('is-yours');
      markers.push(new lib.Marker({ element: el, anchor: 'left', offset: [-13, 0] }).setLngLat(s.pos).addTo(map));
    });
    const sch = document.createElement('div');
    sch.className = 'demo-school-pin is-fixed';
    sch.innerHTML = `<span>${escapeHtml(plan.school.name)}</span>`;
    markers.push(new lib.Marker({ element: sch, anchor: 'bottom' }).setLngLat(plan.school.pos).addTo(map));

    const b = new lib.LngLatBounds(coords[0], coords[0]);
    coords.forEach((c) => b.extend(c));
    map.fitBounds(b, {
      padding: isDesktop() ? { top: 230, right: 520, bottom: 240, left: 80 } : { top: 36, right: 96, bottom: 28, left: 28 },
      duration: reducedMotion() ? 0 : 1200,
      maxZoom: 15.5,
    });

    return () => {
      markers.forEach((m) => m.remove());
      for (const id of ['demo-trail', 'demo-trail-casing', 'demo-route', 'demo-route-casing']) if (map.getLayer(id)) map.removeLayer(id);
      for (const id of ['demo-trail', 'demo-route']) if (map.getSource(id)) map.removeSource(id);
    };
  }, [map, lib, plan]);

  const ack = useCallback(
    (from: 'laptop' | 'phone') => {
      if (ackRef.current) return;
      ackRef.current = true;
      if (from === 'laptop') onLocalAck();
      setPhone((p) => ({
        ...p,
        alarmAcked: true,
        feed: [
          { id: Date.now(), time: p.clock, text: from === 'phone' ? 'Parent tapped “On my way” on their phone' : 'Parent tapped “On my way”' },
          ...p.feed,
        ],
      }));
    },
    [onLocalAck],
  );

  // The bus + the clock.
  useEffect(() => {
    syncRef.current.wall = 0; // a fresh run: never let the phone see the last run's clock
    const el = document.createElement('div');
    el.className = 'bb-bus demo-bus';
    const body = document.createElement('div');
    body.className = 'bb-bus-body';
    body.innerHTML = BUS_SVG;
    const plate = document.createElement('div');
    plate.className = 'bb-bus-plate';
    plate.textContent = 'BUS 1';
    el.append(body, plate);
    const marker = new lib.Marker({ element: el, anchor: 'center', subpixelPositioning: true }).setLngLat(plan.road[0]).addTo(map);

    const reduced = reducedMotion();
    let wall = 0;
    let evIdx = 0;
    let last = 0;
    let lastUi = -1;
    let heading = Number.NaN;
    let alarmAt: number | null = null;
    let alarmRealAt = 0;
    let lastStop = 0;
    let pushId = 0;
    let raf = 0;
    let finished = false;
    let seenRemoteAck = remoteAckRef.current;

    const apply = (ev: DemoEvent) => {
      const time = clockLabel(ev.sim);
      if (ev.guide) setGuide(ev.guide);
      if (ev.view && wall - manualViewAt.current > 12_000) setView(ev.view);
      if (ev.push?.alarm) alarmAt = wall;
      if (ev.atStop != null && ev.atStop >= 0) lastStop = ev.atStop;
      setPhone((p) => {
        const n = { ...p };
        if (ev.push) n.pushes = [{ id: ++pushId, time, ...ev.push }, ...p.pushes];
        if (ev.feed) n.feed = [{ id: ++pushId, time, text: ev.feed }, ...p.feed];
        if (ev.mark) {
          n.marks = { ...p.marks, [ev.mark.kid]: ev.mark.status };
          const kid = plan.stops[ev.mark.stop]?.kids.find((k) => k.name === ev.mark!.kid);
          if (kid?.yours && ev.mark.status === 'BOARDED') n.yourBoarded = true;
        }
        if (ev.atStop != null) {
          n.atStop = ev.atStop >= plan.stops.length ? p.atStop : ev.atStop;
          n.nextStop = ev.atStop < 0 ? lastStop + 1 : p.nextStop;
          if (ev.atStop >= plan.stops.length) n.atSchool = true;
        }
        return n;
      });
    };

    const frame = (t: number) => {
      const dt = last ? Math.min(250, t - last) : 16;
      last = t;
      // With a phone paired, the bus waits at the stop while the parent's phone
      // rings (as long as it takes to tap "On my way", up to 20 s).
      const waiting = phoneLiveRef.current && alarmAt != null && !ackRef.current && t - alarmRealAt < 20_000;
      if (!pausedRef.current && !holdRef.current && !waiting && !finished) wall += dt * speedRef.current;
      if (wall >= tl.total) wall = tl.total;

      while (evIdx < tl.events.length && tl.events[evIdx].wall <= wall) {
        const ev = tl.events[evIdx++];
        apply(ev);
        if (ev.push?.alarm) {
          alarmRealAt = t;
          if (phoneLiveRef.current) {
            wall = ev.wall; // stop exactly at the alarm
            setGuide('The bus waits while the parent’s phone rings. Tap “On my way” on your phone.');
            break;
          }
        }
      }
      wallRef.current = wall;
      syncRef.current.wall = wall;
      syncRef.current.paused = pausedRef.current || holdRef.current || waiting;

      // The parent's phone tapped "On my way".
      if (remoteAckRef.current !== seenRemoteAck) {
        seenRemoteAck = remoteAckRef.current;
        if (alarmAt != null) ack('phone');
      }
      // No phone paired and nobody tapped "On my way"? The demo taps it for them.
      if (alarmAt != null && !ackRef.current && !phoneLiveRef.current && wall - alarmAt > 4500) ack('laptop');

      const s = tl.sAt(wall);
      if (!reduced || Math.floor(wall / 1000) !== Math.floor((wall - dt * speedRef.current) / 1000)) {
        marker.setLngLat(along(plan.road, s).pos);
        const a = along(plan.road, Math.max(0, s - 3)).pos;
        const b = along(plan.road, Math.min(tl.length, s + 8)).pos;
        if (a[0] !== b[0] || a[1] !== b[1]) {
          const target = bearingDeg(a, b);
          if (Number.isNaN(heading)) heading = target;
          let d = target - (heading % 360);
          if (d > 180) d -= 360;
          if (d < -180) d += 360;
          heading += d * (reduced ? 1 : Math.min(1, dt / 220));
          body.style.transform = `rotate(${heading.toFixed(1)}deg)`;
        }
      }
      const moving = tl.sAt(wall + 400) - s > 0.5;
      el.classList.toggle('is-stopped', !moving && wall < tl.total);

      // UI at ~6 Hz.
      const ui = Math.floor(wall / 160);
      if (ui !== lastUi) {
        lastUi = ui;
        const sim = tl.simAt(wall);
        const c = clockLabel(sim);
        onClock(c);
        setProgress(wall / tl.total);
        setPhone((p) => ({
          ...p,
          clock: c,
          etaSec: yourArrival == null || p.yourBoarded ? null : Math.max(0, yourArrival - sim),
        }));
        const map0 = map.getSource('demo-trail') as import('maplibre-gl').GeoJSONSource | undefined;
        map0?.setData(line(trailTo(plan.road, s)));
      }

      if (wall >= tl.total && !finished) {
        finished = true;
        setDone(true);
        track('demo_completed', { school: plan.school.name });
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      marker.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, lib, plan, tl, ack]);

  const replay = () => {
    onReplay();
    track('demo_replay', { school: plan.school.name });
  };

  return (
    <>
      {/* Guide */}
      <section
        aria-label="Guide"
        className="z-20 bg-night px-4 pt-4 lg:absolute lg:bottom-6 lg:left-6 lg:w-[440px] lg:rounded-[var(--radius-card)] lg:border lg:border-white/10 lg:bg-night/92 lg:p-5 lg:shadow-[0_30px_80px_-20px_rgba(0,0,0,0.7)] lg:backdrop-blur-xl"
      >
        <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.18em] text-amber">What you&apos;re seeing</p>
        <p key={guide} className="demo-pop mt-2 min-h-[72px] text-[15.5px] leading-relaxed text-white/90" aria-live="polite">
          {guide || 'Getting the bus ready…'}
        </p>
        <div className="mt-4 h-1 overflow-hidden rounded-full bg-white/10" aria-hidden>
          <div className="h-full rounded-full bg-amber" style={{ width: `${(progress * 100).toFixed(1)}%` }} />
        </div>
        <div className="mt-3 flex items-center gap-2">
          <button
            onClick={() => setPaused((p) => !p)}
            className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-white/10 hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-amber"
            aria-label={paused ? 'Play' : 'Pause'}
          >
            {paused ? <Play size={17} aria-hidden /> : <Pause size={17} aria-hidden />}
          </button>
          <button
            onClick={() => setSpeed((s) => SPEEDS[(SPEEDS.indexOf(s) + 1) % SPEEDS.length])}
            className="inline-flex h-10 items-center gap-1.5 rounded-full bg-white/10 px-3.5 text-[13px] font-semibold hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-amber"
            aria-label={`Playback speed ${speed}×, change`}
          >
            <Gauge size={15} aria-hidden /> {speed}×
          </button>
          <button
            onClick={replay}
            className="inline-flex h-10 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium text-white/60 hover:text-white focus-visible:outline-2 focus-visible:outline-amber"
          >
            <RotateCcw size={15} aria-hidden /> Restart
          </button>
          <button onClick={onReset} className="ml-auto text-[13px] font-medium text-white/50 hover:text-white focus-visible:outline-2 focus-visible:outline-amber">
            Try another school
          </button>
        </div>
      </section>

      {/* Phone */}
      <section aria-label="Phone screens" className="z-10 px-4 pb-10 pt-6 lg:absolute lg:right-6 lg:top-20 lg:max-h-[calc(100dvh-104px)] lg:w-[380px] lg:overflow-y-auto lg:p-0">
        <DemoPhone
          plan={plan}
          state={phone}
          view={view}
          onView={(v) => {
            manualViewAt.current = wallRef.current;
            setView(v);
          }}
          onAck={() => ack('laptop')}
        />
      </section>

      {done && (
        <EndCard
          plan={plan}
          tlTotalKm={tl.length / 1000}
          alerts={phone.pushes.length}
          pairCode={phoneLive ? null : pairCode}
          onReplay={replay}
          onReset={onReset}
        />
      )}
    </>
  );
}

function EndCard({
  plan,
  tlTotalKm,
  alerts,
  pairCode,
  onReplay,
  onReset,
}: {
  plan: DemoPlan;
  tlTotalKm: number;
  alerts: number;
  /** Offer "replay with your phone as the parent" (laptop, no phone paired yet). */
  pairCode: string | null;
  onReplay: () => void;
  onReset: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const kids = plan.stops.flatMap((s) => s.kids).filter((k) => !k.absent).length;
  const name = plan.school.name;
  const subject = encodeURIComponent(`BusBuzz for ${name}`);
  const body = encodeURIComponent(
    `Hello BusBuzz,\n\nI just watched the demo for ${name}. I'd like to talk about setting it up.\n\nNumber of buses: \nBest phone number: \n`,
  );
  const share = () => {
    const u = new URL('/demo', window.location.origin);
    u.searchParams.set('school', name);
    u.searchParams.set('lat', plan.school.pos[1].toFixed(6));
    u.searchParams.set('lng', plan.school.pos[0].toFixed(6));
    navigator.clipboard?.writeText(u.toString()).then(
      () => setCopied(true),
      () => setCopied(false),
    );
    track('demo_share', { school: name });
  };

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-night/60 p-3 backdrop-blur-sm sm:items-center" role="dialog" aria-modal="true" aria-labelledby="demo-end-title">
      <div className="demo-pop w-full max-w-[520px] overflow-hidden rounded-[24px] bg-surface text-ink shadow-2xl">
        <div className="hazard-stripe h-2" aria-hidden />
        <div className="p-6 sm:p-8">
          <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-amber-dark">Run complete</p>
          <h2 id="demo-end-title" className="mt-2 font-heading text-[28px] font-extrabold leading-tight">
            That was {name}&apos;s morning run.
          </h2>
          <dl className="mt-5 grid grid-cols-3 gap-2">
            <EndStat label="km of your roads" value={tlTotalKm.toFixed(1)} />
            <EndStat label="children picked up" value={String(kids)} />
            <EndStat label="alerts to one parent" value={String(alerts)} />
          </dl>
          <p className="mt-5 text-[15px] leading-relaxed text-sub">
            For real, we put a phone in each of your buses, set up your routes and invite your parents. No hardware to
            buy. <span className="font-semibold text-ink">₦12,000 per bus a month</span>, cancel anytime.
          </p>
          {pairCode && (
            <div className="mt-5 hidden items-center gap-4 rounded-2xl bg-night p-3.5 text-white lg:flex">
              <PairQr code={pairCode} size={76} />
              <div>
                <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-amber">Feel it as the parent</p>
                <p className="mt-1 text-[14px] leading-snug text-white/80">
                  Scan with your phone camera to watch again with your phone getting every alert.
                </p>
              </div>
            </div>
          )}
          <div className="mt-6 flex flex-col gap-2.5">
            <a
              href={salesWhatsAppHref(`Hi BusBuzz, I just watched the demo for ${name}. I'd like to set it up.`)}
              onClick={() => track('demo_cta', { school: name, channel: 'whatsapp' })}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-2 rounded-[var(--radius-btn)] bg-[#1FAF38] px-6 py-3.5 text-[15px] font-bold text-white hover:brightness-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy"
            >
              <WhatsAppIcon size={19} /> Chat with us on WhatsApp
            </a>
            <a
              href={`mailto:hello@busbuzz.com.ng?subject=${subject}&body=${body}`}
              onClick={() => track('demo_cta', { school: name, channel: 'email' })}
              className="inline-flex items-center justify-center gap-2 rounded-[var(--radius-btn)] bg-amber px-6 py-3.5 text-[15px] font-bold text-night hover:brightness-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy"
            >
              Get BusBuzz for {name} <ArrowRight size={17} aria-hidden />
            </a>
            <div className="mt-1 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-[14px] font-medium text-sub">
              <button onClick={onReplay} className="inline-flex items-center gap-1.5 hover:text-ink focus-visible:outline-2 focus-visible:outline-navy">
                <RotateCcw size={15} aria-hidden /> Watch again
              </button>
              <button onClick={share} className="inline-flex items-center gap-1.5 hover:text-ink focus-visible:outline-2 focus-visible:outline-navy">
                <Copy size={15} aria-hidden /> {copied ? 'Link copied' : 'Copy link for a colleague'}
              </button>
              <button onClick={onReset} className="hover:text-ink focus-visible:outline-2 focus-visible:outline-navy">
                Try another school
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function PairCard({ code, link, plan }: { code: string; link: PhoneLink; plan: DemoPlan }) {
  const child = plan.stops.flatMap((s) => s.kids).find((k) => k.yours)?.name.split(' ')[0] ?? 'your child';
  return (
    <aside
      aria-label="Use your phone as the parent's phone"
      data-pair-code={code}
      className="absolute left-6 top-20 z-20 hidden w-[440px] items-center gap-4 rounded-[var(--radius-card)] border border-white/10 bg-night/92 p-3.5 pr-5 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.7)] backdrop-blur-xl lg:flex"
    >
      {link === 'live' ? (
        <>
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-green/20 text-green">
            <Smartphone size={21} aria-hidden />
          </span>
          <div>
            <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-amber">Your phone is the parent</p>
            <p className="mt-1 text-[14px] leading-snug text-white/80">
              Watch {child}&apos;s alerts arrive on your phone as the bus moves. Tap &ldquo;On my way&rdquo; there when it rings.
            </p>
          </div>
        </>
      ) : (
        <>
          <PairQr code={code} size={84} />
          <div>
            <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-amber">Feel it as the parent</p>
            <p className="mt-1 text-[14px] leading-snug text-white/80">
              Scan with your phone camera. Your phone becomes the parent&apos;s phone and gets every alert from this run, live.
            </p>
          </div>
        </>
      )}
    </aside>
  );
}

function HoldBanner({ onContinue }: { onContinue: () => void }) {
  return (
    <div className="fixed inset-x-0 top-16 z-50 flex justify-center px-4" role="status">
      <div className="demo-pop flex max-w-[560px] items-center gap-4 rounded-2xl bg-amber px-5 py-3.5 text-night shadow-2xl">
        <Smartphone size={22} className="shrink-0" aria-hidden />
        <p className="text-[14.5px] font-semibold leading-snug">
          Phone connected. The run is paused until the parent taps <span className="whitespace-nowrap">&ldquo;Start the run&rdquo;</span> on the phone.
        </p>
        <button onClick={onContinue} className="shrink-0 rounded-lg bg-night/10 px-3 py-2 text-[13px] font-bold hover:bg-night/15 focus-visible:outline-2 focus-visible:outline-night">
          Continue without it
        </button>
      </div>
    </div>
  );
}

function EndStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-canvas px-3 py-3">
      <dd className="board-figure text-[26px] leading-none">{value}</dd>
      <dt className="mt-1.5 text-[11.5px] leading-tight text-sub">{label}</dt>
    </div>
  );
}

// ── helpers ─────────────────────────────────────────────────────────────────
function line(coords: LngLat[]): GeoJSON.Feature<GeoJSON.LineString> {
  return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } };
}

function trailTo(road: LngLat[], s: number): LngLat[] {
  const { pos, seg } = along(road, s);
  const out = road.slice(0, seg);
  out.push(pos);
  return out.length >= 2 ? out : [road[0], pos];
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
