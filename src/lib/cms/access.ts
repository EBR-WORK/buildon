"use client";

/**
 * Asking for a panel account, and answering.
 *
 * Both ends live here: the login screen writes a request with the publishable
 * key, and the Team screen reads and decides them. The policies in
 * 0011_access_requests.sql are what make that safe — anyone may insert, only a
 * super admin may read back, so the form cannot be turned into a way to list
 * who has asked.
 */

import { api } from "./api";
import type { AdminRole } from "./roles";

export type AccessRequest = {
  id: number;
  created_at: string;
  email: string;
  name: string;
  requested_role: string;
  note: string | null;
  status: "pending" | "approved" | "declined";
  decided_at: string | null;
};

/**
 * Ask for an account.
 *
 * Resolves the same way whether or not the address already has one, and
 * whether or not a request is already open for it. A form that answers "you
 * already have an account" is a way to find out who the staff are, one guess
 * at a time — the same reason the password reset form says nothing.
 */
export async function requestAccess(entry: {
  email: string;
  name: string;
  role: AdminRole;
  note?: string;
}) {
  await api("/api/public/access-requests", {
    body: {
      email: entry.email.trim().toLowerCase(),
      name: entry.name.trim(),
      requested_role: entry.role,
      note: entry.note?.trim(),
    },
  });
}

/* ------------------------------------------------------------------ admin */

export async function listAccessRequests(): Promise<AccessRequest[]> {
  const { requests } = await api<{ requests: AccessRequest[] }>("/api/access-requests");
  return requests;
}

/**
 * Mark one decided.
 *
 * Deliberately does not create the account — approving is two separate things,
 * and the panel does them in order: make the account (which can fail, and
 * returns a password somebody has to be given), then record the decision. A
 * request marked approved for an account that was never made is worse than
 * one still showing as pending.
 */
export async function decideAccessRequest(id: number, status: "approved" | "declined") {
  await api(`/api/access-requests/${id}`, { method: "PATCH", body: { status } });
}
