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
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { CurrentUser, CurrentUserPayload } from '@/common/decorators/current-user.decorator';
import { ParseObjectIdPipe } from '@/common/pipes/parse-object-id.pipe';
import { AddGroupExpenseDto } from './dto/add-group-expense.dto';
import { ArchiveGroupDto } from './dto/archive-group.dto';
import { ConfirmGroupExpenseDto } from './dto/confirm-group-expense.dto';
import { CreateGroupDto } from './dto/create-group.dto';
import { JoinGroupDto } from './dto/join-group.dto';
import { LeaveGroupDto } from './dto/leave-group.dto';
import { UpdateGroupDto } from './dto/update-group.dto';
import { UpdateGroupExpenseDto } from './dto/update-group-expense.dto';
import { RecordSettlementDto } from './dto/record-settlement.dto';
import { GroupsService } from './groups.service';

/** Invite lookups are the only way in to someone else's group, so keep guessing slow. */
const INVITE_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

@Controller('groups')
export class GroupsController {
  constructor(private readonly groupsService: GroupsService) {}

  @Get()
  findAll(@CurrentUser() user: CurrentUserPayload) {
    return this.groupsService.findAll(user.userId);
  }

  @Get('pending-confirmations')
  getPendingConfirmations(@CurrentUser() user: CurrentUserPayload) {
    return this.groupsService.getPendingConfirmations(user.userId);
  }

  @Throttle(INVITE_THROTTLE)
  @Get('invite/:code')
  previewInvite(@Param('code') code: string) {
    return this.groupsService.previewInvite(code);
  }

  @Throttle(INVITE_THROTTLE)
  @Post('join')
  join(@CurrentUser() user: CurrentUserPayload, @Body() dto: JoinGroupDto) {
    return this.groupsService.joinGroup(user.userId, dto);
  }

  @Post()
  create(@CurrentUser() user: CurrentUserPayload, @Body() dto: CreateGroupDto) {
    return this.groupsService.create(user.userId, dto);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: UpdateGroupDto,
  ) {
    return this.groupsService.update(user.userId, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    await this.groupsService.remove(user.userId, id);
  }

  @Post(':id/expenses')
  addExpense(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: AddGroupExpenseDto,
  ) {
    return this.groupsService.addExpense(user.userId, id, dto);
  }

  @Patch(':id/expenses/:expenseId')
  updateExpense(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('expenseId', ParseObjectIdPipe) expenseId: string,
    @Body() dto: UpdateGroupExpenseDto,
  ) {
    return this.groupsService.updateExpense(user.userId, id, expenseId, dto);
  }

  @Delete(':id/expenses/:expenseId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteExpense(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('expenseId', ParseObjectIdPipe) expenseId: string,
  ) {
    await this.groupsService.deleteExpense(user.userId, id, expenseId);
  }

  @Get(':id/deleted-expenses')
  getDeletedExpenses(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.groupsService.getDeletedExpenses(user.userId, id);
  }

  @Post(':id/expenses/:expenseId/restore')
  @HttpCode(HttpStatus.OK)
  restoreExpense(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('expenseId', ParseObjectIdPipe) expenseId: string,
  ) {
    return this.groupsService.restoreExpense(user.userId, id, expenseId);
  }

  @Get(':id/expenses/:expenseId/history')
  getExpenseHistory(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('expenseId', ParseObjectIdPipe) expenseId: string,
  ) {
    return this.groupsService.getExpenseHistory(user.userId, id, expenseId);
  }

  @Post(':id/leave')
  @HttpCode(HttpStatus.NO_CONTENT)
  async leave(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: LeaveGroupDto,
  ) {
    await this.groupsService.leaveGroup(user.userId, id, dto.force === true);
  }

  @Post(':id/archive')
  @HttpCode(HttpStatus.NO_CONTENT)
  async archive(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: ArchiveGroupDto,
  ) {
    await this.groupsService.setArchived(user.userId, id, dto.archived);
  }

  @Post(':id/settlements')
  recordSettlement(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: RecordSettlementDto,
  ) {
    return this.groupsService.recordSettlement(user.userId, id, dto);
  }

  @Get(':id/balances')
  getBalances(@CurrentUser() user: CurrentUserPayload, @Param('id', ParseObjectIdPipe) id: string) {
    return this.groupsService.getBalances(user.userId, id);
  }

  @Post(':id/expenses/:expenseId/confirm')
  confirmExpenseSplit(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseObjectIdPipe) id: string,
    @Param('expenseId', ParseObjectIdPipe) expenseId: string,
    @Body() dto: ConfirmGroupExpenseDto,
  ) {
    return this.groupsService.confirmExpenseSplit(user.userId, id, expenseId, dto);
  }
}
