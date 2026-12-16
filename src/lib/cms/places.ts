"use client";

/**
 * Branches — the offices and depots a lead belongs to.
 *
 * The table has existed since the leads work and nothing has ever managed it,
 * so it has sat empty: the Place dropdown on a lead had nothing to offer, the
 * presales tracker had nothing to group by, and `profiles.place_id` tied
 * nobody to anywhere.
 *
 * Writing is super admins only, which is what the policy says. Nothing here
 * checks that a second time — a filtered write returns no error and no rows,
 * so the row count is what tells us whether it happened.
 */

import { api } from "./api";
import type { Place } from "./leads";

export type { Place };

/** Every branch, inactive ones included — the admin screen shows both. */
export async function listAllPlaces(): Promise<Place[]> {
  const { places } = await api<{ places: Place[] }>("/api/places");
  return places;
}

export async function addPlace(name: string): Promise<Place> {
  return api<Place>("/api/places", { body: { name: name.trim() } });
}

export async function renamePlace(id: number, name: string) {
  await api(`/api/places/${id}`, { method: "PATCH", body: { name: name.trim() } });
}

/**
 * Closed rather than deleted.
 *
 * Leads and people point at a branch, and removing the row would either take
 * them with it or leave them pointing at nothing. Closing it keeps the history
 * readable — "this lead belonged to the Pune office" stays true after Pune
 * shuts — and takes it out of the lists where somebody would pick it.
 */
export async function setPlaceActive(id: number, active: boolean) {
  await api(`/api/places/${id}`, { method: "PATCH", body: { active } });
}

/** How many leads and people point at each branch, so closing one is informed. */
export async function placeUsage(): Promise<Record<number, { leads: number; staff: number }>> {
  /* Counted in the database now. It used to fetch both tables whole and count
     in the browser, which read every lead the company has to produce two
     numbers per branch. */
  const { usage } = await api<{ usage: Record<number, { leads: number; staff: number }> }>(
    "/api/places/usage",
  );
  return usage;
}

/**
 * The branches a visitor may choose, for the enquiry form.
 *
 * Active only, and only id and name — which is every column the table has
 * besides the flag. Readable with the publishable key since 0029; before that
 * this returned 200 and an empty array, which is RLS working as written and a
 * dropdown with nothing in it.
 *
 * Returns [] rather than throwing. A branch is one field on a form, and a form
 * that will not open because a list did not load is worse than a form with one
 * question missing — the enquiry is the thing that matters, and staff can set
 * the branch afterwards as they always have.
 */
export async function listPublicBranches(): Promise<Pick<Place, "id" | "name">[]> {
  /* id and name only — the endpoint sends nothing else, and typing it as a
     whole Place made `active` undefined on every element while claiming it
     was a boolean. */
  const { branches } = await api<{ branches: Pick<Place, "id" | "name">[] }>(
    "/api/public/branches",
  );
  return branches;
}
