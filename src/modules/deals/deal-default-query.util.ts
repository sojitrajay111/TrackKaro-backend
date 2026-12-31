import { UserFinancialProfile } from './types';

const MALE_DEFAULTS = [
  'men formal shirts',
  'men jeans pants',
  'smartwatch for men',
  'wireless earbuds',
  'men running shoes',
  'men grooming trimmer',
];

const FEMALE_DEFAULTS = [
  'makeup kit',
  'lipstick set',
  'women kurti',
  'handbags for women',
  'skincare serum',
  'women running shoes',
];

const NEUTRAL_DEFAULTS = [
  'wireless earbuds',
  'smartphones',
  'power bank',
  'home appliances',
  'running shoes',
  'bluetooth headphones',
];

const CATEGORY_SEARCH: Record<string, string> = {
  Food: 'snacks and groceries',
  Shopping: 'fashion accessories',
  Groceries: 'grocery essentials',
  Bills: 'home essentials',
  Travel: 'travel accessories',
  Fuel: 'car accessories',
  Entertainment: 'gaming accessories',
  Health: 'fitness band',
  Subscriptions: 'electronics deals',
  Rent: 'home storage organizers',
  EMI: 'budget smartphones',
  Education: 'books and stationery',
  Other: 'best deals india',
};

/** Default Amazon/Cuelinks search when the user has not typed a query. */
export function resolveDefaultDealSearchQuery(
  profile?: Pick<UserFinancialProfile, 'gender' | 'topCategories'>,
): string {
  const gender = profile?.gender ?? 'unspecified';
  if (gender === 'female') return FEMALE_DEFAULTS[0];
  if (gender === 'male') return MALE_DEFAULTS[0];
  if (gender === 'other') return NEUTRAL_DEFAULTS[0];

  const topCat = profile?.topCategories?.[0]?.category;
  if (topCat && topCat !== 'Other' && CATEGORY_SEARCH[topCat]) {
    return CATEGORY_SEARCH[topCat];
  }

  return NEUTRAL_DEFAULTS[0];
}
