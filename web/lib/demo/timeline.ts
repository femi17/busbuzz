import type { DemoPlan } from './plan';
import { along, type LngLat } from '../road-path';

/**
 * The demo run as a pure timeline. "wall" is demo milliseconds at 1× speed
 * (~2½ minutes end to end); "sim" is the morning-run clock in seconds after
 * 6:40 AM (~45 minutes of real school run). The bus eases into and out of
 * each stop; events fire on the wall clock.
 *
 * Alert wording and order mirror the live product: N min away → in your zone
 * → the bus is here (rings until "On my way") → boarded → at school.
 */

export type View = 'parent' | 'driver' | 'admin';

export type DemoEvent = {
  wall: number;
  sim: number;
  /** Admin feed line. */
  feed?: string;
  /** Parent phone notification. */
  push?: { title: string; body: string; alarm?: boolean };
  /** Guide caption — what the visitor should notice right now. */
  guide?: string;
  /** Switch the phone to this view. */
  view?: View;
  /** Driver screen: student marked. */
  mark?: { stop: number; kid: string; status: 'BOARDED' | 'ABSENT' };
  /** Driver screen: now serving this stop (−1 = en route, stops.length = school). */
  atStop?: number;
};

type Seg = { w0: number; w1: number; s0: number; s1: number; t0: number; t1: number; drive: boolean };

export type Timeline = {
  total: number;
  events: DemoEvent[];
  /** Distance along the road at wall time w. */
  sAt(w: number): number;
  simAt(w: number): number;
  posAt(w: number): LngLat;
  /** Road length in metres. */
  length: number;
};

export const START_CLOCK_MIN = 6 * 60 + 40;
const BUS_MS = 6.2; // ~22 km/h, a Lagos morning
const DRIVE_WALL = 105_000;
const MIN_LEG_WALL = 10_000;
const DWELL_WALL = 7_000;
const DWELL_SIM = 80;
const INTRO_WALL = 12_000;

export function clockLabel(sim: number): string {
  const m = START_CLOCK_MIN + Math.floor(sim / 60);
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  return `${h > 12 ? h - 12 : h}:${mm} ${h >= 12 ? 'PM' : 'AM'}`;
}

const ease = (t: number) => t * t * (3 - 2 * t);
const first = (full: string) => full.split(' ')[0];

export function buildTimeline(plan: DemoPlan): Timeline {
  const { stops, stopS, road, school } = plan;
  const length = stopS[stopS.length - 1] || 1;
  const drivable = Math.max(1, length - stopS[0]);
  const segs: Seg[] = [];
  const events: DemoEvent[] = [];
  let w = 0;
  let t = 0;

  const dwell = (s: number, wall: number, sim: number) => {
    segs.push({ w0: w, w1: w + wall, s0: s, s1: s, t0: t, t1: t + sim, drive: false });
    w += wall;
    t += sim;
  };
  const drive = (s0: number, s1: number) => {
    const wall = Math.max(MIN_LEG_WALL, (DRIVE_WALL * (s1 - s0)) / drivable);
    const sim = (s1 - s0) / BUS_MS + 45; // + pulling away / slowing in
    segs.push({ w0: w, w1: w + wall, s0, s1, t0: t, t1: t + sim, drive: true });
    w += wall;
    t += sim;
  };

  const yourStop = Math.max(0, stops.findIndex((s) => s.kids.some((k) => k.yours)));
  const yourKid = stops[yourStop]?.kids.find((k) => k.yours)?.name ?? 'Your child';
  const absent = stops.flatMap((s) => s.kids.filter((k) => k.absent));

  // ── Intro at the first stop ───────────────────────────────────────────────
  events.push({
    wall: 0,
    sim: 0,
    view: 'driver',
    atStop: 0,
    guide:
      'The driver starts the morning run on the phone mounted in the bus. That phone is the tracker — no extra hardware, no installation in your vehicles.',
    feed: 'Morning run started',
  });
  events.push({
    wall: 600,
    sim: 0,
    push: { title: 'Morning run has started', body: `${first(yourKid)}'s bus is on the road.` },
  });
  for (const k of absent) {
    events.push({
      wall: 6000,
      sim: 0,
      feed: `${k.name} absent today — reported by parent`,
      guide:
        'Parents report absences in the app the night before. The driver never waits at a gate for a child who isn’t coming.',
    });
  }
  dwell(stopS[0], INTRO_WALL, 30);

  for (let i = 0; i < stops.length; i++) {
    const stop = stops[i];
    // Board this stop's kids.
    const arriveWall = segs[segs.length - 1].w1 - (i === 0 ? INTRO_WALL : 0);
    const arriveSim = i === 0 ? 0 : t;
    if (i > 0) {
      events.push({
        wall: arriveWall,
        sim: arriveSim,
        atStop: i,
        feed: `Bus at ${stop.name}`,
        ...(i === yourStop
          ? {
              view: 'parent' as View,
              push: {
                title: 'The bus is here',
                body: `${first(yourKid)}'s bus is at ${stop.name}. Tap "On my way".`,
                alarm: true,
              },
              guide: 'When the bus pulls up, the parent’s phone rings — and keeps ringing until they tap “On my way”.',
            }
          : {}),
      });
      dwell(stopS[i], DWELL_WALL, DWELL_SIM);
    }
    const kids = stop.kids;
    kids.forEach((k, j) => {
      const at = (i === 0 ? INTRO_WALL - 3500 : arriveWall + 1800) + j * 1500;
      const simAt = arriveSim + 20 + j * 25;
      const status = k.absent ? 'ABSENT' : 'BOARDED';
      events.push({
        wall: at,
        sim: simAt,
        mark: { stop: i, kid: k.name, status },
        feed: k.absent ? undefined : `${k.name} boarded at ${stop.name}`,
        ...(k.yours
          ? {
              view: 'parent' as View,
              push: { title: `${first(k.name)} has boarded`, body: `On the bus at ${clockLabel(simAt)}.` },
              guide: 'The moment the driver taps “Boarded”, the parent knows. So does your office.',
            }
          : {}),
      });
    });
    if (i === 1) {
      events.push({
        wall: arriveWall + 600,
        sim: arriveSim,
        view: 'driver',
        guide: 'At each stop the driver taps who got on. Big buttons, one thumb, readable in full sun.',
      });
    }

    // Drive to the next stop (or school).
    const s0 = stopS[i];
    const s1 = stopS[i + 1];
    const legStartW = w;
    const legStartT = t;
    drive(s0, s1);
    const leg = segs[segs.length - 1];
    events.push({ wall: legStartW + 400, sim: legStartT, atStop: -1 });
    if (i === 0) {
      events.push({
        wall: legStartW + 1500,
        sim: legStartT,
        view: 'admin',
        guide:
          'Every 10 seconds the bus reports where it is. Your office sees every bus on one map; parents see only their child’s.',
      });
    }
    if (i + 1 === yourStop) {
      // Approach alerts inside this leg, timed by the real ETA.
      const wallFor = (sim: number) => leg.w0 + ((sim - leg.t0) / (leg.t1 - leg.t0)) * (leg.w1 - leg.w0);
      const etaSim = leg.t1;
      const fiveSim = Math.max(leg.t0 + 15, etaSim - 300);
      const mins = Math.max(1, Math.round((etaSim - fiveSim) / 60));
      events.push({
        wall: wallFor(fiveSim),
        sim: fiveSim,
        view: 'parent',
        push: { title: `Bus is ${mins} min away`, body: `Get ${first(yourKid)} ready for ${stops[yourStop].name}.` },
        guide: `${first(yourKid)}’s mum gets this about ${mins} minutes out. No more standing at the gate from 6 AM.`,
      });
      const zoneSim = Math.max(fiveSim + 30, etaSim - 70);
      events.push({
        wall: wallFor(zoneSim),
        sim: zoneSim,
        push: { title: 'In your zone — get ready', body: 'The bus is a street or two away.' },
      });
    }
    if (i === yourStop) {
      events.push({
        wall: legStartW + 2500,
        sim: legStartT,
        view: 'admin',
        guide: 'Your office sees the whole run as it happens: who’s on board, who’s absent, where every bus is.',
      });
    }
  }

  // ── School ────────────────────────────────────────────────────────────────
  const onBoard = stops.flatMap((s) => s.kids).filter((k) => !k.absent).length;
  events.push({
    wall: w,
    sim: t,
    atStop: stops.length,
    view: 'parent',
    feed: `Arrived at ${school.name} — ${onBoard} on board, all accounted for`,
    push: { title: `${first(yourKid)} is at school`, body: `Arrived ${clockLabel(t)}. Have a good day.` },
    guide: `Every child accounted for at ${clockLabel(t)}. That’s the run, every school day — and parents stop calling your office to ask where the bus is.`,
  });
  dwell(length, 6_000, 60);

  events.sort((a, b) => a.wall - b.wall);
  const total = w;

  const segAt = (wall: number) => {
    const c = Math.max(0, Math.min(total, wall));
    return segs.find((s) => c <= s.w1) ?? segs[segs.length - 1];
  };
  const sAt = (wall: number) => {
    const s = segAt(wall);
    if (!s.drive) return s.s0;
    const k = Math.max(0, Math.min(1, (wall - s.w0) / (s.w1 - s.w0)));
    return s.s0 + (s.s1 - s.s0) * ease(k);
  };
  const simAt = (wall: number) => {
    const s = segAt(wall);
    const k = Math.max(0, Math.min(1, (wall - s.w0) / Math.max(1, s.w1 - s.w0)));
    return s.t0 + (s.t1 - s.t0) * k;
  };
  const posAt = (wall: number) => along(road, sAt(wall)).pos;

  return { total, events, sAt, simAt, posAt, length };
}
