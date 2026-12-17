/**
 * Keep content/*.json in step with the database while you work.
 *
 *   npm run db:watch
 *
 * Started automatically by `npm run dev`, so saving in the admin panel shows up
 * on localhost a few seconds later with nothing to run by hand. The files are
 * imported by src/lib/cms/published.ts, so rewriting one is a change in the
 * module graph and the dev server hot-reloads the page itself.
 *
 * Polling, not a subscription: Supabase Realtime would be instant, but it needs
 * replication switched on for the table and a socket held open, which is a lot
 * of moving parts for a few seconds' difference on a tool one person uses at a
 * time. Five seconds is below the threshold where anyone reaches for refresh.
 *
 * What a tick costs is the part to be careful about. This used to read the
 * whole content table every five seconds — 0.8 MB a tick, 0.58 GB an hour,
 * which spends a free tier's 5 GB monthly egress in a working day and gets the
 * project cut off mid-sentence. It now asks for timestamps and reads the
 * content only when one has moved, so an idle watcher costs about 400 bytes a
 * tick and a day of it is a few megabytes.
 */

import { pull } from "./lib/pull.mjs";

/* The banner says "the database", not "Supabase". It said Supabase until the
   content moved, and pull.mjs picks MySQL whenever DB_* is set -- a dev tool
   naming the wrong database is how an afternoon goes looking in the wrong
   place. */
const EVERY_MS = Number(process.env.DB_WATCH_INTERVAL ?? 5000);

const stamp = () =>
  new Date().toLocaleTimeString("en-GB", { hour12: false });

console.log(`Watching the database for content changes — every ${EVERY_MS / 1000}s. Ctrl-C to stop.\n`);

/* Remembered so the same outage is not reported on every tick: a dev server
   left running overnight should not produce a thousand identical lines. */
let lastProblem = null;

/**
 * Backing off when the database is refusing, instead of asking anyway.
 *
 * The account is allowed 500 MySQL connections an hour, and when that runs out
 * every connection is refused until the hour turns over. A watcher that keeps
 * asking every five seconds through that is 720 more refusals an hour, for a
 * database that has already said no -- and it is asking on behalf of a person
 * who has gone to make tea.
 *
 * It is a reconnection that costs, not this file's poll: the pool in pull.mjs
 * holds one connection and reuses it, so a working watcher does not spend the
 * budget at all. This is for when that connection is gone and a new one is
 * what is being refused.
 *
 * Doubling from half a minute to ten, which is the shape of the problem: the
 * things that cause it -- an hourly cap, a network away, a database restarting
 * -- are all measured in minutes, and none is helped by being asked sooner.
 */
const BACKOFF_FROM = 30_000;
const BACKOFF_TO = 600_000;
let backoff = 0;
let quietUntil = 0;

async function tick() {
  if (Date.now() < quietUntil) return;

  try {
    const { ok, reason, written } = await pull({ onlyIfChanged: true });

    if (!ok) {
      backoff = backoff === 0 ? BACKOFF_FROM : Math.min(backoff * 2, BACKOFF_TO);
      quietUntil = Date.now() + backoff;
      if (reason !== lastProblem) {
        console.warn(`${stamp()}  ${reason}`);
        console.warn(`${stamp()}  asking again in ${backoff / 1000}s`);
        lastProblem = reason;
      }
      return;
    }

    backoff = 0;
    quietUntil = 0;

    if (lastProblem) {
      console.log(`${stamp()}  reading the database again`);
      lastProblem = null;
    }

    if (written.length > 0) {
      console.log(`${stamp()}  updated ${written.join(", ")} — the page should reload`);
    }
  } catch (error) {
    /* A thrown error here is usually the network going away mid-request. Worth
       one line, never worth stopping the watcher an editor is relying on --
       and backed off the same way, because a thrown one costs what a returned
       one costs. */
    backoff = backoff === 0 ? BACKOFF_FROM : Math.min(backoff * 2, BACKOFF_TO);
    quietUntil = Date.now() + backoff;
    const message = error instanceof Error ? error.message : String(error);
    if (message !== lastProblem) {
      console.warn(`${stamp()}  ${message}`);
      console.warn(`${stamp()}  asking again in ${backoff / 1000}s`);
      lastProblem = message;
    }
  }
}

await tick();
setInterval(() => void tick(), EVERY_MS);
