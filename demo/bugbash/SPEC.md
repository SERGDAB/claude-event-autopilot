# Fjordline Outdoor: product spec

Fjordline Outdoor is a small web shop for outdoor gear. Prices are in Norwegian kroner (NOK) and include 25% VAT.
Nothing is ever charged: payment is "invoice" and this is a development build. Emails the app sends are shown on the
development mail page at `/dev/mail`.

## 1. General and language
- Every page has a header with links to the catalog, the cart (with the number of items in it), and log in / sign up
  (or "Your account" and "Log out" when logged in).
- The language menu switches between English and Norsk. Every page, including all labels and buttons, is shown fully
  in the chosen language (product names stay the same in both); the choice is kept when the page is reloaded.
- Switching the language changes only the text: the cart, the discount code and the login stay as they were.
- A newsletter bar is shown at the bottom of the page. It can be closed with its × button and then stays closed. It
  does not get in the way of the shop's buttons and links.

## 2. Catalog and search
- The catalog lists all products with name, price and stock ("N in stock", or "Sold out" when none are left).
- The stock shown in the catalog is the same as on the product's own page.
- The search box filters the catalog by product name. Search ignores upper and lower case ("mug" finds "Trail Mug").
- When nothing matches, the catalog says so.

## 3. Product page and stock
- The product page shows name, price, stock and a quantity field (1 up to the number in stock).
- "Add to cart" adds the chosen quantity and confirms it on the page; the cart count in the header goes up. If the cart would then hold more than the stock, it holds the stock and the page says so.
- A sold-out product cannot be added to the cart: its button is disabled.
- The cart never holds more of a product than is in stock.

## 4. Cart
- The cart lists each product with unit price, quantity and line total (unit price × quantity).
- Quantities can be changed in the cart. The quantity is always at least 1 and at most the stock; setting it to 0 (or
  less) removes the line. "Remove" removes a line.
- The cart shows subtotal, discount (if any), shipping, total and the VAT included in the total.
- "Go to checkout" takes the shopper to the checkout.
- The cart is kept when the page is reloaded.

## 5. Prices, shipping and discount
- Subtotal = the sum of all line totals.
- Standard shipping costs 99 NOK and is free when the subtotal is 1000 NOK or more. Express shipping always costs
  199 NOK.
- The discount code FJORD10 gives 10% off the products (the subtotal). It never applies to shipping. Other codes are
  refused with a message.
- Total = subtotal − discount + shipping.
- "incl. VAT (25%)" shows the VAT contained in the total, which is total × 0.2 (25% VAT on the price before VAT).
- Cart, checkout, confirmation page and confirmation email all show the same amounts for the same order.

## 6. Checkout form
- The checkout asks for full name, email, street address, postal code, city, delivery (standard or express) and
  acceptance of the terms of sale.
- Email must be a valid address; the postal code must be exactly 4 digits (Norwegian postal codes). A wrong value shows an error message next to the field as soon as it is typed.
- "Place order" is enabled once all fields are valid and the terms are accepted, and disabled otherwise.
- Changing the delivery option updates shipping and total in the order summary straight away.
- A shopper who is not logged in can check out as a guest, or follow "Log in" on the checkout page; after logging in
  from there they come back to the checkout.

## 7. Accounts and sessions
- Sign up asks for name, email and a password of at least 8 characters. After sign-up the
  shopper is logged in and sees "Your account".
- Log in with email and password. A wrong password shows an error. Logging in from the header leads to "Your account".
- A logged-in shopper stays logged in when the page is reloaded or reopened in the same browser, until they log out.
- "Your account" shows who is logged in and the orders placed while logged in (number, date, total).
- "Log out" logs the shopper out everywhere in the app.

## 8. Orders and confirmation
- "Place order" places one order; while the order is being placed the
  button is disabled and says "Placing order…".
- After the order the shopper sees a confirmation page with the order number, the items, shipping and the order total
  (the same total as at checkout); the cart is then empty.
- An order confirmation email is sent to the email given at checkout, with the order number, items and total.
- Ordering reduces the stock of the ordered products.
