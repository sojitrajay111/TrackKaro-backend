import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcrypt';
import { Model, Types } from 'mongoose';

import {
  PasswordResetOtp,
  PasswordResetOtpDocument,
} from '@/modules/auth/schemas/password-reset-otp.schema';
import { RefreshToken, RefreshTokenDocument } from '@/modules/auth/schemas/refresh-token.schema';
import { BudgetsService } from '@/modules/budgets/budgets.service';
import { DealsService } from '@/modules/deals/deals.service';
import { DealAlert, DealAlertDocument } from '@/modules/deals/schemas/deal-alert.schema';
import { DealClick, DealClickDocument } from '@/modules/deals/schemas/deal-click.schema';
import { GroupsService } from '@/modules/groups/groups.service';
import {
  ExpenseGroup,
  ExpenseGroupDocument,
} from '@/modules/groups/schemas/expense-group.schema';
import { KhataService } from '@/modules/khata/khata.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { RemindersService } from '@/modules/reminders/reminders.service';
import { SubscriptionsService } from '@/modules/subscriptions/subscriptions.service';
import { TasksService } from '@/modules/tasks/tasks.service';
import { TransactionsService } from '@/modules/transactions/transactions.service';
import { User, UserDocument } from '@/modules/users/schemas/user.schema';

/**
 * Account-wide actions that span every domain:
 * - `deleteAllData`: wipes the user's financial data but keeps the login ("start fresh").
 * - `deleteAccount`: deletes the data, every login session, and the user itself (store policy).
 *
 * Steps run in an order that is safe to retry: data first, the User document last. If something
 * fails halfway, the account still exists and the user can simply delete again.
 */
@Injectable()
export class AccountService {
  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly budgetsService: BudgetsService,
    private readonly khataService: KhataService,
    private readonly groupsService: GroupsService,
    private readonly remindersService: RemindersService,
    private readonly subscriptionsService: SubscriptionsService,
    private readonly tasksService: TasksService,
    private readonly dealsService: DealsService,
    private readonly notificationsService: NotificationsService,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(RefreshToken.name) private readonly refreshTokenModel: Model<RefreshTokenDocument>,
    @InjectModel(PasswordResetOtp.name)
    private readonly passwordResetOtpModel: Model<PasswordResetOtpDocument>,
    @InjectModel(DealAlert.name) private readonly dealAlertModel: Model<DealAlertDocument>,
    @InjectModel(DealClick.name) private readonly dealClickModel: Model<DealClickDocument>,
    @InjectModel(ExpenseGroup.name) private readonly groupModel: Model<ExpenseGroupDocument>,
  ) {}

  async deleteAllData(userId: string): Promise<void> {
    const userObjId = new Types.ObjectId(userId);
    await Promise.all([
      this.transactionsService.deleteAllForUser(userId),
      this.budgetsService.deleteAllForUser(userId),
      this.khataService.deleteAllForUser(userId),
      this.groupsService.deleteAllForUser(userId),
      this.remindersService.deleteAllForUser(userId),
      this.subscriptionsService.deleteAllForUser(userId),
      this.tasksService.deleteAllForUser(userId),
      this.dealsService.deleteAllForUser(userId),
      this.notificationsService.clearAll(userId),
      this.dealAlertModel.deleteMany({ userId: userObjId }).exec(),
      this.dealClickModel.deleteMany({ userId: userObjId }).exec(),
    ]);
  }

  /** Permanently deletes the account. The password is asked again so a stolen session can't do it. */
  async deleteAccount(userId: string, password: string): Promise<void> {
    const user = await this.userModel.findById(userId).exec();
    if (!user) throw new NotFoundException('Account not found');
    const passwordMatches = await bcrypt.compare(password, user.passwordHash);
    // 403, not 401: the session is fine, and a 401 would make the app try to renew it.
    if (!passwordMatches) throw new ForbiddenException('Incorrect password');

    const userObjId = new Types.ObjectId(userId);

    await this.deleteAllData(userId);

    // Groups owned by other people keep their history; this user's member slot becomes a
    // plain name again, so nobody can reach the deleted account through it.
    await this.groupModel
      .updateMany(
        { 'members.linkedUserId': userObjId },
        { $set: { 'members.$[me].linkedUserId': null, 'members.$[me].status': 'ghost' } },
        { arrayFilters: [{ 'me.linkedUserId': userObjId }] },
      )
      .exec();

    await Promise.all([
      this.refreshTokenModel.deleteMany({ userId: userObjId }).exec(),
      this.passwordResetOtpModel.deleteMany({ email: user.email }).exec(),
    ]);

    // Last: also removes the stored push tokens, which live on the user document.
    await this.userModel.deleteOne({ _id: userObjId }).exec();
  }
}
