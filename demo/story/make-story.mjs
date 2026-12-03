// Builds the stage demo recording: Claude Code delegates "/autopilot order a mug", Autopilot shops and checks out,
// creates and types the account password from its local vault (the AI never sees it), you approve the order,
// and Claude Code gets the order number back.
//   node demo/story/make-story.mjs   ->  contracts/fixtures/story.jsonl and web/public/story.jsonl
// Frames are real screenshots of demo/shop (see demo/story/README.md). `cc_*` lines are for the cockpit's Claude Code
// pane only; the reducer ignores them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const frame = (name) => fs.readFileSync(path.join(here, 'frames', `${name}.png`)).toString('base64');

const DOMAIN = 'nordic-mugs.localhost';
const GOAL = 'Order one Fjord Blue Mug from nordic-mugs.localhost to my home address, pay by invoice';
let ts = Date.UTC(2026, 11, 1, 9, 0, 0);
const out = [];
const at = (ms, e) => { ts += ms; out.push({ ...e, ts }); };
let tool = 0;
const act = (pause, label, ms, shot) => {
  const id = `tc${++tool}`;
  at(pause, { t: 'tool_start', id, kind: 'browser', label, domain: DOMAIN });
  if (shot) at(Math.round(ms * 0.8), { t: 'frame', jpegBase64: frame(shot), domain: DOMAIN });
  at(shot ? Math.round(ms * 0.2) : ms, { t: 'tool_end', id, ok: true, ms });
};
let msg = 0;
const say = (pause, text) => {
  const id = `m${++msg}`;
  const words = text.split(/(?<= )/);
  at(pause, { t: 'text_delta', msgId: id, text: words.slice(0, Math.ceil(words.length / 2)).join('') });
  at(500, { t: 'text_delta', msgId: id, text: words.slice(Math.ceil(words.length / 2)).join('') });
  at(200, { t: 'text_done', msgId: id });
};

// --- Claude Code, in the user's project
at(0, { t: 'status', state: 'idle' });
at(600, { t: 'cc_prompt', text: '/autopilot order one Fjord Blue mug from nordic-mugs.localhost to my home address, pay by invoice' });
at(2600, { t: 'cc_say', text: 'This needs a real browser and a checkout, so I\'ll hand it to Autopilot. It asks you before anything risky.' });
at(1800, { t: 'cc_tool', text: `autopilot do "${GOAL}" --site ${DOMAIN}` });

// --- Autopilot picks it up
at(900, { t: 'task_new', id: 't1', source: 'claude_code', kind: 'delegated', goal: GOAL, projectDir: '~/code/mug-store' });
at(150, { t: 'task_state', id: 't1', state: 'running' });
at(100, { t: 'status', state: 'thinking' });
say(1400, 'On it. I\'ll fill checkout from your profile, create the account password in your vault, and stop for your approval before placing the order.');
at(900, { t: 'plan', title: 'Order a Fjord Blue Mug', steps: [
  { id: 's1', text: 'Open nordic-mugs.localhost', state: 'active' },
  { id: 's2', text: 'Add the Fjord Blue Mug to the cart', state: 'pending' },
  { id: 's3', text: 'Fill contact and shipping from profile.md', state: 'pending' },
  { id: 's4', text: 'Create account password (vault, never seen by the AI)', state: 'pending' },
  { id: 's5', text: 'Place the order (needs your approval)', state: 'pending' },
] });
at(600, { t: 'rung', domain: DOMAIN, rung: 1 });
at(200, { t: 'status', state: 'working' });

act(500, `Opened ${DOMAIN}`, 1600, 'home');
at(300, { t: 'step', id: 's1', state: 'done' });
at(100, { t: 'step', id: 's2', state: 'active' });
act(1200, 'Clicked "Add to cart" on Fjord Blue Mug', 900, 'added');
act(1100, 'Opened the cart', 1000, 'cart');
at(300, { t: 'step', id: 's2', state: 'done' });
at(100, { t: 'step', id: 's3', state: 'active', note: 'from profile.md' });
act(1000, 'Clicked "Go to checkout"', 1100, 'co0');
act(1300, 'Typed email from profile.md', 900);
act(700, 'Typed full name and street address', 1300, 'co2');
act(800, 'Typed postal code and city', 1100, 'co5');
act(700, 'Checked payment: Invoice, 14 days', 600);
at(400, { t: 'step', id: 's3', state: 'done' });

// --- the password: generated into the local vault, typed as a placeholder the server swaps in on this site only
at(300, { t: 'step', id: 's4', state: 'active', note: 'vault' });
const vid = `tc${++tool}`;
at(400, { t: 'tool_start', id: vid, kind: 'other', label: `Created a strong password and saved it to the vault (${DOMAIN})` });
at(700, { t: 'tool_end', id: vid, ok: true, ms: 700 });
act(500, `Typed password from vault 🔒 {{vault:${DOMAIN}/password}}`, 1000, 'copw');
at(300, { t: 'step', id: 's4', state: 'done', note: 'from vault, never seen' });

// --- approval before money moves
at(500, { t: 'step', id: 's5', state: 'active' });
at(600, { t: 'approval', id: 'ap1', risk: 'high', action: 'Place order: 238 kr to Nordic Mug Co.',
  details: '1 × Fjord Blue Mug 189 kr + shipping 49 kr. Invoice, pay within 14 days. Ships to Example Street 1, 0000 Exampleville.',
  scope: [DOMAIN, 'Place order', '238 kr'], frame: frame('copw') });
at(9000, { t: 'approval_resolved', id: 'ap1', decision: 'approved' });
act(500, 'Clicked "Place order · 238 kr"', 1400, 'done');
at(300, { t: 'step', id: 's5', state: 'done', note: 'order #NM-10427' });
at(500, { t: 'playbook', domain: DOMAIN, isNew: true });
at(300, { t: 'rung', domain: DOMAIN, rung: 2 });
at(400, { t: 'cards', id: 'c1', title: 'Order placed', items: [
  { id: 'o1', title: 'Fjord Blue Mug × 1', subtitle: 'Order #NM-10427 · ships to Exampleville', price: '238 kr', url: `http://${DOMAIN}:8088/#/done`,
    score: 100, badges: ['Invoice, 14 days', 'Confirmed'] },
] });
say(300, 'Order **#NM-10427** is confirmed: 238 kr on invoice. I created the account password and typed it from your vault without ever seeing it; your approval was the only step that needed you. Confirmation goes to test.person@example.com.');
at(500, { t: 'task_result', id: 't1', summary: 'Order #NM-10427 placed: 1 × Fjord Blue Mug, 238 kr on invoice.',
  data: { order: 'NM-10427', total: '238 kr', payment: 'invoice' }, ms: 39300, domains: [DOMAIN] });
at(150, { t: 'task_state', id: 't1', state: 'done' });
at(100, { t: 'status', state: 'idle' });

// --- back in Claude Code
at(1200, { t: 'cc_result', text: '{"state":"done","data":{"order":"NM-10427","total":"238 kr","payment":"invoice"}}' });
at(1500, { t: 'cc_say', text: 'Done. Autopilot placed order #NM-10427 (238 kr, invoice). It created the account password itself and typed it from your local vault, so nobody saw it, not even me. The only human step was approving the order. Next time it reuses the playbook it just wrote for this shop.' });

const text = out.map((e) => JSON.stringify(e)).join('\n') + '\n';
for (const p of ['contracts/fixtures/story.jsonl', 'web/public/story.jsonl']) fs.writeFileSync(path.join(repo, p), text);
console.log(`${out.length} events, ${((ts - out[0].ts) / 1000).toFixed(0)} s, ${(text.length / 1024).toFixed(0)} KB`);
