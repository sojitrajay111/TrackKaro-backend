import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CATEGORY_NAMES, CategoryName } from '@/common/constants/categories';
import { formatINR } from '@/common/money/money.util';
import { SubscriptionsService } from '@/modules/subscriptions/subscriptions.service';
import { TransactionsService } from '@/modules/transactions/transactions.service';
import { SmartParseResult } from '../types';
import { RuleBasedAssistantService } from './rule-based-assistant.service';
import { localDateKey } from '@/common/date/local-date.util';
import { OUTBOUND_MEDIA_TIMEOUT_MS, OUTBOUND_TIMEOUT_MS } from '@/common/http/timeouts';

const TOP_CATEGORY_COUNT = 4;
/** How long one model may stay silent before a second one is asked as well. */
const GEMINI_BACKUP_AFTER_MS = 2_500;

@Injectable()
export class GeminiOrchestratorService {
  private readonly logger = new Logger(GeminiOrchestratorService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly transactionsService: TransactionsService,
    private readonly subscriptionsService: SubscriptionsService,
    private readonly ruleBasedService: RuleBasedAssistantService,
  ) {}

  /**
   * Orchestrates LLM reply by trying OpenAI if configured, then Gemini.
   */
  async generateModelReply(userId: string, userText: string): Promise<string | null> {
    const openaiKey = this.configService.get<string>('openaiApiKey') || process.env.OPENAI_API_KEY;
    const geminiKey = this.configService.get<string>('geminiApiKey') || process.env.GEMINI_API_KEY;

    if (openaiKey) {
      try {
        const openaiReply = await this.callOpenAIAssistant(userId, userText, openaiKey);
        if (openaiReply) {
          return openaiReply;
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`OpenAI Assistant call failed, falling back to Gemini: ${message}`);
      }
    }

    if (geminiKey) {
      try {
        const geminiReply = await this.callGeminiAssistant(userId, userText, geminiKey);
        if (geminiReply) {
          return geminiReply;
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Gemini API call failed, falling back to rule-based reply: ${message}`);
      }
    }

    return null;
  }

  /**
   * Calls OpenAI GPT-4o-mini with live user financial context.
   */
  async callOpenAIAssistant(
    userId: string,
    userText: string,
    apiKey: string,
  ): Promise<string | null> {
    const systemPrompt = await this.buildFinancialSystemPrompt(userId);

    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userText },
        ],
        temperature: 0.7,
        max_tokens: 1024,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`OpenAI HTTP ${res.status}: ${errBody}`);
    }

    const data = await res.json();
    const candidateText = data?.choices?.[0]?.message?.content;
    return candidateText?.trim() || null;
  }

  /**
   * Calls Google Gemini Flash model with live user financial context.
   */
  async callGeminiAssistant(
    userId: string,
    userText: string,
    apiKey: string,
  ): Promise<string | null> {
    const systemPrompt = await this.buildFinancialSystemPrompt(userId);

    return this.raceGemini(
      ['gemini-2.5-flash', 'gemini-3.5-flash-lite'],
      {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userText }] }],
      },
      { temperature: 0.7, maxOutputTokens: 1024 },
      apiKey,
      (reply) => reply.trim() || null,
    );
  }

  /**
   * Asks the first model; if it fails, or hasn't answered after GEMINI_BACKUP_AFTER_MS, asks the
   * next one too and takes the first usable answer. Someone is waiting, so the whole thing stops
   * at OUTBOUND_TIMEOUT_MS and returns null. Thinking is off: these tasks don't need it.
   */
  private async raceGemini<T>(
    models: string[],
    body: Record<string, unknown>,
    generationConfig: Record<string, unknown>,
    apiKey: string,
    read: (text: string) => T | null,
  ): Promise<T | null> {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(OUTBOUND_TIMEOUT_MS)]);

    const ask = async (model: string): Promise<T | null> => {
      try {
        const thinkingConfig = model.startsWith('gemini-2.5')
          ? { thinkingBudget: 0 }
          : { thinkingLevel: 'minimal' };
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
          {
            signal,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...body,
              generationConfig: { ...generationConfig, thinkingConfig },
            }),
          },
        );
        if (!res.ok) {
          this.logger.warn(`Gemini (${model}) HTTP ${res.status}`);
          return null;
        }
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        return typeof text === 'string' ? read(text) : null;
      } catch (err: unknown) {
        // Losing the race aborts the slower call; that isn't a failure.
        if (!controller.signal.aborted)
          this.logger.warn(`Gemini (${model}) ${err instanceof Error ? err.name : 'error'}`);
        return null;
      }
    };

    return new Promise<T | null>((resolve) => {
      let next = 0;
      let running = 0;
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (value: T | null) => {
        done = true;
        clearTimeout(timer);
        controller.abort();
        resolve(value);
      };
      const start = () => {
        clearTimeout(timer);
        const model = models[next++];
        running++;
        if (next < models.length) timer = setTimeout(start, GEMINI_BACKUP_AFTER_MS);
        void ask(model).then((value) => {
          if (done) return;
          running--;
          if (value !== null) finish(value);
          else if (next < models.length && !signal.aborted) start();
          else if (running === 0) finish(null);
        });
      };
      start();
    });
  }

  /** `raceGemini` for prompts that answer with a JSON object. */
  private quickGeminiJson(prompt: string, apiKey: string): Promise<Record<string, unknown> | null> {
    return this.raceGemini(
      ['gemini-3.5-flash-lite', 'gemini-2.5-flash'],
      { contents: [{ parts: [{ text: prompt }] }] },
      { temperature: 0.1, responseMimeType: 'application/json' },
      apiKey,
      (reply) => {
        const parsed: unknown = JSON.parse(reply);
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      },
    );
  }

  /**
   * Calls Gemini to parse Indian colloquial voice transcripts.
   */
  async callGeminiSmartParse(
    text: string,
    mode: 'expense' | 'khata',
    apiKey: string,
  ): Promise<SmartParseResult | null> {
    const todayIso = localDateKey();
    const prompt =
      mode === 'expense'
        ? `You are an AI financial expense assistant. Today is ${todayIso}. Parse this Indian voice/text transcript (Gujarati, Hindi, Hinglish, or English): "${text}".
Return strict JSON with:
{
  "transcript": "${text}",
  "amount": positive number,
  "merchant": "Vendor, app, or item name (e.g. Zepto, Swiggy, Fuel, Amazon)",
  "category": "Food" | "Shopping" | "Bills" | "Entertainment" | "Travel" | "Health" | "Groceries" | "Fuel" | "Subscriptions" | "Rent" | "EMI" | "Other",
  "date": "YYYY-MM-DD" (calculate relative dates or explicit dates like "1 સપ્ટેમ્બરે", "2nd aug", "yesterday", "kal". If NO date was mentioned by the user, you MUST return "${todayIso}"),
  "type": "expense" | "income"
}
RULES:
- If groceries, grocery, kirana, sabzi, vegetables, milk, doodh, ration are mentioned, category MUST be "Groceries" (even if ordered from Swiggy or Amazon).
- If petrol, diesel, fuel, CNG, category is "Fuel".
- If restaurant, lunch, dinner, cafe, chai, category is "Food".`
        : `You are an AI Khata (Udhar / Lending) ledger assistant. Today is ${todayIso}. Parse this Indian colloquial transcript (Gujarati, Hindi, Hinglish, or English): "${text}".
Return strict JSON with:
{
  "transcript": "${text}",
  "amount": positive number,
  "personName": "Name of contact/person (e.g. Ramesh bhai, Priya, Suresh)",
  "type": "gave" (if money paid / lent / given) or "took" (if money taken / borrowed / received),
  "notes": "Purpose or item reason (e.g. doodh, lunch, shopping)",
  "date": "YYYY-MM-DD" (calculate relative dates. If NO date was mentioned by the user, you MUST return "${todayIso}")
}`;

    const candidateModels = ['gemini-3.6-flash', 'gemini-2.5-flash'];
    for (const model of candidateModels) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const res = await fetch(url, {
          signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: 'application/json',
            },
          }),
        });

        if (!res.ok) {
          continue;
        }

        const data = await res.json();
        const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawJson) continue;

        const parsed = JSON.parse(rawJson);
        const date =
          parsed.date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : todayIso;

        if (mode === 'expense') {
          let cat: CategoryName = 'Other';
          if (CATEGORY_NAMES.includes(parsed.category)) {
            cat = parsed.category as CategoryName;
          }
          return {
            transcript: parsed.transcript || text,
            amount: Math.abs(Number(parsed.amount)) || 0,
            title: String(parsed.merchant || 'Expense').trim(),
            category: cat,
            type: parsed.type === 'income' ? 'income' : 'expense',
            date,
          };
        } else {
          return {
            transcript: parsed.transcript || text,
            amount: Math.abs(Number(parsed.amount)) || 0,
            title: String(parsed.personName || 'Contact').trim(),
            personName: String(parsed.personName || 'Contact').trim(),
            category: 'Other',
            type: parsed.type === 'took' ? 'took' : 'gave',
            notes: parsed.notes ? String(parsed.notes).trim() : undefined,
            date,
          };
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  private async buildFinancialSystemPrompt(userId: string): Promise<string> {
    const snapshot = await this.ruleBasedService.getFinancialSnapshot(userId);

    const { items } = await this.transactionsService.findAll(userId, {
      type: 'expense',
      page: 1,
      limit: 100,
    });

    const byCategory = new Map<string, number>();
    for (const tx of items) {
      byCategory.set(tx.category, (byCategory.get(tx.category) ?? 0) + tx.amount);
    }
    const topCategories = [...byCategory.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP_CATEGORY_COUNT)
      .map(([cat, amt]) => `${cat}: ${formatINR(amt)}`)
      .join(', ');

    const subs = await this.subscriptionsService.findAll(userId);

    return `You are Tracker, the AI assistant inside the TrackKaro app: a warm, intelligent personal financial Action Assistant for users in India. Your name is Tracker; if asked who you are, say so.
Current user real-time financial snapshot:
- Current balance: ${snapshot.hasIncome ? formatINR(snapshot.currentBalance) : 'unknown (the user logs expenses only, no income recorded; do not call it ₹0)'}
- Usual monthly spending (last 3 months): ${snapshot.averageMonthlySpend > 0 ? formatINR(snapshot.averageMonthlySpend) : 'not enough history'}
- Upcoming pending bills: ${formatINR(snapshot.upcomingBills)} (${snapshot.pendingReminders.length} bills pending)
- Total monthly budget: ${formatINR(snapshot.totalBudget)}
- Budget remaining: ${formatINR(snapshot.budgetRemaining)}
- Safe discretionary spending limit: ${formatINR(snapshot.safeSpendingLimit)}
- Total spent this month: ${formatINR(snapshot.totalSpentThisMonth)}
- Top spending categories: ${topCategories || 'None recorded yet'}
- Active subscriptions: ${subs.length}

Guidelines:
1. Always use Indian Rupee (₹) and Indian currency conventions.
2. If the user has ₹0 recorded expenses or ₹0 balance, explicitly state that no transactions are recorded yet and politely guide them to log their income or expenses using the '+' button. Never output broken bullet lists or empty summaries.
3. When the user asks if they can afford an item (e.g. "Can I afford a ₹20,000 phone?"), analyze their safe spending limit (${formatINR(snapshot.safeSpendingLimit)}) vs the requested price.
4. Keep replies structured, concise, friendly, and complete with clear bullet points.
5. If asked about external shopping deals, product discounts, or live market prices, guide the user to check Amazon/Flipkart/Google or explore the Deals tab, and remind them of TrackKaro's personal finance capabilities.`;
  }
  /** Gemini models tried in order for speech to text. */
  private static readonly JSON_MODELS = ['gemini-3.6-flash', 'gemini-2.5-flash'];

  /** Sends `parts` to Gemini and returns the parsed JSON reply, or null if every model fails. */
  private async geminiJson(
    parts: unknown[],
    apiKey: string,
  ): Promise<Record<string, unknown> | null> {
    for (const model of GeminiOrchestratorService.JSON_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const res = await fetch(url, {
          signal: AbortSignal.timeout(OUTBOUND_MEDIA_TIMEOUT_MS),
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
          }),
        });
        if (!res.ok) continue;
        const data = await res.json();
        const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawJson) continue;
        const parsed = JSON.parse(rawJson);
        if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
      } catch {
        continue;
      }
    }
    return null;
  }

  /**
   * Understands a reminder / to-do sentence in English, Hindi, Gujarati or a mix. The reply is
   * untrusted: AssistantService validates every field (task-parser.ts#mergeAiTask).
   */
  async callGeminiTaskParse(
    text: string,
    today: string,
    apiKey: string,
  ): Promise<Record<string, unknown> | null> {
    const weekday = new Date(`${today}T00:00:00Z`).toLocaleDateString('en-US', {
      weekday: 'long',
      timeZone: 'UTC',
    });
    const prompt = `You turn a spoken or typed reminder into a to-do task for an Indian personal-finance app.
Today is ${weekday}, ${today} (the user's local date). The sentence may be English, Hindi, Gujarati, Hinglish or a mix, and may contain speech-to-text mistakes.
Sentence: ${JSON.stringify(text)}

Return strict JSON:
{
  "title": short task title in the user's language, starting with a verb, WITHOUT the command words ("remind me", "set reminder", "add task") and WITHOUT the date/time. Fix obvious speech-to-text mistakes. Example: "set reminder for tomorrow 4 55 PM for pay bill of pizza" -> "Pay pizza bill",
  "date": "YYYY-MM-DD" (resolve tomorrow/kal/parso/weekdays/explicit dates against today; "kal" means tomorrow for a reminder; no date mentioned -> ${today}),
  "time": "HH:mm" 24-hour, or null if no time was said. Read "4 55 PM", "4.55 pm", "455 pm" as 16:55; "shaam 5 baje" as 17:00; "subah 9 baje" as 09:00,
  "priority": "low" | "medium" | "high" (high only if urgent/important/jaruri is said; otherwise "medium"),
  "amount": number of rupees mentioned (e.g. "send 1000 to Amiras" -> 1000), or null
}`;
    return this.quickGeminiJson(prompt, apiKey);
  }

  /**
   * The single voice page: works out what one sentence is about and pulls out its fields.
   * The reply is untrusted: AssistantService validates it (voice-intent-parser.ts#sanitizeSlots).
   */
  async callGeminiVoiceIntent(
    text: string,
    today: string,
    groupNames: string[],
    apiKey: string,
    previous?: { intent: string; slots: Record<string, unknown>; askedFor?: string },
  ): Promise<Record<string, unknown> | null> {
    const weekday = new Date(`${today}T00:00:00Z`).toLocaleDateString('en-US', {
      weekday: 'long',
      timeZone: 'UTC',
    });
    const followUp = previous
      ? `\nThis is a follow-up. Earlier the app understood intent "${previous.intent}" with fields ${JSON.stringify(previous.slots)} and asked the user for "${previous.askedFor ?? 'more details'}". Treat the sentence as that answer and return the merged result, unless it is clearly a brand-new command.`
      : '';
    const prompt = `You are Tracker, the voice assistant of TrackKaro, an Indian personal-finance app. Today is ${weekday}, ${today} (the user's local date).
The sentence may be English, Hindi, Gujarati, Hinglish or a mix, and may contain speech-to-text mistakes.
The user's groups (for split expenses): ${groupNames.length ? groupNames.map((n) => JSON.stringify(n)).join(', ') : 'none'}.
Sentence: ${JSON.stringify(text)}${followUp}

Pick ONE intent:
- "dealSearch": find / search / show / price of a product ("find iphone 17 in black" -> query "iphone 17 black")
- "task": remind me / to-do / call someone at a time
- "bill": a bill or EMI with a due date ("electricity bill 1600 due on 15th")
- "subscription": a recurring service (Netflix, Spotify, gym, "every month", "monthly")
- "khata": money lent to or borrowed from a person (gave/lent/took/borrowed, diya/liya, aapya/lidha)
- "groupExpense": an expense split in one of the user's groups ("split", "in <group>")
- "income": salary, received, credited
- "expense": spent / paid / bought something
- "question": asking about their own money ("how much did I spend on food", "can I afford ...")
- "unknown": none of these

Return strict JSON:
{
  "intent": one of the above,
  "slots": {
    "amount": rupees as a number or null,
    "title": short name (merchant/item for expense or income, what the group expense was for, task title starting with a verb without the date/time, bill name like "Electricity bill", subscription service name) or null,
    "category": "Food"|"Shopping"|"Travel"|"Bills"|"Entertainment"|"Health"|"Education"|"Rent"|"EMI"|"Fuel"|"Groceries"|"Subscriptions"|"Other" or null,
    "date": "YYYY-MM-DD" when the expense/income/khata/group expense happened ("kal" usually means yesterday here) or null,
    "paymentMethod": "UPI"|"Credit Card"|"Debit Card"|"Cash"|"Net Banking" or null,
    "personName": khata person's name or null,
    "khataType": "gave" (user lent/paid them) | "took" (user borrowed/received) or null,
    "notes": extra detail or null,
    "groupName": exactly one of the user's group names above, or null,
    "dueDate": "YYYY-MM-DD" for a task or bill (a bare day like "15th" means the next 15th) or null,
    "dueTime": "HH:mm" 24-hour task time or null,
    "priority": "low"|"medium"|"high" or null,
    "frequency": bill repeat "Monthly"|"Quarterly"|"Yearly"|"One-time" or null,
    "billingCycle": subscription "Monthly"|"Quarterly"|"Yearly" or null,
    "nextBillingDate": "YYYY-MM-DD" next subscription charge or null,
    "query": product search words for dealSearch or null
  }
}
Only fill fields the user actually said (or that follow directly from it). Never invent amounts or names.`;
    return this.quickGeminiJson(prompt, apiKey);
  }

  /** Speech to text for the app's voice input (audio recorded on the phone). */
  async callGeminiTranscribe(
    audioBase64: string,
    mimeType: string,
    apiKey: string,
  ): Promise<string | null> {
    const prompt = `Transcribe this short voice note exactly as spoken. It may be English, Hindi, Gujarati or a mix (Hinglish).
Keep each word in the script it was spoken in (Hindi in Devanagari, Gujarati in Gujarati, English in Latin).
Write numbers as digits and times like "4:55 PM". Do not add anything that was not said.
Return strict JSON: {"transcript": "..."} (empty string if nothing was said).`;
    const reply = await this.geminiJson(
      [{ text: prompt }, { inlineData: { mimeType, data: audioBase64 } }],
      apiKey,
    );
    const transcript = typeof reply?.transcript === 'string' ? reply.transcript.trim() : '';
    return transcript || null;
  }
}
