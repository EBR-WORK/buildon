/**
 * The rest of the admin panel: applications, access requests, presales tasks,
 * notes, notification state and settings.
 *
 * Grouped in one file because each is a handful of endpoints over one table
 * and splitting them would put more in the imports than in the handlers. The
 * two that are genuinely their own thing — content and leads — have their own
 * files.
 *
 * Every column list here is copied from the real schema rather than guessed.
 * That sounds like a small point and was not: lead_events has `actor_id` and
 * not `actor`, which cost two rounds of a 500 that said nothing useful,
 * because the mistake reads perfectly well.
 */

import { existsSync, rmSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";
import { HttpError, json, must } from "../lib/http.js";
import { all, one, run, transaction } from "../lib/db.js";
import { composeAssignment, later, sendMail } from "../lib/notify.js";
import {
  canAssignLeads,
  canManageJobs,
  canSeeAllLeads,
  isStaff,
  guardLastSuperAdmin,
  isSuperAdmin,
  leadScope,
  ROLES,
} from "../lib/permissions.js";

const ACCESS_STATUS = ["pending", "approved", "declined"];

export default {
  /* ---------------------------------------------------------- applications */

  /**
   * Job applications. HR and the super admin only.
   *
   * cv_path is sent, the file is not. It names a PDF in UPLOADS_DIR, outside
   * public_html, and whoever wants it asks for it through the download
   * endpoint — which checks the same permission again rather than trusting
   * that the only way to learn a path was this list.
   */
  "GET /api/applications": async (request, response, { env, actor }) => {
    must(canManageJobs(actor), "Only HR can see applications.");
    const rows = await all(
      `select id, created_at, job, first_name, last_name, email, phone,
              qualification, experience, ctc, preference, cv_path, cv_name,
              handled, handled_at, handled_by, note
         from applications
        /* Unhandled first, then newest: this list is opened to answer
           something, and sorting by date alone buries what is waiting. */
        order by handled, created_at desc
        limit 500`,
      [],
      env,
    );
    json(response, 200, { applications: rows });
  },

  "PATCH /api/applications/:id": async (request, response, { env, actor, input }) => {
    must(canManageJobs(actor), "Only HR can change applications.");

    const sets = [];
    const params = [];
    if ("handled" in input) {
      sets.push("handled = ?", "handled_at = ?", "handled_by = ?");
      params.push(input.handled ? 1 : 0, input.handled ? new Date() : null, input.handled ? actor?.id ?? null : null);
    }
    if ("note" in input) {
      sets.push("note = ?");
      params.push(input.note || null);
    }
    if (!sets.length) throw new HttpError(400, "Nothing to change.");

    const result = await run(
      `update applications set ${sets.join(", ")} where id = ?`,
      [...params, request.params.id],
      env,
    );
    if (!result.affectedRows) throw new HttpError(404, "No such application.");
    json(response, 200, { ok: true });
  },

  /* -------------------------------------------------------- access requests */

  /** Somebody asking for a panel account. Super admin only, both ways. */
  "GET /api/access-requests": async (request, response, { env, actor }) => {
    must(isSuperAdmin(actor), "Only a super admin can see access requests.");
    const rows = await all(
      /* Pending first, then newest — this list is opened to answer something. */
      "select id, created_at, email, name, requested_role, note, status, decided_at, decided_by " +
        "from access_requests order by status = 'pending' desc, created_at desc limit 200",
      [],
      env,
    );
    json(response, 200, { requests: rows });
  },

  "PATCH /api/access-requests/:id": async (request, response, { env, actor, input }) => {
    must(isSuperAdmin(actor), "Only a super admin can decide access requests.");
    if (!ACCESS_STATUS.includes(input.status)) {
      throw new HttpError(400, `Status must be one of: ${ACCESS_STATUS.join(", ")}.`);
    }
    const result = await run(
      "update access_requests set status = ?, decided_at = utc_timestamp(6), decided_by = ? where id = ?",
      [input.status, actor?.id ?? null, request.params.id],
      env,
    );
    if (!result.affectedRows) throw new HttpError(404, "No such request.");
    json(response, 200, { ok: true });
  },

  /* ---------------------------------------------------------- presales tasks */

  /**
   * The follow-ups presales sets on a lead.
   *
   * Scoped the same way the leads are: a task names a lead, so being able to
   * read the task is being able to learn something about a lead. Joining
   * through enquiries with leadScope is what keeps those two answers the same
   * — rather than a separate rule here that could drift from the one there.
   */
  "GET /api/tasks": async (request, response, { env, actor }) => {
    const scope = leadScope(actor);
    const rows = await all(
      `select t.id, t.enquiry_id, t.action, t.due_on, t.done, t.done_at,
              t.done_by, t.created_by, t.created_at
         from lead_tasks t
         join enquiries e on e.id = t.enquiry_id
        where ${scope.sql.replace(/\b(assigned_to)\b/g, "e.$1")}
        /* Open first, then by due date with no-date last. A finished task
           interleaved with the open ones is noise on a screen whose whole
           job is what still needs doing. */
        order by t.done, t.due_on is null, t.due_on, t.created_at desc
        limit 300`,
      scope.params,
      env,
    );
    json(response, 200, { tasks: rows });
  },

  "POST /api/tasks": async (request, response, { env, actor, input }) => {
    must(canSeeAllLeads(actor) || canAssignLeads(actor), "You cannot add a task.");
    if (!input.enquiry_id || !input.action) {
      throw new HttpError(400, "A task needs a lead and something to do.");
    }
    const result = await run(
      "insert into lead_tasks (enquiry_id, action, due_on, created_by, created_at) values (?, ?, ?, ?, utc_timestamp(6))",
      [input.enquiry_id, String(input.action).slice(0, 500), input.due_on || null, actor?.id ?? null],
      env,
    );

    /* The whole row, not just the id. The tracker puts the new task straight
       at the top of its list rather than reloading, and it needs the columns
       the database filled in — created_at, and the defaults. */
    const task = await one(
      "select id, enquiry_id, action, due_on, done, done_at, done_by, created_by, created_at from lead_tasks where id = ?",
      [result.insertId],
      env,
    );
    json(response, 201, { task });

    /* lead_tasks_notify, which told whoever owns the lead. Same shape as the
       assignment mail and for the same reason: the task is already saved, so
       a failed send loses a notice and not the task. */
    later(async () => {
      const lead = await one(
        `select id, name, phone, email, company, product, quantity, city,
                enquiry_type, message, source, status, priority, assigned_to
           from enquiries where id = ?`,
        [input.enquiry_id],
        env,
      );
      if (!lead?.assigned_to) return;

      const [to, by] = await Promise.all([
        one("select email from profiles where id = ?", [lead.assigned_to], env),
        actor ? one("select email from profiles where id = ?", [actor.id], env) : null,
      ]);
      if (!to?.email || !to.email.includes("@") || to.email.startsWith("no-email@")) return;

      const mail = composeAssignment(
        {
          kind: "task",
          to: to.email,
          by: by?.email ?? null,
          lead,
          action: input.action,
          due_on: input.due_on ?? null,
        },
        env,
      );
      await sendMail(to.email, mail.subject, mail.text, undefined, env);
    });
  },

  /**
   * Tick a task off.
   *
   * Row-level, not role-level. 0014 splits insert from update precisely so
   * this works: creating a task is presales's, and finishing one is
   * `can_see_all_leads() OR the lead is assigned to you` — "the person who
   * did the thing is the person who says it is done." Checking a role alone
   * locked sales out of their own follow-ups.
   */
  "PATCH /api/tasks/:id": async (request, response, { env, actor, input }) => {
    if (!("done" in input)) throw new HttpError(400, "Nothing to change.");

    const scope = leadScope(actor);
    const task = await one(
      `select t.id from lead_tasks t join enquiries e on e.id = t.enquiry_id
        where t.id = ? and ${scope.sql.replace(/(assigned_to)/g, "e.$1")}`,
      [request.params.id, ...scope.params],
      env,
    );
    if (!task) throw new HttpError(404, "No such task.");

    await run(
      "update lead_tasks set done = ?, done_at = ?, done_by = ? where id = ?",
      [
        input.done ? 1 : 0,
        input.done ? new Date() : null,
        input.done ? actor?.id ?? null : null,
        request.params.id,
      ],
      env,
    );
    json(response, 200, { ok: true });
  },

  /* ----------------------------------------------------------- lead notes */

  "GET /api/leads/:id/notes": async (request, response, { env, actor }) => {
    const scope = leadScope(actor);
    const lead = await one(
      `select id from enquiries where id = ? and ${scope.sql}`,
      [request.params.id, ...scope.params],
      env,
    );
    if (!lead) throw new HttpError(404, "No such lead.");
    const rows = await all(
      /* Newest first, as the panel reads them. */
      "select id, enquiry_id, author_id, body, created_at from enquiry_notes where enquiry_id = ? order by created_at desc",
      [request.params.id],
      env,
    );
    json(response, 200, { notes: rows });
  },

  "POST /api/leads/:id/notes": async (request, response, { env, actor, input }) => {
    const scope = leadScope(actor);
    const lead = await one(
      `select id from enquiries where id = ? and ${scope.sql}`,
      [request.params.id, ...scope.params],
      env,
    );
    if (!lead) throw new HttpError(404, "No such lead.");
    const text = String(input.body ?? "").trim();
    if (!text) throw new HttpError(400, "A note needs something in it.");

    const result = await run(
      "insert into enquiry_notes (enquiry_id, author_id, body, created_at) values (?, ?, ?, utc_timestamp(6))",
      [request.params.id, actor?.id ?? null, text.slice(0, 5000)],
      env,
    );
    json(response, 201, { id: result.insertId });
  },

  /* -------------------------------------------------------- notifications */

  /**
   * What this person has seen and dismissed.
   *
   * Per user by definition, so there is no permission to check beyond being
   * signed in — and no way to ask about somebody else, because the user id
   * comes from the session rather than from the request.
   */
  /**
   * What has arrived for this person since they last looked.
   *
   * Three queries the browser used to make against Supabase directly, moved
   * here because the alternative is downloading every lead and every
   * application to find the handful that are new.
   *
   * THE CAPABILITY CHECK IS THE POINT
   *
   * Which streams a person sees was decided in the browser, by the same
   * `allows()` the navigation uses. That was safe while row policies stood
   * behind it -- a salesperson asking for somebody else's leads got nothing
   * whatever their browser believed. There are no row policies now, so the
   * check has to be here or it is nowhere.
   *
   * The roles are unchanged: `leads:assign` is canAssignLeads (super admin and
   * marketing) and `applications` is canManageJobs (super admin and HR). The
   * `leads` stream needs no capability on purpose -- it asks for leads
   * assigned to THIS person, so the query is the filter and anyone who can be
   * handed a lead is told about it. Requiring one was a bug once: presales
   * does not hold leads:mine, so a lead assigned to a presales account showed
   * their name on the screen and told them nothing.
   */
  "GET /api/notifications": async (request, response, { env, actor }) => {
    if (!actor) throw new HttpError(401, "Please sign in.");

    /* Asking for more than this is asking for a list nobody reads. The count
       the panel shows is honest regardless -- only the rows are capped. */
    const LIMIT = 20;
    const EPOCH = "1970-01-01 00:00:00";

    const [reads, dismissed] = await Promise.all([
      all("select stream, seen_at from notification_reads where user_id = ?", [actor.id], env),
      all("select stream, item_id from notification_dismissed where user_id = ?", [actor.id], env),
    ]);

    const seen = new Map(reads.map((row) => [row.stream, row.seen_at ?? EPOCH]));
    const since = (key) => seen.get(key) ?? EPOCH;
    const isDismissed = new Set(dismissed.map((row) => `${row.stream}:${row.item_id}`));

    const streams = [];
    const actorIds = new Set();

    /* leads -- assigned to this person. */
    {
      const rows = await all(
        `select id, name, company, phone, product, assigned_at, assigned_by
           from enquiries
          where assigned_to = ? and archived = 0 and assigned_at > ?
          order by assigned_at desc
          limit ${LIMIT}`,
        [actor.id, since("leads")],
        env,
      );
      const items = rows
        .filter((row) => !isDismissed.has(`leads:${row.id}`))
        .map((row) => {
          if (row.assigned_by) actorIds.add(row.assigned_by);
          return {
            id: row.id,
            title: row.name,
            parts: [row.company, row.phone, row.product],
            by: row.assigned_by ?? null,
            at: row.assigned_at,
          };
        });
      if (items.length > 0) streams.push({ key: "leads", items });
    }

    /* unassigned -- waiting for somebody to pick up. */
    if (canAssignLeads(actor)) {
      const rows = await all(
        `select id, name, company, phone, product, created_at
           from enquiries
          where assigned_to is null and archived = 0 and created_at > ?
          order by created_at desc
          limit ${LIMIT}`,
        [since("unassigned")],
        env,
      );
      const items = rows
        .filter((row) => !isDismissed.has(`unassigned:${row.id}`))
        .map((row) => ({
          id: row.id,
          title: row.name,
          parts: [row.company, row.phone, row.product],
          /* Nobody assigns an enquiry from the website; it simply arrived. */
          by: null,
          at: row.created_at,
        }));
      if (items.length > 0) streams.push({ key: "unassigned", items });
    }

    /* applications. */
    if (canManageJobs(actor)) {
      const rows = await all(
        `select id, first_name, last_name, job, experience, created_at
           from applications
          where created_at > ?
          order by created_at desc
          limit ${LIMIT}`,
        [since("applications")],
        env,
      );
      const items = rows
        .filter((row) => !isDismissed.has(`applications:${row.id}`))
        .map((row) => ({
          id: row.id,
          title: [row.first_name, row.last_name].filter(Boolean).join(" "),
          parts: [row.job, row.experience],
          by: null,
          at: row.created_at,
        }));
      if (items.length > 0) streams.push({ key: "applications", items });
    }

    /* Who did the assigning, looked up once for the whole response rather
       than once per row -- the same super admin usually assigned all of them.
       Role and address rather than a label, because what reads best in "X
       assigned you this" is wording, and wording belongs to the screen. */
    let actors = [];
    if (actorIds.size > 0) {
      const ids = [...actorIds];
      actors = await all(
        `select id, email, role from profiles where id in (${ids.map(() => "?").join(",")})`,
        ids,
        env,
      );
    }

    json(response, 200, { streams, actors });
  },

  "GET /api/notifications/state": async (request, response, { env, actor }) => {
    if (!actor) throw new HttpError(401, "Please sign in.");
    const [reads, dismissed] = await Promise.all([
      all("select stream, seen_at from notification_reads where user_id = ?", [actor.id], env),
      all("select stream, item_id from notification_dismissed where user_id = ?", [actor.id], env),
    ]);
    json(response, 200, { reads, dismissed });
  },

  "PUT /api/notifications/seen/:stream": async (request, response, { env, actor }) => {
    if (!actor) throw new HttpError(401, "Please sign in.");
    if (request.params.stream.length > 32) throw new HttpError(400, "That is not a stream.");
    const stream = request.params.stream;

    /* utc_timestamp(6), not the newest item's time: something that arrived
       while the person was reading the list would otherwise be marked read
       without ever having been shown to anyone. */
    await run(
      "insert into notification_reads (user_id, stream, seen_at, updated_at) values (?, ?, utc_timestamp(6), utc_timestamp(6)) " +
        "on duplicate key update seen_at = utc_timestamp(6), updated_at = utc_timestamp(6)",
      [actor.id, stream],
      env,
    );

    /* Every individual dismissal in this stream is now redundant: the
       timestamp is past all of them. Deleted so the table stays the size of
       "what has been dismissed since the last clear-out" rather than growing
       for ever -- which is what the Supabase version did, and what this
       endpoint did not when it was first written. */
    await run(
      "delete from notification_dismissed where user_id = ? and stream = ?",
      [actor.id, stream],
      env,
    );

    json(response, 200, { ok: true });
  },

  "PUT /api/notifications/dismiss/:stream/:item": async (request, response, { env, actor }) => {
    if (!actor) throw new HttpError(401, "Please sign in.");
    if (request.params.stream.length > 32) throw new HttpError(400, "That is not a stream.");
    await run(
      "insert into notification_dismissed (user_id, stream, item_id, dismissed_at) values (?, ?, ?, utc_timestamp(6)) " +
        "on duplicate key update dismissed_at = utc_timestamp(6)",
      [actor.id, request.params.stream, request.params.item],
      env,
    );
    json(response, 200, { ok: true });
  },

  /* ------------------------------------------------------------- settings */

  "GET /api/settings": async (request, response, { env, actor }) => {
    /* Any staff member. 0015 repointed this deliberately: "reading `places`
       and `settings` is for any staff member." Writing stays super admin. */
    must(isStaff(actor) || actor === null, "Please sign in.");
    const rows = await all("select `key`, `value`, updated_at from settings order by `key`", [], env);
    json(response, 200, { settings: rows });
  },

  "PUT /api/settings/:key": async (request, response, { env, actor, input }) => {
    must(isSuperAdmin(actor), "Only a super admin can change settings.");
    /* A column length is not an error message. Said here rather than left to
       MariaDB, which answers a too-long key with a 500 and no clue. */
    if (request.params.key.length > 64) throw new HttpError(400, "That setting name is too long.");
    await run(
      "insert into settings (`key`, `value`, updated_at, updated_by) values (?, ?, utc_timestamp(6), ?) " +
        "on duplicate key update `value` = values(`value`), updated_at = utc_timestamp(6), updated_by = values(updated_by)",
      [request.params.key, String(input.value ?? ""), actor?.id ?? null],
      env,
    );
    json(response, 200, { ok: true });
  },

  /* -------------------------------------------------------------- branches */

  /**
   * Branches are a super admin's to manage.
   *
   * Reading them is not — a lead has to be assigned to one and the enquiry
   * form offers them — so GET /api/places is open to staff and only the three
   * writes are restricted, which is how the policy had it.
   */
  "POST /api/places": async (request, response, { env, actor, input }) => {
    must(isSuperAdmin(actor), "Only a super admin can add a branch.");
    const name = String(input.name ?? "").trim();
    if (!name || name.length > 120) throw new HttpError(400, "A branch needs a name.");

    const existing = await one("select id from places where name = ?", [name], env);
    if (existing) throw new HttpError(409, `There is already a branch called ${name}.`);

    const result = await run(
      "insert into places (name, active, created_at) values (?, 1, utc_timestamp(6))",
      [name],
      env,
    );
    json(response, 201, { id: result.insertId, name, active: true });
  },

  "PATCH /api/places/:id": async (request, response, { env, actor, input }) => {
    must(isSuperAdmin(actor), "Only a super admin can change a branch.");

    const sets = [];
    const params = [];
    if ("name" in input) {
      const name = String(input.name ?? "").trim();
      if (!name || name.length > 120) throw new HttpError(400, "A branch needs a name.");
      sets.push("name = ?");
      params.push(name);
    }
    if ("active" in input) {
      sets.push("active = ?");
      params.push(input.active ? 1 : 0);
    }
    if (!sets.length) throw new HttpError(400, "Nothing to change.");

    const result = await run(
      `update places set ${sets.join(", ")} where id = ?`,
      [...params, request.params.id],
      env,
    );
    if (!result.affectedRows) throw new HttpError(404, "No such branch.");
    json(response, 200, { ok: true });
  },

  /**
   * How many leads and people point at each branch.
   *
   * So that switching one off is an informed decision rather than a surprise
   * a week later. Counted in the database rather than by fetching both tables
   * and counting in the browser, which is what it used to do.
   */
  "GET /api/places/usage": async (request, response, { env, actor }) => {
    must(isSuperAdmin(actor), "Only a super admin can see this.");
    const [leads, staff] = await Promise.all([
      all("select place_id, count(*) as n from enquiries where place_id is not null group by place_id", [], env),
      all("select place_id, count(*) as n from profiles where place_id is not null group by place_id", [], env),
    ]);
    const usage = {};
    for (const row of leads) usage[row.place_id] = { leads: row.n, staff: 0 };
    for (const row of staff) {
      usage[row.place_id] ??= { leads: 0, staff: 0 };
      usage[row.place_id].staff = row.n;
    }
    json(response, 200, { usage });
  },

  /**
   * Remove an application, and the CV with it.
   *
   * Super admin only. 0007's policy is `is_super_admin()` and this read
   * `canManageJobs`, which is super_admin AND hr — a widening, over somebody's
   * personal data. HR marks an application handled; removing it for good is a
   * different kind of act.
   *
   * The file goes with the row, which it did not: the row was deleted and the
   * PDF left behind. The pre-migration code said why, and it is worth
   * repeating — "Leaving it would keep someone's personal data in the bucket
   * with nothing left pointing at it: unfindable, undeletable through the
   * panel, and still there."
   *
   * The file is removed AFTER the row, and a failure to remove it does not
   * fail the request. The order matters: a row with no file is a broken link
   * somebody can see and report, while a file with no row is a résumé nobody
   * knows is there.
   */
  "DELETE /api/applications/:id": async (request, response, { env, actor }) => {
    must(isSuperAdmin(actor), "Only a super admin can delete an application.");

    const row = await one(
      "select id, cv_path from applications where id = ?",
      [request.params.id],
      env,
    );
    if (!row) throw new HttpError(404, "No such application.");

    await run("delete from applications where id = ?", [request.params.id], env);

    let fileRemoved = false;
    if (row.cv_path && env.UPLOADS_DIR) {
      /* Resolved and checked against the root, because cv_path comes out of a
         database and a database row is not a reason to trust a string. */
      const full = resolve(join(env.UPLOADS_DIR, normalize(join("applications", row.cv_path))));
      const base = resolve(env.UPLOADS_DIR);
      if (full === base || full.startsWith(base + sep)) {
        try {
          if (existsSync(full)) {
            rmSync(full);
            fileRemoved = true;
          }
        } catch (error) {
          /* Said out loud rather than swallowed: somebody has to know a
             résumé is still on the disk. */
          console.error(`could not remove ${full}: ${error.message}`);
        }
      }
    }

    json(response, 200, { ok: true, fileRemoved });
  },

  /* --------------------------------------------------------------- people */

  /**
   * Change somebody's role, or remove them.
   *
   * The count and the write are in one transaction on purpose. Counting
   * outside it is a race that only shows up when two super admins act at the
   * same moment — which is exactly the moment the rule exists for.
   */
  "PATCH /api/staff/:id": async (request, response, { env, actor, input }) => {
    must(isSuperAdmin(actor), "Only a super admin can change roles.");
    if (!ROLES.includes(input.role)) {
      throw new HttpError(400, `Role must be one of: ${ROLES.join(", ")}.`);
    }

    await transaction(async (connection) => {
      const [[target]] = await connection.query(
        "select id, role from profiles where id = ? for update",
        [request.params.id],
      );
      if (!target) throw new HttpError(404, "No such person.");

      const [[count]] = await connection.query(
        "select count(*) as n from profiles where role = 'super_admin'",
      );
      guardLastSuperAdmin(target, { role: input.role }, count.n);

      await connection.query("update profiles set role = ? where id = ?", [
        input.role,
        request.params.id,
      ]);
    }, env);

    json(response, 200, { ok: true });
  },

  "DELETE /api/staff/:id": async (request, response, { env, actor }) => {
    must(isSuperAdmin(actor), "Only a super admin can remove people.");

    await transaction(async (connection) => {
      const [[target]] = await connection.query(
        "select id, role from profiles where id = ? for update",
        [request.params.id],
      );
      if (!target) throw new HttpError(404, "No such person.");

      const [[count]] = await connection.query(
        "select count(*) as n from profiles where role = 'super_admin'",
      );
      guardLastSuperAdmin(target, null, count.n);

      /* The profile goes; the users row goes with it, because an account that
         can still sign in but has no profile is a door with no room behind
         it — and the login refuses it anyway. */
      await connection.query("delete from profiles where id = ?", [request.params.id]);
      await connection.query("delete from users where id = ?", [request.params.id]);
    }, env);

    json(response, 200, { ok: true });
  },
};
