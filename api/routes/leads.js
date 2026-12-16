/**
 * Leads — the enquiries, and who they belong to.
 *
 * This is where the permission model stops being a file of exported functions
 * and starts refusing things. Every endpoint here was a row policy before, and
 * the three that write go through the guards in permissions.js.
 *
 * WHAT A ROW POLICY DID THAT AN `if` DOES NOT
 *
 * A policy applied to every statement, including the ones nobody remembered
 * to protect. A check in a handler applies to that handler. So the scope is
 * built into the SQL here — `leadScope` returns a WHERE fragment that is
 * appended to every read — rather than being a branch that decides whether to
 * run an unscoped query. There is no unscoped query to reach.
 */

import { HttpError, json, must } from "../lib/http.js";
import { all, one, run, transaction } from "../lib/db.js";
import { composeAssignment, later, sendMail } from "../lib/notify.js";
import {
  canAssignLeads,
  Refused,
  canManageJobs,
  canSeeAllLeads,
  guardOwnedLead,
  isSuperAdmin,
  guardReassignment,
  leadScope,
} from "../lib/permissions.js";

/**
 * The values the database will accept, copied from the CHECK constraints.
 *
 * Here so a wrong one is a 400 that names the problem rather than a 500 that
 * says "something went wrong" — which is what it was, because a CHECK failing
 * arrives as an error about InnoDB and a constraint called CONSTRAINT_2.
 *
 * lead_events.kind is the one that mattered most: the trigger that used to
 * write these rows wrote one event per changed FIELD, and its CHECK only
 * allows those field names. An "update" event was never valid, and every
 * single lead edit would have failed on it.
 */
const STATUS = ["new", "assigned", "contacted", "qualified", "quoted", "won", "lost"];
const PRIORITY = ["high", "normal", "low"];
const EVENT_KIND = {
  assigned_to: "assigned",
  status: "status",
  priority: "priority",
  place_id: "place",
  archived: "archived",
};

/** The columns the panel reads. Not `select *`: adding a column later should
    not silently start sending it to the browser. */
const COLUMNS = `id, created_at, updated_at, name, email, phone, company,
  enquiry_type, product, quantity, city, country, source, page, message,
  place_id, assigned_to, assigned_by, assigned_at, status, priority,
  handled, handled_at, archived, archived_at`;

export default {
  /**
   * The leads this person may see.
   *
   * Everyone signed in may call this; what comes back differs. presales and
   * marketing see all of them, a salesperson sees their own, and that is the
   * scope the Realtime stream used to apply for free.
   */
  "GET /api/leads": async (request, response, { env, actor }) => {
    const scope = leadScope(actor);

    /**
     * Archived leads come too, unless asked otherwise.
     *
     * The pre-migration query had no archived filter at all: it fetched
     * everything and the screen split it into tabs. Defaulting to
     * `archived = 0` here emptied the Archived tab permanently and made
     * "Restore" unreachable, because the row was never in the list to
     * restore — and left the dashboard, which has no such filter, counting
     * leads the leads screen could not show.
     */
    const archived = request.query.get("archived");
    const filter =
      archived === "true" ? " and archived = 1" : archived === "false" ? " and archived = 0" : "";

    const limit = Math.min(Number(request.query.get("limit") ?? 500), 500);

    const rows = await all(
      `select ${COLUMNS} from enquiries where ${scope.sql}${filter} ` +
        /* Unassigned first, then newest. Opening this list is "what has
           nobody picked up", and sorting by date alone buries that under
           everything already in hand. For a salesperson, whose rows are all
           assigned, the first key is constant and the second does the work. */
        "order by assigned_to is null desc, created_at desc limit ?",
      [...scope.params, limit],
      env,
    );
    json(response, 200, { leads: rows, scope: canSeeAllLeads(actor) ? "all" : "mine" });
  },

  /**
   * What has changed since a moment.
   *
   * Replaces the Supabase Realtime socket the assignment tracker used, which
   * Hostinger's shared hosting does not promise. The screen asks every few
   * seconds and the LIVE badge means "answered recently" rather than "socket
   * open".
   *
   * The scope matters more here than anywhere: the stream had the row policies
   * applied to it, so a salesperson received only their own changes without
   * anyone writing that down. This is where it gets written down.
   */
  "GET /api/leads/changes": async (request, response, { env, actor }) => {
    const since = request.query.get("since");
    if (!since || Number.isNaN(Date.parse(since))) {
      throw new HttpError(400, "since must be a timestamp.");
    }
    const at = new Date(since).toISOString().slice(0, 23).replace("T", " ");
    const scope = leadScope(actor);

    const [leads, tasks] = await Promise.all([
      all(
        `select id, updated_at from enquiries where ${scope.sql} and updated_at > ?`,
        [...scope.params, at],
        env,
      ),
      /* lead_tasks has no updated_at — a task changes when it is created and
         when it is finished, and those are the two columns it keeps. */
      all(
        "select id from lead_tasks where created_at > ? or done_at > ?",
        [at, at],
        env,
      ),
    ]);

    json(response, 200, { changed: leads.length + tasks.length, now: new Date().toISOString() });
  },

  "GET /api/leads/:id": async (request, response, { env, actor }) => {
    const scope = leadScope(actor);
    const row = await one(
      `select ${COLUMNS} from enquiries where id = ? and ${scope.sql}`,
      [request.params.id, ...scope.params],
      env,
    );
    /* 404 rather than 403 for a lead that exists but is not theirs. A 403
       confirms the lead exists, which is the thing being kept back. */
    if (!row) throw new HttpError(404, "No such lead.");
    json(response, 200, { lead: row });
  },

  /**
   * Change a lead.
   *
   * The two guards run before the write and refuse rather than narrow it.
   * They are called here and not left to the caller, because a guard that
   * each endpoint has to remember is a guard that one endpoint will not.
   */
  "PATCH /api/leads/:id": async (request, response, { env, actor, input }) => {
    /**
     * What a PATCH may change.
     *
     * The six that move a lead through the pipeline, and the eight that are
     * the lead's own details. The details were missing, and the shape of that
     * bug is worth remembering: the panel sent ten fields, this accepted one
     * of them, and because that one (place_id) is always present the handler
     * never reached "Nothing to change" -- so it answered 200 with the lead
     * and the panel showed the corrected values until somebody reloaded.
     * Correcting a phone number is the commonest thing anyone does to a lead,
     * and it silently did nothing.
     *
     * An allow-list rather than "whatever the panel sent", because the columns
     * NOT here are the ones a person must not set: handled, archived_at,
     * created_at, and the assignment stamps the handler fills in itself.
     */
    const WRITABLE = [
      /* Where it is in the pipeline. */
      "status",
      "priority",
      "note",
      "place_id",
      "assigned_to",
      "archived",
      /* Who they are and what they asked for. */
      "name",
      "phone",
      "email",
      "company",
      "message",
      "enquiry_type",
      "product",
      "quantity",
      "source",
    ];
    const changes = {};
    for (const key of WRITABLE) {
      if (key in input) changes[key] = input[key];
    }
    if (Object.keys(changes).length === 0) {
      throw new HttpError(400, "Nothing to change.");
    }
    if ("status" in changes && !STATUS.includes(changes.status)) {
      throw new HttpError(400, `Status must be one of: ${STATUS.join(", ")}.`);
    }
    if ("priority" in changes && !PRIORITY.includes(changes.priority)) {
      throw new HttpError(400, `Priority must be one of: ${PRIORITY.join(", ")}.`);
    }

    /* Who held it before this request, read inside the transaction and used
       after it to decide whether anybody needs telling. */
    let before = null;

    await transaction(async (connection) => {
      const [[lead]] = await connection.query(
        "select id, assigned_to, status, place_id, archived, priority from enquiries where id = ? for update",
        [request.params.id],
      );
      if (!lead) throw new HttpError(404, "No such lead.");

      /* May this person write to a lead AT ALL?
       *
       * RLS had exactly two UPDATE policies on enquiries: can_assign_leads(),
       * or assigned_to = auth.uid(). Nothing else could touch the row.
       *
       * Without this the guards below were the only gate, and both of them
       * return early for an UNASSIGNED lead — so any signed-in account, HR
       * and content editors included, could claim any unassigned lead by
       * guessing a sequential id. Sales could not previously see one, let
       * alone write it, and presales was read-only on the lead row by design.
       */
      if (actor !== null && !canAssignLeads(actor) && actor.id !== lead.assigned_to) {
        /* 404, not 403, for a lead this person cannot even see — the same
           answer GET gives, so PATCH does not confirm what GET hides. */
        if (!canSeeAllLeads(actor)) throw new HttpError(404, "No such lead.");
        throw new HttpError(403, "That lead belongs to somebody else.");
      }

      /**
       * May this person hold this lead?
       *
       * check_lead_assignee() and not migrated, so three rules went with it:
       * a lead could be given to somebody in a different branch, to an id
       * with no profile at all, and the branch no longer filled itself in.
       *
       * assigneesFor() in the panel filters the dropdown and its own comment
       * says why that is not enough — "The database enforces the same thing
       * in check_lead_assignee(), so this is the convenience and that is the
       * rule. A list that merely looked filtered would be the worst of both."
       * It was merely looking filtered.
       */
      if ("assigned_to" in changes && changes.assigned_to && changes.assigned_to !== lead.assigned_to) {
        const [[assignee]] = await connection.query(
          "select role, place_id from profiles where id = ?",
          [changes.assigned_to],
        );
        if (!assignee) throw new Refused("That account cannot hold leads.");

        /* Super admins and marketing have no branch of their own — somebody
           has to be able to hold a lead that has not been placed yet, and
           that is the pile they work from. */
        if (assignee.role !== "super_admin" && assignee.role !== "marketing") {
          const place = "place_id" in changes ? changes.place_id : lead.place_id;
          if (place !== null && assignee.place_id !== place) {
            throw new Refused("That person works in a different place from this lead.");
          }
          /* How the first assignment decides a branch without anyone typing
             one. */
          if (place === null && assignee.place_id !== null) {
            changes.place_id = assignee.place_id;
          }
        }
      }

      /* Reassignment first: it decides whether a handover is allowed at all,
         and guardOwnedLead defers to it rather than refusing the handover as
         somebody else's lead. */
      guardReassignment(actor, lead, changes);
      guardOwnedLead(actor, lead, changes);

      before = lead.assigned_to;
      const handover =
        "assigned_to" in changes && changes.assigned_to !== lead.assigned_to;

      /**
       * Assigning a lead is what makes it "assigned".
       *
       * lead_assignment_status() did this and was not migrated, so assigned
       * leads kept status 'new': the Assigned tab was permanently empty, its
       * badge read 0, and every pipeline figure on the dashboard was wrong.
       * The panel still deliberately omits `status` when assigning, because
       * the database decided it — so it has to keep deciding it.
       *
       * Against the status AFTER this request's own changes, exactly as the
       * trigger compared `new.status`: somebody setting a status explicitly
       * in the same breath means it.
       */
      if (handover) {
        const after = "status" in changes ? changes.status : lead.status;
        if (changes.assigned_to && after === "new") changes.status = "assigned";
        /* Handed back goes to the unassigned pile where marketing looks. */
        if (!changes.assigned_to && after === "assigned") changes.status = "new";
      }

      const sets = [];
      const params = [];
      for (const [key, value] of Object.entries(changes)) {
        sets.push(`\`${key}\` = ?`);
        params.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
      }

      /* The handover stamps, cleared on a handback rather than set.
         enquiry_mark_assigned() wrote `case when new.assigned_to is null then
         null else ...`; setting them unconditionally made a handed-back lead
         read as "assigned to nobody, by someone, just now". */
      if (handover) {
        if (changes.assigned_to) {
          sets.push("assigned_by = ?", "assigned_at = utc_timestamp(6)");
          params.push(actor?.id ?? null);
        } else {
          sets.push("assigned_by = NULL", "assigned_at = NULL");
        }
      }
      /* The archive stamps. enquiry_mark_archived() wrote them and was not
         migrated, so archived_at was always null for anything archived from
         now on — and the column is sent to the panel, which means "when did
         we drop it" quietly lost its date. */
      if ("archived" in changes && Boolean(changes.archived) !== Boolean(lead.archived)) {
        if (changes.archived) {
          sets.push("archived_at = utc_timestamp(6)", "archived_by = ?");
          params.push(actor?.id ?? null);
        } else {
          sets.push("archived_at = NULL", "archived_by = NULL");
        }
      }

      sets.push("updated_at = utc_timestamp(6)");

      await connection.query(
        `update enquiries set ${sets.join(", ")} where id = ?`,
        [...params, request.params.id],
      );

      /* The audit rows the log_lead_change trigger used to write: one per
         field, named for the field, because that is what lead_events.kind's
         own CHECK allows. Unassigning is its own kind, which is why it is not
         simply "assigned" with a null in it. */
      for (const [field, value] of Object.entries(changes)) {
        const kind =
          field === "assigned_to" && !value ? "unassigned" : EVENT_KIND[field];
        if (!kind) continue;
        /* Only what actually moved. log_lead_change compared old and new with
           `is distinct from`; logging every key PRESENT meant assign() — which
           always sends assigned_to — and updateLead — which always sends
           place_id — wrote an event on edits that changed neither. */
        if (value === lead[field]) continue;
        await connection.query(
          "insert into lead_events (enquiry_id, actor_id, kind, detail, created_at) values (?, ?, ?, ?, utc_timestamp(6))",
          [request.params.id, actor?.id ?? null, kind, JSON.stringify({ [field]: value })],
        );
      }
    }, env);

    const lead = await one(`select ${COLUMNS} from enquiries where id = ?`, [request.params.id], env);
    json(response, 200, { lead });

    /* The person it was just handed to, if it was handed to anybody.
     *
     * enquiries_notify_assignment was a trigger on UPDATE. It ran after the
     * row was written, which is what this keeps: the panel's save does not
     * wait on a mail server, and a mail that fails loses a notice rather than
     * an assignment. The bell in the panel shows it either way. */
    if ("assigned_to" in changes && changes.assigned_to && changes.assigned_to !== before) {
      later(async () => {
        const [to, by] = await Promise.all([
          one("select email from profiles where id = ?", [changes.assigned_to], env),
          actor ? one("select email from profiles where id = ?", [actor.id], env) : null,
        ]);
        /* A profile with no address, or the placeholder a hand-entered lead
           carries. Neither is an error — the bell still shows it. */
        if (!to?.email || !to.email.includes("@") || to.email.startsWith("no-email@")) {
          console.log(`no address for ${changes.assigned_to} — notice is in the panel only`);
          return;
        }
        const mail = composeAssignment(
          { kind: "assignment", to: to.email, by: by?.email ?? null, lead },
          env,
        );
        await sendMail(to.email, mail.subject, mail.text, undefined, env);
      });
    }
  },

  /**
   * A lead taken by hand — a phone call, a trade fair, a walk-in.
   *
   * Only for people who may see all leads: adding one is putting work into
   * somebody's queue, and a salesperson who may only see their own has no
   * business creating rows for the desk.
   *
   * The email placeholder is kept exactly as the panel wrote it. A lead with
   * no address still has to go somewhere, and the notification code already
   * knows not to write to no-email@buildon.co.in.
   */
  "POST /api/leads": async (request, response, { env, actor, input }) => {
    must(canSeeAllLeads(actor) || canAssignLeads(actor), "You cannot add a lead.");

    const name = String(input.name ?? "").trim();
    const phone = String(input.phone ?? "").trim();
    if (name.length < 2 || phone.length < 6) {
      throw new HttpError(400, "A lead needs a name and a phone number.");
    }

    const result = await run(
      `insert into enquiries
         (name, email, phone, message, company, product, quantity, source,
          enquiry_type, place_id,
          status, priority, handled, archived, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'normal', 0, 0, utc_timestamp(6), utc_timestamp(6))`,
      [
        name,
        String(input.email ?? "").trim() || "no-email@buildon.co.in",
        phone,
        String(input.message ?? "").trim() || "Added by hand.",
        input.company ? String(input.company).slice(0, 200) : null,
        input.product ? String(input.product).slice(0, 120) : null,
        Number.isInteger(input.quantity) ? input.quantity : null,
        String(input.source ?? "Added by hand").slice(0, 60),
        /* Both were accepted by addLead and sent nowhere — a lead entered
           with a branch chosen lost the branch on the way in. */
        input.enquiry_type ? String(input.enquiry_type).slice(0, 100) : null,
        Number.isInteger(input.place_id) ? input.place_id : null,
      ],
      env,
    );

    await run(
      "insert into lead_events (enquiry_id, actor_id, kind, detail, created_at) values (?, ?, 'created', ?, utc_timestamp(6))",
      [result.insertId, actor?.id ?? null, JSON.stringify({ name, source: input.source ?? "Added by hand" })],
      env,
    );

    json(response, 201, { id: result.insertId });
  },

  /**
   * Remove a lead. Super admin only, as the policy had it.
   *
   * An enquiry is a record of somebody asking, and deleting one is not an
   * ordinary correction — a wrong status is fixed by changing it, and a lead
   * that should not be worked is archived.
   */
  "DELETE /api/leads/:id": async (request, response, { env, actor }) => {
    must(isSuperAdmin(actor), "Only a super admin can delete a lead.");
    const result = await run("delete from enquiries where id = ?", [request.params.id], env);
    if (!result.affectedRows) throw new HttpError(404, "No such lead.");
    json(response, 200, { ok: true });
  },

  /** What has happened to this lead. Same scope as reading the lead itself. */
  "GET /api/leads/:id/events": async (request, response, { env, actor }) => {
    const scope = leadScope(actor);
    const lead = await one(
      `select id from enquiries where id = ? and ${scope.sql}`,
      [request.params.id, ...scope.params],
      env,
    );
    if (!lead) throw new HttpError(404, "No such lead.");

    const rows = await all(
      "select id, actor_id, kind, detail, created_at from lead_events where enquiry_id = ? order by created_at desc limit 100",
      [request.params.id],
      env,
    );
    json(response, 200, { events: rows });
  },

  /**
   * Everything the dashboard draws, in one request.
   *
   * Five queries on Supabase, each allowed to come back empty: a role that
   * may not read applications got [] from the policy rather than an error,
   * and the card simply read zero. Refusing the whole screen because one card
   * is not for you is the wrong shape, and it is the shape an endpoint falls
   * into by default — so the permission checks here return zero rather than
   * throwing.
   */
  "GET /api/dashboard": async (request, response, { env, actor }) => {
    const scope = leadScope(actor);

    const [leads, places, staff, career, applications] = await Promise.all([
      all(
        `select ${COLUMNS} from enquiries where ${scope.sql} order by created_at desc limit 500`,
        scope.params,
        env,
      ),
      all("select id, name, active from places order by name", [], env),
      all("select id, email from profiles", [], env),
      one("select data from content where `key` = 'career'", [], env),
      canManageJobs(actor)
        ? all("select id, handled from applications", [], env)
        : Promise.resolve([]),
    ]);

    /* `live !== false`, matching how the site reads it: an opening written
       before the flag existed has no `live` key and is shown. */
    let jobs = [];
    try {
      const parsed = typeof career?.data === "string" ? JSON.parse(career.data) : career?.data;
      jobs = parsed?.jobs ?? [];
    } catch {
      jobs = [];
    }

    json(response, 200, {
      leads,
      places: places.filter((place) => place.active),
      names: Object.fromEntries(staff.map((row) => [row.id, row.email])),
      activeJobs: jobs.filter((job) => job.live !== false).length,
      newApplications: applications.filter((row) => !row.handled).length,
    });
  },

  /** The latest notes across the leads this person may see. */
  "GET /api/notes/recent": async (request, response, { env, actor }) => {
    const scope = leadScope(actor);
    const limit = Math.min(Number(request.query.get("limit") ?? 20), 100);
    const rows = await all(
      `select n.id, n.enquiry_id, n.author_id, n.body, n.created_at
         from enquiry_notes n
         join enquiries e on e.id = n.enquiry_id
        where ${scope.sql.replace(/(assigned_to)/g, "e.$1")}
        order by n.created_at desc limit ?`,
      [...scope.params, limit],
      env,
    );
    json(response, 200, { notes: rows });
  },

  /** The branches a lead can be assigned to. Staff only — it is not public
      here, unlike the form's own list, which is active branches by name. */
  "GET /api/places": async (request, response, { env }) => {
    /* `?active=true` for the lists that offer a branch; everything for the
       screen that manages them. One endpoint, because one of those two
       answers is always wrong for the other caller. */
    const open = request.query.get("active") === "true";
    const rows = await all(
      "select id, name, active from places" + (open ? " where active = 1" : "") + " order by name",
      [],
      env,
    );
    json(response, 200, { places: rows });
  },

  /**
   * The staff directory.
   *
   * Any signed-in member of staff, which is what 0019 settled deliberately:
   * "This is a staff directory, and a CRM without one cannot say who did
   * what." There is nothing sensitive in a row — an address and a role.
   *
   * It was restricted here to the people who may assign, and that broke the
   * leads screen outright: LeadsTable loads leads, places and staff together,
   * so a 403 on staff took the whole table down and a salesperson saw an
   * error instead of their own leads.
   *
   * `?assignable=true` narrows it to the roles a lead can belong to. The
   * dropdown asks for that; the directory does not. The old client-side query
   * filtered on these four roles and nothing enforced it — which is how HR
   * and content editors became possible lead owners.
   */
  "GET /api/staff": async (request, response, { env }) => {
    const assignable = request.query.get("assignable") === "true";
    /* created_at came along for the Team screen, which lists when somebody
       was added. It is on the staff directory rather than in a second
       endpoint because it is a column on the same row, and no caller is
       harmed by a date they do not read. */
    const rows = await all(
      "select id, email, role, place_id, created_at from profiles" +
        (assignable ? " where role in ('sales', 'marketing', 'presales', 'super_admin')" : "") +
        " order by email",
      [],
      env,
    );
    json(response, 200, { staff: rows });
  },

};
