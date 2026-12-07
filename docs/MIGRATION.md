# Supabase → Hostinger (MySQL)

Working checklist. One point at a time; each is ticked only when it has been
run and checked, not when the code is written.

**Status:** started 2026-12-07.

---

## What is actually there

Counted, not estimated, from the code and `supabase/migrations/`:

| | |
|---|---|
| Tables | **15** — access_requests, admin_invites, applications, content, content_versions, enquiries, enquiry_notes, lead_events, lead_tasks, notification_dismissed, notification_reads, places, profiles, settings, translations |
| `supabase.from(...)` calls | **21**, across 24 files |
| Storage calls | **9** |
| Auth calls | **12** |
| Triggers | **22** |
| Database functions | **32** — including the ones that ARE the permission model: `is_editor`, `is_staff`, `is_super_admin`, `can_assign_leads`, `can_see_all_leads`, `can_edit_content`, `can_manage_jobs`, `guard_owned_lead`, `guard_reassignment`, `guard_last_super_admin` |
| Edge functions | **3** — send-email, enquiry-email, create-admin |

The original brief said six tables and "permission checks per role". The
permission model is ten functions and a policy on every table, and several of
them are guards that REFUSE a write (a salesperson may not reassign someone
else's lead). Those are not checks on the way in; they are invariants. They
have to be re-implemented as invariants, not as `if (role === "admin")`.

## The one open question

The site is a static export — `output: "export"` in `next.config.ts`. Nothing
of ours runs on a server today. An API has to run somewhere, and which it is
decides what language it is written in:

- **Hostinger VPS / Cloud** — Node runs. Express or Fastify, as the brief says.
- **Hostinger shared (Single / Premium / Business)** — no Node, PHP only. Same
  API, written in PHP.

To check: hPanel → Hosting → the plan's name. Until this is answered, the
points below that do not depend on it are the ones being worked on.

---

## Points

### 1. Schema and data out of Supabase — BLOCKED: the project is down

`npm run export:supabase` is written and ready. It cannot run: as of
2026-12-07 the pooler answers "connection to database not available" and the
REST origin returns 526 behind Cloudflare. The bare REST root still returns
401, but that is the edge answering, not the project.

Almost certainly a free-tier pause — those happen after seven days of
inactivity and the last known activity here was 25 November. Supabase
dashboard → the project → Restore. Nothing else in this list can start until
the data is on disk.
- [ ] Dump the Postgres schema for all 15 tables
- [ ] Translate it to MySQL (types, defaults, foreign keys, indexes)
- [ ] Export every row to JSON, kept as the fallback if the move has to be redone
- [ ] Export `auth.users` including `encrypted_password` — the bcrypt hashes
      are what makes "old staff passwords keep working" possible, and they
      cannot be recovered once the project is gone

### 2. The API — BLOCKED on the hosting question
- [ ] Decide Node or PHP
- [ ] Endpoints for each of the 21 `from(...)` call sites
- [ ] Role checks and the ten guards above
- [ ] `API_SERVICE_TOKEN` for server-to-server calls, signed sessions for people

### 3. Login
- [ ] Email + password against the imported bcrypt hashes
- [ ] Sessions (signed cookie, `SIGNING_SECRET`)
- [ ] Password reset by emailed token
- [ ] Invite flow, replacing `create-admin`

### 4. Permissions
- [ ] The ten functions re-implemented in the API
- [ ] Every endpoint checks them; the guards refuse, they do not filter

### 5. File uploads
- [ ] Save to `UPLOADS_DIR`, store the path in MySQL
- [ ] Move the existing bucket's files across
- [ ] Serve them, with the same URLs the pages already use where possible

### 6. Edge functions → API
- [ ] send-email
- [ ] enquiry-email
- [ ] create-admin

### 7. Lead alerts and Odoo
- [ ] The two notify triggers become API code on save
- [ ] `ODOO_WEBHOOK_URL`, `MAIL_*`

### 8. Auto-publish
- [ ] Replace the Netlify build hook with a rebuild script on the server

### 9. Translations cron
- [ ] The GitHub Action becomes a server cron
- [ ] Keep the three-model Gemini chain as it is

### 10. Settings
- [ ] Add `DB_*`, `UPLOADS_DIR`, `SIGNING_SECRET`, `API_SERVICE_TOKEN`,
      `MAIL_*`, `ODOO_WEBHOOK_URL`
- [ ] Remove `SUPABASE_*` and `NETLIFY_*` — last, once nothing reads them

### 11. The move
- [ ] `npm run move`: rows and files from Supabase into MySQL
- [ ] Run it against a copy first and compare row counts per table
- [ ] A rehearsal, then the real one with the site in read-only

---

## Order, and why

1 first because it is the only step with a deadline outside our control: the
export needs Supabase to still be up, and the password hashes cannot be got any
other way. Everything else can be written while that sits on disk.

2, 3 and 4 are one piece of work in practice — an endpoint without its
permission check is worse than no endpoint.

10's second half is last. Removing the Supabase variables before the API is
proven leaves no way back.
