import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CreateTransactionDto } from './create-transaction.dto';
import { UpdateTransactionDto } from './update-transaction.dto';

const base = {
  title: 'Lunch',
  merchant: 'Cafe',
  amount: 100,
  type: 'expense',
  category: 'Food',
  date: '2026-11-03',
  paymentMethod: 'UPI',
};

const badFields = async (cls: new () => object, body: object) =>
  (await validate(plainToInstance(cls, body))).map((e) => e.property);

describe('transaction scope validation', () => {
  it.each(['Personal', 'Work', 'Family', undefined])('accepts %s', async (scope) => {
    expect(await badFields(CreateTransactionDto, { ...base, scope })).toEqual([]);
  });

  it.each(['personal', 'Other', ''])(
    'rejects "%s" instead of failing in the database',
    async (scope) => {
      expect(await badFields(CreateTransactionDto, { ...base, scope })).toEqual(['scope']);
      expect(await badFields(UpdateTransactionDto, { scope })).toEqual(['scope']);
    },
  );
});
