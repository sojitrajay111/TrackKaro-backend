import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import { AdminGuard } from '@/common/guards/admin.guard';
import { AdminService } from './admin.service';
import { QueryAdminUsersDto } from './dto/query-admin-users.dto';

/** The owner's private page. Read-only: nothing here changes anyone's account. */
@UseGuards(AdminGuard)
@Controller('admin')
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('overview')
  overview() {
    return this.adminService.overview();
  }

  @Get('users')
  users(@Query() query: QueryAdminUsersDto) {
    return this.adminService.users(query);
  }
}
