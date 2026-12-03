// P2 B3: bot-wall detector fixtures (one per vendor + negatives), site memory, politeness, orphan-browser matching.
// Plain script: npx tsx server/walls.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AUTOPILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-walls-'));
process.env.AUTOPILOT_NAV_GAP_MS = '300';
const W = await import('./walls.js');
const { orphansOf, userDataDirOf, isPaymentFrameUrl } = await import('./browser-host.js');
const { localTarget } = await import('./net.js');

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures++;
};
const page = (body: string, title = 'Shop', head = '') => `<!doctype html><html><head><title>${title}</title>${head}</head><body>${body}</body></html>`;
const long = '<p>' + 'Great products at great prices, free shipping over 500 kr. '.repeat(80) + '</p>';

// ---------- positives, one per vendor
const cases: [string, Parameters<typeof W.detectWall>[0], string, string][] = [
  ['Cloudflare managed challenge page', { url: 'https://shop.no/', title: 'Just a moment...', html: page('<div id="challenge-running">Checking if the site connection is secure</div><script>window._cf_chl_opt={cvId:"3"}</script>', 'Just a moment...') }, 'cloudflare', 'interstitial'],
  ['Cloudflare by cf-mitigated header', { url: 'https://shop.no/', title: 'x', html: page('x'), status: 403, headers: { 'cf-mitigated': 'challenge' } }, 'cloudflare', 'interstitial'],
  ['Cloudflare localized title (Norwegian) + turnstile frame', { url: 'https://shop.no/', title: 'Et øyeblikk …', html: page('<div>…</div>', 'Et øyeblikk …'), frames: [{ url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x', visible: true }] }, 'cloudflare', 'interstitial'],
  ['Cloudflare block page', { url: 'https://shop.no/', title: 'Attention Required! | Cloudflare', html: page('<h1>Sorry, you have been blocked</h1><p>Cloudflare Ray ID: 8a</p>', 'Attention Required! | Cloudflare') }, 'cloudflare', 'block'],
  ['hCaptcha visible challenge', { url: 'https://shop.no/login', title: 'Log in', html: page(long), frames: [{ url: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=challenge&id=0x', visible: true }] }, 'hcaptcha', 'captcha'],
  ['reCAPTCHA visible image challenge (bframe)', { url: 'https://shop.no/login', title: 'Log in', html: page(long), frames: [{ url: 'https://www.google.com/recaptcha/api2/anchor?k=x&size=normal', visible: true }, { url: 'https://www.google.com/recaptcha/api2/bframe?k=x', visible: true }] }, 'recaptcha', 'captcha'],
  ['Google unusual traffic', { url: 'https://www.google.com/sorry/index?continue=x', title: 'https://www.google.com/search', html: page('Our systems have detected unusual traffic') }, 'recaptcha', 'captcha'],
  ['DataDome captcha frame', { url: 'https://shop.fr/p/1', title: 'shop.fr', html: page('<iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=x"></iframe>'), frames: [{ url: 'https://geo.captcha-delivery.com/captcha/?initialCid=x', visible: true }] }, 'datadome', 'captcha'],
  ['PerimeterX Press & Hold', { url: 'https://shop.com/', title: 'Access to this page has been denied', html: page('<h1>Press &amp; Hold to confirm you are a human</h1><div id="px-captcha"></div><script src="https://captcha.px-cdn.net/x/captcha.js"></script>', 'Access to this page has been denied') }, 'perimeterx', 'captcha'],
  ['Akamai sec-cpt interstitial', { url: 'https://shop.com/', title: 'shop', html: page('<div id="sec-if-cpt-container"><div id="sec-cpt-if"></div></div>') }, 'akamai', 'interstitial'],
  ['Akamai Access Denied block', { url: 'https://shop.com/', title: 'Access Denied', html: page('<h1>Access Denied</h1>You don\'t have permission to access "http://shop.com/" on this server.<p>Reference #18.4a2e1002.1733.1</p><p>https://errors.edgesuite.net/18.4a</p>', 'Access Denied') }, 'akamai', 'block'],
  ['generic "verify you are human" short page', { url: 'https://shop.no/', title: 'Security check', html: page('<h1>Verify you are human</h1><p>Please complete the check.</p>', 'Security check') }, 'unknown', 'captcha'],
  ['generic Norwegian "bekreft at du er et menneske"', { url: 'https://butikk.no/', title: 'Sjekk', html: page('<h1>Bekreft at du er et menneske</h1>', 'Sjekk') }, 'unknown', 'captcha'],
  ['Turnstile widget on a normal login form = widget', { url: 'https://shop.no/login', title: 'Log in', html: page(long + '<div class="cf-turnstile"></div>'), frames: [{ url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile/if/x', visible: true }] }, 'cloudflare', 'widget'],
  ['reCAPTCHA checkbox only = widget', { url: 'https://shop.no/contact', title: 'Contact', html: page(long), frames: [{ url: 'https://www.google.com/recaptcha/api2/anchor?k=x&size=normal', visible: true }, { url: 'https://www.google.com/recaptcha/api2/bframe?k=x', visible: false }] }, 'recaptcha', 'widget'],
];
for (const [name, sig, vendor, kind] of cases) {
  const w = W.detectWall(sig);
  check(`wall: ${name}`, !!w && w.vendor === vendor && w.kind === kind, w);
}

// ---------- negatives
const negatives: [string, Parameters<typeof W.detectWall>[0]][] = [
  ['normal page that mentions "captcha" and "verify you are human" in body text', { url: 'https://blog.no/captcha', title: 'How CAPTCHAs work', html: page('<h1>How CAPTCHAs work</h1>' + long + '<p>Sites ask you to verify you are human with a captcha such as reCAPTCHA or hCaptcha.</p>') }],
  ['PerimeterX sensor script only', { url: 'https://shop.com/', title: 'Shop', html: page(long + '<script src="https://client.perimeterx.net/PXabc/main.min.js"></script><script>window._pxAppId="PXabc"</script>') }],
  ['DataDome tags.js only', { url: 'https://shop.fr/', title: 'Shop', html: page(long + '<script src="https://js.datadome.co/tags.js"></script>') }],
  ['invisible reCAPTCHA v3 / idle off-screen bframe', { url: 'https://shop.no/', title: 'Shop', html: page(long), frames: [{ url: 'https://www.google.com/recaptcha/api2/anchor?k=x&size=invisible', visible: true }, { url: 'https://www.google.com/recaptcha/api2/bframe?k=x', visible: false }] }],
  ['hCaptcha challenge frame present but hidden', { url: 'https://shop.no/', title: 'Shop', html: page(long), frames: [{ url: 'https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=challenge', visible: false }] }],
  ['Cloudflare-served normal page (cdn-cgi scripts, ordinary title)', { url: 'https://shop.no/', title: 'Kortkongen', html: page(long + '<script src="/cdn-cgi/scripts/email-decode.min.js"></script><script>/* cloudflare */</script>') }],
  ['demo shop', { url: 'http://kortkongen.localhost:8088/', title: 'Kortkongen', html: page('<h1>Kortkongen</h1><button>Add to cart</button>' + long) }],
  ['SPA loading title "Einen Moment" on a Cloudflare-proxied site (insights beacon)', { url: 'https://shop.de/', title: 'Einen Moment bitte', html: page(long + '<script src="https://static.cloudflareinsights.com/beacon.min.js"></script>', 'Einen Moment bitte') }],
  ['"Just a moment" in a normal title without Cloudflare', { url: 'https://blog.no/', title: 'Just a moment of calm', html: page(long) }],
];
for (const [name, sig] of negatives) {
  const w = W.detectWall(sig);
  check(`no wall: ${name}`, w === null, w);
}

// ---------- siteOf
check('siteOf: www stripped, eTLD+1', W.siteOf('https://www.elkjop.no/x') === 'elkjop.no' && W.siteOf('https://a.b.shop.co.uk/') === 'shop.co.uk');
check('siteOf: *.localhost keeps the shop', W.siteOf('http://kortkongen.localhost:8088/') === 'kortkongen.localhost');

// ---------- site memory + prompt line
W.recordWall('shop.no', { at: new Date(Date.now() - 5 * 86_400_000).toISOString(), vendor: 'cloudflare', kind: 'interstitial', resolvedBy: 'human', userSeconds: 20 });
W.recordWall('shop.no', { at: new Date().toISOString(), vendor: 'cloudflare', kind: 'interstitial', resolvedBy: 'open' });
W.recordWall('shop.no', { at: new Date().toISOString(), vendor: 'cloudflare', kind: 'interstitial', resolvedBy: 'auto_cleared', userSeconds: 4 }, true);
const mem = W.readSite('shop.no');
check('site memory: open event replaced, counts kept', mem?.walls === 2 && mem.vendors.cloudflare === 2 && mem.resolvedBy.human === 1 && mem.resolvedBy.auto_cleared === 1 && mem.userSeconds === 24, mem);
const line = W.siteLine('shop.no') ?? '';
check('prompt line mentions vendor, count, calm pace', /Cloudflare check 2 times/.test(line) && /calm pace/.test(line), line);
check('no prompt line for an unknown site', W.siteLine('never.no') === null);
const memFile = fs.readFileSync(path.join(process.env.AUTOPILOT_HOME!, 'sites', 'shop.no.json'), 'utf8');
check('site memory holds no page content', !/<|html|password/i.test(memFile));

// ---------- politeness
W.resetPoliteness();
let t0 = Date.now();
await W.politeBeforeNavigate('https://shop.no/a');
await W.politeBeforeNavigate('https://www.shop.no/b');
check('navigation gap per domain', Date.now() - t0 >= 280, Date.now() - t0);
t0 = Date.now();
await W.politeBeforeNavigate('https://other.no/a');
check('other domains are not delayed', Date.now() - t0 < 100);
W.noteRetryAfter('https://slow.no/x', '1');
t0 = Date.now();
await W.politeBeforeNavigate('https://slow.no/y');
check('429 Retry-After honoured', Date.now() - t0 >= 900, Date.now() - t0);
W.noteRetryAfter('https://slow.no/x', '3600');
const why = await W.politeBeforeNavigate('https://slow.no/y');
check('long Retry-After denies instead of waiting', !!why && /429/.test(why), why);

// ---------- orphaned browser matching (profile lock)
const prof = 'C:\\Users\\u\\.autopilot\\browser-profile';
const procs = [
  { pid: 10, ppid: 999, cmd: `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="${prof}" --no-first-run` },
  { pid: 11, ppid: 10, cmd: `chrome.exe --type=renderer --user-data-dir="${prof}"` },
  { pid: 12, ppid: 998, cmd: `chrome.exe --user-data-dir=C:/Users/u/.autopilot/browser-profile-old` },
  { pid: 13, ppid: 997, cmd: 'chrome.exe --profile-directory=Default' },
  { pid: 14, ppid: 500, cmd: `chrome.exe --user-data-dir=c:/users/u/.autopilot/browser-profile/` },
];
const alive = (pid: number) => pid === 500;
const orphans = process.platform === 'win32' ? orphansOf(procs, prof, alive) : [10];
check('orphans: only our exact profile, main process, dead parent', orphans.join() === '10', orphans);
check('user-data-dir parse (quoted and bare)', userDataDirOf(procs[0].cmd) === prof && userDataDirOf(procs[2].cmd) === 'C:/Users/u/.autopilot/browser-profile-old');

// ---------- payment frames (screencast suppression)
check('payment frames detected', ['https://js.stripe.com/v3/elements-inner-card.html', 'https://checkoutshopper-live.adyen.com/x', 'http://pay.localhost:8099/index.html', 'https://acs.bank.no/3ds/challenge'].every(isPaymentFrameUrl));
check('ordinary frames are not payment frames', !['https://www.youtube.com/embed/x', 'https://www.google.com/recaptcha/api2/anchor', 'about:blank'].some(isPaymentFrameUrl));

// ---------- *.localhost for Node fetch
const lt = localTarget('http://kortkongen.localhost:8088/__test/orders?x=1');
check('localTarget maps *.localhost to 127.0.0.1 + Host', lt?.url === 'http://127.0.0.1:8088/__test/orders?x=1' && lt.host === 'kortkongen.localhost:8088', lt);
check('localTarget leaves real hosts alone', localTarget('https://example.com/') === null);

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
