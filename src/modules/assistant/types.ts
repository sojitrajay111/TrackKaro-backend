import { CategoryName } from '@/common/constants/categories';

export type ChatActionType =
  | 'deal_recommendation'
  | 'reminder_set'
  | 'reminder_action'
  | 'expense_added'
  | 'savings_summary'
  | 'affordability_check'
  | 'subscription_action'
  | 'spending_summary';

/** Structured spending breakdown so the app can draw a card instead of markdown text. */
export interface SpendingSummaryPayload {
  /** English month name, e.g. "December" (kept for older app builds). */
  monthLabel: string;
  /** "YYYY-MM" in India time; the app formats it in the user's language. */
  month: string;
  totalSpent: number;
  transactionCount: number;
  /** Top categories by amount, biggest first. */
  categories: Array<{ category: string; amount: number; percent: number }>;
  /** Categories beyond the top list, and what they add up to (so the rows sum to the total). */
  otherCategoryCount: number;
  otherAmount: number;
}

/**
 * What an affordability answer was based on, from best to weakest data:
 * - balance: recorded income exists, so balance − bills and the budget both count
 * - budget:  no income recorded, but monthly budgets are set
 * - average: no income and no budgets; compared with the usual monthly spending
 * - none:    not enough data to answer
 */
export type AffordabilityBasis = 'balance' | 'budget' | 'average' | 'none';

export interface AffordabilityPayload {
  item: string;
  requestedAmount: number;
  basis: AffordabilityBasis;
  verdict: 'safe' | 'caution' | 'danger';
  verdictTitle: string;
  verdictSubtitle: string;
  metrics: {
    currentBalance: number;
    upcomingBills: number;
    budgetRemaining: number;
    safeSpendingLimit: number;
    monthlyBudget: number;
    spentThisMonth: number;
    averageMonthlySpend: number;
  };
  warning?: string;
  actionButton?: {
    label: string;
    action: 'search_deals' | 'view_bills' | 'view_budgets';
    params?: {
      query?: string;
      maxPrice?: number;
    };
  };
}

export interface ChatReply {
  id: string;
  sender: 'ai';
  text: string;
  timestamp: string;
  actionType?: ChatActionType;
  payload?: unknown;
}

export interface ScannedBillResult {
  merchant: string;
  amount: number;
  category: string;
  date: string;
}

export interface SmartParseResult {
  transcript: string;
  amount: number;
  title: string;
  category: CategoryName;
  type: 'expense' | 'income' | 'gave' | 'took';
  date: string;
  personName?: string;
  notes?: string;
  paymentMethod?: string;
  savedRecord?: unknown;
}

export interface FinancialSnapshot {
  /** False when the user only logs expenses: then currentBalance means nothing. */
  hasIncome: boolean;
  /** Sum of the user's own monthly budget limits (0 when none are set). */
  budgetLimitTotal: number;
  /** Average spend of the last 3 calendar months that have any expense (0 without history). */
  averageMonthlySpend: number;
  currentBalance: number;
  upcomingBills: number;
  totalBudget: number;
  budgetRemaining: number;
  safeSpendingLimit: number;
  totalSpentThisMonth: number;
  totalIncomeThisMonth: number;
  pendingReminders: Array<{
    id?: string;
    title: string;
    amount: number;
    dueDate: string;
    status: string;
  }>;
  budgets: Array<{ id?: string; category: string; limit: number }>;
}

export const VOICE_INTENTS = [
  'expense',
  'income',
  'khata',
  'groupExpense',
  'task',
  'bill',
  'subscription',
  'dealSearch',
  'question',
  'unknown',
] as const;
export type VoiceIntent = (typeof VOICE_INTENTS)[number];

export const VOICE_PAYMENT_METHODS = [
  'UPI',
  'Credit Card',
  'Debit Card',
  'Cash',
  'Net Banking',
] as const;
export const VOICE_BILL_FREQUENCIES = ['Monthly', 'Quarterly', 'Yearly', 'One-time'] as const;
export const VOICE_BILLING_CYCLES = ['Monthly', 'Quarterly', 'Yearly'] as const;

/** Everything the single voice page can understand from one sentence (all optional). */
export interface VoiceIntentSlots {
  /** Rupees, > 0 and ≤ ₹10 crore. */
  amount?: number;
  /** Expense/income merchant or item, group expense title, task title, bill title, subscription name. */
  title?: string;
  category?: CategoryName;
  /** YYYY-MM-DD (expense / income / khata / groupExpense). */
  date?: string;
  paymentMethod?: (typeof VOICE_PAYMENT_METHODS)[number];
  personName?: string;
  /** gave = I lent / paid them; took = I borrowed / received from them. */
  khataType?: 'gave' | 'took';
  notes?: string;
  /** Always one of the caller's own groups (owner or linked member). */
  groupId?: string;
  groupName?: string;
  /** Task / bill due date, YYYY-MM-DD. */
  dueDate?: string;
  /** Task time, 24-hour HH:mm. */
  dueTime?: string;
  priority?: 'low' | 'medium' | 'high';
  frequency?: (typeof VOICE_BILL_FREQUENCIES)[number];
  billingCycle?: (typeof VOICE_BILLING_CYCLES)[number];
  nextBillingDate?: string;
  /** Deal search query with attributes, e.g. "iphone 17 black". */
  query?: string;
}

/** `POST /assistant/voice-intent`: understands a sentence, never saves anything. */
export interface VoiceIntentResult {
  transcript: string;
  intent: VoiceIntent;
  slots: VoiceIntentSlots;
  /** Required slots still missing, in the order the app should ask for them. */
  missing: string[];
  /** Only for intent 'question': a plain-text reply. */
  answer?: string;
}
