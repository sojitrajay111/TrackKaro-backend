import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';

import { Public } from '@/common/decorators/public.decorator';

@Controller()
export class HealthController {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  @Public()
  @Get()
  root() {
    return {
      name: 'TrackKaro API',
      status: 'ok',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    };
  }

  @Public()
  @Get('health')
  check() {
    // 1 = connected. Anything else means the API is up but can't serve data, so monitors should
    // see a failure (503) rather than a healthy 200.
    const database = this.connection.readyState === 1 ? 'ok' : 'down';
    const body = {
      status: database === 'ok' ? 'ok' : 'degraded',
      database,
      timestamp: new Date().toISOString(),
    };
    if (database !== 'ok') throw new ServiceUnavailableException(body);
    return body;
  }
}
