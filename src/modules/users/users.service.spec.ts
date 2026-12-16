import { NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';

import { UsersService } from './users.service';

const exec = (value: unknown) => ({ exec: jest.fn().mockResolvedValue(value) });

function build(found: unknown = null) {
  const model = {
    findOne: jest.fn(() => exec(found)),
    findById: jest.fn(() => exec(found)),
    findByIdAndUpdate: jest.fn((_id: unknown, update: unknown) =>
      exec(found ? { ...(found as object), ...(update as object) } : null),
    ),
    updateOne: jest.fn(() => exec({ modifiedCount: 1 })),
    create: jest.fn(async (data: unknown) => data),
  };
  return { service: new UsersService(model as any), model };
}

const USER_ID = new Types.ObjectId();

describe('UsersService', () => {
  it('findByEmail normalises case and whitespace', async () => {
    const { service, model } = build();
    await service.findByEmail('  Foo@Example.COM ');
    expect(model.findOne).toHaveBeenCalledWith({ email: 'foo@example.com' });
  });

  it('clearPushTokens empties only the given user’s tokens', async () => {
    const { service, model } = build();
    await service.clearPushTokens(USER_ID.toString());
    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: USER_ID.toString() },
      { $set: { fcmTokens: [] } },
    );
  });

  describe('updateProfile', () => {
    it('updates the caller’s own document by id', async () => {
      const { service, model } = build({ _id: USER_ID, email: 'a@b.c', name: 'Old' });
      const res = await service.updateProfile(USER_ID.toString(), { name: 'New' });
      expect(model.findByIdAndUpdate).toHaveBeenCalledWith(
        USER_ID.toString(),
        { name: 'New' },
        { new: true },
      );
      expect(res.name).toBe('New');
    });

    it('trims, drops blank and case-insensitive duplicate custom categories', async () => {
      const { service, model } = build({ _id: USER_ID });
      await service.updateProfile(USER_ID.toString(), {
        customCategories: [
          { name: ' Pets ', icon: ' 🐶 ', color: ' #fff ' },
          { name: 'pets', icon: 'x' },
          { name: '   ' },
          { name: 'Gym', icon: '' },
        ],
      });
      const [, update] = model.findByIdAndUpdate.mock.calls[0] as unknown as [
        unknown,
        { customCategories: unknown },
      ];
      expect(update.customCategories).toEqual([
        { name: 'Pets', icon: '🐶', color: '#fff' },
        { name: 'Gym' },
      ]);
    });

    it('does not mutate the caller’s DTO', async () => {
      const { service } = build({ _id: USER_ID });
      const dto = { customCategories: [{ name: ' A ' }] };
      await service.updateProfile(USER_ID.toString(), dto);
      expect(dto.customCategories[0].name).toBe(' A ');
    });

    it('throws NotFound for a missing user', async () => {
      const { service } = build(null);
      await expect(service.updateProfile(USER_ID.toString(), { name: 'x' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('toPublicUser', () => {
    it('never exposes the password hash or push tokens and fills defaults', () => {
      const { service } = build();
      const pub = service.toPublicUser({
        _id: USER_ID,
        email: 'a@b.c',
        name: 'A',
        passwordHash: 'secret-hash',
        fcmTokens: ['tok'],
        customCategories: [{ name: 'Pets', icon: '', color: '#000' }],
      } as any);

      expect(pub).toEqual({
        id: USER_ID.toString(),
        email: 'a@b.c',
        name: 'A',
        phone: undefined,
        gender: 'unspecified',
        customCategories: [{ name: 'Pets', color: '#000' }],
      });
      expect(JSON.stringify(pub)).not.toContain('secret-hash');
    });
  });
});
