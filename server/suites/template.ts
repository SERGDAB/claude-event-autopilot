// C3: `autopilot suite init <site>`: the example from docs/examples/suites/<site>.json when there is one, else a
// generic suite. Flows that change more than an account (listings, profile, checkout) start disabled: the user edits
// their goals for the site, then sets "enabled": true.
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../config.js';
import { isSite, parseSuite, SUITE_VERSION, SuiteError } from './schema.js';

export const EXAMPLES_DIR = path.join(REPO_ROOT, 'docs', 'examples', 'suites');

export function genericSuite(site: string): Record<string, unknown> {
  const local = /(^|\.)localhost$/.test(site);
  const url = `${local ? 'http' : 'https'}://${site}/`;
  return {
    $comment: 'Autopilot site suite. Each flow runs as an unattended test on your own site, in dependency order. Edit goals and checks for your site; see docs/site-suites.md. Run: autopilot suite run ' + site,
    version: SUITE_VERSION,
    site,
    startUrl: url,
    context: '',
    testDataPrefix: 'TEST –',
    account: local ? 'fresh-local' : 'reuse',
    allowedHosts: [],
    humanOnly: [],
    fixtures: [{ id: 'photo', kind: 'image', label: 'TEST' }],
    flows: [
      { id: 'signup', title: 'Sign up', createsAccount: true, allowSite: true, timeoutMin: 10,
        goal: `Open ${url}, find the sign-up page and create an account with your own inbox (inbox_create) and a vault password (vault_new_password). Report the sign-up page URL.`,
        checks: [{ kind: 'vault', fields: ['username', 'password'] }] },
      { id: 'verify-email', title: 'Verify the email address', needs: ['signup'], allowSite: true,
        goal: 'Wait for the verification email in your inbox (inbox_wait), then enter the code or open the link. Confirm the site says the account is active.',
        checks: [{ kind: 'inbox' }] },
      { id: 'login', title: 'Log in', requires: ['account'], allowSite: true,
        goal: `Open ${url}, log in with {{vault:${site}/username}} and {{vault:${site}/password}}, and confirm you are logged in (your account page shows the email).`,
        checks: [] },
      { id: 'logout', title: 'Log out and log in again', needs: ['login'], requires: ['account'], allowSite: true,
        goal: 'Log out, confirm the site shows you as logged out, then log in again with the vault placeholders and confirm.',
        checks: [] },
      { id: 'search', title: 'Search', allowSite: false,
        goal: `Open ${url}, search for a common item on the site and confirm at least one result shows. Open the first result and report its title and URL.`,
        checks: [] },
      { id: 'profile-update', title: 'Update the profile', needs: ['login'], requires: ['account'], allowSite: true, enabled: false,
        goal: 'Open your profile settings, change a harmless field (e.g. a display name to "TEST – Autopilot") and save; reload and confirm the change stuck.',
        checks: [] },
      { id: 'create-listing', title: 'Create something and delete it', needs: ['login'], requires: ['account'], allowSite: true, createsData: true, enabled: false,
        goal: 'Create one item (listing/post) titled "TEST – Autopilot <date>", upload the photo at {fixture:photo} if a photo is needed, publish it, open it and report its URL.',
        cleanup: { when: 'created', goal: 'Log in, open the item you created and delete it.' },
        checks: [] },
      { id: 'purchase-dry-run', title: 'Checkout up to payment (dry run)', allowSite: true, enabled: false,
        goal: 'Add one cheap item to the cart, go to checkout and stop at the payment step (dry run: never pay). Report the cart, shipping and total.',
        checks: [{ kind: 'url', pattern: 'cart|checkout|kasse' }] },
    ],
  };
}

/** Text for a new suite file: the repo example for this site if there is one, else the generic template. */
export function initText(site: string): { text: string; from: string } {
  if (!isSite(site)) throw new SuiteError(`not a domain: ${site}`);
  const ex = path.join(EXAMPLES_DIR, `${site}.json`);
  if (fs.existsSync(ex)) {
    const text = fs.readFileSync(ex, 'utf8');
    parseSuite(text, ex);
    return { text, from: ex };
  }
  const text = JSON.stringify(genericSuite(site), null, 2) + '\n';
  parseSuite(text, 'template');
  return { text, from: 'generic template' };
}
