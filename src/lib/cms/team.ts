"use client";

/**
 * The team list, and the three things a super admin does to it.
 *
 * The Team screen used to talk to Postgres directly — select profiles, update
 * a role, delete a row — and what made that safe was the policies in
 * 0002_admins.sql rather than anything in the browser. Those policies do not
 * exist here: the API is the only thing between the panel and the database,
 * and `isSuperAdmin` on each endpoint is now where the rule lives.
 *
 * Which is the same arrangement with one fewer place to state it, and one
 * fewer way for the two places to disagree.
 */

import { api } from "./api";
import type { AdminRole } from "./roles";

export type Person = {
  id: string;
  email: string;
  role: AdminRole;
  created_at: string;
};

export type Invite = {
  email: string;
  role: AdminRole;
  created_at: string;
};

/**
 * Everyone with a role, and every invitation still outstanding.
 *
 * Two requests, sent together, because they are two tables and the screen
 * shows them as two lists. Only the people matter enough to fail over: an
 * invite list that could not be read leaves the screen usable, and an empty
 * allowlist is what it will be from now on anyway — nothing writes to it since
 * accounts are made outright.
 */
export async function loadTeam(): Promise<{
  people: Person[];
  invites: Invite[];
  error: string;
}> {
  const [people, invites] = await Promise.allSettled([
    api<{ staff: Person[] }>("/api/staff"),
    api<{ invites: Invite[] }>("/api/invites"),
  ]);

  return {
    people: people.status === "fulfilled" ? people.value.staff : [],
    invites: invites.status === "fulfilled" ? invites.value.invites : [],
    error: people.status === "rejected" ? (people.reason as Error).message : "",
  };
}

/**
 * Change somebody's role.
 *
 * The refusal to demote the last super admin comes back as the message the API
 * wrote, and is shown as it is. It used to come from a trigger and was shown
 * the same way, for the same reason: it is a sentence written for the person
 * reading it, and flattening it to "could not change the role" would throw away
 * the only part that explains anything.
 */
export async function setRole(id: string, role: AdminRole) {
  await api(`/api/staff/${id}`, { method: "PATCH", body: { role } });
}

/**
 * Take somebody out of the panel.
 *
 * This now removes the LOGIN as well as the role, which the Supabase path did
 * not — there, the profile was deleted and the auth user was left behind, and
 * the panel told the super admin to go and delete it in the dashboard if it
 * should not be there. Almost nobody did, so the project accumulated logins
 * that could sign in and do nothing.
 *
 * Both rows go, in one transaction, in the API.
 */
export async function removePerson(id: string) {
  await api(`/api/staff/${id}`, { method: "DELETE" });
}

/** Take an address off the allowlist. */
export async function cancelInvite(email: string) {
  await api(`/api/invites/${encodeURIComponent(email)}`, { method: "DELETE" });
}
