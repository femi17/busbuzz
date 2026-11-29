// Move the demo fleet by driving the REAL BusBuzz pipeline — so the admin Live
// Map and parent notifications behave exactly as they would in production.
//
//   node scripts/demo-simulate.mjs            # one full run of every bus
//   node scripts/demo-simulate.mjs --loop     # keep looping (always-moving demo)
//   node scripts/demo-simulate.mjs --bus=1    # a single bus
//   node scripts/demo-simulate.mjs --speed=2  # 2x faster (rehearsals)
//
// Each bus behaves like a real school run:
//   • drives the actual ROADS between its stops (Mapbox Directions; falls back
//     to straight lines if no token / no route) at a Lagos-traffic pace,
//     easing off as it nears each stop
//   • reports GPS every 5s like the driver app (speed in km/h, same as the app)
//   • waits ~20s at every stop with speed 0 and BOARDS that stop's children
//     (mark-attendance → "Tomiwa has boarded the bus" push), then drops
//     everyone off at the school gate (last stop)
//
// It mints a real DRIVER session (the generateLink+verifyOtp dance
// driver-login does internally) and calls start-trip / gps-update /
// mark-attendance / end-trip. gps-update's geofence fires the "about 5
// minutes away", "in your zone — get ready" and "the bus is here" pushes
// to parents by itself.
//
// Ctrl+C cleanly ends any trips in progress so no bus is left "active".

import { createClient } from '@supabase/supabase-js';
import { ROUTES, routeId, busId, env } from './demo-config.mjs';

const { url, serviceKey, anonKey, mapboxToken } = env();
const admin = createClient(url, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

// ── Flags ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const LOOP = args.includes('--loop');
const SPEED = Number((args.find((a) => a.startsWith('--speed=')) || '').split('=')[1]) || 1;
const ONLY_BUS = Number((args.find((a) => a.startsWith('--bus=')) || '').split('=')[1]) || 0;

// ── Pace ─────────────────────────────────────────────────────────────────
const TICK_MS = 5000; // one GPS fix every 5s (gps-update rejects < 3s apart)
const CRUISE_KMH = 28 * SPEED; // typical Lagos residential-road pace
const SLOW_ZONE_M = 180; // ease off approaching a stop…
const SLOW_FACTOR = 0.5; // …to half speed
const DWELL_MS = Math.max(TICK_MS * 2, 20000 / SPEED); // doors open at each stop

let stopping = false;
const active = new Map(); // tripId -> { token, name }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function haversine(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

async function callFn(name, token, body) {
  let res;
  try {
    res = await fetch(`${url}/functions/v1/${name}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: anonKey,
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return { status: 0, json: { error: String(err) } };
  }
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// Mint a real driver access token the same way driver-login does: admin
// generateLink (magiclink) -> verifyOtp with the hashed token.
async function mintDriverToken(email) {
  const { data: link, error: linkErr } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email,
  });
  if (linkErr || !link?.properties?.hashed_token) {
    throw new Error(`generateLink failed for ${email}: ${linkErr?.message ?? 'no token'}`);
  }
  const userClient = createClient(url, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: v, error: otpErr } = await userClient.auth.verifyOtp({
    token_hash: link.properties.hashed_token,
    type: 'magiclink',
  });
  if (otpErr || !v?.session?.access_token) {
    throw new Error(`verifyOtp failed for ${email}: ${otpErr?.message ?? 'no session'}`);
  }
  return v.session.access_token;
}

// ── Road geometry ────────────────────────────────────────────────────────
const legCache = new Map(); // "lng,lat;lng,lat" -> [{lat,lng}...]

async function roadLeg(A, B) {
  const key = `${A.lng},${A.lat};${B.lng},${B.lat}`;
  if (legCache.has(key)) return legCache.get(key);
  let pts = [A, B];
  if (mapboxToken) {
    // Same rules as the parent app's lib/road-path.ts, so the bus drives
    // exactly the road the parent's map draws: the shortest driving route;
    // if that's a silly detour (a stop on a one-way / dead-end street), the
    // walking network; a straight line only as the last resort.
    const straight = haversine(A, B);
    const sane = (d) => d <= Math.max(3.5 * straight, straight + 1000);
    for (const profile of ['driving', 'walking']) {
      try {
        const res = await fetch(
          `https://api.mapbox.com/directions/v5/mapbox/${profile}/${key}` +
            `?alternatives=true&geometries=geojson&overview=full&access_token=${mapboxToken}`,
        );
        const json = await res.json();
        const best = (json?.routes ?? [])
          .filter((r) => r?.geometry?.coordinates?.length >= 2)
          .sort((x, y) => x.distance - y.distance)[0];
        if (best && sane(best.distance)) {
          pts = best.geometry.coordinates.map(([lng, lat]) => ({ lng, lat }));
          // Start/end exactly on the stops so the geofence sees them.
          pts[0] = A;
          pts[pts.length - 1] = B;
          break;
        }
      } catch {
        // try the next profile / straight line
      }
    }
  }
  legCache.set(key, pts);
  return pts;
}

// Walk a polyline, yielding one point every `stepFor(remainingToEnd)` metres.
function* walk(poly, stepFor) {
  const segLen = [];
  let total = 0;
  for (let i = 1; i < poly.length; i++) {
    const d = haversine(poly[i - 1], poly[i]);
    segLen.push(d);
    total += d;
  }
  let travelled = 0;
  while (travelled < total) {
    travelled = Math.min(total, travelled + stepFor(total - travelled));
    let acc = 0;
    for (let i = 0; i < segLen.length; i++) {
      if (acc + segLen[i] >= travelled) {
        const t = segLen[i] === 0 ? 1 : (travelled - acc) / segLen[i];
        const a = poly[i];
        const b = poly[i + 1];
        yield { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t, left: total - travelled };
        break;
      }
      acc += segLen[i];
    }
  }
}

// ── Trip lifecycle ───────────────────────────────────────────────────────
async function endActiveTripForBus(route, token) {
  const { data } = await admin
    .from('trips')
    .select('id')
    .eq('bus_id', busId(route.index))
    .eq('status', 'ACTIVE')
    .limit(1)
    .maybeSingle();
  if (data?.id) await callFn('end-trip', token, { tripId: data.id });
}

async function startTrip(route, token) {
  const body = { busId: busId(route.index), routeId: routeId(route.index), direction: 'MORNING' };
  let res = await callFn('start-trip', token, body);
  // Stale ACTIVE trip from a previous run — clear it and retry once.
  if (res.status === 409) {
    await endActiveTripForBus(route, token);
    res = await callFn('start-trip', token, body);
  }
  if (res.status !== 201 || !res.json?.data) {
    console.error(`✗ [${route.name}] start-trip failed (${res.status}):`, res.json?.error ?? res.json);
    return null;
  }
  const trip = res.json.data;
  return { id: trip.id, stops: trip.route?.stops ?? [] };
}

async function ping(route, token, tripId, point, speedKmh) {
  const res = await callFn('gps-update', token, {
    tripId,
    busId: busId(route.index),
    lat: point.lat,
    lng: point.lng,
    speed: speedKmh, // km/h — same unit the driver app sends
    timestamp: new Date().toISOString(),
    deviceId: route.bus.deviceId,
  });
  // 429 = "too soon since last ping" — harmless, just skip.
  if (res.status !== 200 && res.status !== 429) {
    console.error(`  ✗ [${route.name}] gps-update ${res.status}:`, res.json?.error ?? res.json);
  }
}

async function mark(route, token, tripId, student, status) {
  const res = await callFn('mark-attendance', token, { tripId, studentId: student.id, status });
  if (res.status >= 300) {
    console.error(`  ✗ [${route.name}] ${status} ${student.name}: ${res.json?.error ?? res.status}`);
  } else {
    console.log(`  [${route.name}] ${status === 'BOARDED' ? '↑ boarded' : '↓ dropped off'}: ${student.name}`);
  }
}

// Sit at a stop with the doors open, pinging speed 0 like a parked bus.
async function dwell(route, token, tripId, stop, onDoorsOpen) {
  const until = Date.now() + DWELL_MS;
  let first = true;
  while (!stopping && Date.now() < until) {
    await ping(route, token, tripId, stop, 0);
    if (first) {
      first = false;
      await onDoorsOpen();
    }
    await sleep(TICK_MS);
  }
}

async function driveRoute(route, token, trip) {
  const stops = [...trip.stops]
    .sort((a, b) => a.sequence - b.sequence)
    .map((s) => ({ id: s.id, lat: s.latitude, lng: s.longitude, name: s.name }));
  if (stops.length === 0) return;

  const { data: riders } = await admin
    .from('students')
    .select('id, name, stop_id')
    .eq('route_id', routeId(route.index))
    .eq('is_active', true);
  const onBoard = [];
  const lastIndex = stops.length - 1;

  const doorsOpen = async (i) => {
    if (i === lastIndex) {
      // School gate: everyone off.
      for (const s of onBoard.splice(0)) await mark(route, token, trip.id, s, 'DROPPED_OFF');
      return;
    }
    for (const s of (riders ?? []).filter((r) => r.stop_id === stops[i].id)) {
      await mark(route, token, trip.id, s, 'BOARDED');
      onBoard.push(s);
    }
  };

  console.log(`  [${route.name}] at ${stops[0].name}`);
  await dwell(route, token, trip.id, stops[0], () => doorsOpen(0));

  for (let i = 1; i < stops.length && !stopping; i++) {
    const leg = await roadLeg(stops[i - 1], stops[i]);
    const legKm = (haversineLen(leg) / 1000).toFixed(1);
    console.log(`  [${route.name}] → ${stops[i].name} (${legKm} km by road)`);

    for (const p of walk(leg, (left) => stepMetres(left))) {
      if (stopping) return;
      const kmh = left2kmh(p.left);
      await ping(route, token, trip.id, p, kmh);
      await sleep(TICK_MS);
    }
    if (stopping) return;
    console.log(`  [${route.name}] at ${stops[i].name}`);
    await dwell(route, token, trip.id, stops[i], () => doorsOpen(i));
  }
}

function haversineLen(poly) {
  let d = 0;
  for (let i = 1; i < poly.length; i++) d += haversine(poly[i - 1], poly[i]);
  return d;
}

// Speed for this tick: cruise ±12%, half speed in the last stretch to a stop.
function left2kmh(metresLeft) {
  const jitter = 0.88 + Math.random() * 0.24;
  const base = metresLeft < SLOW_ZONE_M ? CRUISE_KMH * SLOW_FACTOR : CRUISE_KMH;
  return Math.round(base * jitter * 10) / 10;
}
function stepMetres(metresLeft) {
  const kmh = metresLeft < SLOW_ZONE_M ? CRUISE_KMH * SLOW_FACTOR : CRUISE_KMH;
  return (kmh / 3.6) * (TICK_MS / 1000);
}

async function runBus(route) {
  const token = await mintDriverToken(route.driver.email);
  do {
    const trip = await startTrip(route, token);
    if (!trip) return;
    active.set(trip.id, { token, name: route.name });
    console.log(`▶ [${route.name}] trip started`);
    await driveRoute(route, token, trip);
    await callFn('end-trip', token, { tripId: trip.id });
    active.delete(trip.id);
    console.log(`■ [${route.name}] trip ended`);
    if (LOOP && !stopping) await sleep(15000);
  } while (LOOP && !stopping);
}

async function cleanup() {
  if (stopping) return;
  stopping = true;
  console.log('\nStopping — ending active trips…');
  await Promise.all(
    [...active.entries()].map(([tripId, { token }]) => callFn('end-trip', token, { tripId })),
  );
  process.exit(0);
}
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

// --stop: end every demo trip still marked ACTIVE (e.g. the terminal was
// closed instead of Ctrl+C — on Windows that skips the cleanup handler, and
// parents would keep seeing a bus "on the way").
async function stopAll() {
  let ended = 0;
  for (const route of ROUTES) {
    const { data } = await admin
      .from('trips')
      .select('id')
      .eq('bus_id', busId(route.index))
      .eq('status', 'ACTIVE');
    if (!data?.length) continue;
    const token = await mintDriverToken(route.driver.email);
    for (const t of data) {
      const res = await callFn('end-trip', token, { tripId: t.id });
      console.log(`${res.status < 300 ? '■' : '✗'} [${route.name}] ended trip ${t.id.slice(0, 8)}`);
      ended += 1;
    }
  }
  console.log(ended ? `\nEnded ${ended} demo trip(s).` : 'No demo trips were running.');
  process.exit(0);
}

async function main() {
  if (args.includes('--stop')) return stopAll();
  const routes = ONLY_BUS ? ROUTES.filter((r) => r.index === ONLY_BUS) : ROUTES;
  if (routes.length === 0) {
    console.error(`No route with index ${ONLY_BUS} (valid: 1–${ROUTES.length}).`);
    process.exit(1);
  }
  console.log(
    `Simulating ${routes.length} bus(es) at ~${CRUISE_KMH} km/h, ` +
      `${Math.round(DWELL_MS / 1000)}s at each stop` +
      `${mapboxToken ? ', following roads' : ', straight lines (no Mapbox token)'}` +
      `${LOOP ? ', looping' : ''}\n`,
  );
  // Stagger departures so the fleet doesn't move in lockstep.
  await Promise.all(routes.map((r, i) => sleep(i * 7000).then(() => runBus(r))));
  console.log('\nAll trips complete.');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
