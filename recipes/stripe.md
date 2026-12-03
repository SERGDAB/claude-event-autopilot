---
service: stripe
produces: [STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_<NAME>]
verify: stripe products list --limit 1
human_only: [account creation, email verification, 2FA, business/KYC verification, enabling CLI access in Dashboard (admin), live mode]
---

# Stripe (worked example, test mode only)

Rung 3 (CLI). Stripe is only an example; for other services follow the generic provisioning procedure in CLAUDE.md.
Checked against docs.stripe.com/cli on 2026-11-30. Notes marked **UNCERTAIN** need a check on the demo machine.

## 0. Pre-checks
- `stripe --version` (read-only). If missing: hand off ("install the Stripe CLI: https://docs.stripe.com/stripe-cli").
- Get one scoped approval: `request_approval(action="Set up Stripe test mode for <project>", risk="med", scope=["stripe","test","login,keys,listen,products,prices"])`.

## 1. Log in (browser only confirms)
- `stripe login --non-interactive` prints JSON `{browser_url, verification_code, next_step}`. (Plain `stripe login` also works but
  waits on a TTY; `--non-interactive` activates automatically when stdin is not a terminal.)
- Open `browser_url` in the signed-in browser, check the page shows the same `verification_code`, and confirm.
  Choose **sandbox/test** access only.
- Run the returned `next_step` (`stripe login --complete '<poll-url>'`) to save credentials.
- If already logged in, `stripe login` keeps the session. Inspect with `stripe login list`.
- Hand off if: CLI newer than v1.50.0 and the Dashboard says CLI access is disabled. An admin must enable it at
  Settings > Team and security > MCP and CLI access.

## 2. API keys
- **UNCERTAIN / likely no CLI route:** current CLI stores its session in the OS credential store and refreshes it; the docs list
  no command that prints the account's secret or publishable key (`stripe config --set test_mode_api_key ...` only *sets* one).
  Older CLIs kept a restricted key in `~/.config/stripe/config.toml` (shown by `stripe config --list`), but that is a
  CLI-scoped restricted key, not the app's secret key. Do not use it for the app.
- Fallback (expected path): open https://dashboard.stripe.com/test/apikeys in test mode.
  - Publishable key (`pk_test_...`) is shown in clear: `store_secret("STRIPE_PUBLISHABLE_KEY", value, "<project>/.env.local")`.
  - Secret key (`sk_test_...`): reveal it (may ask for a password or 2FA: hand off), then `store_secret("STRIPE_SECRET_KEY", ...)`.
  - **The model saw these values.** Test keys only. Tell the user to roll the test key after the demo.
  - Never fetch live keys (`sk_live_`) unless the user asks in this conversation and approves a high-risk card.

## 3. Webhook signing secret (server captures it)
- `capture_secret("STRIPE_WEBHOOK_SECRET", "stripe listen --print-secret", "<project>/.env.local", "whsec_")`
- Docs: `--print-secret` "Only print the webhook signing secret and exit"; the secret does not change between `listen` restarts.
- For local testing the app runs: `stripe listen --events checkout.session.completed --forward-to http://localhost:<port>/api/webhook`
  (forwarding needs `--events`, `--all-snapshot` or `--all-thin`, or it exits with an error).

## 4. Verify (read-only)
- `stripe products list --limit 1` exits 0 and prints a JSON list: pass. Any auth error: fail, re-run step 1.
- Requests run in a sandbox by default; never add `--live`.

## 5. Create products and prices (inside the scoped approval)
For each item in the plan (example: 3 mugs):
```sh
stripe products create --name="Classic Mug"
stripe prices create --product=<prod_id> --unit-amount=1500 --currency=usd
```
- **UNCERTAIN:** flag spelling follows the API params (`--unit-amount`, `--currency`, `--product`); `-d key=value` also works.
- Write price ids (not secrets) to `.env.local`: `STRIPE_PRICE_CLASSIC=price_...` via `store_secret`.
- Return in `finish_task` data: env var names and `prod_`/`price_` ids only.

## Done when
`.env.local` has STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET and one STRIPE_PRICE_* per product;
`.gitignore` covers `.env*`; verify passed.
