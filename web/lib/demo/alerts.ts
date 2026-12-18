/**
 * Sound, vibration, screen wake and system notifications for the "be the
 * parent" phone. Everything degrades quietly: iPhones have no vibration and no
 * notifications in a browser tab, so there the in-page alert + sound carry it.
 */

let ctx: AudioContext | null = null;

/** Must run inside a tap — browsers only allow audio after a user gesture. */
export function unlockAudio() {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    ctx ??= new AC();
    if (ctx.state === 'suspended') void ctx.resume();
    tone(660, 0, 0.08, 0.05); // a near-silent blip primes iOS
  } catch {
    /* no audio */
  }
}

function tone(freq: number, at: number, dur: number, gain = 0.22) {
  if (!ctx) return;
  const t = ctx.currentTime + at;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = 'sine';
  o.frequency.value = freq;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.015);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + dur + 0.02);
}

const buzz = (p: number | number[]) => {
  try {
    navigator.vibrate?.(p);
  } catch {
    /* unsupported */
  }
};

/** A normal alert: two-note chime + short buzz. */
export function chime() {
  tone(880, 0, 0.18);
  tone(1320, 0.14, 0.32);
  buzz([180, 90, 180]);
}

/** One cycle of the arrival alarm. Call repeatedly until acknowledged. */
export function ringOnce() {
  for (let i = 0; i < 4; i++) {
    tone(1046, i * 0.32, 0.14, 0.3);
    tone(784, i * 0.32 + 0.16, 0.14, 0.3);
  }
  buzz([400, 150, 400, 150, 400]);
}

let reg: ServiceWorkerRegistration | null = null;

/** Ask for notification permission (Android) and register the tiny worker. Call inside a tap. */
export async function enableNotifications(): Promise<boolean> {
  try {
    if (!('Notification' in window) || !('serviceWorker' in navigator)) return false;
    const perm = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (perm !== 'granted') return false;
    reg = await navigator.serviceWorker.register('/demo/parent-sw.js', { scope: '/demo/parent' });
    await navigator.serviceWorker.ready;
    return true;
  } catch {
    return false;
  }
}

export function notify(title: string, body: string, alarm = false) {
  if (!reg || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const opts: NotificationOptions & { renotify?: boolean; vibrate?: number[] } = {
    body,
    tag: alarm ? 'busbuzz-demo-alarm' : 'busbuzz-demo',
    renotify: true,
    requireInteraction: alarm,
    icon: '/icon.png',
    badge: '/icon.png',
    vibrate: alarm ? [400, 150, 400, 150, 400] : [180, 90, 180],
  };
  void reg.showNotification(title, opts).catch(() => {});
}

export function clearAlarmNotification() {
  void reg?.getNotifications({ tag: 'busbuzz-demo-alarm' }).then((ns) => ns.forEach((n) => n.close())).catch(() => {});
}

let lock: { release: () => Promise<void> } | null = null;

/** Keep the screen on during the run (where supported). */
export async function keepAwake() {
  try {
    const wl = (navigator as unknown as { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }).wakeLock;
    if (wl && !lock) {
      lock = await wl.request('screen');
      (lock as unknown as EventTarget).addEventListener?.('release', () => {
        lock = null;
      });
    }
  } catch {
    /* not allowed / unsupported */
  }
}
