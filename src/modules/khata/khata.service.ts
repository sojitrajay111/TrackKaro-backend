import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { toMajorUnits, toMinorUnits } from '@/common/money/money.util';
import { escapeRegExp } from '@/common/utils/regex.util';
import {
  PublicTransaction,
  TransactionsService,
} from '@/modules/transactions/transactions.service';
import { CreateKhataEntryDto } from './dto/create-khata-entry.dto';
import { SplitWithFriendsDto } from './dto/split-with-friends.dto';
import { UpdateKhataEntryDto } from './dto/update-khata-entry.dto';
import { KhataEntry, KhataEntryDocument, KhataStatus } from './schemas/khata-entry.schema';

const KHATA_LIST_SAFETY_CAP = 10_000;

export interface PublicKhataEntry {
  id: string;
  personName: string;
  phone?: string;
  amount: number;
  type: KhataEntry['type'];
  date: string;
  dueDate?: string;
  notes?: string;
  status: KhataEntry['status'];
}

export interface FriendSplitResult {
  entries: PublicKhataEntry[];
  myShare: number;
  /** The caller's own share in their spending, when they asked for it. */
  transaction?: PublicTransaction;
}

@Injectable()
export class KhataService {
  constructor(
    @InjectModel(KhataEntry.name) private readonly khataModel: Model<KhataEntryDocument>,
    private readonly transactionsService: TransactionsService,
  ) {}

  async findAll(
    userId: string,
    query?: { page?: number; limit?: number; status?: KhataStatus },
  ): Promise<PublicKhataEntry[]> {
    const filter: Record<string, any> = { userId };
    if (query?.status) filter.status = query.status;
    // Without a limit the app wants every entry (balances are summed from the list), so only a
    // safety cap applies; a hard 500 silently dropped older entries from people's balances.
    const limit = query?.limit ? Math.min(Number(query.limit), 200) : KHATA_LIST_SAFETY_CAP;
    const page = query?.page ? Math.max(Number(query.page), 1) : 1;
    const skip = (page - 1) * limit;

    const docs = await this.khataModel
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .exec();
    return docs.map((doc) => this.toPublic(doc));
  }

  async create(userId: string, dto: CreateKhataEntryDto): Promise<PublicKhataEntry> {
    const doc = await this.khataModel.create({
      userId,
      personName: dto.personName,
      phone: dto.phone,
      amountMinor: toMinorUnits(dto.amount),
      type: dto.type,
      date: dto.date,
      dueDate: dto.dueDate,
      notes: dto.notes,
      status: dto.status ?? 'pending',
    });
    return this.toPublic(doc);
  }

  /**
   * Splits one expense with friends, straight into khata. If the caller paid, every friend owes
   * their share; if a friend paid, the caller owes that friend. What the other friends owe the
   * payer isn't the caller's khata, so it isn't recorded.
   */
  async splitWithFriends(userId: string, dto: SplitWithFriendsDto): Promise<FriendSplitResult> {
    const key = (name: string) => name.trim().toLowerCase();
    if (new Set(dto.friends.map((f) => key(f.personName))).size !== dto.friends.length) {
      throw new BadRequestException('Each friend can be added only once.');
    }
    const payer = dto.paidBy
      ? dto.friends.find((f) => key(f.personName) === key(dto.paidBy as string))
      : undefined;
    if (dto.paidBy && !payer) {
      throw new BadRequestException('The person who paid must be one of the friends in the split.');
    }

    const friends = dto.friends.map((f) => ({ ...f, amountMinor: toMinorUnits(f.amount) }));
    const myShareMinor =
      toMinorUnits(dto.totalAmount) - friends.reduce((sum, f) => sum + f.amountMinor, 0);
    if (myShareMinor < 0) {
      throw new BadRequestException("Your friends' shares add up to more than the total.");
    }
    if (payer && myShareMinor === 0) {
      throw new BadRequestException('Your share is zero, so there is nothing to record.');
    }

    const shared = { userId, date: dto.date, notes: dto.title, status: 'pending' as const };
    const docs = await this.khataModel.insertMany(
      payer
        ? [
            {
              ...shared,
              personName: payer.personName,
              phone: payer.phone,
              amountMinor: myShareMinor,
              type: 'took' as const,
            },
          ]
        : friends.map((f) => ({
            ...shared,
            personName: f.personName,
            phone: f.phone,
            amountMinor: f.amountMinor,
            type: 'gave' as const,
          })),
    );

    let transaction: PublicTransaction | undefined;
    if (dto.spendingCategory && myShareMinor > 0) {
      try {
        transaction = await this.transactionsService.create(userId, {
          title: dto.title,
          merchant: dto.title,
          amount: toMajorUnits(myShareMinor),
          type: 'expense',
          category: dto.spendingCategory,
          date: dto.date,
          paymentMethod: 'Cash',
        });
      } catch (error) {
        // All or nothing: a retry must not add the khata entries a second time.
        await this.khataModel.deleteMany({ _id: { $in: docs.map((d) => d._id) } }).exec();
        throw error;
      }
    }

    return {
      entries: docs.map((d) => this.toPublic(d as KhataEntryDocument)),
      myShare: toMajorUnits(myShareMinor),
      transaction,
    };
  }

  async update(userId: string, id: string, dto: UpdateKhataEntryDto): Promise<PublicKhataEntry> {
    const { amount, ...fields } = dto;
    const patch: Record<string, unknown> = { ...fields };
    if (amount !== undefined) patch.amountMinor = toMinorUnits(amount);
    const doc = await this.khataModel
      .findOneAndUpdate({ _id: id, userId }, patch, { new: true })
      .exec();
    if (!doc) throw new NotFoundException('Khata entry not found');
    return this.toPublic(doc);
  }

  async toggleStatus(userId: string, id: string): Promise<PublicKhataEntry> {
    const existing = await this.khataModel.findOne({ _id: id, userId }).exec();
    if (!existing) throw new NotFoundException('Khata entry not found');

    existing.status = existing.status === 'pending' ? 'settled' : 'pending';
    await existing.save();
    return this.toPublic(existing);
  }

  async remove(userId: string, id: string): Promise<void> {
    const result = await this.khataModel.deleteOne({ _id: id, userId }).exec();
    if (result.deletedCount === 0) throw new NotFoundException('Khata entry not found');
  }

  async deleteAllForUser(userId: string): Promise<void> {
    await this.khataModel.deleteMany({ userId }).exec();
  }

  async settleAllForPerson(userId: string, personName: string): Promise<void> {
    const exactMatch = new RegExp(`^${escapeRegExp(personName.trim())}$`, 'i');
    await this.khataModel
      .updateMany({ userId, personName: exactMatch }, { status: 'settled' })
      .exec();
  }

  private toPublic(doc: KhataEntryDocument): PublicKhataEntry {
    return {
      id: doc._id.toString(),
      personName: doc.personName,
      phone: doc.phone,
      amount: toMajorUnits(doc.amountMinor),
      type: doc.type,
      date: doc.date,
      dueDate: doc.dueDate,
      notes: doc.notes,
      status: doc.status,
    };
  }
}
