---
service: resend
produces: [RESEND_API_KEY]
verify: GET https://api.resend.com/domains with header "Authorization: Bearer $RESEND_API_KEY" returns 200
human_only: [account creation, email verification, adding DNS records for a custom domain, paid plans]
---

# Resend (example of a service with no CLI)

Rung 1-2 (signed-in dashboard). **UNCERTAIN:** written from general knowledge, not re-checked against resend.com/docs today.
The operator should confirm the steps with WebFetch on https://resend.com/docs and update this file.

1. Approval: `request_approval(action="Create a Resend API key for <project>", risk="med", scope=["resend","create api key"])`.
2. Open https://resend.com/api-keys while signed in. Not signed in or no account: hand off.
3. Create API key: name `autopilot-<project>`, permission **Sending access** (least privilege), domain: all or the test domain.
4. The key (`re_...`) is shown once: `store_secret("RESEND_API_KEY", value, "<project>/.env.local")`. The model saw it; tell the user.
5. Verify with a read-only call (server-side, key never echoed). A sending-only key may get 401 on `/domains`; then verify by
   sending one test email to `delivered@resend.dev` (Resend's test address) **only after an approval card**.
6. Without a verified domain, the sender is `onboarding@resend.dev` and mail goes only to the account owner's address.
