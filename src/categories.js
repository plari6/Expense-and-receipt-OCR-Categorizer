// Expense categories and the categorizer.
// Order of authority: the client's merchant rules (locked) -> AI choice (if it is a known category)
// -> keyword rules on merchant + items -> fallback category (flagged for review).

export const FALLBACK_CATEGORY = 'Other';

/**
 * Defaults that fit most small-business expense reports. `glCode` is the account in the client's
 * chart of accounts (edit in receipts.config.json); keywords are matched as whole words, case-insensitive.
 */
export const DEFAULT_CATEGORIES = [
  { name: 'Meals & Entertainment', glCode: '6400', keywords: ['restaurant', 'cafe', 'café', 'coffee', 'bistro', 'bar', 'grill', 'pizza', 'pizzeria', 'diner', 'kitchen', 'kettle', 'bakery', 'brasserie', 'trattoria', 'sushi', 'burger', 'starbucks', 'espresso', 'latte', 'cappuccino', 'lunch', 'dinner', 'breakfast', 'entree', 'appetizer', 'dessert', 'wine', 'beer', 'gratuity', 'tip', 'server', 'table', 'restaurante', 'gaststätte'] },
  { name: 'Travel - Lodging', glCode: '6510', keywords: ['hotel', 'inn', 'motel', 'resort', 'lodge', 'suites', 'airbnb', 'hostel', 'room', 'nights', 'night', 'occupancy', 'check-in', 'checkout', 'folio'] },
  { name: 'Travel - Airfare & Rail', glCode: '6520', keywords: ['airline', 'airlines', 'airways', 'flight', 'boarding', 'baggage', 'rail', 'railway', 'train', 'amtrak', 'eurostar', 'ticket', 'fare class'] },
  { name: 'Ground Transport', glCode: '6530', keywords: ['taxi', 'cab', 'uber', 'lyft', 'bolt', 'rideshare', 'ride', 'parking', 'garage', 'toll', 'metro', 'subway', 'bus', 'transit', 'car rental', 'hertz', 'avis', 'trip fare', 'pickup', 'dropoff'] },
  { name: 'Fuel & Vehicle', glCode: '6610', keywords: ['fuel', 'gas station', 'petrol', 'diesel', 'unleaded', 'gasoline', 'pump', 'litre', 'liter', 'gallon', 'tankstelle', 'carburant', 'car wash', 'oil change', 'tire', 'tyre', 'super e10', 'kraftstoff'] },
  { name: 'Office Supplies', glCode: '6110', keywords: ['office', 'stationery', 'paper', 'printer', 'ink', 'toner', 'pens', 'pen', 'notebook', 'staples', 'envelopes', 'folders', 'binder', 'labels', 'post-it', 'a4', 'copy paper'] },
  { name: 'Equipment & Hardware', glCode: '1520', keywords: ['laptop', 'monitor', 'keyboard', 'mouse', 'computer', 'electronics', 'hardware', 'cable', 'adapter', 'headset', 'camera', 'tablet', 'phone case', 'charger', 'ssd', 'hard drive'] },
  { name: 'Software & Subscriptions', glCode: '6120', keywords: ['software', 'subscription', 'saas', 'license', 'licence', 'cloud', 'hosting', 'domain', 'monthly plan', 'annual plan', 'app store', 'google workspace', 'microsoft 365', 'adobe'] },
  { name: 'Telecom & Internet', glCode: '6210', keywords: ['mobile', 'telecom', 'internet', 'broadband', 'phone bill', 'data plan', 'sim', 'wireless', 'fiber', 'fibre'] },
  { name: 'Shipping & Postage', glCode: '6150', keywords: ['shipping', 'postage', 'courier', 'post office', 'parcel', 'fedex', 'ups', 'dhl', 'usps', 'royal mail', 'stamps', 'freight'] },
  { name: 'Professional Services', glCode: '6300', keywords: ['consulting', 'legal', 'attorney', 'accounting', 'bookkeeping', 'notary', 'translation', 'design services', 'professional fee', 'retainer'] },
  { name: 'Marketing & Advertising', glCode: '6700', keywords: ['advertising', 'ads', 'marketing', 'printing', 'flyers', 'banner', 'business cards', 'promotion', 'sponsorship'] },
  { name: 'Training & Education', glCode: '6800', keywords: ['course', 'training', 'workshop', 'seminar', 'conference', 'tuition', 'book', 'books', 'bookstore', 'webinar', 'certification'] },
  { name: 'Utilities & Rent', glCode: '6220', keywords: ['electricity', 'water bill', 'utility', 'rent', 'coworking', 'co-working', 'desk rental', 'gas bill'] },
  { name: 'Groceries & Supplies', glCode: '6420', keywords: ['grocery', 'supermarket', 'market', 'produce', 'milk', 'bread', 'eggs', 'fruit', 'vegetables', 'snacks', 'water bottles', 'cleaning supplies'] },
  { name: FALLBACK_CATEGORY, glCode: '6999', keywords: [] },
];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function compileMatcher(match) {
  if (match instanceof RegExp) return match;
  const s = String(match);
  const re = /^\/(.+)\/([a-z]*)$/.exec(s);
  if (re) return new RegExp(re[1], re[2].includes('i') ? re[2] : `${re[2]}i`);
  return new RegExp(`\\b${escapeRe(s)}\\b`, 'i');
}

export function createCategorizer({ categories = DEFAULT_CATEGORIES, merchantRules = [] } = {}) {
  const list = categories.some((c) => c.name === FALLBACK_CATEGORY) ? categories : [...categories, { name: FALLBACK_CATEGORY, keywords: [] }];
  const byLower = new Map(list.map((c) => [c.name.toLowerCase(), c]));
  const keywordRes = list.map((c) => ({
    cat: c,
    res: (c.keywords || []).map((k) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(k.toLowerCase())}($|[^\\p{L}\\p{N}])`, 'iu')),
  }));
  const rules = merchantRules.map((r) => ({ re: compileMatcher(r.match), category: r.category, description: r.description }));
  for (const r of rules) if (!byLower.has(String(r.category).toLowerCase())) throw new Error(`merchantRules: unknown category "${r.category}"`);

  /** Find a category by name (case-insensitive, tolerant of "Meals and Entertainment"). */
  function resolve(name) {
    if (!name) return null;
    const k = String(name).toLowerCase().trim();
    if (byLower.has(k)) return byLower.get(k);
    const loose = k.replace(/\s+and\s+/g, ' & ').replace(/\s+/g, ' ');
    return byLower.get(loose) || list.find((c) => c.name.toLowerCase().startsWith(k) && k.length >= 4) || null;
  }

  /** Score each category by keyword hits in merchant (x3) and line items (x1). */
  function byKeywords(receipt, extraText = '') {
    const merchant = ` ${receipt.merchant?.name || ''} `.toLowerCase();
    const items = ` ${(receipt.items || []).map((i) => i.description).join(' | ')} ${receipt.description || ''} ${extraText} `.toLowerCase();
    let best = null;
    for (const { cat, res } of keywordRes) {
      let score = 0;
      for (const re of res) {
        if (re.test(merchant)) score += 3;
        if (re.test(items)) score += 1;
      }
      if (score > 0 && (!best || score > best.score)) best = { cat, score };
    }
    return best;
  }

  /**
   * @returns {{ category, glCode, source: 'rule'|'ai'|'keywords'|'fallback', reason }}
   */
  function categorize(receipt, { aiCategory, extraText } = {}) {
    const merchant = receipt.merchant?.name || '';
    for (const r of rules) {
      if (merchant && r.re.test(merchant)) {
        const c = resolve(r.category);
        return { category: c.name, glCode: c.glCode || '', source: 'rule', reason: `merchant rule ${r.re}` };
      }
    }
    const ai = resolve(aiCategory);
    if (ai && ai.name !== FALLBACK_CATEGORY) return { category: ai.name, glCode: ai.glCode || '', source: 'ai', reason: 'chosen by AI' };
    const kw = byKeywords(receipt, extraText);
    if (kw) return { category: kw.cat.name, glCode: kw.cat.glCode || '', source: 'keywords', reason: `keyword score ${kw.score}` };
    const fb = resolve(FALLBACK_CATEGORY);
    return { category: fb.name, glCode: fb.glCode || '', source: 'fallback', reason: 'no rule matched' };
  }

  return { categories: list, names: list.map((c) => c.name), resolve, categorize };
}
