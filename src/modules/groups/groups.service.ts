import { randomInt, randomUUID } from 'crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import { CategoryName } from '@/common/constants/categories';
import { formatINR, toMajorUnits, toMinorUnits } from '@/common/money/money.util';
import { UsersService } from '@/modules/users/users.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import {
  PublicTransaction,
  TransactionsService,
} from '@/modules/transactions/transactions.service';
import { AddGroupExpenseDto } from './dto/add-group-expense.dto';
import { ConfirmGroupExpenseDto } from './dto/confirm-group-expense.dto';
import { CreateGroupDto } from './dto/create-group.dto';
import { JoinGroupDto } from './dto/join-group.dto';
import { UpdateGroupDto } from './dto/update-group.dto';
import { UpdateGroupExpenseDto } from './dto/update-group-expense.dto';
import { RecordSettlementDto } from './dto/record-settlement.dto';
import { DebtSimplificationService, MemberBalance } from './services/debt-simplification.service';
import { ExpenseGroup, ExpenseGroupDocument } from './schemas/expense-group.schema';
import {
  ExpenseChange,
  ExpenseHistoryAction,
  GroupExpense,
  GroupExpenseDocument,
} from './schemas/group-expense.schema';
import { localDateKey } from '@/common/date/local-date.util';

/** Leaves out deleted expenses (also matches older ones saved before `deletedAt` existed). */
const LIVE = { deletedAt: null };
const MAX_HISTORY_ENTRIES = 50;

const INVITE_CODE_PREFIX = 'TK';
const INVITE_CODE_RANDOM_LENGTH = 8;
/** No 0/O or 1/I/L, so codes read out loud or typed by hand don't get mixed up. */
const INVITE_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const STRONG_INVITE_CODE = new RegExp(
  `^${INVITE_CODE_PREFIX}[${INVITE_CODE_CHARS}]{${INVITE_CODE_RANDOM_LENGTH}}$`,
);

/** True for the current 10-character format; old 6-character codes were guessable. */
export function isStrongInviteCode(code: string | undefined | null): boolean {
  return typeof code === 'string' && STRONG_INVITE_CODE.test(code);
}

/** Best-effort default so the confirm sheet doesn't start on "Other" — the user can still pick
 * any category before confirming. */
const GROUP_CATEGORY_SUGGESTION: Record<string, CategoryName> = {
  Travel: 'Travel',
  'Home & Utilities': 'Bills',
  'Event & Party': 'Entertainment',
  'Office & Work': 'Other',
  Other: 'Other',
};

export interface PublicGroupMember {
  id: string;
  name: string;
  phone?: string;
  linkedUserId?: string | null;
  status?: 'ghost' | 'registered';
  isCurrentUser?: boolean;
  /** From the member's own profile, so others can pay them. */
  upiId?: string;
  /** Left the group; kept only because past expenses mention them. */
  hasLeft?: boolean;
}

export interface PublicGroupExpenseSplit {
  memberName: string;
  amount: number;
  shares?: number;
  confirmedTransactionId?: string;
}

export interface PublicGroupExpense {
  id: string;
  /** The caller may edit or delete it (group owner, or the person who added it). */
  canEdit: boolean;
  groupId: string;
  title: string;
  totalAmount: number;
  paidBy: string;
  date: string;
  splits: PublicGroupExpenseSplit[];
  splitType?: string;
  notes?: string;
  isSettlement?: boolean;
  settlementFrom?: string;
  settlementTo?: string;
}

export interface PublicDeletedExpense extends PublicGroupExpense {
  deletedAt: string;
  deletedBy: string;
}

export interface PublicExpenseHistoryEntry {
  action: ExpenseHistoryAction | 'created';
  at: string;
  by: string;
  /** Amounts are in rupees; `paidBy` and `member` are names as the caller sees them. */
  changes: { field: ExpenseChange['field']; member?: string; from?: string; to?: string }[];
}

export interface PublicExpenseGroup {
  id: string;
  name: string;
  category: string;
  inviteCode: string;
  isOwner: boolean;
  currentMemberName: string;
  members: PublicGroupMember[];
  expenses: PublicGroupExpense[];
  createdAt: string;
  /** Splitwise-style "Simplify group debts" (true unless switched off). */
  simplifyDebts: boolean;
  /** The caller archived it (only affects their own list). */
  archived: boolean;
}

export interface GroupInvitePreview {
  id: string;
  name: string;
  category: string;
  inviteCode: string;
  members: { id: string; name: string; isClaimed: boolean }[];
}

export interface GroupBalances {
  groupId: string;
  totalGroupSpendMinor: number;
  members: { name: string; netMinor: number }[];
  /** Who pays whom: fewest payments when `simplified`, otherwise pairwise debts. */
  settlements: { from: string; to: string; amountMinor: number }[];
  simplified: boolean;
}

export interface PendingGroupConfirmation {
  groupId: string;
  groupName: string;
  expenseId: string;
  title: string;
  date: string;
  amount: number;
  paidBy: string;
  isPayer: boolean;
  suggestedCategory: CategoryName;
}

/** Turns stored member names into the ones a given person sees, and back. */
interface ViewerNames {
  show: (storedName: string) => string;
  store: (shownName: string) => string;
}
const SAME_NAMES: ViewerNames = { show: (name) => name, store: (name) => name };

/** Old app builds round each member's share, so up to ₹1 of difference is still accepted… */
const SPLIT_SUM_TOLERANCE_MINOR = 100; // ₹1

/**
 * …but never stored: the leftover paise go to the payer's share (or, if the payer has no share
 * big enough, the largest one), so an expense's splits add up exactly and balances net to zero.
 */
export function reconcileSplitsToTotal<T extends { memberName: string; amountMinor: number }>(
  splits: T[],
  totalAmountMinor: number,
  paidBy: string,
): T[] {
  const diff = totalAmountMinor - splits.reduce((acc, s) => acc + s.amountMinor, 0);
  if (diff === 0 || splits.length === 0) return splits;
  const fits = (s: T) => s.amountMinor + diff >= 0;
  let target = splits.findIndex((s) => s.memberName === paidBy && fits(s));
  if (target < 0) {
    target = splits.reduce(
      (best, s, i) => (s.amountMinor > splits[best].amountMinor ? i : best),
      0,
    );
    if (!fits(splits[target])) return splits;
  }
  return splits.map((s, i) => (i === target ? { ...s, amountMinor: s.amountMinor + diff } : s));
}

@Injectable()
export class GroupsService {
  constructor(
    @InjectModel(ExpenseGroup.name) private readonly groupModel: Model<ExpenseGroupDocument>,
    @InjectModel(GroupExpense.name) private readonly expenseModel: Model<GroupExpenseDocument>,
    private readonly debtSimplificationService: DebtSimplificationService,
    private readonly notificationsService: NotificationsService,
    private readonly transactionsService: TransactionsService,
    private readonly usersService: UsersService,
  ) {}

  /**
   * Names as other members should read them in a notification. The group creator is stored as
   * a member called "You", which reads wrong on everyone else's phone ("You added ..."), so it
   * becomes the creator's real name. `actor` is the real name of whoever made the change.
   */
  private async notificationNames(
    group: ExpenseGroupDocument,
    actorUserId: string,
  ): Promise<{ label: (memberName: string) => string; actor: string }> {
    const isYou = (name: string) => name.trim().toLowerCase() === 'you';
    const youMember = group.members.find((m) => isYou(m.name));
    const youUserId = (youMember?.linkedUserId ?? group.userId).toString();

    const nameOf = async (id: string) => (await this.usersService.findById(id))?.name?.trim() || '';
    const youName = (await nameOf(youUserId)) || 'Group owner';
    const actorName =
      actorUserId === youUserId
        ? youName
        : (await nameOf(actorUserId)) ||
          group.members.find((m) => m.linkedUserId?.toString() === actorUserId)?.name ||
          'A member';

    return { label: (memberName) => (isYou(memberName) ? youName : memberName), actor: actorName };
  }

  /**
   * Member names as `userId` reads and writes them. The creator is stored as "You", which only
   * reads right for the creator: everyone else gets the creator's real name, and that name is
   * turned back into "You" when they save. `cache` saves looking up the same creator twice.
   */
  private async viewerNames(
    group: ExpenseGroupDocument,
    userId: string,
    cache = new Map<string, Promise<string>>(),
  ): Promise<ViewerNames> {
    const isYou = (name: string) => name.trim().toLowerCase() === 'you';
    const youMember = group.members.find((m) => isYou(m.name));
    const creatorId = (youMember?.linkedUserId ?? group.userId).toString();
    if (!youMember || creatorId === userId) return SAME_NAMES;

    let lookup = cache.get(creatorId);
    if (!lookup) {
      lookup = this.usersService.findById(creatorId).then((u) => u?.name?.trim() ?? '');
      cache.set(creatorId, lookup);
    }
    const realName = await lookup;
    let shown = realName && !isYou(realName) ? realName : 'Group owner';
    // Names identify members, so the creator can't share one with somebody else in the group.
    const taken = new Set(group.members.map((m) => m.name.trim().toLowerCase()));
    while (taken.has(shown.toLowerCase())) shown = `${shown} (owner)`;

    return {
      show: (name) => (isYou(name) ? shown : name),
      store: (name) => (name === shown ? youMember.name : name),
    };
  }

  /** "TK" + 8 characters from a cryptographic RNG: about 1.1 trillion codes, not guessable. */
  private generateInviteCode(): string {
    let code = INVITE_CODE_PREFIX;
    for (let i = 0; i < INVITE_CODE_RANDOM_LENGTH; i++) {
      code += INVITE_CODE_CHARS.charAt(randomInt(INVITE_CODE_CHARS.length));
    }
    return code;
  }

  private async generateUniqueInviteCode(): Promise<string> {
    let code = this.generateInviteCode();
    while (await this.groupModel.exists({ inviteCode: code })) {
      code = this.generateInviteCode();
    }
    return code;
  }

  private async broadcastGroupActivity(
    group: ExpenseGroupDocument,
    actorUserId: string,
    title: string,
    message: string,
    /** Set when the notification is about one expense, so a tap opens that expense. */
    expenseId?: string,
  ) {
    const groupId = group._id.toString();
    const target = expenseId
      ? { entityType: 'groupExpense' as const, entityId: expenseId, groupId }
      : { entityType: 'group' as const, entityId: groupId, groupId };
    const recipientUserIds = new Set<string>();
    if (group.userId.toString() !== actorUserId) {
      recipientUserIds.add(group.userId.toString());
    }
    for (const m of group.members) {
      if (m.linkedUserId && m.linkedUserId.toString() !== actorUserId) {
        recipientUserIds.add(m.linkedUserId.toString());
      }
    }

    // Awaited, not fire-and-forget: on Vercel, work still running after the response is sent
    // can be frozen or cut off. A failed notification never fails the request.
    await Promise.all(
      [...recipientUserIds].map((targetUserId) =>
        this.notificationsService
          .create(targetUserId, { title, message, type: 'activity', ...target })
          .catch(() => {}),
      ),
    );
  }

  async findAll(userId: string): Promise<PublicExpenseGroup[]> {
    const userObjId = new Types.ObjectId(userId);
    const groups = await this.groupModel
      .find({
        $or: [{ userId: userObjId }, { 'members.linkedUserId': userObjId }],
      })
      .sort({ createdAt: -1 })
      .exec();

    if (groups.length === 0) return [];

    // Every group gets a strong invite code; old short (guessable) codes are replaced here.
    for (const group of groups) {
      if (!isStrongInviteCode(group.inviteCode)) {
        group.inviteCode = await this.generateUniqueInviteCode();
        await group.save();
      }
    }

    const groupIds = groups.map((g) => g._id);
    const expenses = await this.expenseModel
      .find({ groupId: { $in: groupIds }, ...LIVE })
      .sort({ date: -1, createdAt: -1 })
      .exec();

    const creators = new Map<string, Promise<string>>();
    const upiIds = await this.memberUpiIds(groups);
    return Promise.all(
      groups.map(async (group) =>
        this.assemble(
          group,
          expenses.filter((e) => e.groupId.equals(group._id)),
          userId,
          await this.viewerNames(group, userId, creators),
          upiIds,
        ),
      ),
    );
  }

  /** UPI IDs of the people linked to these groups, by user id. */
  private memberUpiIds(groups: ExpenseGroupDocument[]): Promise<Map<string, string>> {
    return this.usersService.upiIdsFor(
      groups.flatMap((g) =>
        g.members.flatMap((m) => (m.linkedUserId ? [m.linkedUserId.toString()] : [])),
      ),
    );
  }

  async create(userId: string, dto: CreateGroupDto): Promise<PublicExpenseGroup> {
    const userObjId = new Types.ObjectId(userId);
    const inviteCode = await this.generateUniqueInviteCode();

    const members = dto.members.map((m) => {
      const isOwnerMember = m.name.trim().toLowerCase() === 'you';
      return {
        id: randomUUID(),
        name: m.name.trim(),
        phone: m.phone?.trim() || undefined,
        linkedUserId: isOwnerMember ? userObjId : null,
        status: isOwnerMember ? ('registered' as const) : ('ghost' as const),
      };
    });

    if (!members.some((m) => m.linkedUserId && m.linkedUserId.equals(userObjId))) {
      members.unshift({
        id: randomUUID(),
        name: 'You',
        phone: undefined,
        linkedUserId: userObjId,
        status: 'registered' as const,
      });
    }

    const group = await this.groupModel.create({
      userId: userObjId,
      name: dto.name.trim(),
      category: dto.category,
      inviteCode,
      members,
    });

    return this.assemble(group, [], userId, SAME_NAMES, await this.memberUpiIds([group]));
  }

  async previewInvite(inviteCode: string): Promise<GroupInvitePreview> {
    const cleanCode = inviteCode.trim().toUpperCase();
    // Old short codes are no longer accepted, even if a group still has one stored.
    if (!isStrongInviteCode(cleanCode))
      throw new NotFoundException('Invalid or expired invite code');
    const group = await this.groupModel.findOne({ inviteCode: cleanCode }).exec();
    if (!group) throw new NotFoundException('Invalid or expired invite code');

    return {
      id: group._id.toString(),
      name: group.name,
      category: group.category,
      inviteCode: group.inviteCode || cleanCode,
      members: group.members.map((m) => ({
        id: m.id,
        name: m.name,
        isClaimed: Boolean(m.linkedUserId),
      })),
    };
  }

  async joinGroup(userId: string, dto: JoinGroupDto): Promise<PublicExpenseGroup> {
    const cleanCode = dto.inviteCode.trim().toUpperCase();
    if (!isStrongInviteCode(cleanCode))
      throw new NotFoundException('Invalid or expired invite code');
    const group = await this.groupModel.findOne({ inviteCode: cleanCode }).exec();
    if (!group) throw new NotFoundException('Invalid or expired invite code');

    const userObjId = new Types.ObjectId(userId);
    const alreadyLinked =
      group.userId.equals(userObjId) ||
      group.members.some((m) => m.linkedUserId && m.linkedUserId.equals(userObjId));

    if (alreadyLinked) {
      const expenses = await this.expenseModel
        .find({ groupId: group._id, ...LIVE })
        .sort({ date: -1, createdAt: -1 })
        .exec();
      return this.assemble(
        group,
        expenses,
        userId,
        await this.viewerNames(group, userId),
        await this.memberUpiIds([group]),
      );
    }

    let joinedMemberName = '';
    if (dto.memberId) {
      const member = group.members.find((m) => m.id === dto.memberId);
      if (!member) throw new BadRequestException('Selected member does not exist in this group');
      if (member.linkedUserId && !member.linkedUserId.equals(userObjId)) {
        throw new BadRequestException(
          `Member "${member.name}" is already linked to another account.`,
        );
      }
      member.linkedUserId = userObjId;
      member.status = 'registered';
      member.leftAt = null;
      joinedMemberName = member.name;
    } else if (dto.memberName) {
      const name = dto.memberName.trim();
      const newMember = {
        id: randomUUID(),
        name,
        phone: undefined,
        linkedUserId: userObjId,
        status: 'registered' as const,
      };
      group.members.push(newMember as any);
      joinedMemberName = name;
    } else {
      throw new BadRequestException(
        'Please specify which member you are, or provide a member name.',
      );
    }

    await group.save();

    const joinNames = await this.notificationNames(group, userId);
    await this.broadcastGroupActivity(
      group,
      userId,
      'Member Joined Group',
      `${joinNames.actor} joined ${group.name} as "${joinNames.label(joinedMemberName)}"`,
    );

    const expenses = await this.expenseModel
      .find({ groupId: group._id, ...LIVE })
      .sort({ date: -1, createdAt: -1 })
      .exec();
    return this.assemble(
      group,
      expenses,
      userId,
      await this.viewerNames(group, userId),
      await this.memberUpiIds([group]),
    );
  }

  async update(userId: string, groupId: string, dto: UpdateGroupDto): Promise<PublicExpenseGroup> {
    const group = await this.findOwnedGroup(userId, groupId);

    if (dto.name !== undefined) {
      group.name = dto.name.trim();
    }
    if (dto.simplifyDebts !== undefined) {
      group.simplifyDebts = dto.simplifyDebts;
    }
    if (dto.category !== undefined) {
      group.category = dto.category;
    }
    if (dto.members !== undefined) {
      const existingMembersMap = new Map(group.members.map((m) => [m.name.toLowerCase(), m]));
      const newMembers = dto.members.map((m) => {
        const existing = existingMembersMap.get(m.name.toLowerCase());
        return {
          id: existing ? existing.id : randomUUID(),
          name: m.name.trim(),
          phone: m.phone?.trim() || existing?.phone,
          linkedUserId: existing ? existing.linkedUserId : null,
          status: existing ? existing.status : ('ghost' as const),
          leftAt: existing?.leftAt ?? null,
        };
      });

      // Ensure "You" or owner is present in members
      if (!newMembers.some((m) => m.name.toLowerCase() === 'you')) {
        newMembers.unshift({
          id: randomUUID(),
          name: 'You',
          phone: undefined,
          linkedUserId: new Types.ObjectId(userId),
          status: 'registered' as const,
          leftAt: null,
        });
      }

      // Check if any deleted member has existing expenses/splits
      const newMemberNames = new Set(newMembers.map((m) => m.name.toLowerCase()));
      const expenses = await this.expenseModel.find({ groupId: group._id, ...LIVE }).exec();
      for (const exp of expenses) {
        if (!newMemberNames.has(exp.paidBy.toLowerCase())) {
          throw new BadRequestException(
            `Cannot remove "${exp.paidBy}" because they have recorded expenses in this group.`,
          );
        }
        for (const split of exp.splits) {
          if (!newMemberNames.has(split.memberName.toLowerCase())) {
            throw new BadRequestException(
              `Cannot remove "${split.memberName}" because they are part of expense splits in this group.`,
            );
          }
        }
      }

      group.members = newMembers as any;
    }

    if (!isStrongInviteCode(group.inviteCode)) {
      group.inviteCode = await this.generateUniqueInviteCode();
    }

    await group.save();

    const expenses = await this.expenseModel
      .find({ groupId: group._id, ...LIVE })
      .sort({ date: -1, createdAt: -1 })
      .exec();

    return this.assemble(group, expenses, userId, SAME_NAMES, await this.memberUpiIds([group]));
  }

  async remove(userId: string, groupId: string): Promise<void> {
    const group = await this.findOwnedGroup(userId, groupId);
    await this.expenseModel.deleteMany({ groupId: group._id }).exec();
    await group.deleteOne();
  }

  async deleteAllForUser(userId: string): Promise<void> {
    const userObjId = new Types.ObjectId(userId);
    const groups = await this.groupModel.find({ userId: userObjId }).exec();
    const groupIds = groups.map((g) => g._id);
    await this.expenseModel.deleteMany({ groupId: { $in: groupIds } }).exec();
    await this.groupModel.deleteMany({ userId: userObjId }).exec();
  }

  async addExpense(
    userId: string,
    groupId: string,
    input: AddGroupExpenseDto,
  ): Promise<PublicGroupExpense> {
    const group = await this.findGroupForUser(userId, groupId);
    const viewer = await this.viewerNames(group, userId);
    const dto: AddGroupExpenseDto = {
      ...input,
      paidBy: viewer.store(input.paidBy),
      splits: input.splits.map((s) => ({ ...s, memberName: viewer.store(s.memberName) })),
    };

    const memberNames = new Set(group.members.map((m) => m.name));
    if (!memberNames.has(dto.paidBy)) {
      throw new BadRequestException(`"${dto.paidBy}" is not a member of this group.`);
    }
    for (const split of dto.splits) {
      if (!memberNames.has(split.memberName)) {
        throw new BadRequestException(`"${split.memberName}" is not a member of this group.`);
      }
    }
    const left = new Set(group.members.filter((m) => m.leftAt).map((m) => m.name));
    const leftName = [dto.paidBy, ...dto.splits.map((s) => s.memberName)].find((m) => left.has(m));
    if (leftName) {
      throw new BadRequestException(
        `"${leftName}" has left this group and can't be added to new expenses.`,
      );
    }

    const totalAmountMinor = toMinorUnits(dto.totalAmount);
    const splitsMinor = dto.splits.map((s) => ({
      memberName: s.memberName,
      amountMinor: toMinorUnits(s.amount),
      ...(s.shares != null && s.shares >= 1 ? { shares: Math.min(99, Math.round(s.shares)) } : {}),
    }));
    const splitSum = splitsMinor.reduce((acc, s) => acc + s.amountMinor, 0);

    if (Math.abs(splitSum - totalAmountMinor) > SPLIT_SUM_TOLERANCE_MINOR) {
      throw new BadRequestException('Split amounts must add up to the total bill amount.');
    }
    const exactSplits = reconcileSplitsToTotal(splitsMinor, totalAmountMinor, dto.paidBy);

    const expense = await this.expenseModel.create({
      groupId: group._id,
      userId,
      title: dto.title,
      totalAmountMinor,
      paidBy: dto.paidBy,
      date: dto.date,
      splits: exactSplits,
      splitType: dto.splitType,
      notes: dto.notes,
    });

    const addNames = await this.notificationNames(group, userId);
    const payer = addNames.label(dto.paidBy);
    await this.broadcastGroupActivity(
      group,
      userId,
      'Group Expense Added',
      `${addNames.actor} added "${dto.title}" (${formatINR(dto.totalAmount)}${
        payer === addNames.actor ? '' : `, paid by ${payer}`
      }) in ${group.name}`,
      expense._id.toString(),
    );

    return this.toPublicExpense(expense, true, viewer);
  }

  async updateExpense(
    userId: string,
    groupId: string,
    expenseId: string,
    input: UpdateGroupExpenseDto,
  ): Promise<PublicGroupExpense> {
    const group = await this.findGroupForUser(userId, groupId);
    const viewer = await this.viewerNames(group, userId);
    const dto: UpdateGroupExpenseDto = {
      ...input,
      ...(input.paidBy !== undefined ? { paidBy: viewer.store(input.paidBy) } : {}),
      ...(input.splits !== undefined
        ? { splits: input.splits.map((s) => ({ ...s, memberName: viewer.store(s.memberName) })) }
        : {}),
    };
    const expense = await this.expenseModel
      .findOne({ _id: expenseId, groupId: group._id, ...LIVE })
      .exec();
    if (!expense) {
      throw new NotFoundException('Expense not found');
    }
    this.assertCanModifyExpense(group, expense, userId);

    const memberNames = new Set(group.members.map((m) => m.name));
    if (dto.paidBy && !memberNames.has(dto.paidBy)) {
      throw new BadRequestException(`"${dto.paidBy}" is not a member of this group.`);
    }
    if (dto.splits) {
      for (const split of dto.splits) {
        if (!memberNames.has(split.memberName)) {
          throw new BadRequestException(`"${split.memberName}" is not a member of this group.`);
        }
      }
    }

    const oldTitle = expense.title;
    const oldAmount = toMajorUnits(expense.totalAmountMinor);
    const oldPaidBy = expense.paidBy;
    const oldDate = expense.date;
    const oldSplitType = expense.splitType || 'equal';
    const oldSplits = (expense.splits || []).map((s) => ({
      memberName: s.memberName,
      amount: toMajorUnits(s.amountMinor),
    }));

    const names = await this.notificationNames(group, userId);
    const changes: string[] = [];
    // The same changes as data, for the expense's history.
    const log: ExpenseChange[] = [];

    if (dto.title !== undefined && dto.title !== oldTitle) {
      changes.push(`Title: "${oldTitle}" → "${dto.title}"`);
      log.push({ field: 'title', from: oldTitle, to: dto.title });
      expense.title = dto.title;
    }
    if (dto.totalAmount !== undefined && dto.totalAmount !== oldAmount) {
      changes.push(`Amount: ${formatINR(oldAmount)} → ${formatINR(dto.totalAmount)}`);
      log.push({ field: 'amount', from: String(oldAmount), to: String(dto.totalAmount) });
    }
    if (dto.paidBy !== undefined && dto.paidBy !== oldPaidBy) {
      changes.push(`Paid by: ${names.label(oldPaidBy)} → ${names.label(dto.paidBy)}`);
      log.push({ field: 'paidBy', from: oldPaidBy, to: dto.paidBy });
      expense.paidBy = dto.paidBy;
    }
    if (dto.date !== undefined && dto.date !== oldDate) {
      changes.push(`Date: ${oldDate} → ${dto.date}`);
      log.push({ field: 'date', from: oldDate, to: dto.date });
      expense.date = dto.date;
    }
    if (dto.splitType !== undefined && dto.splitType !== oldSplitType) {
      changes.push(`Split Type: ${oldSplitType} → ${dto.splitType}`);
      log.push({ field: 'splitType', from: oldSplitType, to: dto.splitType });
      expense.splitType = dto.splitType;
    }
    if (dto.notes !== undefined && dto.notes !== expense.notes) {
      changes.push(`Notes: ${expense.notes || 'none'} → ${dto.notes || 'none'}`);
      log.push({ field: 'notes', from: expense.notes, to: dto.notes });
      expense.notes = dto.notes;
    }

    // Shares already confirmed into someone's personal spending, by member.
    const confirmedByMember = new Map(
      (expense.splits || [])
        .filter((s) => s.confirmedTransactionId)
        .map((s) => [s.memberName, s.confirmedTransactionId as string]),
    );

    if (dto.totalAmount !== undefined || dto.splits !== undefined) {
      const totalAmountMinor =
        dto.totalAmount !== undefined ? toMinorUnits(dto.totalAmount) : expense.totalAmountMinor;
      const splitsMinor =
        dto.splits !== undefined
          ? dto.splits.map((s) => ({
              memberName: s.memberName,
              amountMinor: toMinorUnits(s.amount),
              // Keep the link, or the share would be offered (and counted) a second time.
              ...(confirmedByMember.has(s.memberName)
                ? { confirmedTransactionId: confirmedByMember.get(s.memberName) }
                : {}),
              ...(s.shares != null && s.shares >= 1
                ? { shares: Math.min(99, Math.round(s.shares)) }
                : {}),
            }))
          : expense.splits;

      const splitSum = splitsMinor.reduce((acc, s) => acc + s.amountMinor, 0);
      if (Math.abs(splitSum - totalAmountMinor) > SPLIT_SUM_TOLERANCE_MINOR) {
        throw new BadRequestException('Split amounts must add up to the total bill amount.');
      }

      if (dto.splits !== undefined) {
        const oldMap = new Map(oldSplits.map((s) => [s.memberName, s.amount]));
        const newMap = new Map(dto.splits.map((s) => [s.memberName, s.amount]));

        const splitChanges: string[] = [];
        for (const [member, newAmt] of newMap.entries()) {
          const prevAmt = oldMap.get(member);
          if (prevAmt === undefined) {
            splitChanges.push(`+${names.label(member)} added (${formatINR(newAmt)})`);
            log.push({ field: 'share', member, to: String(newAmt) });
          } else if (Math.abs(prevAmt - newAmt) > 0.01) {
            splitChanges.push(
              `${names.label(member)}: ${formatINR(prevAmt)} → ${formatINR(newAmt)}`,
            );
            log.push({ field: 'share', member, from: String(prevAmt), to: String(newAmt) });
          }
        }
        for (const [member, prevAmt] of oldMap.entries()) {
          if (!newMap.has(member)) {
            splitChanges.push(`-${names.label(member)} removed (was ${formatINR(prevAmt)})`);
            log.push({ field: 'share', member, from: String(prevAmt) });
          }
        }
        if (splitChanges.length > 0) {
          changes.push(`Splits: ${splitChanges.join(', ')}`);
        }
      }

      expense.totalAmountMinor = totalAmountMinor;
      // Only fresh splits are reconciled; stored ones are Mongoose subdocuments, left as they are.
      expense.splits = (
        dto.splits !== undefined
          ? reconcileSplitsToTotal(splitsMinor, totalAmountMinor, dto.paidBy ?? expense.paidBy)
          : splitsMinor
      ) as any;
    }

    if (log.length > 0) {
      this.addHistory(expense, 'edited', await this.storedNameOf(group, userId), log);
    }
    await expense.save();

    // Keep confirmed personal copies in step: new amount/title/date, or gone if the member left.
    const stillSplit = new Map(expense.splits.map((s) => [s.memberName, s.amountMinor]));
    const dropped: string[] = [];
    for (const [member, txId] of confirmedByMember) {
      const amountMinor = stillSplit.get(member);
      if (amountMinor === undefined) dropped.push(txId);
      else
        await this.transactionsService.syncGroupShare(txId, {
          amount: toMajorUnits(amountMinor),
          title: expense.title,
          date: expense.date,
        });
    }
    if (dropped.length) await this.transactionsService.removeGroupShares(dropped);

    const changeSummary =
      changes.length > 0
        ? `${names.actor} updated it in "${group.name}":\n• ${changes.join('\n• ')}`
        : `${names.actor} updated "${expense.title}" (${formatINR(toMajorUnits(expense.totalAmountMinor))}) in ${group.name}`;

    await this.broadcastGroupActivity(
      group,
      userId,
      `Group Expense Updated: "${expense.title}"`,
      changeSummary,
      expense._id.toString(),
    );

    return this.toPublicExpense(expense, true, viewer);
  }

  async deleteExpense(userId: string, groupId: string, expenseId: string): Promise<void> {
    const group = await this.findGroupForUser(userId, groupId);
    const expense = await this.expenseModel
      .findOne({ _id: expenseId, groupId: group._id, ...LIVE })
      .exec();
    if (!expense) {
      throw new NotFoundException('Expense not found');
    }
    // Deleting also removes members' confirmed copies, so only the owner or the adder may do it.
    this.assertCanModifyExpense(group, expense, userId);

    const title = expense.title;
    const amount = toMajorUnits(expense.totalAmountMinor);
    const paidBy = expense.paidBy;
    const splitCount = expense.splits?.length || 0;
    const confirmedIds = (expense.splits || [])
      .map((s) => s.confirmedTransactionId)
      .filter((id): id is string => Boolean(id));
    // Kept for a while so it can be restored (see DELETED_EXPENSE_KEEP_DAYS).
    expense.deletedAt = new Date();
    expense.deletedBy = await this.storedNameOf(group, userId);
    for (const split of expense.splits) split.confirmedTransactionId = undefined;
    this.addHistory(expense, 'deleted', expense.deletedBy);
    await expense.save();
    // Shares people had confirmed into their own spending go with it; after a restore they are
    // offered for confirming again.
    await this.transactionsService.removeGroupShares(confirmedIds);

    const delNames = await this.notificationNames(group, userId);
    await this.broadcastGroupActivity(
      group,
      userId,
      `Group Expense Deleted: "${title}"`,
      `${delNames.actor} deleted it from "${group.name}":\n• Amount: ${formatINR(amount)}\n• Paid by: ${delNames.label(paidBy)}\n• Involved: ${splitCount} members (balances recalculated)`,
    );
  }

  /** Expenses deleted in the last 30 days, newest deletion first. */
  async getDeletedExpenses(userId: string, groupId: string): Promise<PublicDeletedExpense[]> {
    const group = await this.findGroupForUser(userId, groupId);
    const viewer = await this.viewerNames(group, userId);
    const expenses = await this.expenseModel
      .find({ groupId: group._id, deletedAt: { $ne: null } })
      .sort({ deletedAt: -1 })
      .exec();
    return expenses.map((e) => ({
      ...this.toPublicExpense(e, this.canModifyExpense(group, e, userId), viewer),
      deletedAt: (e.deletedAt as Date).toISOString(),
      deletedBy: viewer.show(e.deletedBy ?? ''),
    }));
  }

  async restoreExpense(
    userId: string,
    groupId: string,
    expenseId: string,
  ): Promise<PublicGroupExpense> {
    const group = await this.findGroupForUser(userId, groupId);
    const expense = await this.expenseModel
      .findOne({ _id: expenseId, groupId: group._id, deletedAt: { $ne: null } })
      .exec();
    if (!expense) throw new NotFoundException('Deleted expense not found');
    this.assertCanModifyExpense(group, expense, userId);

    // Someone removed from the group since then would bring back a debt nobody can settle.
    const members = new Set(group.members.map((m) => m.name));
    const missing = [expense.paidBy, ...expense.splits.map((s) => s.memberName)].find(
      (name) => !members.has(name),
    );
    if (missing) {
      throw new ConflictException(
        `"${missing}" is no longer in this group. Add them back before restoring this expense.`,
      );
    }

    expense.deletedAt = null;
    expense.deletedBy = undefined;
    this.addHistory(expense, 'restored', await this.storedNameOf(group, userId));
    await expense.save();

    const names = await this.notificationNames(group, userId);
    await this.broadcastGroupActivity(
      group,
      userId,
      `Group Expense Restored: "${expense.title}"`,
      `${names.actor} restored it in "${group.name}" (${formatINR(toMajorUnits(expense.totalAmountMinor))}, balances recalculated)`,
      expense._id.toString(),
    );
    return this.toPublicExpense(expense, true, await this.viewerNames(group, userId));
  }

  /** Who added the expense and every change since, newest first. */
  async getExpenseHistory(
    userId: string,
    groupId: string,
    expenseId: string,
  ): Promise<PublicExpenseHistoryEntry[]> {
    const group = await this.findGroupForUser(userId, groupId);
    const expense = await this.expenseModel.findOne({ _id: expenseId, groupId: group._id }).exec();
    if (!expense) throw new NotFoundException('Expense not found');

    const { show } = await this.viewerNames(group, userId);
    const isName = (field: ExpenseChange['field']) => field === 'paidBy';
    const entries: PublicExpenseHistoryEntry[] = (expense.history ?? []).map((h) => ({
      action: h.action,
      at: h.at.toISOString(),
      by: show(h.by),
      changes: h.changes.map((c) => ({
        field: c.field,
        member: c.member && show(c.member),
        from: c.from && isName(c.field) ? show(c.from) : c.from,
        to: c.to && isName(c.field) ? show(c.to) : c.to,
      })),
    }));
    return [
      {
        action: 'created' as const,
        at: expense.createdAt.toISOString(),
        by: expense.userId
          ? show(await this.storedNameOf(group, expense.userId.toString()))
          : 'A member',
        changes: [],
      },
      ...entries,
    ].reverse();
  }

  /** The name this person has in the group as stored, or their account name if they left it. */
  private async storedNameOf(group: ExpenseGroupDocument, userId: string): Promise<string> {
    const [member] = await this.getMyMemberNames(group, userId);
    return member ?? ((await this.usersService.findById(userId))?.name?.trim() || 'A member');
  }

  private addHistory(
    expense: GroupExpenseDocument,
    action: ExpenseHistoryAction,
    by: string,
    changes: ExpenseChange[] = [],
  ): void {
    expense.history = [...(expense.history ?? []), { action, at: new Date(), by, changes }].slice(
      -MAX_HISTORY_ENTRIES,
    );
  }

  /**
   * Leaves a group someone else owns. With money still owed either way it is refused unless
   * `force` is set, which the apps send only after asking.
   */
  async leaveGroup(userId: string, groupId: string, force = false): Promise<void> {
    const group = await this.findGroupForUser(userId, groupId);
    if (group.userId.toString() === userId) {
      throw new BadRequestException(
        "You own this group, so you can't leave it. Archive or delete it.",
      );
    }
    const mine = await this.getMyMemberNames(group, userId);

    const expenses = await this.expenseModel.find({ groupId: group._id }).exec();
    let netMinor = 0;
    const onRecord = new Set<string>();
    for (const e of expenses) {
      onRecord.add(e.paidBy);
      e.splits.forEach((s) => onRecord.add(s.memberName));
      if (e.deletedAt) continue;
      if (mine.has(e.paidBy)) netMinor += e.totalAmountMinor;
      for (const s of e.splits) if (mine.has(s.memberName)) netMinor -= s.amountMinor;
    }
    if (netMinor !== 0 && !force) {
      throw new ConflictException(
        `You are not settled up in this group: ${
          netMinor > 0 ? 'you are owed' : 'you owe'
        } ${formatINR(toMajorUnits(Math.abs(netMinor)))}.`,
      );
    }

    const names = await this.notificationNames(group, userId);
    // Past expenses refer to members by name, so only a member on none of them can be removed.
    group.members = group.members.filter((m) => !mine.has(m.name) || onRecord.has(m.name));
    for (const m of group.members) {
      if (!mine.has(m.name)) continue;
      m.linkedUserId = null;
      m.status = 'ghost';
      m.leftAt = new Date();
    }
    group.archivedBy = (group.archivedBy ?? []).filter((id) => id.toString() !== userId);
    await group.save();

    await this.broadcastGroupActivity(
      group,
      userId,
      'Member Left Group',
      `${names.actor} left ${group.name}`,
    );
  }

  async setArchived(userId: string, groupId: string, archived: boolean): Promise<void> {
    const group = await this.findGroupForUser(userId, groupId);
    const userObjId = new Types.ObjectId(userId);
    await this.groupModel
      .updateOne(
        { _id: group._id },
        archived ? { $addToSet: { archivedBy: userObjId } } : { $pull: { archivedBy: userObjId } },
      )
      .exec();
  }

  async recordSettlement(
    userId: string,
    groupId: string,
    input: RecordSettlementDto,
  ): Promise<PublicGroupExpense> {
    const group = await this.findGroupForUser(userId, groupId);
    const viewer = await this.viewerNames(group, userId);
    const dto: RecordSettlementDto = {
      ...input,
      fromMember: viewer.store(input.fromMember),
      toMember: viewer.store(input.toMember),
    };
    const memberNames = new Set(group.members.map((m) => m.name));

    if (!memberNames.has(dto.fromMember) || !memberNames.has(dto.toMember)) {
      throw new BadRequestException('Both parties in a settlement must be members of this group.');
    }
    if (dto.fromMember === dto.toMember) {
      throw new BadRequestException('A settlement needs two different people.');
    }

    const amountMinor = toMinorUnits(dto.amount);
    const expense = await this.expenseModel.create({
      groupId: group._id,
      userId,
      title: `${dto.fromMember} paid ${dto.toMember}`,
      totalAmountMinor: amountMinor,
      paidBy: dto.fromMember,
      date: localDateKey(),
      splits: [{ memberName: dto.toMember, amountMinor }],
      isSettlement: true,
      settlementFrom: dto.fromMember,
      settlementTo: dto.toMember,
      notes: dto.notes ?? 'Settlement payment',
    });

    const settleNames = await this.notificationNames(group, userId);
    await this.broadcastGroupActivity(
      group,
      userId,
      'Group Settlement Recorded',
      `${settleNames.label(dto.fromMember)} paid ${settleNames.label(dto.toMember)} ${formatINR(dto.amount)} in ${group.name}`,
    );

    return this.toPublicExpense(expense, true, viewer);
  }

  async getBalances(userId: string, groupId: string): Promise<GroupBalances> {
    const group = await this.findGroupForUser(userId, groupId);
    const expenses = await this.expenseModel.find({ groupId: group._id, ...LIVE }).exec();

    const balances = new Map<string, number>();
    group.members.forEach((m) => balances.set(m.name, 0));

    let totalGroupSpendMinor = 0;
    for (const expense of expenses) {
      balances.set(expense.paidBy, (balances.get(expense.paidBy) ?? 0) + expense.totalAmountMinor);
      for (const split of expense.splits) {
        balances.set(split.memberName, (balances.get(split.memberName) ?? 0) - split.amountMinor);
      }
      if (!expense.isSettlement) totalGroupSpendMinor += expense.totalAmountMinor;
    }

    const memberBalances: MemberBalance[] = Array.from(balances.entries()).map(
      ([name, netMinor]) => ({ name, netMinor }),
    );
    // Same net balances either way; only how they're paid off differs.
    const simplified = group.simplifyDebts !== false;
    const settlements = simplified
      ? this.debtSimplificationService.simplify(memberBalances)
      : this.debtSimplificationService.pairwise(expenses);

    const { show } = await this.viewerNames(group, userId);
    return {
      groupId,
      totalGroupSpendMinor,
      members: memberBalances.map((m) => ({ ...m, name: show(m.name) })),
      settlements: settlements.map((s) => ({ ...s, from: show(s.from), to: show(s.to) })),
      simplified,
    };
  }

  /** Every one of the current user's own split lines, across every group they can access
   * (owned or joined), that hasn't yet been turned into a personal transaction. Settlements
   * are excluded — they're debt repayments, not new spend. */
  async getPendingConfirmations(userId: string): Promise<PendingGroupConfirmation[]> {
    const userObjId = new Types.ObjectId(userId);
    const groups = await this.groupModel
      .find({ $or: [{ userId: userObjId }, { 'members.linkedUserId': userObjId }] })
      .exec();
    if (groups.length === 0) return [];

    const groupIds = groups.map((g) => g._id);
    const expenses = await this.expenseModel
      .find({ groupId: { $in: groupIds }, isSettlement: { $ne: true }, ...LIVE })
      .sort({ date: -1, createdAt: -1 })
      .exec();

    const groupById = new Map(groups.map((g) => [g._id.toString(), g]));
    const pending: PendingGroupConfirmation[] = [];
    const creators = new Map<string, Promise<string>>();

    for (const expense of expenses) {
      const group = groupById.get(expense.groupId.toString());
      if (!group) continue;

      const myNames = await this.getMyMemberNames(group, userId);
      if (myNames.size === 0) continue;

      for (const split of expense.splits) {
        if (!myNames.has(split.memberName) || split.confirmedTransactionId) continue;
        const { show } = await this.viewerNames(group, userId, creators);
        pending.push({
          groupId: group._id.toString(),
          groupName: group.name,
          expenseId: expense._id.toString(),
          title: expense.title,
          date: expense.date,
          amount: toMajorUnits(split.amountMinor),
          paidBy: show(expense.paidBy),
          isPayer: expense.paidBy === split.memberName,
          suggestedCategory: GROUP_CATEGORY_SUGGESTION[group.category] ?? 'Other',
        });
      }
    }

    return pending;
  }

  /** Logs the current user's own share of a group expense as a personal transaction, then
   * marks that split confirmed so it's never double-counted. */
  async confirmExpenseSplit(
    userId: string,
    groupId: string,
    expenseId: string,
    dto: ConfirmGroupExpenseDto,
  ): Promise<PublicTransaction> {
    const group = await this.findGroupForUser(userId, groupId);
    const expense = await this.expenseModel
      .findOne({ _id: expenseId, groupId: group._id, ...LIVE })
      .exec();
    if (!expense) throw new NotFoundException('Expense not found');

    const myNames = await this.getMyMemberNames(group, userId);

    const splitIndex = expense.splits.findIndex(
      (s) => myNames.has(s.memberName) && !s.confirmedTransactionId,
    );
    if (splitIndex === -1) {
      throw new NotFoundException('No unconfirmed share of this expense belongs to you.');
    }

    const transaction = await this.transactionsService.create(userId, {
      title: expense.title,
      merchant: group.name,
      amount: toMajorUnits(expense.splits[splitIndex].amountMinor),
      type: 'expense',
      category: dto.category,
      date: expense.date,
      paymentMethod: 'Cash',
      notes: `Confirmed from group "${group.name}"${expense.notes ? ` — ${expense.notes}` : ''}`,
    });

    // Attach it only if the share is still unconfirmed, in one atomic update: a double tap or a
    // retried request would otherwise create a second personal transaction for the same share.
    const split = expense.splits[splitIndex];
    const field = `splits.${splitIndex}.confirmedTransactionId`;
    const claimed = await this.expenseModel
      .updateOne(
        {
          _id: expense._id,
          ...LIVE,
          [`splits.${splitIndex}.memberName`]: split.memberName,
          [field]: { $in: [null] }, // matches unset too
        },
        { $set: { [field]: transaction.id } },
      )
      .exec();
    if (claimed.modifiedCount !== 1) {
      await this.transactionsService.remove(userId, transaction.id);
      const fresh = await this.expenseModel.findById(expense._id).lean().exec();
      const existingId = fresh?.splits?.[splitIndex]?.confirmedTransactionId;
      if (existingId) return this.transactionsService.findOne(userId, existingId);
      throw new ConflictException('This share was changed while confirming. Please try again.');
    }

    return transaction;
  }

  /** The member name(s) in this group that represent `userId` — normally whichever member has
   * `linkedUserId` set to them. Some groups predate that linking always happening reliably at
   * creation time, so as a fallback: if this user owns the group and no member is linked to
   * them at all, treat a member literally named "You" as themselves (and heal the record so
   * this fallback isn't needed next time). */
  private async getMyMemberNames(
    group: ExpenseGroupDocument,
    userId: string,
  ): Promise<Set<string>> {
    const userObjId = new Types.ObjectId(userId);
    const linked = group.members.filter((m) => m.linkedUserId?.equals(userObjId));
    if (linked.length > 0) return new Set(linked.map((m) => m.name));

    if (group.userId.equals(userObjId)) {
      const youMember = group.members.find(
        (m) => m.name.trim().toLowerCase() === 'you' && !m.linkedUserId,
      );
      if (youMember) {
        youMember.linkedUserId = userObjId;
        youMember.status = 'registered';
        await group.save();
        return new Set([youMember.name]);
      }
    }

    return new Set();
  }

  private async findOwnedGroup(userId: string, groupId: string): Promise<ExpenseGroupDocument> {
    const group = await this.groupModel.findById(groupId).exec();
    if (!group) throw new NotFoundException('Group not found');
    if (group.userId.toString() !== userId)
      throw new ForbiddenException('You do not own this group');
    return group;
  }

  private async findGroupForUser(userId: string, groupId: string): Promise<ExpenseGroupDocument> {
    const group = await this.groupModel.findById(groupId).exec();
    if (!group) throw new NotFoundException('Group not found');
    const userObjId = new Types.ObjectId(userId);
    const isOwner = group.userId.equals(userObjId);
    const isLinked = group.members.some((m) => m.linkedUserId && m.linkedUserId.equals(userObjId));
    if (!isOwner && !isLinked) {
      throw new ForbiddenException('You do not have access to this group');
    }
    return group;
  }

  /** Group owner or whoever added the expense. Other members can view it but not change it. */
  private canModifyExpense(
    group: ExpenseGroupDocument,
    expense: GroupExpenseDocument,
    userId: string,
  ): boolean {
    const userObjId = new Types.ObjectId(userId);
    return group.userId.equals(userObjId) || Boolean(expense.userId?.equals(userObjId));
  }

  private assertCanModifyExpense(
    group: ExpenseGroupDocument,
    expense: GroupExpenseDocument,
    userId: string,
  ): void {
    if (!this.canModifyExpense(group, expense, userId)) {
      throw new ForbiddenException(
        'Only the group owner or the person who added this expense can change it',
      );
    }
  }

  private assemble(
    group: ExpenseGroupDocument,
    expenses: GroupExpenseDocument[],
    currentUserId?: string,
    names: ViewerNames = SAME_NAMES,
    upiIds: Map<string, string> = new Map(),
  ): PublicExpenseGroup {
    const userObjId = currentUserId ? new Types.ObjectId(currentUserId) : null;
    const isOwner = userObjId ? group.userId.equals(userObjId) : false;

    let currentMember = group.members.find(
      (m) => userObjId && m.linkedUserId && m.linkedUserId.equals(userObjId),
    );
    if (!currentMember && isOwner) {
      currentMember = group.members.find((m) => m.name.toLowerCase() === 'you');
    }
    const currentMemberName = currentMember ? currentMember.name : isOwner ? 'You' : '';

    return {
      id: group._id.toString(),
      name: group.name,
      category: group.category,
      inviteCode: group.inviteCode || '',
      isOwner,
      currentMemberName,
      members: group.members.map((m) => ({
        id: m.id,
        name: names.show(m.name),
        phone: m.phone,
        linkedUserId: m.linkedUserId ? m.linkedUserId.toString() : null,
        status: m.status,
        isCurrentUser: Boolean(
          (userObjId && m.linkedUserId && m.linkedUserId.equals(userObjId)) ||
          (isOwner && m.name.toLowerCase() === 'you'),
        ),
        upiId: m.linkedUserId ? upiIds.get(m.linkedUserId.toString()) : undefined,
        hasLeft: Boolean(m.leftAt),
      })),
      expenses: expenses.map((e) =>
        this.toPublicExpense(
          e,
          currentUserId ? this.canModifyExpense(group, e, currentUserId) : false,
          names,
        ),
      ),
      createdAt: group.createdAt.toISOString().split('T')[0],
      simplifyDebts: group.simplifyDebts !== false,
      archived: (group.archivedBy ?? []).some((id) => id.toString() === currentUserId),
    };
  }

  /** `canEdit` defaults to true: the single-expense responses go to the person who just added or changed it. */
  private toPublicExpense(
    doc: GroupExpenseDocument,
    canEdit = true,
    { show }: ViewerNames = SAME_NAMES,
  ): PublicGroupExpense {
    const { settlementFrom: from, settlementTo: to } = doc;
    return {
      id: doc._id.toString(),
      canEdit,
      groupId: doc.groupId.toString(),
      title:
        from && to && doc.title === `${from} paid ${to}`
          ? `${show(from)} paid ${show(to)}`
          : doc.title,
      totalAmount: toMajorUnits(doc.totalAmountMinor),
      paidBy: show(doc.paidBy),
      date: doc.date,
      splits: doc.splits.map((s) => ({
        memberName: show(s.memberName),
        amount: toMajorUnits(s.amountMinor),
        ...(s.shares != null && s.shares >= 1 ? { shares: s.shares } : {}),
        confirmedTransactionId: s.confirmedTransactionId,
      })),
      splitType: doc.splitType,
      notes: doc.notes,
      isSettlement: doc.isSettlement,
      settlementFrom: from && show(from),
      settlementTo: to && show(to),
    };
  }
}
