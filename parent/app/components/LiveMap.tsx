"use client";

import { useEffect, useRef, useState } from "react";
import type { GeoJSONSource, Map as MapLibreMap, Marker } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { OSM_STYLE, collapseAttribution } from "../../lib/osm";
import { RoadPath, fetchRoadPath, snapTrail, type LngLat } from "../../lib/road-path";
import { BusPlayback } from "../../lib/bus-playback";
import styles from "../track.module.css";

export type MapStop = {
  id: string;
  name: string;
  lngLat: LngLat;
  /** done = bus has passed it · next = heading there · mine = this child's stop */
  state: "done" | "next" | "mine" | "upcoming";
};

const LAGOS: LngLat = [3.3792, 6.5244];
const BREADCRUMB_SOURCE = "trip-breadcrumb";
const PLAN_SOURCE = "route-plan";
const FOLLOW_ZOOM = 15.5;
const STOPPED_KMH = 3;
// "Doors open" ring follows the DRAWN bus (playback runs behind live).
const STOP_BELOW_MS = 2 / 3.6;
const MOVE_ABOVE_MS = 5 / 3.6;
const HEADING_TAU_MS = 250;
// After the parent pans away, hand the camera back to the bus this long
// after they let go — the bus never quietly drives off-screen.
const RESUME_FOLLOW_MS = 8000;
// Redraw the trail behind the gliding bus at most this often.
const TRAIL_FRAME_MS = 120;

/** Top-down Lagos "danfo"-yellow school bus, nose pointing up (north). */
export const BUS_SVG = `
<svg width="30" height="52" viewBox="0 0 30 52" aria-hidden="true">
  <rect x="3" y="2" width="24" height="48" rx="7" fill="#1A1712" opacity=".18" transform="translate(1.5 2)"/>
  <rect x="3" y="2" width="24" height="48" rx="7" fill="#F4B01A" stroke="#1A1712" stroke-width="2"/>
  <rect x="6.5" y="5.5" width="17" height="8" rx="2.5" fill="#1A1712"/>
  <rect x="3.6" y="19" width="2.6" height="24" rx="1.2" fill="#1A1712"/>
  <rect x="23.8" y="19" width="2.6" height="24" rx="1.2" fill="#1A1712"/>
  <rect x="9" y="18" width="12" height="2" rx="1" fill="#D9930A"/>
  <rect x="9" y="30" width="12" height="2" rx="1" fill="#D9930A"/>
  <rect x="8" y="44" width="14" height="3" rx="1.5" fill="#1A1712"/>
</svg>`;

const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const lineFeature = (coordinates: LngLat[]) => ({
  type: "Feature" as const,
  properties: {},
  geometry: { type: "LineString" as const, coordinates },
});

/**
 * Live bus map — free OpenStreetMap tiles through MapLibre GL.
 *
 * The bus moves by buffered "live TV" playback (lib/bus-playback.ts): drawn
 * about one ping behind live, gliding ALONG THE ROAD between fixes by their
 * timestamps, never corrected, so it can't hop, stall or go backwards. It
 * turns smoothly to face the road, and the trail ends exactly at the bus. The camera follows it; if the
 * parent pans away, following resumes by itself a few seconds after they let go.
 *
 * Coordinate order is [lng, lat].
 */
export default function LiveMap({
  bus,
  destination,
  speedKmh,
  stops = [],
  breadcrumb = [],
  updatedAt = null,
  fixTime = null,
  full = false,
  idle = false,
  insetTop = 0,
  insetBottom = 0,
}: {
  bus: LngLat | null;
  destination: LngLat | null;
  speedKmh: number | null;
  stops?: MapStop[];
  breadcrumb?: LngLat[];
  updatedAt?: number | null;
  /** Timestamp of the fix in `bus` (the phone's own clock), for smooth playback. */
  fixTime?: number | null;
  /** Fill the screen (the live Track screen) with HUD overlays on top. */
  full?: boolean;
  /** No trip running: show the route + stop only, no live/GPS tag. */
  idle?: boolean;
  /** Pixels hidden under the HUD at the top / the sheet + tab bar at the bottom (full mode). */
  insetTop?: number;
  insetBottom?: number;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const libRef = useRef<typeof import("maplibre-gl") | null>(null);
  const busMarkerRef = useRef<Marker | null>(null);
  const busBodyRef = useRef<HTMLDivElement | null>(null);
  const stopMarkersRef = useRef<Map<string, { marker: Marker; el: HTMLDivElement }>>(new Map());
  const shownRef = useRef<LngLat | null>(null);
  const lastTargetRef = useRef<LngLat | null>(null);
  const rafRef = useRef<number | null>(null);
  const headingRef = useRef<number>(0);
  const playRef = useRef<BusPlayback>(new BusPlayback());
  const stoppedRef = useRef(false);
  const fixTimeRef = useRef<number | null>(fixTime);
  fixTimeRef.current = fixTime;
  const followRef = useRef(true);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasFramedRef = useRef(false);
  const pathRef = useRef<RoadPath | null>(null);
  const breadcrumbRef = useRef<LngLat[]>(breadcrumb);
  breadcrumbRef.current = breadcrumb;
  // Trail = the history up to where playback started (snapped to the road)
  // + what playback has drawn since, so the line always ends at the bus.
  const historyCountRef = useRef(0);
  const trailHistoryRef = useRef<LngLat[]>([]);
  const [ready, setReady] = useState(false);
  const [following, setFollowing] = useState(true);
  const [agoText, setAgoText] = useState<string | null>(null);

  // Full screen: keep the camera's centre (the followed bus) in the visible
  // gap between the HUD and the bottom sheet.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || !full) return;
    map.setPadding({ top: insetTop, bottom: insetBottom, left: 0, right: 0 });
  }, [ready, full, insetTop, insetBottom]);

  const busLng = bus?.[0] ?? null;
  const busLat = bus?.[1] ?? null;
  const stopsKey = stops.map((s) => `${s.lngLat[0]},${s.lngLat[1]}`).join(";");
  const stopsStateKey = stops.map((s) => `${s.id}:${s.state}`).join("|");

  function setTrail(coords: LngLat[]) {
    const src = mapRef.current?.getSource(BREADCRUMB_SOURCE) as GeoJSONSource | undefined;
    src?.setData(lineFeature(coords));
  }

  function recomputeTrail() {
    const pts = breadcrumbRef.current;
    const n = historyCountRef.current || pts.length;
    trailHistoryRef.current = snapTrail(pts.slice(0, n), pathRef.current);
  }

  function drawTrail() {
    const live = playRef.current.trail();
    setTrail(live.length ? [...trailHistoryRef.current, ...live.slice(1)] : trailHistoryRef.current);
  }

  function followBus() {
    if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
    resumeTimerRef.current = null;
    followRef.current = true;
    setFollowing(true);
    const map = mapRef.current;
    const pos = shownRef.current;
    if (map && pos) map.easeTo({ center: pos, zoom: Math.max(map.getZoom(), 14), duration: 700 });
  }

  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;
    const stopMarkers = stopMarkersRef.current;

    (async () => {
      const maplibregl = (await import("maplibre-gl")).default;
      if (cancelled || !containerRef.current) return;
      libRef.current = maplibregl;
      const map = new maplibregl.Map({
        container: containerRef.current,
        style: OSM_STYLE,
        center: bus ?? destination ?? LAGOS,
        zoom: 13,
        attributionControl: false,
      });
      // OSM tiles require visible attribution — compact so it stays out of the way.
      map.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-right");
      collapseAttribution(map);
      mapRef.current = map;

      // The parent took over the camera: pause following, and hand it back
      // to the bus a few seconds after they let go.
      map.on("dragstart", () => {
        if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
        followRef.current = false;
        setFollowing(false);
      });
      map.on("dragend", () => {
        if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = setTimeout(() => {
          if (!cancelled && !followRef.current) followBus();
        }, RESUME_FOLLOW_MS);
      });

      map.on("load", () => {
        if (cancelled) return;
        // The road still to drive: faint dashes under the yellow trail.
        map.addSource(PLAN_SOURCE, { type: "geojson", data: lineFeature([]) });
        map.addLayer({
          id: `${PLAN_SOURCE}-line`,
          type: "line",
          source: PLAN_SOURCE,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": "#1A1712",
            "line-width": 4,
            "line-opacity": 0.28,
            "line-dasharray": [0.6, 1.6],
          },
        });
        map.addSource(BREADCRUMB_SOURCE, { type: "geojson", data: lineFeature([]) });
        map.addLayer({
          id: `${BREADCRUMB_SOURCE}-line`,
          type: "line",
          source: BREADCRUMB_SOURCE,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": "#F4B01A", "line-width": 5, "line-opacity": 0.9 },
        });
        setReady(true);
      });
    })();

    return () => {
      cancelled = true;
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
      busMarkerRef.current = null;
      busBodyRef.current = null;
      shownRef.current = null;
      lastTargetRef.current = null;
      hasFramedRef.current = false;
      stopMarkers.clear();
      mapRef.current?.remove();
      mapRef.current = null;
      setReady(false);
    };
    // The map instance is created once; live updates flow through the
    // effects below rather than re-instantiating it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Road geometry for this route — fetched once, then cached on the phone.
  useEffect(() => {
    if (!ready || !stopsKey) return;
    let cancelled = false;
    const pts = stopsKey.split(";").map((p) => p.split(",").map(Number) as LngLat);
    fetchRoadPath(pts).then((road) => {
      if (cancelled || !road || !mapRef.current) return;
      pathRef.current = new RoadPath(road);
      playRef.current.setPath(pathRef.current);
      (mapRef.current.getSource(PLAN_SOURCE) as GeoJSONSource | undefined)?.setData(lineFeature(road));
      recomputeTrail();
      if (rafRef.current == null) drawTrail();
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopsKey, ready]);

  // Stop pins: created once per stop, restyled as the bus progresses.
  useEffect(() => {
    const map = mapRef.current;
    const maplibregl = libRef.current;
    if (!map || !ready || !maplibregl) return;
    const live = new Set(stops.map((s) => s.id));
    for (const [id, { marker }] of stopMarkersRef.current) {
      if (!live.has(id)) {
        marker.remove();
        stopMarkersRef.current.delete(id);
      }
    }
    for (const s of stops) {
      let entry = stopMarkersRef.current.get(s.id);
      if (!entry) {
        const el = document.createElement("div");
        el.className = styles.stopPin;
        el.title = s.name;
        el.setAttribute("aria-label", s.name);
        const marker = new maplibregl.Marker({ element: el }).setLngLat(s.lngLat).addTo(map);
        entry = { marker, el };
        stopMarkersRef.current.set(s.id, entry);
      }
      // data-state, not className: MapLibre's own marker classes live on
      // this element and overwriting className would unposition the pin.
      entry.el.dataset.state = s.state;
    }

    // First paint: show the whole route so the parent sees where the bus
    // is going before it starts following the bus up close.
    if (!hasFramedRef.current && stops.length > 1 && !shownRef.current) {
      const b = new maplibregl.LngLatBounds();
      stops.forEach((s) => b.extend(s.lngLat));
      map.fitBounds(b, { padding: 36, maxZoom: 15, duration: 0 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopsStateKey, stopsKey, ready]);

  // History trail (before the bus was first drawn): recompute while the bus
  // hasn't appeared yet; after that, playback draws the trail.
  useEffect(() => {
    if (!ready || busMarkerRef.current) return;
    recomputeTrail();
    drawTrail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [breadcrumb, ready]);

  // Feed each NEW GPS fix to playback; the frame loop draws the bus.
  useEffect(() => {
    const map = mapRef.current;
    const maplibregl = libRef.current;
    if (!map || !ready || !maplibregl || busLng == null || busLat == null) return;
    const to: LngLat = [busLng, busLat];
    const prev = lastTargetRef.current;
    if (prev && prev[0] === to[0] && prev[1] === to[1]) return;
    lastTargetRef.current = to;
    const play = playRef.current;
    const reduced = prefersReducedMotion();

    if (!busMarkerRef.current) {
      const el = document.createElement("div");
      el.className = styles.busMarker;
      const body = document.createElement("div");
      body.className = styles.busBody;
      body.innerHTML = BUS_SVG;
      el.appendChild(body);
      busBodyRef.current = body;
      busMarkerRef.current = new maplibregl.Marker({
        element: el,
        rotationAlignment: "map",
        subpixelPositioning: true,
      })
        .setLngLat(to)
        .addTo(map);
      shownRef.current = to;
      hasFramedRef.current = true;
      play.start(to, fixTimeRef.current ?? undefined);
      historyCountRef.current = breadcrumbRef.current.length;
      recomputeTrail();
      // Face along the trail when there is one.
      const h = trailHistoryRef.current;
      const before = h.length >= 2 ? h[h.length - 2] : null;
      if (before) {
        const dx = (to[0] - before[0]) * Math.cos((to[1] * Math.PI) / 180);
        const dy = to[1] - before[1];
        if (Math.abs(dx) + Math.abs(dy) > 3e-5) {
          headingRef.current = (Math.atan2(dx, dy) * 180) / Math.PI;
          body.style.transform = `rotate(${headingRef.current.toFixed(1)}deg)`;
        }
      }
      stoppedRef.current = speedKmh != null && speedKmh < STOPPED_KMH;
      el.classList.toggle(styles.busStopped, stoppedRef.current);
      drawTrail();
      map.flyTo({ center: to, zoom: FOLLOW_ZOOM, duration: reduced ? 0 : 1400 });
      return;
    }

    if (reduced) {
      // No gliding: jump to each fix.
      play.start(to, fixTimeRef.current ?? undefined);
      historyCountRef.current = breadcrumbRef.current.length;
      recomputeTrail();
      shownRef.current = to;
      busMarkerRef.current.setLngLat(to);
      if (followRef.current) map.jumpTo({ center: to });
      drawTrail();
      return;
    }

    if (!play.addFix(to, fixTimeRef.current ?? undefined)) return;
    if (rafRef.current != null) return; // the loop is already running

    let last = 0;
    let lastTrailAt = 0;
    const step = (t: number) => {
      rafRef.current = null;
      const dt = last ? t - last : 16;
      last = t;
      const f = play.frame(dt);
      const marker = busMarkerRef.current;
      if (!f || !marker) return;
      shownRef.current = f.pos;
      marker.setLngLat(f.pos);
      if (followRef.current) mapRef.current?.jumpTo({ center: f.pos });

      // Ease toward the road's direction (no per-vertex snapping).
      const body = busBodyRef.current;
      if (body && f.bearing != null) {
        let delta = f.bearing - (headingRef.current % 360);
        if (delta > 180) delta -= 360;
        if (delta < -180) delta += 360;
        const next = headingRef.current + delta * (1 - Math.exp(-dt / HEADING_TAU_MS));
        if (Math.abs(next - headingRef.current) > 0.1) {
          headingRef.current = next;
          body.style.transform = `rotate(${next.toFixed(1)}deg)`;
        }
      }

      if (!stoppedRef.current && f.speed < STOP_BELOW_MS) stoppedRef.current = true;
      else if (stoppedRef.current && f.speed > MOVE_ABOVE_MS) stoppedRef.current = false;
      if (!f.active) stoppedRef.current = true;
      marker.getElement().classList.toggle(styles.busStopped, stoppedRef.current);

      if (!f.active || t - lastTrailAt > TRAIL_FRAME_MS) {
        lastTrailAt = t;
        drawTrail();
      }
      if (f.active) rafRef.current = requestAnimationFrame(step);
    };
    rafRef.current = requestAnimationFrame(step);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busLng, busLat, ready]);

  // "updated Xs ago" — ticks every second off the last ping time.
  useEffect(() => {
    if (updatedAt == null) {
      setAgoText(null);
      return;
    }
    const tick = () => {
      const s = Math.max(0, Math.round((Date.now() - updatedAt) / 1000));
      setAgoText(s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m ago`);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [updatedAt]);

  return (
    <div
      className={full ? `${styles.map} ${styles.mapFull}` : styles.map}
      style={full ? ({ "--inset-bottom": `${insetBottom}px` } as React.CSSProperties) : undefined}
    >
      <div ref={containerRef} style={{ position: "absolute", inset: 0 }} />

      {/* Full screen: plain ground colour while tiles load — the sketch
          only reads at card size. */}
      {!ready && !full && <FallbackMap />}

      {!full && speedKmh != null && (
        <div className={styles.speed}>
          {speedKmh < STOPPED_KMH ? "Stopped" : `${Math.round(speedKmh)} km/h`}
        </div>
      )}
      {!following && bus && (
        <button type="button" className={styles.followBtn} onClick={followBus}>
          Follow bus
        </button>
      )}
      {!idle && (
        <div className={styles.maptag}>
          <span className={styles.livedot} />
          {agoText ? `LIVE · updated ${agoText}` : "LIVE · waiting for GPS"}
        </div>
      )}
    </div>
  );
}

/** Stylised route render shown until the first OSM tiles load. */
function FallbackMap() {
  return (
    <svg className={styles.fallback} viewBox="0 0 390 240" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <rect width="390" height="240" fill="#EDE7D7" />
      <g stroke="#DDD3BE" strokeWidth="7" fill="none" strokeLinecap="round">
        <path d="M-10 60 H400" />
        <path d="M-10 150 H400" />
        <path d="M70 -10 V250" />
        <path d="M260 -10 V250" />
      </g>
      <g stroke="#CFC4AC" strokeWidth="3" fill="none">
        <path d="M-10 105 H400" />
        <path d="M160 -10 V250" />
      </g>
      <path
        d="M40 30 C 120 60, 90 130, 180 140 S 300 200, 350 210"
        fill="none"
        stroke="#1A1712"
        strokeWidth="5"
        strokeLinecap="round"
        strokeDasharray="1 12"
      />
      <path
        d="M40 30 C 120 60, 90 130, 155 138"
        fill="none"
        stroke="#F4B01A"
        strokeWidth="6"
        strokeLinecap="round"
      />
      <circle cx="40" cy="30" r="6" fill="#1A1712" />
      <circle cx="350" cy="210" r="7" fill="#fff" stroke="#1A1712" strokeWidth="4" />
      <g transform="translate(155,138)">
        <circle r="17" fill="#F4B01A" opacity="0.25" />
        <circle r="11" fill="#F4B01A" stroke="#fff" strokeWidth="3" />
        <rect x="-5" y="-4" width="10" height="8" rx="1.5" fill="#1A1712" />
      </g>
    </svg>
  );
}
