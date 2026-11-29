'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import type { Map as MapLibreMap, Marker } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { RotateCcw } from 'lucide-react';
import { createClient } from '@/lib/supabase';
import { createBusMarker, type BusMarker } from '@/lib/bus-marker';
import { loadRoutePath } from '@/lib/road-path';
import { OSM_STYLE, collapseAttribution } from '@/lib/osm';

type ActiveBusPosition = {
  busId: string;
  routeId: string;
  plateNumber: string;
  routeName: string;
  lat: number;
  lng: number;
  lastUpdateTime: number;
  speed: number | null;
};

/** Ask the map to centre on (and follow) a bus. `n` makes repeat clicks count. */
export type BusFocus = { busId: string; n: number } | null;

function relativeTime(timestamp: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

function svgIconUrl(svg: string): string {
  return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

function schoolIconUrl(): string {
  return svgIconUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 30 30">
      <rect x="1" y="1" width="28" height="28" rx="8" fill="#0C1E3D" />
      <g transform="translate(7,6)" stroke="#FFC900" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" fill="none">
        <path d="M0 7l8-6.2 8 6.2v9.4a1.8 1.8 0 0 1-1.8 1.8H1.8A1.8 1.8 0 0 1 0 16.4z" />
        <path d="M5.4 17.6v-8h5.2v8" />
      </g>
    </svg>`);
}

// MapLibre markers take an HTML element rather than Google's icon descriptor —
// build an <img> from the same SVG data URL.
function iconMarkerEl(url: string, size: number): HTMLImageElement {
  const el = document.createElement('img');
  el.src = url;
  el.width = size;
  el.height = size;
  el.style.cursor = 'pointer';
  el.style.display = 'block';
  return el;
}

const DEFAULT_CENTER: [number, number] = [3.3792, 6.5244]; // [lng, lat]
// Driver phones ping every ~10s; refresh on the same beat so buses keep moving.
const REFRESH_MS = 10_000;
const FOCUS_ZOOM = 15;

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
  const markersRef = useRef<Map<string, { marker: Marker; bus: BusMarker; popup: import('maplibre-gl').Popup }>>(new Map());
  // Bus the camera is following (picked from Today's Trips; a drag stops it).
  const followBusIdRef = useRef<string | null>(null);
  const [buses, setBuses] = useState<ActiveBusPosition[]>([]);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [relativeLabel, setRelativeLabel] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [mapReady, setMapReady] = useState(false);
  const [notTracking, setNotTracking] = useState<string | null>(null);

  const loadBusPositions = useCallback(async () => {
    const supabase = createClient();
    const { data: activeTrips } = await supabase
      .from('trips')
      .select('id, bus_id, route_id, bus:buses(plate_number), route:routes(name)')
      .eq('status', 'ACTIVE');

    const positions: ActiveBusPosition[] = [];
    await Promise.all(
      (activeTrips ?? []).map(async (trip) => {
        const busField = trip.bus as unknown;
        const routeField = trip.route as unknown;
        const bus = Array.isArray(busField) ? busField[0] : busField;
        const route = Array.isArray(routeField) ? routeField[0] : routeField;

        const { data: location } = await supabase
          .from('trip_locations')
          .select('latitude, longitude, speed, recorded_at')
          .eq('trip_id', trip.id)
          .order('recorded_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (location) {
          positions.push({
            busId: trip.bus_id as string,
            routeId: trip.route_id as string,
            plateNumber: (bus as { plate_number: string } | null)?.plate_number ?? '—',
            routeName: (route as { name: string } | null)?.name ?? '—',
            lat: location.latitude,
            lng: location.longitude,
            lastUpdateTime: new Date(location.recorded_at).getTime(),
            speed: location.speed ?? null,
          });
        }
      }),
    );

    setBuses(positions);
    setLastUpdated(Date.now());
    setIsLoading(false);
  }, []);

  // Initialize map
  useEffect(() => {
    if (!mapContainerRef.current) return;
    let cancelled = false;
    let schoolMarker: Marker | null = null;
    const markers = markersRef.current;

    (async () => {
      const maplibregl = (await import('maplibre-gl')).default;
      if (cancelled || !mapContainerRef.current) return;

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

      // Dragging the map hands the camera back to the admin.
      map.on('dragstart', () => {
        followBusIdRef.current = null;
      });

      if (hasSchoolLocation) {
        const popup = new maplibregl.Popup({ offset: 18, closeButton: false }).setHTML(
          `<div style="font-family: inherit; font-size: 12px; padding: 2px 0;">
            <div style="font-weight: 700; color: #0A0A0A;">School</div>
            ${schoolAddress ? `<div style="color: #6B6B6B; margin-top: 2px;">${schoolAddress}</div>` : ''}
          </div>`,
        );
        schoolMarker = new maplibregl.Marker({ element: iconMarkerEl(schoolIconUrl(), 30) })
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
      markers.forEach(({ marker, bus }) => {
        bus.destroy();
        marker.remove();
      });
      markers.clear();
      schoolMarker?.remove();
      mapRef.current?.remove();
      mapRef.current = null;
      setMapReady(false);
    };
  }, [hasSchoolLocation, schoolLat, schoolLng, schoolAddress]);

  // Keep one gliding bus per vehicle: new fixes glide the existing marker
  // rather than tearing every marker down and redrawing it.
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    let cancelled = false;

    (async () => {
      const maplibregl = (await import('maplibre-gl')).default;
      if (cancelled) return;

      const live = new Set(buses.map((b) => b.busId));
      for (const [busId, entry] of markersRef.current) {
        if (!live.has(busId)) {
          entry.bus.destroy();
          entry.marker.remove();
          markersRef.current.delete(busId);
          if (followBusIdRef.current === busId) followBusIdRef.current = null;
        }
      }

      const follow = (busId: string) => (pos: [number, number]) => {
        if (followBusIdRef.current === busId) mapRef.current?.setCenter(pos);
      };

      buses.forEach((bus) => {
        const html = `<div style="font-family: inherit; font-size: 12px; padding: 2px 0;">
            <div style="font-weight: 700; color: #0A0A0A;">${bus.plateNumber}</div>
            <div style="color: #6B6B6B; margin-top: 2px;">${bus.routeName}</div>
            <div style="color: #6B6B6B; margin-top: 1px; font-size: 11px;">${relativeTime(bus.lastUpdateTime)}</div>
          </div>`;
        const existing = markersRef.current.get(bus.busId);
        if (existing) {
          existing.popup.setHTML(html);
          existing.bus.setLabel(bus.plateNumber);
          existing.bus.setStatus({ speedKmh: bus.speed });
          existing.bus.glideTo([bus.lng, bus.lat], follow(bus.busId));
          return;
        }
        const popup = new maplibregl.Popup({ offset: 30, closeButton: false }).setHTML(html);
        const busMarker = createBusMarker(bus.plateNumber);
        const marker = new maplibregl.Marker({ element: busMarker.element, anchor: 'center' })
          .setLngLat([bus.lng, bus.lat])
          .setPopup(popup)
          .addTo(map);
        busMarker.attach(marker);
        busMarker.setStatus({ speedKmh: bus.speed });
        // Glide along the route's roads rather than straight across buildings.
        loadRoutePath(createClient(), bus.routeId).then((path) => busMarker.setPath(path));
        markersRef.current.set(bus.busId, { marker, bus: busMarker, popup });
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [buses, mapReady]);

  // Focus requested from Today's Trips: centre on that bus and follow it.
  useEffect(() => {
    if (!focus || !mapReady) return;
    const entry = markersRef.current.get(focus.busId);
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

  // Live: load now, then refresh positions on the driver app's ping cadence.
  useEffect(() => {
    // Async load; state is set once the fetch resolves, not synchronously here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadBusPositions();
    const id = setInterval(loadBusPositions, REFRESH_MS);
    return () => clearInterval(id);
  }, [loadBusPositions]);

  // Relative time label update
  useEffect(() => {
    if (!lastUpdated) return;

    function update() {
      if (!lastUpdated) return;
      setRelativeLabel(relativeTime(lastUpdated));
    }

    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [lastUpdated]);

  return (
    <div className="bg-surface shadow-[var(--shadow-card)] rounded-[var(--radius-card)] overflow-hidden hover:shadow-[var(--shadow-float)] hover:-translate-y-0.5 transition-all duration-200">
      {/* Card header */}
      <div className="p-4 pb-0 flex items-center justify-between">
        <span className="text-[14px] font-semibold text-ink">Live Map</span>
        <div className="flex items-center gap-3">
          {!isLoading && (
            <div className="flex items-center gap-1.5">
              <span className="w-[6px] h-[6px] rounded-full bg-green animate-pulse-dot" aria-hidden />
              <span className="text-[12px] font-medium text-green">
                {buses.length} {buses.length === 1 ? 'bus' : 'buses'} tracking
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

      {/* Map container */}
      <div className="relative mt-3">
        <div ref={mapContainerRef} className="h-[340px] w-full" />

        {notTracking && (
          <div className="absolute top-3 left-3 bg-white/95 rounded-[var(--radius-chip)] px-3 py-1.5 shadow-[var(--shadow-float)] z-10 text-[12px] text-ink">
            That bus hasn&apos;t sent a location yet.
          </div>
        )}

        {/* Last updated pill */}
        {lastUpdated && (
          <div className="absolute bottom-3 left-3 bg-white/90 backdrop-blur rounded-[var(--radius-chip)] px-3 py-1.5 shadow-[var(--shadow-float)] z-10">
            <span className="board-figure text-[11px] text-sub">
              Last updated {relativeLabel}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
