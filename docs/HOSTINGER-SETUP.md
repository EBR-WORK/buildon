# Hostinger setup

What to create in hPanel, in order, and what each value is for. Written so it
can be followed without reading the rest of the migration plan.

**Plan:** Business web hosting. Confirmed from Hostinger's own tutorial:
"Built-in Node.js support on Business web hosting and all cloud hosting
plans", and "the Business plan supports up to five Node.js apps". We need one.

---

## What is not confirmed

Hostinger's pages do not say, and these matter, so check each in hPanel rather
than assuming:

| | Why it matters |
|---|---|
| **WebSockets** | The presales tracker streams lead changes over one today. Designed around rather than relied on — see "The Live badge" below — so a No here costs nothing. |
| **Remote MySQL** | Whether the import can be run from a laptop, or has to be uploaded and run on the server. Both ways are written below. |
| **SSH** | Only convenience: with it the import is one command, without it phpMyAdmin takes the same file. |
| **Cron minimum interval** | Point 9 needs one daily job. Any interval any host offers is enough. |
| **Node version** | 20 or newer. The API uses `node:crypto.timingSafeEqual` and native `fetch`. |

---

## 1. The database

hPanel → **Databases → Management**.

1. **Create a new MySQL database.** Hostinger prefixes everything with your
   account id, so the name you type is not the name you get. Write down what
   it gives you — all three:

   ```
   Database   u123456789_buildon
   Username   u123456789_buildon
   Host       localhost          (from the server itself)
              mysql.hostinger.com or an IP (from outside, if remote is on)
   ```

2. **Set a password you did not invent in your head.** It goes into `DB_PASS`
   and nowhere else. Not the hPanel password, not an admin password.

3. **Collation.** If asked, `utf8mb4_unicode_ci`. The site is in Marathi,
   Hindi, Telugu and Kannada, and MySQL's older three-byte `utf8` cannot hold
   all of it. `db/mysql/schema.sql` sets this per table anyway, so this is
   belt and braces.

### Import the schema

**With remote MySQL on**, from this repo:

```bash
mysql -h <host> -u <user> -p <database> < db/mysql/schema.sql
```

**Without it**, hPanel → **Databases → phpMyAdmin** → the database → **Import**
→ choose `db/mysql/schema.sql` → Go. It is 275 lines and imports in a second.

Either way, check what arrived:

```sql
SHOW TABLES;              -- 16: the 15 that came across, plus users
SELECT COUNT(*) FROM users;   -- 0 until the move runs
```

If a `CREATE TABLE` fails, do not patch the SQL by hand. The file is generated
— fix `scripts/mysql-schema.mjs` and run `npm run mysql:schema -- -w` again,
so the next person to regenerate it does not reintroduce what you fixed.

**On a database that already has these tables, the import changes nothing.**
Every statement is `CREATE TABLE IF NOT EXISTS`, which cannot add a COLUMN to
a table that is already there — it succeeds and does nothing, which is the
quietest kind of no-op. The password reset added three to `users` on
2026-12-16 (`reset_token`, `reset_expires`, `reset_sent_at`), so a database
filled before that date needs them put on by hand:

```sql
ALTER TABLE users
  ADD COLUMN reset_token   CHAR(64)    NULL,
  ADD COLUMN reset_expires DATETIME(6) NULL,
  ADD COLUMN reset_sent_at DATETIME(6) NULL,
  ADD KEY users_reset_token (reset_token);
```

Without them, signing in still works — the login reads none of them — and
Forgot password answers 500. The first query it runs names `reset_sent_at`, so
the API log says `ER_BAD_FIELD_ERROR` and the column, which is the one error
message in this whole area that tells you exactly what to do.

---

## 2. The Node app — DONE (2026-12-17)

Set up by hand over SSH, not in hPanel. What is written below is what is on the
server, checked by asking it.

The static site stays where it is. `out/` goes to `public_html` as before and
the Node app answers only under `/api`. Nothing about how the pages are built
or served changes — the site is still a static export, and that is still the
reason it survives a database outage.

### What the host turned out to be

Not Apache. `/usr/local/lsws` exists, so the host runs **LiteSpeed**, on
CloudLinux. Three things follow, and the first two are why this section is not
a list of hPanel fields:

**A Node process started by hand cannot be reached. By anything, including
itself.** This account is inside a CloudLinux LVE, and a connection to its own
loopback port is refused:

```
node -e 'http.createServer(...).listen(4123, "127.0.0.1", () =>
           fetch("http://127.0.0.1:4123/"))'
  bound {"address":"127.0.0.1","port":4123}
  self-connect FAILED ECONNREFUSED
```

A unix socket in the same test answered. So the app has to be started by the
web server, which talks to it over one — there is no `node server.js &` and a
proxy to a port, and nothing about that is a setting to be found.

**`cloudlinux-selector` does not work from the shell here.** It is installed,
and every call answers:

```
Something is wrong with integration script:
  `[Errno 2] No such file or directory: '/etc/cl.cpapi/domains.py'`
```

hPanel drives Node apps through its own API rather than through that tool, so
the tool has nothing to talk to.

**LiteSpeed reads Passenger directives out of `.htaccess`** and starts the app
itself. That is the way in, it needs no panel, and it is what is in place.

### What is on the server

```
~/api/                  the API, copied from the repository's api/
    server.js           startup file
    .env                chmod 600 — database password, signing secret
    node_modules/        bcryptjs and mysql2, installed with the host's npm
    tmp/restart.txt      touch it to restart the app
    stderr.log           where the app's own errors go
```

Node is `/opt/alt/alt-nodejs20/root/usr/bin/node` — v20.20.2, which satisfies
`api/package.json`'s `engines: node >=20`. Installed with that copy's npm
(10.8.2), not the repository's lockfile: the API has its own `package.json`
with two dependencies and no lock, so there is nothing to keep in step.

And at the top of `public_html/.htaccess`, above the rewrite rules:

```apache
PassengerAppRoot "/home/u457310677/api"
PassengerBaseURI "/api"
PassengerNodejs "/opt/alt/alt-nodejs20/root/usr/bin/node"
PassengerAppType node
PassengerStartupFile server.js
```

Two things about that block worth knowing before touching it.

`PORT` is never read. Passenger patches `listen()` and hands the app its own
socket — the test app printed `PORT=unset` and answered anyway. `api/server.js`
reads `env.PORT ?? 3000`, which is right for a local run and ignored here.

The path arrives with `/api` still on the front. The test app, mounted at
`/apitest`, was asked for `/apitest/` and saw `/apitest/`. So `server.js` keeps
routing on `"GET /api/health"` and nothing strips a prefix.

### Restarting it after a code change

```
touch ~/api/tmp/restart.txt
```

The next request starts a new process. Checked: the pid changed and
`/api/health` kept answering through it.

### A deploy updates the API as well

It did not, at first — the workflow sent `out/` and nothing else, and every
API change went out by hand. Since 2026-12-17 the **Ship the API** step sends
`api/` to `~/api`, installs dependencies only when `package.json` changed, and
touches `tmp/restart.txt` so the next request starts a new process.

Four things are excluded from its `--delete`, and each for its own reason:

| | |
|---|---|
| `.env` | the server's own, with the live credentials. Gitignored, so it is not among the files sent — without the exclude, `--delete` would remove it. |
| `node_modules/`, `package-lock.json` | installed on the server, for the server's node. `api/` has no lock in the repository. |
| `tmp/` | where Passenger's restart file lives. |
| `*.log` | the app's stderr, the only record of what it did. |

The node used for the install is `/opt/alt/alt-nodejs20/root/usr/bin/npm`, and
it has to stay in step with `PassengerNodejs` in `public_html/.htaccess`.
Installing a native module under one version and running it under another is
how `mysql2` starts failing at runtime with nothing in the deploy log.

By hand is still possible, and is what to use when only the server's copy
needs correcting:

```
tar -cz --exclude=node_modules --exclude=.env -C api . |
  ssh -p 65002 -i ~/.ssh/buildon_hostinger u457310677@<host>     'tar -xz -C ~/api && touch ~/api/tmp/restart.txt'
```

### Checked after setting it up

| | |
|---|---|
| `/api/health` | `{"ok":true}` — the app reached the database |
| `/api/public/branches` | the three real rows |
| `/api/leads` without a session | `401 {"error":"Please sign in."}` |
| `/api/auth/login` with a wrong password | `401 That email and password do not match.` |
| a plain form POST to `/api/public/enquiries` | `303` to `/mr/enquiry-received`, row written with `place_id` 8 resolved from the branch name, removed again by id |
| `/`, `/about-us`, `/mr/contact-us` | `200` — the rewrite rules still work under the new block |
| `/uploads/media/…` | `200 image/webp` |

---

## 3. The uploads folder

The CVs and the admin's uploads come out of Supabase Storage and onto the
server's own disk.

```
~/uploads/applications/          the CVs          UPLOADS_DIR=~/uploads
~/domains/<site>/public_html/uploads/media/       MEDIA_DIR=…/uploads/media
```

**Two folders, in two places, and the split is the point.** An earlier version
of this section put both under `~/uploads`, which would have left every
uploaded image unreachable: the API answers an upload with the URL
`/uploads/media/<folder>/<name>` and nothing serves that unless the file is
under `public_html`. So `media/` is inside it, and is served by the web server
like any other file.

The CVs are not, and must not be. Somebody's name, phone number and résumé is
a URL away from being public under `public_html`. They stay in `~/uploads`,
outside it, and the only way to one is `GET /api/applications/:id/cv`, which
checks who is asking first.

`UPLOADS_DIR` is the absolute path to that folder.

---

## 4. The environment

The API reads a `.env` in its application root. **Not** the repo's
`.env.local`, which stays as it is until the move is finished and nothing
reads Supabase any more.

```ini
# --- database -------------------------------------------------------------
DB_HOST=localhost
DB_PORT=3306
DB_NAME=u123456789_buildon
DB_USER=u123456789_buildon
DB_PASS=

# --- files ----------------------------------------------------------------
UPLOADS_DIR=/home/u123456789/uploads

# --- secrets --------------------------------------------------------------
# Signs the session cookie. Generate it, do not type it:
#   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# Changing it signs everybody out, which is also how you sign everybody out.
SIGNING_SECRET=

# One token the build uses to read content without being a person.
# Same command as above.
API_SERVICE_TOKEN=

# --- mail -----------------------------------------------------------------
# Replaces the send-email and enquiry-email edge functions.
#
# NOT SMTP. This block used to name a host, a port and a password, which was
# written before the code was: nothing sends over SMTP. Everything goes through
# the company Apps Script web app, exactly as the edge functions did, and the
# first two values are the ones already sitting in Supabase -> Edge Functions
# -> Secrets. Copy them across rather than inventing new ones.
MAIL_WEBAPP_URL=
MAIL_WEBAPP_SECRET=

# Who hears about an application. Applications are silent while this is unset,
# deliberately and with a line in the log saying so.
MAIL_TO=

# What the links inside those emails point at -- the assignment mail, the
# credentials mail and the reset link all build on it. Defaults to
# https://buildon.co.in, which is right in production and wrong while testing.
PANEL_URL=

# --- odoo -----------------------------------------------------------------
# Where an enquiry becomes a CRM lead. Was a database trigger; now the API
# sends it when the row is written.
ODOO_WEBHOOK_URL=
```

### What goes, and when

`SUPABASE_*` and `NETLIFY_*` stay in `.env.local` until the new side is proven
and the move has run. Removing them earlier removes the way back.

---

## 5. The Live badge

The presales tracker shows lead changes as they happen, over a Supabase
Realtime socket (`src/lib/cms/presales.ts`). Hostinger does not say whether
WebSockets work on this plan, so the tracker will **poll** instead — the API
answers "what changed since this timestamp", the screen asks every few
seconds, and the badge means "answered recently" rather than "socket open".

Being deliberate about it: a socket is nicer and this is not a feature worth
making the hosting decision for. Polling our own MySQL costs a request against
a server we pay a flat rate for — unlike the Supabase egress that took this
project down once already.

One thing is genuinely lost. Supabase applied the same row policies to the
stream as to a query, so presales received every assignment and a salesperson
received only their own, without either being asked for. The polling endpoint
has to apply that itself, and it is the same check the list endpoint makes.

---

## 6. Deploys: the GitHub secrets

Netlify built from the repo and served the result. Hostinger serves; GitHub
builds. `.github/workflows/deploy.yml` does both halves — `npm run build`, then
rsync `out/` into `public_html` over SSH.

**It only works from the default branch.** `repository_dispatch` runs the
workflow file from there, whatever branch the work is on, so the file has to be
merged before the panel can trigger anything. Until it is, the dispatch answers
204 and nothing builds, which looks exactly like success.

Settings → Secrets and variables → Actions:

| Secret | What it is |
|---|---|
| `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASS` | The MySQL connection. `db-pull` writes `content/*.json` from it at the start of every build. All four or none — half a connection silently falls back to Supabase, which during the migration is a different database with different content. |
| `SSH_HOST`, `SSH_PORT`, `SSH_USER` | The same three already in `.env.local`. Port is 65002, not 22. |
| `SSH_KEY` | A private key, whole file including the BEGIN and END lines. Add the public half under hPanel → Advanced → SSH Access. A key, not the password: a password cannot be given to a script without being typed into one. |
| `DEPLOY_PATH` | Absolute path to `public_html`, no trailing slash. |
| `NEXT_PUBLIC_API_URL` | Where the browser finds the API. Inlined into the bundle at build time, so it has to be right *before* the build, not after. |
| `GEMINI_API_KEY` | The build translates whatever is new at the end. Without it the pages still go out — applied from the cache — but nothing new is translated and the daily job rebuilds every morning to find the same backlog. |
| `API_URL`, `API_SERVICE_TOKEN` | For the daily translation job, which asks the API how much is left before deciding whether a build is worth it. `API_URL` is the site's origin, no trailing slash; the token is the one in the API's `.env`. |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_SUPABASE_BUCKET` | Still needed. The panel talks to Supabase for the parts that have not moved, and a build without these produces a panel that cannot reach them. These go when those do, and not before. |

Optional, as a GitHub **variable** rather than a secret: `DEPLOY_BRANCH`, the
branch to build. Defaults to `stagging`, because the default branch is the
stale one and a deploy that guessed would publish a months-old site.

### Run it dry first

Actions → Deploy → Run workflow, with **dry_run** ticked. It lists every file
it would send and every file it would delete, and sends nothing.

Read the deletions. `--delete` is what stops a renamed page being served for
ever, and the excludes — `uploads/`, `.htaccess`, `.well-known/`, `cgi-bin/` —
are the only thing standing between it and every image the panel has ever
uploaded. That list was written from what shared hosting normally keeps in
`public_html`; it has not been checked against yours.

### Turning it on

The API asks for a rebuild through the `build_hook` setting, which starts
empty. While it is empty nothing is asked and every save says so in the log.

```
build_hook        https://api.github.com/repos/<owner>/<repo>/dispatches
BUILD_HOOK_TOKEN  a personal access token with repo scope   (in the API's .env)
```

`netlify_build_hook` is a different row and stays as it is — it belongs to the
live site. Nothing here touches it.

---

## 7. The daily translation job

`.github/workflows/translate-backlog.yml`, once a day at 08:30 UTC. It asks the
API how many strings are still untranslated and calls the deploy workflow if
the answer is not zero. The build does the translating; this only decides
whether one is worth starting.

08:30 because Google resets requests-per-day at midnight **Pacific**, not UTC
— measured, not assumed, after the job spent months firing six hours early and
finding the same exhausted quota.

The count comes from the last build, which is the only thing that can measure
it: it has the built site in front of it. On any doubt — no API, a bad token, a
number that is not a number — it answers 1 and builds, because a build nobody
needed costs minutes and a wrong zero leaves the site half-translated with
nothing scheduled to finish it.

Nothing about the Gemini chain changed. Three models, in order, because the
free tier's 20 requests a day is per project **per model**: another model
multiplies the allowance and another key does not.

---

## 8. `.htaccess`, and the 403 that was waiting

A Next static export writes a route as a FILE, and its router payloads as a
FOLDER of the same name:

```
out/about-us.html          the page
out/about-us/              __next._full.txt and friends, for client navigation
out/mr.html                the Marathi home page
out/mr/                    every Marathi page under it -- and no index.html
```

Netlify tries the `.html` sibling itself. Apache does not, so `public/.htaccess`
carries a rewrite that does. That rewrite had a `!-d` condition on it, meaning
"skip this when the request names a directory" -- and since **every** route is
also a directory here, it skipped every page on the site. Apache would have
served the folder, found no index in it, and answered **403 Forbidden** for
every URL except the home page.

Fixed (2026-12-16) by dropping that one condition, which is now the thing the
rule is for: when a path is both a page and a folder, the page wins. A folder
with no `.html` beside it is still served as a folder, and the router payloads
inside are still reached directly, because a request that names a real file
never gets as far as the rewrite.

Worked through path by path against a real `out/` tree before and after:
`/about-us`, `/mr`, `/hi`, `/te`, `/kn`, `/blog` and `/mr/about-us` all went
from 403 to the right file; `/about-us/__next._full.txt`, `/favicon.ico` and
`/404` were unchanged.

### Who owns the file on the server

Both of us, which is why the deploy treats it carefully.

The directives that route `/api` to the Node app live in the `public_html`
`.htaccess` -- the same file. They name an absolute path to a Node binary and
an application root, so they belong to the account, not the repository. They
were put there by hand (section 2); the expectation when this was written was
that hPanel would write them, which is not how it went.

So the deploy:

- **excludes** `.htaccess` from the main sync, so a deploy can never wipe the
  Node app's block;
- sends it **only if the server has none** (`--ignore-existing`), so a fresh
  `public_html` gets working rules without anybody doing anything;
- always leaves the current rules beside it as **`.htaccess-site`**, so a later
  change reaches a server whose `.htaccess` has been merged by hand. Apache
  refuses to serve anything beginning `.ht`, so that copy is not readable from
  the web.

**Which way round it actually happened.** The first deploy ran against an
empty `public_html`, so our rules landed on their own, and the Passenger block
was added above them afterwards. That is the easier order of the two, and the
reason for it: `/api` cannot answer before the site is there anyway, and doing
it this way meant no file had to be merged by hand.

The previous copy is kept at `~/htaccess.before-node-app` -- outside
`public_html`, where the deploy's `--delete` cannot reach it.

If `/api` stops answering after a deploy, that block has gone and needs putting
back. If every page but the home page 404s or 403s, the rules below it have.
