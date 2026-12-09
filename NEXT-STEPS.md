# Next run: two approved paths (main, 9:48 PM)

## 1. Bridge token (path a, fall back to b)
Cause: Apps Script script properties hold older BRIDGE_TOKEN / MAIL_SECRET than the vault.
Render already has the vault values saved (verified masked, deploy 1cef239 live).
Apps Script project: scriptId 1cvC3Ct00DjePE_-ptYvmGgcPEZCS2Hgr-L_eFZHox5JX_5LXZj8T5kd5
Vault fills do NOT stick in the property value fields (tried ref, focus-first, tab-commit).
Plan (a): create Setup.gs, type this with form-input --mode keystrokes (real key events), deploy a
new web app version (execute as me, access only me), open the /exec URL, vault-fill both inputs, Save.
    function setupPage(){return HtmlService.createHtmlOutput('<input id=b><input id=m><button onclick="google.script.run.saveProps({bridge:b.value,mail:m.value})">Save</button>')}
    function saveProps(o){var p=PropertiesService.getScriptProperties();p.setProperty('BRIDGE_TOKEN',o.bridge);p.setProperty('MAIL_SECRET',o.mail)}
Verify: /api/config bridge:true within ~2 min (poll runs every minute).
Fallback (b): Google identity token from Apps Script + JWKS verification in server.js.

## 2. Login: Google Identity Services, fresh client under geekadonis225
Old client (project 17126879867) is not owned by geekadonis225 or amaank7007; it fails with
redirect_uri_mismatch. Create a Web client in superb-app-516120-r1 (or a new project) with
authorized JavaScript origin https://workspace-platform-s7tn.onrender.com. No client secret needed:
browser gets an ID token, server verifies signature via https://www.googleapis.com/oauth2/v3/certs,
checks aud == client id, email_verified, email in ALLOWED_EMAILS.
Client id is not a secret: set GIS_CLIENT_ID on Render via dashboard (typing an id is fine).
Keep /auth/google working when GIS_CLIENT_ID is unset, so a deploy cannot break the live app.

## Rules
- Free only. No billing. Secrets only via vault. Nothing touches Tutor49 or amaank7007 mail.
- Do not claim live until a verified round trip; UI stays honest.

## UPDATED 9:56 PM
- Apps Script setup page LIVE as its own deployment (mail webhook deployment untouched):
  https://script.google.com/macros/s/AKfycbyeiyhcYguSIthwaK7AjKvREa_xINoFU0D7lfExIcosVQ3pvKu5pGdbM3v7UfWijZk/exec
  (Setup.gs holds doGet + saveProps; created via monaco.editor.getModels() setValue.)
  Blocked on vault approval for googleusercontent.com (links sent to main 9:53 PM).
- New OAuth client (project superb-app-516120-r1, geekadonis225):
  108716155441-9q9lhsuvbrbq0g2ea58d9gvesmc3ks2m.apps.googleusercontent.com
  JS origin https://workspace-platform-s7tn.onrender.com, consent screen External/Testing, app "Workspace Platform".
  TODO: test users would not save (0 users); publish needs Branding homepage+privacy URLs.
- TODO: implement GIS login in public/index.html + /auth/gis in server.js (verify JWT via
  https://www.googleapis.com/oauth2/v3/certs, aud == client id, email_verified, email in ALLOWED_EMAILS),
  then set GIS_CLIENT_ID on Render.
