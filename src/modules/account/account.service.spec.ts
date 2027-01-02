import { ForbiddenException, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { Types } from 'mongoose';

import { AccountService } from './account.service';

const exec = (value: unknown = {}) => ({ exec: jest.fn().mockResolvedValue(value) });

function build(user: { _id: Types.ObjectId; email: string; passwordHash: string } | null) {
  const calls: string[] = [];
  const domains: Record<string, { deleteAllForUser: jest.Mock }> = {};
  const models: Record<string, Record<string, jest.Mock>> = {};

  const domain = (name: string) =>
    (domains[name] = {
      deleteAllForUser: jest.fn(async () => {
        calls.push(name);
      }),
    });
  const model = (name: string) =>
    (models[name] = {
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

  const notifications = {
    clearAll: jest.fn(async () => {
      calls.push('notifications');
    }),
  };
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
    notifications as any,
    users as any,
    model('refreshTokens') as any,
    model('otps') as any,
    model('dealAlerts') as any,
    model('dealClicks') as any,
    groups as any,
  );
  return { service, calls, users, groups, domains, models, notifications };
}

const DOMAINS = [
  'transactions',
  'budgets',
  'khata',
  'groupsOwned',
  'reminders',
  'subscriptions',
  'tasks',
  'deals',
];

/**
 * Applies the `updateMany` that `deleteAccount` sends to a plain group object the way MongoDB
 * would ($set with `$[me]` + arrayFilters), so the ghost conversion is checked on real data.
 */
function applyGhostUpdate(
  group: { members: { name: string; linkedUserId: Types.ObjectId | null; status: string }[] },
  filter: Record<string, unknown>,
  update: { $set: Record<string, unknown> },
  options: { arrayFilters: Record<string, unknown>[] },
) {
  const target = filter['members.linkedUserId'];
  if (!group.members.some((m) => m.linkedUserId && String(m.linkedUserId) === String(target))) {
    return;
  }
  const meId = options.arrayFilters[0]['me.linkedUserId'];
  for (const m of group.members) {
    if (!m.linkedUserId || String(m.linkedUserId) !== String(meId)) continue;
    m.linkedUserId = update.$set['members.$[me].linkedUserId'] as null;
    m.status = update.$set['members.$[me].status'] as string;
  }
}

describe('AccountService.deleteAllData', () => {
  const id = new Types.ObjectId();

  it('wipes every domain for this user only and keeps the login', async () => {
    const { service, calls, domains, models, notifications } = build(null);
    await service.deleteAllData(id.toString());

    for (const name of DOMAINS) {
      expect(domains[name].deleteAllForUser).toHaveBeenCalledWith(id.toString());
    }
    expect(notifications.clearAll).toHaveBeenCalledWith(id.toString());

    for (const name of ['dealAlerts', 'dealClicks']) {
      const [filter] = models[name].deleteMany.mock.calls[0] as unknown as [
        { userId: Types.ObjectId },
      ];
      expect(filter.userId).toBeInstanceOf(Types.ObjectId);
      expect(filter.userId.equals(id)).toBe(true);
    }

    // "Start fresh" keeps the account, its sessions and its links in other people's groups.
    expect(calls).not.toContain('users.deleteOne');
    expect(calls).not.toContain('refreshTokens.deleteMany');
    expect(calls).not.toContain('otps.deleteMany');
    expect(calls).not.toContain('groups.updateMany');
    expect(models.users.findById).not.toHaveBeenCalled();
  });

  it('fails (and lets the caller retry) if any domain wipe fails', async () => {
    const { service, domains } = build(null);
    domains.khata.deleteAllForUser.mockRejectedValueOnce(new Error('db down'));
    await expect(service.deleteAllData(id.toString())).rejects.toThrow('db down');
  });
});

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
      ...DOMAINS,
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

  it('wipes all data before unlinking, and unlinks before removing sessions and the user', async () => {
    const { service, calls } = build(user);
    await service.deleteAccount(id.toString(), 'right-pass');

    const unlinkAt = calls.indexOf('groups.updateMany');
    for (const name of [
      ...DOMAINS,
      'notifications',
      'dealAlerts.deleteMany',
      'dealClicks.deleteMany',
    ]) {
      expect(calls.indexOf(name)).toBeLessThan(unlinkAt);
    }
    for (const name of ['refreshTokens.deleteMany', 'otps.deleteMany', 'users.deleteOne']) {
      expect(calls.indexOf(name)).toBeGreaterThan(unlinkAt);
    }
  });

  it('scopes every delete to this user', async () => {
    const { service, models, domains } = build(user);
    await service.deleteAccount(id.toString(), 'right-pass');

    for (const name of DOMAINS) {
      expect(domains[name].deleteAllForUser).toHaveBeenCalledWith(id.toString());
    }
    const [tokenFilter] = models.refreshTokens.deleteMany.mock.calls[0] as unknown as [
      { userId: Types.ObjectId },
    ];
    expect(tokenFilter.userId.equals(id)).toBe(true);
    expect(models.otps.deleteMany).toHaveBeenCalledWith({ email: 'a@b.com' });
    const [userFilter] = models.users.deleteOne.mock.calls[0] as unknown as [
      { _id: Types.ObjectId },
    ];
    expect(userFilter._id.equals(id)).toBe(true);
    expect(models.users.findById).toHaveBeenCalledWith(id.toString());
  });

  it('turns only this user into a ghost member in someone else’s group', async () => {
    const { service, groups } = build(user);
    await service.deleteAccount(id.toString(), 'right-pass');

    const owner = new Types.ObjectId();
    const friend = new Types.ObjectId();
    const othersGroup = {
      userId: owner,
      members: [
        { name: 'You', linkedUserId: owner, status: 'registered' },
        { name: 'Asha', linkedUserId: id, status: 'registered' },
        { name: 'Ravi', linkedUserId: friend, status: 'registered' },
        { name: 'Guest', linkedUserId: null, status: 'ghost' },
      ],
    };
    const unrelatedGroup = {
      userId: owner,
      members: [{ name: 'You', linkedUserId: owner, status: 'registered' }],
    };

    const [filter, update, options] = groups.updateMany.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { $set: Record<string, unknown> },
      { arrayFilters: Record<string, unknown>[] },
    ];
    applyGhostUpdate(othersGroup, filter, update, options);
    applyGhostUpdate(unrelatedGroup, filter, update, options);

    expect(othersGroup.members).toEqual([
      { name: 'You', linkedUserId: owner, status: 'registered' },
      { name: 'Asha', linkedUserId: null, status: 'ghost' },
      { name: 'Ravi', linkedUserId: friend, status: 'registered' },
      { name: 'Guest', linkedUserId: null, status: 'ghost' },
    ]);
    expect(unrelatedGroup.members[0]).toEqual({
      name: 'You',
      linkedUserId: owner,
      status: 'registered',
    });
  });

  it('refuses a wrong password and deletes nothing', async () => {
    const { service, calls } = build(user);
    await expect(service.deleteAccount(id.toString(), 'wrong')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(calls).toHaveLength(0);
  });

  it('refuses an empty password and deletes nothing', async () => {
    const { service, calls } = build(user);
    await expect(service.deleteAccount(id.toString(), '')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(calls).toHaveLength(0);
  });

  it('reports a missing account', async () => {
    const { service, calls } = build(null);
    await expect(service.deleteAccount(id.toString(), 'x')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(calls).toHaveLength(0);
  });

  it('keeps the user (so delete can be retried) if wiping data fails', async () => {
    const { service, calls, domains } = build(user);
    domains.transactions.deleteAllForUser.mockRejectedValueOnce(new Error('db down'));
    await expect(service.deleteAccount(id.toString(), 'right-pass')).rejects.toThrow('db down');
    expect(calls).not.toContain('users.deleteOne');
    expect(calls).not.toContain('refreshTokens.deleteMany');
  });
});
