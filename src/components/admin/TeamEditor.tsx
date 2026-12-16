"use client";

import Link from "next/link";

import { useCallback, useEffect, useState } from "react";
import {
  canManageTeam,
  createAdmin,
  describeRole,
  EmailRateLimited,
  requestPasswordReset,
  type AdminRole,
} from "@/lib/cms/auth";
import { ASSIGNABLE_ROLES, ROLES } from "@/lib/cms/roles";
import {
  cancelInvite as cancelInviteFor,
  loadTeam,
  removePerson,
  setRole,
  type Invite,
  type Person,
} from "@/lib/cms/team";
import { PlusIcon, TrashIcon } from "@/components/icons";
import { useAdmin } from "./AuthGate";
import AccessRequests from "./AccessRequests";
import PublishSetting from "./PublishSetting";
import { useToast } from "./Toast";

/**
 * Who may edit the site.
 *
 * Only a super admin can reach anything here, and that is enforced in Postgres
 * — the policies in 0002_admins.sql gate every table this screen touches. The
 * check below decides what to render, not what is permitted.
 *
 * Adding somebody used to be an invitation rather than an account, because
 * creating a user needed the secret key and a browser cannot hold one: the
 * super admin put an address on an allowlist and a trigger granted the role if
 * somebody later signed up with it. The account is simply made now, by the
 * API, and the invitations that remain are the ones that were outstanding when
 * that changed — listed and cancellable, never added to.
 */

export default function TeamEditor() {
  const { profile } = useAdmin();
  const { confirm, notify } = useToast();

  const [people, setPeople] = useState<Person[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [newEmail, setNewEmail] = useState("");
  const [newRole, setNewRole] = useState<AdminRole>("content_editor");
  const [busy, setBusy] = useState(false);
  /* Shown once, in the panel, and never stored: the Edge Function returns it
     and nothing else ever can. Dismissing it is deliberate, so it cannot be
     scrolled past by accident. */
  /* `emailed` is the normal case: the person is sent a link and chooses their
     own password. The password is only carried here for when that mail could
     not be sent, which is the one time anybody should be reading one out. */
  const [created, setCreated] = useState<
    {
      email: string;
      password: string;
      emailed: boolean;
      limited: boolean;
      /* True when the address already had a login. A different thing
         happened, so the screen has to say a different thing: no account was
         made, and the password they already use still works. */
      existing: boolean;
      role: AdminRole;
    } | null
  >(null);
  /* Set when the Edge Function is missing, so the screen can explain rather
     than repeat a failure the super admin cannot act on. */

  /* Fetching and applying are separate so the effect below never calls a state
     setter synchronously, and so an unmount mid-flight cannot write to a gone
     component. */
  const fetchTeam = useCallback(() => loadTeam(), []);

  const apply = useCallback((result: Awaited<ReturnType<typeof fetchTeam>>) => {
    setPeople(result.people);
    setInvites(result.invites);
    setError(result.error);
    setLoading(false);
  }, []);

  const load = useCallback(() => fetchTeam().then(apply), [fetchTeam, apply]);

  useEffect(() => {
    let alive = true;
    fetchTeam().then((result) => {
      if (alive) apply(result);
    });
    return () => {
      alive = false;
    };
  }, [fetchTeam, apply]);

  /* An ordinary admin reaching this URL is not doing anything wrong — the rail
     does not offer the link, so they typed it, followed a bookmark, or were
     sent one. Saying no without a way onward leaves them on a blank screen, so
     the pages they can edit are listed right here. */
  if (!canManageTeam(profile)) {
    return (
      <div className="p-6 sm:p-10">
        <div className="max-w-xl rounded-2xl border border-line bg-white p-6 sm:p-8">
          <h1 className="font-display text-xl leading-snug font-semibold text-ink-900">
            Only a super admin can manage the team
          </h1>
          <p className="mt-2 text-[15px] leading-relaxed text-ink-500">
            You can edit every page on the site &mdash; words, images, videos and
            links. Deciding who else may is kept to super admins.
          </p>

          <p className="mt-6 mb-3 text-sm font-semibold text-ink-900">
            Carry on where you were going:
          </p>
          <ul className="flex flex-wrap gap-2">
            {[
              ["/admin/home", "Home"],
              ["/admin/products", "Products"],
              ["/admin/projects", "Projects"],
              ["/admin/blog", "Blog"],
              ["/admin/faq", "FAQs"],
              ["/admin/career", "Careers"],
            ].map(([href, label]) => (
              <li key={href}>
                <Link
                  href={href}
                  className="inline-block rounded-full border border-line bg-white px-4 py-2 text-sm font-semibold text-ink-900 transition hover:border-brand-200 hover:text-brand-500"
                >
                  {label}
                </Link>
              </li>
            ))}
          </ul>

          <p className="mt-6 border-t border-line pt-4 text-sm leading-relaxed text-ink-500">
            Need someone added or removed? Ask a super admin.
          </p>
        </div>
      </div>
    );
  }

  /**
   * Make the account outright.
   *
   * The password comes back once, from the API, and is shown until dismissed.
   * Nothing stores it — not this component, and not the database, which holds
   * only a bcrypt hash of it — so a super admin who navigates away has to
   * issue a new one.
   */
  async function create(event: React.FormEvent) {
    event.preventDefault();
    const email = newEmail.trim().toLowerCase();
    if (!email) return;

    setBusy(true);
    try {
      const result = await createAdmin(email, newRole);

      /* The API emails the credentials itself when it makes an account, or
         adopts a login that had no role. Only an address that was ALREADY a
         working admin needs a reset link from here — for that one its password
         was deliberately left alone, so there is nothing to tell them. */
      let emailed = Boolean(result.emailed);
      let limited = false;
      if (!result.invited) {
        try {
          await requestPasswordReset(result.email);
        } catch (e) {
          emailed = false;
          limited = e instanceof EmailRateLimited;
        }
      }

      setCreated({
        email: result.email,
        password: result.password,
        emailed,
        limited,
        existing: Boolean(result.existing),
        role: result.role,
      });
      setNewEmail("");
      setNewRole("content_editor");
      await load();
    } catch (error) {
      notify("Could not create the account", (error as Error).message, "danger");
    } finally {
      setBusy(false);
    }
  }

  /* The pre-authorise helper lived here. See the note by the button it used
     to sit behind, and 0011_access_requests.sql for what replaced it. */

  async function changeRole(person: Person, role: AdminRole) {
    try {
      await setRole(person.id, role);
    } catch (error) {
      /* The API refuses to demote the last super admin and says so in the
         message — worth surfacing verbatim rather than flattening. It was a
         trigger that said it before; the sentence is the same either way. */
      notify("Could not change the role", (error as Error).message, "danger");
      return;
    }

    await load();
    notify("Role changed", `${person.email} is now a ${describeRole(role).toLowerCase()}.`);
  }

  async function remove(person: Person) {
    const self = person.id === profile?.id;
    const ok = await confirm({
      title: `Remove ${person.email}?`,
      /* The second sentence changed because the behaviour did. The Supabase
         path deleted the role and left the login, and said so — "delete it in
         Supabase if it should not" — which almost nobody did. The API removes
         both, so the warning is now about what actually happens. */
      body: self
        ? "This is your own account. You will lose access to this panel immediately."
        : "They lose access at once, and their login is deleted with it. To give it back you would create the account again.",
      confirmLabel: "Remove",
    });
    if (!ok) return;

    try {
      await removePerson(person.id);
    } catch (error) {
      notify("Could not remove", (error as Error).message, "danger");
      return;
    }

    await load();
    notify("Removed", `${person.email} can no longer edit the site.`);
  }

  async function cancelInvite(email: string) {
    const ok = await confirm({
      title: `Cancel the invite for ${email}?`,
      body: "An account created for that address later would have no access.",
      confirmLabel: "Cancel invite",
    });
    if (!ok) return;

    await cancelInviteFor(email);
    await load();
    notify("Invite cancelled", `${email} is no longer on the allowlist.`);
  }

  const superAdmins = people.filter((person) => person.role === "super_admin").length;

  return (
    <div className="pb-16">
      <header className="border-b border-line bg-white px-6 py-6 sm:px-10 sm:py-8">
        <h1 className="font-display text-[clamp(1.6rem,2.2vw+0.65rem,2.2rem)] leading-[1.15] font-semibold">
          Team
        </h1>
        <p className="mt-2 max-w-2xl text-[15px] leading-relaxed text-ink-500">
          Who may edit the site, and who may decide that.
        </p>
      </header>

      <div className="space-y-8 p-6 sm:p-10">
        {error && (
          <p className="rounded-xl border border-signal-200 bg-signal-50 px-4 py-3 text-sm text-signal-500">
            {error}
          </p>
        )}

        {/* ------------------------------------------------------ add someone */}
        <section className="rounded-2xl border border-line bg-white p-6 sm:p-8">
          <h2 className="font-display text-xl leading-snug font-semibold sm:text-2xl">
            Add someone
          </h2>
          <p className="mt-1.5 max-w-2xl text-[15px] leading-relaxed text-ink-500">
            <strong className="font-semibold text-ink-900">Create account</strong> makes
            the login and gives you a password to hand over.{" "}
            <strong className="font-semibold text-ink-900">Invite</strong> only
            pre-authorises the address &mdash; the role is applied whenever the account
            is made. Either way{" "}
            <strong className="font-semibold text-ink-900">no email is sent</strong>, so
            tell them yourself.
          </p>

          <form onSubmit={create} className="mt-5 flex flex-wrap items-end gap-3">
            <label className="min-w-0 flex-1">
              <span className="mb-1.5 block text-sm font-semibold text-ink-900">Email</span>
              <input
                type="email"
                required
                value={newEmail}
                onChange={(event) => setNewEmail(event.target.value)}
                placeholder="name@buildon.in"
                className="w-full rounded-xl border border-line bg-white px-4 py-3 text-[15px] outline-none transition focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20"
              />
            </label>

            <label>
              <span className="mb-1.5 block text-sm font-semibold text-ink-900">Role</span>
              <select
                value={newRole}
                onChange={(event) => setNewRole(event.target.value as AdminRole)}
                className="select-chevron cursor-pointer rounded-xl border border-line bg-white py-3 pl-4 pr-10 text-[15px] outline-none transition focus:border-brand-500"
              >
                {/* From ROLES, so a role added there appears here without an
                    edit. `admin` is deliberately absent: it is the original
                    role, kept so existing rows stay valid, and offering it
                    again would keep creating accounts under a name that means
                    the same as content_editor. */}
                {ASSIGNABLE_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {ROLES[role].label} &mdash; {ROLES[role].summary}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="submit"
              disabled={busy}
              className="inline-flex cursor-pointer items-center gap-2 rounded-full bg-brand-500 px-5 py-3 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <PlusIcon className="size-4" />
              {busy ? "Working…" : "Create account"}
            </button>

            {/* "Pre-authorise only" was here. It wrote an address into a
                list and waited for that person to sign themselves up — through
                a route the login screen does not have, so nothing could ever
                consume it. People ask for access from the login screen now,
                and the requests appear above. */}
          </form>

          {created && (
            <div
              className={`mt-5 rounded-2xl border p-5 ${
                created.existing
                  ? "border-signal-200 bg-signal-50"
                  : "border-brand-200 bg-brand-50"
              }`}
            >
              {/* An address that already had a login is not a failure, and not
                  the same success either. Saying "account created" would be a
                  lie, and saying "could not create" would send a super admin
                  looking for a problem that is not there — the person now has
                  the role they were given. So it is its own message, in its own
                  colour, stating exactly what changed and what did not. */}
              {created.existing ? (
                <>
                  <p className="text-[15px] font-semibold text-ink-900">
                    {created.email} already had a login — no new account was made.
                  </p>
                  <p className="mt-1 text-sm leading-relaxed text-ink-500">
                    Their role is now <strong>{describeRole(created.role)}</strong>.
                    The password they already use still works
                    {created.emailed
                      ? ", and a link to choose a new one has been sent."
                      : created.limited
                        ? ". A reset link could not be sent — Supabase is rate-limiting auth emails. They can ask for one from the sign-in screen."
                        : ". No reset link was sent; they can ask for one from the sign-in screen."}
                  </p>
                  <button
                    type="button"
                    onClick={() => setCreated(null)}
                    className="mt-4 cursor-pointer rounded-full border border-line bg-white px-4 py-1.5 text-sm font-medium text-ink-900 transition hover:bg-surface"
                  >
                    Done
                  </button>
                </>
              ) : created.emailed ? (
                <>
                  <p className="text-[15px] font-semibold text-ink-900">
                    {created.email} has been emailed their sign-in details.
                  </p>
                  <p className="mt-1 text-sm leading-relaxed text-ink-500">
                    Nothing to pass on — the message has their username, password and
                    role, and tells them to change the password once they are in.
                  </p>
                  <button
                    type="button"
                    onClick={() => setCreated(null)}
                    className="mt-3 cursor-pointer rounded-full border border-line bg-white px-4 py-2 text-sm font-semibold text-ink-900 transition hover:border-brand-200 hover:text-brand-500"
                  >
                    Done
                  </button>
                </>
              ) : (
                /* Only when the mail did not go. Shown once and stored nowhere:
                   this is the only moment the password is readable. */
                <>
                  <p className="text-[15px] font-semibold text-ink-900">
                    {created.limited
                      ? "The account exists. The email is rate-limited."
                      : "The account exists, but the email could not be sent."}
                  </p>
                  <p className="mt-1 text-sm leading-relaxed text-ink-500">
                    {created.limited
                      ? "Supabase sends 30 auth emails an hour by default and that is used up. Give them this password, or have them press “Forgot your password?” later."
                      : "Give " + created.email + " this password instead."}{" "}
                    It is shown once and stored nowhere &mdash; if it is lost, they can
                    reset it from the sign-in screen.
                  </p>

                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <code className="rounded-lg border border-line bg-white px-4 py-2.5 font-mono text-[15px] tracking-wide text-ink-900 select-all">
                      {created.password}
                    </code>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard
                          ?.writeText(created.password)
                          .then(() => notify("Copied", "The password is on your clipboard."))
                          .catch(() =>
                            notify("Could not copy", "Select it and copy by hand.", "danger"),
                          );
                      }}
                      className="cursor-pointer rounded-full border border-line bg-white px-4 py-2 text-sm font-semibold text-ink-900 transition hover:border-brand-500 hover:text-brand-500"
                    >
                      Copy
                    </button>
                    <button
                      type="button"
                      onClick={() => setCreated(null)}
                      className="cursor-pointer px-2 text-sm font-semibold text-ink-500 transition hover:text-ink-900"
                    >
                      Done
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* The "accounts cannot be created yet" notice stood here, with the
              command to deploy the Edge Function that made them. There is
              nothing left to deploy: the endpoint ships with the API that
              answers everything else on this screen, so the state it described
              can no longer happen. A failure now is an ordinary failure and
              arrives as a toast with the reason in it. */}
        </section>

        {/* -------------------------------------------------------- people */}
        <section className="rounded-2xl border border-line bg-white p-6 sm:p-8">
          <header className="mb-5 border-b border-line pb-4">
            <h2 className="font-display text-xl leading-snug font-semibold sm:text-2xl">
              Admins
            </h2>
            <p className="mt-1.5 text-[15px] text-ink-500">
              {people.length} {people.length === 1 ? "person" : "people"}
              {superAdmins === 1 && ", one super admin — the last one cannot be removed"}
            </p>
          </header>

          {loading ? (
            <p className="text-[15px] text-ink-500">Loading…</p>
          ) : (
            <ul className="divide-y divide-line">
              {people.map((person) => (
                <li
                  key={person.id}
                  className="flex flex-wrap items-center justify-between gap-4 py-4 first:pt-0"
                >
                  <div className="min-w-0">
                    <p className="truncate font-display text-[15px] font-semibold text-ink-900">
                      {person.email}
                      {person.id === profile?.id && (
                        <span className="ml-2 rounded-full bg-surface px-2 py-0.5 text-xs font-medium text-ink-500">
                          you
                        </span>
                      )}
                    </p>
                    <p className="text-sm text-ink-500">
                      Since {person.created_at.slice(0, 10)}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <select
                      value={person.role}
                      onChange={(event) =>
                        void changeRole(person, event.target.value as AdminRole)
                      }
                      aria-label={`Role for ${person.email}`}
                      className="cursor-pointer rounded-xl border border-line bg-white px-3 py-2 text-sm outline-none transition focus:border-brand-500"
                    >
                      {/* Labels only here: the row is narrow, and the summary
                          belongs where someone is choosing a role rather than
                          reading one back. A person already on `admin` keeps
                          it as an option so the select can show their current
                          value — a select whose value is not among its
                          options renders blank. */}
                      {(person.role === "admin"
                        ? ([...ASSIGNABLE_ROLES, "admin"] as AdminRole[])
                        : ASSIGNABLE_ROLES
                      ).map((role) => (
                        <option key={role} value={role}>
                          {ROLES[role].label}
                        </option>
                      ))}
                    </select>

                    <button
                      type="button"
                      onClick={() => void remove(person)}
                      aria-label={`Remove ${person.email}`}
                      title={`Remove ${person.email}`}
                      className="grid size-9 cursor-pointer place-items-center rounded-lg text-ink-400 transition hover:bg-signal-50 hover:text-signal-500"
                    >
                      <TrashIcon className="size-4" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Waiting to be answered, so it goes above the form rather than
            below the list: somebody opening this screen is usually opening it
            because of one of these. */}
        <AccessRequests onApproved={() => void load()} />

        {/* ------------------------------------------------------ invites */}
        {invites.length > 0 && (
          <section className="rounded-2xl border border-line bg-white p-6 sm:p-8">
            <header className="mb-5 border-b border-line pb-4">
              <h2 className="font-display text-xl leading-snug font-semibold sm:text-2xl">
                Invited, not yet signed up
              </h2>
              <p className="mt-1.5 text-[15px] text-ink-500">
                {invites.length} waiting. They have no access until they create the account.
              </p>
            </header>

            <ul className="divide-y divide-line">
              {invites.map((invite) => (
                <li
                  key={invite.email}
                  className="flex flex-wrap items-center justify-between gap-4 py-4 first:pt-0"
                >
                  <div className="min-w-0">
                    <p className="truncate text-[15px] font-medium text-ink-900">
                      {invite.email}
                    </p>
                    <p className="text-sm text-ink-500">{describeRole(invite.role)}</p>
                  </div>

                  <button
                    type="button"
                    onClick={() => void cancelInvite(invite.email)}
                    className="cursor-pointer text-sm font-semibold text-ink-500 transition hover:text-signal-500"
                  >
                    Cancel
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Same screen because it is the same audience: this is the only one
            super admins see, and where Publish points is a super admin's
            decision like every other on it. */}
        <PublishSetting />
      </div>
    </div>
  );
}
