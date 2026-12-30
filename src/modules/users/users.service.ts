import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import { CustomCategory, User, UserDocument } from './schemas/user.schema';
import { UpdateProfileDto } from './dto/update-profile.dto';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  phone?: string;
  upiId?: string;
  gender?: 'male' | 'female' | 'other' | 'unspecified';
  customCategories?: CustomCategory[];
}

@Injectable()
export class UsersService {
  constructor(@InjectModel(User.name) private readonly userModel: Model<UserDocument>) {}

  async findByEmail(email: string): Promise<UserDocument | null> {
    return this.userModel.findOne({ email: email.toLowerCase().trim() }).exec();
  }

  /** Forget every device push token (used by "log out of all devices"). */
  async clearPushTokens(userId: string): Promise<void> {
    await this.userModel.updateOne({ _id: userId }, { $set: { fcmTokens: [] } }).exec();
  }

  async findById(id: string | Types.ObjectId): Promise<UserDocument | null> {
    return this.userModel.findById(id).exec();
  }

  /** UPI IDs of these users, keyed by user id. People without one are left out. */
  async upiIdsFor(userIds: string[]): Promise<Map<string, string>> {
    if (userIds.length === 0) return new Map();
    const users = await this.userModel
      .find({ _id: { $in: [...new Set(userIds)] }, upiId: { $nin: [null, ''] } })
      .select('upiId')
      .lean()
      .exec();
    return new Map(users.map((u) => [u._id.toString(), u.upiId as string]));
  }

  async create(data: {
    email: string;
    passwordHash: string;
    name: string;
    phone?: string;
  }): Promise<UserDocument> {
    return this.userModel.create(data);
  }

  async updateProfile(userId: string, patch: UpdateProfileDto): Promise<UserDocument> {
    const updateData: UpdateProfileDto = { ...patch };
    if (updateData.customCategories) {
      const seen = new Set<string>();
      updateData.customCategories = updateData.customCategories
        .map((c) => ({
          name: c.name.trim(),
          ...(c.icon ? { icon: c.icon.trim() } : {}),
          ...(c.color ? { color: c.color.trim() } : {}),
        }))
        .filter((c) => {
          if (!c.name) return false;
          const key = c.name.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    }
    const user = await this.userModel.findByIdAndUpdate(userId, updateData, { new: true }).exec();
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  toPublicUser(user: UserDocument): PublicUser {
    return {
      id: user._id.toString(),
      email: user.email,
      name: user.name,
      phone: user.phone,
      upiId: user.upiId || undefined,
      gender: user.gender ?? 'unspecified',
      customCategories: (user.customCategories ?? []).map((c) => ({
        name: c.name,
        ...(c.icon ? { icon: c.icon } : {}),
        ...(c.color ? { color: c.color } : {}),
      })),
    };
  }
}
