/**
 * Everything out of Supabase, onto disk, before it can go away.
 *
 *   npm run export:supabase
 *
 * This is step one of the move to MySQL and it is deliberately the first
 * thing, because it is the only step with a deadline somebody else controls.
 * A Supabase project that is paused, restricted or cancelled takes its data
 * with it, and this project has already been cut off once this year — a
 * month's egress spent by a dev-server poll, the admin panel and every form
 * down with it. The export is what makes the rest of the migration unhurried.
 *
 * WHAT IT TAKES, AND WHY EACH ONE
 *
 *   public.*           every row of all fifteen tables, as JSON
 *   auth.users         id, email, timestamps AND encrypted_password
 *   schema             column types, defaults, keys and indexes
 *
 * The password hashes are the part that cannot be done later. Supabase Auth
 * stores bcrypt, which is what our own login will verify against, and it is
 * the whole of "old staff passwords keep working". There is no API that hands
 * them over and no way to derive them: they come out of auth.users over a
 * direct database connection or they do not come out at all.
 *
 * They are also the most sensitive thing in the project. The file they land
 * in is written to a directory this script does not put in the repo, and
 * .gitignore is checked below rather than assumed.
 *
 * CONNECTION
 *
 * Through the pooler on 5432, not the direct host. db.<ref>.supabase.co
 * resolves to IPv6 only, and a machine with no IPv6 route gets ENOTFOUND —
 * which reads like a dead project rather than a routing problem. The pooler
 * answers on IPv4.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const OUT = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : "supabase-export";

/* ------------------------------------------------------------ environment */

if (!existsSync(".env.local")) {
  console.error("\n  .env.local not found — run this from the repo root.\n");
  process.exit(1);
}

const env = {};
for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
  const at = line.indexOf("=");
  if (at === -1 || !/^[A-Z_]+$/.test(line.slice(0, at))) continue;
  env[line.slice(0, at)] = line.slice(at + 1).replace(/^["']|["']$/g, "");
}

const url = env.SUPABASE_DB_URL;
if (!url) {
  console.error("\n  SUPABASE_DB_URL is not in .env.local.\n");
  process.exit(1);
}

/* The password may itself contain an @, so the host is after the LAST one. */
const lastAt = url.lastIndexOf("@");
const password = url.slice(url.indexOf(":", url.indexOf("//")) + 1, lastAt);
const ref = /db\.([a-z0-9]+)\.supabase\.co/.exec(url)?.[1];
if (!ref) {
  console.error("\n  Could not read the project ref out of SUPABASE_DB_URL.\n");
  process.exit(1);
}

/* ------------------------------------------------------- do not commit it */

const ignore = existsSync(".gitignore") ? readFileSync(".gitignore", "utf8") : "";
if (!ignore.split(/\r?\n/).some((line) => line.trim() === OUT || line.trim() === OUT + "/")) {
  console.error(
    `\n  ${OUT}/ is not in .gitignore.\n\n` +
      "  This export contains every lead the company has and the staff's\n" +
      "  password hashes. Add it to .gitignore and run this again.\n",
  );
  process.exit(1);
}

mkdirSync(OUT, { recursive: true });

/* ------------------------------------------------------------------- pull */

const client = new pg.Client({
  host: `aws-0-ap-south-1.pooler.supabase.com`,
  port: 5432,
  user: `postgres.${ref}`,
  password,
  database: "postgres",
  ssl: { rejectUnauthorized: false },
});

await client.connect();
console.log(`\n   connected — ${ref}\n`);

const tables = (
  await client.query(
    `select tablename from pg_tables where schemaname = 'public' order by tablename`,
  )
).rows.map((row) => row.tablename);

/* The shape, so the MySQL schema is translated from what is there rather than
   from the migrations, which record what was INTENDED at each point. */
const schema = {};
for (const table of tables) {
  const columns = await client.query(
    `select column_name, data_type, is_nullable, column_default,
            character_maximum_length, numeric_precision, numeric_scale,
            /* An identity column carries no column_default — it is declared
               GENERATED ... AS IDENTITY and shows only here. Without this the
               MySQL schema loses every AUTO_INCREMENT and eight tables come
               out needing their primary key supplied by hand. */
            is_identity, identity_generation
       from information_schema.columns
      where table_schema = 'public' and table_name = $1
      order by ordinal_position`,
    [table],
  );
  const indexes = await client.query(
    `select indexname, indexdef from pg_indexes
      where schemaname = 'public' and tablename = $1 order by indexname`,
    [table],
  );
  const keys = await client.query(
    `select con.conname, pg_get_constraintdef(con.oid) as def
       from pg_constraint con
       join pg_class rel on rel.oid = con.conrelid
       join pg_namespace n on n.oid = rel.relnamespace
      where n.nspname = 'public' and rel.relname = $1
      order by con.conname`,
    [table],
  );
  schema[table] = {
    columns: columns.rows,
    indexes: indexes.rows,
    constraints: keys.rows,
  };
}
writeFileSync(join(OUT, "_schema.json"), JSON.stringify(schema, null, 2));
console.log(`   _schema.json          ${tables.length} tables`);

/* The rows. Whole tables: the largest here is content_versions at a few
   thousand, and paging would only add a way to get it wrong. */
let total = 0;
for (const table of tables) {
  const { rows } = await client.query(`select * from public.${table}`);
  writeFileSync(join(OUT, `${table}.json`), JSON.stringify(rows, null, 1));
  total += rows.length;
  console.log(`   ${table.padEnd(22)}${String(rows.length).padStart(6)} rows`);
}

/* The accounts, hashes and all. Only the columns our own login will need —
   Supabase keeps a great deal more about a user, none of which survives the
   move and all of which would be one more copy of somebody's data on disk. */
const users = await client.query(
  `select id, email, encrypted_password, email_confirmed_at, created_at,
          last_sign_in_at, raw_user_meta_data
     from auth.users order by created_at`,
);
writeFileSync(join(OUT, "_auth_users.json"), JSON.stringify(users.rows, null, 1));

const hashed = users.rows.filter((row) => row.encrypted_password).length;
console.log(`\n   _auth_users.json      ${users.rows.length} accounts, ${hashed} with a password hash`);

await client.end();

console.log(`\n   ${total.toLocaleString()} rows in ${OUT}/\n`);
if (hashed < users.rows.length) {
  console.log(
    `   ${users.rows.length - hashed} account(s) have no hash — they signed in\n` +
      "   another way, or were invited and never set one. They will need a\n" +
      "   password reset after the move rather than a working old password.\n",
  );
}
