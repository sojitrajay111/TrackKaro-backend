import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import {
  PasswordResetOtp,
  PasswordResetOtpSchema,
} from '@/modules/auth/schemas/password-reset-otp.schema';
import { RefreshToken, RefreshTokenSchema } from '@/modules/auth/schemas/refresh-token.schema';
import { BudgetsModule } from '@/modules/budgets/budgets.module';
import { DealsModule } from '@/modules/deals/deals.module';
import { DealAlert, DealAlertSchema } from '@/modules/deals/schemas/deal-alert.schema';
import { DealClick, DealClickSchema } from '@/modules/deals/schemas/deal-click.schema';
import { GroupsModule } from '@/modules/groups/groups.module';
import { ExpenseGroup, ExpenseGroupSchema } from '@/modules/groups/schemas/expense-group.schema';
import { KhataModule } from '@/modules/khata/khata.module';
import { NotificationsModule } from '@/modules/notifications/notifications.module';
import { RemindersModule } from '@/modules/reminders/reminders.module';
import { SubscriptionsModule } from '@/modules/subscriptions/subscriptions.module';
import { TasksModule } from '@/modules/tasks/tasks.module';
import { TransactionsModule } from '@/modules/transactions/transactions.module';
import { User, UserSchema } from '@/modules/users/schemas/user.schema';
import { AccountController } from './account.controller';
import { AccountService } from './account.service';

@Module({
  imports: [
    TransactionsModule,
    BudgetsModule,
    KhataModule,
    GroupsModule,
    RemindersModule,
    SubscriptionsModule,
    TasksModule,
    DealsModule,
    NotificationsModule,
    // Collections that have no service-level "delete for user" of their own.
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: RefreshToken.name, schema: RefreshTokenSchema },
      { name: PasswordResetOtp.name, schema: PasswordResetOtpSchema },
      { name: DealAlert.name, schema: DealAlertSchema },
      { name: DealClick.name, schema: DealClickSchema },
      { name: ExpenseGroup.name, schema: ExpenseGroupSchema },
    ]),
  ],
  controllers: [AccountController],
  providers: [AccountService],
})
export class AccountModule {}
