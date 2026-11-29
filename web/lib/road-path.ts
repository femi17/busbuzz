/**
 * Road geometry for the live map, so the bus follows the street instead of
 * cutting across buildings between GPS fixes.
 *
 * GPS pings arrive every ~10s (80m+ apart at street speed). Joining them with
 * straight lines cuts every corner. Instead we fetch the road route between
 * the route's stops once (Mapbox Directions, cached in localStorage), then:
 *   - each glide between two fixes runs ALONG that road when both fixes sit on
 *     it, and falls back to a straight line when the bus is off-route;
 *   - the travelled trail is drawn along the road the same way.
 *
 * The leg rules mirror scripts/demo-simulate.mjs (shortest driving route,
 * walking profile if driving is a silly detour, straight line last), so the
 * demo bus and this path agree exactly. Coordinates are [lng, lat].
 */

export type LngLat = [number, number];

// Public pk. token (also baked into the edge functions). Env overrides.
const TOKEN =
  process.env.NEXT_PUBLIC_MAPBOX_TOKEN ||
  'pk.eyJ1Ijoib2R1b2xhZmVtaSIsImEiOiJjbXB2MzNsNjIwbWs3MnFzZmw3cnVnbzRqIn0.tYTtzTVfJJQZsKsE_aLUWA';
const CACHE_PREFIX = 'bb-road-v1:';

/** A fix further than this from the road is treated as off-route. */
const SNAP_M = 40;

export function metres(a: LngLat, b: LngLat): number {
  const dx = (b[0] - a[0]) * 111_320 * Math.cos((a[1] * Math.PI) / 180);
  const dy = (b[1] - a[1]) * 110_540;
  return Math.hypot(dx, dy);
}

export function bearingDeg(a: LngLat, b: LngLat): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const [lng1, lat1] = [toRad(a[0]), toRad(a[1])];
  const [lng2, lat2] = [toRad(b[0]), toRad(b[1])];
  const y = Math.sin(lng2 - lng1) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(lng2 - lng1);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

async function directionsLeg(a: LngLat, b: LngLat, profile: 'driving' | 'walking') {
  const res = await fetch(
    `https://api.mapbox.com/directions/v5/mapbox/${profile}/${a[0]},${a[1]};${b[0]},${b[1]}` +
      `?alternatives=true&geometries=geojson&overview=full&access_token=${TOKEN}`,
  );
  if (!res.ok) throw new Error(`directions ${res.status}`);
  const json = (await res.json()) as {
    routes?: Array<{ distance: number; geometry: { coordinates: LngLat[] } }>;
  };
  const routes = (json.routes ?? []).filter((r) => r.geometry?.coordinates?.length >= 2);
  routes.sort((x, y) => x.distance - y.distance);
  return routes[0] ?? null;
}

/** Road polyline through `stops` in order, or null if it can't be fetched. */
export async function fetchRoadPath(stops: LngLat[]): Promise<LngLat[] | null> {
  if (stops.length < 2) return null;
  const key = CACHE_PREFIX + stops.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(';');
  try {
    const hit = localStorage.getItem(key);
    if (hit) return JSON.parse(hit) as LngLat[];
  } catch {
    // storage blocked — just refetch
  }

  const out: LngLat[] = [];
  try {
    for (let i = 1; i < stops.length; i++) {
      const A = stops[i - 1];
      const B = stops[i];
      const straight = metres(A, B);
      // A stop pinned on a one-way/dead-end street can come back as a huge
      // detour; then try the walking network, then give up (straight line).
      const sane = (d: number) => d <= Math.max(3.5 * straight, straight + 1000);
      let pts: LngLat[] = [A, B];
      for (const profile of ['driving', 'walking'] as const) {
        const r = await directionsLeg(A, B, profile);
        if (r && sane(r.distance)) {
          pts = r.geometry.coordinates.slice();
          pts[0] = A;
          pts[pts.length - 1] = B;
          break;
        }
      }
      out.push(...(i === 1 ? pts : pts.slice(1)));
    }
  } catch {
    return null; // offline / rate-limited — don't cache a half path
  }

  try {
    localStorage.setItem(key, JSON.stringify(out));
  } catch {
    // quota / private mode — fine
  }
  return out;
}

/** A polyline you can project onto and walk along, in metres. */
export class RoadPath {
  private pts: LngLat[];
  private xy: Array<[number, number]>;
  private cum: number[];
  readonly length: number;

  constructor(points: LngLat[]) {
    this.pts = points;
    const lat0 = points[0]?.[1] ?? 0;
    const kx = 111_320 * Math.cos((lat0 * Math.PI) / 180);
    const ky = 110_540;
    this.xy = points.map(([lng, lat]) => [lng * kx, lat * ky]);
    this.cum = [0];
    for (let i = 1; i < this.xy.length; i++) {
      const [x0, y0] = this.xy[i - 1];
      const [x1, y1] = this.xy[i];
      this.cum.push(this.cum[i - 1] + Math.hypot(x1 - x0, y1 - y0));
    }
    this.length = this.cum[this.cum.length - 1] ?? 0;
    this.kx = kx;
    this.ky = ky;
  }
  private kx: number;
  private ky: number;

  /** Nearest point on the road: distance along it (s) and off it (d). */
  project(p: LngLat): { s: number; d: number } {
    const px = p[0] * this.kx;
    const py = p[1] * this.ky;
    let best = { s: 0, d: Infinity };
    for (let i = 1; i < this.xy.length; i++) {
      const [x0, y0] = this.xy[i - 1];
      const [x1, y1] = this.xy[i];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / len2));
      const d = Math.hypot(px - (x0 + dx * t), py - (y0 + dy * t));
      if (d < best.d) best = { s: this.cum[i - 1] + Math.sqrt(len2) * t, d };
    }
    return best;
  }

  pointAt(s: number): LngLat {
    const c = Math.max(0, Math.min(this.length, s));
    let i = 1;
    while (i < this.cum.length - 1 && this.cum[i] < c) i++;
    const seg = this.cum[i] - this.cum[i - 1];
    const t = seg === 0 ? 0 : (c - this.cum[i - 1]) / seg;
    const a = this.pts[i - 1];
    const b = this.pts[i];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }

  /** The road between two along-distances, in travel order (s1 → s2). */
  slice(s1: number, s2: number): LngLat[] {
    const lo = Math.min(s1, s2);
    const hi = Math.max(s1, s2);
    const out: LngLat[] = [this.pointAt(lo)];
    for (let i = 0; i < this.cum.length; i++) {
      if (this.cum[i] > lo && this.cum[i] < hi) out.push(this.pts[i]);
    }
    out.push(this.pointAt(hi));
    return s1 <= s2 ? out : out.reverse();
  }

  /**
   * The road between two GPS fixes, or null when either fix is off the road
   * or following the road would be a silly detour (the bus took another way).
   */
  between(from: LngLat, to: LngLat): LngLat[] | null {
    if (this.pts.length < 2) return null;
    const a = this.project(from);
    const b = this.project(to);
    if (a.d > SNAP_M || b.d > SNAP_M) return null;
    const straight = metres(from, to);
    if (Math.abs(b.s - a.s) > Math.max(2.5 * straight, straight + 120)) return null;
    return this.slice(a.s, b.s);
  }
}

/** Polyline length in metres. */
export function polyLength(line: LngLat[]): number {
  let d = 0;
  for (let i = 1; i < line.length; i++) d += metres(line[i - 1], line[i]);
  return d;
}

/** Point `dist` metres along `line`, plus the heading of that stretch. */
export function along(line: LngLat[], dist: number): { pos: LngLat; seg: number } {
  let acc = 0;
  for (let i = 1; i < line.length; i++) {
    const d = metres(line[i - 1], line[i]);
    if (acc + d >= dist || i === line.length - 1) {
      const t = d === 0 ? 1 : Math.max(0, Math.min(1, (dist - acc) / d));
      const a = line[i - 1];
      const b = line[i];
      return { pos: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], seg: i };
    }
    acc += d;
  }
  return { pos: line[line.length - 1], seg: line.length - 1 };
}

/** The travelled trail, drawn along the road wherever consecutive fixes allow. */
export function snapTrail(points: LngLat[], path: RoadPath | null): LngLat[] {
  if (!path || points.length < 2) return points;
  const out: LngLat[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const road = path.between(points[i - 1], points[i]);
    if (road) {
      out[out.length - 1] = road[0]; // start from the fix's spot on the road
      out.push(...road.slice(1));
    } else out.push(points[i]);
  }
  return out;
}

// ── Admin: road path per route, from its stops in sequence ──────────────────
const routePathCache = new Map<string, Promise<RoadPath | null>>();

/** Road path for a route (cached for the page's lifetime), or null. */
export function loadRoutePath(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: { from: (t: string) => any },
  routeId: string,
): Promise<RoadPath | null> {
  const hit = routePathCache.get(routeId);
  if (hit) return hit;
  const p = (async () => {
    const { data } = await supabase
      .from('stops')
      .select('latitude, longitude, sequence')
      .eq('route_id', routeId)
      .order('sequence');
    const stops = ((data ?? []) as Array<{ latitude: number; longitude: number }>).map(
      (s) => [s.longitude, s.latitude] as LngLat,
    );
    const road = await fetchRoadPath(stops);
    return road ? new RoadPath(road) : null;
  })().catch(() => null);
  routePathCache.set(routeId, p);
  return p;
}
