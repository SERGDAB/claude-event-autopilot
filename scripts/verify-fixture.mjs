// P2 E1: a throwaway "app under test" repo for the autopilot verify demo (docs/verify.md). It stands for the source of
// the demo shop: a Next-style app/ folder whose checkout page is the one the demo shop serves at #/checkout.
//   node scripts/verify-fixture.mjs <dir> [checkout|docs|db ...]
// Creates <dir> (must not exist), commits a base on `main`, switches to `feature`, and applies the named edits
// uncommitted (checkout: the checkout page; docs: README only; db: a backend file only). Prints {dir, changes}.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [dir, ...changes] = process.argv.slice(2);
if (!dir) { console.error('usage: node scripts/verify-fixture.mjs <dir> [checkout|docs|db ...]'); process.exit(2); }
if (fs.existsSync(dir)) { console.error(`${dir} exists; pass a new directory`); process.exit(2); }
const git = (...a) => execFileSync('git', ['-c', 'user.name=Verify Demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
const write = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };

fs.mkdirSync(dir, { recursive: true });
git('init', '-q', '-b', 'main');
write('README.md', '# Kortkongen (demo app)\n');
write('lib/db.ts', "export const pool = { max: 4 };\n");
write('app/cart/page.tsx', "export default function CartPage() {\n  return <a href='/checkout'>Go to checkout</a>;\n}\n");
write('app/checkout/page.tsx', [
  'export default function CheckoutPage() {',
  '  return (',
  '    <form>',
  '      <h1>Checkout</h1>',
  '      <p className="sub">Guest checkout or create an account to track your order.</p>',
  '      <button type="submit">Place order</button>',
  '    </form>',
  '  );',
  '}',
  '',
].join('\n'));
git('add', '-A');
git('commit', '-q', '-m', 'base');
git('checkout', '-q', '-b', 'feature');

for (const c of changes) {
  if (c === 'checkout') write('app/checkout/page.tsx', fs.readFileSync(path.join(dir, 'app/checkout/page.tsx'), 'utf8')
    .replace('Guest checkout or create an account to track your order.', 'Check out as a guest, or create an account to follow your order.')
    .replace('<button type="submit">', '<button type="submit" disabled={!ready}>'));
  else if (c === 'docs') write('README.md', '# Kortkongen (demo app)\n\nHow to run it.\n');
  else if (c === 'db') write('lib/db.ts', "export const pool = { max: 8 };\n");
  else { console.error(`unknown change ${c}`); process.exit(2); }
}
console.log(JSON.stringify({ dir: path.resolve(dir), changes }));
