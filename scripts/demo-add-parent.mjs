// Register a demo visitor (e.g. a school's head/proprietor) as a parent of a
// demo child, so they can sign into the parent PWA and receive every alert.
//
//   node scripts/demo-add-parent.mjs head@school.com --name="Mrs Ade"   # → Tomiwa (bus 1)
//   node scripts/demo-add-parent.mjs head@school.com --name="Mrs Ade" --bus=3
//   node scripts/demo-add-parent.mjs head@school.com --remove       # unlink again
//
// Does the same thing as the dashboard's Students → Add Parent
// (manage-student): creates the auth user already CONFIRMED (so the PWA's
// email OTP sends a 6-digit code, not a "confirm signup" link) and links it in
// student_parents. The auth trigger creates the PARENT profile. No email is
// sent here — the visitor just opens app.busbuzz.com.ng and signs in.
//
// --bus=N picks the first student on demo route N (1–5); the default is the
// designated owner's child. Several visitors can share one child.
// demo-teardown.mjs removes the links; the visitor's account itself is kept.

import { createClient } from '@supabase/supabase-js';
import { ROUTES, OWNER_CHILD, studentId, env } from './demo-config.mjs';

const args = process.argv.slice(2);
const flag = (name) => {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : true;
};
const email = args.find((a) => !a.startsWith('--'))?.trim().toLowerCase();

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error(
    'Usage: node scripts/demo-add-parent.mjs <email> --name="Full Name" [--bus=1-5]   |   <email> --remove',
  );
  process.exit(1);
}

const busArg = flag('bus');
const routeIndex = busArg === undefined ? OWNER_CHILD.routeIndex : Number(busArg);
const route = ROUTES.find((r) => r.index === routeIndex);
if (!route) {
  console.error(`--bus must be one of ${ROUTES.map((r) => r.index).join(', ')}`);
  process.exit(1);
}
const studentIndex = busArg === undefined ? OWNER_CHILD.studentIndex : 1;
const child = route.students[studentIndex - 1];
const childId = studentId(routeIndex, studentIndex);
const name = typeof flag('name') === 'string' ? flag('name') : undefined;
const remove = flag('remove') === true;
if (!remove && !name?.trim()) {
  console.error('A parent name is required: --name="Mrs Ade"');
  process.exit(1);
}

const { url, serviceKey } = env();
const admin = createClient(url, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

function die(label, error) {
  console.error(`\n✗ ${label}:`, error?.message ?? error);
  process.exit(1);
}

async function findUser(addr) {
  const perPage = 1000;
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) die('listUsers', error);
    const found = data.users.find((u) => u.email?.toLowerCase() === addr);
    if (found) return found;
    if (data.users.length < perPage) return null;
  }
  return null;
}

// The demo must be seeded first.
const { data: student, error: studentErr } = await admin
  .from('students')
  .select('id, name')
  .eq('id', childId)
  .maybeSingle();
if (studentErr) die('load demo student', studentErr);
if (!student) die('demo child not found', 'run `node scripts/demo-seed.mjs` first');

let user = await findUser(email);

if (remove) {
  if (!user) {
    console.log(`Nothing to do — no account for ${email}.`);
    process.exit(0);
  }
  const { error } = await admin
    .from('student_parents')
    .delete()
    .eq('student_id', childId)
    .eq('parent_id', user.id);
  if (error) die('unlink', error);
  console.log(`✓ Unlinked ${email} from ${student.name}. (Account kept.)`);
  process.exit(0);
}

if (user) {
  // Never turn an admin/driver login into a parent — the PWA would reject it
  // and it would muddy that person's real role.
  const { data: profile } = await admin
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .maybeSingle();
  if (profile && profile.role !== 'PARENT') {
    die(
      'email already belongs to a non-parent account',
      `${email} is a ${profile.role}. Use a different email for the parent side.`,
    );
  }
  // Older accounts may be unconfirmed → OTP would send a confirm link instead of a code.
  if (!user.email_confirmed_at || name) {
    const { error } = await admin.auth.admin.updateUserById(user.id, {
      email_confirm: true,
      ...(name ? { user_metadata: { ...user.user_metadata, name } } : {}),
    });
    if (error) die('update existing user', error);
    if (name) await admin.from('profiles').update({ name }).eq('id', user.id);
  }
  console.log(`• Existing account found for ${email}`);
} else {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { name: name ?? email },
  });
  if (error || !data.user) die('create parent account', error);
  user = data.user;
  console.log(`• Created parent account for ${email}`);
}

const { error: linkErr } = await admin
  .from('student_parents')
  .insert({ student_id: childId, parent_id: user.id });
if (linkErr && linkErr.code !== '23505') die('link parent to child', linkErr);

console.log(`✓ ${email} is now a parent of ${student.name} (${child.className})`);
console.log(`  Bus ${route.bus.plate} · ${route.name} · pickup stop: ${route.stops[child.stop - 1].name}`);
console.log('\nSend them these steps:');
console.log('  1. Open https://app.busbuzz.com.ng on your phone');
console.log(`  2. Sign in with ${email} — type the 6-digit code from the email`);
console.log('  3. Add to Home Screen, then tap "Enable notifications"');
console.log('\nThen start the buses:  node scripts/demo-simulate.mjs --loop');
