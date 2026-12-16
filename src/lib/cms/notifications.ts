"use client";

/**
 * What has arrived for this person since they last looked.
 *
 * One stream per kind of work, each tied to the capability that makes it
 * somebody's business — so the list a person sees follows from their role
 * rather than from a second table of who-gets-told-what. Give HR the jobs
 * capability and they start getting told about applications; there is nothing
 * else to configure.
 *
 * Nothing is stored about the work itself. A lead assigned to me is already
 * recorded as a lead assigned to me, with the time it happened; an
 * application already records when it arrived. The only thing kept here is
 * when each person last looked at each stream, in notification_reads.
 */

import { api } from "./api";
import { type AdminProfile } from "./auth";

export type StreamKey = "leads" | "unassigned" | "applications";

export type NotificationItem = {
  /** Unique within its stream; used as a React key and nothing else. */
  readonly id: number;
  /** The headline — a person's name, usually. */
  readonly title: string;
  /** Everything else worth seeing at a glance, already joined. */
  readonly detail: string;
  /**
   * Who did this, when somebody did.
   *
   * "Super admin assigned you this" tells a salesperson something that "a lead
   * was assigned" does not: whether to ask about it, and whom. Empty for work
   * that simply arrived — nobody assigns an enquiry from the website.
   */
  readonly by: string;
  readonly at: string;
};

export type Stream = {
  readonly key: StreamKey;
  /** Shown when there is exactly one, and when there are several. */
  readonly one: string;
  readonly many: (n: number) => string;
  /** Where the person goes to deal with it. */
  readonly href: string;
  /**
   * The id prefix of the row on that screen, so a notification can point at
   * the one thing it is about rather than at a list to search.
   *
   * Two streams share a prefix where they share a screen: a lead assigned to
   * you and a lead waiting to be assigned are both rows in the same table.
   */
  readonly anchor: string;
  readonly items: readonly NotificationItem[];
};

/* WHICH STREAMS A PERSON SEES IS THE SERVER'S ANSWER NOW
 *
 * This file used to hold a NEEDS table and check it with allows() before
 * asking. That was safe while row policies stood behind it: a salesperson
 * asking for somebody else's leads got nothing whatever their browser
 * believed. There are no row policies now, so the check moved to
 * GET /api/notifications, where it is the only one there is.
 *
 * The roles did not change, and nor did the reasoning behind the odd one out:
 * the `leads` stream needs no capability because it asks for leads assigned
 * to THIS person, so the query is the filter. Requiring one was a bug once --
 * presales does not hold leads:mine, so a lead assigned to a presales account
 * showed their name on the screen and told them nothing.
 */

const COPY: Record<
  StreamKey,
  { one: string; many: (n: number) => string; href: string; anchor: string }
> = {
  leads: {
    one: "A lead has been assigned to you",
    many: (n) => `${n} leads have been assigned to you`,
    href: "/admin/leads",
    anchor: "lead",
  },
  unassigned: {
    one: "A lead is waiting to be assigned",
    many: (n) => `${n} leads are waiting to be assigned`,
    href: "/admin/leads",
    anchor: "lead",
  },
  applications: {
    one: "Someone has applied for a job",
    many: (n) => `${n} people have applied for a job`,
    href: "/admin/applications",
    anchor: "application",
  },
};

/* The cap on how many rows a stream shows moved to the API with the queries:
   asking for more than twenty is asking for a list nobody reads, and the count
   the badge shows is honest regardless. */


/* The role reads better than the address in "X assigned you this": a
   salesperson knows what a super admin is, and may not recognise the email of
   somebody in another office.

   Kept here rather than in the API because it is wording, and wording belongs
   to the screen. The API answers with the role and the address; this decides
   what to call them. */
const ROLE_LABEL: Record<string, string> = {
  super_admin: "A super admin",
  marketing: "Marketing",
  presales: "Presales",
  admin: "An admin",
  sales: "Sales",
  hr: "HR",
  content_editor: "A content editor",
};

type ApiItem = {
  id: number;
  title: string;
  /** The fields that make up the detail line, in order, unjoined. */
  parts: (string | null)[];
  /** Who assigned it, as an id to look up in `actors`, or null. */
  by: string | null;
  at: string;
};

type ApiResponse = {
  streams: { key: StreamKey; items: ApiItem[] }[];
  actors: { id: string; email: string | null; role: string }[];
};

/**
 * The detail line, which differs by stream.
 *
 * Reproduced here rather than sent down assembled: "3 years experience" is a
 * sentence, and the API has no business writing one.
 */
function detailOf(key: StreamKey, parts: (string | null)[]) {
  if (key === "applications") {
    const [job, experience] = parts;
    return [job, experience && `${experience} experience`].filter(Boolean).join(" · ");
  }
  return parts.filter(Boolean).join(" · ");
}

/**
 * Everything new, grouped by stream, for the streams this role can see.
 *
 * One request where there were four. The API applies the capability check,
 * reads when this person last looked at each stream, drops what they have
 * dismissed, and returns only the streams with something in them -- so the
 * dashboard still renders whatever comes back without deciding what counts as
 * worth showing.
 */
export async function loadNotifications(profile: AdminProfile | null): Promise<Stream[]> {
  if (!profile?.id) return [];

  let body: ApiResponse;
  try {
    body = await api<ApiResponse>("/api/notifications");
  } catch {
    /* Nothing, rather than an error. This feeds a badge and a panel beside the
       real work; a dashboard that refuses to render because the notifications
       could not be counted is worse than a dashboard with no badge. The same
       direction the Supabase version failed in, where a policy refusal came
       back as an empty list. */
    return [];
  }

  const actors = Object.fromEntries(
    (body.actors ?? []).map((row) => [row.id, ROLE_LABEL[row.role] ?? row.email ?? ""]),
  );

  return (body.streams ?? [])
    .filter((stream) => COPY[stream.key])
    .map((stream) => ({
      key: stream.key,
      ...COPY[stream.key],
      items: stream.items.map((item) => ({
        id: item.id,
        title: item.title,
        detail: detailOf(stream.key, item.parts),
        /* Falls back to blank rather than to an id: a uuid in a sentence is
           worse than no name at all. */
        by: item.by ? (actors[item.by] ?? "") : "",
        at: item.at,
      })),
    }));
}

/**
 * Mark a stream as looked at.
 *
 * The time is the server's, not this machine's: a browser whose clock is slow
 * would mark things read that arrived after it looked. The endpoint also
 * clears this stream's individual dismissals, which the timestamp has just
 * made redundant.
 */
export async function markSeen(userId: string, stream: StreamKey) {
  if (!userId) return;
  try {
    await api(`/api/notifications/seen/${stream}`, { method: "PUT" });
  } catch {
    /* Not worth telling anybody. The worst case is a badge that still shows a
       number, and the next look tries again. */
  }
}

/**
 * Dismiss one item.
 *
 * Used both by the × on a row and by opening it: going to look at a lead is
 * reading the notification about it, and having to dismiss it afterwards as
 * well is a second chore for the same decision.
 */
export async function dismissItem(userId: string, stream: StreamKey, itemId: number) {
  if (!userId) return;
  try {
    await api(`/api/notifications/dismiss/${stream}/${itemId}`, { method: "PUT" });
  } catch {
    /* As above: the row comes back on the next load, which is a nuisance and
       not a failure worth a message. */
  }
}
