/**
 * Who may do what.
 *
 * This file is the one that cannot be approximated. Until now none of it was
 * written down anywhere: it lived in ten Postgres functions and the row
 * policies that called them, so the application never asked the question and
 * never got it wrong. Moving to MySQL moves the question into our code, and a
 * check that is merely close is a check that lets a salesperson read somebody
 * else's leads while every test passes.
 *
 * The role lists below are copied from supabase/migrations/0009_roles_and_leads.sql
 * verbatim. Do not tidy them. "admin" looks redundant beside "super_admin" and
 * is not: it is the original role from 0002 and it meant exactly content
 * editing, so removing it silently demotes whoever still holds it.
 *
 * THE DIFFERENCE BETWEEN A CAPABILITY AND A GUARD
 *
 * A capability answers "may this person do this kind of thing" and is checked
 * before the work. A guard answers "is this particular write allowed" and
 * REFUSES — it does not filter, it does not narrow a query, it throws. The
 * three at the bottom were database triggers for a reason: a filter can be
 * forgotten at one call site and the row still changes. These must be reached
 * from every path that writes, which is why the write helpers call them rather
 * than leaving it to each endpoint to remember.
 */

/** Every role the profiles table's CHECK allows, in the order 0009 lists them. */
export const ROLES = [
  "super_admin",
  "content_editor",
  "hr",
  "marketing",
  "sales",
  "presales",
  "admin",
];

const has = (actor, roles) => Boolean(actor) && roles.includes(actor.role);

/* ----------------------------------------------------------- capabilities */

/**
 * Is this one of ours at all?
 *
 * 0015's own comment: "Use it for 'is this one of ours', never for 'may this
 * person do X'." A profile row existing is the whole test — every signed-in
 * member of staff passes it, including sales.
 */
export const isStaff = (actor) => Boolean(actor);

export const isSuperAdmin = (actor) => has(actor, ["super_admin"]);

/** super_admin, content_editor, admin — see the note about "admin" above. */
export const canEditContent = (actor) =>
  has(actor, ["super_admin", "content_editor", "admin"]);

export const canManageJobs = (actor) => has(actor, ["super_admin", "hr"]);

/**
 * May this person see leads that are not theirs?
 *
 * presales is on this list and NOT on canAssignLeads: they advise on every
 * lead and own none. The assignment tracker is read-only for exactly this
 * reason.
 */
export const canSeeAllLeads = (actor) =>
  has(actor, ["super_admin", "marketing", "presales"]);

export const canAssignLeads = (actor) => has(actor, ["super_admin", "marketing"]);

/**
 * The leads this person may read.
 *
 * Returns a WHERE fragment rather than a boolean, because the answer for a
 * salesperson is not "no" — it is "yours". This is the shape the row policy
 * had, and the shape the polling endpoint for the tracker needs too: the
 * Realtime socket it replaces had these same policies applied to the stream,
 * so a salesperson received only their own changes without anyone writing it.
 */
export function leadScope(actor) {
  if (!actor) return { sql: "1 = 0", params: [] };
  if (canSeeAllLeads(actor)) return { sql: "1 = 1", params: [] };
  return { sql: "assigned_to = ?", params: [actor.id] };
}

/* ----------------------------------------------------------------- guards */

/** Thrown by a guard. The API turns it into a 403, never a 500. */
export class Refused extends Error {
  constructor(message) {
    super(message);
    this.name = "Refused";
    this.refused = true;
  }
}

/**
 * A lead with an owner may only be changed by that owner.
 *
 * From 0024. Three things it deliberately allows, each of which looks like a
 * hole and is not:
 *
 *   - an unowned lead is open to anyone who may see it, because that is how a
 *     lead gets picked up in the first place;
 *   - server-side work passes, because a script with no signed-in person is a
 *     migration or a job, not somebody reaching across a desk. The API's
 *     equivalent is `actor === null` for a service-token call;
 *   - a handover passes, because 0023 decides handovers and carries status and
 *     place with it. Checking twice would refuse the second half of a change
 *     the first half allowed.
 */
export function guardOwnedLead(actor, lead, changes) {
  if (!lead.assigned_to) return;
  if (actor === null) return;
  /* A handover is guardReassignment's question, not this one. */
  if ("assigned_to" in changes && changes.assigned_to !== lead.assigned_to) return;
  if (actor.id === lead.assigned_to) return;

  /* Marketing and the super admin may correct the DETAILS of somebody else's
     lead — 0024 spends three paragraphs on why: a misheard phone number is
     theirs to fix, and waiting for the owner to come back is how a lead goes
     cold. What they may not do is move it through the pipeline, because the
     status is the owner's account of their own work.
     
     This carve-out was missing when the file was first written and marketing
     could not correct anything. */
  if (canAssignLeads(actor)) {
    const moved =
      ("status" in changes && changes.status !== lead.status) ||
      ("priority" in changes && changes.priority !== lead.priority);
    if (!moved) return;
    throw new Refused("Only the person a lead is assigned to can move it along.");
  }

  throw new Refused("That lead belongs to somebody else.");
}

/**
 * Who may hand a lead over.
 *
 * From 0023. An unowned lead being taken is the ordinary case and stays open;
 * taking one off somebody else is an assignment, and assignment belongs to
 * marketing and the super admin.
 */
export function guardReassignment(actor, lead, changes) {
  if (!("assigned_to" in changes)) return;
  if (changes.assigned_to === lead.assigned_to) return;
  if (!lead.assigned_to) return;
  if (actor === null) return;

  /* A SUPER ADMIN, and nobody else. 0023 is unambiguous and its header says
     why: "Marketing hands leads out… What it may not do is take one back off
     a salesperson who is already working it, or move it quietly to somebody
     else."
     
     This read canAssignLeads — super_admin AND marketing — which handed
     marketing a power the database had taken off them on purpose. Copied from
     the migration now, not from the shape of the neighbouring function. */
  if (isSuperAdmin(actor)) return;

  throw new Refused(
    "That lead is already assigned. Only a super admin can change who it belongs to.",
  );
}

/**
 * The last super admin may not be removed or demoted.
 *
 * From 0002, and the only guard here that protects the company from itself
 * rather than one person from another. Losing it means a panel nobody can
 * administer and no way back in through the front.
 *
 * `superAdminCount` is passed in rather than queried here so the caller can
 * count inside the same transaction as the write; counting outside one is a
 * race that only appears when two people act at once, which is exactly when
 * it matters.
 */
export function guardLastSuperAdmin(target, changes, superAdminCount) {
  if (target.role !== "super_admin") return;
  const removing = changes === null;
  const demoting = changes && "role" in changes && changes.role !== "super_admin";
  if (!removing && !demoting) return;
  if (superAdminCount > 1) return;
  throw new Refused("There must be at least one super admin.");
}
