"use client";

import { useEffect, useRef, useState } from "react";
import type { Map as MapLibreMap, Marker } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { OSM_STYLE, collapseAttribution } from "../../lib/osm";
import styles from "../track.module.css";

type LngLat = [number, number];

export type MapStop = {
  id: string;
  name: string;
  lngLat: LngLat;
  /** done = bus has passed it · next = heading there · mine = this child's stop */
  state: "done" | "next" | "mine" | "upcoming";
};

const LAGOS: LngLat = [3.3792, 6.5244];
const BREADCRUMB_SOURCE = "trip-breadcrumb";
const FOLLOW_ZOOM = 15.5;
// GPS pings arrive every ~10s; the bus glides between them. Clamp the glide
// so a long gap (app was backgrounded) doesn't crawl, and a burst doesn't snap.
const MIN_GLIDE_MS = 1200;
const MAX_GLIDE_MS = 11000;
const STOPPED_KMH = 3;

/** Top-down Lagos "danfo"-yellow school bus, nose pointing up (north). */
const BUS_SVG = `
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

function bearingDeg(a: LngLat, b: LngLat): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const [lng1, lat1] = [toRad(a[0]), toRad(a[1])];
  const [lng2, lat2] = [toRad(b[0]), toRad(b[1])];
  const y = Math.sin(lng2 - lng1) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(lng2 - lng1);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function metres(a: LngLat, b: LngLat): number {
  const dx = (b[0] - a[0]) * 111_320 * Math.cos((a[1] * Math.PI) / 180);
  const dy = (b[1] - a[1]) * 110_540;
  return Math.hypot(dx, dy);
}

const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Live bus map — free OpenStreetMap tiles through MapLibre GL.
 *
 * The bus glides from its last shown position to each new GPS fix over the
 * time the previous gap took, so it moves continuously like the real bus
 * instead of hopping every ping; it turns to face its direction of travel.
 * The camera follows until the parent drags the map ("Follow bus" re-enables).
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
}: {
  bus: LngLat | null;
  destination: LngLat | null;
  speedKmh: number | null;
  stops?: MapStop[];
  breadcrumb?: LngLat[];
  updatedAt?: number | null;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const busMarkerRef = useRef<Marker | null>(null);
  const busBodyRef = useRef<HTMLDivElement | null>(null);
  const stopMarkersRef = useRef<Map<string, { marker: Marker; el: HTMLDivElement }>>(new Map());
  const shownRef = useRef<LngLat | null>(null);
  const lastFixAtRef = useRef<number>(0);
  const rafRef = useRef<number | null>(null);
  const headingRef = useRef<number>(0);
  const followRef = useRef(true);
  const hasFramedRef = useRef(false);
  const [ready, setReady] = useState(false);
  const [following, setFollowing] = useState(true);
  const [agoText, setAgoText] = useState<string | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;
    const stopMarkers = stopMarkersRef.current;

    (async () => {
      const maplibregl = (await import("maplibre-gl")).default;
      if (cancelled || !containerRef.current) return;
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

      // The parent took over the camera — stop following until they ask again.
      map.on("dragstart", () => {
        followRef.current = false;
        setFollowing(false);
      });

      map.on("load", () => {
        if (cancelled) return;
        map.addSource(BREADCRUMB_SOURCE, {
          type: "geojson",
          data: { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [] } },
        });
        map.addLayer({
          id: `${BREADCRUMB_SOURCE}-line`,
          type: "line",
          source: BREADCRUMB_SOURCE,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": "#F4B01A", "line-width": 5, "line-opacity": 0.85 },
        });
        setReady(true);
      });
    })();

    return () => {
      cancelled = true;
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      busMarkerRef.current = null;
      busBodyRef.current = null;
      shownRef.current = null;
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

  // Stop pins: created once per stop, restyled as the bus progresses.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    (async () => {
      const maplibregl = (await import("maplibre-gl")).default;
      if (!mapRef.current) return;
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
    })();
  }, [stops, ready]);

  // Glide the bus to each new GPS fix.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || !bus) return;

    (async () => {
      const maplibregl = (await import("maplibre-gl")).default;
      if (!mapRef.current) return;
      const now = performance.now();

      if (!busMarkerRef.current) {
        const el = document.createElement("div");
        el.className = styles.busMarker;
        const body = document.createElement("div");
        body.className = styles.busBody;
        body.innerHTML = BUS_SVG;
        el.appendChild(body);
        busBodyRef.current = body;
        busMarkerRef.current = new maplibregl.Marker({ element: el, rotationAlignment: "map" })
          .setLngLat(bus)
          .addTo(map);
        shownRef.current = bus;
        lastFixAtRef.current = now;
        hasFramedRef.current = true;
        map.flyTo({ center: bus, zoom: FOLLOW_ZOOM, duration: prefersReducedMotion() ? 0 : 1400 });
        return;
      }

      const from = shownRef.current ?? bus;
      const to = bus;
      const gap = now - lastFixAtRef.current;
      lastFixAtRef.current = now;

      // Turn to face the road — only when it actually moved, so GPS jitter
      // at a standstill doesn't spin the bus. Take the short way round.
      if (metres(from, to) > 4 && busBodyRef.current) {
        const target = bearingDeg(from, to);
        let delta = target - (headingRef.current % 360);
        if (delta > 180) delta -= 360;
        if (delta < -180) delta += 360;
        headingRef.current += delta;
        busBodyRef.current.style.transform = `rotate(${headingRef.current}deg)`;
      }

      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      const duration = prefersReducedMotion()
        ? 0
        : Math.min(MAX_GLIDE_MS, Math.max(MIN_GLIDE_MS, gap));
      const start = now;

      const step = (t: number) => {
        const k = duration === 0 ? 1 : Math.min(1, (t - start) / duration);
        // Linear: a bus between pings travels at a roughly constant speed.
        const pos: LngLat = [from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k];
        shownRef.current = pos;
        busMarkerRef.current?.setLngLat(pos);
        if (followRef.current) mapRef.current?.setCenter(pos);
        if (k < 1) rafRef.current = requestAnimationFrame(step);
        else rafRef.current = null;
      };
      rafRef.current = requestAnimationFrame(step);
    })();
  }, [bus, ready]);

  // Waiting at a stop (doors open) vs. on the move.
  useEffect(() => {
    const el = busMarkerRef.current?.getElement();
    if (!el) return;
    el.classList.toggle(styles.busStopped, speedKmh != null && speedKmh < STOPPED_KMH);
  }, [speedKmh, bus]);

  // Keep the traveled-path line in sync.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const source = map.getSource(BREADCRUMB_SOURCE);
    if (source && "setData" in source) {
      (source as import("maplibre-gl").GeoJSONSource).setData({
        type: "Feature",
        properties: {},
        geometry: { type: "LineString", coordinates: breadcrumb },
      });
    }
  }, [breadcrumb, ready]);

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

  function followBus() {
    followRef.current = true;
    setFollowing(true);
    const pos = shownRef.current;
    if (pos) mapRef.current?.easeTo({ center: pos, zoom: FOLLOW_ZOOM, duration: 600 });
  }

  return (
    <div className={styles.map}>
      <div ref={containerRef} style={{ position: "absolute", inset: 0 }} />

      {!ready && <FallbackMap />}

      {speedKmh != null && (
        <div className={styles.speed}>
          {speedKmh < STOPPED_KMH ? "Stopped" : `${Math.round(speedKmh)} km/h`}
        </div>
      )}
      {!following && bus && (
        <button type="button" className={styles.followBtn} onClick={followBus}>
          Follow bus
        </button>
      )}
      <div className={styles.maptag}>
        <span className={styles.livedot} />
        {agoText ? `LIVE · updated ${agoText}` : "LIVE · waiting for GPS"}
      </div>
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
