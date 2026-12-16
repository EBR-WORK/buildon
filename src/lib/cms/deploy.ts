"use client";

/**
 * Publishing: turning saved content into the site people see.
 *
 * The site is a static export, so a save and a publish are two different
 * things. Saving writes to the database and is instant. The pages a visitor
 * loads were turned into HTML at build time, and the only way new content
 * reaches them is another build — which begins by reading exactly what the
 * panel just saved.
 *
 * WHAT MOVED, AND WHY IT HAD TO
 *
 * This used to read the hook out of `settings` and post to it from the
 * browser. Both halves are now the API's:
 *
 *   the hook   Still a setting, but a different one. `netlify_build_hook`
 *              belongs to the old site and is left alone; this is `build_hook`,
 *              and it starts empty so that setting it is a deliberate act.
 *
 *   the post   A build hook sends no CORS headers, so the browser started the
 *              deploy and was then refused the reply — "asked" was the most
 *              this could honestly claim. And a GitHub dispatch needs a token
 *              on the request, which in a page means a token in the hands of
 *              everybody who can open the panel.
 *
 * So the server asks, and for the first time an answer comes back.
 */

import { api, ApiError } from "./api";

/**
 * The setting the API reads.
 *
 * Not `netlify_build_hook`. That row still holds the live site's hook, and
 * writing this field to it would mean configuring the old site from the new
 * panel — or worse, a save here deploying there.
 */
export const BUILD_HOOK_KEY = "build_hook";

/**
 * Any host's build hook, not just Netlify's.
 *
 * This used to demand `https://api.netlify.com/build_hooks/…` exactly, which
 * meant the site could not be moved without a code change — the panel would
 * refuse the new host's URL and Publish would simply stop working. Which is
 * exactly what happened: the hook is a GitHub dispatch endpoint now.
 *
 * So the rule is only what has to be true: an https URL. http is refused
 * because the hook is a credential — anyone who sees it can trigger builds —
 * and sending it in clear is how it stops being secret.
 */
export const BUILD_HOOK_PATTERN = /^https:\/\/[^\s]+$/;

type SettingsReply = { settings: { key: string; value: string | null }[] };

/** The hook, or null when none is set or the account may not read it. */
export async function getBuildHook(): Promise<string | null> {
  try {
    const { settings } = await api<SettingsReply>("/api/settings");
    const row = settings.find((entry) => entry.key === BUILD_HOOK_KEY);
    /* No row is the normal state before anyone sets one, and a refusal lands
       in the catch below. Both answer the question the panel is actually
       asking — "can I publish?" — with no. */
    return row?.value?.trim() || null;
  } catch {
    return null;
  }
}

/** Set or clear it. Super admins only; the API refuses everyone else. */
export async function setBuildHook(url: string) {
  const trimmed = url.trim();
  if (trimmed && !BUILD_HOOK_PATTERN.test(trimmed)) {
    throw new Error(
      "That is not a build hook URL. It must start with https:// — for the GitHub Action it is " +
        "https://api.github.com/repos/<owner>/<repo>/dispatches; other hosts call it a Deploy Hook or Build Trigger.",
    );
  }

  try {
    await api(`/api/settings/${BUILD_HOOK_KEY}`, {
      method: "PUT",
      body: { value: trimmed },
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      throw new Error("That did not save. Only a super admin can change this.");
    }
    throw error;
  }
}

/**
 * Start a deploy.
 *
 * Takes nothing. The hook used to be read here and handed to the host; the API
 * holds it now, with the token that goes with it. The Publish button still
 * calls getBuildHook first, because a button that offers to publish when
 * nothing is configured is a button that fails for a reason the person
 * pressing it cannot see.
 *
 * Unlike before, this can fail and say why: a 409 means no hook is set, a 502
 * means the host refused. Both used to be invisible.
 */
export async function triggerDeploy() {
  await api("/api/publish", { method: "POST" });
}
