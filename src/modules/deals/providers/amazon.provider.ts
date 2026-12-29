import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AppConfig } from '@/config/configuration';
import { filterDealsByQueryRelevance } from '../deal-query-relevance.util';
import { resolveDefaultDealSearchQuery } from '../deal-default-query.util';
import { CuelinksDealsProvider } from './cuelinks.provider';
import {
  DealsProvider,
  DealsProviderContext,
  DealsSearchResult,
  ProviderDealResult,
  ProviderPrice,
} from './deals-provider.interface';
import { OUTBOUND_TIMEOUT_MS } from '@/common/http/timeouts';

interface RapidApiAmazonProduct {
  asin: string;
  product_title: string;
  product_price?: string | null;
  product_original_price?: string | null;
  currency?: string;
  product_star_rating?: string | null;
  product_num_ratings?: number | null;
  product_url: string;
  product_photo?: string | null;
  delivery?: string | null;
  is_best_seller?: boolean;
  is_amazon_choice?: boolean;
}

interface RapidApiResponse {
  status: string;
  data?: {
    products?: RapidApiAmazonProduct[];
  };
}

/**
 * Real-Time Amazon India Deals & Product Provider (via RapidAPI)
 *
 * Queries live Amazon India (`amazon.in`) inventory, prices, ratings, and HD images for any
 * search term (e.g. "toothbrush", "iphone", "wireless mouse", "running shoes").
 *
 * Monetization:
 * Automatically transforms every Amazon India product URL into a monetized Cuelinks affiliate link
 * bound to your publisher channel ID (`cid=322790`) via `CuelinksDealsProvider.resolveAffiliateUrl()`.
 */
/** Upper bound on result pages a client can request (each page is one RapidAPI call). */
const MAX_PAGE = 10;

@Injectable()
export class AmazonDealsProvider implements DealsProvider {
  readonly id = 'amazon';
  readonly displayName = 'Amazon India';

  private readonly logger = new Logger(AmazonDealsProvider.name);

  constructor(
    private readonly configService: ConfigService<AppConfig>,
    private readonly cuelinksProvider: CuelinksDealsProvider,
  ) {}

  isConfigured(): boolean {
    const key = this.configService.get('rapidapi', { infer: true })?.key;
    return Boolean(key && key.trim().length > 0);
  }

  async resolveAffiliateUrl(rawUrl: string, subId?: string): Promise<string | null> {
    return this.cuelinksProvider.resolveAffiliateUrl(rawUrl, subId);
  }

  async search(context: DealsProviderContext): Promise<DealsSearchResult> {
    if (!this.isConfigured()) {
      return {
        status: 'unavailable',
        deals: [],
        message: 'RapidAPI key is not configured. Set RAPIDAPI_KEY in your environment.',
      };
    }

    let query = context.query?.trim();
    if (!query || query.toLowerCase() === 'all') {
      query = resolveDefaultDealSearchQuery(context.profile);
    }

    const rapidApiKey = this.configService.get('rapidapi', { infer: true })?.key;

    try {
      const page = Math.max(1, Math.min(MAX_PAGE, Math.floor(context.page ?? 1)));
      const url = `https://real-time-amazon-data.p.rapidapi.com/search?query=${encodeURIComponent(query)}&country=IN&page=${page}`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
        headers: {
          'x-rapidapi-key': rapidApiKey ?? '',
          'x-rapidapi-host': 'real-time-amazon-data.p.rapidapi.com',
        },
      });

      if (!response.ok) {
        this.logger.warn(`[AmazonProvider] RapidAPI responded with status ${response.status}`);
        return {
          status: 'error',
          deals: [],
          message: `RapidAPI responded with status ${response.status}`,
        };
      }

      const json = (await response.json()) as RapidApiResponse;
      // Everything Amazon returned for this page (was capped at 24; more pages come via `page`).
      const rawProducts = json.data?.products ?? [];

      const deals: ProviderDealResult[] = (
        await Promise.all(rawProducts.map(async (p) => this.mapProductToDeal(p, context)))
      ).filter((d): d is ProviderDealResult => d !== null);

      // Sort exact keyword matches to the top (e.g. iPhone 16 above competitor ads)
      const qTerms = query
        .toLowerCase()
        .replace(/([a-zA-Z]+)(\d+)/g, '$1 $2')
        .split(/\s+/)
        .filter((w) => w.length >= 2);

      let validDeals = deals.filter((d) => d.currentPrice > 0);
      validDeals = filterDealsByQueryRelevance(validDeals, query, page > 1);
      if (qTerms.length > 0) {
        validDeals.sort((a, b) => {
          const aTitle = a.title.toLowerCase();
          const bTitle = b.title.toLowerCase();
          const aMatches = qTerms.reduce((acc, t) => acc + (aTitle.includes(t) ? 1 : 0), 0);
          const bMatches = qTerms.reduce((acc, t) => acc + (bTitle.includes(t) ? 1 : 0), 0);
          return bMatches - aMatches;
        });
      }

      return {
        status: 'ok',
        deals: validDeals,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[AmazonProvider] Search failed: ${msg}`);
      return {
        status: 'error',
        deals: [],
        message: `Failed to fetch products from Amazon India: ${msg}`,
      };
    }
  }

  /** One paid RapidAPI call. Null when the product has no price (e.g. out of stock) or on failure. */
  async fetchPrice(asin: string): Promise<ProviderPrice | null> {
    if (!this.isConfigured()) return null;
    try {
      const response = await fetch(
        `https://real-time-amazon-data.p.rapidapi.com/product-details?asin=${encodeURIComponent(asin)}&country=IN`,
        {
          signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
          headers: {
            'x-rapidapi-key': this.configService.get('rapidapi', { infer: true })?.key ?? '',
            'x-rapidapi-host': 'real-time-amazon-data.p.rapidapi.com',
          },
        },
      );
      if (!response.ok) {
        this.logger.warn(`[AmazonProvider] price check responded with status ${response.status}`);
        return null;
      }
      const json = (await response.json()) as { data?: Partial<RapidApiAmazonProduct> };
      // A different product must never set this one's price.
      if (json.data?.asin !== asin) return null;
      const currentPrice = this.parsePrice(json.data.product_price);
      if (currentPrice <= 0) return null;
      return {
        currentPrice,
        originalPrice: Math.max(currentPrice, this.parsePrice(json.data.product_original_price)),
      };
    } catch (err: unknown) {
      this.logger.warn(
        `[AmazonProvider] price check failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  private async mapProductToDeal(
    p: RapidApiAmazonProduct,
    context: DealsProviderContext,
  ): Promise<ProviderDealResult | null> {
    const currentPrice = this.parsePrice(p.product_price);
    if (currentPrice <= 0) {
      return null;
    }

    let originalPrice = this.parsePrice(p.product_original_price);
    let discountPercent = 0;
    if (originalPrice > currentPrice) {
      discountPercent = Math.round(((originalPrice - currentPrice) / originalPrice) * 100);
    } else {
      originalPrice = currentPrice;
    }

    const savingsAmount = Math.max(0, originalPrice - currentPrice);
    const category = this.inferCategory(p.product_title, context.query);
    const parsedRating = p.product_star_rating ? parseFloat(p.product_star_rating) : NaN;
    const rating = Number.isFinite(parsedRating) ? parsedRating : undefined;

    // Offers are shared across users, so store the plain store link. The affiliate link (with
    // the viewing user's id as subid) is added when a deal is served or clicked.
    const monetizedUrl = p.product_url;

    return {
      providerProductId: p.asin,
      title: p.product_title,
      platform: 'Amazon.in',
      category,
      originalPrice,
      currentPrice,
      discountPercent,
      deliveryCharge: 0,
      finalPrice: currentPrice,
      savingsAmount,
      rating,
      imageUrl:
        p.product_photo ||
        'https://images.unsplash.com/photo-1526170375885-4d8ecf77b99f?auto=format&fit=crop&w=600&q=80',
      dealUrl: monetizedUrl,
      sourceUrl: p.product_url,
      priceVerified: true,
      urlVerified: true,
      confidence: 1,
      bestReason: p.is_best_seller
        ? '#1 Best Seller on Amazon.in'
        : p.is_amazon_choice
          ? "Amazon's Choice recommendation"
          : `Live deal on Amazon India (${discountPercent}% off)`,
    };
  }

  private parsePrice(priceStr?: string | null): number {
    if (!priceStr) return 0;
    const match = priceStr.match(/(?:rs\.?|₹|\$)?\s*([\d,]+(?:\.\d+)?)/i);
    if (!match) return 0;
    return parseFloat(match[1].replace(/,/g, '')) || 0;
  }

  private inferCategory(title: string, query?: string): string {
    const t = `${title} ${query ?? ''}`.toLowerCase();
    if (
      t.includes('phone') ||
      t.includes('laptop') ||
      t.includes('mouse') ||
      t.includes('earbud') ||
      t.includes('headphone') ||
      t.includes('electronic') ||
      t.includes('tech') ||
      t.includes('cable') ||
      t.includes('charger') ||
      t.includes('watch') ||
      t.includes('vivobook') ||
      t.includes('macbook') ||
      t.includes('samsung')
    ) {
      return 'Electronics';
    }
    if (
      t.includes('toothbrush') ||
      t.includes('paste') ||
      t.includes('cream') ||
      t.includes('shampoo') ||
      t.includes('beauty') ||
      t.includes('skin') ||
      t.includes('care') ||
      t.includes('serum') ||
      t.includes('lipstick')
    ) {
      return 'Beauty';
    }
    if (
      t.includes('shoe') ||
      t.includes('shirt') ||
      t.includes('pant') ||
      t.includes('dress') ||
      t.includes('cloth') ||
      t.includes('tshirt') ||
      t.includes('fashion') ||
      t.includes('sneaker')
    ) {
      return 'Fashion';
    }
    if (
      t.includes('food') ||
      t.includes('tea') ||
      t.includes('coffee') ||
      t.includes('snack') ||
      t.includes('oil') ||
      t.includes('rice') ||
      t.includes('grocery')
    ) {
      return 'Food';
    }
    if (
      t.includes('flight') ||
      t.includes('bag') ||
      t.includes('luggage') ||
      t.includes('trolley') ||
      t.includes('travel')
    ) {
      return 'Travel';
    }
    return 'Shopping';
  }
}
