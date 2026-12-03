// Shared between Chat (empty state) and Composer (suggestion chips + listener).
export type PrefillDetail = { text: string; mode?: 'chat' | 'scenario' };

export const PREFILL_EVENT = 'autopilot:prefill';

export function prefill(detail: PrefillDetail) {
  window.dispatchEvent(new CustomEvent<PrefillDetail>(PREFILL_EVENT, { detail }));
}

export const SUGGESTIONS: (PrefillDetail & { label: string })[] = [
  { label: 'Open example.com and tell me the title', text: 'Open example.com and tell me the title', mode: 'chat' },
  {
    label: 'Card shop scenario test',
    text: 'Create a test account on cardshop.test, put 3 cards under 20 kr in the cart and stop before paying',
    mode: 'scenario',
  },
  { label: 'Get me a Stripe test key and put it in .env.local', text: 'Get me a Stripe test key and put it in .env.local', mode: 'chat' },
];
