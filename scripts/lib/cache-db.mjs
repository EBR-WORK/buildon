/**
 * Where the translation cache lives.
 *
 * MySQL when it is configured, Supabase otherwise -- the same rule as
 * scripts/lib/pull.mjs and for the same reason: a build has to read the cache
 * from wherever the site is writing it, and during the migration that is MySQL
 * here and Supabase on the live build. Nothing chooses; the credentials do.
 *
 * Three operations, which is all the translation run needs:
 *
 *   read()          every cached row for the locales asked for
 *   write(rows)     new translations, without flattening a human correction
 *   backlog(n)      the count the daily job reads to decide whether to build
 *
 * WHY `overwrite` IS A PARAMETER AND NOT A POLICY
 *
 * Normally a row that already exists is the answer and must not be touched: a
 * translation somebody opened the table and fixed by hand is the authority on
 * what that sentence says, and a machine must not drive over it. On --again
 * and --stale the whole point is that the row is no longer the answer. So the
 * caller decides, and both stores have to mean the same thing by it -- which
 * is `ignoreDuplicates` in PostgREST and the difference between `insert
 * ignore` and `on duplicate key update` in MySQL.
 */

import mysql from "mysql2/promise";
import { createClient } from "@supabase/supabase-js";

const looksMock = (value) => !value || /mock|replace-me/i.test(value);

/** The MySQL connection from the environment, or null if it is not all there. */
export function mysqlConfig(env) {
  const db = {
    host: env.DB_HOST,
    port: Number(env.DB_PORT ?? 3306) || 3306,
    user: env.DB_USER,
    password: env.DB_PASS,
    database: env.DB_NAME,
  };
  /* All four or none. Half a connection is a typo, and quietly falling back to
     Supabase would translate against a different database's cache -- which
     during the migration holds different rows. */
  const ready =
    !looksMock(db.host) && !looksMock(db.user) && !looksMock(db.password) && !looksMock(db.database);
  return ready ? db : null;
}

/* ---------------------------------------------------------------- mysql */

function mysqlStore(config, locales) {
  /* One connection for the whole run, opened on first use. A translation run
     reads once, then writes a batch at a time for as long as the quota lasts;
     reconnecting per batch would spend the account's 500 connections an hour
     on handshakes. */
  let connection = null;
  const connect = async () => {
    connection ??= await mysql.createConnection({ ...config, connectTimeout: 15_000 });
    return connection;
  };

  return {
    what: `MySQL (${config.database})`,

    async read() {
      const db = await connect();
      /* Not paged. PostgREST caps a response at a thousand rows, which is why
         the Supabase side below pages and why getting that wrong once read
         2,158 Hindi rows as 2,000; MySQL has no such cap and hands back the
         whole result. Ordered anyway, so two runs read the cache in the same
         order and a bug in anything downstream is reproducible. */
      const [rows] = await db.query(
        "select source, translated, locale, provider, updated_at from translations " +
          `where locale in (${locales.map(() => "?").join(",")}) order by source_hash`,
        locales,
      );
      return rows;
    },

    async write(rows, overwrite) {
      if (rows.length === 0) return;
      const db = await connect();
      const values = rows.map((row) => [
        row.source_hash,
        row.locale,
        row.source,
        row.translated,
        row.provider,
      ]);
      /* `insert ignore` is ignoreDuplicates: the row that is there wins.
         `on duplicate key update` is the --again case, where it must not. */
      const sql =
        "insert " +
        (overwrite ? "" : "ignore ") +
        "into translations (source_hash, locale, source, translated, provider, updated_at) " +
        "values " +
        values.map(() => "(?, ?, ?, ?, ?, utc_timestamp(6))").join(", ") +
        (overwrite
          ? " on duplicate key update translated = values(translated), " +
            "provider = values(provider), updated_at = utc_timestamp(6)"
          : "");
      await db.query(sql, values.flat());
    },

    async backlog(pending) {
      const db = await connect();
      await db.query(
        "insert into settings (`key`, `value`, updated_at) values ('translation_backlog', ?, utc_timestamp(6)) " +
          "on duplicate key update `value` = values(`value`), updated_at = utc_timestamp(6)",
        [String(pending)],
      );
    },

    async close() {
      await connection?.end().catch(() => {});
      connection = null;
    },
  };
}

/* ------------------------------------------------------------- supabase */

function supabaseStore(url, key, locales) {
  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    what: "Supabase",

    async read() {
      const out = [];
      /* In pages: PostgREST caps a response, and asking for six thousand rows
         in one go silently returns the first thousand.

         The order() is not decoration -- without it this reads the cache
         WRONG. Postgres makes no promise about row order absent an ORDER BY,
         so each range() is free to return a different slice of the same set:
         pages overlap, other rows never appear, and the result is an
         incomplete lookup with no error anywhere. Measured on this project:
         2,158 Hindi rows read as 2,000.

         The damage is invisible in the worst way. Every missing row is a
         string that stays English on the page while sitting translated in the
         database, and WHICH strings go missing changes between runs -- so a
         page can look fine, then lose a paragraph on the next build for no
         reason a person could see. source_hash is the primary key, so ordering
         by it is stable and unique, which is what makes the paging total. */
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("translations")
          .select("source, translated, locale, provider, updated_at")
          .in("locale", locales)
          .order("source_hash", { ascending: true })
          .range(from, from + 999);

        if (error) {
          throw new Error(
            /schema cache|does not exist/i.test(error.message)
              ? "The translations table is missing. Run supabase/migrations/0008_translations.sql."
              : `Could not read the cache — ${error.message}`,
          );
        }
        if (!data?.length) break;
        out.push(...data);
        if (data.length < 1000) break;
      }
      return out;
    },

    async write(rows, overwrite) {
      if (rows.length === 0) return;
      const { error } = await supabase.from("translations").upsert(rows, {
        onConflict: "source_hash,locale",
        ignoreDuplicates: !overwrite,
      });
      if (error) throw new Error(error.message);
    },

    async backlog(pending) {
      const { error } = await supabase
        .from("settings")
        .upsert({ key: "translation_backlog", value: String(pending) }, { onConflict: "key" });
      if (error) throw new Error(error.message);
    },

    async close() {},
  };
}

/**
 * The store to use, or null when neither database is configured.
 *
 * The caller decides what "neither" costs: for a translation run it is fatal
 * on a build server and a warning on a laptop.
 */
export function cacheStore(env, locales) {
  const config = mysqlConfig(env);
  if (config) return mysqlStore(config, locales);

  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
  if (looksMock(url) || looksMock(key)) return null;

  return supabaseStore(url, key, locales);
}
