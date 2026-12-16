/**
 * Telling people things: Odoo, and the three emails.
 *
 * Replaces the enquiry-email edge function, which ran on a database webhook.
 * The behaviour is copied rather than redesigned — including the parts that
 * look like omissions and are not:
 *
 *   an enquiry      -> Odoo only. It is NOT emailed, and has not been for a
 *                      while: it already appears on the Leads screen and in
 *                      the sales team's CRM, and a third copy in an inbox is
 *                      one more place to miss one.
 *   an application  -> emailed to MAIL_TO, and only while that is set.
 *                      Unset it and applications are silent — the panel is
 *                      then the only place a CV appears. That is a decision
 *                      somebody made, reversible by setting the value again.
 *   an assignment   -> emailed to the member of staff, not to the office.
 *   a task          -> the same.
 *
 * WHAT CHANGED, AND WHY IT HAD TO
 *
 * The webhook ran AFTER the row was written and separately from it, so a slow
 * Odoo never made a visitor wait and a failure lost a notification rather than
 * a lead. There is no webhook here, so `later()` keeps that shape: the caller
 * answers the browser first and this runs after.
 *
 * Supabase retried a failed webhook. Nothing retries here, so mail does its
 * own — three attempts, widening. Odoo deliberately does NOT: the function's
 * own note says a retry would put the same lead in the pipeline twice.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/* ------------------------------------------------------------- CV links */

/**
 * How long the CV link in an email keeps working.
 *
 * Thirty days, as the signed Storage URL had: long enough to cover a hiring
 * round, short enough that an old forwarded email stops being a way in.
 */
export const CV_LINK_DAYS = 30;

/**
 * A link that opens a CV without signing in.
 *
 * Supabase Storage made one of these and it went in the email; there is no
 * such thing here, so it is built. The token is the application id and an
 * expiry, signed with SIGNING_SECRET — the same secret the session cookie
 * uses, so revoking every session revokes every outstanding CV link too,
 * which is the right thing for a credential in an inbox.
 *
 * It is a credential in a sentence: whoever holds the email can open the
 * file. That was true of the signed URL as well, and is why both expire.
 */
export function signCvLink(id, env, now = Date.now()) {
  const expires = now + CV_LINK_DAYS * 24 * 60 * 60 * 1000;
  const payload = `${id}.${expires}`;
  const signature = createHmac("sha256", env.SIGNING_SECRET).update(payload).digest("base64url");
  const base = (env.PANEL_URL || "https://buildon.co.in").replace(/\/$/, "");
  return `${base}/api/applications/${id}/cv?t=${expires}&s=${signature}`;
}

/** Does this token open this application's CV? */
export function checkCvLink(id, expires, signature, env, now = Date.now()) {
  if (!signature || !expires) return false;
  if (Number(expires) <= now) return false;

  const expected = createHmac("sha256", env.SIGNING_SECRET)
    .update(`${id}.${expires}`)
    .digest("base64url");

  const a = Buffer.from(String(signature));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ----------------------------------------------------------------- odoo */

/**
 * Hand the enquiry to Odoo, so it appears in the sales team's CRM.
 *
 * Never called from a browser. The URL is a credential: anyone holding it can
 * create records in the CRM.
 *
 * Cannot fail anything. The enquiry is already stored by the time this runs,
 * so an Odoo outage must not become a retry — and a retry is exactly what
 * would put the same lead in the pipeline twice, because nothing on the Odoo
 * side deduplicates. A failed push is logged and the lead is in the panel.
 */
export async function pushToOdoo(row, env) {
  const url = env.ODOO_WEBHOOK_URL;
  /* Said out loud, as the mail path says it. A silent skip and a successful
     push look identical in a log, and the difference is whether the sales
     team ever hears about this lead. */
  if (!url) {
    console.log(`odoo disabled (no ODOO_WEBHOOK_URL) - enquiry ${row.id} is in the panel only`);
    return;
  }

  /* Flat, with names that read the same in Odoo's automation rule as they do
     here. The rule maps these onto crm.lead, and keeping the shape obvious is
     what makes that mapping something a person can check. */
  const payload = {
    name: row.name,
    email: row.email,
    phone: row.phone,
    message: row.message,
    company: row.company ?? "",
    enquiry_type: row.enquiry_type ?? "",
    product: row.product ?? "",
    quantity: row.quantity ?? "",
    city: row.city ?? "",
    country: row.country ?? "",
    source: row.source ?? "website",
    page: row.page ?? "",
    /* Ours, so a duplicate push can be recognised rather than guessed at. */
    reference: `buildon-enquiry-${row.id}`,
    submitted_at: row.created_at,
  };

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      /* Odoo Online can be slow to wake. Long enough to be fair, short enough
         that this never holds anything open. */
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      console.error(
        `odoo push failed for enquiry ${row.id}: ${response.status} ${(await response.text()).slice(0, 200)}`,
      );
      return;
    }
    console.log(`odoo push ok for enquiry ${row.id}`);
  } catch (error) {
    console.error(`odoo push failed for enquiry ${row.id}:`, error);
  }
}

/* ----------------------------------------------------------------- mail */

/**
 * ASCII, and nothing else.
 *
 * A subject or body that needs decoding is one that sometimes arrives as
 * gibberish. Newlines survive — they are below 0x20 and were once stripped
 * with everything else, which ran a message's lines together: "Quantity: 33
 * tons" and "this is testing" arrived as "33 tonsthis is testing". A carriage
 * return folds into the newline so a pasted Windows line ending does not open
 * a blank line of its own.
 */
export const ascii = (value) =>
  String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[—–]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/·/g, "|")
    .replace(/…/g, "...")
    .replace(/[^\x20-\x7E\n]/g, "")
    .trim();

/**
 * Send through the Google Apps Script web app.
 *
 * It runs inside Buildon's own Workspace and sends from a buildon.co.in
 * address. SMTP sent as whichever mailbox owned the app password — a personal
 * Gmail account — which is the wrong name on the envelope and the wrong
 * account to depend on when that person's password changes.
 *
 * The URL is the credential: a web app deployed as "anyone" will send mail for
 * whoever posts to it, so the shared secret is what stops the URL alone being
 * enough.
 */
async function sendOnce(to, subject, text, replyTo, env) {
  const url = env.MAIL_WEBAPP_URL;
  if (!url) throw new Error("MAIL_WEBAPP_URL is not set.");

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    /* The shape the deployed script already reads — `text`, not `body`. */
    body: JSON.stringify({
      secret: env.MAIL_WEBAPP_SECRET ?? "",
      to,
      subject,
      text,
      replyTo: replyTo ?? "",
    }),
    /* Apps Script answers with a 302 to googleusercontent.com and the real
       reply is behind it. Said explicitly because a redirect that is not
       followed looks exactly like a silent success. */
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });

  const body = (await response.text()).slice(0, 300);

  /* Apps Script answers 200 to almost everything, including its own crash
     page, so the status alone proves nothing. The script replies {"ok":true}
     and that is what is checked. */
  if (!response.ok || !body.includes('"ok":true')) {
    throw new Error(`mail web app refused: ${response.status} ${body}`);
  }
}

/**
 * Send, with three attempts.
 *
 * Supabase retried a failed webhook for us; nothing does here. Sending twice
 * is a duplicate email, which is a nuisance — not sending at all is a lead
 * nobody is told about. The first is the better failure.
 */
export async function sendMail(to, subject, text, replyTo, env) {
  /* No endpoint is a setting, not a failure. Retrying it three times waits
     six seconds to reach the same answer, and reads in the log as though
     sending was attempted and went wrong. */
  if (!env.MAIL_WEBAPP_URL) {
    console.log(`mail disabled (no MAIL_WEBAPP_URL) - "${subject}" not sent to ${to}`);
    return false;
  }

  let last;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await sendOnce(to, subject, text, replyTo, env);
      return true;
    } catch (error) {
      last = error;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  console.error(`mail to ${to} failed after 3 attempts:`, last?.message ?? last);
  return false;
}

/* ------------------------------------------------------------ composing */

/** An application, for HR. */
export function composeApplication(row, cvLink, env) {
  const lines = [
    ["Position", row.job],
    ["Name", `${row.first_name} ${row.last_name}`],
    ["Phone", row.phone],
    ["Email", row.email],
    ["Qualification", row.qualification],
    ["Experience", row.experience],
    ["Current CTC", row.ctc],
    ["Prefers", row.preference],
    ["CV", row.cv_path ? (row.cv_name ?? "CV") : "none sent"],
  ];

  const text = ascii(
    [
      ...lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`),
      ...(cvLink ? ["", `Open the CV: ${cvLink}`] : []),
      "",
      "--",
      cvLink
        ? `Sent by the website. The link works for ${CV_LINK_DAYS} days; after that, open the CV in the admin panel.`
        : "Sent by the website. Reply to this email to answer them directly.",
    ].join("\n"),
  );

  return {
    subject: ascii(`Application: ${row.job} - ${row.first_name} ${row.last_name}`),
    text,
  };
}

/** A lead handed to somebody, or a task added on one. */
export function composeAssignment(note, env) {
  const lead = note.lead;
  const who = note.by ? ascii(note.by) : "A super admin";

  const lines = [
    note.kind === "task"
      ? `${who} added a task on a lead assigned to you.`
      : `${who} assigned you a lead.`,
    "",
    `Name:     ${ascii(lead.name)}`,
    `Phone:    ${ascii(lead.phone)}`,
  ];

  /* The placeholder addLead writes for a lead taken by hand. Printing it
     would invite somebody to mail a mailbox that does not exist. */
  if (lead.email && !String(lead.email).startsWith("no-email@")) {
    lines.push(`Email:    ${ascii(lead.email)}`);
  }
  if (lead.company) lines.push(`Company:  ${ascii(lead.company)}`);
  if (lead.product) lines.push(`Product:  ${ascii(lead.product)}`);
  /* Tons since 2026-11-23; see the column comment in migration 0029. */
  if (lead.quantity) lines.push(`Quantity: ${lead.quantity} tons`);
  if (lead.city) lines.push(`Sent from: ${ascii(lead.city)}`);
  if (lead.enquiry_type) lines.push(`Type:     ${ascii(lead.enquiry_type)}`);
  if (lead.source) lines.push(`Source:   ${ascii(lead.source)}`);
  lines.push(`Status:   ${ascii(lead.status)}`);
  if (lead.priority && lead.priority !== "normal") {
    lines.push(`Priority: ${ascii(lead.priority)}`);
  }

  if (note.kind === "task" && note.action) {
    lines.push("", "Next action:", ascii(note.action));
    if (note.due_on) lines.push(`Due: ${ascii(note.due_on)}`);
  }

  if (lead.message) lines.push("", "What they asked for:", ascii(lead.message));

  lines.push(
    "",
    "Open it in the admin panel:",
    `${(env.PANEL_URL || "https://buildon.co.in").replace(/\/$/, "")}/admin/leads#lead-${lead.id}`,
    "",
    "You are getting this because the lead is assigned to you.",
  );

  return {
    subject: ascii(
      note.kind === "task"
        ? `New task: ${lead.name}`
        : `Lead assigned to you: ${lead.name}`,
    ),
    text: lines.join("\n"),
  };
}

/**
 * The mail that hands somebody their account.
 *
 * Carried over word for word from the create-admin Edge Function, including
 * the trade it makes: this says the PASSWORD, in plain text, into an inbox
 * where it will stay and where it travels with every forward of the message.
 * A set-password link would be safer.
 *
 * It stays a password because the link was tried there and taken back out.
 * That function's own note says why, and it is still true: "a link that
 * expires in an hour has repeatedly been the thing that stops a new person
 * getting in at all". The mail says to change it, and Forgot password is how.
 */
export function composeCredentials(to, password, role, env) {
  const panel = (env.PANEL_URL || "https://buildon.co.in").replace(/\/$/, "");

  return {
    subject: "Your Buildon admin account",
    text: [
      "You have been given access to the Buildon admin panel.",
      "",
      `  Sign in at:  ${panel}/admin`,
      `  Username:    ${ascii(to)}`,
      `  Password:    ${password}`,
      `  Role:        ${ascii(role)}`,
      "",
      "Please change this password after signing in: use Forgot password on",
      "the sign-in screen and choose your own.",
      "",
      "If you were not expecting this, tell whoever manages the website.",
    ].join("\n"),
  };
}

/**
 * The reset link.
 *
 * Supabase wrote this one, from a template in its dashboard, and it is the
 * piece of the old auth nobody here had ever read. Two things it did are worth
 * keeping: it never reveals whether the address has an account -- the mail
 * simply does not arrive if it does not -- and it states the hour, so a link
 * found in an inbox the next morning explains itself.
 *
 * The token rides in the query string rather than the fragment. A fragment
 * never reaches a server, which was exactly the point for Supabase, whose
 * token was spent by the browser; ours is spent by the API and has to get
 * there. What that costs is one line in an access log, and the row is cleared
 * in the same statement that reads it -- so the logged copy is already dead
 * before anybody could go looking for it.
 */
export function composeReset(token, minutes, env) {
  const panel = (env.PANEL_URL || "https://buildon.co.in").replace(/\/$/, "");

  return {
    subject: "Reset your Buildon admin password",
    text: [
      "Somebody asked to reset the password for this address on the Buildon",
      "admin panel. If it was you, choose a new one here:",
      "",
      `  ${panel}/admin/reset?token=${token}`,
      "",
      `The link works once and expires in ${minutes === 60 ? "an hour" : `${minutes} minutes`}.`,
      "",
      "If it was not you, nothing has happened and you can ignore this -- your",
      "current password still works.",
    ].join("\n"),
  };
}

/* ---------------------------------------------------------------- later */

/**
 * Run this after the answer has gone out.
 *
 * The webhook this replaces ran after the row was written and separately from
 * it, so a slow Odoo never made a visitor wait and a failure lost a
 * notification rather than a lead. Doing the same here means not awaiting it
 * in the handler.
 *
 * Errors are swallowed on purpose — there is nobody left to tell, the response
 * has already gone — but they are logged, because somebody has to be able to
 * find out that an enquiry never reached the CRM.
 */
export function later(work) {
  setImmediate(() => {
    Promise.resolve()
      .then(work)
      .catch((error) => console.error("background notification failed:", error));
  });
}
