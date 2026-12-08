// Mail bridge for the Workspace app. Runs as the platform Gmail account.
const P = PropertiesService.getScriptProperties();
const APP = 'https://workspace-platform-s7tn.onrender.com';
const INSTINCT = 'mq9dyn@mail.instinct.com';

function doPost(e) {
  try {
    const d = JSON.parse(e.postData.contents);
    if (!d.secret || d.secret !== P.getProperty('MAIL_SECRET')) return out({ ok: false, error: 'auth' });
    if (d.to !== INSTINCT) return out({ ok: false, error: 'recipient' });
    GmailApp.sendEmail(d.to, String(d.subject).slice(0, 200), String(d.body).slice(0, 20000));
    return out({ ok: true });
  } catch (err) { return out({ ok: false, error: String(err) }); }
}
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// Time trigger, every minute: forward Instinct's replies to the app (also acts as the bridge heartbeat).
function poll() {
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
