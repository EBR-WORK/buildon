/**
 * Apply db/mysql/schema.sql to the MySQL (or MariaDB) database in .env.local.
 *
 *   npm run mysql:apply           create what is missing
 *   npm run mysql:apply -- --drop empty it first, then create
 *
 * Hostinger's shared hosting runs MariaDB, not MySQL — measured, not assumed:
 * the server answers 12.3.4-MariaDB-log. The two are close enough that the
 * generated schema applies unchanged, and far enough apart in one place that
 * it is worth writing down: MariaDB's JSON is an alias for LONGTEXT with a
 * json_valid() check rather than a type of its own, so `content.data` and the
 * rest are stored and read as text. Nothing here depends on the native JSON
 * functions, and whatever is written later must not start to.
 *
 * --drop exists because this runs against a database that is being filled for
 * the first time, several times, while the move is rehearsed. It refuses to
 * run once the tables hold anything, so it cannot become the thing that wiped
 * the live database on the day somebody typed it out of habit.
 */

import { existsSync, readFileSync } from "node:fs";
import mysql from "mysql2/promise";

const SCHEMA = "db/mysql/schema.sql";
const drop = process.argv.includes("--drop");

if (!existsSync(SCHEMA)) {
  console.error(`\n  ${SCHEMA} not found — run npm run mysql:schema -- -w first.\n`);
  process.exit(1);
}

const env = {};
for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
  const at = line.indexOf("=");
  if (at === -1 || !/^[A-Z_]+$/.test(line.slice(0, at))) continue;
  env[line.slice(0, at)] = line.slice(at + 1).replace(/^["']|["']$/g, "");
}

for (const name of ["DB_HOST", "DB_NAME", "DB_USER", "DB_PASS"]) {
  if (!env[name]) {
    console.error(`\n  ${name} is not set in .env.local.\n`);
    process.exit(1);
  }
}

/**
 * The file, as statements.
 *
 * Comment lines are stripped BEFORE splitting, not after. Splitting first and
 * dropping the chunks that begin with "--" looks equivalent and is not: every
 * CREATE TABLE here is preceded by its own comment line, so the chunk starts
 * with a comment and the whole table goes with it. Sixteen statements turned
 * into one, no table was created, and the only errors reported were the
 * indexes complaining about tables that were never made.
 */
function statements(sql) {
  return sql
    .split(/\r?\n/)
    .filter((line) => !/^\s*--/.test(line))
    .join("\n")
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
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

if (drop) {
  const [tables] = await connection.query("show tables");
  const names = tables.map((row) => Object.values(row)[0]);

  /* Refuse once there is anything in them. The rehearsal needs to run several
     times; the day after the move, this must not be the command that works. */
  let rows = 0;
  for (const name of names) {
    const [[count]] = await connection.query(`select count(*) as n from \`${name}\``);
    rows += count.n;
  }
  if (rows > 0) {
    console.error(
      `   ${names.length} table(s) hold ${rows.toLocaleString()} row(s).\n\n` +
        "   --drop empties a database that is being filled for the first\n" +
        "   time. This one is not empty. Drop the tables by hand if that is\n" +
        "   really what you want.\n",
    );
    await connection.end();
    process.exit(1);
  }

  if (names.length) {
    await connection.query("set foreign_key_checks = 0");
    for (const name of names) await connection.query(`drop table \`${name}\``);
    await connection.query("set foreign_key_checks = 1");
    console.log(`   dropped ${names.length} empty table(s)\n`);
  }
}

let ok = 0;
let already = 0;
const failures = [];
for (const sql of statements(readFileSync(SCHEMA, "utf8"))) {
  try {
    await connection.query(sql);
    ok += 1;
  } catch (error) {
    /* Running this twice has to be safe — the move is rehearsed, and a run
       that stopped halfway has to be finishable by running it again. CREATE
       TABLE says IF NOT EXISTS and is quiet; CREATE INDEX has no such form in
       MySQL 8, so the "it is already there" case is recognised here instead of
       written into the SQL, which would then only work on MariaDB. */
    if (error.code === "ER_DUP_KEYNAME") {
      already += 1;
      continue;
    }
    failures.push({
      sql: sql.slice(0, 80).replace(/\s+/g, " "),
      message: error.message,
    });
  }
}

const [tables] = await connection.query("show tables");
console.log(
  `   ${ok} statement(s) applied` +
    (already ? `, ${already} already there` : "") +
    `, ${tables.length} table(s) in the database`,
);

if (failures.length) {
  console.log(`\n   ${failures.length} failed:\n`);
  for (const failure of failures) {
    console.log(`   x ${failure.sql}`);
    console.log(`     ${failure.message}\n`);
  }
  console.log(
    "   Fix scripts/mysql-schema.mjs and regenerate rather than editing\n" +
      "   db/mysql/schema.sql — it is generated, and a hand fix is lost on the\n" +
      "   next run.\n",
  );
}

await connection.end();
process.exit(failures.length ? 1 : 0);
