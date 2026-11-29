import { bearingDeg, metres, type LngLat, type RoadPath } from './road-path';

/**
 * Bus motion as buffered playback, "live TV" style. The same model as Loota's
 * broadcast map (follow.ts + motion keyframes). The SAME FILE lives in
 * web/lib and parent/lib (parent/ is a standalone build): keep them identical.
 *
 *  - Every fix heard is joined to the previous one ALONG THE ROAD (the route's
 *    RoadPath; a straight line when off-route) and appended to a running
 *    track, with a keyframe (the fix's own timestamp, metres along).
 *  - Each frame the bus is drawn where it was at `now − delay`, interpolated
 *    between the keyframes on either side by their TIMESTAMPS. By then the
 *    next fix has usually arrived already, so the bus glides continuously and
 *    is never corrected: no hops, no sprint-then-stall, never backwards.
 *  - `delay` is measured: the ping gap plus the worst recent network
 *    lateness, eased so playback never skips.
 *  - If the feed stalls, the bus holds at the last fix. It never guesses
 *    ahead, so there is nothing to snap back from.
 *
 * Cost: the drawn bus runs about one ping (~10–12 s) behind real time.
 * DOM-free; the caller owns the marker and calls frame() from rAF.
 */

/** Further than this between two fixes is a jump (GPS glitch / new trip), not travel. */
const JUMP_M = 1500;
const DELAY_MIN_MS = 2000;
const DELAY_MAX_MS = 25000;
/** Gaps longer than this (signal loss) don't grow the delay; the bus just holds. */
const GAP_CAP_MS = 15000;
const DELAY_MARGIN_MS = 600;
/** Fixes closer than this are GPS jitter at a standstill. */
const JITTER_M = 4;
/** Keep the track (and the trail drawn from it) bounded. */
const MAX_TRACK_PTS = 4000;

/** Epoch-ms clock with sub-ms resolution. */
export const nowMs = () => performance.timeOrigin + performance.now();

type Key = { t: number; s: number }; // fix timestamp (ms), metres along the track

export type PlaybackFrame = {
  pos: LngLat;
  /** Direction of the road at the drawn spot, or null when it can't be told. */
  bearing: number | null;
  /** Drawn speed, m/s (smoothed): what the viewer sees, not what GPS reported. */
  speed: number;
  /** False once everything heard has been played (call frame() again after the next fix). */
  active: boolean;
};

export class BusPlayback {
  private path: RoadPath | null = null;
  private pts: LngLat[] = [];
  private cum: number[] = [];
  private keys: Key[] = [];
  private lastFix: LngLat | null = null;
  private lastFixTime = -Infinity;
  private startTime: number | null = null;
  private drawnS = 0;
  private idx = 1; // segment hint for pointAt (drawnS mostly only grows)
  private shown: LngLat | null = null;
  private drawnSpeed = 0;

  private offset: number | null = null; // local clock − fix clock, eased
  private offs: number[] = []; // recent (arrival − fixTime)
  private gaps: number[] = []; // recent gaps between fix timestamps
  private delay = DELAY_MAX_MS;
  private delayGoal = DELAY_MAX_MS;

  setPath(path: RoadPath | null) {
    this.path = path;
  }

  /** Where the bus is drawn now. */
  position(): LngLat | null {
    return this.shown;
  }

  /** Place the bus (first sight). `fixTime` = that fix's timestamp, if known. */
  start(pos: LngLat, fixTime?: number) {
    this.resetAt(pos);
    this.keys = [];
    this.lastFix = pos;
    if (fixTime != null && Number.isFinite(fixTime)) {
      this.startTime = fixTime;
      this.lastFixTime = fixTime;
    }
  }

  /**
   * A new GPS fix. `fixTime` = the fix's own timestamp (the driver phone's
   * `timestamp` / `recorded_at`); defaults to arrival time. Returns false for
   * a stale or repeated fix.
   */
  addFix(to: LngLat, fixTime?: number, arrival = nowMs()): boolean {
    const t = fixTime ?? arrival;
    if (t <= this.lastFixTime) return false;

    this.offs.push(arrival - t);
    if (this.offs.length > 20) this.offs.shift();
    if (this.offset === null) this.offset = arrival - t;
    if (Number.isFinite(this.lastFixTime)) {
      this.gaps.push(Math.min(GAP_CAP_MS, t - this.lastFixTime));
      if (this.gaps.length > 6) this.gaps.shift();
    }
    const lateness = Math.max(...this.offs) - Math.min(...this.offs);
    const gap = this.gaps.length ? Math.max(...this.gaps) : GAP_CAP_MS * 0.7;
    this.delayGoal = Math.max(DELAY_MIN_MS, Math.min(DELAY_MAX_MS, gap + lateness + DELAY_MARGIN_MS));
    if (this.gaps.length === 1) this.delay = this.delayGoal; // first real gap: adopt it
    this.lastFixTime = t;

    const from = this.lastFix ?? to;
    this.lastFix = to;
    if (!this.keys.length || metres(from, to) > JUMP_M) {
      if (!this.keys.length && this.shown && metres(this.shown, to) <= JUMP_M) {
        // First timed fix: play from where the bus already stands.
        this.pts = [this.shown];
        this.cum = [0];
        this.drawnS = 0;
        this.idx = 1;
        const t0 = this.startTime != null && this.startTime < t ? this.startTime : t - (this.gaps[0] ?? 10000);
        this.keys = [{ t: Math.max(t0, t - GAP_CAP_MS), s: 0 }];
      } else {
        this.resetAt(to);
        this.keys = [{ t, s: 0 }];
        return true;
      }
    }

    const straight = metres(from, to);
    let way: LngLat[] = [from, to];
    if (straight >= JITTER_M) {
      const road = this.path?.between(from, to);
      if (road && road.length >= 2) way = [from, ...road, to];
    }
    for (const c of way.slice(1)) {
      const prev = this.pts[this.pts.length - 1];
      const d = metres(prev, c);
      if (d < 0.05) continue;
      this.pts.push(c);
      this.cum.push(this.cum[this.cum.length - 1] + d);
    }
    const lastS = this.keys[this.keys.length - 1]?.s ?? 0;
    this.keys.push({ t, s: straight < JITTER_M ? lastS : this.total() });
    if (this.keys.length > 60) this.keys = this.keys.slice(-60);
    this.prune();
    return true;
  }

  /** Advance playback; call every animation frame. `dt` = ms since the last frame. */
  frame(dt: number, now = nowMs()): PlaybackFrame | null {
    if (this.offset === null || !this.keys.length) {
      return this.shown ? { pos: this.shown, bearing: null, speed: 0, active: false } : null;
    }
    dt = Math.max(0, Math.min(250, dt));
    const fastest = Math.min(...this.offs);
    this.offset += (fastest - this.offset) * Math.min(1, dt / 4000);
    this.delay += (this.delayGoal - this.delay) * Math.min(1, dt / 3000);

    const T = now - this.offset - this.delay;
    const want = this.sAt(T);
    const prevS = this.drawnS;
    // Never backwards; a big disagreement (a reset) snaps.
    if (want > this.drawnS || this.drawnS - want > 30) this.drawnS = want;
    const v = (Math.max(0, this.drawnS - prevS) / Math.max(1, dt)) * 1000;
    this.drawnSpeed += (v - this.drawnSpeed) * Math.min(1, dt / 600);

    const pos = this.pointAt(this.drawnS);
    this.shown = pos;
    const a = this.pointAt(Math.max(0, this.drawnS - 3));
    const b = this.pointAt(Math.min(this.total(), this.drawnS + 6));
    const bearing = metres(a, b) > 1 ? bearingDeg(a, b) : null;
    this.pointAt(this.drawnS); // restore the segment hint

    const lastKey = this.keys[this.keys.length - 1];
    const active = this.drawnS < lastKey.s - 0.05 || T < lastKey.t;
    if (!active) this.drawnSpeed = 0;
    return { pos, bearing, speed: this.drawnSpeed, active };
  }

  /** The road travelled so far, ending exactly at the drawn bus. */
  trail(): LngLat[] {
    if (!this.pts.length) return [];
    const out: LngLat[] = [];
    for (let i = 0; i < this.pts.length && this.cum[i] < this.drawnS; i++) out.push(this.pts[i]);
    out.push(this.shown ?? this.pointAt(this.drawnS));
    return out;
  }

  // ── internals ────────────────────────────────────────────────────────────
  private total() {
    return this.cum[this.cum.length - 1] ?? 0;
  }

  private resetAt(p: LngLat) {
    this.pts = [p];
    this.cum = [0];
    this.drawnS = 0;
    this.idx = 1;
    this.shown = p;
  }

  private pointAt(s: number): LngLat {
    const { pts, cum } = this;
    if (pts.length === 1) return pts[0];
    let i = Math.min(Math.max(1, this.idx), cum.length - 1);
    while (i > 1 && cum[i - 1] > s) i--;
    while (i < cum.length - 1 && cum[i] < s) i++;
    this.idx = i;
    const seg = cum[i] - cum[i - 1];
    const k = seg === 0 ? 0 : Math.max(0, Math.min(1, (s - cum[i - 1]) / seg));
    const a = pts[i - 1];
    const b = pts[i];
    return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  }

  /** Metres along the track at fix-clock time T, between the keyframes either side. */
  private sAt(T: number): number {
    const { keys } = this;
    if (T <= keys[0].t) return keys[0].s;
    const last = keys[keys.length - 1];
    if (T >= last.t) return last.s; // starved: hold, never guess ahead
    let i = keys.length - 1;
    while (i > 0 && keys[i - 1].t > T) i--;
    const a = keys[i - 1];
    const b = keys[i];
    return a.s + ((b.s - a.s) * (T - a.t)) / Math.max(1, b.t - a.t);
  }

  private prune() {
    if (this.pts.length <= MAX_TRACK_PTS) return;
    let cut = 0;
    while (cut < this.pts.length - 2 && this.cum[cut + 1] < this.drawnS - 200) cut++;
    if (cut === 0) return;
    const base = this.cum[cut];
    this.pts = this.pts.slice(cut);
    this.cum = this.cum.slice(cut).map((m) => m - base);
    this.drawnS -= base;
    this.idx = 1;
    const keys = this.keys;
    this.keys = keys
      .filter((k, i) => k.s >= base || (keys[i + 1]?.s ?? -1) > base)
      .map((k) => ({ t: k.t, s: Math.max(0, k.s - base) }));
  }
}
