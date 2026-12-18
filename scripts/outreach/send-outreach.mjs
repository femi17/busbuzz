#!/usr/bin/env node
/**
 * School outreach sender (Resend). Emails each school its own /demo link.
 *
 *   node scripts/outreach/send-outreach.mjs <sendlist.csv> --only=bus --preview      # write HTML previews, send nothing
 *   node scripts/outreach/send-outreach.mjs <sendlist.csv> --only=bus --test         # one email to delivered@resend.dev
 *   node scripts/outreach/send-outreach.mjs <sendlist.csv> --only=bus --send --limit=50
 *
 * The send list is built from the prospects workbook (columns: school, email,
 * zone, bus_evidence, demo_link, …). It holds school contact data, so it lives
 * OUTSIDE this public repo. Sends are logged to <sendlist>.sent.csv next to it;
 * an address in that log is never emailed again, so re-running is safe and a
 * daily `--limit=50` run just carries on where the last one stopped.
 *
 * Key: RESEND_OUTREACH_KEY env, else RESEND_API_KEY from the repo's .env.local.
 * From: OUTREACH_FROM env (must be on a domain verified in Resend).
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const listPath = args.find((a) => !a.startsWith('--'));
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => args.find((a) => a.startsWith(`--${n}=`))?.split('=')[1] ?? d;
if (!listPath) {
  console.error('usage: send-outreach.mjs <sendlist.csv> [--only=bus] [--preview|--test|--send] [--limit=50]');
  process.exit(1);
}

const FROM = process.env.OUTREACH_FROM || 'Femi from BusBuzz <hello@busbuzz.com.ng>';
const REPLY_TO = process.env.OUTREACH_REPLY_TO || 'hello@busbuzz.com.ng';
const LIMIT = Number(opt('limit', '50'));
const GAP_MS = Number(opt('gap', '90')) * 1000; // one email every ~90 s (± jitter)

function key() {
  if (process.env.RESEND_OUTREACH_KEY) return process.env.RESEND_OUTREACH_KEY.trim();
  const env = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..', '.env.local');
  const m = fs.existsSync(env) && fs.readFileSync(env, 'utf8').match(/^RESEND_API_KEY=(.+)$/m);
  return m ? m[1].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '') : '';
}

// ── CSV (quoted fields, commas, newlines) ──────────────────────────────────
function parseCsv(text) {
  const rows = [];
  let row = [];
  let f = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') (f += '"'), i++;
      else if (c === '"') q = false;
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') row.push(f), (f = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f), rows.push(row), (row = []), (f = '');
    } else f += c;
  }
  if (f || row.length) row.push(f), rows.push(row);
  const [head, ...body] = rows.filter((r) => r.some((x) => x !== ''));
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}
const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

// ── Names: "Greensprings School - Lekki Campus" → "Greensprings School, Lekki" ──
const NAME_FIX = {
  'Global International College (Global International Secondary School)': 'Global International College',
  'Pinefield Schools (Montessori Nursery, Primary and College)': 'Pinefield Schools',
  'Corona School Lekki (primary)': 'Corona School Lekki',
  'Greensprings School - Lekki Campus': 'Greensprings School, Lekki',
  'Greensprings School - Ikoyi Campus': 'Greensprings School, Ikoyi',
};
const displayName = (s) => NAME_FIX[s] ?? s.replace(/\s*\((?:[^)]*)\)\s*$/, '').trim();

function demoLink(r, name) {
  const u = new URL(r.demo_link);
  u.searchParams.set('school', name);
  u.searchParams.set('utm_source', 'outreach');
  u.searchParams.set('utm_medium', 'email');
  return u.toString();
}

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function render(r) {
  const name = displayName(r.school);
  const link = demoLink(r, name);
  const subject = `${name}: your school run, live on a map`;
  const text = `Hello ${name} team,

I'm Femi, founder of BusBuzz. We help Lagos schools show parents exactly where the school bus is, live on their phone. Parents get an alert before the bus reaches their stop, when their child boards, and when they arrive at school.

I've set up a 3-minute demo of a morning run on the streets around ${name}, ending at your gate:
${link}

There's no sign-up. It shows what the driver taps, what parents receive, and what your office sees.

We supply the phone for each bus and handle the SIM and setup. It's N12,000 per bus a month (plus a N20,000 refundable device deposit), and you can cancel anytime.

If it looks useful, reply here or message me on WhatsApp and I'll arrange a short call with whoever handles transport at your school.

Femi Oduola
BusBuzz · busbuzz.com.ng · WhatsApp 0816 059 9149

If you'd rather not hear from us, reply "stop" and we won't email again.`;

  const p = 'margin:0 0 16px;font-size:15px;line-height:1.6;color:#1a1a1a;';
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;">
<p style="${p}">Hello ${esc(name)} team,</p>
<p style="${p}">I'm Femi, founder of BusBuzz. We help Lagos schools show parents exactly where the school bus is, live on their phone. Parents get an alert before the bus reaches their stop, when their child boards, and when they arrive at school.</p>
<p style="${p}">I've set up a 3-minute demo of a morning run on the streets around ${esc(name)}, ending at your gate:</p>
<p style="${p}"><a href="${esc(link)}" style="display:inline-block;background:#FFC900;color:#0A0E19;font-weight:bold;text-decoration:none;padding:12px 20px;border-radius:10px;">Watch your morning run</a></p>
<p style="${p}">There's no sign-up. It shows what the driver taps, what parents receive, and what your office sees.</p>
<p style="${p}">We supply the phone for each bus and handle the SIM and setup. It's &#8358;12,000 per bus a month (plus a &#8358;20,000 refundable device deposit), and you can cancel anytime.</p>
<p style="${p}">If it looks useful, reply here or message me on WhatsApp and I'll arrange a short call with whoever handles transport at your school.</p>
<p style="${p}">Femi Oduola<br>BusBuzz · <a href="https://busbuzz.com.ng" style="color:#1A3360;">busbuzz.com.ng</a> · <a href="https://wa.me/2348160599149" style="color:#1A3360;">WhatsApp 0816 059 9149</a></p>
<p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#888;">If you'd rather not hear from us, reply &ldquo;stop&rdquo; and we won't email again.</p>
</div>`;
  return { name, subject, text, html, link };
}

async function send(apiKey, to, mail, idem) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': idem },
    body: JSON.stringify({
      from: FROM,
      to: [to],
      reply_to: REPLY_TO,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      tags: [{ name: 'campaign', value: process.env.OUTREACH_CAMPAIGN || 'school_outreach_1' }],
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${body.message ?? JSON.stringify(body)}`);
  return body.id;
}

// ── main ───────────────────────────────────────────────────────────────────
const rows = parseCsv(fs.readFileSync(listPath, 'utf8'));
const logPath = listPath.replace(/\.csv$/i, '') + '.sent.csv';
const sent = new Set(
  fs.existsSync(logPath) ? parseCsv(fs.readFileSync(logPath, 'utf8')).map((r) => r.email.toLowerCase()) : [],
);

let todo = rows.filter((r) => r.email && !sent.has(r.email.toLowerCase()));
if (opt('only') === 'bus') todo = todo.filter((r) => /confirmed|likely/i.test(r.bus_evidence));
todo = todo.slice(0, LIMIT);
console.log(`${todo.length} to email (${sent.size} already sent). From: ${FROM}`);

if (flag('preview') || (!flag('test') && !flag('send'))) {
  const dir = listPath.replace(/\.csv$/i, '') + '-preview';
  fs.mkdirSync(dir, { recursive: true });
  for (const r of todo) {
    const m = render(r);
    const file = path.join(dir, m.name.replace(/[^\w]+/g, '-') + '.html');
    fs.writeFileSync(file, `<p><b>To:</b> ${esc(r.email)}<br><b>Subject:</b> ${esc(m.subject)}</p><hr>${m.html}`);
    console.log(`  ${r.email.padEnd(40)} ${m.subject}`);
  }
  console.log(`Previews written to ${dir}. Nothing was sent.`);
  process.exit(0);
}

const apiKey = key();
if (!apiKey) {
  console.error('No Resend key: set RESEND_OUTREACH_KEY or RESEND_API_KEY in .env.local');
  process.exit(1);
}

if (flag('test')) {
  const m = render(todo[0] ?? rows[0]);
  const id = await send(apiKey, 'delivered@resend.dev', m, `test-${Date.now()}`);
  console.log(`Test sent to delivered@resend.dev (id ${id}): "${m.subject}"`);
  process.exit(0);
}

if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, 'email,school,sent_at,resend_id,status\n');
for (let i = 0; i < todo.length; i++) {
  const r = todo[i];
  const m = render(r);
  const at = new Date().toISOString();
  try {
    const id = await send(apiKey, r.email, m, `outreach-1-${r.email.toLowerCase()}`);
    fs.appendFileSync(logPath, [r.email, r.school, at, id, 'sent'].map(csvCell).join(',') + '\n');
    console.log(`[${i + 1}/${todo.length}] sent  ${r.email}  (${m.name})`);
  } catch (e) {
    console.error(`[${i + 1}/${todo.length}] FAILED ${r.email}: ${e.message}`);
    if (/40[13]/.test(e.message)) process.exit(1); // bad key / domain — stop, don't burn the list
  }
  if (i < todo.length - 1) await new Promise((ok) => setTimeout(ok, GAP_MS * (0.75 + Math.random() * 0.5)));
}
console.log(`Done. Log: ${logPath}`);
