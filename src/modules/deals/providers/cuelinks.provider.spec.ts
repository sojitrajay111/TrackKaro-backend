import { ConfigService } from '@nestjs/config';

import { AppConfig } from '@/config/configuration';
import { CuelinksDealsProvider, unwrapCuelinksUrl } from './cuelinks.provider';

function makeConfig(cuelinks: {
  apiKey: string;
  channelId: string;
  affiliateLinksEnabled?: boolean;
}): ConfigService<AppConfig> {
  return { get: () => cuelinks } as unknown as ConfigService<AppConfig>;
}

function mockApproval(affiliated: boolean): jest.Mock {
  const fetchMock = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ data: { affiliated } }),
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('CuelinksDealsProvider', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('is not configured when both credentials are empty', () => {
    const provider = new CuelinksDealsProvider(makeConfig({ apiKey: '', channelId: '' }));
    expect(provider.isConfigured()).toBe(false);
  });

  it('is configured when channelId or apiKey is present', () => {
    const provider = new CuelinksDealsProvider(
      makeConfig({ apiKey: 'api-123', channelId: 'chan-456' }),
    );
    expect(provider.isConfigured()).toBe(true);
  });

  it('returns unavailable status when search is called without configuration', async () => {
    const provider = new CuelinksDealsProvider(makeConfig({ apiKey: '', channelId: '' }));
    const result = await provider.search({ userId: 'u1', profile: emptyProfile() });
    expect(result.status).toBe('unavailable');
    expect(result.deals).toEqual([]);
    expect(result.message).toMatch(/CUELINKS_API_KEY/);
  });

  it('returns null for resolveAffiliateUrl when not configured', async () => {
    const provider = new CuelinksDealsProvider(makeConfig({ apiKey: '', channelId: '' }));
    const resolved = await provider.resolveAffiliateUrl('https://www.flipkart.com/item1', 'user1');
    expect(resolved).toBeNull();
  });

  it('returns null while affiliate links are switched off, without calling Cuelinks', async () => {
    const fetchMock = mockApproval(true);
    const provider = new CuelinksDealsProvider(
      makeConfig({ apiKey: 'key', channelId: '12345', affiliateLinksEnabled: false }),
    );
    expect(await provider.resolveAffiliateUrl('https://www.flipkart.com/item1', 'u')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null for a store Cuelinks has not approved', async () => {
    mockApproval(false);
    const provider = new CuelinksDealsProvider(
      makeConfig({ apiKey: 'key', channelId: '12345', affiliateLinksEnabled: true }),
    );
    expect(await provider.resolveAffiliateUrl('https://www.amazon.in/dp/X', 'u')).toBeNull();
  });

  it('builds the redirect link with subid for an approved store, caching approval per host', async () => {
    const fetchMock = mockApproval(true);
    const provider = new CuelinksDealsProvider(
      makeConfig({ apiKey: 'key', channelId: '12345', affiliateLinksEnabled: true }),
    );
    const resolved = await provider.resolveAffiliateUrl(
      'https://www.flipkart.com/item1?q=test',
      'user_abc',
    );
    expect(resolved).toBe(
      'https://linksredirect.com/?cid=12345&subid=user_abc&url=https%3A%2F%2Fwww.flipkart.com%2Fitem1%3Fq%3Dtest',
    );
    await provider.resolveAffiliateUrl('https://www.flipkart.com/item2', 'other');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-wraps an already wrapped link for the current user instead of nesting it', async () => {
    mockApproval(true);
    const provider = new CuelinksDealsProvider(
      makeConfig({ apiKey: 'key', channelId: '12345', affiliateLinksEnabled: true }),
    );
    const wrapped =
      'https://linksredirect.com/?cid=12345&subid=first&url=https%3A%2F%2Fwww.flipkart.com%2Fp';
    expect(await provider.resolveAffiliateUrl(wrapped, 'second')).toBe(
      'https://linksredirect.com/?cid=12345&subid=second&url=https%3A%2F%2Fwww.flipkart.com%2Fp',
    );
  });

  it('treats a failed approval check as not approved', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;
    const provider = new CuelinksDealsProvider(
      makeConfig({ apiKey: 'key', channelId: '12345', affiliateLinksEnabled: true }),
    );
    expect(await provider.resolveAffiliateUrl('https://www.myntra.com/p', 'u')).toBeNull();
  });

  it('unwrapCuelinksUrl returns the store link inside a redirect and leaves others alone', () => {
    expect(
      unwrapCuelinksUrl(
        'https://linksredirect.com/?cid=1&url=https%3A%2F%2Fwww.amazon.in%2Fdp%2FX',
      ),
    ).toBe('https://www.amazon.in/dp/X');
    expect(unwrapCuelinksUrl('https://www.amazon.in/dp/X')).toBe('https://www.amazon.in/dp/X');
    expect(unwrapCuelinksUrl('not a url')).toBe('not a url');
    expect(unwrapCuelinksUrl(undefined)).toBe('');
  });

  it('fetches and maps real deals from Cuelinks offers.json', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: 129412,
            title: 'Huge Savings: Get 50% Off on Asus Wireless Mouse Today!',
            description: 'Wireless optical mouse with ergonomic grip',
            coupon_code: null,
            campaign_name: 'Asus India',
            categories: [{ id: 1, name: 'Electronics' }],
            tracking_url: 'https://linksredirect.com/?cid=12345&url=https%3A%2F%2Fasus.com',
            percent_off: 50,
            discount_price: 499,
          },
        ],
      }),
    });

    const provider = new CuelinksDealsProvider(makeConfig({ apiKey: 'key', channelId: '12345' }));
    const result = await provider.search({
      userId: 'u1',
      profile: emptyProfile(),
      query: 'Electronics',
    });

    expect(result.status).toBe('ok');
    expect(result.deals).toHaveLength(1);
    expect(result.deals[0].title).toBe('Huge Savings: Get 50% Off on Asus Wireless Mouse Today!');
    expect(result.deals[0].platform).toBe('Asus India');
    expect(result.deals[0].currentPrice).toBe(499);
    expect(result.deals[0].discountPercent).toBe(50);
    expect(result.deals[0].category).toBe('Electronics');
    expect(result.deals[0].priceVerified).toBe(true);
  });

  it('surfaces API failure cleanly as error status instead of crashing', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('Network offline'));

    const provider = new CuelinksDealsProvider(makeConfig({ apiKey: 'key', channelId: '12345' }));
    const result = await provider.search({ userId: 'u1', profile: emptyProfile() });

    expect(result.status).toBe('error');
    expect(result.deals).toEqual([]);
    expect(result.message).toContain('Network offline');
  });
});

function emptyProfile() {
  return {
    currentBalance: 0,
    upcomingBills: 0,
    safeSpendingLimit: 0,
    topCategories: [],
    budgetMap: new Map(),
  };
}
