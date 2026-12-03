// P2 C4: real-Chrome consent and gating, token diet, route probes (probe and log), hostile sites, pacing.
// Plain script: npx tsx server/c4.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AUTOPILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-c4-'));
delete process.env.AUTOPILOT_NAV_GAP_MS;
const RC = await import('./real-chrome.js');
const PIN = await import('./approval-pin.js');
const R = await import('./routes.js');
const D = await import('./diet.js');
const W = await import('./walls.js');
const C4 = await import('./c4.js');
const { looksLikeCard } = await import('../cli/commands/hands-cli.js');
const { interactiveSnapshot, parseSnapshot } = await import('./hands.js');
const { effectivePolicy } = await import('./wallet.js');

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures++;
};
const home = process.env.AUTOPILOT_HOME!;

// ---------------------------------------------------------------- consent
check('consent: off by default', RC.consentState().ok === false);
check('enable: no PIN set -> refused', RC.enableRealChrome('whatever1').ok === false);
PIN.setPin('test-pin-9137');
check('enable: wrong PIN -> refused', RC.enableRealChrome('wrong-pin-0000').ok === false);
PIN._resetPinLock();
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ browser: 'playwright', handsCareful: true }));
const en = RC.enableRealChrome('test-pin-9137', { userDataDir: path.join(home, 'throwaway-chrome') });
check('enable: right PIN -> on', en.ok, en);
check('consent: ok after enable', RC.consentState().ok === true);
const settings = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
check('settings: other keys kept', settings.browser === 'playwright' && settings.handsCareful === true);
check('wallet: card mode forced to handoff while consented', (() => {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ payment: { mode: 'card' } }));
  const p = effectivePolicy();
  return p.mode === 'handoff' && /real Chrome/.test(p.note ?? '');
})());
// forged consent: edit settings without the PIN
const forged = { ...settings.realChrome, pinStamp: 'deadbeef'.repeat(4) };
check('consent: forged stamp -> void', RC.consentState(forged).ok === false);
check('consent: old version -> void', RC.consentState({ ...settings.realChrome, consentVersion: 0 }).ok === false);
PIN._resetPinLock();
PIN.setPin('other-pin-5521', 'test-pin-9137');
check('consent: PIN changed -> void', RC.consentState().ok === false);
RC.disableRealChrome();
check('disable: off', RC.consentState().ok === false && RC.readRealChrome().enabled === false);

// ---------------------------------------------------------------- extension check (throwaway profile dir)
const udd = path.join(home, 'throwaway-chrome');
fs.mkdirSync(path.join(udd, 'Default'), { recursive: true });
fs.mkdirSync(path.join(udd, 'Profile 2'), { recursive: true });
check('extension: not installed', RC.extensionStatus({ enabled: true, userDataDir: udd }).installed === false);
fs.mkdirSync(path.join(udd, 'Profile 2', 'Extensions', RC.EXTENSION_ID), { recursive: true });
const es = RC.extensionStatus({ enabled: true, userDataDir: udd });
check('extension: found in Profile 2', es.installed && es.profile === 'Profile 2', es);
fs.writeFileSync(path.join(udd, 'Default', 'Preferences'), JSON.stringify({ extensions: { settings: { [RC.EXTENSION_ID]: { state: 1 } } } }));
fs.writeFileSync(path.join(udd, 'Local State'), JSON.stringify({ profile: { last_used: 'Default' } }));
check('extension: last used profile preferred', RC.extensionStatus({ enabled: true, userDataDir: udd }).profile === 'Default');
check('relay env list covers the token', RC.RELAY_ENV.includes('PLAYWRIGHT_MCP_EXTENSION_TOKEN'));

// ---------------------------------------------------------------- scoped context (fake)
{
  const user = { url: () => 'https://mail.example/', id: 'user' } as never;
  const ours = { url: () => 'https://shop.example/', id: 'ours' } as never;
  const pages = [user];
  const fake = { pages: () => pages, newPage: async () => ours, marker: 7 } as never;
  RC._testAttach(fake);
  pages.push(ours);
  const sc = RC.scopedContext(fake) as unknown as { pages: () => { id: string }[]; marker: number };
  check('scoped: hides the user tab shared at attach', sc.pages().map((p) => p.id).join() === 'ours');
  check('scoped: other props pass through', sc.marker === 7);
  check('owned: user tab not owned, ours owned', !RC.isOwnedPage(user) && RC.isOwnedPage(ours));
  RC.setDaemonOrigin('http://127.0.0.1:7777');
  check('owned: cockpit tab never owned', !RC.isOwnedPage({ url: () => 'http://127.0.0.1:7777/?token=x' } as never));
  RC.setDaemonOrigin(null);
  check('active flag', RC.realChromeActive());
  RC._testAttach(null);
  check('detached: everything owned again', RC.isOwnedPage(user) && !RC.realChromeActive());
}

// ---------------------------------------------------------------- guard check (pure)
const T = 'mcp__playwright__';
const noHostile = () => null;
const real = (over: Partial<Parameters<typeof C4.c4Check>[2]> = {}) => ({ real: true, taskHosts: ['shop.example'], page: { url: 'https://shop.example/p', owned: true }, hostile: noHostile, ...over }) as Parameters<typeof C4.c4Check>[2];
check('own window: navigate anywhere', C4.c4Check(`${T}browser_navigate`, { url: 'https://other.example/' }, { real: false, taskHosts: [], page: null, hostile: noHostile }) === null);
check('hostile: navigation refused (any mode)', /refused automated access/.test(C4.c4Check(`${T}browser_navigate`, { url: 'https://bad.example/x' }, { real: false, taskHosts: [], hostile: (s) => (s === 'bad.example' ? 'bad.example refused automated access' : null) }) ?? ''));
check('real: on-site click ok', C4.c4Check(`${T}browser_click`, { element: 'button "Buy"', target: 'e1' }, real()) === null);
check('real: evaluate refused', !!C4.c4Check(`${T}browser_evaluate`, { function: '() => document.cookie' }, real()));
check('real: run_code refused', !!C4.c4Check(`${T}browser_run_code`, { code: 'x' }, real()));
check('real: file upload refused', !!C4.c4Check(`${T}browser_file_upload`, { paths: ['C:/x'] }, real()));
check('real: tabs list refused', !!C4.c4Check(`${T}browser_tabs`, { action: 'list' }, real()));
check('real: tabs select refused', !!C4.c4Check(`${T}browser_tabs`, { action: 'select', index: 0 }, real()));
check('real: tabs new allowed', C4.c4Check(`${T}browser_tabs`, { action: 'new' }, real()) === null);
check('real: card placeholder refused', /card/i.test(C4.c4Check(`${T}browser_type`, { text: '{{card:default/number}}' }, real()) ?? ''));
check('real: user tab refused', /user's own tabs/.test(C4.c4Check(`${T}browser_snapshot`, {}, real({ page: { url: 'https://mail.example/', owned: false } })) ?? ''));
check('real: navigate off-task refused', /only works on the sites the task names/.test(C4.c4Check(`${T}browser_navigate`, { url: 'https://mail.google.com/' }, real()) ?? ''));
check('real: action on an off-task page refused', !!C4.c4Check(`${T}browser_click`, { target: 'e2' }, real({ page: { url: 'https://bank.example/', owned: true } })));
check('real: navigate on-task (subdomain) ok', C4.c4Check(`${T}browser_navigate`, { url: 'https://www.shop.example/cart' }, real()) === null);
check('real: about:blank ok', C4.c4Check(`${T}browser_snapshot`, {}, real({ page: { url: 'about:blank', owned: true } })) === null);
check('non-browser tool untouched', C4.c4Check('mcp__autopilot__finish_task', { url: 'https://x.example' }, real()) === null);

// ---------------------------------------------------------------- pacing + challenge-prone
const now = Date.parse('2026-12-02T12:00:00Z');
const mem = (events: { at: string; kind: string; resolvedBy: string }[]) => ({ domain: 'x', walls: events.length, vendors: {}, resolvedBy: {}, userSeconds: 0, events }) as never;
check('gap: no memory -> default', C4.gapForSite('a.example', now, null) === undefined);
check('gap: one auto-cleared check -> 3 s', C4.gapForSite('a.example', now, mem([{ at: '2026-11-30T10:00:00Z', kind: 'interstitial', resolvedBy: 'auto_cleared' }])) === 3000);
check('gap: 3 human checks -> 5 s', C4.gapForSite('a.example', now, mem([1, 2, 3].map((d) => ({ at: `2026-11-2${d}T10:00:00Z`, kind: 'captcha', resolvedBy: 'human' })))) === 5000);
check('gap: old checks ignored', C4.gapForSite('a.example', now, mem([{ at: '2026-09-01T10:00:00Z', kind: 'captcha', resolvedBy: 'human' }])) === undefined);
check('challenge-prone: 2 human', C4.challengeProne('a.example', now, mem([{ at: '2026-11-30T10:00:00Z', kind: 'captcha', resolvedBy: 'human' }, { at: '2026-12-01T10:00:00Z', kind: 'captcha', resolvedBy: 'timeout' }])));

// ---------------------------------------------------------------- hostile
const blocks = (days: string[], extra: Record<string, unknown> = {}) => ({ ...(mem(days.map((d) => ({ at: `${d}T10:00:00Z`, kind: 'block', resolvedBy: 'blocked' }))) as object), ...extra }) as never;
check('hostile: 2 blocks one day -> no', R.hostileOf('shop.no', now, blocks(['2026-11-30', '2026-11-30'])) === null);
check('hostile: blocks on 2 days -> yes', R.hostileOf('shop.no', now, blocks(['2026-11-29', '2026-11-30']))?.days === 2);
check('hostile: expires after 30 days', R.hostileOf('shop.no', now, blocks(['2026-10-01', '2026-10-02'])) === null);
check('hostile: never localhost', R.hostileOf('walls.localhost', now, blocks(['2026-11-29', '2026-11-30'])) === null);
check('hostile: never shared hosting', R.hostileOf('myshopify.com', now, blocks(['2026-11-29', '2026-11-30'])) === null);
check('hostile: forget clears', R.hostileOf('shop.no', now, blocks(['2026-11-29', '2026-11-30'], { forgetAt: '2026-12-01T00:00:00Z' })) === null);
check('hostile: probe-only robots never counts', R.hostileOf('shop.no', now, mem([])) === null);

// ---------------------------------------------------------------- robots
const rob = R.parseRobots(`User-agent: *\nDisallow: /checkout\nAllow: /checkout/help\nDisallow: /*?sort=\n\nUser-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: /\n\nSitemap: https://s.example/sitemap.xml`);
check('robots: allowed path', R.robotsAllows(rob, '/products.json?limit=1'));
check('robots: disallowed prefix', !R.robotsAllows(rob, '/checkout/pay'));
check('robots: longer allow wins', R.robotsAllows(rob, '/checkout/help'));
check('robots: wildcard', !R.robotsAllows(rob, '/c?sort=price'));
check('robots: not disallow-all for us', !R.robotsDisallowAll(rob));
check('robots: agent bans listed', R.agentBans(rob).join() === 'gptbot,claudebot', R.agentBans(rob));
check('robots: sitemaps', rob.sitemaps.length === 1);
check('robots: our own group wins', !R.robotsAllows(R.parseRobots('User-agent: *\nAllow: /\n\nUser-agent: Autopilot\nDisallow: /'), '/x'));
check('robots: disallow all', R.robotsDisallowAll(R.parseRobots('User-agent: *\nDisallow: /')));

// ---------------------------------------------------------------- hostProblem (SSRF)
check('host: private resolve refused', /private network/.test((await R.hostProblem('evil.example', async () => ['10.0.0.5'])) ?? ''));
check('host: metadata IP refused', !!(await R.hostProblem('169.254.169.254')));
check('host: public ok', (await R.hostProblem('shop.example', async () => ['93.184.216.34'])) === null);
check('host: loopback app ok', (await R.hostProblem('nordic-mugs.localhost')) === null);
check('host: junk refused', !!(await R.hostProblem('a b')));
for (const ip of ['::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:172.16.0.1', 'fe90::1', '64:ff9b::a9fe:a9fe', '198.18.0.1', 'ff02::1', '224.0.0.1', 'fd00::1'])
  check(`ip private: ${ip}`, R.isPrivateIp(ip));
for (const ip of ['93.184.216.34', '2606:4700::6810:84e5']) check(`ip public: ${ip}`, !R.isPrivateIp(ip));
{ // safeFetch: *.localhost pinned to loopback, body capped while streaming
  const http = await import('node:http');
  const big = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain', 'x-host': String(req.headers.host) }); res.end('x'.repeat(2_000_000)); });
  await new Promise<void>((r) => big.listen(0, '127.0.0.1', () => r()));
  const port = (big.address() as { port: number }).port;
  const r = await R.safeFetch(`http://capped.localhost:${port}/robots.txt`, { headers: { 'user-agent': R.USER_AGENT } });
  const body = await r.text();
  check('safeFetch: localhost host header kept', r.headers.get('x-host') === `capped.localhost:${port}`);
  check('safeFetch: body capped at 256 KB', body.length <= 256 * 1024 && body.length > 0, body.length);
  big.close();
}
{ // robots 5xx = assume complete disallow (RFC 9309)
  R._resetLimiter();
  const seen5: string[] = [];
  const r5 = await R.probeSite('down.example', { lookup: async () => ['93.184.216.34'], fetcher: async (u) => { seen5.push(u); return new Response('err', { status: 503 }); } });
  check('robots 503 -> nothing else fetched', seen5.length === 1 && r5.routes.skipped.some((s) => /robots/.test(s)), { seen5, r: r5.routes });
}

// ---------------------------------------------------------------- probeSite (fake fetcher)
{
  R._resetLimiter();
  const seen: string[] = [];
  const respond = (status: number, body: string, type = 'application/json', headers: Record<string, string> = {}) => new Response(body, { status, headers: { 'content-type': type, ...headers } });
  const fetcher = async (u: string, init: RequestInit) => {
    const p = new URL(u).pathname + new URL(u).search;
    seen.push(`${p} ${(init.headers as Record<string, string>)['user-agent']}`);
    if (p === '/robots.txt') return respond(200, 'User-agent: *\nDisallow: /cart\n', 'text/plain');
    if (p === '/.well-known/ucp') return respond(200, JSON.stringify({ version: '2026-01', capabilities: { checkout: {}, catalog: {} } }));
    if (p === '/.well-known/http-message-signatures-directory') return respond(302, '', 'text/html', { location: 'https://elsewhere.example/keys' });
    if (p === '/products.json?limit=1') return respond(200, JSON.stringify({ products: [{ id: 1 }] }));
    if (p === '/sitemap.xml') return respond(200, '<?xml version="1.0"?><urlset></urlset>', 'application/xml');
    if (p === '/products/blue-mug.json') return respond(200, JSON.stringify({ product: { title: 'Blue Mug', vendor: 'Nordic', variants: [{ title: 'Default', price: '199.00', available: true }] } }));
    return respond(404, 'no');
  };
  const r = await R.probeSite('shop.example', { fetcher, lookup: async () => ['93.184.216.34'], product: 'blue-mug' });
  check('probe: UCP found + capabilities', r.routes.ucp.found && r.routes.ucp.capabilities?.join() === 'checkout,catalog', r.routes.ucp);
  check('probe: off-host redirect not followed', !r.routes.webBotAuth.keyDirectory && r.routes.skipped.some((s) => /another host/.test(s)), r.routes);
  check('probe: shopify found', r.routes.shopify.found);
  check('probe: sitemap found', r.routes.sitemap.found);
  check('probe: product read', (r.product as { title?: string })?.title === 'Blue Mug');
  check('probe: ≤ 6 requests', seen.length <= 6, seen);
  check('probe: honest UA on every request', seen.every((s) => s.includes('Autopilot/') && s.includes('not a crawler')));
  const again = await R.probeSite('shop.example', { fetcher, lookup: async () => ['93.184.216.34'] });
  check('probe: cached 24 h', again.cached && seen.length <= 6);
  const file = JSON.parse(fs.readFileSync(path.join(home, 'sites', 'shop.example.json'), 'utf8'));
  check('probe: logged in sites/<domain>.json', file.routes?.ucp?.found === true);
  W.recordWall('shop.example', { at: new Date().toISOString(), vendor: 'cloudflare', kind: 'interstitial', resolvedBy: 'auto_cleared' });
  const after = JSON.parse(fs.readFileSync(path.join(home, 'sites', 'shop.example.json'), 'utf8'));
  check('walls: recordWall keeps the routes key', after.routes?.ucp?.found === true && after.walls === 1);
  R.noteWebMcp('shop.example', true);
  check('webmcp presence logged', R.cachedRoutes('shop.example')?.webmcp?.seen === true);
  check('summary mentions logged-only routes', /UCP manifest.*logged only/.test(R.routesSummary(R.cachedRoutes('shop.example')!)));

  R._resetLimiter();
  const seen2: string[] = [];
  const r2 = await R.probeSite('closed.example', { lookup: async () => ['93.184.216.34'], fetcher: async (u) => { seen2.push(u); return new URL(u).pathname === '/robots.txt' ? respond(200, 'User-agent: *\nDisallow: /', 'text/plain') : respond(200, '{}'); } });
  check('probe: robots disallow-all -> only robots fetched', r2.routes.robots.disallowAll === true && seen2.length === 1, seen2);
  check('probe: robots never makes a site hostile', R.hostileOf('closed.example') === null);
  let refused = '';
  try { await R.probeSite('intranet.example', { lookup: async () => ['192.168.1.4'], fetcher: async () => respond(200, '') }); } catch (e) { refused = (e as Error).message; }
  check('probe: private network refused', /private network/.test(refused));
}

// ---------------------------------------------------------------- token diet
const yaml = [
  '- banner [ref=e1]:',
  '  - link "Nordic Mugs" [ref=e2] [cursor=pointer]:',
  '    - /url: /',
  '  - navigation [ref=e3]:',
  '    - list [ref=e4]:',
  '      - listitem [ref=e5]:',
  '        - link "Mugs" [ref=e6] [cursor=pointer]:',
  '          - /url: /mugs',
  '- main [ref=e7]:',
  '  - heading "Fjord Blue Mug" [level=1] [ref=e8]',
  '  - paragraph [ref=e9]: Hand-made stoneware from a small studio by the fjord, glazed in deep blue, 350 ml.',
  '  - generic [ref=e10]: 199 kr',
  '  - img "Mug photo" [ref=e11]',
  '  - combobox "Size" [ref=e12]:',
  '    - option "Small" [selected]',
  '  - button "Add to cart" [disabled] [ref=e13] [cursor=pointer]',
  '  - alert [ref=e14]: Choose a size',
  '- contentinfo [ref=e15]:',
  '  - paragraph [ref=e16]: Copyright and lots of footer text that is not useful to act on at all',
].join('\n');
const iv = D.interactiveYaml(yaml);
check('diet: keeps links, combobox, button, heading, price, alert', ['"Nordic Mugs"', '"Mugs"', 'combobox "Size"', 'button "Add to cart"', 'heading "Fjord Blue Mug"', '199 kr', 'Choose a size'].every((s) => iv.text.includes(s)), iv.text);
check('diet: drops urls, img, prose, layout', !/\/url:|img "Mug|stoneware|Copyright|navigation \[/.test(iv.text), iv.text);
check('diet: strips cursor hints', !iv.text.includes('[cursor=pointer]'));
check('diet: smaller', iv.text.length < yaml.length * 0.75, { before: yaml.length, after: iv.text.length });
const capped = D.interactiveYaml(Array.from({ length: 2000 }, (_, i) => `- button "Item ${i}" [ref=e${i}]`).join('\n'), 600);
check('diet: capped + marked cut', capped.cut && capped.text.length <= 600);
{
  const megaMenu = ['- navigation [ref=n0]:', ...Array.from({ length: 400 }, (_, i) => `  - link "Category ${i}" [ref=n${i + 1}]`)].join('\n');
  const main = ['- main [ref=m0]:', '  - generic [ref=m1]: Total 1 299,00 kr', '  - button "Place order" [ref=m2]'].join('\n');
  const v = D.interactiveYaml(`${megaMenu}\n${main}`, 2000);
  check('diet: over the cap, navigation goes first and the total + pay button stay', v.cut && v.text.includes('Place order') && v.text.includes('Total 1 299,00 kr') && !v.text.includes('Category 1"'), v.text.slice(0, 200));
  const longPrice = D.interactiveYaml('- paragraph [ref=p1]: After the free trial your subscription renews automatically every month at 149,00 kr until you cancel it in settings.');
  check('diet: long line with a price kept', longPrice.text.includes('149,00 kr'));
}
const snapText = `- Page URL: http://nordic-mugs.localhost/p\n- Page Title: Mug\n\`\`\`yaml\n${yaml}\n\`\`\``;
const out = interactiveSnapshot(parseSnapshot(snapText));
check('diet: hands snapshot text framed + hint', out.includes('Interactive view') && out.includes('full:true') && out.includes('untrusted'));
check('fail-loud: disabled click refused', /disabled/.test(D.targetProblem(yaml, 'e13', 'click') ?? ''));
check('fail-loud: enabled ok', D.targetProblem(yaml, 'e12', 'select') === null);
check('fail-loud: hover on disabled not refused', D.targetProblem(yaml, 'e13', 'hover') === null);

// ---------------------------------------------------------------- CLI
check('cli: Luhn card refused', looksLikeCard('4111 1111 1111 1111'));
check('cli: order number not a card', !looksLikeCard('1234567890123'));
check('cli: short digits fine', !looksLikeCard('0150'));

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
