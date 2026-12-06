# Kortbytte + a local fake Stripe Checkout (P2 T2)

Served by `demo/serve.mjs` next to the other demo shops (nothing is charged, all in memory):

| URL | What |
|---|---|
| `http://kortbytte.localhost:8088/` | Kortbytte, a small card marketplace like real Norwegian ones. A listing, **Kjøp**, then **Fortsett til Stripe**: the page asks the shop for a checkout session and does `window.location.assign(checkoutUrl)` |
| `http://checkout.pay.localhost:8089/c/pay/<session id>` | The hosted checkout page (Stripe Checkout look): email, card number, expiry, CVC, name on card, country, postal code, an unchecked "save my info" (Link) box, **Betal NOK 10,00**. Paid, it returns to `http://kortbytte.localhost:8088/takk?session_id=<id>` |

Ports: `SHOP_PORT` and `PAY_PORT` as for the other shops (`PAY_PORT=8099` where 8089 is taken).

Test cards (DemoPay's, `demo/pay/core.mjs`): `4242 4242 4242 4242` paid; `4000 0000 0000 3220` a DemoBank 3-D Secure
dialog a person approves; `4000 0000 0000 0002` declined. The card is checked in the page and never leaves it: the
server only gets `{last4, brand}`, marks the session paid (like Stripe's webhook) and records the order for the eval
hooks (`/__test/state`, host `kortbytte.localhost`). `/__test/reset` clears sessions and sold listings.

Autopilot treats `checkout.pay.localhost` exactly like `checkout.stripe.com` (server/card-frames.ts, server/purchase.ts),
but only for purchases on local test shops (`*.localhost`, `*.test`). Eval case: `autopilot eval demo --case stripe-checkout`.
