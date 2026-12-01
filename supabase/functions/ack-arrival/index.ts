import { createClient } from 'npm:@supabase/supabase-js@2';

// "My child is on the way" — stops the buzz-until-acknowledged arrival alarm.
//
// Two ways in:
//   { ackToken }              — the "On the way" button on the notification
//                               itself. The service worker has no Supabase
//                               session, so the push carries this unguessable,
//                               single-alarm token instead (deployed with
//                               verify_jwt off for that reason).
//   { tripId, studentId }     — the button in the open app, with the parent's
//     + Authorization: Bearer   JWT. If the server hasn't opened the alarm yet
//                               (the app spotted the bus first), a
//                               pre-acknowledged row is written so it never rings.
//
// Either way, any parent acknowledging stops it for every parent of that child,
// and an `arrival_ack` broadcast closes the in-app alarm on their phones.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, x-client-info, apikey',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed', statusCode: 405 }, 405);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body', statusCode: 400 }, 400);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceRoleKey = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')!)['default'];
  const service = createClient(supabaseUrl, serviceRoleKey);
  const nowIso = new Date().toISOString();

  type AlertRow = {
    id: string;
    trip_id: string;
    student_id: string;
    acknowledged_at: string | null;
    resolved_at: string | null;
  };
  let alert: AlertRow | null = null;
  let parentId: string | null = null;
  let via: 'APP' | 'NOTIFICATION';

  if (typeof body.ackToken === 'string') {
    if (!UUID_RE.test(body.ackToken)) {
      return jsonResponse({ error: 'Invalid token', statusCode: 400 }, 400);
    }
    via = 'NOTIFICATION';
    const { data } = await service
      .from('arrival_alerts')
      .select('id, trip_id, student_id, acknowledged_at, resolved_at')
      .eq('ack_token', body.ackToken)
      .maybeSingle();
    if (!data) return jsonResponse({ error: 'Alert not found', statusCode: 404 }, 404);
    alert = data as AlertRow;
  } else {
    via = 'APP';
    const tripId = body.tripId;
    const studentId = body.studentId;
    if (typeof tripId !== 'string' || !UUID_RE.test(tripId) ||
        typeof studentId !== 'string' || !UUID_RE.test(studentId)) {
      return jsonResponse({ error: 'Validation error', statusCode: 400 }, 400);
    }
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return jsonResponse({ error: 'Missing Authorization header', statusCode: 401 }, 401);
    }
    const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userError } = await supabase.auth.getUser();
    if (userError || !userData.user) {
      return jsonResponse({ error: 'Invalid or expired session', statusCode: 401 }, 401);
    }
    parentId = userData.user.id;

    const { data: link } = await service
      .from('student_parents')
      .select('student_id')
      .eq('student_id', studentId)
      .eq('parent_id', parentId)
      .maybeSingle();
    if (!link) return jsonResponse({ error: 'Forbidden', statusCode: 403 }, 403);

    const { data: trip } = await service
      .from('trips')
      .select('id, status')
      .eq('id', tripId)
      .maybeSingle();
    if (!trip || trip.status !== 'ACTIVE') {
      return jsonResponse({ error: 'Trip is not active', statusCode: 400 }, 400);
    }

    const { data: existing } = await service
      .from('arrival_alerts')
      .select('id, trip_id, student_id, acknowledged_at, resolved_at')
      .eq('trip_id', tripId)
      .eq('student_id', studentId)
      .maybeSingle();

    if (existing) {
      alert = existing as AlertRow;
    } else {
      // The app saw the bus arrive before gps-update did — record the ack now
      // so the server's arrival pass finds it and never rings.
      const { data: student } = await service
        .from('students')
        .select('stop_id')
        .eq('id', studentId)
        .maybeSingle();
      if (!student?.stop_id) {
        return jsonResponse({ error: 'Student has no stop', statusCode: 400 }, 400);
      }
      const { data: created, error: createErr } = await service
        .from('arrival_alerts')
        .upsert(
          {
            trip_id: tripId,
            stop_id: student.stop_id,
            student_id: studentId,
            ring_count: 0,
            acknowledged_at: nowIso,
            acknowledged_by: parentId,
            ack_via: via,
            resolved_at: nowIso,
            resolved_reason: 'ACK',
          },
          { onConflict: 'trip_id,student_id', ignoreDuplicates: true },
        )
        .select('id, trip_id, student_id, acknowledged_at, resolved_at');
      if (createErr) {
        return jsonResponse({ error: 'Failed to acknowledge', statusCode: 500 }, 500);
      }
      if (created && created.length > 0) {
        await broadcastAck(supabaseUrl, serviceRoleKey, service, tripId, studentId, nowIso);
        return jsonResponse({ data: { acknowledged: true }, message: 'Acknowledged' }, 200);
      }
      // Lost a race with gps-update opening it — fall through and ack that row.
      const { data: raced } = await service
        .from('arrival_alerts')
        .select('id, trip_id, student_id, acknowledged_at, resolved_at')
        .eq('trip_id', tripId)
        .eq('student_id', studentId)
        .maybeSingle();
      alert = (raced as AlertRow | null) ?? null;
      if (!alert) return jsonResponse({ error: 'Failed to acknowledge', statusCode: 500 }, 500);
    }
  }

  // Record the first acknowledgement; close the alarm if it's still ringing.
  if (!alert.acknowledged_at) {
    await service
      .from('arrival_alerts')
      .update({ acknowledged_at: nowIso, acknowledged_by: parentId, ack_via: via })
      .eq('id', alert.id)
      .is('acknowledged_at', null);
  }
  if (!alert.resolved_at) {
    await service
      .from('arrival_alerts')
      .update({ resolved_at: nowIso, resolved_reason: 'ACK' })
      .eq('id', alert.id)
      .is('resolved_at', null);
  }

  await broadcastAck(supabaseUrl, serviceRoleKey, service, alert.trip_id, alert.student_id, nowIso);
  return jsonResponse({ data: { acknowledged: true }, message: 'Acknowledged' }, 200);
});

// Tell every open parent app for this bus that this child's alarm is done.
async function broadcastAck(
  supabaseUrl: string,
  serviceRoleKey: string,
  service: ReturnType<typeof createClient>,
  tripId: string,
  studentId: string,
  timestamp: string,
): Promise<void> {
  try {
    const { data: trip } = await service.from('trips').select('bus_id').eq('id', tripId).maybeSingle();
    if (!trip?.bus_id) return;
    await fetch(`${supabaseUrl}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: serviceRoleKey },
      body: JSON.stringify({
        messages: [{
          topic: `bus:${trip.bus_id}`,
          event: 'arrival_ack',
          payload: { tripId, studentId, timestamp },
          private: true,
        }],
      }),
    });
  } catch (err) {
    console.error('[ack-arrival] broadcast failed:', err);
  }
}
