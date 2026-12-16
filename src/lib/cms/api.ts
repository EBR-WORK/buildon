/**
 * The one way the browser talks to our API.
 *
 * Every call from the panel goes through here, which is what makes the move
 * off Supabase a change in this file rather than a change in sixteen. It is
 * deliberately small: a fetch, a base URL, and the three things that were easy
 * to get subtly wrong at each call site.
 *
 * COOKIES
 *
 * `credentials: "include"` on every request, because the session is a cookie
 * and fetch does not send cookies cross-origin unless asked. In production the
 * API is same-origin — buildon.co.in/api — and it would work without this; in
 * development the site is on :3000 and the API on another port, and without it
 * every request is anonymous and every page says "please sign in". Setting it
 * once here means the two environments cannot disagree.
 *
 * ERRORS
 *
 * The API answers a failure with `{ error }` and a status. This turns that
 * into a thrown ApiError carrying both, so a caller can show the message —
 * which is written for the person reading it — and branch on the status where
 * it matters. A 403 from a guard says "That lead belongs to somebody else",
 * and the panel should say exactly that rather than "something went wrong".
 */

/** Where the API is. Same origin in production, a port away in development. */
const BASE = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/$/, "");

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Not signed in — the panel's cue to show the login screen rather than an error. */
export const isUnauthorized = (error: unknown) =>
  error instanceof ApiError && error.status === 401;

type Options = {
  method?: string;
  /** Sent as JSON. For a file, use `raw` instead. */
  body?: unknown;
  /** Sent as-is, with `type` as the Content-Type. For uploads. */
  raw?: BodyInit;
  type?: string;
  query?: Record<string, string | number | undefined>;
};

export async function api<T>(path: string, options: Options = {}): Promise<T> {
  const url = new URL(`${BASE}${path}`, BASE || window.location.origin);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }

  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;

  if (options.raw !== undefined) {
    body = options.raw;
    if (options.type) headers["Content-Type"] = options.type;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  const response = await fetch(url, {
    method: options.method ?? (body ? "POST" : "GET"),
    headers,
    body,
    credentials: "include",
  });

  if (response.status === 204) return undefined as T;

  /* A failure may not be JSON — a proxy timing out, the Node app asleep, the
     web server answering before the app does. Reading the text first means
     those say something about themselves rather than "Unexpected token <". */
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    if (!response.ok) {
      throw new ApiError(response.status, `The server answered ${response.status}.`);
    }
    throw new ApiError(response.status, "The server's answer was not readable.");
  }

  if (!response.ok) {
    const message =
      (parsed as { error?: string } | null)?.error ?? `The server answered ${response.status}.`;
    throw new ApiError(response.status, message);
  }

  return parsed as T;
}

/** Whether the API is configured at all — the panel's own "is this set up" check. */
export const isApiConfigured = Boolean(BASE) || typeof window !== "undefined";
