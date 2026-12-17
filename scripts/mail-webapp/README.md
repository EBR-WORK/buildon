# The mail web app

Every email this project sends goes through one Google Apps Script web app:
a lead alert to the desk, a job application, a password reset, a new admin's
one-time password. The API does not speak SMTP — `api/lib/notify.js` posts
JSON to a URL and the script sends the mail from the Google account that owns
it.

## Where it is

In Apps Script, in a project called **Buildon**, owned by the Google account
the mail comes from. Not in this repository, and deliberately so: it is shared
with the live Supabase site, which sends through the same script and the same
secret. Two copies of it would be two things to keep in step, and the one
nobody edited would be the one still deployed.

## The contract

The API posts JSON:

```json
{ "secret": "…", "to": "…", "subject": "…", "text": "…", "replyTo": "…" }
```

and reads the reply for `"ok":true`. Not the status — Apps Script answers 200
to its own crash page, so the status proves nothing and `api/lib/notify.js`
checks the body.

`replyTo` is set on a job application, so hitting Reply in the desk's inbox
answers the candidate rather than the script's own account.

The script also accepts `html` and `fromName`, which nothing here sends. It
falls back to `text` and to "Buildon", which is what we want anyway.

## What is needed to switch it on

Two values, both in `.env.local` locally and in `~/api/.env` on the server:

| | |
|---|---|
| `MAIL_WEBAPP_URL` | **Deploy → Manage deployments** in that project. It ends `/exec`. |
| `MAIL_WEBAPP_SECRET` | The `SHARED_SECRET` constant at the top of the script. |

Until `MAIL_WEBAPP_URL` is set, `sendMail` returns false and says so in the
log. Nothing is lost — the enquiry, application or lead is written either way,
because none of this is in the path that writes the row.

Note that the deployment id sitting in `.env.local` as `WebApp` and
`Development_Id` is **not** the URL: posting to it answers 401 "Page not
found". The same value is in that file twice, which is its own evidence that
it was pasted rather than read off a deployment.

## Two things to do later, not now

**Move the secret out of the code.** It is a `const` at the top of the script,
so it travels in every screenshot and every copy-paste of that file. Script
Properties is where it belongs. Not yet: the live Supabase function checks the
same value, so changing it stops the live site mailing.

**Rotate it.** Same reason and same timing — once Supabase is retired, nothing
else depends on the value and it can be changed in two places instead of
three.

## If the project is ever lost

Recreating it is small. It has to check the secret, send the message, and
answer `{"ok":true}` — the rest of this file is the specification.

Redeploying after an edit: **Deploy → Manage deployments → the pencil →
Version: New version**. That keeps the URL. "New deployment" mints a new URL
and leaves the old one serving the old code, which is how a script gets edited
for an hour with nothing changing.
