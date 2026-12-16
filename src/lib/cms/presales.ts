"use client";

/**
 * The presales tracker: watching, and the one thing presales writes.
 *
 * Presales does not move a lead. The status belongs to whoever owns it,
 * because they are the one who spoke to the customer — so everything here is
 * read-only except the tasks, which are presales asking for something rather
 * than presales doing it.
 */

import { api } from "./api";
import type { Lead } from "./leads";

export type LeadTask = {
  id: number;
  enquiry_id: number;
  action: string;
  due_on: string | null;
  done: boolean;
  done_at: string | null;
  created_by: string | null;
  created_at: string;
};

export async function listTasks(): Promise<LeadTask[]> {
  const { tasks } = await api<{ tasks: LeadTask[] }>("/api/tasks");
  return tasks;
}

export async function addTask(enquiryId: number, action: string, dueOn: string | null) {
  /* Returns the row the database made, because the tracker puts it straight
     at the top of its list rather than reloading everything. */
  const { task } = await api<{ task: LeadTask }>("/api/tasks", {
    body: { enquiry_id: enquiryId, action, due_on: dueOn },
  });
  return task;
}

export async function completeTask(id: number, done: boolean) {
  await api(`/api/tasks/${id}`, { method: "PATCH", body: { done } });
}

/* ----------------------------------------------------------------- polling */

/**
 * Tell me when a lead or a task changes.
 *
 * This was a Supabase Realtime socket. Hostinger's shared hosting does not
 * promise WebSockets, so the tracker asks instead: every few seconds, "has
 * anything moved since this moment?", and the API answers with a count.
 *
 * What the socket did for free, and what now has to be done on purpose:
 * Supabase applied the row policies to the stream, so presales received every
 * assignment and a salesperson received only their own without anybody
 * writing that down. The endpoint applies leadScope for the same reason — see
 * GET /api/leads/changes.
 *
 * The interval is five seconds and only runs while the tab is visible. A
 * tracker nobody is looking at does not need to know, and the alternative is
 * a laptop in a bag talking to the server all night.
 */
export function watchLeads(onChange: () => void) {
  let since = new Date().toISOString();
  let stopped = false;

  const tick = async () => {
    if (stopped || document.visibilityState !== "visible") return;
    try {
      const result = await api<{ changed: number; now: string }>("/api/leads/changes", {
        query: { since },
      });
      /* The server's clock, not ours. A browser a few seconds fast would
         otherwise skip changes made in the gap, every single poll. */
      since = result.now;
      if (result.changed > 0) onChange();
      live(true);
    } catch {
      live(false);
    }
  };

  const timer = window.setInterval(tick, 5000);
  void tick();

  return () => {
    stopped = true;
    window.clearInterval(timer);
  };
}

/**
 * Whether the last ask was answered, for the LIVE badge.
 *
 * It used to mean "the socket is open". It now means "the server answered
 * recently", which is the honest version of the same promise: the badge is
 * there to say the numbers can be trusted, and both states say that.
 */
let listener: ((live: boolean) => void) | null = null;
const live = (ok: boolean) => listener?.(ok);

export function watchConnection(onState: (connected: boolean) => void) {
  listener = onState;
  return () => {
    listener = null;
  };
}

export const assignedOnly = (leads: Lead[]) =>
  leads.filter((lead) => lead.assigned_to && !lead.archived);

export const sinceText = (iso: string) => {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
};
