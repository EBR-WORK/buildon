/**
 * What the website itself calls — no sign-in, anybody.
 *
 * Two things reach this: the enquiry form on every page, and the branch list
 * that form asks for once a product is chosen. They were a public INSERT
 * policy and a public SELECT policy on Supabase; here they are two endpoints,
 * and the length caps that policy carried are carried here instead.
 *
 * WHAT THE POLICY DID THAT HAS TO BE REDONE BY HAND
 *
 * The insert policy ended with `handled = false and handled_at is null and
 * handled_by is null and note is null` — an enquiry may not arrive
 * pre-marked as dealt with. That is not validation, it is a lock: without it
 * anybody could post a lead that the desk would never see because it already
 * looked handled. Here it is the column list — those columns are simply not
 * writable from outside, which is the same rule stated as "cannot" rather
 * than "must not".
 */

import { HttpError, isFormPost, json } from "../lib/http.js";
import { all, one, run } from "../lib/db.js";
import { later, pushToOdoo } from "../lib/notify.js";

/** The caps from the insert policy in 0003, to the character. */
const LIMITS = {
  name: [2, 120],
  email: [5, 200],
  phone: [6, 40],
  message: [10, 5000],
  company: [0, 200],
  enquiry_type: [0, 100],
  product: [0, 120],
  source: [0, 60],
  page: [0, 300],
  city: [0, 120],
  country: [0, 80],
};

const trimmed = (value) => (typeof value === "string" ? value.trim() : "");

/* The four translated trees, for the one place a value off a form decides
   where a browser is sent next. An allow-list because it ends up in a
   Location header: anything echoed there unchecked is an open redirect, which
   turns our own domain into a way to launder somebody else's link. */
const LOCALES = new Set(["mr", "hi", "te", "kn"]);

export default {
  /**
   * The branches the enquiry form offers.
   *
   * Active only, and only id and name — which is every column the table has
   * besides the flag. A branch switched off disappears from the form the same
   * way it disappears from the admin's dropdown.
   */
  "GET /api/public/branches": async (request, response, { env }) => {
    const rows = await all(
      "select id, name from places where active = 1 order by name",
      [],
      env,
    );
    json(response, 200, { branches: rows });
  },

  /**
   * Somebody asking for a panel account.
   *
   * Public, because the person asking has no account yet — that is the point.
   * It writes a row a super admin decides on later and grants nothing, which
   * is why it can be open: the worst a stranger does here is add a line to a
   * list somebody reads.
   */
  "POST /api/public/access-requests": async (request, response, { env, input }) => {
    const email = trimmed(input.email);
    const name = trimmed(input.name);
    const role = trimmed(input.requested_role ?? input.requestedRole);

    if (email.length < 5 || email.length > 200) throw new HttpError(400, "An email is required.");
    if (name.length < 2 || name.length > 120) throw new HttpError(400, "A name is required.");
    /* NOT NULL in the schema, so a request without one is a 500 that says
       nothing. It is asked for on the form; this is for anything that is not
       the form. */
    if (!role || role.length > 32) throw new HttpError(400, "A role is required.");

    /* One pending request per address. Asking twice is somebody wondering
       whether the first went through, not a second person. */
    const existing = await all(
      "select id from access_requests where email = ? and status = 'pending'",
      [email],
      env,
    );
    if (existing.length) {
      json(response, 200, { ok: true, already: true });
      return;
    }

    await run(
      "insert into access_requests (created_at, email, name, requested_role, note, status) values (utc_timestamp(6), ?, ?, ?, ?, 'pending')",
      [email, name, role, trimmed(input.note).slice(0, 1000) || null],
      env,
    );
    json(response, 201, { ok: true });
  },

  /**
   * An enquiry from the website.
   *
   * Returns nothing about the row it made. The visitor does not need the id
   * and giving it out would let somebody count the company's leads by
   * submitting one.
   */
  "POST /api/public/enquiries": async (request, response, { env, input }) => {
    const entry = {
      name: trimmed(input.name),
      email: trimmed(input.email),
      phone: trimmed(input.phone),
      message: trimmed(input.message),
      company: trimmed(input.company),
      enquiry_type: trimmed(input.enquiryType ?? input.enquiry_type),
      product: trimmed(input.product),
      source: trimmed(input.source),
      page: trimmed(input.page),
      city: trimmed(input.city),
      country: trimmed(input.country),
    };

    for (const [field, [min, max]] of Object.entries(LIMITS)) {
      const length = entry[field].length;
      if (length === 0 && min === 0) continue;
      if (length < min || length > max) {
        throw new HttpError(400, `${field} must be between ${min} and ${max} characters.`);
      }
    }

    /* A whole positive number of tons, or nothing. The policy allowed 1 to
       100000 and the column has no check of its own, so it is enforced here. */
    const typed = Number(input.quantity);
    const quantity = Number.isInteger(typed) && typed >= 1 && typed <= 100000 ? typed : null;

    /* The branch the visitor chose, matched against the table rather than
       trusted: an id from a form is an id somebody can type. */
    let placeId = null;
    if (input.placeId ?? input.place_id) {
      const wanted = Number(input.placeId ?? input.place_id);
      const rows = await all("select id from places where id = ? and active = 1", [wanted], env);
      placeId = rows.length ? wanted : null;
    } else if (trimmed(input.branch)) {
      /* By NAME, for a submission that had no JavaScript to turn the chosen
         branch into an id. The dropdown sends a name either way; the page
         normally looks the id up from the branch list it already loaded, and
         a browser submitting the form itself has not loaded anything.

         Matched, not trusted, exactly as above -- and an unmatched name
         leaves place_id null, which is what "Other / not listed" does on the
         ordinary path too. */
      const rows = await all(
        "select id from places where name = ? and active = 1 limit 1",
        [trimmed(input.branch)],
        env,
      );
      placeId = rows.length ? rows[0].id : null;
    }

    const result = await run(
      `insert into enquiries
         (name, email, phone, message, company, enquiry_type, product, quantity,
          city, country, source, page, place_id, status, priority, handled, archived, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'normal', 0, 0, utc_timestamp(6), utc_timestamp(6))`,
      [
        entry.name,
        entry.email,
        entry.phone,
        entry.message,
        entry.company || null,
        entry.enquiry_type || null,
        entry.product || null,
        quantity,
        entry.city || null,
        entry.country || null,
        entry.source || null,
        entry.page || null,
        placeId,
      ],
      env,
    );

    /* The history starts here. log_lead_change() fired on insert, so every
       enquiry from the site opened its own feed; only the manual "add a
       lead" path wrote one after the move, and 0012 backfilled the old rows
       precisely because a feed that begins with a cliff was a bug. */
    await run(
      "insert into lead_events (enquiry_id, actor_id, kind, detail, created_at) values (?, NULL, 'created', ?, utc_timestamp(6))",
      [
        result.insertId,
        JSON.stringify({
          name: entry.name,
          source: entry.source || null,
          product: entry.product || null,
        }),
      ],
      env,
    );

    /* A browser that posted the form itself has no code waiting to read JSON,
       so it gets sent somewhere that says what happened. See the note on the
       form's own `action`: this path exists for a visitor whose JavaScript did
       not run, and 303 is the status that turns a POST into a GET -- so a
       reload of the page they land on does not send the enquiry again. */
    if (isFormPost(request)) {
      const locale = LOCALES.has(trimmed(input.locale)) ? trimmed(input.locale) : "";
      const site = (env.SITE_URL || "https://buildon.co.in").replace(/\/$/, "");
      response.writeHead(303, {
        Location: `${site}${locale ? `/${locale}` : ""}/enquiry-received`,
      });
      response.end();
    } else {
      json(response, 201, { ok: true });
    }

    /* Odoo, after the visitor has been answered.
     *
     * The webhook this replaces ran separately from the insert, so a slow
     * Odoo never made anybody wait and a failure lost a notification rather
     * than a lead. Awaiting it here would put a fifteen-second timeout
     * between pressing Send and seeing "thank you".
     */
    later(async () => {
      const row = await one(
        `select id, created_at, name, email, phone, message, company,
                enquiry_type, product, quantity, city, country, source, page
           from enquiries where id = ?`,
        [result.insertId],
        env,
      );
      if (row) await pushToOdoo(row, env);
    });
  },
};
