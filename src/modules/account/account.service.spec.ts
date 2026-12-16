import { ForbiddenException, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { Types } from 'mongoose';

import { AccountService } from './account.service';

const exec = (value: unknown = {}) => ({ exec: jest.fn().mockResolvedValue(value) });

function build(user: { _id: Types.ObjectId; email: string; passwordHash: string } | null) {
  const calls: string[] = [];
  const domain = (name: string) => ({
    deleteAllForUser: jest.fn(async () => {
      calls.push(name);
    }),
  });
  const model = (name: string) => ({
    deleteMany: jest.fn(() => {
      calls.push(`${name}.deleteMany`);
      return exec();
    }),
    deleteOne: jest.fn(() => {
      calls.push(`${name}.deleteOne`);
      return exec();
    }),
    updateMany: jest.fn(() => {
      calls.push(`${name}.updateMany`);
      return exec();
    }),
    findById: jest.fn(() => exec(user)),
  });

  const users = model('users');
  const groups = model('groups');
  const service = new AccountService(
    domain('transactions') as any,
    domain('budgets') as any,
    domain('khata') as any,
    domain('groupsOwned') as any,
    domain('reminders') as any,
    domain('subscriptions') as any,
    domain('tasks') as any,
    domain('deals') as any,
    { clearAll: jest.fn(async () => calls.push('notifications')) } as any,
    users as any,
    model('refreshTokens') as any,
    model('otps') as any,
    model('dealAlerts') as any,
    model('dealClicks') as any,
    groups as any,
  );
  return { service, calls, users, groups };
}

describe('AccountService.deleteAccount', () => {
  const id = new Types.ObjectId();
  let user: { _id: Types.ObjectId; email: string; passwordHash: string };

  beforeAll(async () => {
    user = { _id: id, email: 'a@b.com', passwordHash: await bcrypt.hash('right-pass', 4) };
  });

  it('deletes every collection, unlinks from other groups, and removes the user last', async () => {
    const { service, calls, groups } = build(user);
    await service.deleteAccount(id.toString(), 'right-pass');

    for (const name of [
      'transactions',
      'budgets',
      'khata',
      'groupsOwned',
      'reminders',
      'subscriptions',
      'tasks',
      'deals',
      'notifications',
      'dealAlerts.deleteMany',
      'dealClicks.deleteMany',
      'groups.updateMany',
      'refreshTokens.deleteMany',
      'otps.deleteMany',
      'users.deleteOne',
    ]) {
      expect(calls).toContain(name);
    }
    expect(calls[calls.length - 1]).toBe('users.deleteOne');

    const [, update, options] = groups.updateMany.mock.calls[0] as unknown as [
      unknown,
      { $set: Record<string, unknown> },
      { arrayFilters: unknown[] },
    ];
    expect(update.$set).toEqual({
      'members.$[me].linkedUserId': null,
      'members.$[me].status': 'ghost',
    });
    expect(options.arrayFilters).toHaveLength(1);
  });

  it('refuses a wrong password and deletes nothing', async () => {
    const { service, calls } = build(user);
    await expect(service.deleteAccount(id.toString(), 'wrong')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(calls).toHaveLength(0);
  });

  it('reports a missing account', async () => {
    const { service } = build(null);
    await expect(service.deleteAccount(id.toString(), 'x')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
