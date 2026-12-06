// Wallet: payment cards the AI never sees. Own file AUTOPILOT_HOME/wallet.enc, not the
// login vault. The operator writes placeholders such as {{card:default/number}} into a browser type/fill call; the
// wrapper below swaps in the real value only when this task has an APPROVED purchase (request_purchase) whose merchant
// matches the top page's domain. From the first card value typed until the page URL changes (or the task ends), browser
// screenshots and snapshots are replaced with a "payment details hidden" note, for the model, the cockpit and runs/.
//
// Encryption: wallet.enc is AES-256-GCM. The 32-byte key is protected by Windows DPAPI (CurrentUser, via PowerShell
// ConvertTo/From-SecureString, data on stdin), the macOS keychain (`security`, data on stdin), or else a key file
// wallet.key (0600) with a warning. AUTOPILOT_WALLET_KEYSTORE=file|dpapi|keychain forces one (tests use file).
//
// P2 K1 (WAVE-IJL B1): bound to the approval PIN. That OS key is the user's, so any program running as the user (an agent
// with a shell, outside Claude Code's hook) can open it, and approval-pin.json is just a file it can replace. Wallet v2
// therefore keeps every card under a random card key that is wrapped with scrypt(PIN) (same cost as the PIN file), inside
// the OS-key layer. Card summaries (brand, last 4, expiry) stay readable without the PIN. Only a purchase approval with
// the PIN typed opens the cards, for that task, for 15 minutes at most (approvePurchasePin, then cardsForPurchase for that one purchase). Adding a card
// needs the PIN too (so a wallet swapped for one under another PIN never receives a new card). A v1 wallet (no PIN yet,
// or made before K1) keeps working and is moved to v2 on `pin set` or the next purchase approval; doctor warns until then.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from 'node:crypto';
import { hasPin, kdfOk, kdfParams, notePinFailure, notePinOpenedWallet, pinMessage, pinProblem, scryptMaxmem, setPin, verifyPin } from './approval-pin.js'; // P2 K1
import type { CanUseTool, HookCallbackMatcher, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { Redactor, TaskControl } from './types.js';
import { paths, BROWSER } from './config.js';
import { scrubPans } from './pan.js';
import { approvedPurchases, pageDomain, pageUrl as pageUrlOf, observePageUrl, siteMatches, purchaseOnPage, autoApprovedOnProcessor, AUTO_ON_PROCESSOR, noteModelNavigation, forgetModelNavigation, noteActedOnPage, resultHow, type NavHow } from './purchase.js'; // P2 T2: purchaseOnPage, model navigations, actions on the page; P2 T2 (review): autoApprovedOnProcessor
import { isProcessorHostName, isProcessorCardFrameUrl, processorFrameRefusal, processorHostOf, processorName } from './card-frames.js'; // P2 T2
import { profileNeeds, readProfile } from './setup.js'; // [checkout] one-time setup
import { realChromeConsented } from './real-chrome.js'; // P2 C4

export const WALLET_FILE = () => path.join(paths.home, 'wallet.enc');
export const WALLET_KEY_FILE = () => path.join(paths.home, 'wallet.key');
export const SPEND_FILE = () => path.join(paths.home, 'spend.jsonl');
export const CONFIG_FILE = () => path.join(paths.home, 'config.json');
/** Where Playwright MCP saves snapshots/screenshots (operator.ts passes --output-dir). Swept for card data. */
export const BROWSER_OUT_DIR = () => path.join(paths.home, '.playwright-mcp');

/** ask_user kind "payment": the user is about to type a card by hand. Guards start hiding/sweeping as if typed. */
const handoffListeners = new Set<() => void>();
export function paymentHandoffStarted() { for (const f of handoffListeners) f(); }

// ---------- cards ----------

export interface StoredCard {
  label: string;
  number: string;      // digits only
  expMonth: string;    // "01".."12"
  expYear: string;     // "2029"
  name: string;
  zip: string;
  cvc?: string;        // only with `card add --store-cvc`
  addedAt: string;
}

export interface CardSummary { label: string; brand: string; last4: string; exp: string; hasCvc: boolean; display: string }

export function luhnOk(num: string): boolean {
  const d = num.replace(/\D/g, '');
  if (d.length < 12 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let x = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { x *= 2; if (x > 9) x -= 9; }
    sum += x;
  }
  return sum % 10 === 0;
}

export function cardBrand(num: string): string {
  if (/^4/.test(num)) return 'Visa';
  if (/^3[47]/.test(num)) return 'Amex';
  if (/^(5[1-5]|2(2[2-9]|[3-6]\d|7[01]|720))/.test(num)) return 'Mastercard';
  if (/^(6011|65|64[4-9])/.test(num)) return 'Discover';
  if (/^3(0[0-5]|[68])/.test(num)) return 'Diners';
  if (/^35/.test(num)) return 'JCB';
  return 'Card';
}

export function summarize(c: StoredCard): CardSummary {
  const brand = cardBrand(c.number);
  const last4 = c.number.slice(-4);
  return { label: c.label, brand, last4, exp: `${c.expMonth}/${c.expYear.slice(-2)}`, hasCvc: !!c.cvc, display: `${brand} •••• ${last4}` };
}

/** "12/29", "12/2029", "1229", "12-29" -> { month: "12", year: "2029" } */
export function parseExp(s: string): { month: string; year: string } | null {
  const m = /^\s*(\d{1,2})\s*[\/\-. ]?\s*(\d{2}|\d{4})\s*$/.exec(s);
  if (!m) return null;
  const month = Number(m[1]);
  if (month < 1 || month > 12) return null;
  const year = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
  return { month: String(month).padStart(2, '0'), year: String(year) };
}

/** Validate and normalize user input into a StoredCard (throws with a message that never contains the number). */
export function makeCard(f: { label?: string; number: string; exp: string; name: string; zip: string; cvc?: string }): StoredCard {
  const label = (f.label ?? 'default').trim().toLowerCase();
  if (!/^[a-z0-9_\-]{1,32}$/.test(label)) throw new Error('label must be letters, digits, - or _');
  const number = f.number.replace(/[\s\-]/g, '');
  if (!/^\d+$/.test(number) || !luhnOk(number)) throw new Error('card number is not valid (Luhn check failed)');
  const exp = parseExp(f.exp);
  if (!exp) throw new Error('expiry must look like MM/YY');
  const now = new Date();
  if (Number(exp.year) < now.getFullYear() || (Number(exp.year) === now.getFullYear() && Number(exp.month) < now.getMonth() + 1))
    throw new Error('card has expired');
  const name = f.name.trim();
  if (!name || /[\r\n]/.test(name)) throw new Error('name is required');
  const zip = f.zip.trim();
  if (!zip || /[\r\n]/.test(zip)) throw new Error('postal code is required');
  const card: StoredCard = { label, number, expMonth: exp.month, expYear: exp.year, name, zip, addedAt: new Date().toISOString() };
  if (f.cvc !== undefined && f.cvc.trim()) {
    const cvc = f.cvc.trim();
    if (!/^\d{3,4}$/.test(cvc)) throw new Error('CVC must be 3 or 4 digits');
    card.cvc = cvc;
  }
  return card;
}

// ---------- key storage ----------

type Keystore = 'dpapi' | 'keychain' | 'file';
interface WalletFile { v: 1 | 2; keystore: Keystore; wrappedKey?: string; iv: string; tag: string; data: string } // P2 K1: v2

function defaultKeystore(): Keystore {
  const forced = process.env.AUTOPILOT_WALLET_KEYSTORE;
  if (forced === 'file' || forced === 'dpapi' || forced === 'keychain') return forced;
  if (process.platform === 'win32') return 'dpapi';
  if (process.platform === 'darwin') return 'keychain';
  return 'file';
}

function run(cmd: string, args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(cmd === 'powershell' ? { env: psEnv() } : {}) }); // Q1: psEnv
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d: Buffer) => { if (err.length < 2000) err += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} failed (${code}): ${err.trim().slice(0, 300)}`))));
    child.stdin.end(input);
  });
}

import { PS, PS_PROTECT, PS_UNPROTECT, psEnv } from './os-key.js'; // P2 K1: shared with the vault
export { PS_PROTECT, PS_UNPROTECT };
const KC_ACCOUNT = 'autopilot';
const KC_SERVICE = 'autopilot-wallet-key';

const keyCache = new Map<string, Buffer>();

async function storeNewKey(ks: Keystore): Promise<{ key: Buffer; wrappedKey?: string; warning?: string }> {
  const key = randomBytes(32);
  const hex = key.toString('hex');
  if (ks === 'dpapi') {
    const wrappedKey = (await run('powershell', [...PS, PS_PROTECT], hex)).trim();
    if (!/^[0-9a-f]+$/i.test(wrappedKey)) throw new Error('DPAPI did not return a protected key');
    keyCache.set(`dpapi:${wrappedKey}`, key);
    return { key, wrappedKey };
  }
  if (ks === 'keychain') {
    await run('security', ['-i'], `add-generic-password -U -a ${KC_ACCOUNT} -s ${KC_SERVICE} -w ${hex}\n`);
    keyCache.set('keychain', key);
    return { key };
  }
  fs.writeFileSync(WALLET_KEY_FILE(), hex + '\n', { mode: 0o600 });
  try { fs.chmodSync(WALLET_KEY_FILE(), 0o600); } catch { /* Windows */ }
  keyCache.set(`file:${hex}`, key);
  return { key, warning: `wallet key stored in ${WALLET_KEY_FILE()} (no OS keystore); anyone who can read your files can read the wallet` };
}

async function loadKey(w: WalletFile): Promise<Buffer> {
  if (w.keystore === 'dpapi') {
    const ck = `dpapi:${w.wrappedKey}`;
    const hit = keyCache.get(ck);
    if (hit) return hit;
    const hex = (await run('powershell', [...PS, PS_UNPROTECT], w.wrappedKey ?? '')).trim();
    const key = Buffer.from(hex, 'hex');
    if (key.length !== 32) throw new Error('DPAPI could not unlock the wallet (different Windows user?)');
    keyCache.set(ck, key);
    return key;
  }
  if (w.keystore === 'keychain') {
    const hit = keyCache.get('keychain');
    if (hit) return hit;
    const hex = (await run('security', ['find-generic-password', '-a', KC_ACCOUNT, '-s', KC_SERVICE, '-w'], '')).trim();
    const key = Buffer.from(hex, 'hex');
    if (key.length !== 32) throw new Error('keychain did not return the wallet key');
    keyCache.set('keychain', key);
    return key;
  }
  const hex = fs.readFileSync(WALLET_KEY_FILE(), 'utf8').trim();
  const key = Buffer.from(hex, 'hex');
  if (key.length !== 32) throw new Error('wallet.key is corrupt');
  return key;
}

let cardCache: { mtimeMs: number; size: number; cards: StoredCard[] } | null = null; // v1 only (P2 K1: never v2 cards)

// ---------- P2 K1: file layer (v1 and v2 share the OS-key outer layer) ----------

type Box = { iv: string; tag: string; data: string };
type Kdf = { N: number; r: number; p: number };
/**
 * One saved card in a v2 wallet: the summary in the clear (inside the OS-key layer), the card under the card key.
 * `hint`: name on card and postal code, for scrubbing exported training data (they are in profile.md in the clear too).
 */
interface Entry extends Box { summary: CardSummary; addedAt: string; hint?: { name: string; zip: string } }
/**
 * The v2 inside: the card key wrapped with scrypt(PIN), and the cards. `pinPrev`: during a PIN change, the wrap under
 * the old PIN, kept until the new PIN file is written (a crash in between leaves both PINs working, never neither).
 */
interface Inner2 { pin: PinBox; pinPrev?: PinBox; cards: Entry[] }
type PinBox = Box & { salt: string; kdf: Kdf };

// Two processes (the daemon and a CLI command) may change the wallet at once: one writer at a time, by lock file.
const LOCK_STALE_MS = 30_000;
async function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const t0 = Date.now();
  for (;;) {
    try { fs.closeSync(fs.openSync(file, 'wx')); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) { fs.rmSync(file, { force: true }); continue; } } catch { continue; }
      if (Date.now() - t0 > LOCK_STALE_MS) throw new Error('the wallet is busy (another Autopilot process holds wallet.lock)');
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try { return await fn(); } finally { try { fs.rmSync(file, { force: true }); } catch { /* gone */ } }
}
const walletLock = <T>(fn: () => Promise<T>) => withLock(path.join(paths.home, 'wallet.lock'), fn);

function seal(key: Buffer, plain: Buffer | string): Box {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(typeof plain === 'string' ? Buffer.from(plain, 'utf8') : plain), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function open(key: Buffer, b: Box): Buffer {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(b.iv, 'base64'));
  d.setAuthTag(Buffer.from(b.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(b.data, 'base64')), d.final()]);
}

function readWalletFile(): WalletFile | null {
  try { return JSON.parse(fs.readFileSync(WALLET_FILE(), 'utf8')) as WalletFile; } catch { return null; }
}

/** P2 K1: 0 = no wallet, 1 = OS key only (not bound to the PIN), 2 = cards bound to the PIN. */
export function walletVersion(): 0 | 1 | 2 {
  if (!fs.existsSync(WALLET_FILE())) return 0;
  const w = readWalletFile();
  return w?.v === 2 ? 2 : 1; // an unreadable file counts as v1 (doctor shows it; nothing opens it)
}

/** The OS-key layer for a new or existing wallet file. */
async function outerKey(existing: WalletFile | null): Promise<{ key: Buffer; keystore: Keystore; wrappedKey?: string; warning?: string }> {
  if (existing) return { key: await loadKey(existing), keystore: existing.keystore, ...(existing.wrappedKey ? { wrappedKey: existing.wrappedKey } : {}) };
  let keystore = defaultKeystore();
  try {
    return { keystore, ...(await storeNewKey(keystore)) };
  } catch (e) {
    if (keystore === 'file') throw e;
    keystore = 'file';
    const r = await storeNewKey('file');
    return { keystore, ...r, warning: `OS keystore unavailable (${(e as Error).message.slice(0, 120)}); ${r.warning}` };
  }
}

/** Write atomically (temp file, then rename): a crash never leaves half a wallet. */
function writeWalletFile(w: WalletFile) {
  fs.mkdirSync(paths.home, { recursive: true });
  const tmp = `${WALLET_FILE()}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(w) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, WALLET_FILE());
  try { fs.chmodSync(WALLET_FILE(), 0o600); } catch { /* Windows */ }
  cardCache = null;
}

async function writeOuter(existing: WalletFile | null, v: 1 | 2, inner: unknown): Promise<{ warning?: string }> {
  const k = await outerKey(existing);
  writeWalletFile({ v, keystore: k.keystore, ...(k.wrappedKey ? { wrappedKey: k.wrappedKey } : {}), ...seal(k.key, JSON.stringify(inner)) });
  const warning = k.warning ?? (k.keystore === 'file' ? `wallet key is a plain file (${WALLET_KEY_FILE()}); keep it private` : undefined);
  return warning ? { warning } : {};
}

async function readInner2(w: WalletFile): Promise<Inner2> {
  const inner = JSON.parse(open(await loadKey(w), w).toString('utf8')) as Inner2;
  if (!inner?.pin || !Array.isArray(inner.cards)) throw new Error('the wallet file is damaged');
  return inner;
}

const scryptAsync = (pin: string, salt: Buffer, k: Kdf) => new Promise<Buffer>((resolve, reject) =>
  scryptCb(pin, salt, 32, { N: k.N, r: k.r, p: k.p, maxmem: scryptMaxmem(k) }, (e, b) => (e ? reject(e) : resolve(b))));

/** The PIN does not open the card key (wrong PIN, or a PIN file someone replaced). */
export class WalletPinError extends Error {}

async function wrapCardKey(cardKey: Buffer, pin: string): Promise<PinBox> {
  const salt = randomBytes(16);
  const kdf = kdfParams();
  return { salt: salt.toString('hex'), kdf, ...seal(await scryptAsync(pin, salt, kdf), cardKey) };
}
async function unwrapOne(b: PinBox, pin: string): Promise<Buffer> {
  if (!kdfOk(b.kdf)) throw new Error('the wallet file is damaged (key cost)');
  const kek = await scryptAsync(pin, Buffer.from(b.salt, 'hex'), b.kdf);
  try { return open(kek, b); } catch { throw new WalletPinError('This PIN does not open your saved cards.'); }
}
/** The card key under the current wrap, or (after a PIN change that did not finish) the previous one. */
async function unwrapCardKey(inner: Pick<Inner2, 'pin' | 'pinPrev'>, pin: string): Promise<Buffer> {
  try { return await unwrapOne(inner.pin, pin); } catch (e) {
    if (!(e instanceof WalletPinError) || !inner.pinPrev) throw e;
    return unwrapOne(inner.pinPrev, pin);
  }
}

const entryOf = (cardKey: Buffer, c: StoredCard): Entry => ({ summary: summarize(c), addedAt: c.addedAt, hint: { name: c.name, zip: c.zip }, ...seal(cardKey, JSON.stringify(c)) });
const cardOf = (cardKey: Buffer, e: Entry): StoredCard => JSON.parse(open(cardKey, e).toString('utf8')) as StoredCard;

/**
 * Open the card key with `pin` (a v2 wallet) or make one (v1 or no wallet: the cards move in, sealed), let `mutate`
 * change the entries, write v2. The new file is checked (card key opens with the PIN, every card opens) before it
 * replaces the old one. Call under walletLock.
 */
async function withV2(pin: string, mutate: (entries: Entry[], cardKey: Buffer) => Entry[]): Promise<{ warning?: string }> {
  const w = readWalletFile();
  if (fs.existsSync(WALLET_FILE()) && !w) throw new Error('the wallet file is damaged');
  let cardKey: Buffer;
  let inner: Inner2;
  if (w?.v === 2) {
    inner = await readInner2(w);
    cardKey = await unwrapCardKey(inner, pin);
  } else {
    const old = w ? await loadCards() : [];
    cardKey = randomBytes(32);
    const pinBox = await wrapCardKey(cardKey, pin);
    if (!(await unwrapOne(pinBox, pin)).equals(cardKey)) throw new Error('the new card key did not check out');
    inner = { pin: pinBox, cards: old.map((c) => entryOf(cardKey, c)) };
  }
  const next = mutate(inner.cards, cardKey);
  for (const e of next) cardOf(cardKey, e); // every card opens before the file is replaced
  everBound = true;
  return writeOuter(w, 2, { ...inner, cards: next } satisfies Inner2);
}

// ---------- cards ----------

/** v1 only: every card in full. A v2 wallet opens only through a purchase approval (cardsForPurchase). */
export async function loadCards(): Promise<StoredCard[]> {
  let st: fs.Stats;
  try { st = fs.statSync(WALLET_FILE()); } catch { return []; }
  if (cardCache && cardCache.mtimeMs === st.mtimeMs && cardCache.size === st.size) return cardCache.cards;
  const w = JSON.parse(fs.readFileSync(WALLET_FILE(), 'utf8')) as WalletFile;
  if (w.v === 2) throw new WalletPinError('the saved cards are locked with the approval PIN'); // P2 K1
  const key = await loadKey(w);
  const cards = (JSON.parse(open(key, w).toString('utf8')) as { cards: StoredCard[] }).cards ?? [];
  cardCache = { mtimeMs: st.mtimeMs, size: st.size, cards };
  return cards;
}

/** P2 K1: brand, last 4, expiry, cvc stored: no PIN needed (v1 and v2). */
export async function cardList(): Promise<CardSummary[]> {
  const w = readWalletFile();
  if (!w) {
    if (fs.existsSync(WALLET_FILE())) throw new Error('the wallet file is damaged');
    return [];
  }
  if (w.v === 2) { everBound = true; return (await readInner2(w)).cards.map((e) => e.summary); }
  return (await loadCards()).map(summarize);
}

export async function getCardSummary(label = 'default'): Promise<CardSummary | undefined> {
  return (await cardList()).find((c) => c.label === label.toLowerCase());
}

/** P2 K1 (data export scrub): name on card and postal code of every saved card, without the PIN. */
export async function cardScrubHints(): Promise<string[]> {
  const w = readWalletFile();
  if (!w) return [];
  if (w.v === 2) return (await readInner2(w)).cards.flatMap((e) => (e.hint ? [e.hint.name, e.hint.zip] : []));
  return (await loadCards()).flatMap((c) => [c.name, c.zip]);
}

/**
 * Add or replace a card. P2 K1: once a PIN is set (or the wallet is bound to one) the PIN is needed: the card goes in
 * sealed under the card key the PIN opens, never under a key someone else could have put there.
 */
export async function cardAdd(card: StoredCard, pin?: string): Promise<{ card: CardSummary; replaced: boolean; warning?: string }> {
  return walletLock(async () => {
    if (walletVersion() === 2 || hasPin()) {
      if (pin === undefined || pin === '') throw new Error('Your approval PIN is needed to add a card (saved cards are locked with it).');
      const v = verifyPin(pin);
      if (!v.ok) throw new Error(pinMessage(v));
      let replaced = false;
      let r: { warning?: string };
      try {
        r = await withV2(pin, (entries, key) => {
          replaced = entries.some((e) => e.summary.label === card.label);
          return [...entries.filter((e) => e.summary.label !== card.label), entryOf(key, card)];
        });
      } catch (e) {
        if (e instanceof WalletPinError) { notePinFailure(); throw new Error('The PIN does not open your saved cards. If you did not change it, the PIN file may have been replaced: run `autopilot doctor`.'); }
        throw e;
      }
      return { card: summarize(card), replaced, ...r };
    }
    const cards = await loadCards();
    const replaced = cards.some((c) => c.label === card.label);
    const next = [...cards.filter((c) => c.label !== card.label), card];
    const r = await writeOuter(readWalletFile(), 1, { cards: next });
    return { card: summarize(card), replaced, ...r };
  });
}

/** Remove a card. No PIN needed (it only takes something away). */
export async function cardRemove(label: string): Promise<number> {
  return walletLock(async () => {
    const w = readWalletFile();
    if (!w) return 0;
    const l = label.toLowerCase();
    if (w.v === 2) {
      const inner = await readInner2(w);
      const next = inner.cards.filter((e) => e.summary.label !== l);
      if (next.length === inner.cards.length) return 0;
      await writeOuter(w, 2, { ...inner, cards: next });
      return inner.cards.length - next.length;
    }
    const cards = await loadCards();
    const next = cards.filter((c) => c.label !== l);
    if (next.length === cards.length) return 0;
    await writeOuter(w, 1, { cards: next });
    return cards.length - next.length;
  });
}

/** v1 wallets only (the full card); a v2 wallet throws WalletPinError. Prefer getCardSummary. */
export async function getCard(label = 'default'): Promise<StoredCard | undefined> {
  return (await loadCards()).find((c) => c.label === label.toLowerCase());
}

// ---------- P2 K1: the PIN opens the cards, for one approved purchase ----------

const UNLOCK_MS = 15 * 60_000;
const CLAIM_MS = 2 * 60_000;
/** Opened by approvePurchasePin, waiting for requestPurchase to attach them to the purchase the user just approved. */
const pendingUnlock = new Map<string, { cards: StoredCard[]; until: number }>();
/** The cards a purchase may type (keyed by the ApprovedPurchase object: no other purchase, task or autopay gets them). */
const purchaseCards = new WeakMap<object, { cards: StoredCard[]; until: number }>();
const unlockRedactors = new Set<Redactor>();
/** This process saw a PIN-bound wallet: from then on a missing or older wallet file is a tamper sign, not "no cards". */
let everBound = false;

/**
 * A purchase approval with the PIN typed. Checks the PIN file, then (v2) opens the card key with the same PIN; the cards
 * wait (2 min) for requestPurchase to attach them to that one purchase (claimUnlock). A PIN that passes the file but does
 * not open the wallet is refused and counted toward the PIN lock: the PIN file (or the wallet) was replaced. A v1 wallet
 * is moved to v2 here first. Only purchase approvals call this (not risky-step approvals, test orders or real Chrome).
 */
export async function approvePurchasePin(taskId: string, pin: unknown): Promise<{ ok: true; warning?: string } | { ok: false; error: string; tamper?: boolean }> {
  pendingUnlock.delete(taskId); // whatever happens below, an earlier unlock never carries over to this approval
  const c = verifyPin(pin);
  if (!c.ok) return { ok: false, error: pinMessage(c) };
  const p = pin as string;
  let warning: string | undefined;
  let ver = walletVersion();
  if (ver !== 2 && everBound) {
    return { ok: false, tamper: true, error: 'Your saved-card wallet was removed or replaced while Autopilot was running, so the purchase was not approved. If you reset your PIN yourself, restart Autopilot (autopilot stop); otherwise stop it and run `autopilot doctor`.' };
  }
  if (ver === 0) return { ok: true };
  if (ver === 1) {
    try { await walletLock(() => withV2(p, (e) => e)); ver = 2; } catch (e) { warning = `Your saved card could not be locked with your PIN yet (${(e as Error).message.slice(0, 120)}); run \`autopilot pin set\` in your own terminal.`; }
    if (ver === 1) return { ok: true, warning: warning! }; // v1 keeps working as before (doctor warns)
  }
  try {
    const w = readWalletFile();
    if (!w) throw new Error('the wallet file is damaged');
    const inner = await readInner2(w);
    everBound = true;
    const key = await unwrapCardKey(inner, p);
    const cards = inner.cards.map((e) => cardOf(key, e));
    pendingUnlock.set(taskId, { cards, until: Date.now() + CLAIM_MS });
    notePinOpenedWallet();
    for (const r of unlockRedactors) for (const card of cards) for (const f of cardForms(card).long) r.add(f);
    return warning ? { ok: true, warning } : { ok: true };
  } catch (e) {
    if (e instanceof WalletPinError) {
      const n = notePinFailure();
      return { ok: false, tamper: true, error: n.reason === 'locked' ? pinMessage(n) : 'This PIN does not open your saved cards, so the purchase was not approved. If you did not change your PIN, the PIN file may have been replaced by another program: stop Autopilot and run `autopilot doctor`.' };
    }
    return { ok: false, error: `Your saved cards could not be opened (${(e as Error).message.slice(0, 120)}), so the purchase was not approved. Remove the card (autopilot card rm default) to pay another way.` };
  }
}

/** requestPurchase, right after the user approved `purchase` with the PIN: the opened cards belong to it alone. */
export function claimUnlock(taskId: string, purchase: object) {
  const u = pendingUnlock.get(taskId);
  pendingUnlock.delete(taskId);
  if (u && u.until > Date.now()) purchaseCards.set(purchase, { cards: u.cards, until: Date.now() + UNLOCK_MS });
}

/** The full cards the wallet guard may type for this approved purchase: v2 only when its approval opened them. */
export async function cardsForPurchase(purchase: object): Promise<StoredCard[]> {
  if (walletVersion() !== 2 && !everBound) return loadCards();
  const u = purchaseCards.get(purchase);
  if (!u || u.until < Date.now()) {
    purchaseCards.delete(purchase);
    throw new WalletPinError('the saved card opens only with the PIN typed on this purchase approval; ask for a new approval (request_purchase) or hand off with ask_user kind "payment"');
  }
  return u.cards;
}

/** Task end or a PIN change: drop cards opened but not yet claimed. A settled purchase: drop its cards. */
export function forgetUnlocked(taskId?: string, purchase?: object) {
  if (purchase) purchaseCards.delete(purchase);
  if (taskId === undefined && !purchase) pendingUnlock.clear(); else if (taskId !== undefined) pendingUnlock.delete(taskId);
}

/**
 * Set or change the PIN, and bind the wallet to it. No wallet: nothing to do (the next card added is bound). v1: moved
 * to v2 under the new PIN. v2: the current PIN must open it; the card key is wrapped under the new PIN with the old wrap
 * kept as `pinPrev` until the PIN file is written, then dropped (a crash in between never strands the cards).
 */
export async function setPinAndWallet(pin: string, current?: string): Promise<{ ok: boolean; error?: string; warning?: string }> {
  const problem = pinProblem(pin);
  if (problem) return { ok: false, error: problem };
  const had = hasPin();
  if (had) {
    const v = verifyPin(current);
    if (!v.ok) return { ok: false, error: v.reason === 'locked' ? 'Too many wrong PINs; try again later.' : 'The current PIN is wrong.' };
  }
  return walletLock(async () => {
    const ver = walletVersion();
    let warning: string | undefined;
    let finish: (() => Promise<unknown>) | null = null;
    try {
      if (ver === 2 && had) {
        const w = readWalletFile();
        if (!w) throw new Error('the wallet file is damaged');
        const inner = await readInner2(w);
        // keep as pinPrev the wrap the current PIN really opens (after an unfinished change that may be pinPrev itself)
        let opened = inner.pin;
        let key: Buffer;
        try { key = await unwrapOne(inner.pin, current ?? ''); } catch (e) {
          if (!(e instanceof WalletPinError) || !inner.pinPrev) throw e;
          key = await unwrapOne(inner.pinPrev, current ?? '');
          opened = inner.pinPrev;
        }
        const next = await wrapCardKey(key, pin);
        await writeOuter(w, 2, { ...inner, pin: next, pinPrev: opened });
        finish = async () => { const w2 = readWalletFile(); if (w2?.v === 2) { const i2 = await readInner2(w2); const { pinPrev: _drop, ...rest } = i2; await writeOuter(w2, 2, rest); } };
      } else if (ver === 1) await withV2(pin, (e) => e);
      else if (ver === 2) warning = 'Your saved cards were locked with an earlier PIN that is gone; they cannot be opened. Remove them (autopilot card rm default) and add them again, or run `autopilot pin reset`.';
    } catch (e) {
      if (e instanceof WalletPinError) {
        notePinFailure();
        return { ok: false, error: 'The current PIN does not open your saved cards, so the PIN was not changed. If you did not change it, the PIN file may have been replaced: stop Autopilot and run `autopilot doctor`.' };
      }
      if (ver === 2) return { ok: false, error: `Your saved cards could not be re-locked (${(e as Error).message.slice(0, 120)}); the PIN was not changed.` };
      warning = `Your saved card could not be locked with the PIN yet (${(e as Error).message.slice(0, 120)}); it keeps working as before.`;
    }
    const r = setPin(pin, current);
    if (!r.ok) return r; // with pinPrev in place the old PIN still opens the wallet
    if (finish) { try { await finish(); } catch { /* pinPrev stays: harmless, both wraps open the same key */ } }
    forgetUnlocked();
    return warning ? { ok: true, warning } : { ok: true };
  });
}

/** `autopilot pin reset`: a forgotten PIN. Deletes the saved cards and the PIN (the cards cannot be opened without it). */
export function resetPinAndCards(): { removed: string[] } {
  const removed: string[] = [];
  for (const f of [WALLET_FILE(), WALLET_KEY_FILE(), path.join(paths.home, 'approval-pin.json')]) {
    try { fs.rmSync(f); removed.push(path.basename(f)); } catch { /* absent */ }
  }
  cardCache = null;
  forgetUnlocked();
  everBound = false;
  return { removed };
}

// ---------- policy (config.json) and spend ledger ----------

export type PayMode = 'handoff' | 'card' | 'autopay';
/**
 * allowSites: domains, or '*' = "the shop this task was started for" (task.site or a domain named in the goal), never
 * any other domain the browser lands on. strictNewSites: the first purchase on each site shows the purchase card.
 */
export interface PaymentPolicy { mode: PayMode; perPurchaseMax?: number; dailyMax?: number; currency?: string; allowSites: string[]; strictNewSites?: boolean; /** P2 M5: extra exact card-field frame hosts the user added in their own terminal */ cardFrameHosts?: string[] }

function readConfig(): Record<string, unknown> {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')) as Record<string, unknown>; } catch { return {}; }
}

// P2 M5: older unit tests type card placeholders with no browser page at all (blind). Production refuses that; those
// tests opt back in (only under AUTOPILOT_TEST=1, which scripts/test.mjs sets).
let blindCardsForTests = false;
export function _allowBlindCardsForTests(on: boolean) { blindCardsForTests = on; }

export function loadPolicy(): PaymentPolicy {
  const p = (readConfig().payment ?? {}) as Partial<PaymentPolicy>;
  const mode: PayMode = p.mode === 'card' || p.mode === 'autopay' ? p.mode : 'handoff';
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const out: PaymentPolicy = { mode, allowSites: Array.isArray(p.allowSites) ? p.allowSites.filter((s) => typeof s === 'string') : [] };
  if (n(p.perPurchaseMax) !== undefined) out.perPurchaseMax = n(p.perPurchaseMax);
  if (n(p.dailyMax) !== undefined) out.dailyMax = n(p.dailyMax);
  if (typeof p.currency === 'string' && p.currency) out.currency = p.currency.toUpperCase();
  if (p.strictNewSites === true) out.strictNewSites = true;
  if (Array.isArray(p.cardFrameHosts)) { const h = p.cardFrameHosts.filter((x): x is string => typeof x === 'string' && !!x); if (h.length) out.cardFrameHosts = h; } // P2 M5
  return out;
}

/**
 * The mode actually used for purchases. Card hiding and file sweeping are built and tested for the Playwright browser
 * path only, so on Claude in Chrome a saved card is not typed: card/autopay fall back to handoff until that is verified.
 */
export function effectivePolicy(): PaymentPolicy & { configuredMode: PayMode; note?: string } {
  const p = loadPolicy();
  if (p.mode !== 'handoff' && BROWSER !== 'playwright')
    return { ...p, configuredMode: p.mode, mode: 'handoff', note: `Payment mode "${p.mode}" needs AUTOPILOT_BROWSER=playwright for now; using handoff (you type the card).` };
  // P2 C4: saved-card typing and autopay are off in "your real Chrome" mode until reviewed (the user types the card).
  if (p.mode !== 'handoff' && realChromeConsented())
    return { ...p, configuredMode: p.mode, mode: 'handoff', note: `Payment mode "${p.mode}" is off while Autopilot uses your real Chrome; using handoff (you type the card).` };
  return { ...p, configuredMode: p.mode };
}

export function savePolicy(update: Partial<PaymentPolicy>): PaymentPolicy {
  const cfg = readConfig();
  const next = { ...loadPolicy(), ...update };
  cfg.payment = next;
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(cfg, null, 2) + '\n');
  return loadPolicy();
}

/** "https://www.Elkjop.no/x" -> "elkjop.no" */
export function normalizeSite(s: string): string {
  const raw = s.trim().toLowerCase();
  if (raw === '*') return '*';
  let host = raw;
  try { host = new URL(/^[a-z]+:\/\//.test(raw) ? raw : `https://${raw}`).hostname; } catch { /* keep */ }
  return host.replace(/^www\./, '').replace(/\.$/, '');
}

// P2 G1 (B2): `id` (the approval id) + `status`. A `pending` row is written at the first allowed final-pay click, so a
// payment counts toward the limits even when the task never reaches finish_task (timeout, crash, veto, usage limit, the
// model forgot `ordered`). finish_task settles it; only the user voids it (`autopilot pay clear`). Rows with the same id
// collapse (the last one wins); rows without a status are settled purchases (older ledgers).
export type SpendStatus = 'pending' | 'settled' | 'void';
export interface SpendEntry { merchant: string; total: number; currency: string; taskId: string; time: string; items?: { name: string; qty: number; price: number }[]; id?: string; status?: SpendStatus; /** P2 T2: paid on this processor checkout host (merchant stays the shop) */ via?: string }

/** The raw ledger lines, in order. */
export function readLedgerRows(): SpendEntry[] {
  let text = '';
  try { text = fs.readFileSync(SPEND_FILE(), 'utf8'); } catch { return []; }
  const out: SpendEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line) as SpendEntry); } catch { /* skip bad line */ }
  }
  return out;
}

/** P2 G1: the ledger with rows of the same id collapsed (last wins) and voided rows dropped: what counts toward limits. */
export function readLedger(): SpendEntry[] {
  const byId = new Map<string, number>();
  const out: (SpendEntry | null)[] = [];
  for (const r of readLedgerRows()) {
    if (r.id) {
      const at = byId.get(r.id);
      if (at !== undefined) { out[at] = r.status === 'void' ? null : { ...out[at], ...r, time: out[at]?.time ?? r.time }; if (r.status === 'void') byId.delete(r.id); continue; }
      byId.set(r.id, out.length);
    }
    out.push(r.status === 'void' ? null : r);
  }
  return out.filter((r): r is SpendEntry => !!r);
}

/** P2 G1: payments that were (maybe) made but never confirmed by finish_task. */
export const pendingSpend = (): SpendEntry[] => readLedger().filter((e) => e.status === 'pending');

/** P2 G1: the user clears a pending row (the payment did not go through). Returns false for an unknown/settled id. */
export function voidSpend(id: string): boolean {
  const e = pendingSpend().find((x) => x.id === id);
  if (!e) return false;
  recordSpend({ ...e, status: 'void', time: new Date().toISOString() });
  return true;
}

export function recordSpend(e: SpendEntry) {
  fs.mkdirSync(paths.home, { recursive: true });
  fs.appendFileSync(SPEND_FILE(), JSON.stringify(e) + '\n');
}

const localDay = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

export function spentToday(currency: string | undefined, now = new Date()): number {
  const day = localDay(now);
  return readLedger()
    .filter((e) => localDay(new Date(e.time)) === day && (!currency || e.currency?.toUpperCase() === currency.toUpperCase()))
    .reduce((s, e) => s + (Number(e.total) || 0), 0);
}

/** No purchase was ever recorded: the very first real order always shows the purchase card. */
export function firstPurchaseEver(): boolean {
  return readLedger().length === 0;
}

export function firstPurchaseOn(merchant: string): boolean {
  return !readLedger().some((e) => siteMatches(e.merchant, merchant) || siteMatches(merchant, e.merchant));
}

/** One line for the operator's task prompt. */
export async function paymentPromptLine(): Promise<string> {
  const p = effectivePolicy(); // [P2] what will really happen on this browser path
  let card = 'none';
  let cvc = 'no';
  let noCard = true;
  try {
    const c = await getCardSummary('default'); // P2 K1: summaries need no PIN
    if (c) { card = `"${c.display}"`; cvc = c.hasCvc ? 'yes' : 'no'; noCard = false; }
  } catch { card = 'none (wallet could not be unlocked)'; noCard = false; }
  const lim = `per ${p.perPurchaseMax ?? '-'} daily ${p.dailyMax ?? '-'} ${p.currency ?? ''}`.trim();
  const sites = p.allowSites.map((s) => (s === '*' ? '* (the shop this task is for)' : s)).join(', ') || 'none';
  const needs = [...profileNeeds(readProfile()), ...(noCard ? ['card'] : [])];
  // [checkout] the operator asks for the one-time setup form before shopping when something is missing
  const setup = needs.length ? ` setup needed: ${needs.join(',')} (before buying, call ask_user kind "setup" and wait for it).` : '';
  return `Payment mode: ${p.mode}; wallet card: ${card}; cvc stored: ${cvc}; limits: ${lim}; autopay sites: ${sites}.${setup}`;
}

// ---------- placeholders ----------

const FIELDS = ['number', 'exp', 'exp_month', 'exp_year', 'cvc', 'name', 'zip'] as const;
type Field = (typeof FIELDS)[number];
const PLACEHOLDER = /\{\{\s*card:([a-z0-9_\-]+)\/([a-z_]+)\s*\}\}/gi;
const ANY_CARD = /\{\{\s*card\s*:/i;

export const hasCardPlaceholder = (v: unknown): boolean => ANY_CARD.test(typeof v === 'string' ? v : JSON.stringify(v ?? ''));

function fieldValue(c: StoredCard, f: Field): string | undefined {
  switch (f) {
    case 'number': return c.number;
    case 'exp': return `${c.expMonth}/${c.expYear.slice(-2)}`;
    case 'exp_month': return c.expMonth;
    case 'exp_year': return c.expYear;
    case 'cvc': return c.cvc;
    case 'name': return c.name;
    case 'zip': return c.zip;
  }
}

/** Every printed form of the number, cvc and expiry (for scrubbing). Long ones also go to the redactor. */
export function cardForms(c: StoredCard): { long: string[]; short: string[] } {
  const n = c.number;
  const groups = (sizes: number[]) => {
    const out: string[] = [];
    let i = 0;
    for (const s of sizes) { if (i >= n.length) break; out.push(n.slice(i, i + s)); i += s; }
    if (i < n.length) out.push(n.slice(i));
    return out;
  };
  const layouts = [n.length === 15 ? [4, 6, 5] : n.length === 14 ? [4, 6, 4] : [4, 4, 4, 4, 3]];
  if (n.length !== 16) layouts.push([4, 4, 4, 4, 3]);
  const long = new Set<string>([n]);
  for (const l of layouts) for (const sep of [' ', '-', '  ', ' - ']) long.add(groups(l).join(sep));
  const yy = c.expYear.slice(-2);
  const short = new Set<string>();
  for (const y of [yy, c.expYear]) for (const sep of ['/', ' / ', '-', '.', '']) short.add(`${c.expMonth}${sep}${y}`);
  if (c.cvc) short.add(c.cvc);
  return { long: [...long], short: [...short] };
}

export async function registerWallet(redactor: Redactor) {
  unlockRedactors.add(redactor); // P2 K1: a v2 wallet's cards are registered when a purchase approval opens them
  if (walletVersion() === 2) return;
  try { for (const c of await loadCards()) for (const v of cardForms(c).long) redactor.add(v); } catch { /* wallet locked: nothing to register */ }
}

// ---------- the guard: canUseTool wrapper + PostToolUse scrub ----------

const BROWSER_TOOL = /playwright|chrome/i;
const URL_KEYS = new Set(['url', 'href', 'path', 'filename', 'file', 'paths']);
const CODE = /evaluate|run_code|javascript|script/i;
const TYPING = /type|fill|form_input/i;

function placeholderInUrl(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(placeholderInUrl);
  if (v && typeof v === 'object')
    return Object.entries(v).some(([k, x]) => (URL_KEYS.has(k) && hasCardPlaceholder(x)) || placeholderInUrl(x));
  return false;
}

/** Card placeholders may only appear in type/fill calls (a batch: only in its type/fill actions), never in scripts. */
function typingOnly(tool: string, input: Record<string, unknown>): string | null {
  const short = tool.replace(/^mcp__.+?__/, '');
  if (CODE.test(short)) return 'Card placeholders cannot go into scripts.';
  if (Array.isArray(input.actions)) {
    for (const a of input.actions as { name?: string; input?: Record<string, unknown> }[]) {
      if (!hasCardPlaceholder(a)) continue;
      const r = typingOnly(String(a?.name ?? ''), a?.input ?? {});
      if (r) return r;
      if (CODE.test(String(a?.name ?? ''))) return 'Card placeholders cannot go into scripts.';
    }
    return null;
  }
  const action = typeof input.action === 'string' ? input.action : '';
  if (action ? action === 'type' : TYPING.test(short)) return null;
  return 'Card placeholders can only be typed into fields (a type/fill call).';
}

const deny = (message: string) => ({ behavior: 'deny', message }) as PermissionResult;

const WALLET_NAMES = ['wallet.enc', 'wallet.key', '.env.vault', '.env.vault.key' /* P2 K1 */, 'spend.jsonl', 'config.json', 'approval-pin.json', 'test-order-grants.json', 'test-orders.jsonl', 'test-orders.key']; // P2: approval PIN too; P2 H1: test-order grants + log (regex below too); P2 H4: + grant key

/**
 * P2 H4 (WAVE-H "seen on the way"): protection by name must also catch names the shell expands: globs (`cat approval-p*`,
 * `wallet.[ek]*`, `{a,b}`) and Windows 8.3 short names (`APPROV~1.JSO`). Returns the protected name a word could reach.
 */
export function globReachesProtected(s: string, names: string[] = [...WALLET_NAMES, 'data', 'trajectories']): string | null {
  for (const raw of s.split(/[\s'"`=<>|;&()]+/)) {
    const seg = raw.split(/[\\/]+/).filter(Boolean).pop() ?? '';
    if (!seg) continue;
    // P2 H4 review: `dist/*` or `src/*.ts` is another folder; only a bare word (the shell runs in the Autopilot home)
    // or a path that can be the home (~, $HOME, .autopilot, an absolute path, a glob in the folder part) counts
    const dir = raw.slice(0, raw.length - seg.length).replace(/[\\/]+$/, '');
    if (dir && !/^(~|\$|%|\.autopilot|[a-z]:|\/)|autopilot|[*?[{]/i.test(dir) && !/^\.\.?$/.test(dir)) continue;
    if (/[*?[{]/.test(seg)) {
      let re = '';
      for (let i = 0; i < seg.length; i++) {
        const ch = seg[i];
        if (ch === '*') re += '.*';
        else if (ch === '?') re += '.';
        else if (ch === '[') { const j = seg.indexOf(']', i + 1); if (j < 0) { re += '\\['; continue; } re += '[' + seg.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = j; }
        else if (ch === '{') { const j = seg.indexOf('}', i + 1); if (j < 0) { re += '\\{'; continue; } re += '(' + seg.slice(i + 1, j).split(',').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*').replace(/\\\?/g, '.')).join('|') + ')'; i = j; }
        else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }
      let rx: RegExp;
      try { rx = new RegExp(`^${re}$`, 'i'); } catch { return seg; } // unparsable pattern: fail closed
      const hit = names.find((n) => rx.test(n));
      if (hit) return hit;
    }
    const short = /^([^~\s]{1,6})~\d+(?:\.(\w{1,3}))?$/i.exec(seg); // 8.3 short name
    if (short) {
      const hit = names.find((n) => { const [base, ext] = [n.replace(/\.[^.]*$/, ''), /\.([^.]*)$/.exec(n)?.[1] ?? '']; return base.replace(/[^a-z0-9]/gi, '').toLowerCase().startsWith(short[1].replace(/[^a-z0-9]/gi, '').toLowerCase()) && (!short[2] || ext.toLowerCase().startsWith(short[2].toLowerCase())); });
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * The operator must not read or change the wallet, its key, the spend ledger or the payment policy (config.json) with
 * file tools, the shell or the browser: writing config.json could turn on autopay, erasing spend.jsonl lifts the daily cap.
 */
function touchesWalletFiles(tool: string, input: Record<string, unknown>): boolean {
  const home = path.resolve(paths.home).toLowerCase();
  const protectedPaths = new Set(WALLET_NAMES.map((n) => path.join(home, n)));
  const s = JSON.stringify(input ?? {});
  if (/wallet\.(enc|key)|vault\.key|spend\.jsonl|approval-pin\.json|test-order-grants\.json|test-orders\.(jsonl|key)|data[\\/]+trajectories/i.test(s)) return true; // P2: PIN + training data too; P2 H4: + grant key
  // P2 H4: the shell expands globs and 8.3 short names (and Grep's `glob` filter reads what it matches); a word that
  // could reach a protected name is refused
  if (tool === 'Bash' && globReachesProtected(String(input.command ?? ''))) return true;
  if (tool === 'Grep' && typeof input.glob === 'string' && globReachesProtected(input.glob)) return true;
  const dataDir = path.join(home, 'data');
  for (const k of ['file_path', 'path', 'notebook_path']) {
    const v = input[k];
    if (typeof v !== 'string' || !v) continue;
    const abs = path.resolve(paths.home, v).toLowerCase();
    if (protectedPaths.has(abs) || abs === dataDir || abs.startsWith(dataDir + path.sep)) return true; // P2 C2: AUTOPILOT_HOME/data
  }
  if (tool === 'Bash' || BROWSER_TOOL.test(tool)) {
    // bare config.json (the shell's cwd is the Autopilot home) or the home's own config.json
    if (/(^|[\s'"=<>|;&(])config\.json/i.test(s)) return true;
    if (s.toLowerCase().replace(/\\\\/g, '\\').replace(/\//g, '\\').includes(path.join(home, 'config.json').toLowerCase())) return true;
    if (s.toLowerCase().includes(path.join(home, 'config.json').toLowerCase().replace(/\\/g, '/'))) return true;
  }
  return false;
}

export interface WalletGuard {
  /** Wrap the permission chain (outermost): card placeholders become real values only under an approved purchase. */
  wrap(inner: CanUseTool): CanUseTool;
  /** One PostToolUse matcher: runs `inner` (the vault scrub) first, then hides payment pages and scrubs card values. */
  scrubHook(inner?: HookCallbackMatcher): HookCallbackMatcher;
  /** True while payment details are hidden. */
  hidden(): boolean;
  /** True if a screenshot from this tool result must not become a Live View frame. */
  suppressFrame(toolUseId?: string): boolean;
  /** Task start/end: leave hidden mode, forget the card typed. */
  reset(): void;
}

export function createWalletGuard(deps: { redactor: Redactor; getCtl: () => TaskControl | null; getDomain: () => string | undefined }): WalletGuard {
  const { redactor } = deps;
  let hidden = false;
  let hiddenBase: string | undefined;
  const hiddenIds = new Set<string>();
  let typed: StoredCard[] = [];

  const tid = () => deps.getCtl()?.task.id; // P2: page URL is tracked per task
  const pageUrl = () => pageUrlOf(tid());
  const domainNow = () => pageDomain(tid()) ?? deps.getDomain();
  // the hash counts: hash-routed shops (the demo shop's #/done) change only the hash after paying
  const canonical = (u: string) => { try { const x = new URL(u); return `${x.origin}${x.pathname.replace(/\/$/, '')}${x.hash}`; } catch { return u; } };

  function substitute<T>(v: T, cards: StoredCard[], errors: string[], used: Set<StoredCard>): T {
    if (typeof v === 'string') {
      return v.replace(PLACEHOLDER, (_m, label: string, field: string) => {
        const c = cards.find((x) => x.label === label.toLowerCase());
        const f = field.toLowerCase() as Field;
        if (!c) { errors.push(`no card "${label}" in the wallet`); return ''; }
        if (!FIELDS.includes(f)) { errors.push(`unknown card field "${field}" (use ${FIELDS.join(', ')})`); return ''; }
        const val = fieldValue(c, f);
        if (val === undefined) { errors.push('cvc'); return ''; }
        used.add(c);
        return val;
      }) as unknown as T;
    }
    if (Array.isArray(v)) return v.map((x) => substitute(x, cards, errors, used)) as unknown as T;
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = substitute(x, cards, errors, used);
      return out as T;
    }
    return v;
  }

  let scrubHits = 0;
  let handoff = false; // user typing a card by hand (ask_user kind "payment")
  function scrubAnyPan(v: unknown): unknown {
    const walk = (x: unknown): unknown => {
      if (typeof x === 'string') { if (x.length > 200_000) return x; const o = scrubPans(x); if (o !== x) scrubHits++; return o; }
      if (Array.isArray(x)) return x.map(walk);
      if (x && typeof x === 'object') {
        const o = x as Record<string, unknown>;
        if (o.type === 'image') return o;
        const out: Record<string, unknown> = {};
        for (const [k, y] of Object.entries(o)) out[k] = walk(y);
        return out;
      }
      return x;
    };
    return walk(v);
  }
  handoffListeners.add(() => { handoff = true; if (!hidden) { hidden = true; hiddenBase = pageUrl(); } if (!sweepSince) sweepSince = Date.now(); });
  function scrubValues(v: unknown): unknown {
    scrubHits = 0;
    if (!typed.length) return scrubAnyPan(v);
    const forms = typed.flatMap((c) => { const f = cardForms(c); return [...f.long, ...(hidden ? f.short : [])]; }).sort((a, b) => b.length - a.length);
    const scrub = (s: string) => {
      let out = s;
      for (const f of forms) {
        if (!out.includes(f)) continue;
        scrubHits++;
        out = f.length >= 8 ? out.split(f).join('••••') : out.replace(new RegExp(`(?<!\\d)${f.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?!\\d)`, 'g'), '••••');
      }
      const pans = scrubPans(out);
      if (pans !== out) scrubHits++;
      return pans;
    };
    const walk = (x: unknown): unknown => {
      if (typeof x === 'string') return x.length > 200_000 ? x : scrub(x);
      if (Array.isArray(x)) return x.map(walk);
      if (x && typeof x === 'object') {
        const o = x as Record<string, unknown>;
        if (o.type === 'image') return o; // pixels are handled by hide()
        const out: Record<string, unknown> = {};
        for (const [k, y] of Object.entries(o)) out[k] = walk(y);
        return out;
      }
      return x;
    };
    return walk(v);
  }

  // Playwright MCP also writes snapshots (.yml) and screenshots (.png/.jpeg) to disk, where the operator could Read
  // them. After card data was typed: scrub card values out of text files and delete images saved while hidden.
  let sweepSince = 0;
  function sweepBrowserFiles() {
    if (!typed.length && !handoff) return;
    const dir = BROWSER_OUT_DIR();
    let names: string[] = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      const f = path.join(dir, n);
      let st: fs.Stats;
      try { st = fs.statSync(f); } catch { continue; }
      if (!st.isFile() || st.mtimeMs < sweepSince - 2000) continue;
      try {
        if (/\.(png|jpe?g|webp)$/i.test(n)) { if (hidden) fs.unlinkSync(f); continue; }
        if (!/\.(ya?ml|log|md|txt|json|html)$/i.test(n) || st.size > 20_000_000) continue;
        const txt = fs.readFileSync(f, 'utf8');
        const clean = scrubValues(txt) as string;
        if (clean !== txt) fs.writeFileSync(f, clean);
      } catch { /* best effort; next sweep retries */ }
    }
  }

  const note = () =>
    `[Screenshot hidden: card data is on this page, so images are withheld until the payment form is gone. Page text and snapshots still work (card values show as ••••); use them to check totals, errors and the result. Page: ${pageUrl() ?? domainNow() ?? 'unknown'}.]`;

  function hide(v: unknown, keepText: boolean): unknown {
    const text = (s: string) => {
      if (keepText) return s;
      const keep = s.split(/\r?\n/).filter((l) => /^\s*-?\s*Page (URL|Title):/i.test(l));
      return [...keep, note()].join('\n');
    };
    const walk = (x: unknown): unknown => {
      if (typeof x === 'string') return text(x);
      if (Array.isArray(x)) return x.map(walk);
      if (x && typeof x === 'object') {
        const o = x as Record<string, unknown>;
        if (o.type === 'image') return { type: 'text', text: note() };
        if (o.type === 'text' && typeof o.text === 'string') return { ...o, text: text(o.text) };
        const out: Record<string, unknown> = {};
        for (const [k, y] of Object.entries(o)) out[k] = walk(y);
        return out;
      }
      return x;
    };
    return walk(v);
  }

  /** P2 T2: each URL with how the browser got there: the navigate's own input is typed, the result's page by resultHow. */
  function urlsIn(toolInput: unknown, resp: unknown, tool = ''): { url: string; how: NavHow }[] {
    const out: { url: string; how: NavHow }[] = [];
    const i = (toolInput ?? {}) as Record<string, unknown>;
    if (typeof i.url === 'string' && /^https?:\/\//i.test(i.url)) out.push({ url: i.url, how: 'typed' });
    const how = resultHow(tool, i);
    // Only the tool's own header counts (first "Page URL:" line of a text block, or a leading "Navigated to"), so page
    // text that prints "Page URL: https://merchant/..." further down cannot move the domain or end hidden mode.
    const texts: string[] = [];
    const collect = (x: unknown) => {
      if (typeof x === 'string') texts.push(x);
      else if (Array.isArray(x)) x.forEach(collect);
      else if (x && typeof x === 'object') {
        const o = x as Record<string, unknown>;
        if (o.type === 'text' && typeof o.text === 'string') texts.push(o.text);
        else if (Array.isArray(o.content)) collect(o.content);
      }
    };
    collect(resp);
    for (const t of texts) {
      const nav = /^\s*Navigated to\s+(https?:\/\/[^\s"\\]+)/i.exec(t);
      const head = /(?:^|\n)[ \t]*-?[ \t]*Page URL:[ \t]*(https?:\/\/[^\s"\\]+)/i.exec(t);
      if (nav) out.push({ url: nav[1], how }); else if (head) out.push({ url: head[1], how }); // P2 T2: + how
    }
    return out;
  }

  return {
    wrap(inner) {
      // P2 T2: a navigation the model picks (typed URL, tab, back/forward, script) is noted before the call runs, for the
      // processor chain rule (server/purchase.ts); a call that is refused never ran, so its note is dropped again
      const decide: CanUseTool = async (tool, input, opts) => {
        if (!tool.startsWith('mcp__autopilot__') && touchesWalletFiles(tool, input ?? {}))
          return deny('The wallet, its key, the spend ledger and the payment settings (config.json) are off limits. Use {{card:<label>/<field>}} placeholders when typing; the user changes payment settings with `autopilot pay`.');
        if (!hasCardPlaceholder(input)) return inner(tool, input, opts);
        if (!BROWSER_TOOL.test(tool) || /^mcp__claude\.ai/i.test(tool))
          return deny('Card placeholders can only be typed into the browser, never into files, commands or other tools.');
        if (placeholderInUrl(input)) return deny('Card placeholders cannot go into URLs. Type them into the field on the page.');
        const why = typingOnly(tool, input);
        if (why) return deny(why);
        const ctl = deps.getCtl();
        if (!ctl) return deny('No task is running; card details cannot be typed.');
        const domain = domainNow();
        if (!domain) return deny('The current page is unknown. Take a snapshot or screenshot of the checkout first, then retry.');
        const on = purchaseOnPage(ctl.task, domain); // P2 T2: the shop's own page, or the processor page it sent the browser to
        const p = on?.p;
        const via = on?.via;
        if (!p) {
          const other = approvedPurchases(ctl.task.id).map((x) => x.merchant);
          const autoP = autoApprovedOnProcessor(ctl.task, domain); // P2 T2 (review): autopay never covers a processor page
          if (autoP) return deny(`Card details were not typed. ${AUTO_ON_PROCESSOR(autoP, domain.toLowerCase())}`);
          if (other.length && isProcessorHostName(domain)) // P2 T2
            return deny(`Card details were not typed: this payment page (${domain}) is not covered by the purchase approved for ${other.join(', ')}. It must be reached by clicking that shop's own pay / continue button on its page (within 15 minutes, no URL typed or tab switched on the way). Go back to the shop's checkout, or hand off with ask_user kind "payment".`);
          return deny(other.length
            ? `Card details can only be typed on ${other.join(', ')} (the approved purchase); this page is ${domain}.`
            : 'Card details need an approved purchase: call request_purchase first (with the order summary), then type the card.');
        }
        if (p.mode === 'handoff')
          return deny('Payment mode is handoff: Autopilot does not type cards. Use ask_user kind "payment" so the user types the card in the Autopilot browser window and presses Pay.');
        if (p.payment !== 'card') return deny(`The approved purchase pays with ${p.payment}, not a card.`);
        let cards: StoredCard[];
        try { cards = await cardsForPurchase(p); } catch (e) { return deny(`The wallet could not be unlocked (${(e as Error).message.slice(0, 100)}). Hand off with ask_user kind "payment".`); }
        // dry substitution first so a doomed call never raises an approval card
        const pre: string[] = [];
        substitute(input, cards, pre, new Set());
        if (pre.includes('cvc'))
          return deny('No CVC is stored for this card. Type the other card fields now, then use ask_user kind "payment" asking the user to type the CVC in the Autopilot browser window and answer Done; press Pay only after that.');
        if (pre.length) return deny(`Wallet: ${[...new Set(pre)].join('; ')}. Hand off with ask_user kind "payment".`);

        // P2 M4: where each card value really lands (page truth, never the ref's shape: @playwright/mcp 0.0.86 prefixes
        // top-page refs too in a reused browser). A field of the approved merchant's own page, or a field inside a known
        // payment-provider frame; any other frame, or a field that cannot be found or read, is refused. Checked before the
        // gate (no approval for a doomed call) and again on what the gate let through.
        // P2 M5: the frame list is the strict card-entry allowlist (server/card-frames.ts: the shop's own site, exact
        // processor card-field hosts, local DemoPay, hosts the user added in their own terminal), no longer the broad
        // "hide the screen" matcher (browser-host.ts PAYMENT_FRAME, e.g. any `pay.*` host). Blind mode (no page Autopilot
        // can check: Claude in Chrome, browser not started) is refused now instead of keeping the page-domain rule.
        const where = async (i: Record<string, unknown>): Promise<string | null> => {
          const { typedFieldFrames } = await import('./page-truth.js');
          const { isCardFrameUrl, cardFrameRefusal } = await import('./card-frames.js'); // P2 M5
          const extra = loadPolicy().cardFrameHosts ?? []; // P2 M5: per call (the user may add a host mid-task)
          const ft = await typedFieldFrames(ctl.task.id, tool, i, hasCardPlaceholder);
          if (ft.state === 'unresolved') return `Card details were not typed: the field could not be checked on the page (${ft.why}). Take a fresh snapshot and type into the field by its ref.`;
          if (ft.state === 'blind' && !(blindCardsForTests && process.env.AUTOPILOT_TEST === '1')) return 'Card details were not typed: Autopilot cannot check this page (there is no Autopilot browser page to look at, e.g. Claude in Chrome mode). Hand off with ask_user kind "payment" so the user types the card.'; // P2 M5: fail closed
          if (ft.state !== 'resolved') return null; // (tests only, see _allowBlindCardsForTests)
          for (const fr of ft.fields.flatMap((f) => f.frames)) {
            let host = '';
            try { host = new URL(fr.frameUrl).hostname; } catch { /* not a URL */ }
            if (via) { // P2 T2: on the processor page: its own top-page fields, its own frames and (Stripe) js.stripe.com only
              const ok = fr.inTop ? processorHostOf(fr.frameUrl, p.merchant) === via : isProcessorCardFrameUrl(fr.frameUrl, via, p.merchant);
              if (!ok) return fr.inTop
                ? `Card details can only be typed on this ${processorName(via)} page (${via}) for ${p.merchant} (the approved purchase); this field is on ${host || 'an unknown page'}.`
                : processorFrameRefusal(fr.frameUrl, via);
              continue;
            }
            if (fr.inTop ? (!siteMatches(p.merchant, host) || isProcessorHostName(host)) : !isCardFrameUrl(fr.frameUrl, p.merchant, extra)) // P2 M5: strict list; P2 T2: a processor page is never the shop's own
              return fr.inTop
                ? `Card details can only be typed on ${p.merchant} (the approved purchase); this field is on ${host || 'an unknown page'}.`
                : cardFrameRefusal(fr.frameUrl); // P2 M5
          }
          return null;
        };
        const early = await where(input);
        if (early) return deny(early);
        const res = await inner(tool, input, opts);
        if (!res || res.behavior !== 'allow') return res;
        const late = await where((res.updatedInput ?? input) as Record<string, unknown>);
        if (late) return deny(late);
        const errors: string[] = [];
        const used = new Set<StoredCard>();
        const filled = substitute(res.updatedInput ?? input, cards, errors, used);
        if (errors.length) return deny(`Wallet: ${[...new Set(errors)].join('; ')}.`);
        for (const c of used) {
          if (!typed.includes(c)) typed.push(c);
          for (const f of cardForms(c).long) redactor.add(f);
        }
        if (!hidden) { hidden = true; hiddenBase = pageUrl(); }
        if (!sweepSince) sweepSince = Date.now();
        return { ...res, behavior: 'allow', updatedInput: filled };
      };
      return async (tool, input, opts) => { // P2 T2
        const tid0 = deps.getCtl()?.task.id;
        const nav = BROWSER_TOOL.test(tool) && !/^mcp__claude\.ai/i.test(tool) ? noteModelNavigation(tid0, tool, input ?? {}) : null;
        const res = await decide(tool, input, opts);
        if (nav && res?.behavior !== 'allow') forgetModelNavigation(tid0, nav);
        return res;
      };
    },

    scrubHook(inner) {
      return {
        hooks: [async (input, toolUseId, opts) => {
          const i = input as { tool_name?: string; tool_input?: unknown; tool_response?: unknown; tool_use_id?: string };
          let r: Record<string, any> = {};
          if (inner) for (const h of inner.hooks) r = ((await h(input, toolUseId, opts)) ?? {}) as Record<string, any>;
          if (!BROWSER_TOOL.test(i.tool_name ?? '')) return r;
          const hso = r.hookSpecificOutput as { updatedMCPToolOutput?: unknown } | undefined;
          const base = hso && 'updatedMCPToolOutput' in hso ? hso.updatedMCPToolOutput : i.tool_response;

          noteActedOnPage(tid(), i.tool_name ?? '', (i.tool_input ?? {}) as Record<string, unknown>); // P2 T2: before the result's page is observed (chain rule)
          for (const u of urlsIn(i.tool_input, i.tool_response, i.tool_name ?? '')) observePageUrl(u.url, tid(), u.how); // P2: per task; P2 T2: + how
          const now = pageUrl();
          if (hidden && now) {
            if (!hiddenBase) hiddenBase = now;
            else if (canonical(now) !== canonical(hiddenBase)) { hidden = false; hiddenBase = undefined; }
          }
          const wasHidden = hidden;
          let out = base;
          if (hidden) {
            const id = i.tool_use_id ?? toolUseId;
            if (id) hiddenIds.add(id);
            out = hide(out, true); // P2: text stays (scrubbed below); only pixels are withheld
          }
          out = scrubValues(out);
          // A page read with no card values left and no card-number field means the payment form is gone.
          if (hidden && scrubHits === 0 && /snapshot|get_page_text|read_page|find/i.test(i.tool_name ?? '')
            && !/card ?number|kortnummer|cc-number|cardnumber|card details|kortdetaljer/i.test(JSON.stringify(out))) {
            hidden = false; hiddenBase = undefined;
          }
          { const h = hidden; hidden = h || wasHidden; sweepBrowserFiles(); hidden = h; } // images from this step go too
          if (out === i.tool_response || JSON.stringify(out) === JSON.stringify(i.tool_response)) return r;
          return { ...r, hookSpecificOutput: { ...(hso ?? {}), hookEventName: 'PostToolUse', updatedMCPToolOutput: out } };
        }],
      };
    },

    hidden: () => hidden,
    suppressFrame: (id) => hidden || (!!id && hiddenIds.has(id)),
    reset() { hidden = hidden || typed.length > 0 || handoff; sweepBrowserFiles(); hidden = false; hiddenBase = undefined; hiddenIds.clear(); typed = []; sweepSince = 0; handoff = false; },
  };
}
