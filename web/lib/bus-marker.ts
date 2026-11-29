import type { Marker } from 'maplibre-gl';

/**
 * Admin map bus marker — the same top-down school bus the parent app uses,
 * in the dashboard's navy + school-yellow, with an upright plate label.
 *
 * The bus GLIDES between GPS fixes: each new fix animates from wherever the
 * bus is currently drawn to the new point over the time the previous gap
 * took (~10s for the driver app), so it moves continuously instead of
 * hopping every ping. It turns to face its direction of travel.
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
      const now = performance.now();
      const from = shown ?? to;
      const gap = now - lastFixAt;
      lastFixAt = now;

      // Face the road — ignore GPS jitter at a standstill; turn the short way.
      if (metres(from, to) > 4) {
        let delta = bearingDeg(from, to) - (heading % 360);
        if (delta > 180) delta -= 360;
        if (delta < -180) delta += 360;
        heading += delta;
        body.style.transform = `rotate(${heading}deg)`;
      }

      if (raf != null) cancelAnimationFrame(raf);
      const duration = reducedMotion() ? 0 : Math.min(MAX_GLIDE_MS, Math.max(MIN_GLIDE_MS, gap));
      const start = now;
      const step = (t: number) => {
        const k = duration === 0 ? 1 : Math.min(1, (t - start) / duration);
        const pos: LngLat = [from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k];
        shown = pos;
        marker?.setLngLat(pos);
        onFrame?.(pos);
        raf = k < 1 ? requestAnimationFrame(step) : null;
      };
      raf = requestAnimationFrame(step);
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
