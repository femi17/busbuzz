import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import type { DemoPlan } from './plan';

/**
 * "Be the parent": a visitor watching the demo on a laptop scans a QR code and
 * their phone becomes the parent's phone for the same run.
 *
 * The laptop and phone talk over a throwaway Supabase Realtime BROADCAST
 * channel (`demo-pair:<code>`). Broadcast messages are relayed, never stored:
 * nothing is written to the database (busbuzz-dev is production) and there is
 * nothing to clean up. No accounts, no real parent or child records.
 *
 *   phone  → hello   (repeats until it has the plan)
 *   laptop → plan    (route + kids; laptop HOLDS the run while the parent sets up)
 *   phone  → ready   (parent tapped Start, with their child's name)
 *   laptop → plan    start:true — the run restarts from 0 with that child, so
 *                    the phone gets every alert from "run started" to "at school"
 *   laptop → state   every second: wall clock, paused, speed
 *   either → ack     "On my way" tapped on one side stops the ringing on both
 *   phone  → ping    every 4 s; the laptop treats the phone as gone after 15 s
 *   laptop → idle    the visitor left the run (e.g. "Try another school")
 */

export type PairMsg =
  | { t: 'hello'; pid: string }
  | { t: 'ping'; pid: string }
  | { t: 'ready'; pid: string; child: string }
  | { t: 'ack'; from: 'phone' | 'laptop'; run: number }
  | { t: 'plan'; plan: DemoPlan; run: number; start: boolean }
  | { t: 'state'; run: number; wall: number; paused: boolean; speed: number }
  | { t: 'idle' };

let client: SupabaseClient | null = null;
function realtime(): SupabaseClient {
  client ??= createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return client;
}

export type PairLink = { send: (m: PairMsg) => void; close: () => void };

/** Join the pair channel for `code`. `onMsg` gets every message from the other side. */
export function joinPair(code: string, onMsg: (m: PairMsg) => void, onStatus?: (ok: boolean) => void): PairLink {
  const rt = realtime();
  const ch: RealtimeChannel = rt.channel(`demo-pair:${code}`, { config: { broadcast: { self: false } } });
  let ready = false;
  const queue: PairMsg[] = [];
  ch.on('broadcast', { event: 'm' }, ({ payload }) => onMsg(payload as PairMsg));
  ch.subscribe((status) => {
    if (status === 'SUBSCRIBED') {
      ready = true;
      onStatus?.(true);
      for (const m of queue.splice(0)) void ch.send({ type: 'broadcast', event: 'm', payload: m });
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      onStatus?.(false);
    }
  });
  return {
    send: (m) => {
      if (!ready) {
        // Keep only the latest state; everything else in order.
        if (m.t === 'state') {
          const i = queue.findIndex((q) => q.t === 'state');
          if (i >= 0) queue.splice(i, 1);
        }
        queue.push(m);
        return;
      }
      void ch.send({ type: 'broadcast', event: 'm', payload: m });
    },
    close: () => void rt.removeChannel(ch),
  };
}

export function newPairCode(): string {
  const a = new Uint8Array(6);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
}

export function cleanChildName(raw: string): string {
  return raw.replace(/[<>"]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
}

/** The run with the visitor's own child in it. */
export function withChild(plan: DemoPlan, raw: string): DemoPlan {
  const name = cleanChildName(raw);
  if (!name) return plan;
  const clash = plan.stops.some((s) => s.kids.some((k) => !k.yours && k.name.toLowerCase() === name.toLowerCase()));
  if (clash) return plan;
  return { ...plan, stops: plan.stops.map((s) => ({ ...s, kids: s.kids.map((k) => (k.yours ? { ...k, name } : k)) })) };
}

/** Smaller over the wire: ~1 m precision is plenty for a demo map. */
export function packPlan(plan: DemoPlan): DemoPlan {
  const r = (n: number) => Math.round(n * 1e5) / 1e5;
  return {
    ...plan,
    road: plan.road.map(([x, y]) => [r(x), r(y)]),
    stops: plan.stops.map((s) => ({ ...s, pos: [r(s.pos[0]), r(s.pos[1])] })),
  };
}
