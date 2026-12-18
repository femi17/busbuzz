import type { Marker } from 'maplibre-gl';
import type { RoadPath } from './road-path';
import { BusPlayback } from './bus-playback';

/**
 * Admin map bus marker — the same top-down school bus the parent app uses,
 * in the dashboard's navy + school-yellow, with an upright plate label.
 *
 * Motion is buffered "live TV" playback (lib/bus-playback.ts): the bus is
 * drawn about one ping behind live, gliding along the road between fixes by
 * their timestamps. It is never corrected, so it never hops or goes backwards.
 *
 * Create the MapLibre Marker with `subpixelPositioning: true`, or per-frame
 * motion is rounded to whole pixels and shimmers.
 * Styles live in app/globals.css under `.bb-bus`.
 */

type LngLat = [number, number];

const STOP_BELOW_MS = 2 / 3.6;
const MOVE_ABOVE_MS = 5 / 3.6;
const STOP_BELOW_KMH = 2;
const HEADING_TAU_MS = 250;

export const BUS_SVG = `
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
  /** Pass to `new maplibregl.Marker({ element, anchor: 'center', subpixelPositioning: true })`. */
  element: HTMLDivElement;
  /** Call once after creating the MapLibre Marker; `fixTime` = timestamp of the fix it was placed at. */
  attach(marker: Marker, fixTime?: number): void;
  /**
   * A new GPS fix. `fixTime` is the fix's own timestamp (epoch ms — the
   * driver phone's `timestamp` / `recorded_at`); defaults to arrival time.
   * `onFrame` gets every drawn position (used to follow the bus).
   */
  glideTo(to: LngLat, onFrame?: (pos: LngLat) => void, fixTime?: number): void;
  /** Where the bus is drawn right now. */
  position(): LngLat | null;
  setStatus(s: { speedKmh?: number | null; signalLost?: boolean }): void;
  /** The route's road, so motion follows the street. */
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

  const play = new BusPlayback();
  let marker: Marker | null = null;
  let onFrame: ((pos: LngLat) => void) | undefined;
  let raf: number | null = null;
  let lastFrame = 0;
  let playing = false; // has playback taken over from the reported speed?

  let heading = 0;
  let drawnHeading = Number.NaN;
  // "Doors open" ring follows what's DRAWN, not the (earlier) reported speed.
  let stopped = false;
  let signalLost = false;
  const setStopped = (v: boolean) => {
    if (v === stopped) return;
    stopped = v;
    element.classList.toggle('is-stopped', stopped && !signalLost);
  };

  const turnToward = (target: number, dt: number) => {
    let delta = target - (heading % 360);
    if (delta > 180) delta -= 360;
    if (delta < -180) delta += 360;
    heading += delta * (dt <= 0 ? 1 : 1 - Math.exp(-dt / HEADING_TAU_MS));
    if (Math.abs(heading - drawnHeading) < 0.2) return;
    drawnHeading = heading;
    body.style.transform = `rotate(${heading.toFixed(1)}deg)`;
  };

  const frame = (t: number) => {
    raf = null;
    const dt = lastFrame ? t - lastFrame : 16;
    lastFrame = t;
    const f = play.frame(dt);
    if (!marker || !f) return;
    marker.setLngLat(f.pos);
    onFrame?.(f.pos);
    if (f.bearing != null) turnToward(f.bearing, dt);
    if (!stopped && f.speed < STOP_BELOW_MS) setStopped(true);
    else if (stopped && f.speed > MOVE_ABOVE_MS) setStopped(false);
    if (f.active) raf = requestAnimationFrame(frame);
    else setStopped(true);
  };

  return {
    element,
    attach(m, fixTime) {
      marker = m;
      const ll = m.getLngLat();
      play.start([ll.lng, ll.lat], fixTime);
    },
    glideTo(to, cb, fixTime) {
      if (!marker) return;
      onFrame = cb ?? onFrame;
      if (reducedMotion()) {
        // No gliding: jump to each fix as it arrives.
        play.start(to, fixTime);
        marker.setLngLat(to);
        onFrame?.(to);
        return;
      }
      if (!play.addFix(to, fixTime)) return;
      playing = true;
      if (raf == null) {
        lastFrame = 0;
        raf = requestAnimationFrame(frame);
      }
    },
    setPath(p) {
      play.setPath(p);
    },
    position() {
      return play.position();
    },
    setStatus({ speedKmh, signalLost: lost }) {
      if (lost !== undefined) {
        signalLost = lost;
        element.classList.toggle('is-lost', lost);
        element.classList.toggle('is-stopped', stopped && !lost);
      }
      // Before any playback, the reported speed is all we have.
      if (speedKmh != null && !playing) setStopped(speedKmh < STOP_BELOW_KMH);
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
