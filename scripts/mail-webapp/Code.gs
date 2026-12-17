/**
 * The mail web app.
 *
 * Every email this project sends goes through here: a lead alert to the desk,
 * a job application, a password reset, a new admin's one-time password. The
 * API does not speak SMTP at all -- it posts JSON to this script's URL, and
 * this script sends the mail from the Google account that owns it.
 *
 * WHY A GOOGLE SCRIPT AND NOT SMTP
 *
 * Because the mail has to come from the company's own Gmail, and handing a
 * Gmail app password to a server means the server can read and send as that
 * account for ever. This can only do one thing: send the message it is given.
 * It is also the arrangement this project already had, and mail that already
 * arrives in people's inboxes is not worth re-plumbing.
 *
 * WHAT THE API EXPECTS BACK, EXACTLY
 *
 * A body containing `"ok":true`. Not a 200 -- Apps Script answers 200 to
 * almost everything including its own crash page, so the status proves
 * nothing and api/lib/notify.js checks the body instead. Every path below
 * therefore answers in the same shape, and a failure says why in `error`.
 *
 * SETTING IT UP
 *
 *   1. script.google.com -> New project, from the Google account the mail
 *      should come FROM. Paste this file over the empty Code.gs.
 *   2. Project Settings (the gear) -> Script Properties -> Add:
 *        SHARED_SECRET   the value of MAIL_WEBAPP_SECRET
 *      Here rather than in the code, so the secret is not in anything that
 *      gets copied, shared or screenshotted.
 *   3. Deploy -> New deployment -> Web app:
 *        Execute as          Me
 *        Who has access      Anyone
 *      "Anyone" is not a mistake and is not open: the server posts without a
 *      Google login, so there is nobody for Google to check. The secret in
 *      step 2 is the lock, which is why the URL alone is not enough.
 *   4. Copy the Web app URL -- it ends /exec -- into MAIL_WEBAPP_URL.
 *   5. Open the URL in a browser. It should answer {"alive":true}. That tests
 *      the deployment without sending anything to anyone.
 *
 * Google will ask for permission the first time, and will warn that the app
 * is unverified. It is yours and unpublished; "Advanced" -> "Go to ..." is
 * the way through.
 *
 * REDEPLOYING AFTER AN EDIT
 *
 * Deploy -> Manage deployments -> the pencil -> Version: New version. Do it
 * that way and the URL stays the same. "New deployment" mints a NEW URL and
 * leaves the old one serving the old code, which is how a script gets edited
 * for an hour with nothing changing.
 *
 * THE LIMIT WORTH KNOWING
 *
 * A consumer Gmail account may send to 100 recipients a day through here; a
 * Workspace account, 1,500. Over it, sending throws and the API logs the
 * refusal -- the enquiry or application is still saved either way, because
 * nothing here is in the path that writes the row.
 */

/** Shown as the sender's name. The address is whichever account owns this. */
var SENDER_NAME = 'Buildon Plasters';

/**
 * The reply the API reads.
 *
 * JSON mime type so a browser shows it as text rather than downloading it,
 * and so there is never any HTML around the `"ok":true` being looked for.
 */
function reply(value) {
  return ContentService
    .createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Opening the URL in a browser.
 *
 * Deliberately NOT `{"ok":true}`. That is the API's success word, and a page
 * that says it to anyone who visits would turn "is this deployed?" into a
 * false pass the day something starts sending GETs by accident.
 */
function doGet() {
  return reply({ alive: true });
}

/** A message to send. */
function doPost(e) {
  try {
    var expected = PropertiesService
      .getScriptProperties()
      .getProperty('SHARED_SECRET');

    /* Said plainly, because the alternative is a script that refuses every
       message with "wrong secret" while the real answer is that nobody ever
       set one. */
    if (!expected) {
      return reply({
        ok: false,
        error: 'SHARED_SECRET is not set. Project Settings -> Script Properties.',
      });
    }

    var raw = e && e.postData && e.postData.contents;
    if (!raw) return reply({ ok: false, error: 'No body.' });

    var body;
    try {
      body = JSON.parse(raw);
    } catch (bad) {
      return reply({ ok: false, error: 'Body is not JSON.' });
    }

    if (String(body.secret || '') !== expected) {
      /* No detail. "Wrong secret" and "no secret" read the same from outside
         on purpose -- this URL is reachable by anyone who has it. */
      return reply({ ok: false, error: 'Refused.' });
    }

    var to = String(body.to || '').trim();
    if (!to) return reply({ ok: false, error: 'No recipient.' });

    var options = { name: SENDER_NAME };

    /* Set on an application, so hitting Reply in the desk's inbox answers the
       candidate rather than this script's own account. */
    var replyTo = String(body.replyTo || '').trim();
    if (replyTo) options.replyTo = replyTo;

    MailApp.sendEmail(
      to,
      String(body.subject || '(no subject)'),
      String(body.text || ''),
      options
    );

    return reply({ ok: true });
  } catch (error) {
    /* Caught rather than thrown, because a thrown error here becomes Apps
       Script's own HTML crash page with a 200 on it -- which the API would
       report as "mail web app refused" with 300 characters of markup in place
       of the reason. */
    return reply({ ok: false, error: String((error && error.message) || error) });
  }
}
