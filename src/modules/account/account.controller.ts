import { Body, Controller, Delete, HttpCode, HttpStatus } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { CurrentUser, CurrentUserPayload } from '@/common/decorators/current-user.decorator';
import { AccountService } from './account.service';
import { DeleteAccountDto } from './dto/delete-account.dto';

@Controller('account')
export class AccountController {
  constructor(private readonly accountService: AccountService) {}

  /** Wipes all financial data but keeps the login. */
  @Delete('data')
  @HttpCode(HttpStatus.OK)
  async deleteAllData(@CurrentUser() user: CurrentUserPayload) {
    await this.accountService.deleteAllData(user.userId);
    return { success: true };
  }

  /** Deletes the account itself, with all its data and sessions. Needs the current password. */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Delete()
  @HttpCode(HttpStatus.OK)
  async deleteAccount(@CurrentUser() user: CurrentUserPayload, @Body() dto: DeleteAccountDto) {
    await this.accountService.deleteAccount(user.userId, dto.password);
    return { success: true };
  }
}
