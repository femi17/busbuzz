"use client";

import { useEffect, useRef } from "react";
import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { OSM_STYLE, collapseAttribution } from "../../lib/osm";
import { BUS_SVG } from "../components/LiveMap";
import track from "../track.module.css";

type LngLat = [number, number];

// A real 2.3 km school run through Lekki Phase 1, road-snapped once (Mapbox
// Directions) and baked in, so the sign-in screen makes no routing calls.
const ROUTE: LngLat[] = [
  [3.459, 6.43979], [3.45975, 6.43978], [3.45975, 6.44063], [3.46057, 6.44063],
  [3.46138, 6.44061], [3.46236, 6.44064], [3.46322, 6.4406], [3.46411, 6.44062],
  [3.46411, 6.43805], [3.46408, 6.43718], [3.46408, 6.43709], [3.46877, 6.43705],
  [3.47098, 6.43705], [3.47438, 6.43707], [3.47462, 6.43707], [3.47459, 6.43743],
  [3.47489, 6.43749],
];

const BOUNDS: [LngLat, LngLat] = [
  [3.4588, 6.4369],
  [3.4751, 6.4408],
];

const LOOP_MS = 34_000; // one drive from the first pin to "your stop"
const PAUSE_MS = 2_500; // parked at the stop before the run starts over
const TRAIL = "login-trail";
const PLAN = "login-plan";

const metres = (a: LngLat, b: LngLat) =>
  Math.hypot((b[0] - a[0]) * 110_570, (b[1] - a[1]) * 110_540);
const bearing = (a: LngLat, b: LngLat) =>
  (Math.atan2((b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180), b[1] - a[1]) * 180) / Math.PI;
const line = (coordinates: LngLat[]) => ({
  type: "Feature" as const,
  properties: {},
  geometry: { type: "LineString" as const, coordinates },
});

/**
 * The sign-in screen's backdrop: the same full-screen map, yellow bus and
 * trail as the Track screen, with the bus driving a real Lekki road to the
 * parent's stop on a loop. Purely decorative — not interactive, no data.
 */
export default function LoginMap({ insetBottom }: { insetBottom: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const insetRef = useRef(insetBottom);
  insetRef.current = insetBottom;

  useEffect(() => {
    let cancelled = false;
    let raf = 0;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // Cumulative distance along the route, for constant-speed playback.
    const cum = [0];
    for (let i = 1; i < ROUTE.length; i++) cum.push(cum[i - 1] + metres(ROUTE[i - 1], ROUTE[i]));
    const total = cum[cum.length - 1];
    const at = (d: number) => {
      let i = 1;
      while (i < ROUTE.length - 1 && cum[i] < d) i++;
      const a = ROUTE[i - 1];
      const b = ROUTE[i];
      const f = Math.min(1, Math.max(0, (d - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)));
      return { p: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f] as LngLat, i, h: bearing(a, b) };
    };

    (async () => {
      const maplibregl = (await import("maplibre-gl")).default;
      if (cancelled || !ref.current) return;
      const map = new maplibregl.Map({
        container: ref.current,
        style: OSM_STYLE,
        bounds: BOUNDS,
        fitBoundsOptions: { padding: { top: 90, bottom: insetRef.current + 30, left: 40, right: 40 } },
        interactive: false,
        attributionControl: false,
      });
      map.addControl(new maplibregl.AttributionControl({ compact: true }), "top-right");
      collapseAttribution(map);
      mapRef.current = map;

      const pin = (state: string) => {
        const el = document.createElement("div");
        el.className = track.stopPin;
        el.dataset.state = state;
        return el;
      };
      new maplibregl.Marker({ element: pin("upcoming") }).setLngLat(ROUTE[0]).addTo(map);
      new maplibregl.Marker({ element: pin("mine") }).setLngLat(ROUTE[ROUTE.length - 1]).addTo(map);

      const el = document.createElement("div");
      el.className = track.busMarker;
      el.innerHTML = BUS_SVG;
      const bus = new maplibregl.Marker({
        element: el,
        rotationAlignment: "map",
        subpixelPositioning: true,
      })
        .setLngLat(ROUTE[0])
        .addTo(map);

      map.on("load", () => {
        if (cancelled) return;
        map.addSource(PLAN, { type: "geojson", data: line(ROUTE) });
        map.addLayer({
          id: PLAN,
          type: "line",
          source: PLAN,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": "#1A1712",
            "line-width": 5,
            "line-opacity": 0.55,
            "line-dasharray": [0.6, 1.6],
          },
        });
        map.addSource(TRAIL, { type: "geojson", data: line([]) });
        map.addLayer({
          id: TRAIL,
          type: "line",
          source: TRAIL,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": "#F4B01A", "line-width": 5, "line-opacity": 0.95 },
        });

        const draw = (d: number, heading: number) => {
          const { p, i } = at(d);
          bus.setLngLat(p).setRotation(heading);
          (map.getSource(TRAIL) as GeoJSONSource | undefined)?.setData(
            line([...ROUTE.slice(0, i), p]),
          );
        };

        if (reduced) {
          const d = total * 0.62;
          draw(d, at(d).h);
          return;
        }

        let start = performance.now();
        let heading = at(0).h;
        let last = start;
        const frame = (now: number) => {
          const t = now - start;
          if (t > LOOP_MS + PAUSE_MS) {
            start = now;
            heading = at(0).h;
          }
          const d = total * Math.min(1, t / LOOP_MS);
          // Ease the heading round corners the way the Track screen does.
          const target = at(Math.min(total, d + 4)).h;
          const diff = ((target - heading + 540) % 360) - 180;
          heading += diff * (1 - Math.exp(-(now - last) / 250));
          last = now;
          draw(d, heading);
          raf = requestAnimationFrame(frame);
        };
        raf = requestAnimationFrame(frame);
      });
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, []);

  // Keep the route framed above the sign-in card as it grows (code step).
  useEffect(() => {
    mapRef.current?.fitBounds(
      BOUNDS,
      { padding: { top: 90, bottom: insetBottom + 30, left: 40, right: 40 }, duration: 600 },
    );
  }, [insetBottom]);

  // Inline position: MapLibre's own CSS sets .maplibregl-map to relative.
  return <div ref={ref} style={{ position: "absolute", inset: 0 }} aria-hidden="true" />;
}
