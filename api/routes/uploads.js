/**
 * Files: the ones the website shows, and the ones only HR may read.
 *
 * Replaces Supabase Storage, which was two buckets with different rules, and
 * the difference between them survives the move — in where the file lands
 * rather than in a policy.
 *
 *   media         public. Blog images, product shots, video. They go into
 *                 public_html/uploads/media and the web server hands them out
 *                 directly. Putting them behind this API would mean every
 *                 image on every page waking a Node process on shared
 *                 hosting, to decide something that was never a decision.
 *
 *   applications  private. Somebody's résumé, with their name and phone
 *                 number on it. Outside public_html entirely, mode 700,
 *                 readable only through the endpoint below — which checks
 *                 canManageJobs every time rather than treating a path as a
 *                 password.
 *
 * NO MULTIPART
 *
 * Both callers are ours, so the file arrives as the raw request body with its
 * type in a header, or as base64 inside the JSON that describes it. A
 * multipart parser is a sharp piece of code to write and a dependency to
 * audit, for an encoding nothing here needs.
 */

import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { HttpError, json, must } from "../lib/http.js";
import { one, run } from "../lib/db.js";
import {
  checkCvLink,
  composeApplication,
  later,
  sendMail,
  signCvLink,
} from "../lib/notify.js";
import { canEditContent, canManageJobs } from "../lib/permissions.js";

/** What the admin may upload, and how big. */
const MEDIA = {
  "image/webp": ".webp",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

/** A CV. PDF only: a .doc is a program as much as a document. */
const CV = { "application/pdf": ".pdf" };

/* 50 MB, and the browser is told the same number so it can refuse a file
   before somebody spends a minute uploading it. The body is read into memory
   here -- `raw` concatenates chunks -- so this is also as much as a Node
   process on shared hosting should be asked to hold at once. */
export const MEDIA_LIMIT = 50 * 1024 * 1024;
const CV_LIMIT = 8 * 1024 * 1024;

/**
 * A name nobody can use to reach somewhere else.
 *
 * The original name is kept for the reader — a CV called
 * "priya-sharma-cv.pdf" is worth more in a list than a uuid — but it is
 * stripped to letters, digits, dot and dash, and prefixed with a uuid so two
 * people called Priya do not overwrite each other. The extension comes from
 * the content type, not from the name: a file called "cv.pdf.exe" is still
 * stored as a .pdf and still served as one.
 */
function safeName(original, extension) {
  const base = String(original ?? "file")
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, "")
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${randomUUID()}-${base || "file"}${extension}`;
}

/**
 * The absolute path a stored path means, or null.
 *
 * Every read goes through here. `normalize` then a prefix check is what stops
 * "../../../.ssh/id_ed25519" — a stored path comes out of the database, and a
 * database row is not a reason to trust a string.
 */
function within(root, relative) {
  const full = resolve(join(root, normalize(relative)));
  const base = resolve(root);
  return full === base || full.startsWith(base + "/") || full.startsWith(base + "\\")
    ? full
    : null;
}

/** The raw body, with a cap, as a Buffer. */
function raw(request, limit) {
  return new Promise((resolve_, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, `That file is larger than ${Math.round(limit / 1048576)} MB.`));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve_(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

export default {
  /**
   * An image or a video, from the admin.
   *
   * The body is the file; `Content-Type` says what it is and `?name=` carries
   * the original name. Returns the URL the content should store — a path
   * under the site itself, so the pages keep working if the API is down,
   * which is the whole reason the site is a static export.
   */
  "POST /api/uploads/media": async (request, response, { env, actor }) => {
    must(actor === null || canEditContent(actor), "You cannot upload media.");

    const type = (request.headers["content-type"] ?? "").split(";")[0].trim();
    const extension = MEDIA[type];
    if (!extension) {
      throw new HttpError(415, `${type || "that"} is not a kind of file we store.`);
    }

    const root = env.MEDIA_DIR;
    if (!root) throw new HttpError(500, "MEDIA_DIR is not set.");

    const folder = String(request.query.get("folder") ?? "misc").replace(/[^a-z0-9-]/gi, "");
    const name = safeName(request.query.get("name"), extension);
    const relative = `${folder || "misc"}/${name}`;

    const target = within(root, relative);
    if (!target) throw new HttpError(400, "That is not a path we will write to.");

    const bytes = await raw(request, MEDIA_LIMIT);
    if (!bytes.length) throw new HttpError(400, "That file is empty.");

    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);

    json(response, 201, {
      path: relative,
      url: `/uploads/media/${relative}`,
      bytes: bytes.length,
    });
  },

  /**
   * What is already in a folder, newest first.
   *
   * The galleries used to show only the manifest of files committed into
   * public/, so an upload vanished the moment it was made: it was on the page,
   * and the picker meant to find it again had never heard of it. Anyone
   * wanting it on a second page had to upload it twice.
   *
   * Read off the disk rather than out of a table, because the disk is the
   * record -- there is no row to fall out of step with it. `created_at` is the
   * file's mtime, which is near enough: nothing here is ever rewritten in
   * place.
   */
  "GET /api/uploads/media": async (request, response, { env, actor }) => {
    must(actor === null || canEditContent(actor), "You cannot read the uploads.");

    const root = env.MEDIA_DIR;
    if (!root) throw new HttpError(500, "MEDIA_DIR is not set.");

    const folder = String(request.query.get("folder") ?? "").replace(/[^a-z0-9-]/gi, "");
    if (!folder) throw new HttpError(400, "Which folder?");

    const dir = within(root, folder);
    if (!dir) throw new HttpError(400, "That is not a folder we will read.");

    /* A folder nobody has uploaded into yet is empty, not missing. The
       galleries ask for every folder they know about, and most of them will
       not exist on a fresh install. */
    if (!existsSync(dir)) {
      json(response, 200, { files: [] });
      return;
    }

    const files = [];
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      let info;
      try {
        info = statSync(full);
      } catch {
        /* Vanished between the listing and the stat. Not worth failing the
           whole gallery over. */
        continue;
      }
      if (!info.isFile()) continue;
      /* Only what the site can actually serve. A stray file in the folder is
         not something to offer an editor as an image. */
      if (!Object.values(MEDIA).includes(extname(name).toLowerCase())) continue;

      files.push({
        path: `${folder}/${name}`,
        url: `/uploads/media/${folder}/${name}`,
        name,
        bytes: info.size,
        uploadedAt: info.mtime.toISOString(),
      });
    }

    files.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));

    /* Asking for more than this is asking for a gallery nobody scrolls. */
    json(response, 200, { files: files.slice(0, 200) });
  },

  /**
   * Delete one upload.
   *
   * The path comes from the gallery, which got it from the listing above, and
   * is still resolved and checked against the root -- a path that arrived over
   * the wire is not a reason to trust a string.
   *
   * A file that is already gone is a success. The button's job is to leave the
   * editor with no file there, and two people pressing it should not make the
   * second one an error.
   */
  "DELETE /api/uploads/media": async (request, response, { env, actor }) => {
    must(actor === null || canEditContent(actor), "You cannot delete uploads.");

    const root = env.MEDIA_DIR;
    if (!root) throw new HttpError(500, "MEDIA_DIR is not set.");

    const path = String(request.query.get("path") ?? "");
    if (!path) throw new HttpError(400, "Which file?");

    const full = within(root, path);
    if (!full) throw new HttpError(400, "That is not a path we will delete.");

    if (!existsSync(full) || !statSync(full).isFile()) {
      json(response, 200, { ok: true, removed: false });
      return;
    }

    rmSync(full);
    json(response, 200, { ok: true, removed: true });
  },

  /**
   * A job application, with its CV.
   *
   * One request, so there is no way to leave a file on the disk that no
   * application points at — which a two-step upload would create every time
   * somebody changed their mind on the last screen. The CV rides as base64,
   * which costs a third more bytes and buys that.
   */
  "POST /api/public/applications": async (request, response, { env, input }) => {
    const required = ["job", "first_name", "last_name", "email", "phone"];
    for (const field of required) {
      const value = String(input[field] ?? "").trim();
      if (value.length < 1 || value.length > 200) {
        throw new HttpError(400, `${field.replace("_", " ")} is required.`);
      }
    }

    let cvPath = null;
    let cvName = null;

    if (input.cv) {
      const type = String(input.cv_type ?? "application/pdf");
      const extension = CV[type];
      if (!extension) throw new HttpError(415, "A CV has to be a PDF.");

      const bytes = Buffer.from(String(input.cv), "base64");
      if (!bytes.length) throw new HttpError(400, "That CV is empty.");
      if (bytes.length > CV_LIMIT) {
        throw new HttpError(413, `A CV must be under ${CV_LIMIT / 1048576} MB.`);
      }
      /* %PDF at the start. Not security on its own — a PDF can carry plenty —
         but it stops the obvious case of something else wearing the name. */
      if (bytes.subarray(0, 4).toString() !== "%PDF") {
        throw new HttpError(415, "That does not look like a PDF.");
      }

      const root = env.UPLOADS_DIR;
      if (!root) throw new HttpError(500, "UPLOADS_DIR is not set.");

      const year = new Date().getUTCFullYear();
      cvName = String(input.cv_name ?? "cv.pdf").slice(0, 120);
      const relative = `applications/${year}/${safeName(cvName, extension)}`;
      const target = within(root, relative);
      if (!target) throw new HttpError(400, "That is not a path we will write to.");

      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes, { mode: 0o600 });
      /* Stored without the bucket name, as the old rows are: the column held
         "2026/<uuid>-name.pdf" and the bucket was implied. */
      cvPath = relative.replace(/^applications\//, "");
    }

    const result = await run(
      `insert into applications
         (created_at, job, first_name, last_name, email, phone, qualification,
          experience, ctc, preference, cv_path, cv_name, handled)
       values (utc_timestamp(6), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        String(input.job).trim(),
        String(input.first_name).trim(),
        String(input.last_name).trim(),
        String(input.email).trim(),
        String(input.phone).trim(),
        input.qualification ? String(input.qualification).slice(0, 200) : null,
        input.experience ? String(input.experience).slice(0, 200) : null,
        input.ctc ? String(input.ctc).slice(0, 100) : null,
        input.preference ? String(input.preference).slice(0, 200) : null,
        cvPath,
        cvName,
      ],
      env,
    );

    json(response, 201, { ok: true });

    /* HR, if anybody is listening.
     *
     * MAIL_TO is the off switch and always was: unset it and applications are
     * silent, which means the Applications screen is the only place a CV ever
     * appears. A decision somebody made, reversible by setting it again. */
    later(async () => {
      if (!env.MAIL_TO) {
        console.log(`mail disabled (no MAIL_TO) — application ${result.insertId} is in the panel only`);
        return;
      }
      const row = await one(
        `select id, job, first_name, last_name, email, phone, qualification,
                experience, ctc, preference, cv_path, cv_name
           from applications where id = ?`,
        [result.insertId],
        env,
      );
      if (!row) return;
      const link = row.cv_path ? signCvLink(row.id, env) : null;
      const mail = composeApplication(row, link, env);
      /* Reply goes to the applicant, not to the sending mailbox — otherwise
         answering an application emails ourselves. */
      await sendMail(env.MAIL_TO, mail.subject, mail.text, row.email, env);
    });
  },

  /**
   * The CV on an application.
   *
   * HR and the super admin, checked here and not inferred from the fact that
   * the caller knew the path. The path is a uuid, which makes it hard to
   * guess and does not make it a permission.
   *
   * Content-Disposition is `inline` with a readable filename, so it opens in
   * the browser's PDF viewer rather than landing in Downloads — HR is
   * skimming these, not collecting them.
   */
  "GET /api/applications/:id/cv": async (request, response, { env, actor }) => {
    /* Two ways in. HR signed into the panel, or a signed link from the email
       HR was sent — which is what the Storage signed URL used to be, rebuilt
       because there is no bucket to sign against any more.
       
       The token is the application id and an expiry, signed with
       SIGNING_SECRET. That is the session cookie's secret too, so changing it
       to sign everybody out also kills every outstanding CV link — which is
       the right behaviour for a credential sitting in an inbox. */
    const signed = checkCvLink(
      request.params.id,
      request.query.get("t"),
      request.query.get("s"),
      env,
    );
    if (!signed) must(canManageJobs(actor), "Only HR can read a CV.");

    const row = await one(
      "select cv_path, cv_name from applications where id = ?",
      [request.params.id],
      env,
    );
    if (!row?.cv_path) throw new HttpError(404, "There is no CV on that application.");

    const root = env.UPLOADS_DIR;
    const full = within(root, join("applications", row.cv_path));
    if (!full || !existsSync(full)) {
      /* The row says there is a file and there is not. Worth a different
         message from "no CV": one is an application without one, the other is
         a file that went missing in a move. */
      throw new HttpError(404, "That CV is recorded but the file is missing.");
    }

    const name = String(row.cv_name ?? "cv.pdf").replace(/[^A-Za-z0-9._-]+/g, "-");
    response.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Length": statSync(full).size,
      "Content-Disposition": `inline; filename="${name}"`,
      "Cache-Control": "private, no-store",
    });
    createReadStream(full).pipe(response);
  },
};
