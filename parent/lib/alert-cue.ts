/**
 * In-app alert cue: vibration + a short chime, for when the parent has the
 * app OPEN (push notifications already buzz when it's closed — see sw.js).
 *
 * Browsers only allow sound/vibration after the person has interacted with
 * the page, so we unlock audio on the first tap anywhere. iPhones don't
 * support web vibration at all; there the chime and the on-screen card carry it.
 */

let ctx: AudioContext | null = null;
let unlocked = false;

function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return null;
  if (!ctx) ctx = new AC();
  return ctx;
}

/** Call once on mount: the first tap unlocks sound for later alerts. */
export function primeAlertCue(): () => void {
  if (typeof window === "undefined" || unlocked) return () => {};
  const unlock = () => {
    unlocked = true;
    void audio()?.resume().catch(() => {});
    window.removeEventListener("pointerdown", unlock);
  };
  window.addEventListener("pointerdown", unlock);
  return () => window.removeEventListener("pointerdown", unlock);
}

function chime(notes: number[], gapS: number) {
  const ac = audio();
  if (!ac) return;
  void ac.resume().catch(() => {});
  const t0 = ac.currentTime + 0.02;
  notes.forEach((freq, i) => {
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    const t = t0 + i * gapS;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + gapS * 0.95);
    osc.connect(gain).connect(ac.destination);
    osc.start(t);
    osc.stop(t + gapS);
  });
}

/** "zone" = get ready (firm double buzz) · "arrival" = the bus is here (long). */
export function playAlertCue(kind: "zone" | "arrival") {
  try {
    navigator.vibrate?.(kind === "arrival" ? [500, 150, 500, 150, 800] : [300, 120, 300, 120, 300]);
  } catch {
    // vibration unsupported — fine
  }
  try {
    if (kind === "arrival") chime([784, 988, 1175, 1568], 0.18);
    else chime([660, 880], 0.2);
  } catch {
    // audio unavailable — fine
  }
}

/**
 * Pickup-run arrival ALARM: chime + buzz on repeat until the returned stop
 * function is called (parent taps "on the way", driver marks the child, or
 * the server closes the alarm). Same loudness as a single "arrival" cue,
 * every few seconds, so a parent with the app open can't miss it.
 */
export function startArrivalAlarm(everyMs = 3000): () => void {
  if (typeof window === "undefined") return () => {};
  playAlertCue("arrival");
  const id = window.setInterval(() => playAlertCue("arrival"), everyMs);
  return () => {
    window.clearInterval(id);
    try {
      navigator.vibrate?.(0);
    } catch {
      // fine
    }
  };
}
