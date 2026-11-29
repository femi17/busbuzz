# BusBuzz sales-demo fleet (Ejigbo)

Three scripts spin up a believable 5-bus fleet for a school pitch and make the
buses move through the **real** BusBuzz pipeline — so the admin Live Map and
parent push notifications behave exactly as they would in production. No app
code is touched; the scripts only write data with the service-role key.

Fictional school: **Crestwood Montessori & Nursery School**, Ejigbo LCDA.
All data is defined in `demo-config.mjs` (names, coordinates, stable UUIDs).

Run from the repo root. The scripts read `NEXT_PUBLIC_SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, and `NEXT_PUBLIC_SUPABASE_ANON_KEY` straight from
`.env.local` (first non-empty value wins) — no `--env-file` needed.

## Commands

```bash
# 1. Create the demo data (idempotent — safe to re-run)
node scripts/demo-seed.mjs

# 2. Move the fleet (Ctrl+C ends trips cleanly)
node scripts/demo-simulate.mjs            # one run of all 5 buses; stops when they reach school
node scripts/demo-simulate.mjs --bus=1    # a single bus
node scripts/demo-simulate.mjs --speed=2  # 2x faster — good for rehearsals
node scripts/demo-simulate.mjs --stop     # end any demo trips left running (closed terminal)

# 3. Register a visitor's email as a parent of a demo child (repeat per visitor)
node scripts/demo-add-parent.mjs head@school.com --name="Mrs Ade"   # → Tomiwa, bus 1
node scripts/demo-add-parent.mjs head@school.com --name="Mrs Ade" --bus=3   # first child on bus 3
node scripts/demo-add-parent.mjs head@school.com --remove             # unlink

# 4. Remove everything when done (keeps any real parent accounts)
node scripts/demo-teardown.mjs
```

## Demo runbook

1. `node scripts/demo-seed.mjs` — prints the admin login + the designated child.
2. Log into the web dashboard as **demo-admin@busbuzz.ng** / **DemoBusBuzz2026!**
   → show Buses, Routes, Students, and **Live Map**.
3. Link the visitor: `node scripts/demo-add-parent.mjs <their email> --name="Their Name"` (or live, in the
   dashboard: Students → **View** (eye icon) on **Tomiwa Adeyemi** → **Add Parent** — same result).
   Use a different email from the admin login — one account can't be both.
4. Visitor opens **app.busbuzz.com.ng**, signs in with that email + the 6-digit OTP
   code, installs the PWA, and taps **Enable notifications**.
5. `node scripts/demo-simulate.mjs` → the 5 buses move on the admin Live
   Map; the owner watches Tomiwa's bus live and gets the push sequence:
   *5 minutes away → **in your zone, get ready** → **the bus is here** → boarded → at school*.
   The simulation ends once every bus reaches the school; run the command again
   for another demo.

## Notes

- **Push on the owner's phone** needs the one-time "Enable notifications" tap in
  the PWA (web-push subscription). Without it, the in-app live map + Alerts list
  still work.
- The simulator needs your laptop + internet running during the demo.
- Everything lives under one demo school UUID on the `busbuzz-dev` project and is
  fully removed by `demo-teardown.mjs`.
