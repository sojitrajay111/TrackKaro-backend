import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';

export type NotificationDocument = HydratedDocument<Notification>;

export const NOTIFICATION_TYPES = ['bill', 'deal', 'price_drop', 'insight', 'activity'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** What a notification is about, so the app can open that item when it's tapped. */
export const NOTIFICATION_ENTITY_TYPES = [
  'transaction',
  'khata',
  'group',
  'groupExpense',
  'reminder',
  'subscription',
  'task',
  'budget',
  'deal',
] as const;
export type NotificationEntityType = (typeof NOTIFICATION_ENTITY_TYPES)[number];

/** Optional link from a notification to the item it's about (missing on older notifications). */
export interface NotificationTarget {
  entityType?: NotificationEntityType;
  /** Id of the item, or for `budget` the category name. */
  entityId?: string;
  /** Group the item belongs to (`group` / `groupExpense`). */
  groupId?: string;
}

@Schema({ timestamps: true })
export class Notification {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true, index: true })
  userId!: Types.ObjectId;

  @Prop({ required: true })
  title!: string;

  @Prop({ required: true })
  message!: string;

  @Prop({ required: true, enum: NOTIFICATION_TYPES })
  type!: NotificationType;

  @Prop({ default: false })
  read!: boolean;

  @Prop({ enum: NOTIFICATION_ENTITY_TYPES })
  entityType?: NotificationEntityType;

  @Prop()
  entityId?: string;

  @Prop()
  groupId?: string;

  declare createdAt: Date;
}

export const NotificationSchema = SchemaFactory.createForClass(Notification);

NotificationSchema.index({ userId: 1, createdAt: -1 });
