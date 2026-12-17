/**
 * The API.
 *
 *   node server.js          listens on PORT, or 3000
 *
 * Runs as a Node app on Hostinger, answering under /api. The site itself stays
 * a static export in public_html, which is the property that carried it
 * through the Supabase outage: the pages are files, so a database being down
 * takes the admin panel with it and not the website.
 */

import { createServer } from "node:http";
import { clearCookieHeader, cookieHeader, issue, verifyPassword } from "./lib/auth.js";
import { close, one, settings } from "./lib/db.js";
import { actorFor, body, handle, HttpError, json, mustBeStaff, router } from "./lib/http.js";
import accounts from "./routes/account.js";
import content from "./routes/content.js";
import leads from "./routes/leads.js";
import panel from "./routes/panel.js";
import publicRoutes from "./routes/public.js";
import uploads from "./routes/uploads.js";

const env = settings(new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const PORT = Number(env.PORT ?? 3000);

/* Hostinger terminates TLS in front of the app, so the app itself speaks HTTP
   and the cookie must still be marked Secure. Only a local run is insecure. */
const secure = env.NODE_ENV !== "development";

if (!env.SIGNING_SECRET) {
  console.error("\n  SIGNING_SECRET is not set. Sessions cannot be signed.\n");
  process.exit(1);
}

/* ---------------------------------------------------------------- routes */

const routes = {
  "GET /api/health": async (request, response) => {
    const row = await one("select 1 as ok", [], env);
    json(response, 200, { ok: row?.ok === 1 });
  },

  /**
   * Sign in.
   *
   * The same answer for an unknown address and a wrong password, and the same
   * work done either way — verifyPassword compares against a throwaway hash
   * when there is nothing to compare against, so an unknown email does not
   * return faster than a known one. The addresses here are the company's own
   * staff; which of them exist is not something this should disclose.
   */
  "POST /api/auth/login": async (request, response, { input }) => {
    const { email, password } = input;
    if (typeof email !== "string" || typeof password !== "string") {
      throw new HttpError(400, "Email and password are required.");
    }

    const account = await one(
      "select id, email, encrypted_password from users where email = ?",
      [email.trim().toLowerCase()],
      env,
    );

    const ok = await verifyPassword(password, account?.encrypted_password);
    if (!ok) throw new HttpError(401, "That email and password do not match.");

    /* Signing in is for staff. An account with no profile row is somebody who
       was removed from the panel but whose login was left behind, and it must
       not become a way back in. */
    const profile = await one(
      "select id, email, role, place_id, created_at from profiles where id = ?",
      [account.id],
      env,
    );
    if (!profile) throw new HttpError(403, "That account has no access to the panel.");

    await one("update users set last_sign_in_at = utc_timestamp(6) where id = ?", [account.id], env);

    json(
      response,
      200,
      { user: profile },
      { "Set-Cookie": cookieHeader(issue(account.id, env.SIGNING_SECRET), { secure }) },
    );
  },

  "POST /api/auth/logout": async (request, response) => {
    json(response, 200, { ok: true }, { "Set-Cookie": clearCookieHeader({ secure }) });
  },

  /** Who the caller is, for the panel to decide what to show. */
  "GET /api/auth/me": async (request, response, { actor }) => {
    json(response, 200, { user: actor ?? null });
  },
  ...accounts,
  ...content,
  ...leads,
  ...panel,
  ...publicRoutes,
  ...uploads,
};

/**
 * Which routes anybody may call.
 *
 * An allow-list, not a deny-list. A route added later is private until
 * somebody says otherwise, which is the right way round: forgetting to add a
 * route here makes it unreachable, and forgetting to add it to a deny-list
 * would make it public.
 */
const PUBLIC = new Set([
  "GET /api/health",
  "POST /api/auth/login",
  "POST /api/auth/logout",
  /* The content IS the public website. The build reads it to make the pages
     and a visitor reads the pages it made. */
  "GET /api/content",
  "GET /api/content/:key",
  /* The website's own form and the list it needs. Anybody, by design. */
  "GET /api/public/branches",
  "POST /api/public/enquiries",
  /* The careers form. The CV rides with it, so there is no upload endpoint
     a passer-by could fill a disk through. */
  "POST /api/public/applications",
  /* Asking for an account. The person has no account yet, which is the
     point, and the row grants nothing until a super admin decides. */
  "POST /api/public/access-requests",
  /* Forgetting a password is the one thing that cannot require being signed
     in. All three are written to tell a stranger nothing: the first answers
     identically for an address that exists and one that does not, and the
     other two hold a token that is 32 random bytes and good for an hour. */
  "POST /api/auth/forgot",
  "POST /api/auth/reset/check",
  "POST /api/auth/reset",
  /* The CV link in HR's email carries its own signature and checks it, so it
     cannot require a session — the whole point is that it opens from an
     inbox. Without a valid token the handler still demands canManageJobs. */
  "GET /api/applications/:id/cv",
]);

const match = router(routes);

/* ---------------------------------------------------------------- server */

/**
 * Who may call this from a browser.
 *
 * In production nobody needs to: the site and the API are both on
 * buildon.co.in and a same-origin request carries the cookie without being
 * allowed to. This is for development, where the site is on :3000 and the API
 * on :4000, and without it every request is blocked before it is sent.
 *
 * A list, not "*". With credentials a wildcard is refused by the browser
 * anyway, and it should be: it would let any page anybody visits make
 * requests as whoever is signed in to the panel.
 */
const ALLOWED_ORIGINS = new Set(
  (env.CORS_ORIGINS ?? "http://localhost:3000,http://localhost:3001")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);

/**
 * In development, any localhost port.
 *
 * Next picks the next free port when its usual one is taken, so a dev server
 * can be on 3000 one day and 3008 the next — and a fixed list turns that into
 * "Failed to fetch" with nothing in it to say the port is why. Which happened.
 *
 * Only in development, and only for localhost. In production the list is the
 * list: the site and the API share an origin there and this does nothing.
 */
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function allowed(origin) {
  if (ALLOWED_ORIGINS.has(origin)) return true;
  return env.NODE_ENV === "development" && LOCAL.test(origin);
}

function cors(request, response) {
  const origin = request.headers.origin;
  if (!origin || !allowed(origin)) return;
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Credentials", "true");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE");
  /* Vary, so a cache that saw one origin's answer does not hand it to
     another. */
  response.setHeader("Vary", "Origin");
}

const server = createServer((request, response) => {
  const url = new URL(request.url, `http://${request.headers.host ?? "localhost"}`);
  cors(request, response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  /* The request goes in too, so an error can be answered as a page when a
     browser posted a form rather than our own code posting JSON. */
  handle(response, async () => {
    const route = match(request.method, url.pathname);
    if (!route) throw new HttpError(404, "No such endpoint.");

    const actor = await actorFor(request, env);
    if (!PUBLIC.has(route.key)) mustBeStaff(actor);

    request.params = route.params;
    request.query = url.searchParams;

    /* The body is read for the methods that carry one, once, so a handler
       cannot forget and so it cannot be read twice. */
    /* Routes that take a raw file read the body themselves. Parsing it as
       JSON first would consume the stream and leave them nothing. */
    const RAW = new Set(["POST /api/uploads/media"]);

    /**
     * How large a JSON body may be, per route.
     *
     * A megabyte everywhere was the default and it quietly broke the careers
     * form: the CV rides inside that JSON as base64, which is a third larger
     * than the file, so anything over about 730 KB never reached the handler.
     * The frontend then caught the 413 and resubmitted WITHOUT the CV — code
     * written for a server that refuses a bad file, doing its job against one
     * that refused every ordinary one. The application saved; the CV was
     * gone; nobody was told.
     *
     * 12 MB leaves room for the 8 MB the handler allows plus base64's
     * overhead, so the limit a person meets is the one that names a size.
     */
    const LIMITS = { "POST /api/public/applications": 12 * 1024 * 1024 };

    const input =
      ["POST", "PUT", "PATCH"].includes(request.method) && !RAW.has(route.key)
        ? await body(request, LIMITS[route.key])
        : {};

    await route.handler(request, response, { env, actor, input });
  }, request);
});

server.listen(PORT, () => {
  console.log(`\n   buildon api on :${PORT}  (${env.DB_NAME ?? "no database"})\n`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(async () => {
      await close();
      process.exit(0);
    });
  });
}
