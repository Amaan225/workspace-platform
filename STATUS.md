# Workspace platform V1 - state at 10:08 PM, Dec 9

LIVE (verified)
- App: https://workspace-platform-s7tn.onrender.com (Render free, Node, zero deps)
- Login: Google Identity Services, no client secret. Client id
  108716155441-9q9lhsuvbrbq0g2ea58d9gvesmc3ks2m.apps.googleusercontent.com (project superb-app-516120-r1,
  geekadonis225). JS origin = the app URL. Consent screen: External, Testing, app "Workspace Platform".
  Approved emails: amaank7007@gmail.com, geekadonis225@gmail.com (ALLOWED_EMAILS on Render).
  Server verifies the ID token: RS256 vs https://www.googleapis.com/oauth2/v3/certs, iss, aud, exp,
  email_verified, then the allow list.
- Mail bridge: app -> Apps Script doPost -> Gmail -> mq9dyn@mail.instinct.com; reply -> geekadonis225 with
  [WS-<12hex>] tag -> poll() every minute -> /api/bridge/ingest. Verified round trip 10:03 -> 10:07 ("pong").
- Ingest hardening (1cef239): exact From match, skip spam, chat must have sent a bridge email, dedupe by id.
- Apps Script: scriptId 1cvC3Ct00DjePE_-ptYvmGgcPEZCS2Hgr-L_eFZHox5JX_5LXZj8T5kd5, only Code.gs.
  Script properties BRIDGE_TOKEN / MAIL_SECRET hold the vault values. Temp setup deployment archived.

## Mail scope (Amaan approved 10:09 PM, Dec 9: "Ha thik")
- Mail sent from the app reaches Instinct as Amaan, from geekadonis225@gmail.com; replies come back into the app chat.
- Instinct may do real work from those mails: code, files, answers.
- Anything that spends money, deletes something, or changes an account is confirmed with Amaan on WhatsApp first.
- No private or account data in replies unless he asks for it in that chat.
- Repo stays public (his call).
- The app's Status page states this in the "What Instinct may do from email" card.

OPEN
- Repo https://github.com/Amaan225/workspace-platform is public (Render cannot see it when private).
- No built-in free model configured (model picker needs a user API key), dev login off.
- Google app is in Testing: only the two approved accounts can sign in.
