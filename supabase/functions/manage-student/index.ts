import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  createStudentSchema,
  updateStudentSchema,
  bulkImportStudentSchema,
  inviteParentSchema,
} from '../../../shared/schemas.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, PATCH, GET, OPTIONS',
  'Access-Control-Allow-Headers':
    'authorization, content-type, x-client-info, apikey',
};

type StudentRow = {
  id: string;
  school_id: string;
  name: string;
  class_name: string;
  route_id: string | null;
  stop_id: string | null;
  photo_url: string | null;
  medical_notes: string | null;
  is_active: boolean;
};

type StudentListRow = StudentRow & {
  route: { name: string; type: string } | { name: string; type: string }[] | null;
  stop: { name: string } | { name: string }[] | null;
  student_parents?: { count: number }[];
};

function mapStudentRow(row: StudentRow) {
  return {
    id: row.id,
    schoolId: row.school_id,
    name: row.name,
    className: row.class_name,
    routeId: row.route_id ?? undefined,
    stopId: row.stop_id ?? undefined,
    photoUrl: row.photo_url ?? undefined,
    medicalNotes: row.medical_notes ?? undefined,
    isActive: row.is_active,
  };
}

// Lagos-biased geocode, mirroring manage-school's school-address geocoding.
// Best-effort: a failed/absent lookup never blocks student creation, it just
// leaves pickup_lat/pickup_lng null until an admin fixes it via Map Students.
// Mapbox (not Google): the pk. token is public by design — it already ships
// inside the mobile apps and eas.json — so no per-project secret is needed.
const MAPBOX_TOKEN =
  Deno.env.get('MAPBOX_TOKEN') ??
  'pk.eyJ1Ijoib2R1b2xhZmVtaSIsImEiOiJjbXB2MzNsNjIwbWs3MnFzZmw3cnVnbzRqIn0.tYTtzTVfJJQZsKsE_aLUWA';

async function geocodeAddress(
  address: string,
): Promise<{ lat: number; lng: number } | null> {
  try {
    const url =
      // bbox is minLng,minLat,maxLng,maxLat — Lagos State (approx).
      `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(address)}.json` +
      `?access_token=${MAPBOX_TOKEN}&country=ng&bbox=2.7,6.35,4.33,6.70&proximity=3.3792,6.5244&limit=1`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const json = await res.json() as {
      features?: Array<{ center: [number, number] }>;
    };
    const center = json.features?.[0]?.center;
    if (center && center.length === 2) {
      return { lat: center[1], lng: center[0] };
    }
    return null;
  } catch (err) {
    console.warn(`Mapbox geocoding failed for address "${address}":`, (err as Error).message);
    return null;
  }
}

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// ----- Stop assignment (snap or create) -----
// The driver app walks the route stop by stop and groups students by stop_id,
// so every student with coordinates needs one. A student within
// STOP_SNAP_RADIUS_M of an existing stop shares it (same street); farther out,
// the student's own street becomes a NEW stop on the route — snapping to a
// far-away stop would send the bus to the wrong place.
const STOP_SNAP_RADIUS_M = 250;

type StopRow = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  sequence: number;
};

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// "The student's street": first comma segment of the address, house number
// stripped ("54 Alabi St, Bucknor, Lagos" → "Alabi St").
function streetFromAddress(address: string | null | undefined, fallback: string): string {
  const first = (address ?? '').split(',')[0].trim();
  const street = first.replace(/^\d+[a-zA-Z]?\s+/, '').trim();
  return street || fallback;
}

// Snap to the nearest stop in workingStops or create a new one on the route.
// workingStops is mutated so repeated calls within one request share newly
// created stops (several imported students on the same new street → one stop).
async function resolveStopId(
  supabase: SupabaseClient,
  routeId: string,
  lat: number,
  lng: number,
  address: string | null | undefined,
  fallbackName: string,
  workingStops: StopRow[],
): Promise<string | null> {
  let best: StopRow | null = null;
  let bestDist = Infinity;
  for (const stop of workingStops) {
    const d = haversineMeters(lat, lng, stop.latitude, stop.longitude);
    if (d < bestDist) {
      best = stop;
      bestDist = d;
    }
  }
  if (best && bestDist <= STOP_SNAP_RADIUS_M) return best.id;

  const name = streetFromAddress(address, fallbackName);
  const sequence = workingStops.reduce((m, s) => Math.max(m, s.sequence), 0) + 1;
  const { data: created, error } = await supabase
    .from('stops')
    .insert({ route_id: routeId, name, latitude: lat, longitude: lng, sequence })
    .select('id, name, latitude, longitude, sequence')
    .single();
  if (error || !created) {
    console.warn('[manage-student] failed to create stop:', error?.message);
    return best?.id ?? null;
  }
  workingStops.push(created as StopRow);
  return created.id;
}

async function loadRouteStops(
  supabase: SupabaseClient,
  routeId: string,
): Promise<StopRow[]> {
  const { data } = await supabase
    .from('stops')
    .select('id, name, latitude, longitude, sequence')
    .eq('route_id', routeId);
  return (data ?? []) as StopRow[];
}

async function authenticate(
  req: Request,
): Promise<
  | { ok: true; supabase: SupabaseClient; schoolId: string }
  | { ok: false; response: Response }
> {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader) {
    return {
      ok: false,
      response: jsonResponse(
        { error: 'Missing Authorization header', statusCode: 401 },
        401,
      ),
    };
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    {
      global: { headers: { Authorization: authHeader } },
    },
  );

  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError || !userData.user) {
    return {
      ok: false,
      response: jsonResponse(
        { error: 'Invalid or expired session', statusCode: 401 },
        401,
      ),
    };
  }

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('role, school_id')
    .eq('id', userData.user.id)
    .single();

  if (
    profileError ||
    !profile ||
    profile.role !== 'SCHOOL_ADMIN' ||
    !profile.school_id
  ) {
    return {
      ok: false,
      response: jsonResponse(
        {
          error: 'Forbidden: SCHOOL_ADMIN role required',
          statusCode: 403,
        },
        403,
      ),
    };
  }

  return { ok: true, supabase, schoolId: profile.school_id };
}

async function handleCreate(
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const auth = await authenticate(req);
  if (!auth.ok) return auth.response;
  const { supabase, schoolId } = auth;

  const parseResult = createStudentSchema.safeParse({
    ...body,
    schoolId,
  });

  if (!parseResult.success) {
    return jsonResponse(
      {
        error: 'Validation error',
        statusCode: 400,
        details: parseResult.error.issues,
      },
      400,
    );
  }

  const validated = parseResult.data;

  if (validated.routeId) {
    const { data: route, error: routeError } = await supabase
      .from('routes')
      .select('id')
      .eq('id', validated.routeId)
      .eq('school_id', schoolId)
      .single();

    if (routeError || !route) {
      return jsonResponse(
        {
          error: 'Route not found or does not belong to your school',
          statusCode: 404,
        },
        404,
      );
    }
  }

  if (validated.stopId) {
    if (!validated.routeId) {
      return jsonResponse(
        { error: 'stopId requires routeId', statusCode: 400 },
        400,
      );
    }

    const { data: stop, error: stopError } = await supabase
      .from('stops')
      .select('id')
      .eq('id', validated.stopId)
      .eq('route_id', validated.routeId)
      .single();

    if (stopError || !stop) {
      return jsonResponse(
        {
          error: 'Stop not found or does not belong to the specified route',
          statusCode: 404,
        },
        404,
      );
    }
  }

  // Trust Places-selected coordinates from the client when present; otherwise
  // geocode the address server-side (best-effort — never blocks creation).
  let pickupLat: number | null = validated.pickupLat ?? null;
  let pickupLng: number | null = validated.pickupLng ?? null;
  if (validated.pickupAddress && (pickupLat === null || pickupLng === null)) {
    const coords = await geocodeAddress(validated.pickupAddress);
    if (coords) {
      pickupLat = coords.lat;
      pickupLng = coords.lng;
    }
  }

  // No explicit stop from the client: snap to the nearest stop on the route,
  // or create one for the student's street.
  let stopId: string | null = validated.stopId ?? null;
  if (!stopId && validated.routeId && pickupLat !== null && pickupLng !== null) {
    const workingStops = await loadRouteStops(supabase, validated.routeId);
    stopId = await resolveStopId(
      supabase,
      validated.routeId,
      pickupLat,
      pickupLng,
      validated.pickupAddress,
      `${validated.name}'s pickup`,
      workingStops,
    );
  }

  const { data: inserted, error: insertError } = await supabase
    .from('students')
    .insert({
      school_id: validated.schoolId,
      name: validated.name,
      class_name: validated.className,
      route_id: validated.routeId ?? null,
      stop_id: stopId,
      trip_type: validated.routeId && validated.tripType ? validated.tripType : 'BOTH',
      medical_notes: validated.medicalNotes ?? null,
      pickup_address: validated.pickupAddress ?? null,
      pickup_lat: pickupLat,
      pickup_lng: pickupLng,
    })
    .select()
    .single();

  if (insertError) {
    console.error('[manage-student] create failed:', insertError.message);
    return jsonResponse(
      { error: 'Failed to create student', statusCode: 500 },
      500,
    );
  }

  return jsonResponse(
    {
      data: mapStudentRow(inserted as StudentRow),
      message: 'Student created',
    },
    201,
  );
}

async function handleUpdate(req: Request): Promise<Response> {
  const auth = await authenticate(req);
  if (!auth.ok) return auth.response;
  const { supabase, schoolId } = auth;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body', statusCode: 400 }, 400);
  }

  const parseResult = updateStudentSchema.safeParse(body);
  if (!parseResult.success) {
    return jsonResponse(
      {
        error: 'Validation error',
        statusCode: 400,
        details: parseResult.error.issues,
      },
      400,
    );
  }

  const validated = parseResult.data;

  const updateObj: Record<string, unknown> = {};
  if (validated.name !== undefined) {
    updateObj.name = validated.name;
  }
  if (validated.className !== undefined) {
    updateObj.class_name = validated.className;
  }
  if (validated.photoUrl !== undefined) {
    updateObj.photo_url = validated.photoUrl;
  }
  if (validated.medicalNotes !== undefined) {
    updateObj.medical_notes = validated.medicalNotes;
  }
  if (validated.isActive !== undefined) {
    updateObj.is_active = validated.isActive;
  }
  if (validated.tripType !== undefined) {
    updateObj.trip_type = validated.tripType;
  }
  if (validated.pickupAddress !== undefined) {
    updateObj.pickup_address = validated.pickupAddress;
  }
  if (validated.pickupLat !== undefined) {
    updateObj.pickup_lat = validated.pickupLat;
  }
  if (validated.pickupLng !== undefined) {
    updateObj.pickup_lng = validated.pickupLng;
  }
  // Address changed but no trusted coordinates came with it (the client
  // didn't pick a Places suggestion) — geocode server-side, same fallback
  // handleCreate already uses, instead of leaving pickup_lat/pickup_lng
  // stale relative to the new address.
  if (
    validated.pickupAddress &&
    validated.pickupLat === undefined &&
    validated.pickupLng === undefined
  ) {
    const coords = await geocodeAddress(validated.pickupAddress);
    if (coords) {
      updateObj.pickup_lat = coords.lat;
      updateObj.pickup_lng = coords.lng;
    }
  }

  if (validated.stopId !== undefined && validated.stopId !== null) {
    const effectiveRouteId =
      validated.routeId !== undefined ? validated.routeId : undefined;
    if (effectiveRouteId === undefined || effectiveRouteId === null) {
      return jsonResponse(
        { error: 'stopId requires routeId', statusCode: 400 },
        400,
      );
    }
  }

  if (validated.routeId !== undefined) {
    if (validated.routeId === null) {
      updateObj.route_id = null;
      updateObj.stop_id = null;
    } else {
      const { data: route, error: routeError } = await supabase
        .from('routes')
        .select('id')
        .eq('id', validated.routeId)
        .eq('school_id', schoolId)
        .single();

      if (routeError || !route) {
        return jsonResponse(
          {
            error: 'Route not found or does not belong to your school',
            statusCode: 404,
          },
          404,
        );
      }
      updateObj.route_id = validated.routeId;
    }
  }

  if (validated.stopId !== undefined) {
    if (validated.stopId === null) {
      updateObj.stop_id = null;
    } else {
      const routeIdForStop =
        updateObj.route_id !== undefined
          ? (updateObj.route_id as string | null)
          : validated.routeId;

      if (!routeIdForStop) {
        return jsonResponse(
          { error: 'stopId requires routeId', statusCode: 400 },
          400,
        );
      }

      const { data: stop, error: stopError } = await supabase
        .from('stops')
        .select('id')
        .eq('id', validated.stopId)
        .eq('route_id', routeIdForStop)
        .single();

      if (stopError || !stop) {
        return jsonResponse(
          {
            error:
              'Stop not found or does not belong to the specified route',
            statusCode: 404,
          },
          404,
        );
      }
      updateObj.stop_id = validated.stopId;
    }
  }

  if (Object.keys(updateObj).length === 0) {
    return jsonResponse(
      { error: 'No fields to update', statusCode: 400 },
      400,
    );
  }

  const { data: updated, error: updateError } = await supabase
    .from('students')
    .update(updateObj)
    .eq('id', validated.id)
    .select()
    .single();

  if (updateError) {
    if (updateError.code === 'PGRST116') {
      return jsonResponse(
        { error: 'Student not found', statusCode: 404 },
        404,
      );
    }
    console.error('[manage-student] update failed:', updateError.message);
    return jsonResponse(
      { error: 'Failed to update student', statusCode: 400 },
      400,
    );
  }

  return jsonResponse(
    {
      data: mapStudentRow(updated as StudentRow),
      message: 'Student updated',
    },
    200,
  );
}

// ── Parents: shared by invite-parent and bulk import ─────────────────────────

const PARENT_APP_URL = 'https://app.busbuzz.com.ng';

function serviceClient(): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')!)['default'],
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadSchoolName(supabase: SupabaseClient, schoolId: string): Promise<string> {
  const { data } = await supabase.from('schools').select('name').eq('id', schoolId).maybeSingle();
  return (data as { name?: string } | null)?.name ?? 'Your school';
}

type LinkResult =
  | { ok: true; parentId: string; isNewUser: boolean; newlyLinked: boolean }
  | { ok: false; error: string };

// Find-or-create the parent account, then link it to the student.
// Parents are created already-confirmed (not invited). The parent app is a
// code-login PWA, so an invite / email-confirmation LINK is useless — it
// opens in a browser tab, not the installed app — and, worse, leaves the
// account unconfirmed, which makes signInWithOtp send a "Confirm signup"
// link instead of the 6-digit login code. A confirmed account takes the
// Magic Link / OTP code path straight away. The welcome email (below) only
// tells the parent where to sign in; it carries no login link.
async function linkParent(
  service: SupabaseClient,
  studentId: string,
  email: string,
  name: string | undefined,
): Promise<LinkResult> {
  let parentId: string;
  let isNewUser: boolean;

  const created = await service.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { name: name ?? email },
  });

  if (created.error) {
    if (!(created.error.message ?? '').includes('already been registered')) {
      console.error('[manage-student] createUser failed:', created.error.message);
      return { ok: false, error: 'Failed to create parent account' };
    }
    // Existing account: generateLink is the cheapest email → user lookup.
    // It only RETURNS a link — nothing is emailed.
    const lookup = await service.auth.admin.generateLink({ type: 'magiclink', email });
    if (lookup.error || !lookup.data.user) {
      return { ok: false, error: 'Failed to look up parent account' };
    }
    parentId = lookup.data.user.id;
    isNewUser = false;

    const { data: profile } = await service
      .from('profiles')
      .select('role, name')
      .eq('id', parentId)
      .maybeSingle();
    if (!profile) {
      // Login account exists but its profile row is gone (e.g. deleted by hand
      // in the table editor — that leaves auth.users behind). student_parents
      // references profiles, so recreate it as a parent instead of failing.
      const { error: healError } = await service
        .from('profiles')
        .insert({ id: parentId, name: name ?? email, role: 'PARENT', email });
      if (healError && healError.code !== '23505') {
        console.error('[manage-student] profile repair failed:', healError.message);
        return { ok: false, error: 'Parent account is incomplete — contact BusBuzz support' };
      }
    }
    const role = (profile as { role?: string } | null)?.role;
    if (role && role !== 'PARENT') {
      return {
        ok: false,
        error: `${email} belongs to a ${role.replace('_', ' ').toLowerCase()} account — use a different email for the parent`,
      };
    }
    // Fill in a real name if the account only had its email as a name.
    const currentName = (profile as { name?: string } | null)?.name;
    if (name && (!currentName || currentName === email)) {
      await service.from('profiles').update({ name }).eq('id', parentId);
    }
  } else {
    if (!created.data.user) return { ok: false, error: 'Failed to create parent account' };
    parentId = created.data.user.id;
    isNewUser = true;
  }

  const { error: linkError } = await service
    .from('student_parents')
    .insert({ student_id: studentId, parent_id: parentId });
  if (linkError && linkError.code !== '23505') {
    console.error('[manage-student] link failed:', linkError.code, linkError.message);
    return { ok: false, error: 'Failed to link parent to student' };
  }
  return { ok: true, parentId, isNewUser, newlyLinked: !linkError };
}

// "Your child has been added to BusBuzz" — instructions only, no login link
// (see linkParent). Best-effort: returns false (never throws) when Resend
// isn't configured or rejects the send, so the caller can tell the admin.
async function sendParentWelcomeEmail(opts: {
  to: string;
  parentName?: string;
  childNames: string[];
  schoolName: string;
}): Promise<boolean> {
  const resendKey = Deno.env.get('RESEND_API_KEY');
  if (!resendKey) {
    console.warn('[manage-student] RESEND_API_KEY not set — parent welcome email skipped');
    return false;
  }
  const from = Deno.env.get('PARENT_FROM_EMAIL') ?? 'BusBuzz <hello@busbuzz.com.ng>';
  const school = escapeHtml(opts.schoolName);
  const children = opts.childNames.map(escapeHtml);
  const childList =
    children.length === 1
      ? `<b>${children[0]}</b>`
      : children.slice(0, -1).map((c) => `<b>${c}</b>`).join(', ') + ` and <b>${children.at(-1)}</b>`;
  const greeting = opts.parentName ? `Hello ${escapeHtml(opts.parentName)},` : 'Hello,';
  const email = escapeHtml(opts.to);

  const html = `
  <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:0 auto;color:#0A0E19;">
    <div style="height:6px;background:#FFC900;border-radius:6px 6px 0 0;"></div>
    <div style="padding:28px 24px;">
      <p style="font-family:monospace;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#888;margin:0 0 10px;">${school}</p>
      <h1 style="font-size:22px;margin:0 0 16px;">Track the school bus live with BusBuzz</h1>
      <p style="font-size:15px;line-height:1.6;margin:0 0 12px;">${greeting}</p>
      <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">${school} has added you as a parent of ${childList} on BusBuzz. You'll see the bus on a live map and get alerts when it's on the way, nearly at your stop, and when your child boards and is dropped off.</p>
      <div style="background:#F5F3EE;border-radius:12px;padding:18px 20px;margin:0 0 20px;">
        <p style="font-size:14px;font-weight:700;margin:0 0 10px;">To get started:</p>
        <ol style="font-size:14px;line-height:1.7;margin:0;padding-left:20px;">
          <li>On your phone, open <a href="${PARENT_APP_URL}" style="color:#0A0E19;font-weight:700;">app.busbuzz.com.ng</a></li>
          <li>Sign in with <b>${email}</b> — we'll email you a 6-digit code</li>
          <li>Add BusBuzz to your Home Screen and tap <b>Enable notifications</b></li>
        </ol>
      </div>
      <p style="font-size:12px;color:#888;line-height:1.5;margin:0;">You're receiving this because ${school} registered this email for school bus updates. If you think this is a mistake, contact the school.</p>
    </div>
  </div>`;

  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [opts.to],
        subject: `${opts.schoolName}: track ${opts.childNames.length === 1 ? opts.childNames[0] + "'s" : "your children's"} school bus on BusBuzz`,
        html,
      }),
    });
    if (!resp.ok) {
      console.error(`[manage-student] Resend ${resp.status}: ${await resp.text()}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[manage-student] welcome email failed:', (err as Error).message);
    return false;
  }
}

// ── Bulk import ──────────────────────────────────────────────────────────────

const normKey = (name: string, className: string) =>
  `${name.toLowerCase().replace(/\s+/g, ' ').trim()}|${className.toLowerCase().replace(/\s+/g, ' ').trim()}`;

async function handleBulkImport(
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const auth = await authenticate(req);
  if (!auth.ok) return auth.response;
  const { supabase, schoolId } = auth;

  const parseResult = bulkImportStudentSchema.safeParse(body);
  if (!parseResult.success) {
    return jsonResponse(
      {
        error: 'Validation error',
        statusCode: 400,
        details: parseResult.error.issues,
      },
      400,
    );
  }

  const { students } = parseResult.data;

  const [{ data: routes, error: routesError }, { data: existing, error: existingError }] =
    await Promise.all([
      supabase.from('routes').select('id, name').eq('school_id', schoolId),
      supabase.from('students').select('name, class_name').eq('school_id', schoolId).eq('is_active', true),
    ]);

  if (routesError || existingError) {
    console.error('[manage-student] bulk import lookup failed:', (routesError ?? existingError)!.message);
    return jsonResponse(
      { error: 'Failed to import students', statusCode: 500 },
      500,
    );
  }

  const routeMap = new Map<string, string>();
  for (const route of (routes ?? []) as { id: string; name: string }[]) {
    routeMap.set(route.name.toLowerCase().trim(), route.id);
  }
  // Re-uploading the same file must not create every student twice. The
  // dashboard already flags these in its preview; this is the safety net.
  const seen = new Set(
    ((existing ?? []) as { name: string; class_name: string }[]).map((s) => normKey(s.name, s.class_name)),
  );

  type InsertRow = {
    id: string;
    school_id: string;
    name: string;
    class_name: string;
    pickup_address: string;
    pickup_lat: number | null;
    pickup_lng: number | null;
    route_id: string;
    stop_id: string | null;
    trip_type: 'MORNING' | 'AFTERNOON' | 'BOTH';
  };
  const toInsert: InsertRow[] = [];
  const parentsFor = new Map<string, { email: string; name: string }>(); // studentId → parent
  const unmatchedSet = new Set<string>();
  const duplicates: string[] = [];
  let skipped = 0;

  for (const student of students) {
    const routeId = routeMap.get(student.routeName.toLowerCase().trim());
    if (!routeId) {
      unmatchedSet.add(student.routeName);
      skipped += 1;
      continue;
    }
    const key = normKey(student.name, student.className);
    if (seen.has(key)) {
      duplicates.push(`${student.name} (${student.className})`);
      skipped += 1;
      continue;
    }
    seen.add(key);
    const id = crypto.randomUUID();
    toInsert.push({
      id,
      school_id: schoolId,
      name: student.name,
      class_name: student.className,
      pickup_address: student.pickupAddress,
      pickup_lat: null,
      pickup_lng: null,
      route_id: routeId,
      stop_id: null,
      trip_type: student.tripType,
    });
    if (student.parentEmail && student.parentName) {
      parentsFor.set(id, { email: student.parentEmail, name: student.parentName });
    }
  }

  // Geocode addresses server-side so imported students get a real map
  // location immediately, instead of waiting on the admin to open Map
  // Students later. Best-effort and rate-limited to a small concurrency —
  // a failed lookup leaves pickup_lat/pickup_lng null and is reported back.
  {
    const GEOCODE_BATCH_SIZE = 10;
    for (let i = 0; i < toInsert.length; i += GEOCODE_BATCH_SIZE) {
      const batch = toInsert.slice(i, i + GEOCODE_BATCH_SIZE);
      await Promise.all(
        batch.map(async (row) => {
          const coords = await geocodeAddress(row.pickup_address);
          if (coords) {
            row.pickup_lat = coords.lat;
            row.pickup_lng = coords.lng;
          }
        }),
      );
    }
  }

  // Assign each geocoded student a stop: shared if one exists on their street
  // (within STOP_SNAP_RADIUS_M), otherwise their street becomes a new stop.
  // Sequential per route so students on the same new street share the stop
  // created for the first of them.
  const stopsByRoute = new Map<string, StopRow[]>();
  for (const row of toInsert) {
    if (row.pickup_lat === null || row.pickup_lng === null) continue;
    let workingStops = stopsByRoute.get(row.route_id);
    if (!workingStops) {
      workingStops = await loadRouteStops(supabase, row.route_id);
      stopsByRoute.set(row.route_id, workingStops);
    }
    row.stop_id = await resolveStopId(
      supabase,
      row.route_id,
      row.pickup_lat,
      row.pickup_lng,
      row.pickup_address,
      `${row.name}'s pickup`,
      workingStops,
    );
  }

  if (toInsert.length > 0) {
    const { error: insertError } = await supabase
      .from('students')
      .insert(toInsert);

    if (insertError) {
      console.error('[manage-student] bulk insert failed:', insertError.message);
      return jsonResponse(
        { error: 'Failed to import students', statusCode: 500 },
        500,
      );
    }
  }

  // Parents: link each, then ONE welcome email per parent listing all of
  // their children from this file (siblings share a parent row-by-row).
  const parentErrors: string[] = [];
  let parentsLinked = 0;
  let emailsSent = 0;
  const notEmailed: string[] = [];
  if (parentsFor.size > 0) {
    const service = serviceClient();
    const schoolName = await loadSchoolName(supabase, schoolId);
    const nameById = new Map(toInsert.map((r) => [r.id, r.name]));
    const byEmail = new Map<string, { name: string; children: string[] }>();

    for (const [studentId, parent] of parentsFor) {
      const res = await linkParent(service, studentId, parent.email, parent.name);
      const childName = nameById.get(studentId)!;
      if (!res.ok) {
        parentErrors.push(`${childName}: ${res.error}`);
        continue;
      }
      parentsLinked += 1;
      const entry = byEmail.get(parent.email) ?? { name: parent.name, children: [] };
      entry.children.push(childName);
      byEmail.set(parent.email, entry);
    }

    for (const [email, p] of byEmail) {
      const sent = await sendParentWelcomeEmail({
        to: email,
        parentName: p.name,
        childNames: p.children,
        schoolName,
      });
      if (sent) emailsSent += 1;
      else notEmailed.push(email);
    }
  }

  return jsonResponse(
    {
      data: {
        created: toInsert.length,
        skipped,
        unmatchedRoutes: [...unmatchedSet],
        duplicates,
        notLocated: toInsert.filter((r) => r.pickup_lat === null).map((r) => r.name),
        parentsLinked,
        parentErrors,
        emailsSent,
        notEmailed,
      },
      message: 'Bulk import complete',
    },
    200,
  );
}

async function handleInviteParent(
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const auth = await authenticate(req);
  if (!auth.ok) return auth.response;
  const { supabase, schoolId } = auth;

  const parseResult = inviteParentSchema.safeParse(body);
  if (!parseResult.success) {
    return jsonResponse(
      {
        error: 'Validation error',
        statusCode: 400,
        details: parseResult.error.issues,
      },
      400,
    );
  }

  const { studentId, parentEmail, parentName } = parseResult.data;

  // RLS scopes this read to the admin's school.
  const { data: student, error: studentError } = await supabase
    .from('students')
    .select('id, name')
    .eq('id', studentId)
    .single();

  if (studentError || !student) {
    return jsonResponse(
      {
        error: 'Student not found or does not belong to your school',
        statusCode: 404,
      },
      404,
    );
  }

  const email = parentEmail.trim().toLowerCase();
  const res = await linkParent(serviceClient(), studentId, email, parentName);
  if (!res.ok) {
    return jsonResponse({ error: res.error, statusCode: 400 }, 400);
  }

  // Email only on a NEW link — re-adding an already-linked parent is a no-op.
  let emailSent = false;
  if (res.newlyLinked) {
    emailSent = await sendParentWelcomeEmail({
      to: email,
      parentName,
      childNames: [(student as { name: string }).name],
      schoolName: await loadSchoolName(supabase, schoolId),
    });
  }

  return jsonResponse(
    {
      data: {
        parentId: res.parentId,
        email,
        studentId,
        isNewUser: res.isNewUser,
        emailSent,
      },
      message: 'Parent added',
    },
    200,
  );
}

async function handleList(req: Request): Promise<Response> {
  const auth = await authenticate(req);
  if (!auth.ok) return auth.response;
  const { supabase } = auth;

  const { data: students, error: studentsError } = await supabase
    .from('students')
    .select('*, route:routes(name, type), stop:stops(name), student_parents(count)')
    .order('name');

  if (studentsError) {
    console.error('[manage-student] list failed:', studentsError.message);
    return jsonResponse(
      { error: 'Failed to load students', statusCode: 500 },
      500,
    );
  }

  const studentRows = (students ?? []) as unknown as StudentListRow[];

  const mapped = studentRows.map((row) => {
    const routeField = row.route;
    const route = Array.isArray(routeField) ? routeField[0] : routeField;
    const stopField = row.stop;
    const stop = Array.isArray(stopField) ? stopField[0] : stopField;
    const parentCount = Array.isArray(row.student_parents)
      ? row.student_parents[0]?.count ?? 0
      : 0;

    return {
      ...mapStudentRow(row),
      route: route ? { name: route.name, type: route.type } : null,
      stop: stop ? { name: stop.name } : null,
      parentCount,
    };
  });

  return jsonResponse(
    { data: mapped, message: 'Students retrieved' },
    200,
  );
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method === 'GET') {
    return handleList(req);
  }

  if (req.method === 'PATCH') {
    return handleUpdate(req);
  }

  if (req.method === 'POST') {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse(
        { error: 'Invalid JSON body', statusCode: 400 },
        400,
      );
    }

    const bodyRecord = body as Record<string, unknown>;
    const action = bodyRecord.action;

    if (action === 'bulk') {
      return handleBulkImport(req, bodyRecord);
    }
    if (action === 'invite-parent') {
      return handleInviteParent(req, bodyRecord);
    }
    if (action === undefined || action === 'create') {
      return handleCreate(req, bodyRecord);
    }

    return jsonResponse(
      { error: 'Invalid action', statusCode: 400 },
      400,
    );
  }

  return jsonResponse(
    { error: 'Method not allowed', statusCode: 405 },
    405,
  );
});
