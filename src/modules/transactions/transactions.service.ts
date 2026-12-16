import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, Types } from 'mongoose';

import { toMajorUnits, toMinorUnits } from '@/common/money/money.util';
import { BudgetsService } from '@/modules/budgets/budgets.service';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { QueryTransactionsDto } from './dto/query-transactions.dto';
import { UpdateTransactionDto } from './dto/update-transaction.dto';
import { Transaction, TransactionDocument } from './schemas/transaction.schema';

export interface PublicTransaction {
  id: string;
  title: string;
  merchant: string;
  amount: number;
  type: Transaction['type'];
  category: string;
  date: string;
  paymentMethod: Transaction['paymentMethod'];
  scope?: string;
  people?: string[];
  notes?: string;
}

export interface PaginatedTransactions {
  items: PublicTransaction[];
  total: number;
  page: number;
  limit: number;
}

@Injectable()
export class TransactionsService {
  constructor(
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    private readonly budgetsService: BudgetsService,
  ) {}

  async create(userId: string, dto: CreateTransactionDto): Promise<PublicTransaction> {
    if (!userId) {
      throw new UnauthorizedException('User authentication required');
    }
    const amountMinor = toMinorUnits(dto.amount);

    // Threshold must be checked against spend *before* this transaction exists — checkThreshold
    // sums all persisted expenses in the category and adds `amountMinor` itself, so creating
    // the transaction first would double-count it.
    if (dto.type === 'expense') {
      void this.budgetsService.checkThreshold(userId, dto.category, amountMinor).catch(() => {
        // Non-blocking background threshold check
      });
    }

    const doc = await this.transactionModel.create({
      userId: new Types.ObjectId(userId),
      title: dto.title,
      merchant: dto.merchant,
      amountMinor,
      type: dto.type,
      category: dto.category,
      date: dto.date,
      paymentMethod: dto.paymentMethod,
      scope: dto.scope || 'Personal',
      people: dto.people,
      notes: dto.notes,
    });

    // No notification: the user just did this themselves, so it would only be noise.
    // Notifications are for things they didn't do (budget alerts, group activity, due dates).
    return this.toPublic(doc);
  }

  async findAll(userId: string, query: QueryTransactionsDto): Promise<PaginatedTransactions> {
    if (!userId) {
      throw new UnauthorizedException('User authentication required');
    }
    const filter: FilterQuery<TransactionDocument> = { userId: new Types.ObjectId(userId) };
    if (query.category) filter.category = query.category;
    if (query.type) filter.type = query.type;
    if (query.from || query.to) {
      filter.date = {};
      if (query.from) filter.date.$gte = query.from;
      if (query.to) filter.date.$lte = query.to;
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;

    const [docs, total] = await Promise.all([
      this.transactionModel
        .find(filter)
        .sort({ date: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .exec(),
      this.transactionModel.countDocuments(filter).exec(),
    ]);

    return { items: docs.map((doc) => this.toPublic(doc)), total, page, limit };
  }

  async findOne(userId: string, id: string): Promise<PublicTransaction> {
    if (!userId) {
      throw new UnauthorizedException('User authentication required');
    }
    const doc = await this.transactionModel
      .findOne({ _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId) })
      .exec();
    if (!doc) throw new NotFoundException('Transaction not found');
    return this.toPublic(doc);
  }

  async update(userId: string, id: string, dto: UpdateTransactionDto): Promise<PublicTransaction> {
    if (!userId) {
      throw new UnauthorizedException('User authentication required');
    }

    const existing = await this.transactionModel
      .findOne({ _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId) })
      .exec();
    if (!existing) throw new NotFoundException('Transaction not found');

    const patch: Record<string, unknown> = { ...dto };
    if (dto.amount !== undefined) {
      patch.amountMinor = toMinorUnits(dto.amount);
      delete patch.amount;
    }

    Object.assign(existing, patch);
    await existing.save();

    // No notification for the user's own edit (see create()).
    return this.toPublic(existing);
  }

  /**
   * A group-expense share that someone confirmed into their own spending (the id is stored on
   * the split by GroupsService, never taken from a request). Keeps it in step when the group
   * expense is edited.
   */
  async syncGroupShare(
    id: string,
    patch: { amount: number; title: string; date: string },
  ): Promise<void> {
    if (!Types.ObjectId.isValid(id)) return;
    await this.transactionModel
      .updateOne(
        { _id: new Types.ObjectId(id) },
        { amountMinor: toMinorUnits(patch.amount), title: patch.title, date: patch.date },
      )
      .exec();
  }

  /** Removes confirmed group shares whose group expense was deleted (or that left the split). */
  async removeGroupShares(ids: string[]): Promise<void> {
    const valid = ids
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (valid.length === 0) return;
    await this.transactionModel.deleteMany({ _id: { $in: valid } }).exec();
  }

  async remove(userId: string, id: string): Promise<void> {
    if (!userId) {
      throw new UnauthorizedException('User authentication required');
    }
    const doc = await this.transactionModel
      .findOne({ _id: new Types.ObjectId(id), userId: new Types.ObjectId(userId) })
      .exec();
    if (!doc) throw new NotFoundException('Transaction not found');

    // No notification for the user's own delete (see create()).
    await doc.deleteOne();
  }

  /**
   * Totals per category, computed in MongoDB so every transaction counts (no page limit).
   * `month` is "YYYY-MM" (match on the date string's prefix, i.e. the calendar day the user
   * picked, not a UTC conversion). Amounts are rupees.
   */
  async categoryTotals(
    userId: string,
    filter: { type: Transaction['type']; month?: string; category?: string },
  ): Promise<{ category: string; total: number; count: number }[]> {
    const match: FilterQuery<TransactionDocument> = {
      userId: new Types.ObjectId(userId),
      type: filter.type,
    };
    if (filter.month) match.date = { $regex: `^${filter.month.replace(/[^0-9-]/g, '')}` };
    if (filter.category) match.category = filter.category;

    const rows = await this.transactionModel
      .aggregate<{ _id: string; totalMinor: number; count: number }>([
        { $match: match },
        { $group: { _id: '$category', totalMinor: { $sum: '$amountMinor' }, count: { $sum: 1 } } },
      ])
      .exec();
    return rows.map((r) => ({ category: r._id, total: toMajorUnits(r.totalMinor), count: r.count }));
  }

  /** All-time income and expense totals in rupees. */
  async typeTotals(userId: string): Promise<{ income: number; expense: number }> {
    const rows = await this.transactionModel
      .aggregate<{ _id: string; totalMinor: number }>([
        { $match: { userId: new Types.ObjectId(userId) } },
        { $group: { _id: '$type', totalMinor: { $sum: '$amountMinor' } } },
      ])
      .exec();
    const get = (type: string) => toMajorUnits(rows.find((r) => r._id === type)?.totalMinor ?? 0);
    return { income: get('income'), expense: get('expense') };
  }

  async deleteAllForUser(userId: string): Promise<void> {
    if (!userId) {
      throw new UnauthorizedException('User authentication required');
    }
    await this.transactionModel.deleteMany({ userId: new Types.ObjectId(userId) }).exec();
  }

  private toPublic(doc: TransactionDocument): PublicTransaction {
    return {
      id: doc._id.toString(),
      title: doc.title,
      merchant: doc.merchant,
      amount: toMajorUnits(doc.amountMinor),
      type: doc.type,
      category: doc.category,
      date: doc.date,
      paymentMethod: doc.paymentMethod,
      scope: (doc as any).scope || 'Personal',
      people: doc.people,
      notes: doc.notes,
    };
  }
}
