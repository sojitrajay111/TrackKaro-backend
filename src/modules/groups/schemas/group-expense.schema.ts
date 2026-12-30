import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';

export const GROUP_SPLIT_TYPES = ['equal', 'shares', 'exact', 'percentage'] as const;
export type GroupSplitType = (typeof GROUP_SPLIT_TYPES)[number];

@Schema({ _id: false })
export class GroupExpenseSplit {
  @Prop({ required: true })
  memberName!: string;

  @Prop({ required: true })
  amountMinor!: number;

  /** Equal split weight (1 = one portion, 2 = double share). Optional for legacy rows. */
  @Prop({ min: 1, max: 99 })
  shares?: number;

  /** Set once this member has confirmed their share and it's been logged as a personal
   * transaction — points at that Transaction's id so it's never double-confirmed. */
  @Prop()
  confirmedTransactionId?: string;
}

export const GroupExpenseSplitSchema = SchemaFactory.createForClass(GroupExpenseSplit);

export const EXPENSE_HISTORY_ACTIONS = ['edited', 'deleted', 'restored'] as const;
export type ExpenseHistoryAction = (typeof EXPENSE_HISTORY_ACTIONS)[number];

export const EXPENSE_CHANGE_FIELDS = [
  'title',
  'amount',
  'paidBy',
  'date',
  'splitType',
  'notes',
  'share',
] as const;
export type ExpenseChangeField = (typeof EXPENSE_CHANGE_FIELDS)[number];

/** One changed field. Values are stored raw (paise, member names) so each app can word them. */
@Schema({ _id: false })
export class ExpenseChange {
  @Prop({ required: true, enum: EXPENSE_CHANGE_FIELDS })
  field!: ExpenseChangeField;

  /** Whose share changed, for `share`. */
  @Prop()
  member?: string;

  @Prop()
  from?: string;

  @Prop()
  to?: string;
}

const ExpenseChangeSchema = SchemaFactory.createForClass(ExpenseChange);

@Schema({ _id: false })
export class ExpenseHistoryEntry {
  @Prop({ required: true, enum: EXPENSE_HISTORY_ACTIONS })
  action!: ExpenseHistoryAction;

  @Prop({ required: true })
  at!: Date;

  /** Member name as stored in the group ("You" for the creator). */
  @Prop({ required: true })
  by!: string;

  @Prop({ type: [ExpenseChangeSchema], default: [] })
  changes!: ExpenseChange[];
}

const ExpenseHistoryEntrySchema = SchemaFactory.createForClass(ExpenseHistoryEntry);

/** Deleted expenses can be restored for this long, then MongoDB removes them. */
export const DELETED_EXPENSE_KEEP_DAYS = 30;

export type GroupExpenseDocument = HydratedDocument<GroupExpense>;

@Schema({ timestamps: true })
export class GroupExpense {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'ExpenseGroup', required: true, index: true })
  groupId!: Types.ObjectId;

  // Denormalized for straightforward user-scoped queries without a join back to the group.
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, index: true })
  userId!: Types.ObjectId;

  @Prop({ required: true, trim: true })
  title!: string;

  @Prop({ required: true })
  totalAmountMinor!: number;

  @Prop({ required: true })
  paidBy!: string;

  @Prop({ required: true })
  date!: string;

  @Prop({ type: [GroupExpenseSplitSchema], required: true })
  splits!: GroupExpenseSplit[];

  @Prop({ enum: GROUP_SPLIT_TYPES })
  splitType?: GroupSplitType;

  @Prop()
  notes?: string;

  @Prop({ default: false })
  isSettlement?: boolean;

  @Prop()
  settlementFrom?: string;

  @Prop()
  settlementTo?: string;

  /** Newest last, capped by the service. */
  @Prop({ type: [ExpenseHistoryEntrySchema], default: [] })
  history!: ExpenseHistoryEntry[];

  /** Set when deleted: every normal query leaves these out (see LIVE in groups.service). */
  @Prop({ type: Date, default: null })
  deletedAt?: Date | null;

  @Prop()
  deletedBy?: string;

  declare createdAt: Date;
}

export const GroupExpenseSchema = SchemaFactory.createForClass(GroupExpense);

GroupExpenseSchema.index({ groupId: 1, date: -1 });
// Only documents where `deletedAt` is a date expire; live ones hold null.
GroupExpenseSchema.index(
  { deletedAt: 1 },
  { expireAfterSeconds: DELETED_EXPENSE_KEEP_DAYS * 24 * 60 * 60 },
);
