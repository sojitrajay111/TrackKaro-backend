import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';
import * as request from 'supertest';

import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { MailService } from '@/common/mail/mail.service';
import { MailModule } from '@/common/mail/mail.module';
import configuration from '@/config/configuration';
import { AuthModule } from '@/modules/auth/auth.module';
import { AuthService } from '@/modules/auth/auth.service';
import { RefreshToken } from '@/modules/auth/schemas/refresh-token.schema';
import { DealAlert } from '@/modules/deals/schemas/deal-alert.schema';
import { DealClick } from '@/modules/deals/schemas/deal-click.schema';
import { DealsService } from '@/modules/deals/deals.service';
import { ExpenseGroup } from '@/modules/groups/schemas/expense-group.schema';
import { KhataEntry } from '@/modules/khata/schemas/khata-entry.schema';
import { Transaction } from '@/modules/transactions/schemas/transaction.schema';
import { User } from '@/modules/users/schemas/user.schema';
import { seedAdmin } from '@/scripts/seed-admin';
import { AdminModule } from './admin.module';
import { AdminService, periodStarts } from './admin.service';

describe('admin page', () => {
  let mongod: MongoMemoryServer;
  let app: INestApplication;
  let auth: AuthService;
  const before = { ...process.env };

  const model = <T>(name: string) => app.get<Model<T>>(getModelToken(name), { strict: false });
  const get = (path: string, token?: string) => {
    const req = request(app.getHttpServer()).get(path);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = 'test-access-secret';
    process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
    mongod = await MongoMemoryServer.create();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [configuration] }),
        MongooseModule.forRoot(mongod.getUri()),
        MailModule,
        AuthModule,
        AdminModule,
      ],
      providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }],
    })
      .overrideProvider(MailService)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    auth = app.get(AuthService, { strict: false });
    jest
      .spyOn(app.get(DealsService, { strict: false }), 'seedDefaultDeals')
      .mockResolvedValue(undefined);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await mongod.stop();
    process.env = before;
  });

  describe('who gets in', () => {
    const register = (email: string) =>
      auth.register({ email, password: 'password123', name: 'Someone' });
    const seed = (email: string, promote?: boolean) =>
      seedAdmin(model<User>(User.name), { email, name: 'Owner', promote });

    it.each(['/admin/overview', '/admin/users'])(
      '%s refuses strangers and normal users',
      async (path) => {
        const { accessToken } = await register(`user${path.length}@example.com`);
        await get(path).expect(401);
        await get(path, 'not-a-token').expect(401);
        await get(path, accessToken).expect(403);
      },
      30_000,
    );

    it('lets in the seeded admin, until the mark is removed', async () => {
      const seeded = await seed(' Owner@Example.com ');
      if (seeded.status !== 'created') throw new Error(seeded.status);
      const { accessToken, user } = await auth.login({
        email: 'owner@example.com',
        password: seeded.password,
      });
      expect(user).not.toHaveProperty('passwordHash');
      await get('/admin/overview', accessToken).expect(200);
      await get('/admin/users', accessToken).expect(200);
      await get('/admin/users?limit=5000', accessToken).expect(400);
      await get('/admin/users?search[$ne]=x', accessToken).expect(400);
      await expect(seed('owner@example.com')).resolves.toEqual({ status: 'already-admin' });

      await model<User>(User.name).updateOne({ email: 'owner@example.com' }, { isAdmin: false });
      await get('/admin/overview', accessToken).expect(403);
    }, 30_000);

    it('nobody can make themselves admin through the API', async () => {
      const { accessToken } = await register('sneaky@example.com');
      const http = request(app.getHttpServer());
      await http
        .patch('/users/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ name: 'Sneaky', isAdmin: true })
        .expect(400);
      await http
        .post('/auth/register')
        .send({ email: 'x@example.com', password: 'password123', name: 'X', isAdmin: true })
        .expect(400);
      await get('/admin/overview', accessToken).expect(403);
    }, 30_000);

    it('never takes over an existing account unless told to', async () => {
      const { accessToken } = await register('taken@example.com');
      await expect(seed('taken@example.com')).resolves.toEqual({ status: 'exists' });
      await get('/admin/overview', accessToken).expect(403);
      await expect(seed('taken@example.com', true)).resolves.toEqual({ status: 'promoted' });
      await get('/admin/overview', accessToken).expect(200);
    }, 30_000);
  });

  describe('what it shows', () => {
    const now = new Date('2027-01-06T20:00:00Z'); // Thursday 7 January, 1:30 AM in India
    const ids: Types.ObjectId[] = [];

    beforeAll(async () => {
      const names = [
        User,
        RefreshToken,
        Transaction,
        KhataEntry,
        ExpenseGroup,
        DealAlert,
        DealClick,
      ];
      await Promise.all(names.map((m) => model(m.name).deleteMany({})));
      // Raw inserts, so the dates below are kept and only the fields under test are needed.
      const insert = (name: string, docs: object[]) => model(name).collection.insertMany(docs);
      const joinedAt = [
        '2027-01-06T19:00:00Z', // today in India, still yesterday in UTC
        '2027-01-04T05:00:00Z', // Monday of this week
        '2027-01-02T05:00:00Z', // this month, last week
        '2026-12-31T05:00:00Z', // last month
      ];
      for (const [i, at] of joinedAt.entries()) {
        ids.push(new Types.ObjectId());
        await insert(User.name, [
          {
            _id: ids[i],
            name: `Person ${i}`,
            email: `p${i}+x@example.com`,
            phone: '9999999999',
            passwordHash: 'secret-hash',
            createdAt: new Date(at),
          },
        ]);
      }
      const [a, b, c, d] = ids;
      await insert(Transaction.name, [{ userId: a }, { userId: a }, { userId: b }]);
      await insert(KhataEntry.name, [{ userId: c, amountMinor: 123456 }]);
      await insert(ExpenseGroup.name, [
        { userId: a, members: [{ linkedUserId: a }, { linkedUserId: b }, { linkedUserId: null }] },
        { userId: a, members: [{ name: 'Not on TrackKaro' }] },
      ]);
      await insert(DealClick.name, [{ userId: d }, { userId: d }]);
      await insert(DealAlert.name, [{ userId: d }, { userId: c }]);
      const seen = (userId: Types.ObjectId, at: string) => ({
        userId,
        createdAt: new Date(at),
        tokenHash: `${userId.toString()}${at}`,
        expiresAt: new Date('2099-01-01'),
      });
      await insert(RefreshToken.name, [
        seen(a, '2027-01-01T00:00:00Z'),
        seen(a, '2027-01-06T10:00:00Z'),
        seen(b, '2026-12-20T00:00:00Z'),
      ]);
    });

    it('counts people, not records, by Indian calendar days', async () => {
      await expect(app.get(AdminService, { strict: false }).overview(now)).resolves.toEqual({
        users: { total: 4, newToday: 1, newThisWeek: 2, newThisMonth: 3, activeLast7Days: 1 },
        usage: { expenses: 2, khata: 1, groups: 2, deals: 2 },
      });
    });

    it('lists people newest first with nothing private', async () => {
      const res = await app.get(AdminService, { strict: false }).users({ page: 1, limit: 3 });
      expect(res.total).toBe(4);
      expect(res.items.map((u) => u.name)).toEqual(['Person 0', 'Person 1', 'Person 2']);
      expect(res.items[0]).toEqual({
        id: ids[0].toString(),
        name: 'Person 0',
        email: 'p0+x@example.com',
        joinedAt: '2027-01-06T19:00:00.000Z',
        lastActiveAt: '2027-01-06T10:00:00.000Z',
      });
      expect(res.items[2].lastActiveAt).toBeNull();
      const second = await app.get(AdminService, { strict: false }).users({ page: 2, limit: 3 });
      expect(second.items.map((u) => u.name)).toEqual(['Person 3']);
    });

    it('searches names and emails as plain text', async () => {
      const find = async (search: string) =>
        (await app.get(AdminService, { strict: false }).users({ search })).total;
      await expect(find('PERSON 2')).resolves.toBe(1);
      await expect(find('p3+x@')).resolves.toBe(1);
      await expect(find('.*')).resolves.toBe(0);
    });
  });

  it('weeks start on Monday, also when today is Sunday', () => {
    const { today, week, month } = periodStarts(new Date('2027-01-10T06:00:00Z'));
    expect(today.toISOString()).toBe('2027-01-09T18:30:00.000Z');
    expect(week.toISOString()).toBe('2027-01-03T18:30:00.000Z');
    expect(month.toISOString()).toBe('2026-12-31T18:30:00.000Z');
  });
});
