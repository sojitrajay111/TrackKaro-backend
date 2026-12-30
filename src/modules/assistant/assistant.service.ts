import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

import { formatINR } from '@/common/money/money.util';
import { GroupsService } from '@/modules/groups/groups.service';
import { KhataService } from '@/modules/khata/khata.service';
import { PublicTask, TasksService } from '@/modules/tasks/tasks.service';
import { TransactionsService } from '@/modules/transactions/transactions.service';
import {
  AffordabilityPayload,
  ChatActionType,
  ChatReply,
  FinancialSnapshot,
  ScannedBillResult,
  SmartParseResult,
  VoiceIntentResult,
  VoiceIntentSlots,
} from './types';
import { VoiceIntentDto } from './dto/voice-intent.dto';
import {
  VoiceGroupRef,
  applyDefaults,
  computeMissing,
  isVoiceIntent,
  mergeFollowUp,
  quickVoiceIntent,
  ruleBasedVoiceIntent,
  ruleSlots,
  sanitizeSlots,
} from './services/voice-intent-parser';
import { BillOcrService } from './services/bill-ocr.service';
import { GeminiOrchestratorService } from './services/gemini-orchestrator.service';
import { RuleBasedAssistantService } from './services/rule-based-assistant.service';
import {
  ParsedTask,
  isTaskIntent,
  isValidDateKey,
  localDateKey,
  mergeAiTask,
  ruleBasedTaskParse,
} from './services/task-parser';

export {
  AffordabilityPayload,
  ChatActionType,
  ChatReply,
  FinancialSnapshot,
  ScannedBillResult,
  SmartParseResult,
};

@Injectable()
export class AssistantService {
  private readonly logger = new Logger(AssistantService.name);

  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly khataService: KhataService,
    private readonly billOcrService: BillOcrService,
    private readonly ruleBasedService: RuleBasedAssistantService,
    private readonly geminiOrchestratorService: GeminiOrchestratorService,
    private readonly tasksService: TasksService,
    private readonly groupsService: GroupsService,
  ) {}

  /**
   * The single voice page: one sentence (or a follow-up answer) → intent + fields + what's
   * still missing. Never saves anything; the app shows a card and saves on the user's tap.
   * Gemini understands it when configured; the rules fill gaps and take over without it.
   */
  async understandVoice(userId: string, dto: VoiceIntentDto): Promise<VoiceIntentResult> {
    const text = dto.text.trim();
    const today = dto.today && isValidDateKey(dto.today) ? dto.today : localDateKey();
    const groups: VoiceGroupRef[] = await this.groupsService
      .findAll(userId)
      .then((list) => list.map((g) => ({ id: g.id, name: g.name })))
      .catch(() => []);

    let intent: VoiceIntentResult['intent'] | undefined;
    let slots: VoiceIntentSlots = {};

    // 1. A follow-up answer ("On what?" → "petrol") merges into the earlier turn.
    const previous = dto.previous
      ? {
          intent: dto.previous.intent,
          slots: sanitizeSlots(dto.previous.slots, groups),
          askedFor: dto.previous.askedFor,
        }
      : undefined;
    if (previous) {
      const merged = mergeFollowUp(previous, text, today, groups);
      if (merged) {
        intent = merged.intent;
        slots = merged.slots;
      }
    }

    // A plain sentence needs no model: answer at once.
    const quick = intent ? null : quickVoiceIntent(text, today, groups);
    if (quick) return quick;

    const geminiKey = process.env.GEMINI_API_KEY;
    const stillMissing = intent ? computeMissing(intent, applyDefaults(intent, slots, today)) : [];
    // 2. Gemini for fresh sentences, or when the rules couldn't read the follow-up answer.
    if (
      geminiKey &&
      (!intent || (previous?.askedFor && stillMissing.includes(previous.askedFor)))
    ) {
      try {
        const ai = await this.geminiOrchestratorService.callGeminiVoiceIntent(
          text,
          today,
          groups.map((g) => g.name),
          geminiKey,
          intent && previous
            ? { intent: previous.intent, slots: { ...slots }, askedFor: previous.askedFor }
            : undefined,
        );
        if (ai && isVoiceIntent(ai.intent)) {
          const aiSlots = sanitizeSlots(ai.slots, groups);
          if (intent && previous) {
            // Follow-up: keep the earlier intent; take only fields the model added.
            slots = {
              ...aiSlots,
              ...slots,
              ...pickDefined(aiSlots, computeMissing(intent, slots)),
            };
          } else {
            intent = ai.intent;
            // The rules fill anything the model left out.
            slots = { ...ruleSlots(intent, text, today, groups), ...aiSlots };
          }
        }
      } catch (err: unknown) {
        this.logger.warn(
          `Gemini voice intent failed, using rules: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 3. No model (or it failed): rules only.
    if (!intent) {
      const rules = ruleBasedVoiceIntent(text, today, groups);
      intent = rules.intent;
      slots = rules.slots;
    }

    slots = applyDefaults(intent, slots, today);
    const result: VoiceIntentResult = {
      transcript: text,
      intent,
      slots,
      missing: computeMissing(intent, slots),
    };
    if (intent === 'question') {
      try {
        const reply = await this.generateReply(userId, text, today);
        result.answer = reply.text;
      } catch (err: unknown) {
        this.logger.warn(
          `Voice question reply failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return result;
  }

  /**
   * Turns a reminder / to-do sentence into a task: Gemini understands it when configured, the
   * rule-based parser fills any field the model gets wrong or leaves out. `today` is the user's
   * local date (defaults to India time, never UTC).
   */
  async parseTask(
    userId: string,
    text: string,
    today?: string,
    autoSave = false,
  ): Promise<ParsedTask & { savedTask?: PublicTask }> {
    const day = today && isValidDateKey(today) ? today : localDateKey();
    const rules = ruleBasedTaskParse(text, day);
    let parsed: ParsedTask = rules;
    const geminiKey = process.env.GEMINI_API_KEY;
    if (geminiKey) {
      try {
        const ai = await this.geminiOrchestratorService.callGeminiTaskParse(text, day, geminiKey);
        if (ai) parsed = mergeAiTask(ai, rules, day);
      } catch (err: unknown) {
        this.logger.warn(
          `Gemini task parse failed, using rules: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!autoSave || !userId) return parsed;
    const savedTask = await this.tasksService.create(userId, {
      title: parsed.title,
      dueDate: parsed.dueDate,
      dueTime: parsed.dueTime,
      priority: parsed.priority,
      notes: parsed.transcript !== parsed.title ? `From: "${parsed.transcript}"` : undefined,
    });
    return { ...parsed, savedTask };
  }

  /** Speech to text for the app's voice input. */
  async transcribe(audioBase64: string, mimeType = 'audio/mp4'): Promise<{ transcript: string }> {
    const geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey)
      throw new ServiceUnavailableException('Voice input is not configured on this server');
    const clean = audioBase64.includes(',') ? audioBase64.split(',')[1] : audioBase64;
    const transcript = await this.geminiOrchestratorService.callGeminiTranscribe(
      clean,
      mimeType,
      geminiKey,
    );
    if (transcript === null) {
      // Model reachable but heard nothing, or every model failed: let the client say so.
      return { transcript: '' };
    }
    return { transcript };
  }

  /** Chat: "remind me tomorrow 4:55 pm to pay the pizza bill" → creates the task and confirms. */
  private async replyCreateTask(userId: string, text: string, today?: string): Promise<ChatReply> {
    const result = await this.parseTask(userId, text, today, true);
    const task = result.savedTask;
    const day = today && isValidDateKey(today) ? today : localDateKey();
    const when = new Date(`${result.dueDate}T00:00:00Z`);
    const dayLabel =
      result.dueDate === day
        ? 'today'
        : result.dueDate ===
            new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
          ? 'tomorrow'
          : when.toLocaleDateString('en-IN', {
              weekday: 'short',
              day: 'numeric',
              month: 'short',
              timeZone: 'UTC',
            });
    const time = result.dueTime ? ` at ${formatTime12h(result.dueTime)}` : '';
    const amount = result.amount ? ` (${formatINR(result.amount)})` : '';
    return {
      id: 'chat-' + Date.now(),
      sender: 'ai',
      text:
        `✅ Added to your tasks: **${result.title}**${amount} — ${dayLabel}${time}.

` +
        (result.dueTime
          ? "I'll send a reminder to your phone at that time. You can edit it in Tasks."
          : 'No time was given, so it shows on that day in your Tasks and calendar. Add a time to get a reminder.'),
      timestamp: new Date().toISOString(),
      actionType: 'reminder_set',
      payload: {
        task,
        parsed: {
          title: result.title,
          dueDate: result.dueDate,
          dueTime: result.dueTime,
          amount: result.amount,
        },
      },
    };
  }

  /**
   * Generates an assistant reply.
   * Dispatches direct intent checks (affordability, price queries, safe limits, reminders, etc.)
   * or orchestrates LLM completion via OpenAI/Gemini with rule-based fallback.
   */
  async generateReply(userId: string, userText: string, today?: string): Promise<ChatReply> {
    // 0. "Remind me… / set a reminder… / add task…" creates a task (before the bill-list reply
    //    below, which used to swallow every message containing "remind").
    if (isTaskIntent(userText)) {
      try {
        return await this.replyCreateTask(userId, userText, today);
      } catch (err: unknown) {
        this.logger.warn(
          `Creating a task from chat failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 1. Action AI: Direct Affordability Check (e.g. "Can I afford a ₹20,000 phone this month?")
    const affordQuery = this.ruleBasedService.extractAffordabilityQuery(userText);
    if (affordQuery) {
      const affordReply = await this.ruleBasedService.replyAffordability(
        userId,
        affordQuery.amount,
        affordQuery.item,
      );
      return {
        id: 'chat-' + Date.now(),
        sender: 'ai',
        text: affordReply.text,
        timestamp: new Date().toISOString(),
        actionType: affordReply.actionType,
        payload: affordReply.payload,
      };
    }

    const lower = userText.toLowerCase();

    // 2. Shopping / Deals / Market Price Lookup Boundary:
    const isShoppingOrPriceQuery =
      lower.includes('deal') ||
      lower.includes('discount') ||
      lower.includes('coupon') ||
      lower.includes('offer') ||
      lower.includes('price') ||
      lower.includes('cost') ||
      lower.includes('rate') ||
      lower.includes('how much') ||
      lower.includes('best price') ||
      lower.includes('cheapest') ||
      lower.includes('samsung') ||
      lower.includes('iphone') ||
      lower.includes('macbook') ||
      lower.includes('laptop');

    if (isShoppingOrPriceQuery && !lower.includes('afford') && !lower.includes('spend')) {
      const guideText = await this.ruleBasedService.replyPriceLookupGuide(userId);
      return {
        id: 'chat-' + Date.now(),
        sender: 'ai',
        text: guideText,
        timestamp: new Date().toISOString(),
      };
    }

    // 3. Action AI: Safe Discretionary Spending Limit
    const isSafeSpendQuery =
      lower.includes('safely spend') ||
      lower.includes('safe to spend') ||
      lower.includes('safe spend') ||
      lower.includes('how much can i spend') ||
      lower.includes('spending limit') ||
      lower.includes('how much money can i spend');

    if (isSafeSpendQuery) {
      const safeSpendReply = await this.ruleBasedService.replySafeSpend(userId);
      return {
        id: 'chat-' + Date.now(),
        sender: 'ai',
        text: safeSpendReply,
        timestamp: new Date().toISOString(),
      };
    }

    // 4. Action AI: Spending Breakdown / Expense Analysis
    const isSpendingAnalysisQuery =
      lower.includes('analyze my spending') ||
      lower.includes('spending breakdown') ||
      lower.includes('show my spending') ||
      lower.includes('my spending this month') ||
      lower.includes('expenses this month') ||
      lower.includes('spending this month') ||
      lower.includes('expense report') ||
      lower.includes('how much did i spend');

    if (isSpendingAnalysisQuery) {
      const spending = await this.ruleBasedService.buildSpendingSummary(userId);
      return {
        id: 'chat-' + Date.now(),
        sender: 'ai',
        text: spending.text,
        timestamp: new Date().toISOString(),
        ...(spending.payload
          ? { actionType: 'spending_summary' as const, payload: spending.payload }
          : {}),
      };
    }

    // 5. Action AI: Bill Reminders & Dues
    const isReminderQuery =
      lower.includes('remind') ||
      lower.includes('bill due') ||
      lower.includes('pending bill') ||
      lower.includes('upcoming bill') ||
      lower.includes('bill reminder');

    if (isReminderQuery) {
      const reminderReply = await this.ruleBasedService.replyReminder(userId);
      if (reminderReply && reminderReply.actionType) {
        return {
          id: 'chat-' + Date.now(),
          sender: 'ai',
          text: reminderReply.text,
          timestamp: new Date().toISOString(),
          actionType: reminderReply.actionType,
          payload: reminderReply.payload,
        };
      }
    }

    // 6. Action AI: Subscription Audit
    const isSubscriptionQuery =
      lower.includes('subscription') ||
      lower.includes('duplicate sub') ||
      lower.includes('unused sub');

    if (isSubscriptionQuery) {
      const subReply = await this.ruleBasedService.replySubscriptions(userId);
      if (subReply && subReply.actionType) {
        return {
          id: 'chat-' + Date.now(),
          sender: 'ai',
          text: subReply.text,
          timestamp: new Date().toISOString(),
          actionType: subReply.actionType,
          payload: subReply.payload,
        };
      }
    }

    // 7. Orchestrate LLM reply with live financial prompt
    const modelReply = await this.geminiOrchestratorService.generateModelReply(userId, userText);
    if (modelReply) {
      return {
        id: 'chat-' + Date.now(),
        sender: 'ai',
        text: modelReply,
        timestamp: new Date().toISOString(),
      };
    }

    // 8. Deterministic rule-based fallback
    return this.ruleBasedService.generateRuleBasedReply(userId, userText);
  }

  /**
   * Scans a receipt/bill image using Gemini 1.5 Flash Vision.
   */
  async scanBill(imageBase64: string, mimeType = 'image/jpeg'): Promise<ScannedBillResult> {
    return this.billOcrService.scanBill(imageBase64, mimeType);
  }

  /**
   * Processes voice/text input with AI, structuring it into an expense or khata entry.
   * If autoSave is true, it automatically persists the record in the database and returns it.
   */
  async parseAndProcessVoice(
    userId: string,
    text: string,
    mode: 'expense' | 'khata' = 'expense',
    autoSave = false,
  ): Promise<SmartParseResult> {
    let parsed: SmartParseResult | null = null;
    const geminiKey = process.env.GEMINI_API_KEY;

    if (geminiKey) {
      try {
        parsed = await this.geminiOrchestratorService.callGeminiSmartParse(text, mode, geminiKey);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Gemini smart parse failed, falling back to local heuristic: ${message}`);
      }
    }

    if (!parsed) {
      parsed = this.ruleBasedService.fallbackLocalParse(text, mode);
    }

    if (autoSave && userId && parsed.amount > 0) {
      try {
        if (mode === 'expense') {
          const created = await this.transactionsService.create(userId, {
            title: parsed.title,
            merchant: parsed.title,
            amount: parsed.amount,
            type: parsed.type === 'income' ? 'income' : 'expense',
            category: parsed.category,
            date: parsed.date,
            paymentMethod: 'UPI',
            notes: parsed.notes || 'TrackKaro AI Voice Log',
          });
          parsed.savedRecord = created;
        } else {
          const createdKhata = await this.khataService.create(userId, {
            personName: parsed.personName || parsed.title || 'Contact',
            amount: parsed.amount,
            type: parsed.type === 'took' ? 'took' : 'gave',
            date: parsed.date,
            notes: parsed.notes || undefined,
          });
          parsed.savedRecord = createdKhata;
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`Failed to auto-save parsed transaction: ${message}`);
      }
    }

    return parsed;
  }
}

/** "16:55" → "4:55 PM" for chat replies. */
function formatTime12h(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** The listed keys of `slots` that have a value. */
function pickDefined(slots: VoiceIntentSlots, keys: string[]): VoiceIntentSlots {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = (slots as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = v;
  }
  return out as VoiceIntentSlots;
}
