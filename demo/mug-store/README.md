# Mug Store (demo starter)

A static page listing 3 mugs (`index.html`). The Buy buttons are disabled on purpose.

During the demo, Claude Code is asked: *"Add Stripe checkout to this mug store."* It adds a small server with
`POST /api/checkout` and a webhook route, and runs `autopilot provision stripe` to get the keys. It never sees a key:
values land in `.env.local`, and the code reads `process.env.STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`,
`STRIPE_WEBHOOK_SECRET` and one `STRIPE_PRICE_*` per mug.

Open it now: double-click `index.html`, or `npx serve .`.
