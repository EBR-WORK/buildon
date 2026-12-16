/**
 * How many strings are still waiting to be translated.
 *
 * Prints `pending=<n>` for the workflow to read as a step output. Nothing else
 * goes to stdout, because every stdout line becomes a GitHub output line —
 * explanations belong on stderr.
 *
 * The number is written by scripts/i18n-pages.mjs at the end of every build,
 * which is the only thing that can count it accurately: it has the built site
 * in front of it. This just reads the note.
 *
 * On any doubt it answers 1, not 0. A build that was not needed costs a few
 * minutes of the month's Actions allowance; a wrong 0 leaves the site
 * half-translated with nothing scheduled to finish it and nobody looking.
 */

const say = (message) => process.stderr.write(message + "\n");

async function pendingCount() {
  /* Through our own API, as this used to go through Supabase's REST -- an
     HTTPS request for one number, rather than a database connection.
     
     Deliberately not MySQL directly. This step runs before `npm ci`, so
     mysql2 is not installed yet; installing the whole tree to read one row
     would cost more than the build it is trying to avoid. It would also mean
     putting the database password in a workflow that needs nothing else from
     the database. */
  const api = (process.env.API_URL ?? "").replace(/\/$/, "");
  const token = process.env.API_SERVICE_TOKEN;

  if (!api || !token) {
    say("The API is not configured for this workflow -- add API_URL and");
    say("API_SERVICE_TOKEN under Settings -> Secrets and variables -> Actions.");
    return 1;
  }

  let response;
  try {
    response = await fetch(`${api}/api/settings`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    say(`Could not reach the API: ${error.message}`);
    return 1;
  }

  if (!response.ok) {
    say(`The API answered ${response.status}`);
    return 1;
  }

  const body = await response.json().catch(() => null);
  const row = body?.settings?.find((entry) => entry.key === "translation_backlog");
  const raw = row ? row.value : null;

  if (raw === null || raw === undefined) {
    /* No note yet: nothing has built since this was added, so there is no way
       to know. Build once, and that build writes the note for next time. */
    say("No backlog recorded yet.");
    return 1;
  }

  const pending = Number.parseInt(raw, 10);
  if (!Number.isFinite(pending) || pending < 0) {
    say(`Backlog reads ${JSON.stringify(raw)}, which is not a count.`);
    return 1;
  }

  say(pending === 0 ? "Everything is translated." : `${pending} strings pending.`);
  return pending;
}

/* No process.exit(): it tears the process down with work still queued, which
   on some platforms aborts instead of exiting and would fail the step after
   the answer was already correct. Letting it end naturally is enough. */
process.stdout.write(`pending=${await pendingCount()}\n`);
