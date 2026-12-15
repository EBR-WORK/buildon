/**
 * The data, from the Supabase export into MySQL.
 *
 *   npm run move            load everything
 *   npm run move -- --check count both sides, write nothing
 *
 * Reads supabase-export/, not Supabase. The export is a file on disk that
 * cannot be paused, restricted or rate-limited halfway through, and this
 * script will be run several times — a rehearsal, then another after the
 * things the rehearsal finds, then the real one. Pointing it at a live
 * database would make each of those a different load.
 *
 * WHAT IT REPLACES
 *
 * Every table it loads is emptied first. That is the point: it is a move, run
 * repeatedly until it is right, and a load that appended would make the second
 * run wrong in a way the row counts would not show. Nothing here merges.
 *
 * ORDER
 *
 * users first, because almost everything references it, then the tables in
 * the order the schema creates them. Emptying goes the other way, with the
 * foreign key checks off, because a parent cannot be emptied while a child
 * still points at it.
 *
 * TYPES
 *
 * Three conversions, each because the two databases disagree:
 *
 *   timestamps  Postgres hands out "2026-10-19T07:33:12.366Z"; MySQL's
 *               DATETIME(6) wants "2026-10-19 07:33:12.366000" and has no
 *               time zone of its own, so everything is stored UTC and the
 *               reading end converts. The Z is dropped, not ignored.
 *   booleans    true/false -> 1/0.
 *   JSON        Postgres jsonb comes back parsed; MySQL takes a string. On
 *               MariaDB the column is LONGTEXT with a json_valid() check, so
 *               an object passed through unstringified would be stored as
 *               "[object Object]" and pass nothing.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import mysql from "mysql2/promise";

const EXPORT = "supabase-export";
const checkOnly = process.argv.includes("--check");

if (!existsSync(join(EXPORT, "_auth_users.json"))) {
  console.error(`\n  ${EXPORT}/ is not there — run npm run export:supabase first.\n`);
  process.exit(1);
}

const env = {};
for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
  const at = line.indexOf("=");
  if (at === -1 || !/^[A-Z_]+$/.test(line.slice(0, at))) continue;
  env[line.slice(0, at)] = line.slice(at + 1).replace(/^["']|["']$/g, "");
}

/* users is not in the export under that name — it is auth.users, and only the
   columns our own login needs come across. The rest follow the schema's
   creation order so a foreign key never arrives before its parent. */
const ORDER = [
  "places",
  "access_requests",
  "admin_invites",
  "applications",
  "content",
  "content_versions",
  "profiles",
  "settings",
  "translations",
  "enquiries",
  "enquiry_notes",
  "lead_events",
  "lead_tasks",
  "notification_dismissed",
  "notification_reads",
];

const USER_COLUMNS = ["id", "email", "encrypted_password", "created_at", "last_sign_in_at"];

/** One Postgres value, as MySQL wants it. */
function value(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === "boolean") return input ? 1 : 0;
  if (input instanceof Date) return input.toISOString().slice(0, 23).replace("T", " ");
  if (typeof input === "object") return JSON.stringify(input);
  if (typeof input === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(input)) {
    /* "2026-10-19T07:33:12.366Z" -> "2026-10-19 07:33:12.366". Stored UTC,
       which is what the schema's SET time_zone = '+00:00' assumes. */
    return input.slice(0, 23).replace("T", " ");
  }
  return input;
}

const connection = await mysql.createConnection({
  host: env.DB_HOST,
  port: Number(env.DB_PORT ?? 3306),
  user: env.DB_USER,
  password: env.DB_PASS,
  database: env.DB_NAME,
  connectTimeout: 20000,
});

const [[server]] = await connection.query("select version() as v");
console.log(`\n   ${env.DB_HOST} / ${env.DB_NAME} — ${server.v}\n`);

/** Rows for a table, as the export holds them. */
const rowsFor = (table) => {
  const file = join(EXPORT, table === "users" ? "_auth_users.json" : `${table}.json`);
  if (!existsSync(file)) return null;
  const rows = JSON.parse(readFileSync(file, "utf8"));
  if (table !== "users") return rows;
  return rows.map((row) => Object.fromEntries(USER_COLUMNS.map((c) => [c, row[c] ?? null])));
};

const tables = ["users", ...ORDER];

if (checkOnly) {
  console.log("   table                    export      in db");
  let same = 0;
  for (const table of tables) {
    const expected = rowsFor(table)?.length ?? 0;
    const [[found]] = await connection.query(`select count(*) as n from \`${table}\``);
    const match = expected === found.n;
    if (match) same += 1;
    console.log(
      `   ${table.padEnd(24)}${String(expected).padStart(6)}${String(found.n).padStart(11)}` +
        (match ? "" : "   <- differs"),
    );
  }
  console.log(`\n   ${same} of ${tables.length} match\n`);
  await connection.end();
  process.exit(same === tables.length ? 0 : 1);
}

/* Empty, children first. Foreign key checks go off for this and come back on
   straight after: with them on there is no order that works, because
   profiles.id points at users.id and users is also a parent of everything
   else. */
await connection.query("set foreign_key_checks = 0");
for (const table of [...tables].reverse()) {
  await connection.query(`delete from \`${table}\``);
}
await connection.query("set foreign_key_checks = 1");
console.log(`   emptied ${tables.length} table(s)\n`);

let total = 0;
const problems = [];

for (const table of tables) {
  const rows = rowsFor(table);
  if (rows === null) {
    problems.push(`${table}: no file in ${EXPORT}/`);
    continue;
  }
  if (rows.length === 0) {
    console.log(`   ${table.padEnd(24)}     0`);
    continue;
  }

  const columns = Object.keys(rows[0]);
  const sql =
    `insert into \`${table}\` (${columns.map((c) => `\`${c}\``).join(", ")}) values ?`;

  /* In chunks: one insert of eighteen thousand translations is a single
     packet the server may refuse, and the limit is not ours to set. */
  const size = 500;
  for (let at = 0; at < rows.length; at += size) {
    const chunk = rows.slice(at, at + size).map((row) => columns.map((c) => value(row[c])));
    try {
      await connection.query(sql, [chunk]);
    } catch (error) {
      problems.push(`${table} rows ${at}-${at + chunk.length}: ${error.message}`);
      break;
    }
  }

  const [[count]] = await connection.query(`select count(*) as n from \`${table}\``);
  total += count.n;
  console.log(
    `   ${table.padEnd(24)}${String(count.n).padStart(6)}` +
      (count.n === rows.length ? "" : `   <- expected ${rows.length}`),
  );
}

console.log(`\n   ${total.toLocaleString()} row(s) loaded`);

if (problems.length) {
  console.log(`\n   ${problems.length} problem(s):\n`);
  for (const problem of problems) console.log(`   x ${problem}`);
  console.log("");
}

await connection.end();
process.exit(problems.length ? 1 : 0);
