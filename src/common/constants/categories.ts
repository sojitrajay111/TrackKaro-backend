// Mirrors CategoryName in TrackKaro/src/store/types.ts — keep in sync with the frontend.
export const CATEGORY_NAMES = [
  'Food',
  'Shopping',
  'Travel',
  'Bills',
  'Entertainment',
  'Health',
  'Education',
  'Rent',
  'EMI',
  'Fuel',
  'Groceries',
  'Subscriptions',
  'Other',
] as const;

export type BuiltInCategoryName = (typeof CATEGORY_NAMES)[number];
export type CategoryName = BuiltInCategoryName | (string & {});

export const MAX_CATEGORY_LENGTH = 32;
