// Fjordline Outdoor: a small single-page shop. Hash routes: #/ #/p/<id> #/cart #/checkout #/login #/signup #/account #/order/<no>
(() => {
  const EN = {
    'nav.catalog': 'Catalog', 'nav.cart': 'Cart', 'nav.login': 'Log in', 'nav.signup': 'Sign up', 'nav.account': 'Your account', 'nav.logout': 'Log out',
    'catalog.title': 'All products', 'catalog.search': 'Search products', 'catalog.none': 'No products match your search.',
    'stock.in': '{n} in stock', 'stock.out': 'Sold out',
    'product.qty': 'Quantity', 'product.add': 'Add to cart', 'product.added': 'Added to your cart.', 'product.back': 'Back to the catalog',
    'cart.title': 'Your cart', 'cart.empty': 'Your cart is empty.', 'cart.product': 'Product', 'cart.price': 'Price', 'cart.qty': 'Quantity', 'cart.line': 'Total',
    'cart.remove': 'Remove', 'cart.code': 'Discount code', 'cart.apply': 'Apply', 'cart.codeOk': 'Code {c} applied: 10% off your products.', 'cart.codeBad': 'This code is not valid.',
    'cart.checkout': 'Go to checkout',
    'sum.subtotal': 'Subtotal', 'sum.discount': 'Discount', 'sum.shipping': 'Shipping', 'sum.free': 'Free', 'sum.total': 'Total', 'sum.vat': 'incl. VAT (25%)',
    'checkout.title': 'Checkout', 'checkout.name': 'Full name', 'checkout.email': 'Email', 'checkout.address': 'Street address', 'checkout.postal': 'Postal code',
    'checkout.city': 'City', 'checkout.shipping': 'Delivery', 'checkout.standard': 'Standard (3-5 days)', 'checkout.express': 'Express (next day)',
    'checkout.terms': 'I accept the terms of sale', 'checkout.place': 'Place order', 'checkout.placing': 'Placing order…', 'checkout.haveAccount': 'Have an account?',
    'checkout.invoice': 'Payment: invoice (this demo charges nothing).', 'checkout.postalErr': 'Postal code must be 4 digits.', 'checkout.emailErr': 'Enter a valid email address.',
    'login.title': 'Log in', 'login.email': 'Email', 'login.password': 'Password', 'login.submit': 'Log in', 'login.noAccount': 'No account yet?',
    'signup.title': 'Create an account', 'signup.name': 'Name', 'signup.hint': 'At least 8 characters.', 'signup.submit': 'Create account',
    'account.title': 'Your account', 'account.signedIn': 'Logged in as {e}', 'account.orders': 'Your orders', 'account.noOrders': 'No orders yet.',
    'order.title': 'Thank you for your order!', 'order.number': 'Order number', 'order.mail': 'A confirmation has been sent to {e}.',
    'promo.text': 'Join our newsletter and get trail tips every month.', 'promo.close': 'Close newsletter bar', 'nav.language': 'Language',
    'product.max': 'Only {n} in stock: your cart now has {n}.', 'notfound': 'Page not found', 'order.saved': 'Your order is saved.',
    'err.email': 'Enter a valid email address.', 'err.password': 'Password must be at least 8 characters.', 'err.exists': 'An account with this email already exists.',
    'err.login': 'Wrong email or password.', 'err.customer': 'Name, email, address and city are required.', 'err.postal': 'Postal code must be 4 digits.',
    'err.items': 'Your cart has an invalid item or quantity.', 'err.stock': 'Some items are no longer in stock in that quantity.', 'err.other': 'Something went wrong. Try again.',
  };
  const NO = {
    'nav.catalog': 'Katalog', 'nav.cart': 'Handlekurv', 'nav.login': 'Logg inn', 'nav.signup': 'Registrer deg', 'nav.account': 'Din konto', 'nav.logout': 'Logg ut',
    'catalog.title': 'Alle produkter', 'catalog.search': 'Søk i produkter', 'catalog.none': 'Ingen produkter passer søket ditt.',
    'stock.in': '{n} på lager', 'stock.out': 'Utsolgt',
    'product.qty': 'Antall', 'product.add': 'Legg i handlekurven', 'product.added': 'Lagt i handlekurven.', 'product.back': 'Tilbake til katalogen',
    'cart.title': 'Handlekurven din', 'cart.empty': 'Handlekurven er tom.', 'cart.product': 'Produkt', 'cart.price': 'Pris', 'cart.qty': 'Antall', 'cart.line': 'Sum',
    'cart.remove': 'Fjern', 'cart.code': 'Rabattkode', 'cart.apply': 'Bruk', 'cart.codeOk': 'Koden {c} er brukt: 10 % av produktene.', 'cart.codeBad': 'Koden er ikke gyldig.',
    'cart.checkout': 'Gå til kassen',
    'sum.subtotal': 'Delsum', 'sum.discount': 'Rabatt', 'sum.shipping': 'Frakt', 'sum.free': 'Gratis', 'sum.total': 'Totalt', 'sum.vat': 'inkl. mva. (25 %)',
    /*@bug:i18n-missing*//*@else*/'checkout.title': 'Kasse', 'checkout.name': 'Fullt navn', 'checkout.email': 'E-post', 'checkout.address': 'Gateadresse', 'checkout.postal': 'Postnummer',
    'checkout.city': 'Poststed', 'checkout.shipping': 'Levering', 'checkout.standard': 'Standard (3-5 dager)', 'checkout.express': 'Ekspress (neste dag)',
    'checkout.terms': 'Jeg godtar salgsvilkårene', 'checkout.place': 'Bekreft bestilling', 'checkout.placing': 'Bestiller…', 'checkout.haveAccount': 'Har du en konto?',
    'checkout.invoice': 'Betaling: faktura (denne demoen trekker ingenting).', 'checkout.postalErr': 'Postnummer må være 4 sifre.', 'checkout.emailErr': 'Skriv inn en gyldig e-postadresse.',
    /*@end*/'login.title': 'Logg inn', 'login.email': 'E-post', 'login.password': 'Passord', 'login.submit': 'Logg inn', 'login.noAccount': 'Ingen konto ennå?',
    'signup.title': 'Opprett konto', 'signup.name': 'Navn', 'signup.hint': 'Minst 8 tegn.', 'signup.submit': 'Opprett konto',
    'account.title': 'Din konto', 'account.signedIn': 'Logget inn som {e}', 'account.orders': 'Dine bestillinger', 'account.noOrders': 'Ingen bestillinger ennå.',
    'order.title': 'Takk for bestillingen!', 'order.number': 'Ordrenummer', 'order.mail': 'En bekreftelse er sendt til {e}.',
    'promo.text': 'Meld deg på nyhetsbrevet og få turtips hver måned.', 'promo.close': 'Lukk nyhetsbrevet', 'nav.language': 'Språk',
    'product.max': 'Bare {n} på lager: handlekurven har nå {n}.', 'notfound': 'Fant ikke siden', 'order.saved': 'Bestillingen er lagret.',
    'err.email': 'Skriv inn en gyldig e-postadresse.', 'err.password': 'Passordet må ha minst 8 tegn.', 'err.exists': 'Det finnes allerede en konto med denne e-postadressen.',
    'err.login': 'Feil e-post eller passord.', 'err.customer': 'Navn, e-post, adresse og poststed må fylles ut.', 'err.postal': 'Postnummer må være 4 sifre.',
    'err.items': 'Handlekurven har en ugyldig vare eller et ugyldig antall.', 'err.stock': 'Noen varer er ikke lenger på lager i det antallet.', 'err.other': 'Noe gikk galt. Prøv igjen.',
  };
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  };
  let lang = store.get('bb_lang', 'en');
  let cart = store.get('bb_cart', []); // [{id, name, price, qty, stock}]
  let code = store.get('bb_code', '');
  let user = null;
  let lastOrder = null;
  const $ = (s) => document.querySelector(s);
  const app = $('#app');
  const t = (k, vars = {}) => String((lang === 'no' ? NO : EN)[k] ?? k).replace(/\{(\w+)\}/g, (_m, v) => vars[v] ?? '');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const money = (n) => new Intl.NumberFormat(lang === 'no' ? 'nb-NO' : 'en-GB', { style: 'currency', currency: 'NOK' }).format(n);
  const round2 = (n) => Math.round(n * 100) / 100;
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const errText = (j) => t(j && (lang === 'no' ? NO : EN)[`err.${j.error}`] ? `err.${j.error}` : 'err.other');
  const saveCart = () => { store.set('bb_cart', cart); renderHeader(); };
  const api = async (method, url, body) => {
    const r = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    let j = {};
    try { j = await r.json(); } catch { /* empty */ }
    return { ok: r.ok, status: r.status, j };
  };

  function calc(shipping) {
    const subtotal = cart.reduce((s, l) => s + /*@bug:qty-subtotal*/l.price/*@else*/l.price * l.qty/*@end*/, 0);
    const ship = shipping === 'express' ? 199 : subtotal >= /*@bug:free-shipping-threshold*/1500/*@else*/1000/*@end*/ ? 0 : 99;
    const discount = code === 'FJORD10' ? round2((subtotal/*@bug:discount-on-shipping*/ + ship/*@else*//*@end*/) * 0.1) : 0;
    const total = round2(subtotal - discount + ship);
    return { subtotal, discount, shipping: ship, total, vat: round2(total * /*@bug:vat-line*/0.25/*@else*/0.2/*@end*/) };
  }
  const summary = (c) => `<div class="sum" id="summary">
    <div><span>${t('sum.subtotal')}</span><span data-sum="subtotal">${money(c.subtotal)}</span></div>
    ${c.discount ? `<div><span>${t('sum.discount')} (${esc(code)})</span><span data-sum="discount">−${money(c.discount)}</span></div>` : ''}
    <div><span>${t('sum.shipping')}</span><span data-sum="shipping">${c.shipping ? money(c.shipping) : t('sum.free')}</span></div>
    <div class="total"><span>${t('sum.total')}</span><span data-sum="total">${money(c.total)}</span></div>
    <div class="muted"><span>${t('sum.vat')}</span><span data-sum="vat">${money(c.vat)}</span></div></div>`;

  function renderHeader() {
    document.documentElement.lang = lang === 'no' ? 'nb' : 'en';
    $('#lang').value = lang;
    document.querySelectorAll('[data-t]').forEach((el) => { el.textContent = t(el.dataset.t); });
    const n = cart.reduce((s, l) => s + Math.max(0, l.qty), 0);
    $('#cartLink').textContent = `${t('nav.cart')} (${n})`;
    $('#authLinks').innerHTML = user
      ? `<a href="#/account">${t('nav.account')}</a> <button class="link" id="logout" style="color:#fff">${t('nav.logout')}</button>`
      : `<a href="#/login">${t('nav.login')}</a> · <a href="#/signup">${t('nav.signup')}</a>`;
    const lo = $('#logout');
    if (lo) lo.onclick = async () => { await api('POST', '/api/logout'); user = null; renderHeader(); location.hash = '#/'; };
    $('#promoText').textContent = t('promo.text');
    $('#promoClose').setAttribute('aria-label', t('promo.close'));
    $('#lang').setAttribute('aria-label', t('nav.language'));
  }

  async function catalog(q = '') {
    const { j } = await api('GET', '/api/products');
    const list = (j.products ?? []).filter((p) => !q || /*@bug:search-case*/p.name.includes(q.trim())/*@else*/p.name.toLowerCase().includes(q.trim().toLowerCase())/*@end*/);
    app.innerHTML = `<h1>${t('catalog.title')}</h1>
      <p><input id="search" type="search" placeholder="${t('catalog.search')}" aria-label="${t('catalog.search')}" value="${esc(q)}"></p>
      <div class="grid">${list.map((p) => `<div class="card"><h3><a href="#/p/${p.id}">${esc(p.name)}</a></h3>
        <div>${money(p.price)}</div><div class="muted ${p.stock ? '' : 'soldout'}">${p.stock ? t('stock.in', { n: p.stock }) : t('stock.out')}</div></div>`).join('') || `<p>${t('catalog.none')}</p>`}</div>`;
    const s = $('#search');
    s.onkeydown = (e) => { if (e.key === 'Enter') catalog(s.value); };
    s.onsearch = () => catalog(s.value);
    if (q) { s.focus(); s.setSelectionRange(q.length, q.length); }
  }

  async function product(id) {
    const { ok, j } = await api('GET', `/api/products/${encodeURIComponent(id)}`);
    if (!ok) { app.innerHTML = `<h1>${t('notfound')}</h1>`; return; }
    const p = j.product;
    const sold = p.stock <= 0;
    app.innerHTML = `<p><a href="#/">${t('product.back')}</a></p><h1>${esc(p.name)}</h1>
      <p style="font-size:22px">${money(p.price)}</p><p class="${sold ? 'soldout' : 'muted'}" id="stock">${sold ? t('stock.out') : t('stock.in', { n: p.stock })}</p>
      <label for="qty">${t('product.qty')}</label><input id="qty" type="number" min="1" max="${Math.max(1, p.stock)}" value="1" ${sold ? 'disabled' : ''}>
      <p><button id="add" ${/*@bug:soldout-addable*/''/*@else*/sold ? 'disabled' : ''/*@end*/}>${sold ? t('stock.out') : t('product.add')}</button></p><div id="msg"></div>`;
    const clampQty = () => { const q = $('#qty'); const v = Math.floor(Number(q.value)); q.value = String(Math.min(Math.max(1, p.stock), Math.max(1, Number.isFinite(v) ? v : 1))); };
    $('#qty').onchange = clampQty;
    $('#add').onclick = () => {
      clampQty();
      const qty = Math.max(1, Math.floor(Number($('#qty').value) || 1));
      const line = cart.find((l) => l.id === p.id);
      const before = line ? line.qty : 0;
      if (line) line.qty = /*@bug:soldout-addable*/line.qty + qty/*@else*/Math.min(p.stock, line.qty + qty)/*@end*/;
      else cart.push({ id: p.id, name: p.name, price: p.price, qty: /*@bug:soldout-addable*/qty/*@else*/Math.min(p.stock, qty)/*@end*/, stock: p.stock });
      saveCart();
      const now = cart.find((l) => l.id === p.id).qty;
      const msg = now - before < qty ? t('product.max', { n: now }) : t('product.added');
      $('#msg').innerHTML = `<div class="notice">${msg} <a href="#/cart">${t('nav.cart')}</a></div>`;
    };
  }

  function cartPage(note = '') {
    if (!cart.length) { app.innerHTML = `<h1>${t('cart.title')}</h1><p>${t('cart.empty')}</p>`; return; }
    const c = calc('standard');
    app.innerHTML = `<h1>${t('cart.title')}</h1>
      <table><thead><tr><th>${t('cart.product')}</th><th class="num">${t('cart.price')}</th><th>${t('cart.qty')}</th><th class="num">${t('cart.line')}</th><th></th></tr></thead><tbody>
      ${cart.map((l, i) => `<tr><td>${esc(l.name)}</td><td class="num">${money(l.price)}</td>
        <td><input type="number" data-i="${i}" class="q" min="1" max="${l.stock}" value="${l.qty}" aria-label="${t('cart.qty')} ${esc(l.name)}" style="width:80px"></td>
        <td class="num">${money(l.price * l.qty)}</td><td><button class="link rm" data-i="${i}">${t('cart.remove')}</button></td></tr>`).join('')}
      </tbody></table>
      <p><label for="code">${t('cart.code')}</label><input id="code" value="${esc(code)}"> <button id="apply">${t('cart.apply')}</button></p>
      <div id="codeMsg">${note}</div>
      ${summary(c)}
      <div class="cart-actions"><a class="button" id="toCheckout" href="#/checkout">${t('cart.checkout')}</a></div>`;
    document.querySelectorAll('.q').forEach((el) => {
      el.onchange = () => {
        const i = Number(el.dataset.i);
        const v = Math.floor(Number(el.value));
        /*@bug:negative-qty*/if (Number.isFinite(v)) cart[i].qty = Math.min(cart[i].stock, v);/*@else*/if (!Number.isFinite(v) || v < 1) cart.splice(i, 1); else cart[i].qty = Math.min(cart[i].stock, v);/*@end*/
        saveCart(); cartPage();
      };
    });
    document.querySelectorAll('.rm').forEach((el) => { el.onclick = () => { cart.splice(Number(el.dataset.i), 1); saveCart(); cartPage(); }; });
    $('#apply').onclick = () => {
      const v = $('#code').value.trim().toUpperCase();
      if (v === 'FJORD10') { code = v; store.set('bb_code', code); cartPage(`<div class="notice">${t('cart.codeOk', { c: v })}</div>`); }
      else { code = ''; store.set('bb_code', ''); cartPage(`<div class="error">${t('cart.codeBad')}</div>`); }
    };
  }

  const postalOk = (v) => /*@bug:postal-letters*/v.trim().length === 4/*@else*//^\d{4}$/.test(v.trim())/*@end*/;
  function checkout() {
    if (!cart.length) { location.hash = '#/cart'; return; }
    const f = { name: user?.name ?? '', email: user?.email ?? '', address: '', postal: '', city: '', shipping: 'standard', terms: false };
    let submitting = false;
    const key = Math.random().toString(36).slice(2) + Date.now().toString(36);
    app.innerHTML = `<h1>${t('checkout.title')}</h1>
      ${user ? '' : `<p>${t('checkout.haveAccount')} <a href="#/login?next=checkout" id="checkoutLogin">${t('nav.login')}</a></p>`}
      <div class="cols"><form id="form" novalidate>
        <label for="f-name">${t('checkout.name')}</label><input id="f-name" autocomplete="name">
        <label for="f-email">${t('checkout.email')}</label><input id="f-email" type="email" autocomplete="email"><div class="error" id="e-email"></div>
        <label for="f-address">${t('checkout.address')}</label><input id="f-address" autocomplete="street-address">
        <label for="f-postal">${t('checkout.postal')}</label><input id="f-postal" inputmode="numeric" autocomplete="postal-code" style="width:110px"><div class="error" id="e-postal"></div>
        <label for="f-city">${t('checkout.city')}</label><input id="f-city" autocomplete="address-level2">
        <fieldset style="margin-top:12px"><legend>${t('checkout.shipping')}</legend>
          <label style="font-weight:400"><input type="radio" name="ship" value="standard" checked> ${t('checkout.standard')}</label>
          <label style="font-weight:400"><input type="radio" name="ship" value="express"> ${t('checkout.express')}</label></fieldset>
        <p class="muted">${t('checkout.invoice')}</p>
        <label style="font-weight:400"><input type="checkbox" id="f-terms"> ${t('checkout.terms')}</label>
        <p><button type="submit" id="place" disabled>${t('checkout.place')}</button></p><div class="error" id="e-order"></div>
      </form><div id="sumBox"></div></div>`;
    $('#f-name').value = f.name; $('#f-email').value = f.email;
    const can = () => !!(f.name.trim() && EMAIL.test(f.email.trim()) && f.address.trim() && f.city.trim() && postalOk(f.postal) && f.terms && cart.length/*@bug:postal-leading-zero*/ && String(parseInt(f.postal, 10)).length === 4/*@else*//*@end*/);
    const refresh = () => {
      $('#sumBox').innerHTML = summary(calc(f.shipping));
      $('#e-postal').textContent = f.postal && !postalOk(f.postal) ? t('checkout.postalErr') : '';
      $('#e-email').textContent = f.email && !EMAIL.test(f.email.trim()) ? t('checkout.emailErr') : '';
      /*@bug:double-submit*/$('#place').disabled = !can();/*@else*/$('#place').disabled = submitting || !can();/*@end*/
    };
    for (const k of ['name', 'email', 'address', 'postal', 'city']) $(`#f-${k}`).oninput = (e) => { f[k] = e.target.value; refresh(); };
    $('#f-terms').onchange = (e) => { f.terms = e.target.checked; refresh(); };
    document.querySelectorAll('input[name=ship]').forEach((r) => { r.onchange = () => { f.shipping = r.value; refresh(); }; });
    $('#form').onsubmit = async (e) => {
      e.preventDefault();
      /*@bug:double-submit*/if (!can()) return;/*@else*/if (submitting || !can()) return;
      submitting = true;/*@end*/
      $('#place').textContent = t('checkout.placing');
      refresh();
      const r = await api('POST', '/api/orders', { items: cart.map((l) => ({ id: l.id, qty: l.qty })), shipping: f.shipping, code,
        customer: { name: f.name.trim(), email: f.email.trim(), address: f.address.trim(), postal: f.postal.trim(), city: f.city.trim() }/*@bug:double-submit*//*@else*/, key/*@end*/ });
      submitting = false;
      if (!r.ok) { $('#e-order').textContent = errText(r.j); $('#place').textContent = t('checkout.place'); refresh(); return; }
      lastOrder = { ...r.j, email: f.email.trim(), items: cart.map((l) => ({ ...l })) };
      cart = []; code = ''; store.set('bb_code', ''); saveCart();
      location.hash = `#/order/${r.j.orderNo}`;
    };
    refresh();
  }

  function orderPage(no) {
    if (!lastOrder || lastOrder.orderNo !== no) { app.innerHTML = `<h1>${t('order.number')} ${esc(no)}</h1><p>${t('order.saved')}</p>`; return; }
    const o = lastOrder.totals;
    app.innerHTML = `<h1>${t('order.title')}</h1><p>${t('order.number')}: <strong id="orderNo">${esc(no)}</strong></p>
      <table><tbody>${lastOrder.items.map((l) => `<tr><td>${l.qty} × ${esc(l.name)}</td><td class="num">${money(l.price * l.qty)}</td></tr>`).join('')}</tbody></table>
      <div class="sum"><div><span>${t('sum.shipping')}</span><span>${o.shipping ? money(o.shipping) : t('sum.free')}</span></div>
      ${o.discount ? `<div><span>${t('sum.discount')}</span><span>−${money(o.discount)}</span></div>` : ''}
      <div class="total"><span>${t('sum.total')}</span><span id="orderTotal">${money(/*@bug:confirmation-total*/o.total - o.shipping/*@else*/o.total/*@end*/)}</span></div></div>
      <p>${t('order.mail', { e: esc(lastOrder.email) })}</p>`;
  }

  function loginPage(next) {
    app.innerHTML = `<h1>${t('login.title')}</h1><form id="lf" novalidate style="max-width:360px">
      <label for="l-email">${t('login.email')}</label><input id="l-email" type="email" style="width:100%">
      <label for="l-password">${t('login.password')}</label><input id="l-password" type="password" style="width:100%">
      <p><button type="submit">${t('login.submit')}</button></p><div class="error" id="l-err"></div></form>
      <p>${t('login.noAccount')} <a href="#/signup">${t('nav.signup')}</a></p>`;
    $('#lf').onsubmit = async (e) => {
      e.preventDefault();
      const r = await api('POST', '/api/login', { email: $('#l-email').value, password: $('#l-password').value });
      if (!r.ok) { $('#l-err').textContent = errText(r.j); return; }
      await loadUser();
      location.hash = /*@bug:login-redirect*/'#/'/*@else*/next === 'checkout' ? '#/checkout' : '#/account'/*@end*/;
    };
  }

  function signupPage() {
    app.innerHTML = `<h1>${t('signup.title')}</h1><form id="sf" novalidate style="max-width:360px">
      <label for="s-name">${t('signup.name')}</label><input id="s-name" style="width:100%">
      <label for="s-email">${t('login.email')}</label><input id="s-email" type="email" style="width:100%">
      <label for="s-password">${t('login.password')}</label><input id="s-password" type="password" style="width:100%"><div class="muted">${t('signup.hint')}</div>
      <p><button type="submit">${t('signup.submit')}</button></p><div class="error" id="s-err"></div></form>`;
    $('#sf').onsubmit = async (e) => {
      e.preventDefault();
      const r = await api('POST', '/api/signup', { name: $('#s-name').value, email: $('#s-email').value, password: $('#s-password').value });
      if (!r.ok) { $('#s-err').textContent = errText(r.j); return; }
      await loadUser();
      location.hash = '#/account';
    };
  }

  async function accountPage() {
    if (!user) { location.hash = '#/login?next=account'; return; }
    const { j } = await api('GET', '/api/me/orders');
    const orders = j.orders ?? [];
    app.innerHTML = `<h1>${t('account.title')}</h1><p id="who">${t('account.signedIn', { e: esc(user.email) })}</p><h2>${t('account.orders')}</h2>
      ${orders.length ? `<table><tbody>${orders.map((o) => `<tr><td>${esc(o.orderNo)}</td><td>${esc(o.createdAt.slice(0, 10))}</td><td class="num">${money(o.total)}</td></tr>`).join('')}</tbody></table>` : `<p>${t('account.noOrders')}</p>`}`;
  }

  async function loadUser() {
    const { j } = await api('GET', '/api/me');
    user = j.user ?? null;
    renderHeader();
  }

  async function route() {
    const h = location.hash || '#/';
    const [p, qs] = h.slice(1).split('?');
    const next = new URLSearchParams(qs ?? '').get('next');
    renderHeader();
    if (p === '/' || p === '') return catalog();
    let m;
    if ((m = p.match(/^\/p\/([a-z0-9-]+)$/))) return product(m[1]);
    if (p === '/cart') return cartPage();
    if (p === '/checkout') return checkout();
    if (p === '/login') return loginPage(next);
    if (p === '/signup') return signupPage();
    if (p === '/account') return accountPage();
    if ((m = p.match(/^\/order\/([A-Z0-9-]+)$/))) return orderPage(m[1]);
    app.innerHTML = `<h1>${t('notfound')}</h1>`;
  }

  $('#lang').onchange = (e) => {
    lang = e.target.value === 'no' ? 'no' : 'en';
    store.set('bb_lang', lang);
    /*@bug:lang-clears-cart*/cart = []; saveCart();/*@else*//*@end*/
    route();
  };
  if (store.get('bb_promo_closed', false)) $('#promo').style.display = 'none';
  $('#promoClose').onclick = () => { $('#promo').style.display = 'none'; store.set('bb_promo_closed', true); };
  window.addEventListener('hashchange', route);
  /*@bug:session-reload*/route();/*@else*/loadUser().then(route);/*@end*/
})();
