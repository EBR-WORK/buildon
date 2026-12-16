/**
 * The MySQL schema, written from what Supabase actually has.
 *
 *   npm run mysql:schema        print it
 *   npm run mysql:schema -- -w  write db/mysql/schema.sql
 *
 * Generated from supabase-export/_schema.json rather than from
 * supabase/migrations/*.sql, and the difference matters: the migrations record
 * what was intended at twenty-nine points in time, and the live database is
 * what came out of them. Two of those migrations drop and re-add policies, one
 * changes a column's default, and a hand edit in the SQL editor would appear in
 * neither. The thing being copied is the thing that exists.
 *
 * WHAT CHANGES, AND WHY
 *
 *   uuid          -> CHAR(36). Readable in a client, joins without a cast, and
 *                    the ids already exist as text in the export. BINARY(16)
 *                    is smaller and would mean converting every id on the way
 *                    in and out for a table whose largest is twenty rows.
 *   timestamptz   -> DATETIME(6), stored UTC. MySQL's TIMESTAMP converts to
 *                    the session's time zone on the way out and stops in 2038;
 *                    DATETIME does neither, so the API converts once, at the
 *                    edge, and the column holds one unambiguous instant.
 *   jsonb         -> JSON.
 *   boolean       -> TINYINT(1), which is what MySQL's BOOLEAN already is.
 *   text          -> TEXT, except where a key or an index needs a length.
 *                    InnoDB indexes at most 3072 bytes and utf8mb4 counts four
 *                    per character, so an indexed column has to say how long
 *                    it is. Those are listed in LENGTHS below, each with the
 *                    reason it is that number.
 *   identity      -> AUTO_INCREMENT.
 *
 * auth.users has no equivalent to generate, because Supabase Auth is not
 * coming with us. It is written out by hand at the top: the columns our own
 * login needs and no more, with the bcrypt hash that lets an existing password
 * keep working. Every foreign key that pointed at auth.users points at it.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const EXPORT = "supabase-export/_schema.json";
const OUT = "db/mysql/schema.sql";
const write = process.argv.includes("-w") || process.argv.includes("--write");

if (!existsSync(EXPORT)) {
  console.error(`\n  ${EXPORT} not found — run npm run export:supabase first.\n`);
  process.exit(1);
}

const schema = JSON.parse(readFileSync(EXPORT, "utf8"));

/**
 * Text columns that need a length, and why that one.
 *
 * Anything not here stays TEXT. A column only needs a length when it is in a
 * key or an index; giving every text column a guessed VARCHAR would turn a
 * silent truncation into the normal case.
 */
const LENGTHS = {
  "content.key": [64, "a section name: home, products, blog"],
  "content_versions.key": [64, "the same section name, in the history table"],
  "places.name": [120, "a branch: Mumbai, Pune"],
  "settings.key": [64, "a setting name"],
  "translations.source_hash": [64, "sha256, hex, always exactly 64"],
  "translations.locale": [8, "mr, hi, te, kn"],
  "profiles.role": [32, "one of seven words, and CHECKed below"],
  "enquiries.status": [32, "one of a handful"],
  "enquiries.priority": [16, "low / normal / high"],
  "applications.status": [32, "one of a handful"],
  "access_requests.status": [32, "pending / approved / refused"],
  "lead_tasks.status": [32, "one of a handful"],
  "admin_invites.email": [200, "an address, same cap the insert policy used"],
  /* These four are TEXT in Postgres and carry a default. MySQL will not put a
     default on a TEXT column at all — the CREATE fails — so each becomes a
     VARCHAR long enough for the words it is allowed to hold. */
  "admin_invites.role": [32, "one of seven role words, and CHECKed below"],
  /* Both hold one of three words — leads, applications, unassigned — and both
     are part of a primary key, which is what forces the length. */
  "notification_dismissed.stream": [32, "leads / applications / unassigned"],
  "notification_reads.stream": [32, "leads / applications / unassigned"],
  "profiles.email": [200, "an address"],
  "access_requests.email": [200, "an address"],
};

/** Postgres default -> MySQL default, or null for "drop it". */
function defaultFor(column, table) {
  const value = column.column_default;
  if (!value) return null;
  if (/nextval|identity/i.test(value)) return null;
  if (value === "now()") return "CURRENT_TIMESTAMP(6)";
  if (value === "true") return "1";
  if (value === "false") return "0";
  if (value === "'{}'::jsonb") return "('{}')";
  const quoted = /^'(.*)'::(text|character varying)$/.exec(value);
  if (quoted) return `'${quoted[1].replace(/'/g, "''")}'`;
  const stamp = /^'([^']+)'::timestamp/.exec(value);
  if (stamp) return `'${stamp[1].replace(/\+00$/, "")}'`;
  console.warn(`   ? ${table}.${column.column_name}: default ${value} left out`);
  return null;
}

function typeFor(column, table) {
  const key = `${table}.${column.column_name}`;
  switch (column.data_type) {
    case "uuid":
      return "CHAR(36)";
    case "timestamp with time zone":
      return "DATETIME(6)";
    case "jsonb":
      return "JSON";
    case "boolean":
      return "TINYINT(1)";
    case "integer":
      return "INT";
    case "bigint":
      return "BIGINT";
    case "date":
      return "DATE";
    case "text":
      if (LENGTHS[key]) return `VARCHAR(${LENGTHS[key][0]})`;
      /* Caught here rather than by MySQL at import time, where the message is
         "BLOB/TEXT column can't have a default value" and says no more. */
      if (column.column_default) {
        console.error(
          `\n  ${key} is TEXT and has a default. MySQL refuses that.\n` +
            "  Give it a length in LENGTHS, with the reason.\n",
        );
        process.exit(1);
      }
      return "TEXT";
    default:
      console.warn(`   ? ${key}: ${column.data_type} has no mapping`);
      return "TEXT";
  }
}

/* Which column is the identity, so it becomes AUTO_INCREMENT. */
const identityOf = (table) =>
  schema[table].columns.find(
    (c) => c.is_identity === "YES" || /nextval/i.test(c.column_default ?? ""),
  )?.column_name ?? null;

/* Identifiers, quoted. MySQL has a long list of reserved words and this
   schema uses three of them as column names — key, status, role — so
   PRIMARY KEY (key) is a syntax error rather than a key. Everything gets
   backticks rather than only the words that need them today. */
const q = (name) => "`" + name.trim().replace(/`/g, "") + "`";
const cols = (list) => list.split(",").map(q).join(", ");

/**
 * Postgres constraint text -> MySQL, or null when it does not travel.
 *
 * Parsed into its parts and rebuilt rather than rewritten in place: the
 * Postgres text is unquoted, and a regex that adds backticks to it has to know
 * where the identifiers end, which is the same work with more ways to be
 * wrong.
 */
function constraintFor(def, table) {
  const pk = /^PRIMARY KEY \((.+)\)$/.exec(def);
  if (pk) return `PRIMARY KEY (${cols(pk[1])})`;

  const unique = /^UNIQUE \((.+)\)$/.exec(def);
  if (unique) return `UNIQUE (${cols(unique[1])})`;

  const fk = /^FOREIGN KEY \((.+?)\) REFERENCES ([\w.]+)\((.+?)\)(.*)$/s.exec(def);
  if (fk) {
    /* auth.users becomes our own users table; everything else keeps its name. */
    const target = fk[2] === "auth.users" ? "users" : fk[2];
    const actions = fk[4].trim().replace(/\s+/g, " ");
    return (
      `FOREIGN KEY (${cols(fk[1])}) REFERENCES ${q(target)} (${cols(fk[3])})` +
      (actions ? ` ${actions}` : "")
    );
  }

  if (def.startsWith("CHECK")) {
    /* ANY (ARRAY[...]) is Postgres; MySQL wants IN (...). The casts go too. */
    const list = /= ANY \(ARRAY\[(.+?)\]\)/s.exec(def);
    if (list) {
      const column = /\(\((\w+) =/.exec(def)?.[1];
      const values = list[1]
        .split(",")
        .map((v) => v.trim().replace(/::text$/, ""))
        .join(", ");
      if (column) return `CHECK (${q(column)} IN (${values}))`;
    }
    console.warn(`   ? ${table}: CHECK not translated — ${def.slice(0, 60)}`);
    return null;
  }
  return null;
}

const lines = [];
const say = (text = "") => lines.push(text);

say("-- Buildon — the MySQL schema.");
say("--");
say("-- Generated by scripts/mysql-schema.mjs from the live Supabase schema,");
say("-- not from supabase/migrations/*.sql: the migrations say what was intended");
say("-- at twenty-nine points in time, and this says what is there. Regenerate");
say("-- rather than hand-edit, and change the script if the output is wrong.");
say("--");
say("-- utf8mb4 throughout. The content is Marathi, Hindi, Telugu and Kannada,");
say("-- and MySQL's older 'utf8' is three bytes and cannot hold all of it.");
say("");
say("SET NAMES utf8mb4;");
say("SET time_zone = '+00:00';");
say("");
say("-- ---------------------------------------------------------------- users");
say("--");
say("-- What is left of Supabase Auth: the columns our own login needs.");
say("--");
say("-- encrypted_password is bcrypt, carried across exactly as it is. That is");
say("-- what makes an existing staff password keep working — bcrypt.compare in");
say("-- Node, password_verify in PHP, both read the same $2a$ string. Every");
say("-- account in the export has one.");
say("--");
say("-- No email verification columns and no provider columns: nothing here");
say("-- signs in any way but email and password, and a column that is always");
say("-- the same value is a question nobody has to answer twice.");
say("--");
say("-- The three reset_ columns have no counterpart in Supabase, which held");
say("-- recovery tokens inside auth and never showed them to us. A password");
say("-- reset needs somewhere to remember one request, so it is here.");
say("--");
say("-- reset_token is a SHA-256 of the token, not the token. Anyone who can");
say("-- read this table can read every password hash in it, so that is not the");
say("-- threat; what it stops is a leaked BACKUP handing over live reset links,");
say("-- which would let somebody take an account over rather than only try to.");
say("--");
say("-- reset_sent_at exists to be compared against, not to be read: it is the");
say("-- whole of the rate limit on a form anybody can submit. Supabase capped");
say("-- auth mail per project, 30 an hour; this caps per address instead, so");
say("-- one person pressing a button cannot use up everybody else's reset.");
say("");
say("CREATE TABLE IF NOT EXISTS `users` (");
say("  `id`                 CHAR(36)     NOT NULL,");
say("  `email`              VARCHAR(200) NOT NULL,");
say("  `encrypted_password` CHAR(60)         NULL,");
say("  `created_at`         DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),");
say("  `last_sign_in_at`    DATETIME(6)      NULL,");
say("  `reset_token`        CHAR(64)         NULL,");
say("  `reset_expires`      DATETIME(6)      NULL,");
say("  `reset_sent_at`      DATETIME(6)      NULL,");
say("  PRIMARY KEY (`id`),");
say("  UNIQUE KEY `users_email` (`email`),");
say("  KEY `users_reset_token` (`reset_token`)");
say(") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;");
say("");

/* Tables in dependency order, so a foreign key never names a table that is not
   there yet. Worked out from the constraints rather than listed by hand. */
const remaining = new Set(Object.keys(schema));
const ordered = [];
while (remaining.size) {
  let moved = false;
  for (const table of [...remaining].sort()) {
    const needs = schema[table].constraints
      .filter((c) => c.def.startsWith("FOREIGN KEY"))
      .map((c) => /REFERENCES ([\w.]+)\(/.exec(c.def)?.[1])
      .filter((name) => name && name !== "auth.users" && name !== table);
    if (needs.every((name) => !remaining.has(name))) {
      ordered.push(table);
      remaining.delete(table);
      moved = true;
    }
  }
  /* A cycle: emit what is left and let the FKs be added afterwards. */
  if (!moved) {
    ordered.push(...[...remaining].sort());
    break;
  }
}

for (const table of ordered) {
  const { columns, constraints } = schema[table];
  const identity = identityOf(table);

  say(`-- ${"-".repeat(Math.max(0, 66 - table.length))} ${table}`);
  say(`CREATE TABLE IF NOT EXISTS \`${table}\` (`);

  const parts = [];
  for (const column of columns) {
    const type = typeFor(column, table);
    const nullable = column.is_nullable === "YES" ? "    NULL" : "NOT NULL";
    const auto = column.column_name === identity ? " AUTO_INCREMENT" : "";
    const value = auto ? null : defaultFor(column, table);
    parts.push(
      `  \`${column.column_name}\` ${type} ${nullable}` +
        (value ? ` DEFAULT ${value}` : "") +
        auto,
    );
  }

  /* A TEXT column inside a key is "BLOB/TEXT column used in key
     specification without a key length", and MySQL only says it at import —
     by which time the other fourteen tables are already there and the error
     names a column rather than the reason. Caught here instead, with the fix
     named: notification_dismissed.stream was found this way. */
  const keyed = new Set();
  for (const constraint of constraints) {
    if (!/^(PRIMARY KEY|UNIQUE|FOREIGN KEY)/.test(constraint.def)) continue;
    const inside = /\(([^)]+)\)/.exec(constraint.def)?.[1] ?? "";
    for (const name of inside.split(",")) keyed.add(name.trim());
  }
  for (const index of schema[table].indexes) {
    const inside = /\((.+)\)$/.exec(index.indexdef)?.[1] ?? "";
    for (const name of inside.split(",")) {
      keyed.add(name.trim().replace(/\s+(ASC|DESC)$/i, ""));
    }
  }
  for (const name of keyed) {
    const column = columns.find((c) => c.column_name === name);
    if (column && column.data_type === "text" && !LENGTHS[`${table}.${name}`]) {
      console.error(
        `\n  ${table}.${name} is TEXT and is part of a key.\n` +
          "  MySQL cannot index that without a length. Add it to LENGTHS,\n" +
          "  with the reason it is that number.\n",
      );
      process.exit(1);
    }
  }

  for (const constraint of constraints) {
    const translated = constraintFor(constraint.def, table);
    if (translated) parts.push(`  ${translated}`);
  }

  say(parts.join(",\n"));
  say(") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;");

  /* Non-unique indexes, which MySQL takes after the table rather than inside
     it. The primary key's own index is skipped: MySQL makes it. */
  for (const index of schema[table].indexes) {
    if (/UNIQUE/i.test(index.indexdef)) continue;
    const cols = /\((.+)\)$/.exec(index.indexdef)?.[1];
    if (!cols) continue;
    const names = cols.split(",").map((c) => c.trim().replace(/\s+(ASC|DESC)$/i, ""));
    const pk = constraints.find((c) => c.def.startsWith("PRIMARY KEY"));
    const pkCols = pk ? /\((.+)\)/.exec(pk.def)?.[1].split(",").map((c) => c.trim()) : [];
    if (pkCols && names.join() === pkCols.join()) continue;
    const name = index.indexname.replace(/^idx_/, "");
    say(
      `CREATE INDEX \`${name}\` ON \`${table}\` (` +
        names.map((c) => `\`${c}\``).join(", ") +
        ");",
    );
  }
  say("");
}

const sql = lines.join("\n");

if (!write) {
  console.log(sql);
  console.log(`\n-- ${ordered.length} tables. Pass -w to write ${OUT}.`);
} else {
  mkdirSync("db/mysql", { recursive: true });
  writeFileSync(OUT, sql);
  console.log(`\n   ${OUT} — ${ordered.length} tables, ${lines.length} lines\n`);
}
