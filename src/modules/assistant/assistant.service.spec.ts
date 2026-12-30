import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';

import { AssistantService } from './assistant.service';
import { BillOcrService } from './services/bill-ocr.service';
import { GeminiOrchestratorService } from './services/gemini-orchestrator.service';
import { RuleBasedAssistantService } from './services/rule-based-assistant.service';
import { TransactionsService } from '@/modules/transactions/transactions.service';
import { KhataService } from '@/modules/khata/khata.service';
import { DealsService } from '@/modules/deals/deals.service';
import { RemindersService } from '@/modules/reminders/reminders.service';
import { SubscriptionsService } from '@/modules/subscriptions/subscriptions.service';
import { SavingsService } from '@/modules/savings/savings.service';
import { BudgetsService } from '@/modules/budgets/budgets.service';
import { TasksService } from '@/modules/tasks/tasks.service';
import { GroupsService } from '@/modules/groups/groups.service';

describe('Assistant Modular Services', () => {
  let assistantService: AssistantService;
  let billOcrService: BillOcrService;
  let ruleBasedService: RuleBasedAssistantService;
  let geminiOrchestratorService: GeminiOrchestratorService;

  const mockConfigService = {
    get: jest.fn((key: string) => {
      if (key === 'geminiApiKey') return undefined;
      if (key === 'openaiApiKey') return undefined;
      return undefined;
    }),
  };

  const mockTransactionsService = {
    findAll: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    categoryTotals: jest.fn().mockResolvedValue([]),
    typeTotals: jest.fn().mockResolvedValue({ income: 0, expense: 0 }),
    create: jest.fn().mockResolvedValue({ id: 'tx-1' }),
  };

  const mockTasksService = {
    create: jest.fn(async (_userId: string, dto: Record<string, unknown>) => ({
      id: 'task-1',
      status: 'todo',
      ...dto,
    })),
  };

  const mockKhataService = {
    findAll: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockResolvedValue({ id: 'khata-1' }),
  };

  const mockDealsService = {
    findAll: jest.fn().mockResolvedValue([]),
    discoverDeals: jest.fn().mockResolvedValue([]),
  };

  const mockRemindersService = {
    findAll: jest.fn().mockResolvedValue([]),
  };

  const mockSubscriptionsService = {
    findAll: jest.fn().mockResolvedValue([]),
  };

  const mockSavingsService = {
    getFullMetrics: jest.fn().mockResolvedValue({
      totalSaved: 0,
      dealSavings: 0,
      couponSavings: 0,
      cashback: 0,
      avoidedExpenses: 0,
    }),
  };

  const mockBudgetsService = {
    findAll: jest.fn().mockResolvedValue([]),
  };

  const mockGroupsService = {
    findAll: jest.fn().mockResolvedValue([{ id: 'g1', name: 'Goa Trip' }]),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AssistantService,
        BillOcrService,
        RuleBasedAssistantService,
        GeminiOrchestratorService,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: TransactionsService, useValue: mockTransactionsService },
        { provide: KhataService, useValue: mockKhataService },
        { provide: DealsService, useValue: mockDealsService },
        { provide: RemindersService, useValue: mockRemindersService },
        { provide: SubscriptionsService, useValue: mockSubscriptionsService },
        { provide: SavingsService, useValue: mockSavingsService },
        { provide: BudgetsService, useValue: mockBudgetsService },
        { provide: TasksService, useValue: mockTasksService },
        { provide: GroupsService, useValue: mockGroupsService },
      ],
    }).compile();

    assistantService = module.get<AssistantService>(AssistantService);
    billOcrService = module.get<BillOcrService>(BillOcrService);
    ruleBasedService = module.get<RuleBasedAssistantService>(RuleBasedAssistantService);
    geminiOrchestratorService = module.get<GeminiOrchestratorService>(GeminiOrchestratorService);
  });

  it('instantiates all modular sub-services successfully', () => {
    expect(assistantService).toBeDefined();
    expect(billOcrService).toBeDefined();
    expect(ruleBasedService).toBeDefined();
    expect(geminiOrchestratorService).toBeDefined();
  });

  describe('BillOcrService', () => {
    it('returns default draft when no GEMINI_API_KEY is configured', async () => {
      const result = await billOcrService.scanBill('data:image/jpeg;base64,ZmFrZQ==');
      expect(result.merchant).toBe('Receipt');
      expect(result.amount).toBe(0);
      expect(result.category).toBe('Other');
      expect(result.date).toBeDefined();
    });
  });

  describe('RuleBasedAssistantService', () => {
    it('extracts affordability queries correctly', () => {
      const q1 = ruleBasedService.extractAffordabilityQuery('Can I afford a ₹25,000 phone?');
      expect(q1).toEqual({ amount: 25000, item: 'phone' });

      const q2 = ruleBasedService.extractAffordabilityQuery('Should I buy a 50k laptop?');
      expect(q2).toEqual({ amount: 50000, item: 'laptop' });

      const q3 = ruleBasedService.extractAffordabilityQuery('What is my spending?');
      expect(q3).toBeNull();
    });

    it('falls back to local heuristic parsing for voice transcripts', () => {
      const parsed = ruleBasedService.fallbackLocalParse('Swiggy dinner 450 rupees', 'expense');
      expect(parsed.amount).toBe(450);
      expect(parsed.category).toBe('Food');
      expect(parsed.type).toBe('expense');
    });
  });

  describe('AssistantService Facade', () => {
    it('handles direct affordability check', async () => {
      const reply = await assistantService.generateReply('user-1', 'Can I afford a ₹10,000 phone?');
      expect(reply.actionType).toBe('affordability_check');
      expect(reply.payload).toBeDefined();
      // No income, budgets or history in the mocks: it must not invent a ₹0 balance.
      expect(reply.text).toContain('Not enough data');
      expect(reply.text).not.toContain('Current balance');
    });

    it('guides user for external market price searches', async () => {
      const reply = await assistantService.generateReply(
        'user-1',
        'What is the best price for iPhone 15?',
      );
      expect(reply.text).toContain('TrackKaro is your Personal Finance & Budget Assistant');
    });

    it('delegates scanBill to BillOcrService', async () => {
      const result = await assistantService.scanBill('ZmFrZQ==');
      expect(result.merchant).toBe('Receipt');
      expect(result.amount).toBe(0);
    });

    it('processes voice transcripts with fallback heuristic', async () => {
      const result = await assistantService.parseAndProcessVoice(
        'user-1',
        'Zepto groceries 350',
        'expense',
        false,
      );
      expect(result.amount).toBe(350);
      expect(result.category).toBe('Groceries');
      expect(result.title).toBe('Zepto');
    });

    describe('reminders / tasks (rules only: no GEMINI_API_KEY in tests)', () => {
      const savedKey = process.env.GEMINI_API_KEY;
      beforeAll(() => delete process.env.GEMINI_API_KEY);
      afterAll(() => {
        if (savedKey !== undefined) process.env.GEMINI_API_KEY = savedKey;
      });

      it('chat: "set reminder for tomorrow 4 55 PM for pay bill of pizza" creates the task', async () => {
        mockTasksService.create.mockClear();
        const reply = await assistantService.generateReply(
          'user-1',
          'set reminder for tomorrow 4 55 PM for pay bill of pizza',
          '2026-10-26',
        );
        expect(mockTasksService.create).toHaveBeenCalledWith(
          'user-1',
          expect.objectContaining({
            title: 'Pay bill of pizza',
            dueDate: '2026-10-27',
            dueTime: '16:55',
            priority: 'medium',
          }),
        );
        expect(reply.actionType).toBe('reminder_set');
        expect(reply.text).toContain('Pay bill of pizza');
        expect(reply.text).toContain('tomorrow at 4:55 PM');
      });

      it('parse-task without autoSave only returns the fields', async () => {
        mockTasksService.create.mockClear();
        const parsed = await assistantService.parseTask(
          'user-1',
          'remind me friday 9 am to renew insurance',
          '2026-10-26',
        );
        expect(parsed).toMatchObject({
          title: 'Renew insurance',
          dueDate: '2026-10-30',
          dueTime: '09:00',
          source: 'rules',
        });
        expect(mockTasksService.create).not.toHaveBeenCalled();
      });

      it('questions about bills still list bills, not create tasks', async () => {
        mockTasksService.create.mockClear();
        await assistantService.generateReply('user-1', 'show my upcoming bills');
        expect(mockTasksService.create).not.toHaveBeenCalled();
      });
    });
  });

  describe('understandVoice', () => {
    const savedKey = process.env.GEMINI_API_KEY;
    afterEach(() => {
      if (savedKey !== undefined) process.env.GEMINI_API_KEY = savedKey;
      else delete process.env.GEMINI_API_KEY;
      jest.restoreAllMocks();
    });

    it('uses the rules without a Gemini key and resolves only the caller groups', async () => {
      delete process.env.GEMINI_API_KEY;
      const r = await assistantService.understandVoice('u1', {
        text: 'dinner 1800 split in goa trip',
        today: '2026-12-10',
      });
      expect(r.intent).toBe('groupExpense');
      expect(r.slots.groupId).toBe('g1');
      expect(r.missing).toEqual([]);
    });

    it('merges a follow-up answer', async () => {
      delete process.env.GEMINI_API_KEY;
      const r = await assistantService.understandVoice('u1', {
        text: 'petrol',
        today: '2026-12-10',
        previous: { intent: 'expense', slots: { amount: 500 }, askedFor: 'title' },
      });
      expect(r.intent).toBe('expense');
      expect(r.slots).toMatchObject({ amount: 500, title: 'Petrol', category: 'Fuel' });
      expect(r.missing).toEqual([]);
    });

    it('sanitizes the model reply and recomputes missing', async () => {
      process.env.GEMINI_API_KEY = 'test-key';
      jest.spyOn(geminiOrchestratorService, 'callGeminiVoiceIntent').mockResolvedValue({
        intent: 'expense',
        slots: { amount: 'lots', category: 'Nope', title: 'Zepto', groupId: 'not-mine' },
        missing: [],
      });
      const r = await assistantService.understandVoice('u1', {
        text: 'zepto order',
        today: '2026-12-10',
      });
      expect(r.intent).toBe('expense');
      expect(r.slots.title).toBe('Zepto');
      expect(r.slots.groupId).toBeUndefined();
      expect(r.slots.category).toBe('Groceries');
      expect(r.missing).toEqual(['amount']);
    });

    it('answers a plain sentence without calling the model', async () => {
      process.env.GEMINI_API_KEY = 'test-key';
      const model = jest.spyOn(geminiOrchestratorService, 'callGeminiVoiceIntent');
      model.mockClear();
      const r = await assistantService.understandVoice('u1', {
        text: 'Spent 250 on petrol',
        today: '2026-12-10',
      });
      expect(r.slots).toMatchObject({ amount: 250, title: 'Petrol', category: 'Fuel' });
      expect(model).not.toHaveBeenCalled();
    });

    it('falls back to the rules when the model returns a bad intent', async () => {
      process.env.GEMINI_API_KEY = 'test-key';
      jest
        .spyOn(geminiOrchestratorService, 'callGeminiVoiceIntent')
        .mockResolvedValue({ intent: 'hack' });
      const r = await assistantService.understandVoice('u1', {
        text: 'gave Rahul 2000 for tickets',
        today: '2026-12-10',
      });
      expect(r.intent).toBe('khata');
      expect(r.slots).toMatchObject({ personName: 'Rahul', amount: 2000, khataType: 'gave' });
    });
  });
});
