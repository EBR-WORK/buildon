/**
 * The database, and the settings around it.
 *
 * One pool for the process. Shared hosting gives a small connection limit and
 * a pool that is created per request will reach it under the lightest load
 * the admin panel can produce — two people saving at once.
 *
 * MariaDB 12.3 on Hostinger, not MySQL. The difference that matters here is
 * JSON: on MariaDB it is LONGTEXT with a json_valid() check rather than a type,
 * so a row comes back with `data` as a string and has to be parsed. mysql2
 * parses JSON columns for you on MySQL and cannot on MariaDB, because there is
 * nothing in the protocol to say the column is JSON. `rowsWithJson` below is
 * where that is dealt with, once, rather than at every call site that reads
 * content.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import mysql from "mysql2/promise";

/**
 * Settings, from the environment or from a .env beside the API.
 *
 * The file is read only for the keys that are not already set, so a real
 * environment variable always wins — which is how the Node app on Hostinger
 * will be configured, and how a value can be overridden for one run without
 * editing anything.
 */
export function settings(dir = process.cwd()) {
  const out = { ...process.env };
  for (const name of [join(dir, ".env"), join(dir, "..", ".env.local")]) {
    if (!existsSync(name)) continue;
    for (const line of readFileSync(name, "utf8").split(/\r?\n/)) {
      const at = line.indexOf("=");
      if (at === -1) continue;
      const key = line.slice(0, at).trim();
      if (!/^[A-Z][A-Z0-9_]*$/.test(key) || out[key] !== undefined) continue;
      out[key] = line.slice(at + 1).trim().replace(/^["']|["']$/g, "");
    }
  }
  return out;
}

let pool = null;

export function db(env = settings()) {
  if (pool) return pool;

  for (const name of ["DB_HOST", "DB_NAME", "DB_USER", "DB_PASS"]) {
    if (!env[name]) throw new Error(`${name} is not set.`);
  }

  pool = mysql.createPool({
    host: env.DB_HOST,
    port: Number(env.DB_PORT ?? 3306),
    user: env.DB_USER,
    password: env.DB_PASS,
    database: env.DB_NAME,
    waitForConnections: true,
    /* Small on purpose: shared hosting counts connections per account, and
       the whole panel is a handful of people clicking. 500 an hour is the
       cap, counted across the API, every build and every script. */
    connectionLimit: 5,
    /* Under the server's `wait_timeout`, which is 20 seconds here.
    
       Left at mysql2's default of 60 the server closes an idle connection
       first and the pool does not know: the next query is handed a socket the
       other end has already hung up on, and the panel answers 500 with
    
         Error: read ECONNRESET  at one (api/lib/db.js)
    
       for one request and then works again. Intermittent, unreproducible on
       a busy panel, and entirely explained by how long nobody clicked.
    
       Ten seconds means ours is always the side that decides. */
    idleTimeout: 10_000,
    /* One idle connection kept, not five. The panel is a handful of people:
       five idle sockets is four more chances to hold a dead one, and the
       pool opens another the moment it genuinely needs it. */
    maxIdle: 1,
    /* Dates come back as Date objects in the server's zone otherwise. The
       schema stores UTC, so they are read as UTC and converted at the edge. */
    timezone: "Z",
    /* bigint columns that exceed what a JS number holds exactly would be
       silently wrong. The ids here are small, and this keeps them that way. */
    supportBigNumbers: true,
  });

  return pool;
}

/** A query, returning rows. */
export async function all(sql, params = [], env) {
  const [rows] = await db(env).query(sql, params);
  return rows;
}

/** A query returning one row, or null. */
export async function one(sql, params = [], env) {
  const rows = await all(sql, params, env);
  return rows[0] ?? null;
}

/** An insert or update, returning the result (insertId, affectedRows). */
export async function run(sql, params = [], env) {
  const [result] = await db(env).query(sql, params);
  return result;
}

/**
 * Rows with named columns parsed out of JSON text.
 *
 * On MariaDB a JSON column is text and arrives as a string. Parsing is done
 * here so that a caller reading `content` gets an object whichever server it
 * is talking to — and a malformed one throws here, where the row is named,
 * rather than somewhere later with an object that is a string.
 */
export function rowsWithJson(rows, columns) {
  return rows.map((row) => {
    const out = { ...row };
    for (const column of columns) {
      const value = out[column];
      if (typeof value !== "string") continue;
      try {
        out[column] = JSON.parse(value);
      } catch (error) {
        throw new Error(`${column} is not valid JSON: ${error.message}`);
      }
    }
    return out;
  });
}

/**
 * A value on its way INTO a JSON column.
 *
 * mysql2 parses a JSON column on the way out, so a row read and then written
 * back carries an object — and an object interpolated into SQL becomes the
 * string "[object Object]". MariaDB's json_valid() check refuses that, which
 * is the only reason it was noticed: without the check it would have been
 * stored, and a content version would have held five words of nothing.
 *
 * Every write to a JSON column goes through this. A string is passed through,
 * because it is already JSON and re-encoding it would wrap it in quotes.
 */
export const asJson = (value) =>
  typeof value === "string" ? value : JSON.stringify(value);

/**
 * Several writes, or none.
 *
 * Used where a guard has to count and then write without another request
 * slipping between the two — guardLastSuperAdmin is the case that exists
 * today, and counting outside a transaction is a race that only appears when
 * two people act at once, which is precisely when it matters.
 */
export async function transaction(work, env) {
  const connection = await db(env).getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function close() {
  if (!pool) return;
  await pool.end();
  pool = null;
}
