/**
 * Read published content out of the database and into content/*.json.
 *
 * TWO DATABASES, FOR AS LONG AS THERE ARE TWO
 *
 * MySQL when it is configured, Supabase otherwise. Not a preference: a build
 * has to read the content from wherever the panel is writing it, and during
 * the migration that is MySQL here and Supabase on Netlify. The live build has
 * no DB_* variables, so it keeps reading Supabase and keeps behaving exactly
 * as it does today -- which is the point. When the switchover happens the
 * Supabase half of this file goes, and not before.
 *
 * Shared by `npm run db:pull` (once) and `npm run db:watch` (on a loop), so the
 * two cannot disagree about what a pull is.
 *
 * Why files at all, rather than the pages querying Supabase while they render:
 * the site is a static export, so the build is the only moment content can be
 * read. Keeping that moment as a file write buys three things — a build cannot
 * fail because the database blinked, a deploy is reviewable in a pull request
 * and revertible with git, and the project still builds with no credentials.
 *
 * The files are also an import in the module graph, which is what makes the dev
 * server notice: rewriting one while `next dev` is running hot-reloads the page
 * without a rebuild.
 */

import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import mysql from "mysql2/promise";
import { why } from "./why.mjs";

const OUT = "content";
export const SECTIONS = ["home", "products", "projects", "blog", "faq", "career"];

const looksMock = (value) => !value || /mock|replace-me/i.test(value);

/** Credentials from .env.local, or from the real environment on a CI build. */
export function readEnv() {
  const env = {};
  if (existsSync(".env.local")) {
    for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (match) env[match[1]] = match[2].trim();
    }
  }

  /* On Netlify there is no .env.local — the values come from the build
     environment, which wins where both exist. */
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
  const key =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  /* MySQL. Four values, all required: a half-set connection is a typo, and
     silently falling back to Supabase would publish the wrong content from
     the wrong database without saying so. */
  const pick = (name) => process.env[name] || env[name];
  const db = {
    host: pick("DB_HOST"),
    port: Number(pick("DB_PORT") ?? 3306) || 3306,
    user: pick("DB_USER"),
    password: pick("DB_PASS"),
    database: pick("DB_NAME"),
  };
  const mysqlConfigured =
    !looksMock(db.host) && !looksMock(db.user) && !looksMock(db.password) && !looksMock(db.database);

  return {
    url,
    key,
    configured: !looksMock(url) && !looksMock(key),
    db,
    mysqlConfigured,
  };
}

/**
 * Write every section whose content has changed.
 *
 * Returns the names written, or null when it could not read at all — the
 * caller decides whether that is fatal. Unchanged files are left alone so a
 * pull that changes nothing keeps the working tree clean and `git status`
 * stays meaningful.
 */
/* The updated_at each section carried the last time it was read, so a watcher
   can ask what changed instead of asking for everything. Module-level because
   it belongs to the process doing the polling, not to any one call. */
const seen = new Map();

/**
 * @param onlyIfChanged  Ask for timestamps first and read the content only if
 *   one moved. The watcher polls every five seconds for hours, and the whole
 *   content table is 0.8 MB: pulling it every tick is 0.58 GB an hour, which
 *   is a free tier's entire monthly egress in a working day. Measured here
 *   after that quota was actually exhausted and the project was cut off.
 *   Timestamps for six sections are about 400 bytes — two thousand times less.
 */
/**
 * A timestamp as a string that can be compared with another one.
 *
 * Supabase hands back an ISO string; mysql2 hands back a Date, or a string
 * when the column is a DATETIME it decided not to parse. Comparing a Date with
 * a string is always "changed", which would make the watcher rewrite every
 * file every five seconds.
 */
const stampOf = (value) =>
  value instanceof Date ? value.toISOString() : String(value ?? "");

/**
 * One pool for the life of the process, rather than a connection per read.
 *
 * This is here because of a cap, and the cap is low. The account is allowed
 * 500 MySQL connections an hour, counted across everything using the
 * credentials -- the panel's API on the server, every build, every script.
 * The watcher behind `npm run dev` reads once every five seconds, and when
 * each read opened its own connection that was 720 an hour on its own. A dev
 * server left running for about forty minutes spent the whole account's
 * budget, and then nothing could connect: the panel answered 500, and a
 * deploy could not read content and refused to ship.
 *
 * It did not show up on Supabase because PostgREST is HTTP. A request is a
 * request there; here a request is a connection, and connections are rationed.
 *
 * So: one pool, one connection, reused for as long as the process lives. The
 * watcher now costs one connection a session instead of 720 an hour, and a
 * build costs one instead of two.
 *
 * `idleTimeout` is deliberately below the server's `wait_timeout` of 20
 * seconds. Left longer, the server would close an idle connection first and
 * the pool would hand out a dead one; closing ours at ten seconds means the
 * pool is always the one that decides.
 */
let pool = null;

const poolFor = (db) =>
  (pool ??= mysql.createPool({
    ...db,
    connectTimeout: 10_000,
    connectionLimit: 1,
    maxIdle: 1,
    idleTimeout: 10_000,
  }));

/**
 * Let go of it, so a one-shot script can exit.
 *
 * An open pool holds a socket, and a socket holds the event loop: `db-pull`
 * would print its line and then sit there. The watcher never calls this.
 */
export async function closeContent() {
  const open = pool;
  pool = null;
  await open?.end().catch(() => {});
}

/** The content rows, from MySQL. */
async function readMysql(db, onlyIfChanged) {
  try {
    const connection = poolFor(db);

    if (onlyIfChanged && seen.size > 0) {
      const [stamps] = await connection.execute("select `key`, updated_at from content");
      const moved = stamps.some((row) => seen.get(row.key) !== stampOf(row.updated_at));
      if (!moved) return { ok: true, unchanged: true, rows: [] };
    }

    const [rows] = await connection.execute("select `key`, data, updated_at from content");
    return {
      ok: true,
      rows: rows.map((row) => ({
        key: row.key,
        /* MariaDB's JSON is an alias for LONGTEXT, so mysql2 may hand back
           either the parsed object or the text it was stored as, depending on
           the column's declared type. Both have to end up as an object here,
           because the next thing that happens is JSON.stringify. */
        data: typeof row.data === "string" ? JSON.parse(row.data) : row.data,
        updated_at: stampOf(row.updated_at),
      })),
    };
  } catch (error) {
    /* The pool is kept. A failed read is usually the network or the hourly cap,
       neither of which is mended by throwing the pool away -- and the watcher
       calling this every five seconds would then build a new one every five
       seconds, which is the thing this pool exists to stop. mysql2 retires a
       connection that actually died and opens the next one itself. */
    return { ok: false, reason: `Could not read content — ${why(error)}`, rows: [] };
  }
}

/** The content rows, from Supabase. */
async function readSupabase(url, key, onlyIfChanged) {
  /* The publishable key is deliberate: content is public-read, so a build needs
     no privileged credential and nothing secret has to reach CI. */
  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  if (onlyIfChanged && seen.size > 0) {
    const stamps = await supabase.from("content").select("key, updated_at");
    if (stamps.error) {
      return { ok: false, reason: `Could not read content — ${why(stamps.error)}`, rows: [] };
    }
    const moved = (stamps.data ?? []).some(
      (row) => seen.get(row.key) !== stampOf(row.updated_at),
    );
    /* Nothing has changed, so there is nothing to write and nothing to say. */
    if (!moved) return { ok: true, unchanged: true, rows: [] };
  }

  const { data, error } = await supabase.from("content").select("key, data, updated_at");
  if (error) return { ok: false, reason: `Could not read content — ${why(error)}`, rows: [] };

  return {
    ok: true,
    rows: (data ?? []).map((row) => ({ ...row, updated_at: stampOf(row.updated_at) })),
  };
}

export async function pull({ log = () => {}, onlyIfChanged = false } = {}) {
  const { url, key, configured, db, mysqlConfigured } = readEnv();

  if (!mysqlConfigured && !configured) {
    return { ok: false, reason: "No database is configured.", written: [] };
  }

  const read = mysqlConfigured
    ? await readMysql(db, onlyIfChanged)
    : await readSupabase(url, key, onlyIfChanged);

  if (!read.ok) return { ok: false, reason: read.reason, written: [] };
  if (read.unchanged) return { ok: true, written: [] };

  const data = read.rows;
  if (data.length === 0) {
    return { ok: false, reason: "The content table is empty. Run `npm run db:push` first.", written: [] };
  }

  for (const row of data) seen.set(row.key, row.updated_at);

  mkdirSync(OUT, { recursive: true });
  const written = [];

  for (const section of SECTIONS) {
    const row = data.find((entry) => entry.key === section);
    if (!row) {
      log(`!  ${section.padEnd(9)} no row — the site will use what it ships with`);
      continue;
    }

    const file = path.join(OUT, `${section}.json`);
    const body = JSON.stringify(row.data, null, 2) + "\n";
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;

    if (before === body) continue;

    writeFileSync(file, body);
    written.push(section);
    log(`   ${section.padEnd(9)} written (${(Buffer.byteLength(body) / 1024).toFixed(1)} KB)`);
  }

  return { ok: true, written };
}
