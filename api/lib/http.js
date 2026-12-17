/**
 * The small amount of HTTP this API needs.
 *
 * No framework. The whole surface is a few dozen JSON endpoints behind one
 * path prefix, and a router that fits on a screen is easier to be sure about
 * than a dependency tree — on shared hosting, where what runs is whatever was
 * uploaded, that is worth more than the convenience.
 */

import { cookieFrom, read } from "./auth.js";
import { one } from "./db.js";
import { Refused } from "./permissions.js";

/** A JSON response. */
export function json(response, status, body, headers = {}) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    /* Nothing here may be cached by anything in between: it is all either
       somebody's leads or who they are. */
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(text);
}

/**
 * The JSON body, with a cap.
 *
 * A megabyte is far more than any form here sends and far less than enough to
 * exhaust the process. Without a cap, one request with no Content-Length and
 * an endless body is the whole API.
 */
export function body(request, limit = 1_000_000) {
  limit = limit ?? 1_000_000;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, `That is larger than ${Math.round(limit / 1048576)} MB.`));
        /* Drained, not destroyed. Killing the socket here takes the 413 with
           it — the client sees a dropped connection and cannot tell "too
           large" from "the server fell over". The careers form depends on
           that difference: it catches a 413 and resubmits without the CV, and
           it cannot catch what never arrives. Discarding the rest lets the
           response be written on a socket that is still open. */
        chunks.length = 0;
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (size > limit) return;
      if (!chunks.length) return resolve({});
      const text = Buffer.concat(chunks).toString("utf8");

      /* A browser's own form post, which is the one request here that is not
         made by our code. It arrives when JavaScript did not run -- blocked,
         or failed to load -- and the enquiry form falls back to submitting
         itself. Every value is a string, which is what the handler already
         expects from JSON forms too: it trims and Number()s its own way.

         Checked by content type rather than by trying JSON and falling back,
         because "name=Sita&..." is not a parse error JSON would report
         usefully -- it is a different format, and guessing between them is
         how a malformed JSON body silently becomes one field called the
         whole document. */
      if (/^application\/x-www-form-urlencoded/i.test(request.headers["content-type"] ?? "")) {
        return resolve(Object.fromEntries(new URLSearchParams(text)));
      }

      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, "That is not JSON."));
      }
    });
    request.on("error", reject);
  });
}

/**
 * Did this request come from a browser submitting a form itself?
 *
 * The answer changes what an endpoint should ANSWER with, not what it should
 * do: a browser on this path has no code to read JSON back, so it needs a
 * redirect to somewhere that says what happened. Only the public enquiry
 * endpoint cares, and it asks here rather than matching the header itself.
 */
export const isFormPost = (request) =>
  /^application\/x-www-form-urlencoded/i.test(request.headers["content-type"] ?? "");

/** An error with a status. Anything else becomes a 500 and is logged. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Who is asking.
 *
 * Three answers, and they are not the same:
 *
 *   a profile row  a signed-in member of staff, with their role
 *   null           the build, holding API_SERVICE_TOKEN. Trusted, and the
 *                  guards let it through deliberately: a script with no
 *                  person behind it is a job, not somebody reaching across a
 *                  desk. This is what `auth.uid() is null` meant in the
 *                  Postgres guards.
 *   undefined      nobody. Not signed in.
 *
 * The difference between null and undefined is load-bearing, so it is spelled
 * out rather than left to a falsy check at each call site.
 */
export async function actorFor(request, env) {
  const auth = request.headers.authorization ?? "";
  if (auth.startsWith("Bearer ")) {
    const given = auth.slice(7);
    if (env.API_SERVICE_TOKEN && given === env.API_SERVICE_TOKEN) return null;
    return undefined;
  }

  const token = cookieFrom(request.headers.cookie);
  if (!token) return undefined;

  const id = read(token, env.SIGNING_SECRET);
  if (!id) return undefined;

  /* The role is read per request rather than put in the token. A token is
     good for a fortnight, and somebody demoted this morning must not keep
     yesterday's powers until it expires. */
  const profile = await one(
    "select p.id, p.email, p.role, p.place_id, p.created_at from profiles p where p.id = ?",
    [id],
    env,
  );
  return profile ?? undefined;
}

/** Signed in, whoever they are. Throws 401 otherwise. */
export function mustBeStaff(actor) {
  if (actor === null) return;
  if (!actor) throw new HttpError(401, "Please sign in.");
}

/** A capability check, as a guard clause. */
export function must(allowed, message = "You cannot do that.") {
  if (!allowed) throw new HttpError(403, message);
}

/**
 * Run a handler, and turn whatever it throws into a response.
 *
 * Refused — thrown by the guards in permissions.js — becomes a 403 with its
 * own message, because those messages are written for the person reading
 * them. Everything else becomes a 500 with none, because an unexpected error
 * says things about the inside of the server that the outside need not hear.
 */
export async function handle(response, work, request = null) {
  /* A browser that posted a form itself is shown a page, not a JSON body.
     Everything else -- which is to say every request our own code makes --
     keeps the JSON it has always had.

     English only, and deliberately not translated: this is a sentence for the
     rare visitor whose JavaScript did not run AND who then typed something
     the form would have caught. Putting the five translations of it in the
     API would mean the same copy living in two repositories, and the first
     time somebody edited one of them the other would be wrong for months. */
  const asPage = request && isFormPost(request);

  const fail = (status, message) => {
    if (!asPage) return json(response, status, { error: message });
    response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    response.end(
      [
        "<!doctype html><meta charset=utf-8>",
        "<title>That did not send</title>",
        "<style>body{font:16px/1.6 system-ui,sans-serif;margin:3rem auto;max-width:34rem;padding:0 1rem}</style>",
        "<h1>That did not send</h1>",
        `<p>${escapeHtml(message)}</p>`,
        "<p><a href=\"javascript:history.back()\">Go back and try again</a>, ",
        "or email us and we will pick it up from there.</p>",
      ].join("\n"),
    );
  };

  try {
    await work();
  } catch (error) {
    if (error instanceof HttpError) {
      fail(error.status, error.message);
      return;
    }
    if (error instanceof Refused || error?.refused) {
      fail(403, error.message);
      return;
    }
    console.error(error);
    fail(500, "Something went wrong.");
  }
}

/* The message above is ours, not the visitor's -- but it is built from one a
   handler wrote, and a handler is free to quote a field back. Escaped rather
   than trusted, because "rather than trusted" costs four replacements. */
const escapeHtml = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/**
 * A very small router.
 *
 * Routes are "METHOD /path/:name". The path is matched segment by segment,
 * which is enough for an API with no optional segments and no regexes, and
 * leaves nothing to be surprised by later.
 */
export function router(routes) {
  const compiled = Object.entries(routes).map(([key, handler]) => {
    const [method, path] = key.split(" ");
    return { key, method, parts: path.split("/").filter(Boolean), handler };
  });

  return function match(method, path) {
    const parts = path.split("/").filter(Boolean);
    for (const route of compiled) {
      if (route.method !== method) continue;
      if (route.parts.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < parts.length; i += 1) {
        const expected = route.parts[i];
        if (expected.startsWith(":")) params[expected.slice(1)] = decodeURIComponent(parts[i]);
        else if (expected !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { key: route.key, handler: route.handler, params };
    }
    return null;
  };
}
