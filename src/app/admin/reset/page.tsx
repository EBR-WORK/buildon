"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { checkResetToken, setNewPassword } from "@/lib/cms/auth";
import { EyeIcon, EyeOffIcon } from "@/components/icons";

/**
 * Where the emailed reset link lands.
 *
 * It sits outside AuthGate, and has to: the person arriving here is, by
 * definition, somebody the gate would turn away.
 *
 * Four states, because three of them are failures a visitor can actually reach:
 * arriving with no token at all (a bookmarked URL), arriving with an expired
 * one (links last an hour), and the link being used twice.
 *
 * WHAT THE TOKEN IS NOW
 *
 * A query parameter our own API issued, checked by asking it, and spent by
 * handing it back with the new password. Supabase put a recovery token in the
 * URL and its client turned that into a short-lived session, which is why this
 * page used to listen for an auth event and then call updateUser with no token
 * in sight. There is no session here until the password is actually set, and
 * the one that comes back is an ordinary sign-in.
 *
 * What is kept from that version is the thing it learned the hard way, below:
 * the token is spent by a BUTTON PRESS and never by the link being opened.
 */

/** The floor the API enforces too. Both have to move together. */
const MIN_LENGTH = 6;

type Stage = "checking" | "ready" | "no-token" | "done";

export default function ResetPasswordPage() {
  const [stage, setStage] = useState<Stage>("checking");
  /* A ref, not state: nothing on screen depends on the token, and setting
     state in the effect below would mean a second render to carry a value
     that was already known. */
  const token = useRef("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  /**
   * Read the token out of the address, and ask whether it is still good.
   *
   * The parameters are stripped from the address bar first. A recovery token
   * left in a URL is a password reset sitting in browser history, and in the
   * referrer of anything this page goes on to load.
   *
   * It is then held aside and spent only when the form is submitted. That
   * order is deliberate and was paid for: mail scanners open every link in a
   * message before a person sees it, and when the link was Supabase's own
   * verify endpoint, that fetch spent the token and the real click landed on
   * "invalid or has expired" — within seconds of the mail arriving, with
   * nothing actually expired. A scanner does not run this code, and the check
   * below consumes nothing, so the one use belongs to whoever pressed the
   * button.
   *
   * Both answers arrive through the same promise, including "there was no
   * token at all". Deciding that one in the effect body would be a setState
   * during render, and the branches are easier to trust when they are the
   * same shape — the cost is one tick of "Checking your link…" for a
   * bookmarked URL, which is less than the grace period this used to need.
   */
  useEffect(() => {
    let alive = true;

    /* What we already hold first, the address bar second.

       React mounts an effect, tears it down and mounts it again in
       development, and by the second pass the first has already taken the
       token OUT of the address bar — so reading the URL again finds nothing
       and the page says the link has expired while holding a perfectly good
       one. Measured, not reasoned about: it did exactly that, on a link that
       had just been mailed.

       Asking the ref first makes the two passes agree, and costs a second
       check of the same token in development and none in production. */
    const found =
      token.current || new URLSearchParams(window.location.search).get("token") || "";
    if (found) window.history.replaceState({}, "", window.location.pathname);
    token.current = found;

    const verdict = found ? checkResetToken(found) : Promise.resolve(false);
    verdict.then((valid) => {
      if (alive) setStage(valid ? "ready" : "no-token");
    });

    return () => {
      alive = false;
    };
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();

    if (password.length < MIN_LENGTH) {
      setError(`Use at least ${MIN_LENGTH} characters.`);
      return;
    }
    /* Typed twice because there is no way back: the link is spent, and a typo
       locks the account out until someone sends another one. */
    if (password !== confirm) {
      setError("Those two do not match.");
      return;
    }

    setBusy(true);
    setError("");

    try {
      await setNewPassword(token.current, password);
      setStage("done");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-svh place-items-center bg-surface px-4 py-10">
      <div className="w-full max-w-md">
        <Link href="/" className="mb-6 flex items-center gap-3">
          <Image
            src="/brand/logo.png"
            alt="Buildon"
            width={120}
            height={40}
            className="h-9 w-auto"
          />
          <span className="font-display text-sm font-semibold tracking-wide text-ink-500 uppercase">
            Admin
          </span>
        </Link>

        <div className="rounded-2xl border border-line bg-white p-6 shadow-card sm:p-8">
          {/* The "database not configured" branch that stood here is gone with
              the client it asked about. There is nothing this page can check
              before it starts: whether the API answers is what asking it about
              the token finds out, and a link it cannot verify is told apart
              from a bad one by nothing the person could act on differently. */}
          {stage === "checking" ? (
            <>
              <h1 className="font-display text-xl font-semibold sm:text-2xl">
                Checking your link…
              </h1>
              <p className="mt-3 text-[15px] text-ink-500">One moment.</p>
            </>
          ) : stage === "no-token" ? (
            <>
              <h1 className="font-display text-xl font-semibold sm:text-2xl">
                That link has expired
              </h1>
              <p className="mt-3 text-[15px] leading-relaxed text-ink-500">
                Reset links last an hour and work once. Ask for a new one from the
                sign-in screen.
              </p>
              <Link
                href="/admin"
                className="mt-6 inline-flex cursor-pointer rounded-full bg-brand-500 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-brand-600"
              >
                Back to sign in
              </Link>
            </>
          ) : stage === "done" ? (
            <>
              <h1 className="font-display text-xl font-semibold sm:text-2xl">
                Password changed
              </h1>
              <p className="mt-3 text-[15px] leading-relaxed text-ink-500">
                You are signed in with it already. Keep it somewhere safe — nobody,
                including a super admin, can read it back to you.
              </p>
              <Link
                href="/admin"
                className="mt-6 inline-flex cursor-pointer rounded-full bg-brand-500 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-brand-600"
              >
                Open the panel
              </Link>
            </>
          ) : (
            <>
              <h1 className="font-display text-xl font-semibold sm:text-2xl">
                Set a new password
              </h1>

              <form onSubmit={submit} className="mt-5 space-y-4">
                <div>
                  <label
                    htmlFor="new-password"
                    className="mb-1.5 block text-sm font-semibold text-ink-900"
                  >
                    New password
                  </label>
                  <div className="relative">
                    <input
                      id="new-password"
                      type={show ? "text" : "password"}
                      required
                      autoComplete="new-password"
                      autoFocus
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full rounded-xl border border-line bg-white py-3 pr-12 pl-4 text-[15px] outline-none transition focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20"
                    />
                    <button
                      type="button"
                      onClick={() => setShow((shown) => !shown)}
                      aria-pressed={show}
                      aria-label={show ? "Hide password" : "Show password"}
                      className="absolute top-1/2 right-1.5 inline-flex size-9 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-ink-500 transition hover:bg-surface hover:text-ink-900"
                    >
                      {show ? <EyeOffIcon className="size-5" /> : <EyeIcon className="size-5" />}
                    </button>
                  </div>
                  <p className="mt-1.5 text-sm text-ink-500">
                    At least {MIN_LENGTH} characters.
                  </p>
                </div>

                <div>
                  <label
                    htmlFor="confirm-password"
                    className="mb-1.5 block text-sm font-semibold text-ink-900"
                  >
                    Type it again
                  </label>
                  {/* No reveal on this one: its whole job is to be typed from
                      memory, and a visible copy to read off defeats it. */}
                  <input
                    id="confirm-password"
                    type="password"
                    required
                    autoComplete="new-password"
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                    className="w-full rounded-xl border border-line bg-white px-4 py-3 text-[15px] outline-none transition focus:border-brand-500 focus:ring-2 focus:ring-brand-500/20"
                  />
                </div>

                {error && (
                  <p role="alert" className="text-sm font-medium text-signal-500">
                    {error}
                  </p>
                )}

                <button
                  type="submit"
                  disabled={busy}
                  className="w-full cursor-pointer rounded-full bg-brand-500 px-5 py-3 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {busy ? "Saving…" : "Save new password"}
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
