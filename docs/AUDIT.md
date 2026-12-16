# Audit of the migration — what is still wrong

An audit compared every migrated module against its pre-migration version and
against the API endpoint that now serves it. Three permission defects were
found, verified against the migrations and fixed in `f1366b9`. These are the
rest.

Ordered by what they cost, not by how hard they are.

**Verified** means I read the code or the migration and confirmed it myself.
**Reported** means it comes from the audit and I have not checked it — treat
it as likely but not certain.

---

## Silent failures — the work looks done and is not

### 1. ~~Editing a lead's details saves nothing, and says it did~~ — FIXED
`src/lib/cms/leads.ts` sends ten fields; `PATCH /api/leads/:id` accepts six,
and only one of them (`place_id`) overlaps. The other nine are dropped. Because
`place_id` is always in the payload the handler never hits "Nothing to change",
so it answers 200 with the lead and the panel shows the corrected values until
somebody reloads.

Correcting a phone number is the commonest thing anyone does to a lead.

**Fixed.** The eight detail columns are on the allow-list now. Checked by
editing lead 5 as marketing and reading the row back: name, phone and company
all changed in the database.

### 2. ~~Most CVs are thrown away~~ — FIXED
`body()` caps a JSON request at 1 MB. The CV rides inside that JSON as base64,
which is a third larger than the file, so a PDF over roughly 730 KB produces a
body the handler never sees. `applications.ts` catches the 413 and resubmits
**without the CV**, which was written for a server that refused a bad file —
not for one that refuses every ordinary one.

The application is saved. The CV is gone. Nobody is told.

**Fixed**, and a second fault behind it. The careers form gets a 12 MB body
limit, which leaves room for the 8 MB the handler allows plus base64's
overhead — so the limit somebody meets is the one that names a size. But the
413 was never arriving either: `body()` destroyed the socket on hitting the
cap, which takes the response with it, and the client saw a dropped connection
rather than "too large". It drains the request instead now.

Checked with real PDFs of three sizes: 0.5 MB and 3 MB both store the CV (the
3 MB one is exactly the case that used to vanish), and 9 MB answers
`413 That is larger than 12 MB.`

### 3. ~~Assigning a lead no longer changes its status~~ — FIXED
`lead_assignment_status()` flipped `new` → `assigned` on assignment and back on
handover. It was a trigger and has no replacement. `leads.ts` still deliberately
omits `status` from the payload because the database used to decide it.

So the **Assigned** tab is permanently empty, its badge reads 0, and every
pipeline figure on the dashboard is wrong.

**Fixed**, and #17 with it — the same block. Checked against the real
database: a `new` unassigned lead assigned to somebody becomes `assigned` with
both stamps set; handed back it returns to `new` with both stamps cleared; and
assigning while setting a status explicitly keeps the status that was asked
for, because the trigger compared `new.status` and somebody who names one
means it.

### 4. ~~The archive is unreachable~~ — FIXED
`listLeads()` does not ask for archived leads and the endpoint defaults to
excluding them. The old query fetched everything and split it in the browser.
The **Archived** tab is always empty and "Restore" cannot be reached, because
the row is never in the list to restore.

`GET /api/dashboard` has no such filter, so the dashboard still counts archived
leads. The two screens now disagree.

**Fixed**, and the leads half of #20 with it — the same query. Archived leads
come back by default again, as they did before the migration, and the tabs
split one list as they were written to. `?archived=true|false` narrows it for
anything that wants to.

Checked end to end: archiving lead 24 keeps it in the default list (43, one
archived), `?archived=true` returns just it, `?archived=false` returns the
other 42, and Restore puts it back. The ordering is back too — unassigned
first, then newest, which is what "what has nobody picked up" needs.

### 5. ~~A deleted application leaves its CV on the disk for ever~~ — FIXED
`DELETE /api/applications/:id` removes the row only, though its own docstring
says otherwise. The pre-migration code deleted the file and said why:
"Leaving it would keep someone's personal data in the bucket with nothing left
pointing at it — unfindable, undeletable through the panel, and still there."

That is now what happens, in `UPLOADS_DIR`, for every deleted application.

**Fixed**, and #6 with it — the same endpoint. The file goes with the row, and
deleting is a super admin's call again, as 0007's policy had it.

The file is removed AFTER the row, and failing to remove it does not fail the
request: a row with no file is a broken link somebody can see and report,
while a file with no row is a résumé nobody knows is there. The path is
resolved and checked against the root first, because `cv_path` comes out of a
database and a database row is not a reason to trust a string.

Checked end to end: an application submitted with a CV, HR refused with 403,
the super admin's delete answered `{"ok":true,"fileRemoved":true}`, and the
PDF is gone from the disk.

---

## Permission drift

### 6. ~~HR can delete applications; the policy said super admin~~ — FIXED with #5
`canManageJobs` is super_admin + hr. `0007` and `0015` both say delete is
`is_super_admin()`. Widening, over personal data.

### 7. ~~Sales cannot tick off a task on their own lead~~ — FIXED
`0014` splits insert from update precisely so they can: creating a task is
presales's, finishing one is "the person who did the thing says it is done".
The endpoint checks a role and not the row.

### 8. ~~The leads screen breaks for salespeople~~ — FIXED
`GET /api/staff` refuses anyone who is not marketing/presales/super_admin, but
RLS let any staff member read `profiles`. `LeadsTable` loads leads, places and
staff together, so a 403 on staff takes the whole table down — a salesperson
sees an error instead of their own leads.

**Fixed**, and #12 with it, because they are the same function. The directory
is open to any signed-in staff member again — 0019 settled that deliberately:
"This is a staff directory, and a CRM without one cannot say who did what."
`?assignable=true` narrows it to the four roles a lead can belong to, which
the old client-side query did and nothing enforced; that is the API's job now.
`listStaff` returns [] on failure as it used to, so a directory that fails
cannot take the leads down with it.

Checked in the browser as a salesperson: the Leads screen renders, every call
answers 200, and the directory returns 19 people while the assignable list
returns 9 — marketing, presales, sales, super_admin.

### 9. ~~Reading settings is now super-admin only~~ — FIXED
`0015` deliberately made it `is_staff()`. Restrictive drift, low impact today
because `deploy.ts` still reads settings through Supabase.

### 10. ~~A lead can be assigned to the wrong branch, or to nobody~~ — FIXED
`check_lead_assignee()` raised when the assignee was in a different branch or
had no profile, and filled in the lead's branch from theirs on first
assignment. Not migrated. `assigneesFor()` still filters the dropdown and its
own comment says "a list that merely looked filtered would be the worst of
both" — which is now what it is.

### 11. ~~Closed branches are offered on new leads~~ — FIXED
`listLeads`'s companion `listPlaces()` used to ask for active branches only;
it now shares an endpoint with `listAllPlaces()`, which wants all of them. The
close dialog promises a closed branch "stops being offered on new leads".

### 12. ~~HR and content editors appear as possible lead owners~~ — FIXED with #8
The old query restricted the list to sales, marketing, presales and super
admin. With 10 above, a lead can actually be assigned to a content editor.

---

## The audit trail

### 13. ~~`content_versions` credits the wrong person~~ — FIXED
The trigger wrote `created_by = old.updated_by` — the archived version is
credited to whoever **wrote** it. The API writes the person doing the
overwrite, so "who wrote this" is inverted for everything from now on.

**Fixed.** Checked with two accounts saving in turn: Alice's version is
credited to Alice, not to Bob who replaced it. Before the fix it would have
read Bob.

### 14. ~~Website enquiries get no `created` event~~ — FIXED
`log_lead_change()` fired on insert, so every enquiry from the site started
its history. Only the manual "add a lead" path writes one now. Leads from the
website have an empty history.

### 15. ~~Events are written for fields that did not change~~ — FIXED
The trigger compared old and new; the API logs every key present in the
request. `assign()` always sends `assigned_to` and `updateLead` always sends
`place_id`, so edits that changed neither still write an event. The payload
also lost the previous value.

### 16. ~~`archived_at` and `archived_by` are never set~~ — FIXED
Another trigger with no replacement. The column is sent to the panel and will
be null for everything archived from now on.

### 17. ~~Handing a lead back stamps it as freshly assigned~~ — FIXED with #3
The API sets `assigned_by` and `assigned_at` whenever `assigned_to` changes,
including to null. The trigger cleared them. A handed-back lead now reads as
"assigned to nobody, by someone, just now".

---

## Not migrated at all

### 18. ~~Every email and the rebuild hook~~ — FIXED
`notify_enquiry`, `applications_notify`, `enquiries_notify_assignment`,
`lead_tasks_notify` and `content_autopublish` were `pg_net` triggers. None has
a replacement.

So: **a visitor's enquiry notifies nobody**, a job application notifies
nobody, assignment and task emails do not go out, and saving content does not
rebuild the site.

This is points 6, 7 and 8 of the migration plan and is known work — it is
listed here because nothing in the branch says so, and a reader would
reasonably assume it was done.

**The four notify triggers are fixed** (2026-12-16), in `api/lib/notify.js`.
All four paths were run against the real database: an enquiry logs the Odoo
skip, an application logs the mail skip, and assignment and task each name the
address they would have written to. The emailed CV link was checked on the
real endpoint — it opens the PDF, a tampered signature is refused, and so is
the same link read 31 days on.

Each path says why it is silent rather than being silent, because a skipped
send and a successful one otherwise look identical in a log.

**`content_autopublish` is fixed too** (2026-12-16), in `api/lib/publish.js`.
A content save asks for a rebuild at most once per cooldown, and a GitHub
Action builds and ships `out/` over SSH. Checked against the real settings
table: the first save asks, the next is held for the five minutes somebody
tuned it to, six minutes on it asks again, and four requests arriving together
produce one build. The settings were restored afterwards, and the live site's
`netlify_build_hook` was never read — the API reads a separate `build_hook`
row, which starts empty so that a save in the new panel cannot deploy the old
site.

It is built but not switched on: that needs `deploy.yml` on the default branch,
the repository secrets, and `build_hook` set. See point 8 of MIGRATION.md.

---

## Smaller, and latent

### 19. ~~Multi-section content saves are no longer all-or-nothing~~ — FIXED
The old code checked every section's stamp **before** writing any of them, with
the reason in a comment: "a conflict on the second section does not leave the
first one already saved." The new code saves section by section, so it does.

Also: the stamp is only compared when there was one, so a section created by
somebody else between load and save is overwritten without a conflict.

**Fixed.** `PUT /api/content` takes every changed section at once, locks all
their rows, checks all the stamps, and only then writes — so a refusal leaves
nothing written. The missing-stamp case is handled too: a section with no row
at load that has one now is somebody else's work, and overwriting it is what a
conflict check is for.

Checked both ways against the real database. Saving faq and career together
with career's stamp deliberately stale answers 409 and **neither** section
changes — before the fix faq would already have been committed. Saving both
with valid stamps writes both.

### 20. ~~Five lists lost their ordering~~ — FIXED
Leads (unassigned first), access requests (pending first), applications
(unhandled first), tasks (open first), notes (newest first) — each was a
deliberate, commented sort. All now fall back to `created_at`. The row limits
that went with them were dropped too, so applications and tasks are unbounded.

### 21. ~~`addLead` drops the branch and the enquiry type~~ — FIXED
The function still accepts them; neither is sent and the endpoint has no
column for them.

### 22. ~~A long value is a 500, not a 400~~ — FIXED
`notification_*.stream`, `settings.key` and `access_requests.requested_role`
are written without a length or null check.

### 23. Three small ones — *reported*
`listPublicBranches()` is typed as returning `Place[]` but the endpoint omits
`active`; the CV link's `try/catch` is dead because `window.open` does not
throw on a 403; `GET /api/leads/changes` reseeds its cursor from the app's
clock while comparing against the database's, so a drifting DB clock skips
changes every poll.

---

## What is left

Everything above is fixed. **#18** was the last of them, and it is code now
rather than triggers — but none of it is switched on, and that is the point:
the emails send nothing until the five credentials are in `.env.local`, and no
rebuild is asked for until `build_hook` is set. Each says which one is missing
in the log rather than failing quietly.

Two of #23's three are fixed (the branch type, the long-value checks). The
third is cosmetic: the CV link's `try/catch` is dead because `window.open`
does not throw on a 403, so a refused CV opens a tab showing JSON instead of
a notification. Worth tidying when that screen is next touched.

The clock note in #23 was checked and is not a problem here: the polling
endpoint reseeds `since` from the SERVER's timestamp, which is the fix it
describes.

## Where the audit found nothing

Worth recording, because these were the three most likely places for a silent
break:

- **Column names** — all 14 tables checked against the real schema. No
  mismatches beyond the three already fixed.
- **CHECK constraints** — every constrained write is validated first.
- **MariaDB JSON** — every write to a JSON column goes through `asJson()` or an
  explicit stringify.
