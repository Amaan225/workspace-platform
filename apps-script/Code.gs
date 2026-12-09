const P = PropertiesService.getScriptProperties();
const APP = 'https://workspace-platform-s7tn.onrender.com';
const INSTINCT = 'mq9dyn@mail.instinct.com';

function doPost(e) {
  try {
    if (String((e && e.postData && e.postData.contents) || "").indexOf('"message"') >= 0) { pollOnce(); return out({ ok: true, pushed: true }); }
  } catch (err) {}
  try {
    const d = JSON.parse(e.postData.contents);
    if (!d.secret || d.secret !== P.getProperty('MAIL_SECRET')) return out({ ok: false, error: 'auth' });
    if (d.to !== INSTINCT) return out({ ok: false, error: 'recipient' });
    GmailApp.sendEmail(d.to, String(d.subject).slice(0, 200), String(d.body).slice(0, 20000));
    return out({ ok: true });
  } catch (err) { return out({ ok: false, error: String(err) }); }
}
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function poll() {
  const stop = Date.now() + 55000;
  do { try { pollOnce(); } catch (e) {} if (Date.now() < stop) Utilities.sleep(4000); } while (Date.now() < stop);
}
function pollOnce() {
  try { if (!watchHealthy()) setupWatch(); } catch (e) {}
  let label = GmailApp.getUserLabelByName('ws-done') || GmailApp.createLabel('ws-done');
  const threads = GmailApp.search('in:inbox from:' + INSTINCT + ' subject:"[WS-" -label:ws-done newer_than:3d', 0, 20);
  const messages = [];
  threads.forEach(t => t.getMessages().forEach(m => {
    if (m.getFrom().toLowerCase().indexOf(INSTINCT) < 0) return;
    messages.push({ id: m.getId(), from: m.getFrom(), subject: m.getSubject(), body: m.getPlainBody().split(/\nOn .* wrote:|\n>/)[0].trim() });
  }));
  const r = UrlFetchApp.fetch(APP + '/api/bridge/ingest', { method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + P.getProperty('BRIDGE_TOKEN') }, payload: JSON.stringify({ messages: messages }), muteHttpExceptions: true });
  if (r.getResponseCode() === 200) threads.forEach(t => t.addLabel(label));
}

// Gmail push: Pub/Sub topic gmail-watch delivers here within seconds of new mail.
function setupWatch() {
  const p = PropertiesService.getScriptProperties();
  const r = UrlFetchApp.fetch("https://gmail.googleapis.com/gmail/v1/users/me/watch", {
    method: "post", contentType: "application/json",
    headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
    payload: JSON.stringify({ topicName: "projects/superb-app-516120-r1/topics/gmail-watch" }),
    muteHttpExceptions: true
  });
  const code = r.getResponseCode();
  if (code === 200) {
    const j = JSON.parse(r.getContentText());
    p.setProperty("WATCH_EXP", String(j.expiration || ""));
    p.setProperty("WATCH_AT", new Date().toISOString());
    p.deleteProperty("WATCH_ERR");
  } else {
    p.setProperty("WATCH_ERR", code + " " + r.getContentText().slice(0, 300));
  }
  return code;
}
function watchHealthy() {
  const p = PropertiesService.getScriptProperties();
  const exp = Number(p.getProperty("WATCH_EXP") || 0);
  return exp > Date.now() + 24 * 3600 * 1000;
}
