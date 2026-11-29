import type { Marker } from 'maplibre-gl';
import { along, bearingDeg, metres, polyLength, type RoadPath } from './road-path';

/**
 * Admin map bus marker — the same top-down school bus the parent app uses,
 * in the dashboard's navy + school-yellow, with an upright plate label.
 *
 * The bus GLIDES between GPS fixes: each new fix animates from wherever the
 * bus is currently drawn to the new point over the time the previous gap
 * took (~10s for the driver app), so it moves continuously instead of
 * hopping every ping. It turns to face its direction of travel. Given the
 * route's road (setPath), it glides ALONG the road between fixes instead of
 * cutting straight across buildings.
 *
 * Styles live in app/globals.css under `.bb-bus`.
 */

type LngLat = [number, number];

const MIN_GLIDE_MS = 1200;
const MAX_GLIDE_MS = 11000;
const STOPPED_KMH = 3;

const BUS_SVG = `
<svg width="26" height="46" viewBox="0 0 30 52" aria-hidden="true">
  <rect x="3" y="2" width="24" height="48" rx="7" fill="#0C1E3D" opacity=".2" transform="translate(1.5 2)"/>
  <rect x="3" y="2" width="24" height="48" rx="7" fill="#FFC900" stroke="#0C1E3D" stroke-width="2.2"/>
  <rect x="6.5" y="5.5" width="17" height="8" rx="2.5" fill="#0C1E3D"/>
  <rect x="3.6" y="19" width="2.6" height="24" rx="1.2" fill="#0C1E3D"/>
  <rect x="23.8" y="19" width="2.6" height="24" rx="1.2" fill="#0C1E3D"/>
  <rect x="9" y="18" width="12" height="2" rx="1" fill="#E0A800"/>
  <rect x="9" y="30" width="12" height="2" rx="1" fill="#E0A800"/>
  <rect x="8" y="44" width="14" height="3" rx="1.5" fill="#0C1E3D"/>
</svg>`;

const reducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export type BusMarker = {
  /** Pass to `new maplibregl.Marker({ element, anchor: 'center' })`. */
  element: HTMLDivElement;
  /** Call once after creating the MapLibre Marker. */
  attach(marker: Marker): void;
  /** Glide to a new GPS fix. `onFrame` gets each animated position. */
  glideTo(to: LngLat, onFrame?: (pos: LngLat) => void): void;
  /** Where the bus is drawn right now (mid-glide included). */
  position(): LngLat | null;
  setStatus(s: { speedKmh?: number | null; signalLost?: boolean }): void;
  /** The route's road, so glides follow the street. */
  setPath(path: RoadPath | null): void;
  setLabel(text: string): void;
  destroy(): void;
};

export function createBusMarker(label: string): BusMarker {
  const element = document.createElement('div');
  element.className = 'bb-bus';
  element.style.cursor = 'pointer';
  const body = document.createElement('div');
  body.className = 'bb-bus-body';
  body.innerHTML = BUS_SVG;
  const plate = document.createElement('div');
  plate.className = 'bb-bus-plate';
  plate.textContent = label;
  element.append(body, plate);

  let marker: Marker | null = null;
  let shown: LngLat | null = null;
  let lastFixAt = 0;
  let raf: number | null = null;
  let heading = 0;
  let path: RoadPath | null = null;
  let lastTarget: LngLat | null = null;

  const face = (a: LngLat, b: LngLat) => {
    if (metres(a, b) <= 2) return;
    let delta = bearingDeg(a, b) - (heading % 360);
    if (delta > 180) delta -= 360;
    if (delta < -180) delta += 360;
    heading += delta;
    body.style.transform = `rotate(${heading}deg)`;
  };

  return {
    element,
    attach(m) {
      marker = m;
      const ll = m.getLngLat();
      shown = [ll.lng, ll.lat];
      lastFixAt = performance.now();
    },
    glideTo(to, onFrame) {
      if (!marker) return;
      // Same fix again (a re-poll) — keep gliding, don't restart.
      if (lastTarget && lastTarget[0] === to[0] && lastTarget[1] === to[1]) return;
      lastTarget = to;
      const now = performance.now();
      const from = shown ?? to;
      const gap = now - lastFixAt;
      lastFixAt = now;

      // Along the road when both points sit on it; a straight line otherwise.
      const line = path?.between(from, to) ?? [from, to];
      const total = polyLength(line);
      // Ignore GPS jitter at a standstill.
      if (total < 4) {
        return;
      }

      if (raf != null) cancelAnimationFrame(raf);
      const duration = reducedMotion() ? 0 : Math.min(MAX_GLIDE_MS, Math.max(MIN_GLIDE_MS, gap));
      const start = now;
      let seg = -1;
      const step = (t: number) => {
        const k = duration === 0 ? 1 : Math.min(1, Math.max(0, (t - start) / duration));
        const at = along(line, total * k);
        if (at.seg !== seg) {
          seg = at.seg;
          const a = line[seg - 1];
          const b = line[seg];
          if (a && b) face(a, b);
        }
        shown = at.pos;
        marker?.setLngLat(at.pos);
        onFrame?.(at.pos);
        raf = k < 1 ? requestAnimationFrame(step) : null;
      };
      raf = requestAnimationFrame(step);
    },
    setPath(p) {
      path = p;
    },
    position() {
      return shown;
    },
    setStatus({ speedKmh, signalLost }) {
      if (signalLost !== undefined) element.classList.toggle('is-lost', signalLost);
      if (speedKmh !== undefined) {
        element.classList.toggle('is-stopped', speedKmh != null && speedKmh < STOPPED_KMH);
      }
    },
    setLabel(text) {
      plate.textContent = text;
    },
    destroy() {
      if (raf != null) cancelAnimationFrame(raf);
      raf = null;
    },
  };
}
