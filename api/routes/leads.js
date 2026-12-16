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
import {
  canAssignLeads,
  canSeeAllLeads,
  guardOwnedLead,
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
    const archived = request.query.get("archived") === "true";
    const limit = Math.min(Number(request.query.get("limit") ?? 200), 500);

    const rows = await all(
      `select ${COLUMNS} from enquiries where ${scope.sql} and archived = ? ` +
        "order by created_at desc limit ?",
      [...scope.params, archived ? 1 : 0, limit],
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
      all("select id, updated_at from lead_tasks where updated_at > ?", [at], env),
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
    const WRITABLE = ["status", "priority", "note", "place_id", "assigned_to", "archived"];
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

    await transaction(async (connection) => {
      const [[lead]] = await connection.query(
        "select id, assigned_to, status, place_id from enquiries where id = ? for update",
        [request.params.id],
      );
      if (!lead) throw new HttpError(404, "No such lead.");

      /* Reassignment first: it decides whether a handover is allowed at all,
         and guardOwnedLead defers to it rather than refusing the handover as
         somebody else's lead. */
      guardReassignment(actor, lead, changes);
      guardOwnedLead(actor, lead, changes);

      const sets = [];
      const params = [];
      for (const [key, value] of Object.entries(changes)) {
        sets.push(`\`${key}\` = ?`);
        params.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
      }

      /* Stamping the handover is what assigned_by and assigned_at are for,
         and the trigger that used to do it is not coming with us. */
      if ("assigned_to" in changes && changes.assigned_to !== lead.assigned_to) {
        sets.push("assigned_by = ?", "assigned_at = utc_timestamp(6)");
        params.push(actor?.id ?? null);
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
        await connection.query(
          "insert into lead_events (enquiry_id, actor_id, kind, detail, created_at) values (?, ?, ?, ?, utc_timestamp(6))",
          [request.params.id, actor?.id ?? null, kind, JSON.stringify({ [field]: value })],
        );
      }
    }, env);

    const lead = await one(`select ${COLUMNS} from enquiries where id = ?`, [request.params.id], env);
    json(response, 200, { lead });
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

  /** The branches a lead can be assigned to. Staff only — it is not public
      here, unlike the form's own list, which is active branches by name. */
  "GET /api/places": async (request, response, { env }) => {
    const rows = await all("select id, name, active from places order by name", [], env);
    json(response, 200, { places: rows });
  },

  /** Who a lead can be assigned to. Only for the people who may assign. */
  "GET /api/staff": async (request, response, { env, actor }) => {
    must(canAssignLeads(actor) || canSeeAllLeads(actor), "You cannot see the staff list.");
    const rows = await all(
      "select id, email, role, place_id from profiles order by email",
      [],
      env,
    );
    json(response, 200, { staff: rows });
  },
};
