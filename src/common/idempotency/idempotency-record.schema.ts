import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';

export type IdempotencyRecordDocument = HydratedDocument<IdempotencyRecord>;

/** How long a write's key is remembered; the app drops queued writes older than 30 days. */
export const IDEMPOTENCY_TTL_SECONDS = 35 * 24 * 60 * 60;

/**
 * One write sent with an `Idempotency-Key` header. A repeat of the same key by the same user gets
 * the stored response instead of running the write again (e.g. an offline change re-sent after
 * its first response was lost).
 */
@Schema({ timestamps: true })
export class IdempotencyRecord {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  userId!: Types.ObjectId;

  @Prop({ required: true })
  key!: string;

  @Prop({ required: true })
  method!: string;

  @Prop({ required: true })
  path!: string;

  /** 'pending' while the first request runs; 'done' once its response is stored. */
  @Prop({ required: true, enum: ['pending', 'done'] })
  state!: 'pending' | 'done';

  @Prop({ type: MongooseSchema.Types.Mixed })
  response?: unknown;

  declare createdAt: Date;
  declare updatedAt: Date;
}

export const IdempotencyRecordSchema = SchemaFactory.createForClass(IdempotencyRecord);
IdempotencyRecordSchema.index({ userId: 1, key: 1 }, { unique: true });
IdempotencyRecordSchema.index({ createdAt: 1 }, { expireAfterSeconds: IDEMPOTENCY_TTL_SECONDS });
