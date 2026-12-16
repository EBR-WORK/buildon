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
/**
 * Still here, and only for the four things that need email.
 *
 * Signing in, signing out and reading the session now go through our API.
 * Password resets, setting a new password, inviting an admin and signing up
 * all send mail, and the mail path is the next piece of the migration — so
 * they keep using Supabase until it exists. Leaving them pointed at a server
 * that works beats pointing them at one that does not yet.
 */
import { supabase } from "./supabase";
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

/** Where the link in the email lands. Must be allow-listed in Supabase. */
export const RESET_PATH = "/admin/reset";

/**
 * Email a reset link.
 *
 * Resolves the same way whether or not the address has an account. Supabase
 * does not say either, and nor should this: a form that answers "no such user"
 * is a way to find out who the admins are, one guess at a time.
 *
 * The mail itself is sent by Supabase, through whatever SMTP the project has
 * configured. Nothing here touches a mail server — this site has no backend
 * to put one in.
 */
export async function requestPasswordReset(email: string) {
  if (!supabase) throw new Error("The database is not configured.");

  const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
    redirectTo: `${window.location.origin}${RESET_PATH}`,
  });

  /* Rate limiting is the one failure worth repeating back: the person is
     pressing the button again because nothing arrived, and "try later" is the
     only thing that explains the silence. Everything else stays quiet, for the
     reason above. */
  /* The project-wide cap on auth emails, 30 an hour by default. Worth saying
     out loud and distinguishing from a failure: nothing is wrong, the account
     is fine, and the same email sends on its own later. Raised under
     Authentication -> Rate Limits. */
  if (error && (error.status === 429 || /rate|limit|too many/i.test(error.message))) {
    throw new EmailRateLimited(
      "Supabase is rate-limiting auth emails (30 an hour by default). Wait, or raise it under Authentication → Rate Limits.",
    );
  }
}

/**
 * Set a new password for whoever the current session belongs to.
 *
 * Called from the reset page, where that session came from the emailed link.
 * It is also what a signed-in admin changing their own password would use.
 */
export async function setNewPassword(password: string) {
  if (!supabase) throw new Error("The database is not configured.");

  const { error } = await supabase.auth.updateUser({ password });

  if (!error) return;

  if (/session|jwt|expired|not authenticated/i.test(error.message)) {
    throw new Error(
      "That link has expired. Ask for a new one — reset links are good for one hour.",
    );
  }
  /* Supabase enforces the project's own minimum, which the form checks first;
     this catches a stricter policy set in the dashboard later. */
  throw new Error(error.message);
}

export async function signOut() {
  await api("/api/auth/logout", { method: "POST" });
}


/**
 * Create an account for someone, as a super admin.
 *
 * The work happens in the `create-admin` Edge Function, because making a user
 * needs the service role key and that key can never be in a browser. The
 * function re-checks the caller's role against the database rather than
 * trusting anything sent from here — this call being reachable is not what
 * authorises it.
 *
 * Throws NotDeployed when the function is not there, so the Team screen can
 * say what to do instead of showing a network error.
 */
export class FunctionNotDeployed extends Error {}

export async function createAdmin(
  email: string,
  role: AdminRole,
): Promise<{
  email: string;
  role: AdminRole;
  password: string;
  /** The login was already there; this gave it a role rather than making it. */
  existing?: boolean;
  /** True when create-admin already emailed the person — the panel must not
      send a second message on top. */
  invited?: boolean;
  /** True when that email carried the credentials rather than a reset link. */
  emailed?: boolean;
}> {
  if (!supabase) throw new Error("The database is not configured.");

  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData.session?.access_token;
  if (!token) throw new Error("Your session has expired. Sign in again.");

  const base = process.env.NEXT_PUBLIC_SUPABASE_URL;
  let response: Response;

  try {
    response = await fetch(`${base}/functions/v1/create-admin`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: email.trim().toLowerCase(), role }),
    });
  } catch {
    /* A network-level failure here is almost always the function not existing
       yet, since the project itself has just answered other requests. */
    throw new FunctionNotDeployed("The create-admin function is not deployed.");
  }

  if (response.status === 404) {
    throw new FunctionNotDeployed("The create-admin function is not deployed.");
  }

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(payload.error ?? `The account could not be created (${response.status}).`);
  }

  return payload as {
    email: string;
    role: AdminRole;
    password: string;
    existing?: boolean;
    invited?: boolean;
    emailed?: boolean;
  };
}

/**
 * Create your own account, from an invitation.
 *
 * Open sign-up is not a hole here, and closing it is not an option: creating a
 * user needs the service role key, so an invited teammate has no other way to
 * exist. What protects the panel is the allowlist — the trigger in
 * 0002_admins.sql grants a role only to an invited address, and anyone else
 * ends up signed in with no profile and no permission to write anything.
 *
 * Returns whether a session came back. It does not when the project still has
 * email confirmation switched on, and the caller has to say so rather than
 * dropping the person on a login form that will reject them.
 */
export async function signUp(
  email: string,
  password: string,
): Promise<{ needsConfirmation: boolean }> {
  if (!supabase) throw new Error("The database is not configured.");

  const { data, error } = await supabase.auth.signUp({
    email: email.trim().toLowerCase(),
    password,
  });

  if (error) {
    if (/already registered|already exists/i.test(error.message)) {
      throw new Error("An account already exists for that address. Sign in instead.");
    }
    if (/invalid/i.test(error.message) && /email/i.test(error.message)) {
      /* Supabase refuses addresses at domains that cannot receive mail, which
         includes example.com and anything that does not resolve. */
      throw new Error("Supabase will not accept that address. Use a real work email.");
    }
    throw new Error(error.message);
  }

  return { needsConfirmation: !data.session };
}
