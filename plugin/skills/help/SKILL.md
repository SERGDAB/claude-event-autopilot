---
name: help
description: What you can say to Autopilot, its slash commands, and where it keeps your data - a one-screen guide. /autopilot:help
disable-model-invocation: true
---

Print the guide below to the user as it is (it is Markdown), with nothing before it. Do not call any tools.
After it, add one line only if the user asked something specific after the command: answer that in one or two sentences.

---

**Autopilot: what you can say**

| Say this | What happens |
|---|---|
| `/autopilot:try` | 1-minute demo on a bundled fake shop: run 1 learns, run 2 replays |
| *use autopilot to test sign-up on http://localhost:3000* | signs up with its own inbox and a vault password, reads the emailed code, reports what broke |
| *use autopilot to check the checkout on my staging site* | walks the flow, stops before paying, gives you an evidence report |
| *get me a Resend API key for this project* | signs in (or hands the login to you), writes the key to `.env.local` without showing it |
| *buy one X under 300 kr* | compares shops, fills checkout, waits for **your PIN** before paying |
| `/autopilot:do <task on a website>` | the same, as a slash command |

**When it needs you:** logins it does not have, CAPTCHAs, BankID/SMS checks and payments come to you as a prompt in this
terminal (or the browser window comes to the front). Never type passwords, cards or your PIN in chat.

**Watch it live:** run `autopilot board` in a terminal (the cockpit: live browser, approvals, history).

**Your data stays on this computer** in `~/.autopilot` (vault, encrypted wallet, learned flows, logs). No telemetry.
Remove everything: uninstall the plugin, then delete `~/.autopilot`.

More: the README of the Autopilot repository, section "Install" and "Trust".
