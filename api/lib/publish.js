/**
 * Asking for a rebuild when the content changes.
 *
 * Replaces the `content_autopublish` trigger from migration 0017, and keeps
 * its reasoning rather than only its effect. The reasoning, in short: the site
 * is a static export, so a save and a publish are two different things, and
 * the Publish button that bridged them was a question put to every editor --
 * "is this the moment?" -- that several of them pressed to find out what it
 * did. So the bridge is here instead. An edit asks for a rebuild, and the
 * rebuild happens a few minutes later without anybody deciding.
 *
 * WHY THE HOOK IS A DIFFERENT SETTING NOW
 *
 * The trigger read `netlify_build_hook`, and that row still holds the hook for
 * the LIVE site. Reading it here would mean a save in the new panel deploys
 * the old one -- a live deploy nobody asked for, while the live site is still
 * meant to be running untouched on Supabase. So this reads `build_hook`, which
 * starts empty. Setting it is the switchover, and until it is set nothing is
 * called. `netlify_build_hook` is left exactly where it is.
 *
 * The name is no longer a host's. Nothing here is specific to one: the site is
 * a folder of HTML, and every host that builds from a repository offers the
 * same thing under its own name.
 */

import { one, run } from "./db.js";

export const HOOK_KEY = "build_hook";
export const COOLDOWN_KEY = "autopublish_cooldown_minutes";
export const LAST_KEY = "autopublish_last_request";

/** The cooldown, in minutes. Ten unless somebody has tuned it. */
async function cooldownMinutes(env) {
  const row = await one("select `value` from settings where `key` = ?", [COOLDOWN_KEY], env);
  const minutes = Number(row?.value);
  /* A nonsense value must not mean "no cooldown". Somebody clearing this field
     in the panel should get the default back, not a build per keystroke. */
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : 10;
}

/**
 * Ask the host to rebuild, at most once per cooldown.
 *
 * Returns what it did, so a caller can log it. Never throws: the content is
 * already saved by the time this runs, and an editor's save must not fail
 * because a third party did.
 */
export async function requestRebuild(env, now = new Date()) {
  const hook = await one("select `value` from settings where `key` = ?", [HOOK_KEY], env);
  const url = hook?.value?.trim();
  if (!url) {
    /* No hook means nobody has connected a host yet. Not an error -- the panel
       works perfectly well without one -- but said out loud, because a save
       that quietly publishes nothing and a save that publishes look identical
       from the editor's chair. */
    return { asked: false, why: `no ${HOOK_KEY} set, so nothing was asked to rebuild` };
  }

  const minutes = await cooldownMinutes(env);
  const cutoff = new Date(now.getTime() - minutes * 60_000).toISOString();
  const stamp = now.toISOString();

  /* The row has to exist for the claim below to be able to win it: an UPDATE
     matching nothing is indistinguishable from an UPDATE held by the cooldown,
     so a missing row would mean no rebuild is ever asked for again, silently
     and for ever. 0017 inserted it; a database built from the schema alone,
     or one where somebody tidied the row away, has no such guarantee.

     1970 so the first claim always wins. `insert ignore` rather than a read
     first, because two callers arriving together would both find it absent. */
  await run(
    "insert ignore into settings (`key`, `value`, updated_at) " +
      "values (?, '1970-01-01T00:00:00.000Z', utc_timestamp(6))",
    [LAST_KEY],
    env,
  );

  /* One statement, so two saves landing together cannot both win it. The
     trigger read the timestamp and then wrote it, which in Postgres was
     serialised for free by the statement-level trigger; here it would be a
     race that shows up only when two editors save at once.

     The comparison is on the stored text. Everything written from here on is
     a strict ISO stamp, which sorts correctly against itself; the one legacy
     value Supabase left behind ("2026-10-29 10:24:20Z", a space where the T
     belongs) sorts just before an ISO stamp of the same second, so at worst it
     permits one extra build the first time and is never read again. */
  const won = await run(
    "update settings set `value` = ?, updated_at = utc_timestamp(6) " +
      "where `key` = ? and `value` < ?",
    [stamp, LAST_KEY, cutoff],
    env,
  );

  if (won.affectedRows === 0) {
    /* Already asked recently. The build that is coming reads the content when
       it runs, not when it was asked for, so this save is in it regardless. */
    return { asked: false, why: `asked within the last ${minutes} minute(s) already` };
  }

  return post(url, env);
}

/**
 * Is this hook GitHub's dispatch endpoint?
 *
 * By host, not by a substring of the whole URL: a Netlify hook with
 * `api.github.com` sitting in its query string is not GitHub, and a check
 * that cannot tell the difference sends the wrong body to both.
 */
function isGitHub(url) {
  try {
    return new URL(url).hostname === "api.github.com";
  } catch {
    return false;
  }
}

/**
 * The call itself. Never throws.
 *
 * Shared by the automatic ask and the Publish button, so the two cannot send
 * different bodies to the same host and behave differently for reasons nobody
 * can see.
 */
async function post(url, env) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        /* Some targets need to know who is calling -- a GitHub dispatch, for
           one, refuses an unauthenticated POST. A plain build hook needs no
           token and gets no header.
           
           This is also why the browser cannot do the asking any more: the
           token would have to be in the page, which is to say in the hands of
           everybody who can open the panel. */
        ...(env.BUILD_HOOK_TOKEN ? { Authorization: `Bearer ${env.BUILD_HOOK_TOKEN}` } : {}),
        /* GitHub's API refuses a request with no User-Agent, and Node sends
           none. A generic name: who is calling is the token's business. */
        "User-Agent": "buildon-api",
        Accept: "application/vnd.github+json",
      },
      /* Two hosts, two bodies, and they are not interchangeable.

         GitHub's dispatch endpoint permits `event_type` and `client_payload`
         and REFUSES anything else outright: 422, "not permitted keys", and no
         build. Netlify's hook is the opposite -- it ignores what it does not
         know and shows `trigger_title` in its deploy log, which is the
         difference between a mystery build and an obvious one.

         So the body follows the host rather than trying to please both. The
         `ref` matters: the workflow reads `client_payload.ref` to decide what
         to build, and without it falls back to a repository variable -- which
         is how a dispatch quietly builds the wrong branch. */
      body: JSON.stringify(
        isGitHub(url)
          ? {
              event_type: "content-changed",
              ...(env.BUILD_BRANCH ? { client_payload: { ref: env.BUILD_BRANCH } } : {}),
            }
          : {
              trigger: "content-changed",
              trigger_title: "Published from the admin panel",
              event_type: "content-changed",
            },
      ),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      return {
        asked: true,
        ok: false,
        why: `the host refused: ${response.status} ${(await response.text()).slice(0, 200)}`,
      };
    }
    return { asked: true, ok: true };
  } catch (error) {
    /* The stamp has already been written, so a failed ask costs one cooldown
       before the next save tries again. Better than the reverse: rolling it
       back would let a host that is down be hammered once per save. */
    return { asked: true, ok: false, why: error.message };
  }
}

/**
 * Ask now, cooldown or no cooldown.
 *
 * For the Publish button, which is a person saying "this moment, please".
 * The cooldown exists to stop an editing session becoming a build per save --
 * it was never meant to tell somebody who asked on purpose to come back in
 * nine minutes.
 *
 * The stamp is still written, so an automatic ask does not follow this one
 * straight away; the build already running would have included that save.
 */
export async function publishNow(env, now = new Date()) {
  const hook = await one("select `value` from settings where `key` = ?", [HOOK_KEY], env);
  const url = hook?.value?.trim();
  if (!url) return { asked: false, why: `no ${HOOK_KEY} set, so there is nothing to ask` };

  await run(
    "insert into settings (`key`, `value`, updated_at) values (?, ?, utc_timestamp(6)) " +
      "on duplicate key update `value` = values(`value`), updated_at = utc_timestamp(6)",
    [LAST_KEY, now.toISOString()],
    env,
  );

  return post(url, env);
}

/** The same, logged, for a caller that is already inside `later()`. */
export async function requestRebuildAndLog(env) {
  const result = await requestRebuild(env);
  if (!result.asked) console.log(`rebuild not asked for - ${result.why}`);
  else if (result.ok) console.log("rebuild asked for");
  else console.error(`rebuild asked for and failed - ${result.why}`);
  return result;
}
