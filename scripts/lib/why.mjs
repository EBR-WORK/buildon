/**
 * What actually went wrong, in a line that is safe to print in CI.
 *
 * This exists because of a deploy that failed with this, and nothing else:
 *
 *     CONTENT NOT PULLED FROM THE DATABASE
 *        Could not read content —
 *
 * Nothing after the dash. The scripts print `error.message`, and the error had
 * none: Node's connect throws an AggregateError when it tries a host's IPv6 and
 * IPv4 addresses and both fail, and an AggregateError's own message is the
 * empty string. Every reason is in `.errors`, which nobody was reading. An
 * hour went on guessing at an IP allowlist that turned out to be `@%`.
 *
 * Two jobs, then.
 *
 * UNWRAP. `.errors` is walked, so the codes that say which failure it was —
 * ETIMEDOUT, ECONNREFUSED, ENOTFOUND, ER_ACCESS_DENIED_ERROR — reach the log
 * instead of being swallowed by the wrapper holding them.
 *
 * REDACT, and this is the other half of being readable. GitHub replaces any
 * secret's value with `***` wherever it appears in a log, which is right, and
 * means a message built around the host name arrives as `ENOTFOUND ***` — or,
 * if the message is nothing BUT the value, as a blank line that looks exactly
 * like the empty one above and sends the next person down the same hour. So
 * the values are taken out here, by name, leaving a placeholder that says
 * which setting it was. What survives is the part that explains anything.
 */

/** The settings whose values must not reach a log, and what to call them. */
const SECRETS = [
  ["DB_PASS", "<DB_PASS>"],
  ["DB_HOST", "<DB_HOST>"],
  ["DB_USER", "<DB_USER>"],
  ["DB_NAME", "<DB_NAME>"],
  ["GEMINI_API_KEY", "<GEMINI_API_KEY>"],
  ["AZURE_TRANSLATOR_KEY", "<AZURE_TRANSLATOR_KEY>"],
  ["SUPABASE_SERVICE_ROLE_KEY", "<SUPABASE_SERVICE_ROLE_KEY>"],
];

/* Longest first, so a value that contains another -- a password that happens
   to hold the database name -- is replaced as the longer one and not left half
   rewritten. Short values are skipped: a DB_PORT of "3306" or a one-letter
   name would rewrite digits and letters all through the message. */
const redact = (text, env) => {
  const found = SECRETS.map(([name, label]) => [String(env[name] ?? ""), label])
    .filter(([value]) => value.length >= 6)
    .sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [value, label] of found) out = out.split(value).join(label);
  return out;
};

/**
 * One line, or a short list of them, naming the failure.
 *
 * Shaped as `CODE: message` because the code is the part worth searching for
 * and the part that is never a secret. An error with neither reads
 * "no reason given", which is still better than the blank line it replaces --
 * it says the error arrived empty rather than leaving the reader wondering
 * whether the log was truncated.
 */
export function why(error, env = process.env) {
  const seen = new Set();

  const lines = (value, depth = 0) => {
    if (!value || depth > 3) return [];
    /* An AggregateError may hold the same underlying failure twice, once per
       address family, and saying it twice says nothing the once did not. */
    const nested = Array.isArray(value.errors) ? value.errors : [];
    if (nested.length > 0) return nested.flatMap((inner) => lines(inner, depth + 1));

    const code = value.code ?? value.errno ?? "";
    const message = String(value.message ?? "").trim();
    const line = [code, message].filter(Boolean).join(": ") || "no reason given";
    if (seen.has(line)) return [];
    seen.add(line);
    return [line];
  };

  const found = lines(error);
  return redact(found.length > 0 ? found.join("; ") : "no reason given", env);
}
