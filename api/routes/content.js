/**
 * The site's content: six rows, each a whole section.
 *
 * Replaces the `content` half of src/lib/cms/repository.ts. The shape is the
 * same — one row per section, keyed by name, holding the section's whole
 * document — because that is how the admin saves: one section at a time, one
 * write, nothing to reconcile between tables.
 *
 * WHO MAY DO WHAT
 *
 *   read    anyone. The content is the public website; the build reads it
 *           with the service token and a visitor reads the pages it produced.
 *   write   canEditContent — super_admin, content_editor, admin.
 *
 * THE VERSION HISTORY
 *
 * content_versions kept the row that was replaced, written by a trigger. The
 * trigger is not coming with us, so the save does it — in the same
 * transaction, because a history that is written separately is a history that
 * is missing exactly the rows that failed halfway.
 */

import { HttpError, json, must } from "../lib/http.js";
import { all, asJson, one, rowsWithJson, transaction } from "../lib/db.js";
import { canEditContent } from "../lib/permissions.js";
import { later } from "../lib/notify.js";
import { publishNow, requestRebuildAndLog } from "../lib/publish.js";

/** The sections the admin edits, and the only keys a write may name. */
const SECTIONS = ["home", "products", "projects", "blog", "faq", "career"];

export default {
  /**
   * Every section at once.
   *
   * One request rather than six: the build needs all of them and the admin
   * panel loads them together, and on shared hosting six round trips to the
   * database is the slow part of a page that otherwise has none.
   */
  "GET /api/content": async (request, response, { env }) => {
    const rows = rowsWithJson(
      await all("select `key`, data, updated_at from content order by `key`", [], env),
      ["data"],
    );
    json(response, 200, {
      content: Object.fromEntries(rows.map((row) => [row.key, row.data])),
      updated: Object.fromEntries(rows.map((row) => [row.key, row.updated_at])),
    });
  },

  "GET /api/content/:key": async (request, response, { env }) => {
    const { key } = request.params;
    const row = await one("select `key`, data, updated_at from content where `key` = ?", [key], env);
    if (!row) throw new HttpError(404, `There is no "${key}" section.`);
    json(response, 200, rowsWithJson([row], ["data"])[0]);
  },

  /**
   * Save one section.
   *
   * `expected` is the updated_at the editor last saw. If the row has moved on
   * since, the save is refused rather than applied: two people editing the
   * same section is rare and losing an afternoon's work to it is not
   * recoverable. The editor turns the 409 into "somebody else saved this".
   *
   * Sending no `expected` is allowed and means "I know, overwrite it" — the
   * first save of a section that has no row yet has nothing to compare.
   */
  "PUT /api/content/:key": async (request, response, { env, actor, input }) => {
    must(actor === null || canEditContent(actor), "You cannot edit content.");

    const { key } = request.params;
    if (!SECTIONS.includes(key)) {
      throw new HttpError(400, `"${key}" is not a section.`);
    }
    if (input.data === undefined || input.data === null || typeof input.data !== "object") {
      throw new HttpError(400, "A section needs a data object.");
    }

    const body = JSON.stringify(input.data);
    const by = actor?.id ?? null;

    await transaction(async (connection) => {
      const [[current]] = await connection.query(
        "select `key`, data, updated_at, updated_by from content where `key` = ? for update",
        [key],
      );

      if (current && input.expected) {
        const seen = new Date(input.expected).getTime();
        const now = new Date(current.updated_at).getTime();
        if (Number.isFinite(seen) && seen !== now) {
          throw new HttpError(409, "Somebody else saved this section first.");
        }
      }

      /* The replaced row, kept. Same transaction as the write, so a history
         cannot be missing the rows whose save failed halfway.
         
         created_by is the person who WROTE that version — `old.updated_by`,
         as the trigger had it — not the one replacing it now. Writing the
         replacer inverted the whole table: every archived version was
         credited to whoever came after it, so "who wrote this" answered with
         the wrong name for everything from the migration onward. */
      if (current) {
        await connection.query(
          "insert into content_versions (`key`, data, created_at, created_by) values (?, ?, utc_timestamp(6), ?)",
          [key, asJson(current.data), current.updated_by ?? null],
        );
      }

      await connection.query(
        "insert into content (`key`, data, updated_at, updated_by) values (?, ?, utc_timestamp(6), ?) " +
          "on duplicate key update data = values(data), updated_at = utc_timestamp(6), updated_by = values(updated_by)",
        [key, body, by],
      );
    }, env);

    const saved = await one("select updated_at from content where `key` = ?", [key], env);
    json(response, 200, { key, updated_at: saved.updated_at });

    /* content_autopublish. After the answer, as the trigger was after the
       write: the editor's save must not wait on an HTTP call to a host, and
       must not fail because of one. */
    later(() => requestRebuildAndLog(env));
  },

  /**
   * Save several sections, or none of them.
   *
   * The editor saves whatever it changed, which is often more than one
   * section. Doing that as one PUT per section means a conflict on the second
   * leaves the first already committed — the editor shows an error over a
   * half-saved document, and nobody can tell which half.
   *
   * So every stamp is checked BEFORE any row is written, inside one
   * transaction, which is the invariant the pre-migration code had and said
   * so: "Checked before any write, so a conflict on the second section does
   * not leave the first one already saved."
   *
   * Body: { sections: { home: {...}, faq: {...} }, expected: { home: "...", faq: null } }
   */
  "PUT /api/content": async (request, response, { env, actor, input }) => {
    must(actor === null || canEditContent(actor), "You cannot edit content.");

    const sections = input.sections ?? {};
    const expected = input.expected ?? {};
    const keys = Object.keys(sections);

    if (keys.length === 0) throw new HttpError(400, "Nothing to save.");
    for (const key of keys) {
      if (!SECTIONS.includes(key)) throw new HttpError(400, `"${key}" is not a section.`);
      if (typeof sections[key] !== "object" || sections[key] === null) {
        throw new HttpError(400, `${key} needs a data object.`);
      }
    }

    const by = actor?.id ?? null;

    const saved = await transaction(async (connection) => {
      /* Every row this save touches, locked, before anything is decided. */
      const current = new Map();
      for (const key of keys) {
        const [[row]] = await connection.query(
          "select `key`, data, updated_at, updated_by from content where `key` = ? for update",
          [key],
        );
        if (row) current.set(key, row);
      }

      /* All the checks, then all the writes. */
      for (const key of keys) {
        const row = current.get(key);
        const seen = expected[key] ?? null;

        /* A row that did not exist when the editor loaded and does now is
           somebody else's work, and overwriting it is the thing a conflict
           check is for. Comparing only when `seen` is truthy let that
           through. */
        if (!row && seen === null) continue;
        if (!row) throw new HttpError(409, `Somebody else removed ${key}.`);

        const now = new Date(row.updated_at).getTime();
        const then = seen === null ? null : new Date(seen).getTime();
        if (then === null || (Number.isFinite(then) && then !== now)) {
          throw new HttpError(409, `Somebody else saved ${key} first.`);
        }
      }

      const stamps = {};
      for (const key of keys) {
        const row = current.get(key);
        if (row) {
          await connection.query(
            "insert into content_versions (`key`, data, created_at, created_by) values (?, ?, utc_timestamp(6), ?)",
            [key, asJson(row.data), row.updated_by ?? null],
          );
        }
        await connection.query(
          "insert into content (`key`, data, updated_at, updated_by) values (?, ?, utc_timestamp(6), ?) " +
            "on duplicate key update data = values(data), updated_at = utc_timestamp(6), updated_by = values(updated_by)",
          [key, JSON.stringify(sections[key]), by],
        );
        stamps[key] = null;
      }
      return stamps;
    }, env);

    /* The new stamps, read after the transaction so they are what the next
       save will be compared against. */
    for (const key of keys) {
      const row = await one("select updated_at from content where `key` = ?", [key], env);
      saved[key] = row.updated_at;
    }
    json(response, 200, { updated: saved });

    /* Once for the whole save, not once per section. The trigger was `for each
       statement` for this reason: saving a page is one save whether it touches
       one section or six, and the rebuild is the same either way. */
    later(() => requestRebuildAndLog(env));
  },

  /** What this section used to say. Newest first. */
  /**
   * Publish now, because somebody pressed the button.
   *
   * The browser used to post to the build hook itself, with `no-cors` --
   * which meant the request went and the reply was refused, so "asked" was the
   * most the button could honestly claim. It cannot do that any more: a
   * GitHub dispatch needs a token on the request, and a token in the page is a
   * token in the hands of everybody who can open the panel.
   *
   * So the server asks, and for the first time can say whether the host took
   * it. The cooldown is skipped on purpose -- it exists to stop an editing
   * session becoming a build per save, not to tell somebody who asked on
   * purpose to come back in nine minutes.
   *
   * canEditContent: publishing is putting content live, which is the same
   * decision as saving it. Before, anyone who could read `settings` could
   * publish, because reading the hook was the only check there was.
   */
  "POST /api/publish": async (request, response, { env, actor }) => {
    must(actor === null || canEditContent(actor), "You cannot publish the site.");

    const result = await publishNow(env);
    if (!result.asked) throw new HttpError(409, `Nothing to publish to — ${result.why}.`);
    if (!result.ok) throw new HttpError(502, `The build could not be started — ${result.why}.`);

    json(response, 200, { ok: true });
  },

  "GET /api/content/:key/versions": async (request, response, { env, actor }) => {
    must(actor === null || canEditContent(actor), "You cannot read the history.");
    const rows = await all(
      "select id, created_at, created_by from content_versions where `key` = ? order by created_at desc limit 50",
      [request.params.key],
      env,
    );
    json(response, 200, { versions: rows });
  },
};
