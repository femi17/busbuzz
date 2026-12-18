import { fetchRoadPath, metres, type LngLat } from '../road-path';

/**
 * Self-serve demo: turn one school address into a believable morning run on
 * the prospect's OWN streets. Runs entirely in the browser — nothing touches
 * the BusBuzz database (busbuzz-dev is production), so anyone with the link
 * can run it as often as they like.
 *
 *   1. Probe 10 bearings ~3 km out with Mapbox reverse geocoding. A bearing
 *      whose nearest address is far away is water (Lagos lagoon) or bush.
 *   2. Take the best arc of 4 consecutive land bearings and spiral inward
 *      (4.2 → 1.7 km) so the bus sweeps through the catchment toward school.
 *   3. Each stop is a real address / landmark, named the way a parent would
 *      say it ("Adeniyi Jones Ave · Ikeja").
 *   4. Road-route stop → stop → school with the same leg rules as the live
 *      maps (lib/road-path.ts).
 *
 * Seeded from the coordinates, so the same school always gets the same run —
 * a proprietor who forwards the link to their board sees what they saw.
 */

// Public pk. token (same fallback as lib/road-path.ts). Env overrides.
const TOKEN =
  process.env.NEXT_PUBLIC_MAPBOX_TOKEN ||
  'pk.eyJ1Ijoib2R1b2xhZmVtaSIsImEiOiJjbXB2MzNsNjIwbWs3MnFzZmw3cnVnbzRqIn0.tYTtzTVfJJQZsKsE_aLUWA';

export type Kid = { name: string; absent?: boolean; yours?: boolean };
export type DemoStop = { name: string; area: string; pos: LngLat; kids: Kid[] };
export type DemoPlan = {
  school: { name: string; pos: LngLat };
  stops: DemoStop[];
  /** Road polyline: stops in order, then the school. [lng, lat]. */
  road: LngLat[];
  /** Metres along `road` for each stop, then the school. */
  stopS: number[];
};

export type Suggestion = { label: string; pos: LngLat };

export const YOUR_CHILD = 'Tomiwa Adeyemi';

/** Address autocomplete, Nigeria only, biased to Lagos. */
export async function suggestAddress(q: string, signal?: AbortSignal): Promise<Suggestion[]> {
  if (q.trim().length < 3) return [];
  const url =
    `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(q)}.json` +
    `?access_token=${TOKEN}&autocomplete=true&country=ng&limit=5&proximity=3.3792,6.5244&language=en`;
  try {
    const r = await fetch(url, { signal });
    if (!r.ok) return [];
    const j = (await r.json()) as { features?: Array<{ place_name: string; center: LngLat }> };
    return (j.features ?? []).map((f) => ({ label: f.place_name, pos: f.center }));
  } catch {
    return [];
  }
}

type Place = { pos: LngLat; name: string; area: string };

async function nearestPlace(p: LngLat, maxM = 900): Promise<Place | null> {
  const url =
    `https://api.mapbox.com/geocoding/v5/mapbox.places/${p[0]},${p[1]}.json` +
    `?types=address,poi&limit=1&language=en&access_token=${TOKEN}`;
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const j = (await r.json()) as {
      features?: Array<{ text: string; center: LngLat; context?: Array<{ id: string; text: string }> }>;
    };
    const f = j.features?.[0];
    if (!f || metres(f.center, p) > maxM) return null;
    const ctx = f.context ?? [];
    const area =
      ctx.find((c) => c.id.startsWith('neighborhood'))?.text ??
      ctx.find((c) => c.id.startsWith('locality'))?.text ??
      ctx.find((c) => c.id.startsWith('place'))?.text ??
      '';
    return { pos: f.center, name: tidy(f.text), area };
  } catch {
    return null;
  }
}

/** "Adeniyi Jones Avenue" → "Adeniyi Jones Ave" — what fits on a phone. */
function tidy(s: string): string {
  return s
    // Map data glues words in places: "G Close41st Roadfestac" → "G Close 41st Road"
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/\b(Road|Street|Avenue|Close|Crescent)[a-z]+\b/g, '$1')
    .replace(/\bStr\b/g, 'St')
    .replace(/\bAvenue\b/g, 'Ave')
    .replace(/\bStreet\b/g, 'St')
    .replace(/\bRoad\b/g, 'Rd')
    .replace(/\bCrescent\b/g, 'Cres')
    .replace(/\bClose\b/g, 'Cl');
}

function offset([lng, lat]: LngLat, bearing: number, km: number): LngLat {
  const b = (bearing * Math.PI) / 180;
  return [lng + (km * Math.sin(b)) / (111.32 * Math.cos((lat * Math.PI) / 180)), lat + (km * Math.cos(b)) / 110.54];
}

function seeded(pos: LngLat): () => number {
  let a = (Math.round(pos[0] * 1e4) * 73856093) ^ (Math.round(pos[1] * 1e4) * 19349663);
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Kids per stop. One reported absent (student_absences), and the visitor's
// "own" child sits at stop 3 so the parent alerts have room to build.
const ROSTER: Kid[][] = [
  [{ name: 'Chidi Okafor' }, { name: 'Zainab Bello', absent: true }],
  [{ name: 'Amaka Eze' }, { name: 'Daniel Etim' }],
  [{ name: YOUR_CHILD, yours: true }, { name: 'Halima Musa' }],
  [{ name: 'Tobi Lawal' }, { name: 'Ifeoluwa Ogunleye' }],
];

const BEARINGS = 10;
const PROBE_KM = 3;
const SPIRAL_KM = [4.2, 3.3, 2.5, 1.7];

export async function planRun(schoolName: string, school: LngLat): Promise<DemoPlan> {
  const rand = seeded(school);
  const base = rand() * 360;
  const bearingAt = (i: number) => (base + (i * 360) / BEARINGS) % 360;

  // 1. Which directions are land with real addresses?
  const probes = await Promise.all(
    Array.from({ length: BEARINGS }, (_, i) => nearestPlace(offset(school, bearingAt(i), PROBE_KM))),
  );

  // 2. Best window of 4 consecutive bearings.
  let bestStart = 0;
  let bestCount = -1;
  for (let i = 0; i < BEARINGS; i++) {
    let n = 0;
    for (let k = 0; k < 4; k++) if (probes[(i + k) % BEARINGS]) n++;
    if (n > bestCount) {
      bestCount = n;
      bestStart = i;
    }
  }

  // 3. Spiral in along that arc; fall back to the probe, then the raw point.
  const picks = await Promise.all(
    SPIRAL_KM.map(async (km, k) => {
      const i = (bestStart + k) % BEARINGS;
      const raw = offset(school, bearingAt(i), km);
      return (await nearestPlace(raw)) ?? probes[i] ?? { pos: raw, name: `Pickup ${k + 1}`, area: '' };
    }),
  );

  // Two stops can resolve to the same landmark on a sparse map — keep them apart.
  const places: Place[] = [];
  for (const p of picks) {
    if (places.some((q) => metres(q.pos, p.pos) < 350)) continue;
    if (metres(p.pos, school) < 600) continue;
    places.push(p);
  }
  if (places.length === 0) places.push({ pos: offset(school, base, 2.5), name: 'Pickup 1', area: '' });

  const stops: DemoStop[] = places.map((p, i) => ({
    name: p.name,
    area: p.area,
    pos: p.pos,
    kids: ROSTER[i] ?? [],
  }));
  // Whatever got merged, the visitor's child must still ride.
  if (!stops.some((s) => s.kids.some((k) => k.yours))) {
    stops[stops.length - 1].kids = [...stops[stops.length - 1].kids, { name: YOUR_CHILD, yours: true }];
  }

  // 4. Road route.
  const waypoints = [...stops.map((s) => s.pos), school];
  const road = (await fetchRoadPath(waypoints)) ?? waypoints;

  // Each waypoint is an exact vertex of the road (fetchRoadPath pins leg ends),
  // so walk forward to find its distance along.
  const stopS: number[] = [];
  let acc = 0;
  let wi = 0;
  for (let i = 0; i < road.length && wi < waypoints.length; i++) {
    if (i > 0) acc += metres(road[i - 1], road[i]);
    if (metres(road[i], waypoints[wi]) < 1) {
      stopS.push(acc);
      wi++;
    }
  }
  while (stopS.length < waypoints.length) stopS.push(acc);

  return { school: { name: schoolName, pos: school }, stops, road, stopS };
}
