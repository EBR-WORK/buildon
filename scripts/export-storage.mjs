/**
 * The files out of Supabase Storage, beside the rows.
 *
 *   npm run export:storage
 *
 * export-supabase.mjs takes the database. This takes the buckets, and the two
 * are not the same job: a row in `applications` holds a cv_path, and the PDF
 * that path names lives somewhere else entirely. Export the rows alone and
 * ten job applications come across as ten paths to nothing.
 *
 *   media         public  — whatever the admin has uploaded through the
 *                           pickers. The site's own images are in public/ and
 *                           come with the repo; these do not.
 *   applications  private — the CVs. Not reachable by URL, which is correct
 *                           and also why they need the service key to read.
 *
 * Paths are kept exactly: media/2026/<uuid>-name.pdf comes out at
 * <out>/media/2026/<uuid>-name.pdf. The cv_path in the row then still finds
 * its file after the move, without rewriting a column.
 */

import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, join } from "node:path";

const OUT = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : "supabase-export/_files";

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

const url = env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("\n  NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are both needed.\n");
  process.exit(1);
}

/* The same guard the row export has. These are CVs people sent in for a job
   and whatever the admin has uploaded; neither belongs in a git history. */
const ignore = existsSync(".gitignore") ? readFileSync(".gitignore", "utf8") : "";
const root = OUT.split("/")[0];
if (!ignore.split(/\r?\n/).some((l) => l.trim() === root || l.trim() === root + "/")) {
  console.error(`\n  ${root}/ is not in .gitignore. Add it and run this again.\n`);
  process.exit(1);
}

const headers = { apikey: key, Authorization: `Bearer ${key}` };

/** Everything under a prefix, walked — list() returns one folder at a time. */
async function walk(bucket, prefix = "") {
  const response = await fetch(`${url}/storage/v1/object/list/${bucket}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ prefix, limit: 1000, sortBy: { column: "name", order: "asc" } }),
  });
  if (!response.ok) {
    throw new Error(`list ${bucket}/${prefix}: ${response.status} ${await response.text()}`);
  }

  const entries = await response.json();
  const files = [];
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    /* A folder comes back with no id. Nothing else distinguishes the two. */
    if (entry.id === null) files.push(...(await walk(bucket, path)));
    else files.push({ path, size: entry.metadata?.size ?? 0 });
  }
  return files;
}

let count = 0;
let bytes = 0;
let failed = 0;

for (const bucket of ["media", "applications"]) {
  let files;
  try {
    files = await walk(bucket);
  } catch (error) {
    console.error(`\n   x ${bucket}: ${error.message}\n`);
    failed += 1;
    continue;
  }

  console.log(`\n   ${bucket}  ${files.length} file(s)`);

  for (const file of files) {
    const target = join(OUT, bucket, file.path);

    /* Already here and the right size: a second run after a dropped
       connection should not fetch three hundred megabytes again. */
    if (existsSync(target) && file.size && statSync(target).size === file.size) {
      count += 1;
      bytes += file.size;
      continue;
    }

    const response = await fetch(`${url}/storage/v1/object/${bucket}/${file.path}`, { headers });
    if (!response.ok) {
      console.error(`      x ${file.path} — ${response.status}`);
      failed += 1;
      continue;
    }

    mkdirSync(dirname(target), { recursive: true });
    await pipeline(Readable.fromWeb(response.body), createWriteStream(target));
    count += 1;
    bytes += statSync(target).size;
    console.log(`      ${file.path}`);
  }
}

console.log(
  `\n   ${count} file(s), ${(bytes / 1024 / 1024).toFixed(1)} MB in ${OUT}/` +
    (failed ? `\n   ${failed} failed — run it again; finished files are skipped.` : "") +
    "\n",
);
