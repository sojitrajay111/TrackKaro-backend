import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';

import { CurrentUser, CurrentUserPayload } from '@/common/decorators/current-user.decorator';
import { ParseObjectIdPipe } from '@/common/pipes/parse-object-id.pipe';
import { CreateKhataEntryDto } from './dto/create-khata-entry.dto';
import { QueryKhataDto } from './dto/query-khata.dto';
import { SettleAllDto } from './dto/settle-all.dto';
import { SplitWithFriendsDto } from './dto/split-with-friends.dto';
import { UpdateKhataEntryDto } from './dto/update-khata-entry.dto';
import { KhataService } from './khata.service';

@Controller('khata')
export class KhataController {
  constructor(private readonly khataService: KhataService) {}

  @Get()
  findAll(@CurrentUser() user: CurrentUserPayload, @Query() query: QueryKhataDto) {
    return this.khataService.findAll(user.userId, query);
  }

  @Post()
  create(@CurrentUser() user: CurrentUserPayload, @Body() dto: CreateKhataEntryDto) {
    return this.khataService.create(user.userId, dto);
  }

  /** One expense split with friends, without a group. */
  @Post('split')
  splitWithFriends(@CurrentUser() user: CurrentUserPayload, @Body() dto: SplitWithFriendsDto) {
    return this.khataService.splitWithFriends(user.userId, dto);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: UpdateKhataEntryDto,
  ) {
    return this.khataService.update(user.userId, id, dto);
  }

  @Patch(':id/toggle')
  toggleStatus(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.khataService.toggleStatus(user.userId, id);
  }

  @Post('settle-all')
  @HttpCode(HttpStatus.OK)
  settleAll(@CurrentUser() user: CurrentUserPayload, @Body() dto: SettleAllDto) {
    return this.khataService.settleAllForPerson(user.userId, dto.personName);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    await this.khataService.remove(user.userId, id);
  }
}
