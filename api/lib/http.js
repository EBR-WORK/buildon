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
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, "That is not JSON."));
      }
    });
    request.on("error", reject);
  });
}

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
export async function handle(response, work) {
  try {
    await work();
  } catch (error) {
    if (error instanceof HttpError) {
      json(response, error.status, { error: error.message });
      return;
    }
    if (error instanceof Refused || error?.refused) {
      json(response, 403, { error: error.message });
      return;
    }
    console.error(error);
    json(response, 500, { error: "Something went wrong." });
  }
}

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
