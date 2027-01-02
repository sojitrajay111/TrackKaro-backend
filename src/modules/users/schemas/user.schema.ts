import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type UserDocument = HydratedDocument<User>;

@Schema({ timestamps: true })
export class User {
  @Prop({ required: true, unique: true, lowercase: true, trim: true })
  email!: string;

  @Prop({ required: true })
  passwordHash!: string;

  @Prop({ required: true, trim: true })
  name!: string;

  @Prop({ trim: true })
  phone?: string;

  /** UPI ID (name@bank) people in the same groups can pay to. */
  @Prop({ trim: true })
  upiId?: string;

  /** Optional — used for deal browse suggestions (Amazon search queries). */
  @Prop({ enum: ['male', 'female', 'other', 'unspecified'], default: 'unspecified' })
  gender?: 'male' | 'female' | 'other' | 'unspecified';

  /** May open the admin page. Set only by `npm run seed:admin`; never accept it from a request. */
  @Prop()
  isAdmin?: boolean;

  /** FCM registration tokens, one per device that allowed notifications (newest last). */
  @Prop({
    type: [{ token: String, platform: String, updatedAt: Date, _id: false }],
    default: [],
  })
  fcmTokens!: FcmToken[];

  /** User-defined custom spending categories synced across devices. */
  @Prop({
    type: [{ name: String, icon: String, color: String, _id: false }],
    default: [],
  })
  customCategories!: CustomCategory[];
}

export interface CustomCategory {
  name: string;
  icon?: string;
  color?: string;
}

export const PUSH_PLATFORMS = ['android', 'ios'] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

export interface FcmToken {
  token: string;
  platform: PushPlatform;
  updatedAt: Date;
}

export const UserSchema = SchemaFactory.createForClass(User);
