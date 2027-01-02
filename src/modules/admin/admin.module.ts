import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { RefreshToken, RefreshTokenSchema } from '@/modules/auth/schemas/refresh-token.schema';
import { DealAlert, DealAlertSchema } from '@/modules/deals/schemas/deal-alert.schema';
import { DealClick, DealClickSchema } from '@/modules/deals/schemas/deal-click.schema';
import { ExpenseGroup, ExpenseGroupSchema } from '@/modules/groups/schemas/expense-group.schema';
import { KhataEntry, KhataEntrySchema } from '@/modules/khata/schemas/khata-entry.schema';
import { Transaction, TransactionSchema } from '@/modules/transactions/schemas/transaction.schema';
import { User, UserSchema } from '@/modules/users/schemas/user.schema';
import { UsersModule } from '@/modules/users/users.module';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';

@Module({
  imports: [
    UsersModule,
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: RefreshToken.name, schema: RefreshTokenSchema },
      { name: Transaction.name, schema: TransactionSchema },
      { name: KhataEntry.name, schema: KhataEntrySchema },
      { name: ExpenseGroup.name, schema: ExpenseGroupSchema },
      { name: DealAlert.name, schema: DealAlertSchema },
      { name: DealClick.name, schema: DealClickSchema },
    ]),
  ],
  controllers: [AdminController],
  providers: [AdminService],
})
export class AdminModule {}
