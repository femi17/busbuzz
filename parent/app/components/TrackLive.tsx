"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import styles from "../track.module.css";
import CountdownBoard, { NowLine } from "./CountdownBoard";
import LiveMap, { type MapStop } from "./LiveMap";
import BottomNav from "./BottomNav";
import PushToggle from "./PushToggle";
import AbsenceToggle from "./AbsenceToggle";
import PickupEditor from "./PickupEditor";
import { createClient } from "@/lib/supabase/client";
import { estimateETA, haversineDistance } from "@/lib/geo";
import { playAlertCue, primeAlertCue, startArrivalAlarm } from "@/lib/alert-cue";
import {
  getFirstName,
  getInitials,
  type LinkedStudent,
  type TrackBundle,
} from "@/lib/data";

// The same stages as gps-update's push alerts, so the screen and the
// notifications always agree:
//   ZONE    — within ~300m: "the bus is in your zone, get ready"
//   ARRIVED — actually at the stop: a ping this close, or pulled up and
//             stopped a little further off (stop pins sit on a house, not the kerb)
const ZONE_RADIUS_M = 300;
const ARRIVAL_RADIUS_M = 60;
const ARRIVAL_SLOW_RADIUS_M = 120;
const ARRIVAL_STOPPED_KMH = 5;

function isAtStop(distM: number, speedKmh: number | null | undefined): boolean {
  return (
    distM <= ARRIVAL_RADIUS_M ||
    (distM <= ARRIVAL_SLOW_RADIUS_M && speedKmh != null && speedKmh < ARRIVAL_STOPPED_KMH)
  );
}

/** Once the bus reaches a stop, every stop before it on the run is passed too. */
function fillPassed(
  reached: Record<string, string>,
  stops: Array<{ id: string }>,
): Record<string, string> {
  let lastIdx = -1;
  stops.forEach((s, i) => {
    if (reached[s.id]) lastIdx = i;
  });
  if (lastIdx <= 0) return reached;
  const out = { ...reached };
  const at = reached[stops[lastIdx].id];
  for (let i = 0; i < lastIdx; i++) if (!out[stops[i].id]) out[stops[i].id] = at;
  return out;
}
const POLL_INTERVAL_MS = 30000;
const MAX_BREADCRUMB_POINTS = 500;
// ETA fallback while the bus reports ~zero speed (red light, pause at a
// stop) so the countdown doesn't blank out — typical Lagos street speed.
const FALLBACK_SPEED_KMH = 20;
const MOVING_SPEED_KMH = 5;

type TripInfo = { id: string; busId: string; routeId: string; hasSos: boolean };
type AttendanceStatus = "BOARDED" | "ABSENT" | "DROPPED_OFF" | null;

type IdleInfo = {
  morningDone: boolean;
  afternoonDone: boolean;
  lastRun: {
    direction: "MORNING" | "AFTERNOON";
    attendance: AttendanceStatus;
    markedAt: string | null;
  } | null;
  typicalStart: { MORNING: string | null; AFTERNOON: string | null };
};

// Within this of a stop and slower than STOPPED_KMH = "the bus is at <stop>".
const AT_STOP_M = 150;
const STOPPED_KMH = 3;

/**
 * One plain sentence for the parent about what is happening right now —
 * the thing a parent would otherwise have to work out from the map.
 */
function describeNow(args: {
  firstName: string;
  attendance: AttendanceStatus;
  routeType: "MORNING" | "AFTERNOON" | null | undefined;
  schoolName: string | null;
  stops: Array<{ id: string; name: string; latitude: number; longitude: number }>;
  reachedStops: Record<string, string>;
  nextStopId: string | null;
  myStopId: string | null;
  busPos: { lat: number; lng: number } | null;
  busSpeedKmh: number | null;
}): string | null {
  const { firstName, attendance, routeType, schoolName, stops, reachedStops, nextStopId, myStopId, busPos, busSpeedKmh } = args;
  if (!busPos) return null;
  const school = schoolName ?? "school";

  if (attendance === "DROPPED_OFF") {
    return routeType === "AFTERNOON"
      ? `${firstName} has been dropped off. That's the end of today's run.`
      : `${firstName} has arrived at ${school}.`;
  }

  const stopped = busSpeedKmh != null && busSpeedKmh < STOPPED_KMH;
  const atStop = stopped
    ? stops.find((s) => haversineDistance(busPos.lat, busPos.lng, s.latitude, s.longitude) < AT_STOP_M)
    : undefined;
  const next = stops.find((s) => s.id === nextStopId);

  if (attendance === "BOARDED") {
    const dest = routeType === "AFTERNOON" ? "home" : school;
    if (atStop) return `${firstName} is on the bus. It's stopped at ${atStop.name} picking up other children.`;
    return next
      ? `${firstName} is on the bus, heading to ${dest}. Next stop: ${next.name}.`
      : `${firstName} is on the bus, heading to ${dest}.`;
  }

  if (attendance === "ABSENT") return `${firstName} was marked absent for this run.`;

  const mine = stops.find((s) => s.id === myStopId);
  if (mine && atStop?.id === mine.id) {
    return `The bus is at your stop now. Please bring ${firstName} out to ${mine.name}.`;
  }
  if (mine && reachedStops[mine.id]) {
    return `The bus is at ${mine.name}, your stop. Please bring ${firstName} out.`;
  }
  if (
    mine &&
    haversineDistance(busPos.lat, busPos.lng, mine.latitude, mine.longitude) <= ZONE_RADIUS_M
  ) {
    return `The bus is in your zone, almost at ${mine.name}. Get ${firstName} ready now.`;
  }
  if (atStop) {
    return `The bus is stopped at ${atStop.name}, picking up other children.`;
  }
  if (mine && next) {
    const between = stops.findIndex((s) => s.id === mine.id) - stops.findIndex((s) => s.id === next.id);
    if (between <= 0) return `Your stop is next. The bus is on its way to ${mine.name}.`;
    return `The bus is on its way to ${next.name}. ${between} more ${between === 1 ? "stop" : "stops"} before ${firstName}'s.`;
  }
  return next ? `The bus is on its way to ${next.name}.` : "The bus is on the road.";
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

function timeLabel(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export default function TrackLive({
  parentName,
  student,
  students,
  initialBundle,
}: {
  parentName: string;
  student: LinkedStudent;
  students: Array<{ id: string; name: string; photoUrl: string | null }>;
  initialBundle: TrackBundle | null;
}) {
  const supabase = useMemo(() => createClient(), []);
  const bundle = initialBundle;

  const [trip, setTrip] = useState<TripInfo | null>(bundle?.activeTrip ?? null);
  const [attendance, setAttendance] = useState<AttendanceStatus>(
    bundle?.attendanceStatus ?? null,
  );
  const [busPos, setBusPos] = useState<{ lat: number; lng: number } | null>(null);
  const [busSpeedKmh, setBusSpeedKmh] = useState<number | null>(null);
  const [busUpdatedAt, setBusUpdatedAt] = useState<number | null>(null);
  // Timestamp of the fix in busPos (the phone's own clock): drives smooth map playback.
  const [busFixAt, setBusFixAt] = useState<number | null>(null);
  const [breadcrumb, setBreadcrumb] = useState<Array<[number, number]>>([]);
  const [reachedStops, setReachedStops] = useState<Record<string, string>>({});
  const [idleInfo, setIdleInfo] = useState<IdleInfo | null>(null);
  // "Your bus has arrived" — fires once per trip, from live broadcasts only
  // (never from the history resync, so reopening mid-trip doesn't re-pop it).
  const [showArrival, setShowArrival] = useState(false);
  const arrivalTripRef = useRef<string | null>(null);
  // "In your zone — get ready": once per trip, before the arrival card.
  const [showZone, setShowZone] = useState(false);
  const zoneTripRef = useRef<string | null>(null);
  // Pickup-run alarm acknowledgement ("my child is on the way").
  const [ackState, setAckState] = useState<"idle" | "sending" | "done" | "error">("idle");
  const isPickupRun = bundle?.routeType !== "AFTERNOON";

  // Sound needs one tap on the page first (browser rule) — unlock it early.
  useEffect(() => primeAlertCue(), []);

  const currentTripIdRef = useRef<string | null>(bundle?.activeTrip?.id ?? null);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const stops = useMemo(() => bundle?.stops ?? [], [bundle]);
  const stopsRef = useRef(stops);
  stopsRef.current = stops;

  const loadIdleInfo = useCallback(async () => {
    if (!student.routeId) {
      setIdleInfo({
        morningDone: false,
        afternoonDone: false,
        lastRun: null,
        typicalStart: { MORNING: null, AFTERNOON: null },
      });
      return;
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000);

    const { data: recent } = await supabase
      .from("trips")
      .select("id, direction, started_at")
      .eq("route_id", student.routeId)
      .eq("status", "COMPLETED")
      .gte("started_at", twoWeeksAgo.toISOString())
      .order("started_at", { ascending: false })
      .limit(30);

    const rows = (recent ?? []).map((t) => ({
      id: t.id as string,
      startedAt: t.started_at as string,
      direction: (t.direction === "MORNING" || t.direction === "AFTERNOON"
        ? t.direction
        : new Date(t.started_at).getHours() < 12
          ? "MORNING"
          : "AFTERNOON") as "MORNING" | "AFTERNOON",
    }));

    const todayRows = rows.filter((t) => new Date(t.startedAt) >= todayStart);
    const lastToday = todayRows[0] ?? null;

    let lastRun: IdleInfo["lastRun"] = null;
    if (lastToday) {
      const { data: att } = await supabase
        .from("attendance")
        .select("status, marked_at")
        .eq("trip_id", lastToday.id)
        .eq("student_id", student.id)
        .maybeSingle();
      lastRun = {
        direction: lastToday.direction,
        attendance: (att?.status as AttendanceStatus) ?? null,
        markedAt: att?.marked_at ?? null,
      };
    }

    setIdleInfo({
      morningDone: todayRows.some((t) => t.direction === "MORNING"),
      afternoonDone: todayRows.some((t) => t.direction === "AFTERNOON"),
      lastRun,
      typicalStart: {
        MORNING: rows.find((t) => t.direction === "MORNING")?.startedAt ?? null,
        AFTERNOON: rows.find((t) => t.direction === "AFTERNOON")?.startedAt ?? null,
      },
    });
  }, [supabase, student.routeId, student.id]);

  useEffect(() => {
    let mounted = true;

    function clearTripState() {
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }
      currentTripIdRef.current = null;
      setTrip(null);
      setAttendance(null);
      setBusPos(null);
      setBusSpeedKmh(null);
      setBusUpdatedAt(null);
      setBusFixAt(null);
      setBreadcrumb([]);
      setReachedStops({});
      setShowArrival(false);
      setShowZone(false);
      setAckState("idle");
    }

    // The server is still ringing this child's arrival alarm — e.g. the parent
    // opened the app from the notification (iPhone has no notification
    // buttons). Show the alarm card so they can acknowledge here.
    async function checkOpenAlarm(tripId: string) {
      const { data } = await supabase
        .from("arrival_alerts")
        .select("id, acknowledged_at, resolved_at")
        .eq("trip_id", tripId)
        .eq("student_id", student.id)
        .maybeSingle();
      if (!mounted || !data || tripId !== currentTripIdRef.current) return;
      if (data.acknowledged_at) {
        setAckState("done");
      } else if (!data.resolved_at) {
        arrivalTripRef.current = tripId;
        zoneTripRef.current = tripId;
        setShowZone(false);
        setShowArrival(true);
      }
    }

    // Rebuild the trail + reached-stop log from trip_locations. Seeds a
    // freshly opened trip and catches up after the tab was hidden —
    // broadcasts aren't queued while the socket is disconnected.
    async function resyncTripHistory(tripId: string) {
      const { data: rows } = await supabase
        .from("trip_locations")
        .select("latitude, longitude, speed, recorded_at")
        .eq("trip_id", tripId)
        .order("recorded_at");
      if (!mounted || !rows) return;

      setBreadcrumb(
        rows.slice(-MAX_BREADCRUMB_POINTS).map((p) => [p.longitude, p.latitude]),
      );
      const last = rows[rows.length - 1];
      if (last) {
        setBusPos({ lat: last.latitude, lng: last.longitude });
        setBusUpdatedAt(new Date(last.recorded_at).getTime());
        setBusFixAt(new Date(last.recorded_at).getTime());
      }

      const reached: Record<string, string> = {};
      for (const stop of stopsRef.current) {
        for (const p of rows) {
          if (
            isAtStop(
              haversineDistance(p.latitude, p.longitude, stop.latitude, stop.longitude),
              p.speed,
            )
          ) {
            reached[stop.id] = p.recorded_at;
            break;
          }
        }
      }
      // Live broadcasts win — their timestamps are more precise.
      setReachedStops((prev) => fillPassed({ ...reached, ...prev }, stopsRef.current));
    }

    async function subscribeToTrip(loadedTrip: TripInfo) {
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }

      // Private channel — Realtime Authorization limits bus:{busId} to this
      // bus's parents/driver/admins; the parent's session token authorizes.
      await supabase.realtime.setAuth();
      const channel = supabase.channel(`bus:${loadedTrip.busId}`, {
        config: { private: true },
      });
      channelRef.current = channel;

      channel
        .on("broadcast", { event: "location_update" }, (msg) => {
          if (!mounted) return;
          const p = msg.payload as { lat: number; lng: number; speed: number; timestamp?: string };
          const fixAt = p.timestamp ? Date.parse(p.timestamp) : NaN;
          setBusPos({ lat: p.lat, lng: p.lng });
          setBusSpeedKmh(p.speed);
          setBusUpdatedAt(Date.now());
          setBusFixAt(Number.isFinite(fixAt) ? fixAt : Date.now());
          setBreadcrumb((prev) => {
            const next: Array<[number, number]> = [...prev, [p.lng, p.lat]];
            return next.length > MAX_BREADCRUMB_POINTS
              ? next.slice(-MAX_BREADCRUMB_POINTS)
              : next;
          });

          for (const stop of stopsRef.current) {
            const dist = haversineDistance(p.lat, p.lng, stop.latitude, stop.longitude);
            const isMine = stop.id === student.stopId;
            if (isAtStop(dist, p.speed)) {
              setReachedStops((prev) =>
                prev[stop.id]
                  ? prev
                  : fillPassed({ ...prev, [stop.id]: new Date().toISOString() }, stopsRef.current),
              );
              if (isMine && arrivalTripRef.current !== currentTripIdRef.current) {
                arrivalTripRef.current = currentTripIdRef.current;
                zoneTripRef.current = currentTripIdRef.current;
                setShowZone(false);
                setShowArrival(true);
                playAlertCue("arrival");
              }
            } else if (
              isMine &&
              dist <= ZONE_RADIUS_M &&
              zoneTripRef.current !== currentTripIdRef.current &&
              arrivalTripRef.current !== currentTripIdRef.current
            ) {
              zoneTripRef.current = currentTripIdRef.current;
              setShowZone(true);
              playAlertCue("zone");
            }
          }
        })
        .on("broadcast", { event: "student_boarded" }, (msg) => {
          // Also carries ABSENT (mark-attendance sends non-drop-offs here).
          const p = msg.payload as { studentId: string; status?: string };
          if (mounted && p.studentId === student.id) {
            setAttendance(p.status === "ABSENT" ? "ABSENT" : "BOARDED");
          }
        })
        .on("broadcast", { event: "arrival_ack" }, (msg) => {
          // Another parent (or this one, from the notification) acknowledged.
          const p = msg.payload as { studentId: string; tripId: string };
          if (mounted && p.studentId === student.id && p.tripId === currentTripIdRef.current) {
            setAckState("done");
          }
        })
        .on("broadcast", { event: "student_dropped" }, (msg) => {
          const p = msg.payload as { studentId: string };
          if (mounted && p.studentId === student.id) setAttendance("DROPPED_OFF");
        })
        .on("broadcast", { event: "trip_ended" }, (msg) => {
          const p = msg.payload as { tripId: string };
          if (mounted && p.tripId === currentTripIdRef.current) {
            clearTripState();
            loadIdleInfo();
          }
        })
        .subscribe();
    }

    async function checkForActiveTrip() {
      if (!student.routeId) return;

      const { data: tripData } = await supabase
        .from("trips")
        .select("id, bus_id, route_id, status, has_sos")
        .eq("route_id", student.routeId)
        .eq("status", "ACTIVE")
        .maybeSingle();
      if (!mounted) return;

      if (!tripData) {
        if (currentTripIdRef.current) clearTripState();
        setTrip(null);
        loadIdleInfo();
        return;
      }

      const loaded: TripInfo = {
        id: tripData.id,
        busId: tripData.bus_id,
        routeId: tripData.route_id,
        hasSos: tripData.has_sos ?? false,
      };
      setTrip(loaded);

      if (currentTripIdRef.current !== loaded.id) {
        currentTripIdRef.current = loaded.id;
        setBreadcrumb([]);
        setReachedStops({});
        setAckState("idle");
        await resyncTripHistory(loaded.id);
        if (!mounted) return;
        await subscribeToTrip(loaded);
      }

      const { data: att } = await supabase
        .from("attendance")
        .select("status")
        .eq("trip_id", loaded.id)
        .eq("student_id", student.id)
        .maybeSingle();
      if (mounted && att) setAttendance(att.status as AttendanceStatus);
      if (mounted) checkOpenAlarm(loaded.id);
    }

    // The server already told us about an active trip — subscribe straight
    // away rather than waiting for the first poll to rediscover it.
    if (bundle?.activeTrip) {
      currentTripIdRef.current = bundle.activeTrip.id;
      resyncTripHistory(bundle.activeTrip.id);
      subscribeToTrip(bundle.activeTrip);
      checkOpenAlarm(bundle.activeTrip.id);
    } else {
      currentTripIdRef.current = null;
      loadIdleInfo();
    }

    const pollId = setInterval(checkForActiveTrip, POLL_INTERVAL_MS);

    // Catch up the moment the tab becomes visible again — the socket drops
    // in background tabs and broadcasts sent meanwhile are gone for good.
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      checkForActiveTrip();
      if (currentTripIdRef.current) resyncTripHistory(currentTripIdRef.current);
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      mounted = false;
      clearInterval(pollId);
      document.removeEventListener("visibilitychange", onVisible);
      if (channelRef.current) supabase.removeChannel(channelRef.current);
    };
    // Everything is keyed to the student; a child switch remounts via key=.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [student.id]);

  // ── Derived tracking state ──────────────────────────────────────────

  // Countdown target: the child's stop until they board; once boarded on a
  // school-bound run, the school — that's the arrival the parent awaits.
  const target =
    attendance === "BOARDED" &&
    bundle?.routeType !== "AFTERNOON" &&
    student.schoolLat != null &&
    student.schoolLng != null
      ? {
          name: student.schoolName ?? "school",
          latitude: student.schoolLat,
          longitude: student.schoolLng,
        }
      : bundle?.assignedStop ?? null;

  const distanceToTarget =
    target && busPos
      ? haversineDistance(busPos.lat, busPos.lng, target.latitude, target.longitude)
      : null;

  const etaSeconds =
    distanceToTarget != null
      ? estimateETA(
          distanceToTarget,
          busSpeedKmh != null && busSpeedKmh > MOVING_SPEED_KMH
            ? busSpeedKmh
            : FALLBACK_SPEED_KMH,
        )
      : null;

  const firstName = getFirstName(student.name);
  const reachedCount = stops.filter((s) => reachedStops[s.id]).length;

  // Which stop the bus is heading to: nearest unreached to its position.
  const nextStopId = useMemo(() => {
    const unreached = stops.filter((s) => !reachedStops[s.id]);
    if (unreached.length === 0) return null;
    if (!busPos) return unreached[0].id;
    let best = unreached[0];
    let bestD = haversineDistance(busPos.lat, busPos.lng, best.latitude, best.longitude);
    for (const s of unreached.slice(1)) {
      const d = haversineDistance(busPos.lat, busPos.lng, s.latitude, s.longitude);
      if (d < bestD) {
        best = s;
        bestD = d;
      }
    }
    return best.id;
  }, [stops, reachedStops, busPos]);

  const subLine = trip
    ? attendance === "BOARDED"
      ? `${firstName} is on the bus`
      : attendance === "DROPPED_OFF"
        ? bundle?.routeType === "AFTERNOON"
          ? `${firstName} is home`
          : `${firstName} was dropped at school`
        : `${firstName}'s bus is on the way`
    : "No bus running right now";

  // ── Pickup-run arrival alarm ──────────────────────────────────────────
  // Keeps ringing until a parent says the child is coming or the driver
  // marks them (BOARDED / ABSENT). The server re-rings the push in parallel.
  const childHandled = attendance === "BOARDED" || attendance === "ABSENT" || attendance === "DROPPED_OFF";
  const alarmRinging = showArrival && !!trip && isPickupRun && !childHandled && ackState !== "done";

  useEffect(() => {
    if (!alarmRinging) return;
    const stop = startArrivalAlarm();
    // Same 4-minute cap as the server's re-rings — never ring forever if
    // the phone is offline and the ack can't get through.
    const cap = window.setTimeout(stop, 4 * 60_000);
    return () => {
      window.clearTimeout(cap);
      stop();
    };
  }, [alarmRinging]);

  async function acknowledgeArrival() {
    if (!trip || ackState === "sending") return;
    setAckState("sending");
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) throw new Error("no session");
      const resp = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/ack-arrival`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ tripId: trip.id, studentId: student.id }),
      });
      if (!resp.ok) throw new Error("failed");
      setAckState("done");
    } catch {
      setAckState("error");
    }
  }

  // ── Render ──────────────────────────────────────────────────────────

  const arrivalOverlay = showArrival && trip && (
    <div className={styles.arrivalOverlay} role="dialog" aria-modal="true">
      <div className={styles.arrivalCard}>
        <div className={styles.arrivalBadge}>
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="3" y="6" width="18" height="11" rx="2" fill="#0A0E19" />
            <rect x="5" y="8" width="5" height="4" fill="#FFC900" />
            <rect x="14" y="8" width="5" height="4" fill="#FFC900" />
            <circle cx="8" cy="18" r="2" fill="#0A0E19" />
            <circle cx="16" cy="18" r="2" fill="#0A0E19" />
          </svg>
        </div>
        <div className={styles.arrivalTitle}>
          {isPickupRun && attendance === "BOARDED"
            ? `${firstName} is on the bus`
            : isPickupRun && ackState === "done"
              ? "Alarm off"
              : "The bus is here"}
        </div>
        <div className={styles.arrivalText} aria-live="polite">
          {isPickupRun && attendance === "BOARDED" ? (
            <>The driver has marked {firstName} as boarded.</>
          ) : isPickupRun && ackState === "done" ? (
            <>
              Thanks. Please bring {firstName} to{" "}
              <b>{bundle?.assignedStop?.name ?? "the bus"}</b> now.
            </>
          ) : (
            <>
              {bundle?.driver?.name ?? "The driver"} is at{" "}
              <b>{bundle?.assignedStop?.name ?? "your stop"}</b>
              {" · "}
              {new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
            </>
          )}
        </div>
        {alarmRinging ? (
          <>
            <button
              type="button"
              className={styles.arrivalBtn}
              onClick={acknowledgeArrival}
              disabled={ackState === "sending"}
            >
              {ackState === "sending" ? "Sending…" : `✅ ${firstName} is on the way`}
            </button>
            {ackState === "error" && (
              <div className={styles.arrivalText} role="alert">
                Couldn&apos;t reach BusBuzz. Check your connection and tap again.
              </div>
            )}
          </>
        ) : (
          <button
            type="button"
            className={styles.arrivalBtn}
            onClick={() => setShowArrival(false)}
          >
            {isPickupRun && attendance === "BOARDED" ? "Close" : "Got it"}
          </button>
        )}
      </div>
    </div>
  );

  const zoneBanner = showZone && !showArrival && trip && (
    <div className={styles.zoneBanner} role="status" aria-live="assertive">
      <div className={styles.zoneText}>
        <b>The bus is in your zone — get ready</b>
        <span>
          It&apos;s almost at {bundle?.assignedStop?.name ?? "your stop"}. Get {firstName} ready to
          meet it.
        </span>
      </div>
      <button
        type="button"
        className={styles.zoneClose}
        onClick={() => setShowZone(false)}
        aria-label="Dismiss"
      >
        ×
      </button>
    </div>
  );

  const sosCard = trip?.hasSos && (
    <div className={styles.recap}>
      <div className={styles.recapIcon}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 9v4M12 17h.01" />
        </svg>
      </div>
      <div className={styles.recapText}>
        <b>Heads up:</b> the driver reported a problem on this trip. The school has
        been notified.
      </div>
    </div>
  );

  // The Track screen is always a full-screen map (like Uber): a HUD of dark
  // pills on top, a card above the tab bar. Mid-trip the card is the
  // countdown; between runs it's the next run, schedule and pickup spot.
  const hudBar = (
    <div className={styles.hudBar}>
      <div className={styles.hudKid}>
        <ChildSwitcher student={student} students={students} />
      </div>
      <div className={styles.hudStatus} aria-live="polite">
        <span className={trip ? styles.livedot : styles.hudDotIdle} />
        <span className={styles.hudStatusText}>
          {trip ? subLine : `${greeting()}, ${getFirstName(parentName)}`}
        </span>
        {trip ? (
          busSpeedKmh != null && (
            <span className={styles.hudSpeed}>
              {busSpeedKmh < 3 ? "stopped" : `${Math.round(busSpeedKmh)} km/h`}
            </span>
          )
        ) : (
          <span className={styles.hudSpeed}>no bus running</span>
        )}
      </div>
    </div>
  );

  return (
    <main className={styles.liveScreen}>
      {trip ? (
        <>
          {arrivalOverlay}
          <ActiveView
            etaSeconds={etaSeconds}
            target={target}
            firstName={firstName}
            student={student}
            bundle={bundle}
            busPos={busPos}
            busSpeedKmh={busSpeedKmh}
            busUpdatedAt={busUpdatedAt}
            busFixAt={busFixAt}
            attendance={attendance}
            breadcrumb={breadcrumb}
            reachedStops={reachedStops}
            reachedCount={reachedCount}
            nextStopId={nextStopId}
            hud={
              <>
                {hudBar}
                <PushToggle />
                {zoneBanner}
                {sosCard}
              </>
            }
          />
        </>
      ) : (
        <IdleView
          firstName={firstName}
          student={student}
          bundle={bundle}
          idle={idleInfo}
          hud={
            <>
              {hudBar}
              <PushToggle />
            </>
          }
        />
      )}
      <BottomNav active="track" childName={firstName} childId={student.id} />
    </main>
  );
}

function ChildSwitcher({
  student,
  students,
}: {
  student: LinkedStudent;
  students: Array<{ id: string; name: string; photoUrl: string | null }>;
}) {
  // One avatar per child; tapping re-renders the whole tracker for that
  // child (?child= is read by the server page, and BottomNav carries it
  // across the other tabs). Photos are long-lived signed URLs — the
  // photos bucket is private — with initials as the fallback.
  if (students.length <= 1) {
    return (
      <div className={styles.avatar}>
        {student.photoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={student.photoUrl} alt={student.name} />
        ) : (
          getInitials(student.name)[0]
        )}
      </div>
    );
  }

  return (
    <div className={styles.switcher}>
      {students.map((s) => (
        <a
          key={s.id}
          href={`/?child=${s.id}`}
          className={
            s.id === student.id ? `${styles.avatar} ${styles.avatarActive}` : styles.avatar
          }
          aria-label={`Track ${s.name}`}
          aria-current={s.id === student.id ? "true" : undefined}
          title={s.name}
        >
          {s.photoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={s.photoUrl} alt={s.name} />
          ) : (
            getInitials(s.name)[0]
          )}
        </a>
      ))}
    </div>
  );
}

/**
 * Measures the HUD (top) and the card (bottom) floated over the full-screen
 * map, so the map keeps what matters in the visible gap between them.
 */
function useOverlayInsets() {
  const hudRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [insets, setInsets] = useState({ top: 72, bottom: 260 });
  useEffect(() => {
    const measure = () => {
      const top = hudRef.current?.getBoundingClientRect().bottom ?? 72;
      const sheetTop = sheetRef.current?.getBoundingClientRect().top ?? window.innerHeight - 260;
      const next = { top: Math.round(top + 8), bottom: Math.round(window.innerHeight - sheetTop + 8) };
      setInsets((p) => (p.top === next.top && p.bottom === next.bottom ? p : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (hudRef.current) ro.observe(hudRef.current);
    if (sheetRef.current) ro.observe(sheetRef.current);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  return { hudRef, sheetRef, insets };
}

function ActiveView({
  etaSeconds,
  target,
  firstName,
  student,
  bundle,
  busPos,
  busSpeedKmh,
  busUpdatedAt,
  busFixAt,
  breadcrumb,
  reachedStops,
  reachedCount,
  nextStopId,
  attendance,
  hud,
}: {
  /** Top-of-screen overlay (status pills, alerts) floated over the map. */
  hud: React.ReactNode;
  attendance: AttendanceStatus;
  etaSeconds: number | null;
  target: { name: string; latitude: number; longitude: number } | null;
  firstName: string;
  student: LinkedStudent;
  bundle: TrackBundle | null;
  busPos: { lat: number; lng: number } | null;
  busSpeedKmh: number | null;
  busUpdatedAt: number | null;
  busFixAt: number | null;
  breadcrumb: Array<[number, number]>;
  reachedStops: Record<string, string>;
  reachedCount: number;
  nextStopId: string | null;
}) {
  const stops = bundle?.stops ?? [];
  const { hudRef, sheetRef, insets } = useOverlayInsets();
  const [lineOpen, setLineOpen] = useState(false);
  const routeLabel = [bundle?.routeName, bundle?.routeType]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();

  const now = describeNow({
    firstName,
    attendance,
    routeType: bundle?.routeType,
    schoolName: student.schoolName,
    stops,
    reachedStops,
    nextStopId,
    myStopId: student.stopId,
    busPos,
    busSpeedKmh,
  });

  const mapStops: MapStop[] = stops.map((s) => ({
    id: s.id,
    name: s.name,
    lngLat: [s.longitude, s.latitude],
    state:
      s.id === student.stopId
        ? "mine"
        : reachedStops[s.id]
          ? "done"
          : s.id === nextStopId
            ? "next"
            : "upcoming",
  }));

  return (
    <>
      <LiveMap
        full
        insetTop={insets.top}
        insetBottom={insets.bottom}
        bus={busPos ? [busPos.lng, busPos.lat] : null}
        destination={target ? [target.longitude, target.latitude] : null}
        speedKmh={busSpeedKmh}
        stops={mapStops}
        breadcrumb={breadcrumb}
        updatedAt={busUpdatedAt}
        fixTime={busFixAt}
      />

      <div className={styles.hud} ref={hudRef}>
        {hud}
      </div>

      <div className={styles.sheet} ref={sheetRef}>
        {etaSeconds != null && Number.isFinite(etaSeconds) && target ? (
          <CountdownBoard
            etaSeconds={Math.round(etaSeconds)}
            stopName={target.name}
            studentName={firstName}
            now={now}
          />
        ) : (
          <section className={styles.board} aria-live="polite">
            <div className={styles.eyebrow}>
              <span className={styles.livedot} />
              TRIP STARTED
            </div>
            <div className={styles.time}>
              --:--
              <small>min</small>
            </div>
            <div className={styles.where}>waiting for the bus&apos;s first location…</div>
            {now && <NowLine text={now} />}
          </section>
        )}

        <div className={styles.sheetPanel}>
        {bundle?.driver?.name && (
          <div className={styles.driverRow}>
            <div className={styles.driverAvatar}>
              {bundle.driver.photoUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={bundle.driver.photoUrl} alt={bundle.driver.name} />
              ) : (
                getInitials(bundle.driver.name)[0]
              )}
            </div>
            <div className={styles.driverMeta}>
              <div className={styles.driverName}>{bundle.driver.name}</div>
              <div className={styles.driverPlate}>{bundle.plateNumber ?? "—"}</div>
            </div>
            {bundle.driver.phone && (
              <a
                className={styles.driverCall}
                href={`tel:${bundle.driver.phone.replace(/\s/g, "")}`}
                aria-label={`Call ${bundle.driver.name}`}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 16.9v3a2 2 0 01-2.2 2 19.8 19.8 0 01-8.6-3.1 19.5 19.5 0 01-6-6 19.8 19.8 0 01-3.1-8.7A2 2 0 014.1 2h3a2 2 0 012 1.7c.1.9.4 1.8.7 2.7a2 2 0 01-.5 2.1L8.1 9.9a16 16 0 006 6l1.4-1.2a2 2 0 012.1-.5c.9.3 1.8.6 2.7.7a2 2 0 011.7 2z" /></svg>
                Call
              </a>
            )}
          </div>
        )}

          <button
            type="button"
            className={styles.lineToggle}
            aria-expanded={lineOpen}
            aria-controls="the-line"
            onClick={() => setLineOpen((o) => !o)}
          >
            <span>THE LINE{routeLabel ? ` · ${routeLabel}` : ""}</span>
            <span className={styles.lineCount}>
              {reachedCount}/{stops.length} stops {lineOpen ? "▴" : "▾"}
            </span>
          </button>

          {lineOpen && (
            <div id="the-line" className={styles.sheetLine}>
            <div className={styles.spine}>
              <div className={styles.rail}>
                <div
                  className={styles.railDone}
                  style={{
                    height: `${stops.length > 1 ? (reachedCount / stops.length) * 100 : 0}%`,
                  }}
                />
              </div>

              {stops.map((s) => {
                const reachedAt = reachedStops[s.id];
                const isMine = s.id === student.stopId;
                const isNext = s.id === nextStopId;
                const state = isMine ? "mine" : reachedAt ? "done" : isNext ? "bus" : "upcoming";
                const meta = reachedAt
                  ? `PASSED ${timeLabel(reachedAt)}`
                  : isMine
                    ? `${student.name.toUpperCase()} · ${student.className}`
                    : isNext
                      ? "heading here now"
                      : s.etaMinutes != null
                        ? `ETA ~${s.etaMinutes} min from start`
                        : "upcoming";
                return <RouteStop key={s.id} name={s.name} meta={meta} state={state} />;
              })}
            </div>
              <a className={styles.allStops} href={`/route?child=${student.id}`}>
                All stops
              </a>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function IdleView({
  firstName,
  student,
  bundle,
  idle,
  hud,
}: {
  firstName: string;
  student: LinkedStudent;
  bundle: TrackBundle | null;
  idle: IdleInfo | null;
  /** Top-of-screen overlay floated over the map. */
  hud: React.ReactNode;
}) {
  const hasBus = !!bundle?.plateNumber || !!student.routeId;

  // Where the draggable pickup pin starts: the saved spot, else the
  // assigned stop, else the school — so there's always a real pin to drag
  // rather than nothing until an admin sets one up (same chain as native).
  const pickupInitial: [number, number] | null =
    student.pickupLat != null && student.pickupLng != null
      ? [student.pickupLng, student.pickupLat]
      : bundle?.assignedStop
        ? [bundle.assignedStop.longitude, bundle.assignedStop.latitude]
        : student.schoolLat != null && student.schoolLng != null
          ? [student.schoolLng, student.schoolLat]
          : null;

  // Which run comes next: the morning one until it's done, then the
  // afternoon one; after both, tomorrow morning.
  const nextRun = !idle
    ? null
    : !idle.morningDone
      ? ({ direction: "MORNING", label: "Morning pickup", tomorrow: false } as const)
      : !idle.afternoonDone
        ? ({ direction: "AFTERNOON", label: "Afternoon run home", tomorrow: false } as const)
        : ({ direction: "MORNING", label: "Morning pickup", tomorrow: true } as const);

  const nextRunTime = nextRun ? timeLabel(idle!.typicalStart[nextRun.direction]) : "—";

  const recapText = idle?.lastRun
    ? idle.lastRun.attendance === "ABSENT"
      ? `${firstName} was marked absent for the ${idle.lastRun.direction.toLowerCase()} run.`
      : idle.lastRun.attendance === "DROPPED_OFF"
        ? idle.lastRun.direction === "MORNING"
          ? `Dropped at school ${timeLabel(idle.lastRun.markedAt)}`
          : `Dropped at home ${timeLabel(idle.lastRun.markedAt)}`
        : idle.lastRun.attendance === "BOARDED"
          ? `Boarded ${timeLabel(idle.lastRun.markedAt)}`
          : "Run completed"
    : null;

  const { hudRef, sheetRef, insets } = useOverlayInsets();
  const [open, setOpen] = useState<"schedule" | "pickup" | null>(null);
  const toggle = (k: "schedule" | "pickup") => setOpen((o) => (o === k ? null : k));

  // The route the bus will run, with this child's stop marked.
  const mapStops: MapStop[] = (bundle?.stops ?? []).map((st) => ({
    id: st.id,
    name: st.name,
    lngLat: [st.longitude, st.latitude],
    state: st.id === student.stopId ? "mine" : "upcoming",
  }));
  const home: [number, number] | null = bundle?.assignedStop
    ? [bundle.assignedStop.longitude, bundle.assignedStop.latitude]
    : pickupInitial;

  return (
    <>
      <LiveMap
        full
        idle
        insetTop={insets.top}
        insetBottom={insets.bottom}
        bus={null}
        destination={home}
        speedKmh={null}
        stops={mapStops}
      />

      <div className={styles.hud} ref={hudRef}>
        {hud}
      </div>

      <div className={styles.sheet} ref={sheetRef}>
        <section className={`${styles.idle} ${styles.idleSheet}`}>
          {hasBus ? (
            <>
              <div className={styles.idleEye}>
                <span className={styles.idleDot} />
                Next run
              </div>
              <div className={styles.idleTime}>{nextRunTime}</div>
              <div className={styles.idleWhere}>
                {nextRun ? nextRun.label : "Loading…"}
                {nextRun?.tomorrow ? " · tomorrow" : ""}
                {bundle?.assignedStop ? (
                  <>
                    {" "}
                    · from <b>{bundle.assignedStop.name}</b>
                  </>
                ) : null}
              </div>
              <div className={styles.idleNote}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 8a6 6 0 00-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
                  <path d="M13.7 21a2 2 0 01-3.4 0" />
                </svg>
                We&apos;ll ping you the moment the bus starts moving.
              </div>
            </>
          ) : (
            <>
              <div className={styles.idleEye}>
                <span className={styles.idleDot} />
                Not set up yet
              </div>
              <div className={styles.idleWhere}>
                {firstName} doesn&apos;t have a bus route assigned yet. Ask the school to
                assign one — tracking starts automatically after that.
              </div>
            </>
          )}

          {recapText && (
            <div className={styles.recap}>
              <div className={styles.recapIcon}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 6L9 17l-5-5" />
                </svg>
              </div>
              <div className={styles.recapText}>
                <b>{idle!.lastRun!.direction === "MORNING" ? "This morning:" : "This afternoon:"}</b>{" "}
                {recapText}
              </div>
            </div>
          )}

          {hasBus && <AbsenceToggle studentId={student.id} firstName={firstName} />}
        </section>

        {hasBus && (idle || pickupInitial) && (
          <div className={styles.sheetPanel}>
            {idle && (
              <>
                <button
                  type="button"
                  className={styles.lineToggle}
                  aria-expanded={open === "schedule"}
                  aria-controls="idle-schedule"
                  onClick={() => toggle("schedule")}
                >
                  <span>TODAY&apos;S SCHEDULE</span>
                  <span className={styles.lineCount}>{open === "schedule" ? "▴" : "▾"}</span>
                </button>
                {open === "schedule" && (
                  <div id="idle-schedule" className={styles.sheetLine}>
                    <div className={styles.sched}>
                      <ScheduleRow
                        time={timeLabel(idle.typicalStart.MORNING)}
                        name="Morning pickup"
                        done={idle.morningDone}
                        next={!idle.morningDone}
                      />
                      <ScheduleRow
                        time={timeLabel(idle.typicalStart.AFTERNOON)}
                        name="Afternoon run home"
                        done={idle.afternoonDone}
                        next={idle.morningDone && !idle.afternoonDone}
                      />
                    </div>
                    <a className={styles.allStops} href={`/history?child=${student.id}`}>
                      Trip history
                    </a>
                  </div>
                )}
              </>
            )}

            {pickupInitial && (
              <>
                <button
                  type="button"
                  className={`${styles.lineToggle} ${idle ? styles.lineToggleSplit : ""}`}
                  aria-expanded={open === "pickup"}
                  aria-controls="idle-pickup"
                  onClick={() => toggle("pickup")}
                >
                  <span>PICKUP SPOT</span>
                  <span className={styles.lineCount}>
                    {student.pickupLat != null ? "set" : "not set"} {open === "pickup" ? "▴" : "▾"}
                  </span>
                </button>
                {open === "pickup" && (
                  <div id="idle-pickup" className={styles.sheetLine}>
                    <PickupEditor
                      studentId={student.id}
                      initial={pickupInitial}
                      hasSaved={student.pickupLat != null && student.pickupLng != null}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function ScheduleRow({
  time,
  name,
  done,
  next,
}: {
  time: string;
  name: string;
  done: boolean;
  next: boolean;
}) {
  return (
    <div className={`${styles.schedRow} ${done ? styles.past : ""}`}>
      <span className={styles.schedTime}>{time}</span>
      <span className={styles.schedName}>{name}</span>
      {done ? (
        <span className={`${styles.schedTag} ${styles.schedDone}`}>done</span>
      ) : next ? (
        <span className={`${styles.schedTag} ${styles.schedNext}`}>up next</span>
      ) : null}
    </div>
  );
}

function RouteStop({
  name,
  meta,
  state,
}: {
  name: string;
  meta: string;
  state: "done" | "bus" | "mine" | "upcoming";
}) {
  const rowClass = [
    styles.stop,
    state === "done" && styles.done,
    state === "bus" && styles.busStop,
    state === "mine" && styles.mine,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={rowClass}>
      <div className={styles.node}>
        {state === "bus" && (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="3" y="6" width="18" height="11" rx="2" fill="#0A0E19" />
            <rect x="5" y="8" width="5" height="4" fill="#FFC900" />
            <rect x="14" y="8" width="5" height="4" fill="#FFC900" />
            <circle cx="8" cy="18" r="2" fill="#0A0E19" />
            <circle cx="16" cy="18" r="2" fill="#0A0E19" />
          </svg>
        )}
      </div>
      <div className={styles.txt}>
        <span className={state === "upcoming" ? `${styles.name} ${styles.dim}` : styles.name}>
          {name}
        </span>
        <span className={styles.meta}>{meta}</span>
      </div>
      {state === "done" && <span className={`${styles.tag} ${styles.tagDone}`}>done</span>}
      {state === "bus" && <span className={`${styles.tag} ${styles.tagNow}`}>next</span>}
      {state === "mine" && <span className={`${styles.tag} ${styles.tagMine}`}>your stop</span>}
    </div>
  );
}
