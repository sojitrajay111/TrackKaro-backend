/**
 * The single voice page ("TrackKaro Voice"): one sentence in, a typed intent + slots out.
 * Everything here is deterministic: the rule-based fallback used without Gemini (or when the
 * model fails), validation of whatever the model returns, defaults, follow-up merging and the
 * server-side list of still-missing fields. Nothing in this file saves anything.
 */
import { CATEGORY_NAMES, CategoryName } from '@/common/constants/categories';
import {
  VOICE_BILLING_CYCLES,
  VOICE_BILL_FREQUENCIES,
  VOICE_INTENTS,
  VOICE_PAYMENT_METHODS,
  VoiceIntent,
  VoiceIntentResult,
  VoiceIntentSlots,
} from '../types';
import {
  addDays,
  extractDate,
  extractTime,
  isTaskIntent,
  isValidDateKey,
  ruleBasedTaskParse,
} from './task-parser';

export interface VoiceGroupRef {
  id: string;
  name: string;
}

const MAX_AMOUNT = 100_000_000;
const MAX_TEXT = 120;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Intents whose `date` is when something already happened (so "kal" means yesterday). */
const PAST_INTENTS: VoiceIntent[] = ['expense', 'income', 'khata', 'groupExpense'];

const pad = (n: number) => String(n).padStart(2, '0');
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const tidy = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '')
    .trim();

// ── Small extractors ──────────────────────────────────────────────────────────

/**
 * "₹500", "rs 1,200", "5k", "1.5 lakh", "2000" → rupees. Ignores clock times ("7 pm"),
 * day-of-month ordinals ("15th") and "15 dec"-style dates so they're never read as money.
 */
export function parseAmount(text: string): number | undefined {
  let t = ` ${text.toLowerCase()} `;
  const time = extractTime(text).match;
  if (time) t = t.replace(time.toLowerCase(), ' ');
  t = t
    .replace(/\b\d{1,2}(?:st|nd|rd|th)\b/g, ' ')
    .replace(/\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/g, ' ')
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ')
    // Model numbers right after a product word ("iphone 17") are not money.
    .replace(/\b(?:iphone|galaxy|pixel|redmi|oneplus|s|note|ps|series)\s*\d+\b/g, ' ');
  const m = t.match(
    /(?:₹|rs\.?|inr)?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|hazaar|hajar|lakh|lac|l)?\b/,
  );
  if (!m) return undefined;
  let n = Number(m[1].replace(/,/g, ''));
  const unit = m[2];
  if (unit === 'k' || unit === 'thousand' || unit === 'hazaar' || unit === 'hajar') n *= 1_000;
  else if (unit === 'lakh' || unit === 'lac' || unit === 'l') n *= 100_000;
  return Number.isFinite(n) && n > 0 && n <= MAX_AMOUNT ? Math.round(n * 100) / 100 : undefined;
}

/** Day of month said on its own: "15th", "on 15", "from the 5th", "every month on 5". */
export function parseDayOfMonth(text: string): number | undefined {
  const lower = text.toLowerCase();
  const m =
    lower.match(
      /\b(\d{1,2})(?:st|nd|rd|th)\b(?!\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))/,
    ) ?? lower.match(/\b(?:on|from|due)\s+(?:the\s+)?(\d{1,2})\b(?!\s*(?:k|pm|am|rs|rupees|:))/);
  const d = m ? Number(m[1]) : NaN;
  return d >= 1 && d <= 31 ? d : undefined;
}

/** The next date (today or later) falling on day `d`; clamps 31 → the month's last day. */
export function nextDayOfMonth(today: string, d: number): string {
  let y = Number(today.slice(0, 4));
  let m = Number(today.slice(5, 7));
  const build = (yy: number, mm: number) => {
    const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    return `${yy}-${pad(mm)}-${pad(Math.min(d, last))}`;
  };
  let key = build(y, m);
  if (key < today) {
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    key = build(y, m);
  }
  return key;
}

/** A date for something that already happened: "yesterday/kal" → -1, never in the future. */
export function pastDate(text: string, today: string): string {
  const lower = text.toLowerCase();
  if (/\b(day\s+before\s+yesterday|parso|parson)\b|परसों|ગઈ\s*પરમ/i.test(lower))
    return addDays(today, -2);
  if (/\b(yesterday|kal|kaale|kale|gaye\s+kal)\b|कल|ગઈ\s*કાલે|કાલે/i.test(lower))
    return addDays(today, -1);
  const d = extractDate(text.replace(/\b(tomorrow|tmrw|tomorow)\b/gi, ' '), today);
  if (d <= today) return d;
  // extractDate looks forward; for a past event take the previous occurrence instead.
  const days = (Date.parse(`${d}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000;
  if (days <= 7) return addDays(d, -7);
  const prevYear = `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`;
  return isValidDateKey(prevYear) ? prevYear : today;
}

/** A future date for a bill/subscription: explicit date, else day-of-month, else undefined. */
function futureDate(text: string, today: string): string | undefined {
  const explicit = extractDate(text, today);
  if (explicit !== today) return explicit;
  if (/\b(today|aaj)\b|आज|આજે/i.test(text)) return today;
  const dom = parseDayOfMonth(text);
  return dom ? nextDayOfMonth(today, dom) : undefined;
}

export function guessCategory(text: string): CategoryName {
  const l = text.toLowerCase();
  if (
    /grocer|kirana|sabzi|sabji|vegetable|doodh|dudh|milk|ration|dmart|blinkit|zepto|bigbasket/.test(
      l,
    )
  )
    return 'Groceries';
  if (/petrol|diesel|fuel|\bcng\b/.test(l)) return 'Fuel';
  if (/\brent\b|bhada|kiraya/.test(l)) return 'Rent';
  if (/\bemi\b|loan/.test(l)) return 'EMI';
  if (/netflix|spotify|prime|hotstar|jiocinema|youtube\s+premium|subscription|\bgym\b/.test(l))
    return 'Subscriptions';
  if (
    /electric|light\s+bill|bijli|water\s+bill|gas\s+bill|recharge|wifi|broadband|internet|mobile\s+bill|\bbill\b/.test(
      l,
    )
  )
    return 'Bills';
  if (
    /chai|tea|coffee|food|lunch|dinner|breakfast|nasta|swiggy|zomato|restaurant|cafe|pizza|burger|snack/.test(
      l,
    )
  )
    return 'Food';
  if (/medicine|doctor|hospital|pharmacy|chemist|health|dawai|dava/.test(l)) return 'Health';
  if (/uber|ola|rapido|cab|taxi|auto|train|flight|bus|metro|travel|ticket\s+to|irctc/.test(l))
    return 'Travel';
  if (/movie|cinema|pvr|inox|game|concert|party/.test(l)) return 'Entertainment';
  if (/school|college|fees|course|book|tuition|class/.test(l)) return 'Education';
  if (
    /amazon|flipkart|myntra|meesho|shopping|clothes|shirt|shoes|jeans|dress|kurta|watch|phone/.test(
      l,
    )
  )
    return 'Shopping';
  return 'Other';
}

function parsePaymentMethod(text: string): VoiceIntentSlots['paymentMethod'] {
  const l = text.toLowerCase();
  if (/\b(upi|gpay|google\s+pay|phonepe|phone\s+pe|paytm|bhim)\b/.test(l)) return 'UPI';
  if (/\bcredit\s+card\b/.test(l)) return 'Credit Card';
  if (/\bdebit\s+card\b/.test(l)) return 'Debit Card';
  if (/\b(cash|rokda|rokad)\b/.test(l)) return 'Cash';
  if (/\b(net\s*banking|bank\s+transfer|neft|imps|rtgs)\b/.test(l)) return 'Net Banking';
  return undefined;
}

/** Case-insensitive, longest name first; "goa trip" matches "Goa Trip". */
export function matchGroup(text: string, groups: VoiceGroupRef[]): VoiceGroupRef | undefined {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  const hay = ` ${norm(text)} `;
  return [...groups]
    .filter((g) => norm(g.name))
    .sort((a, b) => b.name.length - a.name.length)
    .find((g) => hay.includes(` ${norm(g.name)} `));
}

const KHATA_GAVE =
  /\b(gave|given|give|lent|lend|paid\s+to|diya|diye|de\s+diya|aapya|aapyo|aapi|apya|apyo|udhar\s+diya)\b|दिए|दिया|આપ્યા|આપ્યો/i;
const KHATA_TOOK =
  /\b(took|taken|borrowed|borrow|received\s+from|got\s+from|liya|liye|le\s+liya|lidha|lidho|lidhi|udhar\s+liya)\b|लिए|लिया|લીધા|લીધો/i;

function parseKhataType(text: string): 'gave' | 'took' | undefined {
  if (KHATA_TOOK.test(text)) return 'took';
  if (KHATA_GAVE.test(text)) return 'gave';
  return undefined;
}

const NAME_STOP = new Set([
  'i',
  'me',
  'my',
  'to',
  'from',
  'the',
  'a',
  'an',
  'rs',
  'rupees',
  'rupee',
  'for',
  'on',
  'and',
  'ko',
  'ne',
  'se',
  'thi',
  'pase',
  'paase',
  'udhar',
  'today',
  'yesterday',
  'kal',
  'aaj',
  'gave',
  'given',
  'give',
  'lent',
  'lend',
  'took',
  'taken',
  'borrowed',
  'borrow',
  'received',
  'got',
  'diya',
  'diye',
  'liya',
  'liye',
  'lidha',
  'lidho',
  'aapya',
  'aapyo',
  'paid',
  'money',
  'paisa',
  'paise',
  'cash',
  'upi',
  'bhai',
  'ben',
]);

/** "gave Rahul 2000", "took 500 from Amit bhai", "Priya ko 300 diye" → the person's name. */
function parsePersonName(text: string): string | undefined {
  const cleaned = text.replace(/₹/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, ' ');
  const after = cleaned.match(
    /\b(?:gave|given|lent|lend|paid|to|from|borrowed|took|received)\s+(?:to\s+|from\s+)?([\p{L}]+(?:\s+(?:bhai|ben|kaka|uncle|aunty|sir))?)/iu,
  );
  const before = cleaned.match(/([\p{L}]+(?:\s+(?:bhai|ben))?)\s+(?:ko|ne|se|pase|paase|thi)\b/iu);
  for (const m of [after, before]) {
    const name = m?.[1]?.trim();
    if (name && !NAME_STOP.has(name.split(/\s+/)[0].toLowerCase()) && !/^\d/.test(name))
      return cap(name).slice(0, MAX_TEXT);
  }
  const word = cleaned
    .split(/\s+/)
    .find((w) => w && !NAME_STOP.has(w.toLowerCase()) && !/^\d/.test(w) && !/^\d+k$/i.test(w));
  return word ? cap(word).slice(0, MAX_TEXT) : undefined;
}

const TITLE_FILLER = new Set([
  'i',
  'me',
  'my',
  'spent',
  'spend',
  'paid',
  'pay',
  'bought',
  'buy',
  'purchased',
  'for',
  'on',
  'of',
  'the',
  'a',
  'an',
  'at',
  'in',
  'to',
  'and',
  'rs',
  'rupees',
  'rupee',
  'inr',
  'by',
  'via',
  'using',
  'with',
  'upi',
  'gpay',
  'phonepe',
  'paytm',
  'cash',
  'card',
  'credit',
  'debit',
  'net',
  'banking',
  'today',
  'yesterday',
  'kal',
  'aaj',
  'tomorrow',
  'got',
  'received',
  'earned',
  'credited',
  'income',
  'kharcha',
  'kharch',
  'kiya',
  'kiye',
  'karyo',
  'karya',
  'ma',
  'mein',
  'me',
  'pe',
  'par',
  'ka',
  'ki',
  'ke',
  'split',
  'group',
  'with',
  'everyone',
  'all',
  'between',
  'among',
  'bill',
  'due',
  'every',
  'month',
  'monthly',
  'per',
  'yearly',
  'annual',
  'annually',
  'quarterly',
  'subscription',
  'from',
  'k',
  'lakh',
  'thousand',
  'th',
  'st',
  'nd',
  'rd',
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
  'add',
  'added',
  'log',
  'expense',
]);

/** What's left after removing money, dates, filler and (optionally) a group name. */
function cleanTitle(text: string, extraStop: string[] = []): string | undefined {
  let t = ` ${text} `;
  const time = extractTime(text).match;
  if (time) t = t.replace(time, ' ');
  for (const s of extraStop) if (s) t = t.replace(new RegExp(`\\b${escapeRe(s)}\\b`, 'ig'), ' ');
  const words = t
    .replace(/₹/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(
      (w) => w && !/^\d[\d,.]*(k|st|nd|rd|th)?$/i.test(w) && !TITLE_FILLER.has(w.toLowerCase()),
    );
  const out = tidy(words.join(' '));
  return out ? cap(out).slice(0, MAX_TEXT) : undefined;
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const DEAL_LEAD =
  /^\s*(?:please\s+)?(?:find(?:\s+me)?|search(?:\s+for)?|show(?:\s+me)?|look(?:ing)?\s+for|look\s+up|check(?:\s+the)?\s+price\s+of|price\s+of|best\s+price\s+(?:for|of|on)|deals?\s+(?:on|for)|buy|i\s+want(?:\s+to\s+buy)?|shodho|batao)\b/i;

/** "find iphone 17 in black color" → "iphone 17 black". */
function cleanDealQuery(text: string): string | undefined {
  const stop = new Set([
    'in',
    'the',
    'a',
    'an',
    'for',
    'of',
    'on',
    'me',
    'please',
    'color',
    'colour',
    'with',
    'some',
    'deal',
    'deals',
    'price',
    'prices',
    'best',
    'cheap',
    'cheapest',
    'online',
  ]);
  const words = text
    .replace(DEAL_LEAD, ' ')
    .replace(/[^\p{L}\p{N}\s+-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w && !stop.has(w.toLowerCase()));
  const q = tidy(words.join(' '));
  return q ? q.slice(0, MAX_TEXT) : undefined;
}

// ── Classification ────────────────────────────────────────────────────────────

const SUBSCRIPTION_RE =
  /\b(subscription|subscribe|every\s+month|per\s+month|monthly|har\s+mahine|dar\s+mahine|every\s+year|yearly|annual(?:ly)?|quarterly|netflix|spotify|amazon\s+prime|prime\s+video|hotstar|jiocinema|youtube\s+premium|gym\s+membership)\b/i;
const BILL_RE = /\b(bill|due|emi|installment|instalment|premium)\b/i;
const QUESTION_RE =
  /\b(how\s+much\s+(?:did|have|do)\s+i|how\s+much\s+.*\b(?:spent|spend|spending|saved|owe|left)\b|can\s+i\s+afford|what\s+did\s+i\s+spend|my\s+(?:balance|budget|spending|savings)|where\s+(?:did|am|do)\s+i\s+spend|kitna\s+(?:kharch|kharcha|bacha|spend)|ketla\s+(?:kharch|vaparya)|am\s+i\s+over|safe\s+to\s+spend)\b|\?\s*$/i;
const INCOME_RE =
  /\b(salary|income|received|got\s+paid|credited|earned|bonus|refund|cashback|pagar)\b/i;
const EXPENSE_RE =
  /\b(spent|spend|paid|pay|bought|purchased|kharch|kharcha|kharchya|order(?:ed)?)\b/i;

/** Which kind of thing a sentence is about, using keywords only (the Gemini-free path). */
export function classifyIntent(text: string, groups: VoiceGroupRef[] = []): VoiceIntent {
  const t = text.trim();
  if (!t) return 'unknown';
  if (isTaskIntent(t) || /\b(remind|reminder|to-?do)\b/i.test(t)) return 'task';
  if (DEAL_LEAD.test(t) || /\b(price\s+of|deals?\s+on|best\s+price)\b/i.test(t))
    return 'dealSearch';
  if (QUESTION_RE.test(t)) return 'question';
  if (/\bsplit\b/i.test(t) || /\bgroup\b/i.test(t) || matchGroup(t, groups)) return 'groupExpense';
  if (KHATA_GAVE.test(t) || KHATA_TOOK.test(t) || /\budhar\b/i.test(t)) {
    // "paid electricity bill" is not khata; "gave Rahul 500" is.
    if (!BILL_RE.test(t) || /\b(gave|lent|took|borrowed)\b/i.test(t)) return 'khata';
  }
  if (SUBSCRIPTION_RE.test(t)) return 'subscription';
  if (BILL_RE.test(t) && /\b(due|bill|emi)\b/i.test(t) && !EXPENSE_RE.test(t)) return 'bill';
  if (INCOME_RE.test(t)) return 'income';
  if (EXPENSE_RE.test(t) || parseAmount(t) !== undefined) return 'expense';
  return 'unknown';
}

/** Whether the sentence names its own action (vs. a bare answer like "petrol" or "500"). */
function hasOwnCommand(text: string): boolean {
  return (
    isTaskIntent(text) ||
    DEAL_LEAD.test(text) ||
    KHATA_GAVE.test(text) ||
    KHATA_TOOK.test(text) ||
    SUBSCRIPTION_RE.test(text) ||
    /\b(bill|due|split)\b/i.test(text) ||
    INCOME_RE.test(text) ||
    EXPENSE_RE.test(text)
  );
}

// ── Rule-based slot extraction ────────────────────────────────────────────────

/** All slots the rules can find for `intent` in `text`. */
export function ruleSlots(
  intent: VoiceIntent,
  text: string,
  today: string,
  groups: VoiceGroupRef[] = [],
): VoiceIntentSlots {
  const s: VoiceIntentSlots = {};
  switch (intent) {
    case 'expense':
    case 'income': {
      s.amount = parseAmount(text);
      s.title = cleanTitle(text);
      if (intent === 'income' && /\b(salary|pagar)\b/i.test(text)) s.title = s.title ?? 'Salary';
      s.category = intent === 'income' ? 'Other' : guessCategory(text);
      s.date = pastDate(text, today);
      s.paymentMethod = parsePaymentMethod(text);
      break;
    }
    case 'khata': {
      s.amount = parseAmount(text);
      s.personName = parsePersonName(text);
      s.khataType = parseKhataType(text);
      s.date = pastDate(text, today);
      break;
    }
    case 'groupExpense': {
      const g = matchGroup(text, groups);
      if (g) {
        s.groupId = g.id;
        s.groupName = g.name;
      }
      s.amount = parseAmount(text);
      s.title = cleanTitle(text, g ? [g.name] : []);
      s.category = guessCategory(text);
      s.date = pastDate(text, today);
      break;
    }
    case 'task': {
      const p = ruleBasedTaskParse(text, today);
      s.title = p.title || undefined;
      s.dueDate = p.dueDate;
      s.dueTime = p.dueTime;
      s.priority = p.priority;
      if (p.amount) s.amount = p.amount;
      break;
    }
    case 'bill': {
      s.amount = parseAmount(text);
      const t = cleanTitle(text.replace(/\bdue\b.*$/i, ' '));
      s.title = t
        ? /\bbill\b/i.test(text) && !/\b(bill|emi)\b/i.test(t)
          ? `${t} bill`
          : t
        : undefined;
      s.dueDate = futureDate(text, today);
      s.category = guessCategory(text);
      if (s.category === 'Other') s.category = 'Bills';
      s.frequency = /\b(every\s+month|monthly|har\s+mahine)\b/i.test(text)
        ? 'Monthly'
        : /\bquarterly\b/i.test(text)
          ? 'Quarterly'
          : /\b(yearly|annual(?:ly)?|every\s+year)\b/i.test(text)
            ? 'Yearly'
            : undefined;
      break;
    }
    case 'subscription': {
      s.amount = parseAmount(text);
      s.title = cleanTitle(text);
      s.billingCycle = /\bquarterly\b/i.test(text)
        ? 'Quarterly'
        : /\b(yearly|annual(?:ly)?|every\s+year)\b/i.test(text)
          ? 'Yearly'
          : 'Monthly';
      s.nextBillingDate = futureDate(text, today);
      s.category = 'Subscriptions';
      break;
    }
    case 'dealSearch':
      s.query = cleanDealQuery(text);
      break;
    default:
      break;
  }
  return stripUndefined(s);
}

// ── Validation of untrusted slots (model output / client `previous`) ──────────

function str(v: unknown, max = MAX_TEXT): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = tidy(v).slice(0, max);
  return t || undefined;
}

function oneOf<T extends readonly string[]>(v: unknown, list: T): T[number] | undefined {
  return typeof v === 'string' && (list as readonly string[]).includes(v)
    ? (v as T[number])
    : undefined;
}

export function isVoiceIntent(v: unknown): v is VoiceIntent {
  return typeof v === 'string' && (VOICE_INTENTS as readonly string[]).includes(v);
}

/**
 * Keeps only well-formed fields. `groupId` is accepted only if it's one of the caller's
 * groups (by id, else by name); never trust an id from the model or the client.
 */
export function sanitizeSlots(raw: unknown, groups: VoiceGroupRef[] = []): VoiceIntentSlots {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const s: VoiceIntentSlots = {};
  const amount = typeof o.amount === 'string' ? Number(o.amount.replace(/[,₹\s]/g, '')) : o.amount;
  if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0 && amount <= MAX_AMOUNT)
    s.amount = Math.round(amount * 100) / 100;
  s.title = str(o.title);
  const cat = str(o.category, 32);
  if (cat && (CATEGORY_NAMES as readonly string[]).includes(cat)) s.category = cat;
  for (const k of ['date', 'dueDate', 'nextBillingDate'] as const) {
    if (isValidDateKey(o[k])) s[k] = o[k] as string;
  }
  s.paymentMethod = oneOf(o.paymentMethod, VOICE_PAYMENT_METHODS);
  s.personName = str(o.personName);
  s.khataType = oneOf(o.khataType, ['gave', 'took'] as const);
  s.notes = str(o.notes, 300);
  const byId = typeof o.groupId === 'string' ? groups.find((g) => g.id === o.groupId) : undefined;
  const byName =
    !byId && typeof o.groupName === 'string' ? matchGroup(o.groupName, groups) : undefined;
  const g = byId ?? byName;
  if (g) {
    s.groupId = g.id;
    s.groupName = g.name;
  }
  if (typeof o.dueTime === 'string' && TIME_RE.test(o.dueTime)) s.dueTime = o.dueTime;
  s.priority = oneOf(o.priority, ['low', 'medium', 'high'] as const);
  s.frequency = oneOf(o.frequency, VOICE_BILL_FREQUENCIES);
  s.billingCycle = oneOf(o.billingCycle, VOICE_BILLING_CYCLES);
  s.query = str(o.query);
  return stripUndefined(s);
}

function stripUndefined<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}

// ── Defaults and missing fields ───────────────────────────────────────────────

export function applyDefaults(
  intent: VoiceIntent,
  slots: VoiceIntentSlots,
  today: string,
): VoiceIntentSlots {
  const s = { ...slots };
  if (PAST_INTENTS.includes(intent)) {
    s.date ??= today;
    if (intent !== 'khata') s.category ??= 'Other';
  }
  if (intent === 'expense' && s.title && (!s.category || s.category === 'Other'))
    s.category = guessCategory(s.title);
  if (intent === 'groupExpense' && s.title && (!s.category || s.category === 'Other'))
    s.category = guessCategory(s.title);
  if (intent === 'task') {
    s.dueDate ??= today;
    s.priority ??= 'medium';
  }
  if (intent === 'bill') {
    s.frequency ??= 'One-time';
    if (!s.category || s.category === 'Other')
      s.category = s.title ? guessCategory(s.title) : 'Bills';
    if (s.category === 'Other') s.category = 'Bills';
  }
  if (intent === 'subscription') {
    s.billingCycle ??= 'Monthly';
    s.nextBillingDate ??= today;
    s.category ??= 'Subscriptions';
  }
  return s;
}

const REQUIRED: Record<VoiceIntent, (keyof VoiceIntentSlots)[]> = {
  expense: ['amount', 'title'],
  income: ['amount', 'title'],
  khata: ['personName', 'amount', 'khataType'],
  groupExpense: ['groupId', 'amount', 'title'],
  task: ['title'],
  bill: ['title', 'amount', 'dueDate'],
  subscription: ['title', 'amount'],
  dealSearch: ['query'],
  question: [],
  unknown: [],
};

export function computeMissing(intent: VoiceIntent, slots: VoiceIntentSlots): string[] {
  return REQUIRED[intent].filter((k) => slots[k] === undefined || slots[k] === '');
}

// ── Follow-up answers ─────────────────────────────────────────────────────────

/** Reads `text` as the answer to the one field the app asked for. */
export function fillAskedSlot(
  askedFor: string,
  text: string,
  intent: VoiceIntent,
  today: string,
  groups: VoiceGroupRef[],
): VoiceIntentSlots {
  const s: VoiceIntentSlots = {};
  switch (askedFor) {
    case 'amount':
      s.amount = parseAmount(text);
      break;
    case 'title': {
      const t = intent === 'task' ? ruleBasedTaskParse(text, today).title : cleanTitle(text);
      s.title = t || str(cap(text));
      break;
    }
    case 'personName':
      s.personName = parsePersonName(text) ?? str(cap(text));
      break;
    case 'query':
      s.query = cleanDealQuery(text);
      break;
    case 'groupId': {
      const g = matchGroup(text, groups);
      if (g) {
        s.groupId = g.id;
        s.groupName = g.name;
      }
      break;
    }
    case 'khataType':
      s.khataType = parseKhataType(text);
      break;
    case 'dueDate':
      s.dueDate = futureDate(text, today) ?? (/\b(today|aaj)\b/i.test(text) ? today : undefined);
      break;
    case 'date':
      s.date = pastDate(text, today);
      break;
    case 'nextBillingDate':
      s.nextBillingDate = futureDate(text, today);
      break;
    case 'dueTime':
      s.dueTime = extractTime(text).time;
      break;
    default:
      break;
  }
  return stripUndefined(s);
}

/**
 * Merges a follow-up answer into the earlier turn. Returns null when the new text is clearly
 * a fresh command of its own (an action word plus an amount), so the caller parses it anew.
 */
export function mergeFollowUp(
  previous: { intent: VoiceIntent; slots: VoiceIntentSlots; askedFor?: string },
  text: string,
  today: string,
  groups: VoiceGroupRef[],
): { intent: VoiceIntent; slots: VoiceIntentSlots } | null {
  const answersAmount = previous.askedFor === 'amount';
  if (!answersAmount && hasOwnCommand(text) && parseAmount(text) !== undefined) return null;
  const slots: VoiceIntentSlots = { ...previous.slots };
  if (previous.askedFor)
    Object.assign(slots, fillAskedSlot(previous.askedFor, text, previous.intent, today, groups));
  // The same answer often carries another missing field too ("petrol 500").
  const extra = ruleSlots(previous.intent, text, today, groups);
  for (const k of computeMissing(previous.intent, slots) as (keyof VoiceIntentSlots)[]) {
    if (k === 'title' && previous.askedFor !== 'title') continue; // don't turn "500" into a title
    if (extra[k] !== undefined) (slots as Record<string, unknown>)[k] = extra[k];
  }
  return { intent: previous.intent, slots };
}

/** One-word items the rules always categorise correctly. */
const QUICK_ITEMS = new Set(
  (
    'petrol diesel fuel cng groceries grocery vegetables milk rent tea chai coffee food lunch ' +
    'dinner breakfast snacks swiggy zomato pizza medicine medicines doctor uber ola rapido cab ' +
    'taxi auto train flight movie'
  ).split(' '),
);
/** Words after "gave"/"took" that aren't a person ("gave tip 50"). */
const NOT_A_PERSON = new Set(
  (
    'him her them it us you someone everyone tip tips donation gift advance loan deposit back ' +
    'away only another about around extra total exactly rent bank salary'
  ).split(' '),
);
const MONEY = String.raw`(?:₹|rs\.?)?\s*\d[\d,]*(?:\.\d+)?\s*k?(?:\s*(?:rs|rupees?))?`;
const PERSON = String.raw`([a-z]{2,20})(?:\s+(?:bhai|ben))?`;
const END = String.raw`(?:\s+(?:today|yesterday))?\s*[.!]?$`;
const QUICK_EXPENSE = new RegExp(
  String.raw`^(?:i\s+)?(?:spent|paid)\s+${MONEY}\s+(?:on|for)\s+([a-z]+)${END}`,
  'i',
);
const QUICK_KHATA = [
  new RegExp(String.raw`^(?:i\s+)?(?:gave|lent)\s+${PERSON}\s+${MONEY}${END}`, 'i'),
  new RegExp(String.raw`^(?:i\s+)?(?:gave|lent)\s+${MONEY}\s+to\s+${PERSON}${END}`, 'i'),
  new RegExp(String.raw`^(?:i\s+)?(?:took|borrowed)\s+${MONEY}\s+from\s+${PERSON}${END}`, 'i'),
];

/**
 * Sentences so plain that the rules can't misread them ("Spent 250 on petrol", "Gave Rahul
 * 2000"), answered without waiting for the model. Deliberately narrow: anything else is null.
 */
export function quickVoiceIntent(
  text: string,
  today: string,
  groups: VoiceGroupRef[] = [],
): VoiceIntentResult | null {
  const t = text.trim();
  if (matchGroup(t, groups)) return null;
  const item = t.match(QUICK_EXPENSE)?.[1].toLowerCase();
  const person = QUICK_KHATA.map((re) => t.match(re)?.[1].toLowerCase()).find(Boolean);
  const isExpense = !!item && QUICK_ITEMS.has(item);
  const isKhata = !!person && !NAME_STOP.has(person) && !NOT_A_PERSON.has(person);
  if (!isExpense && !isKhata) return null;
  const result = ruleBasedVoiceIntent(t, today, groups);
  const expected: VoiceIntent = isExpense ? 'expense' : 'khata';
  return result.intent === expected && result.missing.length === 0 ? result : null;
}

/** Rule-only understanding of a fresh sentence. */
export function ruleBasedVoiceIntent(
  text: string,
  today: string,
  groups: VoiceGroupRef[] = [],
): VoiceIntentResult {
  const intent = classifyIntent(text, groups);
  const slots = applyDefaults(intent, ruleSlots(intent, text, today, groups), today);
  return { transcript: text.trim(), intent, slots, missing: computeMissing(intent, slots) };
}
