/**
 * Accounts: making them, and getting back into them.
 *
 * What replaces the last piece of Supabase Auth, and the create-admin Edge
 * Function with it. Three things used to happen somewhere else:
 *
 *   a reset link   Supabase generated the token, stored it inside auth, and
 *                  mailed it from a dashboard template. None of that was
 *                  readable from here, and the template was the one piece of
 *                  wording in this project nobody had seen.
 *
 *   a new account  create-admin, because making a user needed the service role
 *                  key and a static site has nowhere to keep one. That reason
 *                  is gone: this API is a server, and the key it needs is the
 *                  database password it already has.
 *
 *   a sign-up      An invited person created their own login, and a trigger
 *                  granted the role if their address was on the allowlist.
 *                  That whole mechanism existed to work around the same
 *                  missing server. An account is simply made here now.
 *
 * WHAT A STRANGER CAN REACH
 *
 * Only `POST /api/auth/forgot` and the two reset endpoints, and they are the
 * only endpoints on this API that do anything for somebody with no session --
 * which they must, because the person has lost the way in. So each one is
 * written to say as little as possible: see the notes on each.
 */

import { randomUUID } from "node:crypto";

import {
  cookieHeader,
  hashPassword,
  hashToken,
  issue,
  randomToken,
  RESET_COOLDOWN_SECONDS,
  RESET_MINUTES,
} from "../lib/auth.js";
import { all, one, run, transaction } from "../lib/db.js";
import { HttpError, json, must } from "../lib/http.js";
import { composeCredentials, composeReset, sendMail } from "../lib/notify.js";
import { isSuperAdmin, ROLES } from "../lib/permissions.js";

/** The project's own floor, and what the reset page has always said. */
const MIN_PASSWORD = 6;

/** Enough of an address to be worth mailing. Not a specification. */
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * A password somebody will read off a screen and retype.
 *
 * Alphabet and length carried over from create-admin unchanged, including
 * what is missing from it: i, l, 1, O and 0, which are the characters that
 * turn a password read down a phone line into a support conversation.
 */
function generatePassword() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

export default {
  /* ------------------------------------------------------------- resets */

  /**
   * Email a reset link.
   *
   * Answers the same way whether or not the address has an account, because
   * this form is on the public sign-in page and an endpoint that says "no such
   * user" is a way to enumerate the company's staff one guess at a time. That
   * was Supabase's behaviour too, and it is worth keeping deliberately rather
   * than inheriting.
   *
   * It therefore does NOT answer 429 when the cooldown holds. A rate-limit
   * response for one address and a 200 for another would leak exactly what the
   * identical wording is protecting. Instead the detail is reported only to a
   * caller who is already signed in as staff -- the Team and Access Requests
   * screens, where the super admin just created the account and so already
   * knows the address exists, and where "the mail did not go" is the thing
   * they have to act on.
   */
  "POST /api/auth/forgot": async (request, response, { env, actor, input }) => {
    const email = String(input.email ?? "").trim().toLowerCase();

    /* Shown to staff only; a stranger gets `{ ok: true }` and nothing else,
       whatever happened. */
    const quiet = { ok: true };
    const detailed = (extra) => (actor ? { ok: true, ...extra } : quiet);

    if (!EMAIL.test(email)) {
      json(response, 200, detailed({ sent: false, why: "That is not an email address." }));
      return;
    }

    /* The profile, not the login. An account with no role cannot sign in --
       the login refuses it -- so a reset link for one would lead to a password
       that opens nothing. */
    const account = await one(
      "select u.id, u.reset_sent_at, p.id as profile " +
        "from users u left join profiles p on p.id = u.id where u.email = ?",
      [email],
      env,
    );

    if (!account?.profile) {
      json(response, 200, detailed({ sent: false, why: "No account with that address." }));
      return;
    }

    /* Measured in the database rather than in Node, so that two app processes
       -- or a restart -- cannot each allow one. */
    const recent = await one(
      "select 1 as held from users where id = ? and reset_sent_at is not null " +
        "and reset_sent_at > utc_timestamp(6) - interval ? second",
      [account.id, RESET_COOLDOWN_SECONDS],
      env,
    );

    if (recent) {
      json(
        response,
        200,
        detailed({
          sent: false,
          throttled: true,
          why: `A link was already sent in the last ${RESET_COOLDOWN_SECONDS} seconds.`,
        }),
      );
      return;
    }

    const token = randomToken();

    /* Written before the mail goes out, and only one row can hold a token at a
       time: asking twice invalidates the first link. That is the safer order.
       Mailing first and storing after would leave a window in which a link is
       in somebody's inbox and not in the database, and the person pressing it
       is told it has expired. */
    await run(
      "update users set reset_token = ?, reset_sent_at = utc_timestamp(6), " +
        "reset_expires = utc_timestamp(6) + interval ? minute where id = ?",
      [hashToken(token), RESET_MINUTES, account.id],
      env,
    );

    const mail = composeReset(token, RESET_MINUTES, env);
    const sent = await sendMail(email, mail.subject, mail.text, undefined, env);

    /* Awaited, not handed to later(): whether the mail went is the answer to
       this request. A super admin reads it to decide whether to pass the
       password on by hand, and a failure that arrived after the response would
       be a failure nobody is told about. */
    json(
      response,
      200,
      detailed({
        sent,
        why: sent
          ? ""
          : env.MAIL_WEBAPP_URL
            ? "The mail web app refused it; see the API log."
            : "MAIL_WEBAPP_URL is not set on the API, so no mail can be sent.",
      }),
    );
  },

  /**
   * Is this link still good?
   *
   * So the reset page can say "that link has expired" before asking somebody to
   * type a new password twice, which is what Supabase's own flow did -- it
   * verified the token on load and showed the form only if it held.
   *
   * POST rather than GET with a query, so the token does not land in an access
   * log for a request that does not spend it. Checking does not consume it: a
   * mail scanner that opens the link runs no JavaScript and so never reaches
   * here, and the real click is the one that sets a password.
   */
  "POST /api/auth/reset/check": async (request, response, { env, input }) => {
    const token = String(input.token ?? "");
    if (!token) {
      json(response, 200, { valid: false });
      return;
    }

    const row = await one(
      "select id from users where reset_token = ? and reset_expires > utc_timestamp(6)",
      [hashToken(token)],
      env,
    );

    json(response, 200, { valid: Boolean(row) });
  },

  /**
   * Spend the link and set the password.
   *
   * The token is cleared in the same statement that accepts it, by matching on
   * it in the WHERE -- so two presses of the button race against each other in
   * the database and exactly one wins. Checking first and updating after would
   * let both through, and the second would quietly overwrite the first
   * person's password.
   *
   * Signs them in, because the page they are on says so: "You are signed in
   * with it already." Supabase's recovery session did that, and the sentence
   * has been true for months.
   */
  "POST /api/auth/reset": async (request, response, { env, input }) => {
    const token = String(input.token ?? "");
    const password = String(input.password ?? "");

    if (password.length < MIN_PASSWORD) {
      throw new HttpError(400, `Use at least ${MIN_PASSWORD} characters.`);
    }
    if (!token) {
      throw new HttpError(400, "That link has expired. Ask for a new one.");
    }

    const hashed = await hashPassword(password);

    const id = await transaction(async (connection) => {
      const [[row]] = await connection.query(
        "select id from users where reset_token = ? and reset_expires > utc_timestamp(6) for update",
        [hashToken(token)],
      );
      if (!row) return null;

      await connection.query(
        "update users set encrypted_password = ?, reset_token = null, " +
          "reset_expires = null where id = ?",
        [hashed, row.id],
      );
      return row.id;
    }, env);

    if (!id) {
      /* One sentence for expired, already used, and never real. They are the
         same to the person reading it -- ask for another -- and telling them
         apart would say whether a token ever existed. */
      throw new HttpError(
        400,
        "That link has expired. Ask for a new one — reset links are good for one hour.",
      );
    }

    /* Hostinger terminates TLS in front of the app, so Secure is right even
       though the app itself speaks HTTP. Only a local run is not. */
    const secure = env.NODE_ENV !== "development";

    json(
      response,
      200,
      { ok: true },
      { "Set-Cookie": cookieHeader(issue(id, env.SIGNING_SECRET), { secure }) },
    );
  },

  /* ------------------------------------------------------------- people */

  /**
   * Make an account for somebody.
   *
   * The create-admin Edge Function, moved here, with its decisions kept rather
   * than revisited -- they were each paid for once:
   *
   *   A role this does not recognise is REFUSED, not defaulted. The function
   *   shipped with `role === "super_admin" ? "super_admin" : "admin"` from when
   *   there were two roles, which silently gave full admin rights to anybody
   *   picked as a content editor, and reported the role that was asked for.
   *
   *   An address that already has a login is not an error. Somebody who asked
   *   for access before being approved already exists, and the super admin
   *   pressing Approve means "give this person access", not "make a row".
   *
   *   An existing login with NO role gets the generated password and is told
   *   it; one that already has a role keeps the password it has, because
   *   changing it would sign a working admin out of what they are in the
   *   middle of.
   *
   * What is NOT kept is the rollback. The function made the login and the
   * profile in two calls to two systems and deleted the first if the second
   * failed; here they are two statements in one transaction, which is the same
   * intent without the compensating write that can itself fail.
   */
  "POST /api/staff": async (request, response, { env, actor, input }) => {
    must(isSuperAdmin(actor), "Only a super admin can create accounts.");

    const email = String(input.email ?? "").trim().toLowerCase();
    const role = String(input.role ?? "");

    if (!ROLES.includes(role)) {
      throw new HttpError(400, `Unknown role "${role}". Expected one of: ${ROLES.join(", ")}.`);
    }
    if (!EMAIL.test(email)) throw new HttpError(400, "That is not a valid email address.");

    /* A password may be supplied, but generated is the normal path: stronger
       than what gets typed into a form, and never reused. */
    const supplied = typeof input.password === "string" && input.password.length >= 10;
    const password = supplied ? input.password : generatePassword();
    const hashed = await hashPassword(password);

    const outcome = await transaction(async (connection) => {
      const [[found]] = await connection.query(
        "select u.id, p.id as profile from users u left join profiles p on p.id = u.id " +
          "where u.email = ? for update",
        [email],
      );

      if (!found) {
        const id = randomUUID();
        await connection.query(
          "insert into users (id, email, encrypted_password) values (?, ?, ?)",
          [id, email, hashed],
        );
        await connection.query(
          "insert into profiles (id, email, role, created_by) values (?, ?, ?, ?)",
          [id, email, role, actor.id],
        );
        return { id, existing: false, adopted: false };
      }

      /* No role means nothing to protect: this login has never had access, so
         it is given the generated password like any new account. With a role,
         the password is left exactly as it is. */
      const adopted = !found.profile;
      if (adopted) {
        await connection.query("update users set encrypted_password = ? where id = ?", [
          hashed,
          found.id,
        ]);
      }

      await connection.query(
        "insert into profiles (id, email, role, created_by) values (?, ?, ?, ?) " +
          "on duplicate key update role = values(role), email = values(email)",
        [found.id, email, role, actor.id],
      );

      return { id: found.id, existing: true, adopted };
    }, env);

    /* An invite row for this address has served its purpose, whatever it was
       waiting for. Left behind it would sit on the Team screen as a pending
       invitation for somebody who is already on the list above it. */
    await run("delete from admin_invites where email = ?", [email], env);

    /* Sent for a new account, and for an unroled login that has just been
       given the password above. Not sent to a working admin, whose password
       this did not touch -- "your password is ..." would be untrue, and the
       panel sends them a reset link instead. */
    const tell = !outcome.existing || outcome.adopted;
    const mail = tell ? composeCredentials(email, password, role, env) : null;
    const emailed = mail ? await sendMail(email, mail.subject, mail.text, undefined, env) : false;

    json(response, 200, {
      email,
      role,
      password,
      generated: !supplied,
      /* "Was a working admin already". An unroled login that was adopted
         reports as new, because that is what happened from the panel's side:
         somebody with no access now has it, with a password just sent. */
      existing: outcome.existing && !outcome.adopted,
      /* Whether an email has ALREADY gone, so the panel does not send a second
         one on top, and which kind it was. */
      invited: emailed,
      emailed,
      mailError:
        !tell || emailed
          ? ""
          : env.MAIL_WEBAPP_URL
            ? "The mail web app refused it; see the API log."
            : "MAIL_WEBAPP_URL is not set on the API, so no mail was sent.",
    });
  },

  /* ------------------------------------------------------------ invites */

  /**
   * The allowlist, and taking somebody off it.
   *
   * Nothing writes to `admin_invites` any more: it existed so that a trigger
   * could grant a role to a self-signed-up address, and accounts are made
   * outright now. The rows that are left are real promises somebody made, so
   * the Team screen still lists them and can still cancel them -- and creating
   * an account for an invited address clears its row, above.
   */
  "GET /api/invites": async (request, response, { env, actor }) => {
    must(isSuperAdmin(actor), "Only a super admin can see the team.");
    const invites = await all(
      "select email, role, created_at from admin_invites where accepted_at is null order by email",
      [],
      env,
    );
    json(response, 200, { invites });
  },

  "DELETE /api/invites/:email": async (request, response, { env, actor }) => {
    must(isSuperAdmin(actor), "Only a super admin can change the team.");
    /* Idempotent: cancelling an invite that is already gone is what the person
       wanted, and a 404 would only be a reason to reload and try again. */
    await run(
      "delete from admin_invites where email = ?",
      [String(request.params.email).trim().toLowerCase()],
      env,
    );
    json(response, 200, { ok: true });
  },
};
