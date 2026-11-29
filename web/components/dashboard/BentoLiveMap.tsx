'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import type { Map as MapLibreMap, Marker, Popup } from 'maplibre-gl';
import type { RealtimeChannel } from '@supabase/supabase-js';
import 'maplibre-gl/dist/maplibre-gl.css';
import { RotateCcw } from 'lucide-react';
import { createClient } from '@/lib/supabase';
import { createBusMarker, type BusMarker } from '@/lib/bus-marker';
import { loadRoutePath } from '@/lib/road-path';
import { OSM_STYLE, collapseAttribution } from '@/lib/osm';
import type { LocationBroadcast } from '../../../shared/types';

type ActiveBusPosition = {
  busId: string;
  routeId: string;
  plateNumber: string;
  routeName: string;
  lat: number;
  lng: number;
  /** Device timestamp of the fix (ms). */
  fixTime: number;
  speed: number | null;
};

type BusEntry = {
  marker: Marker;
  bus: BusMarker;
  popup: Popup;
  plateNumber: string;
  routeName: string;
  /** Newest fix applied — older poll results never drag the bus backwards. */
  fixTime: number;
};

/** Fleet status for the HUD. `refresh` re-checks trips now. */
/** Ask the map to centre on (and follow) a bus. `n` makes repeat clicks count. */
export type BusFocus = { busId: string; n: number } | null;

function relativeTime(timestamp: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function schoolMarkerEl(): HTMLImageElement {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 30 30">
      <rect x="1" y="1" width="28" height="28" rx="8" fill="#0C1E3D" />
      <g transform="translate(7,6)" stroke="#FFC900" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" fill="none">
        <path d="M0 7l8-6.2 8 6.2v9.4a1.8 1.8 0 0 1-1.8 1.8H1.8A1.8 1.8 0 0 1 0 16.4z" />
        <path d="M5.4 17.6v-8h5.2v8" />
      </g>
    </svg>`;
  const el = document.createElement('img');
  el.src = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
  el.width = 30;
  el.height = 30;
  el.style.cursor = 'pointer';
  el.style.display = 'block';
  return el;
}

function popupHtml(plate: string, route: string, fixTime: number): string {
  return `<div style="font-family: inherit; font-size: 12px; padding: 2px 0;">
    <div style="font-weight: 700; color: #0A0A0A;">${escapeHtml(plate)}</div>
    <div style="color: #6B6B6B; margin-top: 2px;">${escapeHtml(route)}</div>
    <div style="color: #6B6B6B; margin-top: 1px; font-size: 11px;">${relativeTime(fixTime)}</div>
  </div>`;
}

const DEFAULT_CENTER: [number, number] = [3.3792, 6.5244]; // [lng, lat]
// Positions arrive live over Realtime; this poll only discovers trips that
// started/ended and is a fallback if a channel drops.
const POLL_MS = 20_000;
const FOCUS_ZOOM = 15;

/**
 * Live fleet map card on the dashboard home. Bus positions arrive over the
 * private bus:{busId} Realtime channels and glide by buffered playback
 * (lib/bus-marker.ts → lib/bus-playback.ts).
 */
export function BentoLiveMap({
  schoolLat,
  schoolLng,
  schoolAddress,
  focus = null,
}: {
  schoolLat?: number | null;
  schoolLng?: number | null;
  schoolAddress?: string | null;
  focus?: BusFocus;
}) {
  const hasSchoolLocation = typeof schoolLat === 'number' && typeof schoolLng === 'number';
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const glRef = useRef<any>(null);
  const entriesRef = useRef<Map<string, BusEntry>>(new Map());
  const channelsRef = useRef<Map<string, RealtimeChannel>>(new Map());
  const followBusIdRef = useRef<string | null>(null);
  const [busCount, setBusCount] = useState(0);
  const [lastFix, setLastFix] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [mapReady, setMapReady] = useState(false);
  const [notTracking, setNotTracking] = useState<string | null>(null);

  /** Create or glide one bus. Ignores fixes older than what's on screen. */
  const applyFix = useCallback((p: ActiveBusPosition) => {
    const map = mapRef.current;
    const gl = glRef.current;
    if (!map || !gl) return;
    const existing = entriesRef.current.get(p.busId);
    if (existing) {
      if (p.fixTime <= existing.fixTime) return;
      existing.fixTime = p.fixTime;
      existing.plateNumber = p.plateNumber || existing.plateNumber;
      existing.routeName = p.routeName || existing.routeName;
      existing.popup.setHTML(popupHtml(existing.plateNumber, existing.routeName, p.fixTime));
      existing.bus.setLabel(existing.plateNumber);
      existing.bus.setStatus({ speedKmh: p.speed });
      existing.bus.glideTo(
        [p.lng, p.lat],
        (pos) => {
          if (followBusIdRef.current === p.busId) mapRef.current?.setCenter(pos);
        },
        p.fixTime,
      );
    } else {
      const popup: Popup = new gl.Popup({ offset: 30, closeButton: false }).setHTML(
        popupHtml(p.plateNumber, p.routeName, p.fixTime),
      );
      const bus = createBusMarker(p.plateNumber);
      const marker: Marker = new gl.Marker({ element: bus.element, anchor: 'center', subpixelPositioning: true })
        .setLngLat([p.lng, p.lat])
        .setPopup(popup)
        .addTo(map);
      bus.attach(marker, p.fixTime);
      bus.setStatus({ speedKmh: p.speed });
      // Glide along the route's roads rather than straight across buildings.
      loadRoutePath(createClient(), p.routeId).then((path) => bus.setPath(path));
      entriesRef.current.set(p.busId, {
        marker,
        bus,
        popup,
        plateNumber: p.plateNumber,
        routeName: p.routeName,
        fixTime: p.fixTime,
      });
    }
    setLastFix((prev) => (prev == null || p.fixTime > prev ? p.fixTime : prev));
  }, []);

  const removeBus = useCallback((busId: string) => {
    const entry = entriesRef.current.get(busId);
    if (entry) {
      entry.bus.destroy();
      entry.marker.remove();
      entriesRef.current.delete(busId);
    }
    channelsRef.current.get(busId)?.unsubscribe();
    channelsRef.current.delete(busId);
    if (followBusIdRef.current === busId) followBusIdRef.current = null;
  }, []);

  const loadBusPositions = useCallback(async () => {
    const supabase = createClient();
    const { data: activeTrips } = await supabase
      .from('trips')
      .select('id, bus_id, route_id, bus:buses(plate_number), route:routes(name)')
      .eq('status', 'ACTIVE');
    if (!mapRef.current) return;

    const trips = activeTrips ?? [];
    const meta = new Map<string, { routeId: string; plate: string; route: string }>();
    const positions: ActiveBusPosition[] = [];
    await Promise.all(
      trips.map(async (trip) => {
        const busField = trip.bus as unknown;
        const routeField = trip.route as unknown;
        const bus = (Array.isArray(busField) ? busField[0] : busField) as { plate_number: string } | null;
        const route = (Array.isArray(routeField) ? routeField[0] : routeField) as { name: string } | null;
        const busId = trip.bus_id as string;
        meta.set(busId, {
          routeId: trip.route_id as string,
          plate: bus?.plate_number ?? '—',
          route: route?.name ?? '—',
        });

        const { data: location } = await supabase
          .from('trip_locations')
          .select('latitude, longitude, speed, recorded_at')
          .eq('trip_id', trip.id)
          .order('recorded_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (location) {
          positions.push({
            busId,
            routeId: trip.route_id as string,
            plateNumber: bus?.plate_number ?? '—',
            routeName: route?.name ?? '—',
            lat: location.latitude,
            lng: location.longitude,
            fixTime: new Date(location.recorded_at).getTime(),
            speed: location.speed ?? null,
          });
        }
      }),
    );
    if (!mapRef.current) return;

    // Buses whose trip ended.
    for (const busId of [...entriesRef.current.keys(), ...channelsRef.current.keys()]) {
      if (!meta.has(busId)) removeBus(busId);
    }
    positions.forEach(applyFix);

    // Live positions for every active bus (including ones with no fix yet).
    meta.forEach((m, busId) => {
      if (channelsRef.current.has(busId)) return;
      const channel = supabase
        .channel(`bus:${busId}`, { config: { private: true } })
        .on('broadcast', { event: 'location_update' }, (message) => {
          const payload = message.payload as LocationBroadcast;
          const t = Date.parse(payload.timestamp);
          const entry = entriesRef.current.get(busId);
          applyFix({
            busId,
            routeId: m.routeId,
            plateNumber: entry?.plateNumber ?? m.plate,
            routeName: entry?.routeName ?? m.route,
            lat: payload.lat,
            lng: payload.lng,
            fixTime: Number.isFinite(t) ? t : Date.now(),
            speed: payload.speed ?? null,
          });
          setBusCount(entriesRef.current.size);
        })
        .on('broadcast', { event: 'trip_ended' }, () => {
          removeBus(busId);
          setBusCount(entriesRef.current.size);
        })
        .subscribe();
      channelsRef.current.set(busId, channel);
    });

    setBusCount(entriesRef.current.size);
    setIsLoading(false);
  }, [applyFix, removeBus]);

  // Initialize map
  useEffect(() => {
    if (!mapContainerRef.current) return;
    let cancelled = false;
    let schoolMarker: Marker | null = null;
    const entries = entriesRef.current;
    const channels = channelsRef.current;

    (async () => {
      const maplibregl = (await import('maplibre-gl')).default;
      if (cancelled || !mapContainerRef.current) return;
      glRef.current = maplibregl;

      const center: [number, number] = hasSchoolLocation
        ? [schoolLng as number, schoolLat as number]
        : DEFAULT_CENTER;

      const map = new maplibregl.Map({
        container: mapContainerRef.current,
        style: OSM_STYLE,
        center,
        zoom: hasSchoolLocation ? 13 : 11,
        attributionControl: false,
      });
      map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
      map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
      collapseAttribution(map);
      mapRef.current = map;

      map.on('dragstart', () => {
        followBusIdRef.current = null;
      });

      if (hasSchoolLocation) {
        const popup = new maplibregl.Popup({ offset: 18, closeButton: false }).setHTML(
          `<div style="font-family: inherit; font-size: 12px; padding: 2px 0;">
            <div style="font-weight: 700; color: #0A0A0A;">School</div>
            ${schoolAddress ? `<div style="color: #6B6B6B; margin-top: 2px;">${escapeHtml(schoolAddress)}</div>` : ''}
          </div>`,
        );
        schoolMarker = new maplibregl.Marker({ element: schoolMarkerEl() })
          .setLngLat([schoolLng as number, schoolLat as number])
          .setPopup(popup)
          .addTo(map);
      }

      map.on('load', () => {
        if (!cancelled) setMapReady(true);
      });
    })();

    return () => {
      cancelled = true;
      entries.forEach(({ marker, bus }) => {
        bus.destroy();
        marker.remove();
      });
      entries.clear();
      channels.forEach((c) => c.unsubscribe());
      channels.clear();
      schoolMarker?.remove();
      mapRef.current?.remove();
      mapRef.current = null;
      setMapReady(false);
    };
  }, [hasSchoolLocation, schoolLat, schoolLng, schoolAddress]);

  // Load once the map is ready, then re-check the trip list periodically.
  useEffect(() => {
    if (!mapReady) return;
    loadBusPositions();
    const id = setInterval(loadBusPositions, POLL_MS);
    const onVisible = () => {
      if (!document.hidden) loadBusPositions();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [mapReady, loadBusPositions]);

  // Focus requested from Today's Trips: centre on that bus and follow it.
  useEffect(() => {
    if (!focus || !mapReady) return;
    const entry = entriesRef.current.get(focus.busId);
    const map = mapRef.current;
    if (!entry || !map) {
      setNotTracking(focus.busId);
      const t = setTimeout(() => setNotTracking(null), 3000);
      return () => clearTimeout(t);
    }
    setNotTracking(null);
    followBusIdRef.current = focus.busId;
    const pos = entry.bus.position();
    if (pos) map.easeTo({ center: pos, zoom: Math.max(map.getZoom(), FOCUS_ZOOM), duration: 700 });
    if (!entry.popup.isOpen()) entry.marker.togglePopup();
  }, [focus, mapReady]);

  // Tick the "last updated" label once a second.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!lastFix) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [lastFix]);

  return (
    // No hover lift on this card: moving the card under the map made the buses shimmer.
    <div className="bg-surface shadow-[var(--shadow-card)] rounded-[var(--radius-card)] overflow-hidden">
      <div className="p-4 pb-0 flex items-center justify-between">
        <span className="text-[14px] font-semibold text-ink">Live Map</span>
        <div className="flex items-center gap-3">
          {!isLoading && (
            <div className="flex items-center gap-1.5">
              <span
                className={`w-[6px] h-[6px] rounded-full ${busCount > 0 ? 'bg-green animate-pulse-dot' : 'bg-sub/50'}`}
                aria-hidden
              />
              <span className={`text-[12px] font-medium ${busCount > 0 ? 'text-green' : 'text-sub'}`}>
                {busCount} {busCount === 1 ? 'bus' : 'buses'} tracking
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={loadBusPositions}
            className="flex items-center gap-1 text-[12px] text-sub hover:text-ink transition-colors duration-100 border border-rule rounded-[var(--radius-btn)] px-2 py-1"
            aria-label="Refresh bus positions"
          >
            <RotateCcw size={12} />
            Refresh
          </button>
        </div>
      </div>

      <div className="relative mt-3">
        <div ref={mapContainerRef} className="h-[340px] w-full" />

        {notTracking && (
          <div className="absolute top-3 left-3 bg-white/95 rounded-[var(--radius-chip)] px-3 py-1.5 shadow-[var(--shadow-float)] z-10 text-[12px] text-ink">
            That bus hasn&apos;t sent a location yet.
          </div>
        )}

        {lastFix && (
          <div className="absolute bottom-3 left-3 bg-white/90 backdrop-blur rounded-[var(--radius-chip)] px-3 py-1.5 shadow-[var(--shadow-float)] z-10">
            <span className="board-figure text-[11px] text-sub">Last update {relativeTime(lastFix)}</span>
          </div>
        )}
      </div>
    </div>
  );
}
