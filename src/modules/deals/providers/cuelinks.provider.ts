import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AppConfig } from '@/config/configuration';
import {
  DealsProvider,
  DealsProviderContext,
  DealsSearchResult,
  ProviderDealResult,
} from './deals-provider.interface';
import { OUTBOUND_TIMEOUT_MS } from '@/common/http/timeouts';

const CUELINKS_REDIRECT_HOST = 'linksredirect.com';
/** How long a store's approval status from the Cuelinks API is trusted. */
const APPROVAL_TTL_MS = 6 * 60 * 60 * 1000;
/** After a failed approval check, retry sooner (the store gets direct links meanwhile). */
const APPROVAL_ERROR_TTL_MS = 10 * 60 * 1000;

/**
 * Returns the store URL inside a Cuelinks redirect (`linksredirect.com/?...&url=<store>`), or
 * the input unchanged. Offers are stored and compared as plain store links; the affiliate
 * wrapper is added per user when a deal is served (see `resolveAffiliateUrl`).
 */
export function unwrapCuelinksUrl(url: string | undefined | null): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (parsed.hostname.replace(/^www\./, '') !== CUELINKS_REDIRECT_HOST) return url;
    const inner = parsed.searchParams.get('url');
    return inner && /^https?:\/\//i.test(inner) ? inner : url;
  } catch {
    return url;
  }
}

interface CuelinksOfferRaw {
  id: number;
  title: string;
  description?: string;
  terms?: string;
  coupon_code?: string;
  offer_type?: string;
  campaign_id?: number;
  campaign_name: string;
  categories?: Array<{ id: number; name: string }>;
  tracking_url: string;
  status?: string;
  start_date?: string;
  end_date?: string;
  original_price?: number | string | null;
  discount_price?: number | string | null;
  percent_off?: number | string | null;
  shipping_charge?: number | string | null;
}

const CATEGORY_IMAGES: Record<string, string> = {
  Electronics:
    'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?auto=format&fit=crop&w=600&q=80',
  Shopping:
    'https://images.unsplash.com/photo-1607082348824-0a96f2a4b9da?auto=format&fit=crop&w=600&q=80',
  Fashion:
    'https://images.unsplash.com/photo-1542291026-7eec264c27ff?auto=format&fit=crop&w=600&q=80',
  Food: 'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?auto=format&fit=crop&w=600&q=80',
  Beauty:
    'https://images.unsplash.com/photo-1522335789203-aabd1fc54bc9?auto=format&fit=crop&w=600&q=80',
  Travel:
    'https://images.unsplash.com/photo-1436491865332-7a61a109cc05?auto=format&fit=crop&w=600&q=80',
  Services:
    'https://images.unsplash.com/photo-1556742049-0a67c5574f73?auto=format&fit=crop&w=600&q=80',
};

function getDealImage(category: string, title = ''): string {
  const lower = title.toLowerCase();
  if (lower.includes('mouse')) {
    return 'https://images.unsplash.com/photo-1615663245857-ac93bb7c39e7?auto=format&fit=crop&w=600&q=80';
  }
  if (lower.includes('vivobook') || lower.includes('laptop') || lower.includes('macbook')) {
    return 'https://images.unsplash.com/photo-1517336714731-489689fd1ca8?auto=format&fit=crop&w=600&q=80';
  }
  if (lower.includes('watch') || lower.includes('noise')) {
    return 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=600&q=80';
  }
  if (lower.includes('headphone') || lower.includes('earbud') || lower.includes('tws')) {
    return 'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?auto=format&fit=crop&w=600&q=80';
  }
  if (lower.includes('organic') || lower.includes('mandya') || lower.includes('grocery')) {
    return 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=600&q=80';
  }
  return CATEGORY_IMAGES[category] ?? CATEGORY_IMAGES.Shopping;
}

/**
 * Cuelinks affiliate aggregator provider — monetizes deals across Flipkart, Amazon India,
 * Myntra, Ajio, Croma, Swiggy, Nykaa, and 1,000+ Indian e-commerce merchants under a single
 * publisher account.
 *
 * Capabilities:
 * 1. `resolveAffiliateUrl(url, subId)`: Transforms any raw merchant deal URL into a verified
 *    Cuelinks affiliate redirect link (`https://linksredirect.com/?cid=...&subid=...&url=...`).
 * 2. `search(context)`: Queries Cuelinks' live Offers & Deals API (`/pub_api/v3/offers.json`)
 *    and maps authentic merchant campaigns, discount codes, and tracking URLs.
 */
@Injectable()
export class CuelinksDealsProvider implements DealsProvider {
  readonly id = 'cuelinks';
  readonly displayName = 'Cuelinks';

  private readonly logger = new Logger(CuelinksDealsProvider.name);
  /** Store hostname → whether Cuelinks reports its campaign as approved for this account. */
  private readonly approvalCache = new Map<string, { approved: boolean; expiresAt: number }>();

  constructor(private readonly configService: ConfigService<AppConfig>) {}

  isConfigured(): boolean {
    const { apiKey, channelId } = this.configService.get('cuelinks', { infer: true }) ?? {
      apiKey: '',
      channelId: '',
    };
    return Boolean(apiKey || channelId);
  }

  /**
   * The affiliate link to open for `rawUrl`, or `null` when the plain store link must be used.
   *
   * A link is wrapped only when all of these hold, so nobody is sent to Cuelinks'
   * "broken-links" page:
   * - `CUELINKS_AFFILIATE_LINKS=on` (off until the account's links are confirmed to work);
   * - a channel id is configured;
   * - the Cuelinks API reports the store's campaign as approved (`affiliated: true`), cached per
   *   store hostname for 6 hours.
   *
   * `subId` (the user id) is added as `subid` so a commission is attributed to that user's click.
   */
  async resolveAffiliateUrl(rawUrl: string, subId?: string): Promise<string | null> {
    const storeUrl = unwrapCuelinksUrl(rawUrl);
    if (!storeUrl || !this.isConfigured()) return null;

    const { channelId, affiliateLinksEnabled } = this.configService.get('cuelinks', {
      infer: true,
    }) ?? { apiKey: '', channelId: '', affiliateLinksEnabled: false };
    if (!affiliateLinksEnabled || !channelId) return null;
    if (!(await this.isStoreApproved(storeUrl))) return null;

    const subIdParam = subId ? `&subid=${encodeURIComponent(subId)}` : '';
    return `https://${CUELINKS_REDIRECT_HOST}/?cid=${encodeURIComponent(channelId)}${subIdParam}&url=${encodeURIComponent(storeUrl)}`;
  }

  /** Whether Cuelinks reports this store's campaign as approved for the account (cached). */
  private async isStoreApproved(storeUrl: string): Promise<boolean> {
    let host: string;
    try {
      host = new URL(storeUrl).hostname.replace(/^www\./, '').toLowerCase();
    } catch {
      return false;
    }
    const cached = this.approvalCache.get(host);
    if (cached && cached.expiresAt > Date.now()) return cached.approved;

    const { apiKey } = this.configService.get('cuelinks', { infer: true }) ?? { apiKey: '' };
    if (!apiKey) return false;

    let approved = false;
    let ttl = APPROVAL_TTL_MS;
    try {
      const response = await fetch('https://developers.cuelinks.com/pub_api/v3/links/convert', {
        signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
        method: 'POST',
        headers: { Authorization: `Token ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: storeUrl }),
      });
      if (response.ok) {
        const data = (await response.json()) as { data?: { affiliated?: boolean } };
        approved = data?.data?.affiliated === true;
      } else {
        ttl = APPROVAL_ERROR_TTL_MS;
      }
    } catch (err: unknown) {
      ttl = APPROVAL_ERROR_TTL_MS;
      this.logger.warn(
        `[Cuelinks] approval check failed for ${host}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.approvalCache.set(host, { approved, expiresAt: Date.now() + ttl });
    return approved;
  }

  async search(context: DealsProviderContext): Promise<DealsSearchResult> {
    if (!this.isConfigured()) {
      return {
        status: 'unavailable',
        deals: [],
        message:
          'Cuelinks provider is not configured. Set CUELINKS_API_KEY and CUELINKS_CHANNEL_ID in your environment.',
      };
    }

    const { apiKey } = this.configService.get('cuelinks', { infer: true }) ?? {
      apiKey: '',
      channelId: '',
    };

    if (!apiKey) {
      return {
        status: 'unavailable',
        deals: [],
        message: 'Cuelinks API key is missing. Set CUELINKS_API_KEY in your environment.',
      };
    }

    try {
      const response = await fetch(
        'https://developers.cuelinks.com/pub_api/v3/offers.json?per_page=100',
        {
          signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
          headers: {
            Authorization: `Token ${apiKey}`,
            'Content-Type': 'application/json',
          },
        },
      );

      if (!response.ok) {
        return {
          status: 'error',
          deals: [],
          message: `Cuelinks API responded with status ${response.status}`,
        };
      }

      const json = (await response.json()) as { data?: CuelinksOfferRaw[] };
      const rawOffers = json.data ?? [];

      const queryTerm = context.query?.trim().toLowerCase();
      const filtered = queryTerm
        ? rawOffers.filter((o) => {
            const inTitle = o.title.toLowerCase().includes(queryTerm);
            const inCamp = o.campaign_name.toLowerCase().includes(queryTerm);
            const inDesc = o.description?.toLowerCase().includes(queryTerm) ?? false;
            const inCat =
              o.categories?.some((c) => c.name.toLowerCase().includes(queryTerm)) ?? false;
            return inTitle || inCamp || inDesc || inCat;
          })
        : rawOffers;

      const deals: ProviderDealResult[] = filtered
        .map((offer) => this.mapOfferToDeal(offer))
        .filter((d): d is ProviderDealResult => d !== null);

      return {
        status: 'ok',
        deals,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[Cuelinks] Search failed: ${msg}`);
      return {
        status: 'error',
        deals: [],
        message: `Failed to fetch deals from Cuelinks: ${msg}`,
      };
    }
  }

  private mapOfferToDeal(offer: CuelinksOfferRaw): ProviderDealResult | null {
    const rawCategory = offer.categories?.[0]?.name ?? 'Shopping';
    const category = this.normalizeCategory(rawCategory);

    const priceFromApi =
      (typeof offer.discount_price === 'number' && offer.discount_price > 0) ||
      (typeof offer.original_price === 'number' && offer.original_price > 0);

    let discountPercent = typeof offer.percent_off === 'number' ? offer.percent_off : 0;
    if (!discountPercent) {
      const pctMatch =
        offer.title.match(/(\d+)%\s*off/i) || offer.description?.match(/(\d+)%\s*off/i);
      if (pctMatch) discountPercent = parseInt(pctMatch[1], 10);
    }

    let currentPrice = typeof offer.discount_price === 'number' ? offer.discount_price : 0;
    if (!currentPrice) {
      const priceMatch =
        offer.title.match(/(?:rs\.?|₹)\s*(\d+(?:,\d+)*(?:\.\d+)?)/i) ||
        offer.description?.match(/(?:rs\.?|₹)\s*(\d+(?:,\d+)*(?:\.\d+)?)/i);
      if (priceMatch) {
        currentPrice = parseFloat(priceMatch[1].replace(/,/g, ''));
      }
    }

    if (currentPrice <= 0) {
      return null;
    }

    let originalPrice = typeof offer.original_price === 'number' ? offer.original_price : 0;
    if (originalPrice > currentPrice) {
      if (!discountPercent) {
        discountPercent = Math.round(((originalPrice - currentPrice) / originalPrice) * 100);
      }
    } else if (discountPercent > 0 && discountPercent < 100) {
      originalPrice = Math.round(currentPrice / (1 - discountPercent / 100));
    } else {
      originalPrice = currentPrice;
      discountPercent = 0;
    }

    const savingsAmount = Math.max(0, originalPrice - currentPrice);

    return {
      providerProductId: String(offer.id),
      title: offer.title,
      platform: offer.campaign_name,
      category,
      originalPrice,
      currentPrice,
      discountPercent,
      couponCode: offer.coupon_code?.trim() || undefined,
      deliveryCharge: 0,
      finalPrice: currentPrice,
      savingsAmount,
      expiryDate: offer.end_date || undefined,
      imageUrl: getDealImage(category, offer.title),
      // Stored as the plain store link; the affiliate wrapper is added per user when served.
      dealUrl: unwrapCuelinksUrl(offer.tracking_url),
      priceVerified: priceFromApi,
      urlVerified: Boolean(offer.tracking_url),
      confidence: priceFromApi ? 1 : 0.65,
    };
  }

  private normalizeCategory(cat: string): string {
    const c = cat.toLowerCase();
    if (c.includes('electronic') || c.includes('software') || c.includes('tech'))
      return 'Electronics';
    if (c.includes('food') || c.includes('grocery') || c.includes('restaurant')) return 'Food';
    if (c.includes('fashion') || c.includes('footwear') || c.includes('cloth')) return 'Fashion';
    if (c.includes('beauty') || c.includes('health') || c.includes('wellness')) return 'Beauty';
    if (c.includes('travel') || c.includes('hotel') || c.includes('flight')) return 'Travel';
    return 'Shopping';
  }
}
