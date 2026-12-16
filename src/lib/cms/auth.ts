"use client";

/**
 * Who is signed in, and what they are allowed to do.
 *
 * The role is read from `profiles`, not from the session. A JWT says who you
 * are; the profile row says what you may do, and it is the row the policies in
 * 0002_admins.sql consult. Anything decided here is a convenience for the UI —
 * hiding a button nobody may press — never the enforcement. A signed-in user
 * with no profile can reach every screen by typing the URL, and every write
 * they attempt will still be refused by Postgres.
 */

import { api, ApiError, isUnauthorized } from "./api";
import { can, describeRole, type AdminRole, type Capability } from "./roles";

export type { AdminRole };
export { describeRole };

export type AdminProfile = {
  readonly id: string;
  readonly email: string;
  readonly role: AdminRole;
  /** Which branch they belong to. Null for roles not tied to one. */
  readonly place_id: number | null;
};

/** What this profile may do. The single question every guard asks. */
export function allows(profile: AdminProfile | null, capability: Capability) {
  return can(profile?.role, capability);
}

/** Kept for the call sites that read better this way. */
export function canManageTeam(profile: AdminProfile | null) {
  return allows(profile, "team");
}

export function canEditContent(profile: AdminProfile | null) {
  return allows(profile, "content");
}

/**
 * The signed-in user's profile, or null.
 *
 * Null covers two different situations the caller has to tell apart: nobody is
 * signed in, and somebody is signed in who was never invited. `signedIn` says
 * which, because the second needs an explanation rather than a login form.
 */
export async function loadProfile(): Promise<{
  signedIn: boolean;
  profile: AdminProfile | null;
  email: string | null;
}> {
  try {
    const { user } = await api<{ user: AdminProfile | null }>("/api/auth/me");
    /* The API answers 401 when nobody is signed in, so reaching here with a
       null user means a service-token call — not something the panel does. */
    if (!user) return { signedIn: false, profile: null, email: null };
    return { signedIn: true, profile: user, email: user.email };
  } catch (error) {
    if (isUnauthorized(error)) return { signedIn: false, profile: null, email: null };
    throw error;
  }
}

export async function signIn(email: string, password: string) {
  try {
    await api("/api/auth/login", { body: { email: email.trim(), password } });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      /* The API answers a wrong password and an unknown address identically,
         and in the same time. Repeating its message keeps that true here:
         anything more specific would undo the thing it is doing. */
      throw new Error("That email and password do not match.");
    }
    if (error instanceof ApiError && error.status === 403) {
      throw new Error(error.message);
    }
    throw error;
  }
}

export class EmailRateLimited extends Error {}

/** Where the link in the email lands. */
export const RESET_PATH = "/admin/reset";

/**
 * Email a reset link.
 *
 * Resolves the same way whether or not the address has an account. The API
 * answers identically for both, deliberately: a form that says "no such user"
 * is a way to find out who the admins are, one guess at a time.
 *
 * WHAT THROTTLING MEANS NOW
 *
 * It throws EmailRateLimited when the API says it declined to send, and the API
 * only says so to a caller who is already signed in as staff — the Team and
 * Access Requests screens. From the public sign-in form nothing comes back at
 * all, because "that address asked recently" would say the address exists.
 *
 * The limit itself changed shape with the move. Supabase capped auth mail per
 * PROJECT, thirty an hour across every address, which is why approving one new
 * admin could use up everybody else's password reset. This caps per address,
 * for a minute, so the only person a burst of presses slows down is the person
 * pressing.
 */
export async function requestPasswordReset(email: string) {
  const reply = await api<{ ok: true; sent?: boolean; throttled?: boolean; why?: string }>(
    "/api/auth/forgot",
    { body: { email: email.trim().toLowerCase() } },
  );

  /* Absent for a caller the API tells nothing, which is the public form. No
     answer is the right answer there. */
  if (reply.sent === undefined) return;

  if (reply.throttled) {
    throw new EmailRateLimited(
      reply.why ?? "A link was sent moments ago. Wait a minute and ask again.",
    );
  }
  if (!reply.sent) throw new Error(reply.why ?? "The email could not be sent.");
}

/**
 * Is this reset link still good?
 *
 * Asked on load, so the page can say a link has expired before somebody types
 * a new password into it twice. Supabase's flow did the same thing by turning
 * the token into a session up front; the token is ours now and nothing is spent
 * by looking.
 */
export async function checkResetToken(token: string) {
  try {
    const { valid } = await api<{ valid: boolean }>("/api/auth/reset/check", {
      body: { token },
    });
    return valid;
  } catch {
    /* The API being unreachable is not an expired link, but there is only one
       thing this page can do about either, and claiming the link is fine would
       send somebody through the form to find out otherwise. */
    return false;
  }
}

/**
 * Spend the link and set the password.
 *
 * Takes the token now. It used to take only a password, because the token had
 * already become a Supabase session by the time this was called and the client
 * carried it invisibly. Nothing is invisible here: the page reads the token out
 * of the URL and hands it over, and the API clears it in the same statement
 * that accepts it.
 *
 * Signs them in, as before — the page says "You are signed in with it already",
 * and the session cookie comes back on this response.
 */
export async function setNewPassword(token: string, password: string) {
  try {
    await api("/api/auth/reset", { body: { token, password } });
  } catch (error) {
    if (error instanceof ApiError) throw new Error(error.message);
    throw error;
  }
}

export async function signOut() {
  await api("/api/auth/logout", { method: "POST" });
}


/**
 * Create an account for someone, as a super admin.
 *
 * This was the create-admin Edge Function, reached by hand with fetch and the
 * caller's JWT, because making a user needed the service role key and a static
 * site has nowhere to keep one. The API is that server now, so this is an
 * ordinary call like every other.
 *
 * FunctionNotDeployed went with it. "The function is not deployed" was a real
 * state with a real fix — deploy it — and there is nothing left to deploy: the
 * endpoint ships with the API that answers every other request on this screen.
 * A failure here is a failure, and says so.
 */
export async function createAdmin(
  email: string,
  role: AdminRole,
): Promise<{
  email: string;
  role: AdminRole;
  password: string;
  /** The login was already there, with a role; this changed the role and
      nothing else, so the password below is not theirs. */
  existing?: boolean;
  /** True when the API already emailed the person — the panel must not send a
      second message on top. */
  invited?: boolean;
  /** True when that email carried the credentials rather than a reset link. */
  emailed?: boolean;
  /** Why it did not, when it did not. Empty otherwise. */
  mailError?: string;
}> {
  return api("/api/staff", {
    body: { email: email.trim().toLowerCase(), role },
  });
}
