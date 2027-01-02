import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, Types } from 'mongoose';

import { localDateKey } from '@/common/date/local-date.util';
import { escapeRegExp } from '@/common/utils/regex.util';
import { RefreshToken, RefreshTokenDocument } from '@/modules/auth/schemas/refresh-token.schema';
import { DealAlert, DealAlertDocument } from '@/modules/deals/schemas/deal-alert.schema';
import { DealClick, DealClickDocument } from '@/modules/deals/schemas/deal-click.schema';
import { ExpenseGroup, ExpenseGroupDocument } from '@/modules/groups/schemas/expense-group.schema';
import { KhataEntry, KhataEntryDocument } from '@/modules/khata/schemas/khata-entry.schema';
import {
  Transaction,
  TransactionDocument,
} from '@/modules/transactions/schemas/transaction.schema';
import { User, UserDocument } from '@/modules/users/schemas/user.schema';
import { QueryAdminUsersDto } from './dto/query-admin-users.dto';

const DAY_MS = 86_400_000;

export interface AdminOverview {
  users: {
    total: number;
    newToday: number;
    newThisWeek: number;
    newThisMonth: number;
    /** Opened the app or website in the last 7 days. */
    activeLast7Days: number;
  };
  /** How many people have used each feature at least once. */
  usage: { expenses: number; khata: number; groups: number; deals: number };
}

export interface AdminUserRow {
  id: string;
  name: string;
  email: string;
  joinedAt: string;
  /** Null when there is no session in the last 30 days (older ones are deleted). */
  lastActiveAt: string | null;
}

/** Midnight in India on the day `now` falls in, and the starts of that week (Monday) and month. */
export function periodStarts(now = new Date()): { today: Date; week: Date; month: Date } {
  const key = localDateKey('Asia/Kolkata', now);
  const midnight = (dateKey: string) => new Date(`${dateKey}T00:00:00+05:30`);
  const today = midnight(key);
  const daysSinceMonday = (new Date(`${key}T00:00:00Z`).getUTCDay() + 6) % 7;
  return {
    today,
    week: new Date(today.getTime() - daysSinceMonday * DAY_MS),
    month: midnight(`${key.slice(0, 7)}-01`),
  };
}

/**
 * Who uses TrackKaro, for its owner. People are told their money is private, so this returns
 * profile basics and head counts only: never an amount, a title, a contact or a phone number.
 */
@Injectable()
export class AdminService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(RefreshToken.name) private readonly refreshTokenModel: Model<RefreshTokenDocument>,
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(KhataEntry.name) private readonly khataModel: Model<KhataEntryDocument>,
    @InjectModel(ExpenseGroup.name) private readonly groupModel: Model<ExpenseGroupDocument>,
    @InjectModel(DealAlert.name) private readonly dealAlertModel: Model<DealAlertDocument>,
    @InjectModel(DealClick.name) private readonly dealClickModel: Model<DealClickDocument>,
  ) {}

  async overview(now = new Date()): Promise<AdminOverview> {
    const since = periodStarts(now);
    const joinedSince = (from: Date) =>
      this.userModel.countDocuments({ createdAt: { $gte: from } }).exec();

    const [
      total,
      newToday,
      newThisWeek,
      newThisMonth,
      activeLast7Days,
      expenses,
      khata,
      groups,
      deals,
    ] = await Promise.all([
      this.userModel.countDocuments().exec(),
      joinedSince(since.today),
      joinedSince(since.week),
      joinedSince(since.month),
      countPeople(this.refreshTokenModel, [
        { $match: { createdAt: { $gte: new Date(now.getTime() - 7 * DAY_MS) } } },
      ]),
      countPeople(this.transactionModel),
      countPeople(this.khataModel),
      // The group's creator and every member with an account.
      countPeople(this.groupModel, [
        {
          $project: {
            userId: { $setUnion: [['$userId'], { $ifNull: ['$members.linkedUserId', []] }] },
          },
        },
        { $unwind: '$userId' },
      ]),
      // Searches aren't stored per person, so this counts opening a deal or setting a price alert.
      countPeople(this.dealClickModel, [
        {
          $unionWith: {
            coll: this.dealAlertModel.collection.name,
            pipeline: [{ $project: { userId: 1 } }],
          },
        },
      ]),
    ]);

    return {
      users: { total, newToday, newThisWeek, newThisMonth, activeLast7Days },
      usage: { expenses, khata, groups, deals },
    };
  }

  /** Newest first. */
  async users({ search, page = 1, limit = 25 }: Partial<QueryAdminUsersDto>): Promise<{
    items: AdminUserRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    const pattern = search ? new RegExp(escapeRegExp(search), 'i') : null;
    const filter = pattern ? { $or: [{ name: pattern }, { email: pattern }] } : {};

    const [users, total] = await Promise.all([
      this.userModel
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .select('name email createdAt')
        .lean<{ _id: Types.ObjectId; name: string; email: string; createdAt?: Date }[]>()
        .exec(),
      this.userModel.countDocuments(filter).exec(),
    ]);

    const lastActive = await this.lastActiveFor(users.map((u) => u._id));
    return {
      items: users.map((u) => ({
        id: u._id.toString(),
        name: u.name,
        email: u.email,
        joinedAt: (u.createdAt ?? u._id.getTimestamp()).toISOString(),
        lastActiveAt: lastActive.get(u._id.toString())?.toISOString() ?? null,
      })),
      total,
      page,
      limit,
    };
  }

  /** A session is renewed about every 15 minutes of use, so its newest token is the last visit. */
  private async lastActiveFor(userIds: Types.ObjectId[]): Promise<Map<string, Date>> {
    if (userIds.length === 0) return new Map();
    const rows = await this.refreshTokenModel
      .aggregate<{ _id: Types.ObjectId; at: Date }>([
        { $match: { userId: { $in: userIds } } },
        { $group: { _id: '$userId', at: { $max: '$createdAt' } } },
      ])
      .exec();
    return new Map(rows.map((r) => [r._id.toString(), r.at]));
  }
}

/** The one thing countPeople needs from a model; the full Model types don't fit each other. */
interface Aggregatable {
  aggregate<R>(pipeline: PipelineStage[]): { exec(): Promise<R[]> };
}

/** Different people (`userId`) in a collection, after optional earlier stages. */
async function countPeople(model: Aggregatable, before: PipelineStage[] = []): Promise<number> {
  const [row] = await model
    .aggregate<{ n: number }>([
      ...before,
      { $match: { userId: { $type: 'objectId' } } },
      { $group: { _id: '$userId' } },
      { $count: 'n' },
    ])
    .exec();
  return row?.n ?? 0;
}
