// P2 F2: parallel find. `autopilot find <item> --sites a,b,c` runs one read-only dry task per
// shop (the daemon runs them side by side when it has more than one slot) and merges their offers here, in code: no
// model writes the merged answer. Unfinished shops are listed, never guessed.

export interface FindPart {
  site: string;
  task_id: string;
  state: string;
  summary?: string;
  data?: unknown;
  question?: unknown;
}
export interface Offer {
  title?: string; url?: string; shop?: string; price?: number; shipping?: number | null; total?: number; currency?: string;
  in_stock?: boolean; over_budget?: boolean; delivery?: string; [k: string]: unknown;
}

/** A price as a number: 149, "149 kr", "1 299,00", "1,299.00", "1.299,00". */
export const num = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string') return undefined;
  let s = v.replace(/[^\d.,-]/g, '');
  if (!/\d/.test(s)) return undefined;
  const lastDot = s.lastIndexOf('.'), lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) { // the later one is the decimal mark
    const dec = lastDot > lastComma ? '.' : ',';
    s = s.split(dec === '.' ? ',' : '.').join('').replace(',', '.');
  } else if (lastComma >= 0) s = /,\d{3}$/.test(s) && s.indexOf(',') === lastComma && !/^0,/.test(s) && s.length > 4 ? s.replace(',', '') : s.replace(',', '.');
  else if ((s.match(/\./g) ?? []).length > 1) s = s.split('.').join(''); // 1.299.000
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};

/** The offers a finished sub-task returned (data.offers), with the shop filled in. */
export function offersOf(p: FindPart): Offer[] {
  const d = p.data as { offers?: unknown } | undefined;
  if (!d || !Array.isArray(d.offers)) return [];
  return d.offers.filter((o): o is Record<string, unknown> => !!o && typeof o === 'object').slice(0, 20).map((o) => {
    const price = num(o.price);
    const shipping = o.shipping === null ? null : num(o.shipping);
    const total = num(o.total) ?? (price !== undefined && typeof shipping === 'number' ? price + shipping : undefined);
    return { ...o, shop: typeof o.shop === 'string' ? o.shop : p.site, ...(price !== undefined ? { price } : {}), ...(shipping !== undefined ? { shipping } : {}), ...(total !== undefined ? { total } : {}) } as Offer;
  });
}

/** Merge the sub-tasks' offers: sorted by total (in-stock first), best = cheapest in-stock within budget. */
export function mergeFind(parts: FindPart[], o: { max?: number } = {}) {
  const done = parts.filter((p) => p.state === 'done');
  const incomplete = parts.filter((p) => p.state !== 'done').map((p) => ({
    site: p.site, task_id: p.task_id, state: p.state, ...(p.summary ? { summary: p.summary.slice(0, 300) } : {}), ...(p.question ? { question: p.question } : {}),
  }));
  const offers = done.flatMap(offersOf).map((x) => (o.max !== undefined && typeof x.total === 'number' && x.total > o.max ? { ...x, over_budget: true } : x));
  offers.sort((a, b) => (Number(b.in_stock === true) - Number(a.in_stock === true)) || ((a.total ?? Infinity) - (b.total ?? Infinity)));
  // compare totals in one currency only: the most common among in-stock offers
  const cur = (() => {
    const n = new Map<string, number>();
    for (const x of offers) if (x.in_stock === true && x.currency) n.set(x.currency, (n.get(x.currency) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
  })();
  const best = offers.find((x) => x.in_stock === true && !x.over_budget && typeof x.total === 'number' && (!cur || x.currency === cur)) ?? null;
  const parts2: string[] = [];
  if (best) parts2.push(`Cheapest in-stock total${o.max !== undefined ? ' within budget' : ''}: ${best.total} ${best.currency ?? ''} at ${best.shop}`.trim() + ` (of ${offers.length} offer(s) from ${done.length} shop(s))`);
  else parts2.push(offers.length ? `No in-stock offer${o.max !== undefined ? ' within budget' : ''} among ${offers.length} offer(s) from ${done.length} shop(s)` : 'No offers found');
  if (incomplete.length) parts2.push(`${incomplete.length} shop(s) not checked: ${incomplete.map((i) => `${i.site} (${i.state})`).join(', ')}; the answer may change when they are`);
  return { offers, best, why: parts2.join('. ') + '.', incomplete };
}
