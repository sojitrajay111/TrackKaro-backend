import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import { toMajorUnits, toMinorUnits } from '@/common/money/money.util';
import { DealsService } from '../deals.service';
import { CuelinksDealsProvider, unwrapCuelinksUrl } from '../providers/cuelinks.provider';
import { DealsProviderRegistry } from '../providers/deals-provider.registry';
import { DealAlert, DealAlertDocument } from '../schemas/deal-alert.schema';
import { DealClick, DealClickDocument } from '../schemas/deal-click.schema';
import { MerchantOffer, MerchantOfferDocument } from '../schemas/merchant-offer.schema';
import { Product, ProductDocument } from '../schemas/product.schema';
import { DealsEngineMode, UserFinancialProfile } from '../types';
import { DealCacheService } from './deal-cache.service';
import { DealEngineService } from './deal-engine.service';
import { DealIngestionService } from './deal-ingestion.service';
import { DealSearchResponse, PublicMerchantDeal } from './types';

/** A financial profile isn't meaningful input to a real marketplace search (Flipkart doesn't
 * need to know your budget to return a product listing) — only the legacy Gemini provider
 * actually reads it, for prompt personalization. Building the real one costs several DB reads
 * (transactions/budgets/reminders), so provider-mode searches pass this cheap placeholder
 * instead of computing it, and only the legacy path (via `DealsService.discoverDeals`) bothers
 * with the real one. */
const EMPTY_PROFILE: UserFinancialProfile = {
  currentBalance: 0,
  upcomingBills: 0,
  safeSpendingLimit: 0,
  topCategories: [],
  budgetMap: new Map(),
};

/**
 * Orchestrates `GET /deals/search`: the production ('provider') path ingests real, verified
 * marketplace data through `DealIngestionService`/`DealEngineService`/`DealCacheService` and
 * never fabricates a result; the 'legacy' path delegates to the pre-existing Gemini engine
 * (`DealsService.discoverDeals`) unchanged, for comparison. See CLAUDE.md "Deals provider
 * architecture" for the full picture.
 */
@Injectable()
export class MarketplaceDealsService {
  private readonly logger = new Logger(MarketplaceDealsService.name);

  constructor(
    @InjectModel(Product.name) private readonly productModel: Model<ProductDocument>,
    @InjectModel(MerchantOffer.name) private readonly offerModel: Model<MerchantOfferDocument>,
    @InjectModel(DealAlert.name) private readonly dealAlertModel: Model<DealAlertDocument>,
    @InjectModel(DealClick.name) private readonly dealClickModel: Model<DealClickDocument>,
    private readonly dealsService: DealsService,
    private readonly cuelinksProvider: CuelinksDealsProvider,
    private readonly dealsProviderRegistry: DealsProviderRegistry,
    private readonly dealIngestionService: DealIngestionService,
    private readonly dealEngineService: DealEngineService,
    private readonly dealCacheService: DealCacheService,
  ) {}

  async searchDeals(
    userId?: string,
    query?: string,
    engineOverride?: DealsEngineMode,
    page = 1,
  ): Promise<DealSearchResponse> {
    const mode = engineOverride ?? this.dealsService.engineMode();

    if (mode === 'legacy') {
      // The AI engine has no further pages.
      return page > 1
        ? { status: 'success', engine: 'legacy', deals: [], page, hasMore: false }
        : this.searchLegacy(userId, query);
    }
    return this.searchProviders(userId, query, page);
  }

  private async searchLegacy(userId?: string, query?: string): Promise<DealSearchResponse> {
    if (!userId) {
      return {
        status: 'unavailable',
        engine: 'legacy',
        message: 'The legacy Gemini engine requires user authentication to personalize deals.',
        deals: [],
      };
    }
    const legacyDeals = await this.dealsService.discoverDeals(userId, query, 'legacy');
    return {
      status: legacyDeals.length > 0 ? 'success' : 'unavailable',
      engine: 'legacy',
      message: legacyDeals.length > 0 ? undefined : 'The legacy Gemini engine returned no deals.',
      deals: legacyDeals.map((d) => ({
        offerId: d.id,
        productId: d.id,
        title: d.title,
        platform: d.platform,
        category: d.category,
        originalPrice: d.originalPrice,
        currentPrice: d.currentPrice,
        discountPercent: d.discountPercent,
        couponCode: d.couponCode,
        cashbackText: d.cashbackText,
        deliveryCharge: d.deliveryCharge,
        finalPrice: d.finalPrice,
        savingsAmount: d.savingsAmount,
        rating: d.rating,
        imageUrl: d.imageUrl,
        dealUrl: d.dealUrl ?? '',
        sourceType: d.sourceType ?? 'gemini-legacy',
        // Deliberately NOT trusting the legacy Deal doc's own priceVerified/urlVerified flags at
        // face value here — those were set true unconditionally by the pre-existing Gemini flow
        // regardless of whether the LLM's output was actually accurate (see
        // GeminiLegacyDealsProvider's doc comment). The new envelope's `priceVerified` is meant
        // to mean "a real marketplace confirmed this", which AI-generated text never did.
        priceVerified: false,
        urlVerified: false,
        observedAt: d.verifiedAt ?? new Date().toISOString(),
        stale: false,
        isAllTimeLow: false,
        lowestObservedPrice: null,
        dealScore: d.dealScore ?? 0,
        alerted: Boolean(d.tracked),
        targetPrice: d.targetPrice,
      })),
    };
  }

  private async searchProviders(
    userId?: string,
    query?: string,
    page = 1,
  ): Promise<DealSearchResponse> {
    const profile =
      userId && Types.ObjectId.isValid(userId)
        ? await this.dealsService.getLightDealSearchProfile(userId)
        : EMPTY_PROFILE;

    for (const provider of this.dealsProviderRegistry.getProviders()) {
      if (!provider.isConfigured()) continue;

      // The cache answers page 1 only; later pages always come from the provider.
      const cached =
        page === 1 ? await this.dealCacheService.getFreshCachedOffers(provider.id, query) : null;
      if (cached && cached.length > 0) {
        return {
          status: 'success',
          engine: 'provider',
          deals: await this.toPublicMerchantDeals(cached, userId),
          page,
          hasMore: true,
        };
      }

      try {
        const result = await provider.search({ userId, query, profile, page });
        if (result.status === 'ok' && result.deals.length > 0) {
          const offers = await this.dealIngestionService.ingest(provider.id, result.deals);
          await this.dealCacheService.logSearch(
            provider.id,
            query,
            'success',
            offers.length,
            undefined,
            offers.map((o) => o._id),
          );

          if (
            userId &&
            Types.ObjectId.isValid(userId) &&
            typeof this.dealsService.getUserFinancialProfile === 'function'
          ) {
            void this.dealsService
              .getUserFinancialProfile(userId)
              .then((profile) =>
                this.dealsService.rankAndPersistProviderDeals(
                  userId,
                  query,
                  provider.id,
                  result.deals,
                  profile,
                ),
              )
              .catch((syncErr: unknown) => {
                this.logger.warn(`Could not sync deals to user collection: ${String(syncErr)}`);
              });
          }

          return {
            status: 'success',
            engine: 'provider',
            deals: await this.toPublicMerchantDeals(offers, userId),
            page,
            hasMore: page < 10,
          };
        }

        const status = result.status === 'error' ? 'error' : 'unavailable';
        await this.dealCacheService.logSearch(provider.id, query, status, 0, result.message);
        this.logger.log(
          `[deals] provider "${provider.id}": ${status} — ${result.message ?? 'no message'}`,
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        await this.dealCacheService.logSearch(provider.id, query, 'error', 0, message);
        this.logger.warn(`[deals] provider "${provider.id}" threw: ${message}`);
      }
    }

    return {
      status: 'unavailable',
      engine: 'provider',
      message:
        'No verified marketplace provider is currently configured or returning data. Set ' +
        'DEALS_ENGINE_MODE=legacy (or pass ?engine=legacy) to use the AI-generated comparison engine instead.',
      deals: [],
    };
  }

  private async toPublicMerchantDeals(
    offers: MerchantOfferDocument[],
    userId?: string,
  ): Promise<PublicMerchantDeal[]> {
    if (offers.length === 0) return [];

    const productIds = [...new Set(offers.map((o) => o.productId.toString()))];
    const products = await this.productModel.find({ _id: { $in: productIds } }).exec();
    const productById = new Map(products.map((p) => [p._id.toString(), p]));

    // Buy link per user: the Cuelinks link for approved stores, else the plain store link.
    const buyUrls = await Promise.all(
      offers.map(async (o) => {
        const storeUrl = unwrapCuelinksUrl(o.dealUrl);
        return (await this.cuelinksProvider.resolveAffiliateUrl(storeUrl, userId)) ?? storeUrl;
      }),
    );

    const alerts =
      userId && Types.ObjectId.isValid(userId)
        ? await this.dealAlertModel
            .find({
              userId: new Types.ObjectId(userId),
              merchantOfferId: { $in: offers.map((o) => o._id) },
            })
            .exec()
        : [];
    const alertByOfferId = new Map(alerts.map((a) => [a.merchantOfferId.toString(), a]));
    const historyMap = await this.dealEngineService.batchPriceHistoryComparison(
      offers.map((o) => o._id),
    );

    const now = new Date();
    return offers.map((offer, index) => {
      const product = productById.get(offer.productId.toString());
      const alert = alertByOfferId.get(offer._id.toString());
      const discountPercent = this.dealEngineService.computeDiscountPercent(
        offer.originalPriceMinor,
        offer.finalPriceMinor,
      );
      const hist = historyMap.get(offer._id.toString());
      const lowestObservedMinor = hist?.lowestObservedMinor ?? null;
      const isAllTimeLow = hist
        ? hist.isAllTimeLow && offer.finalPriceMinor <= (hist.lowestObservedMinor ?? 0)
        : false;
      const dealScore = this.dealEngineService.computeScore({
        discountPercent,
        priceVerified: offer.priceVerified,
        urlVerified: offer.urlVerified,
        couponCode: offer.couponCode,
        rating: offer.rating,
      });

      return {
        offerId: offer._id.toString(),
        productId: offer.productId.toString(),
        title: offer.title,
        platform: offer.platform,
        category: product?.category ?? 'Shopping',
        brand: product?.brand,
        originalPrice: toMajorUnits(offer.originalPriceMinor),
        currentPrice: toMajorUnits(offer.currentPriceMinor),
        discountPercent,
        couponCode: offer.couponCode,
        cashbackText: offer.cashbackText,
        deliveryCharge: toMajorUnits(offer.deliveryChargeMinor),
        finalPrice: toMajorUnits(offer.finalPriceMinor),
        savingsAmount: toMajorUnits(Math.max(0, offer.originalPriceMinor - offer.finalPriceMinor)),
        rating: offer.rating,
        imageUrl: offer.imageUrl,
        dealUrl: buyUrls[index],
        sourceType: offer.providerId,
        priceVerified: offer.priceVerified ?? false,
        urlVerified: offer.urlVerified ?? false,
        observedAt: offer.observedAt.toISOString(),
        stale: this.dealCacheService.isStale(offer.observedAt, now),
        isAllTimeLow,
        lowestObservedPrice:
          lowestObservedMinor !== null ? toMajorUnits(lowestObservedMinor) : null,
        dealScore,
        alerted: Boolean(alert?.enabled),
        targetPrice:
          alert?.targetPriceMinor !== undefined ? toMajorUnits(alert.targetPriceMinor) : undefined,
      };
    });
  }

  /** The user's active price-drop alerts, newest first, as the same public deal shape
   * `GET /deals/search` returns (so `alerted`/`targetPrice` are filled in). */
  async listAlerts(userId: string): Promise<PublicMerchantDeal[]> {
    const alerts = await this.dealAlertModel
      .find({ userId: new Types.ObjectId(userId), enabled: true })
      .sort({ updatedAt: -1 })
      .exec();
    if (alerts.length === 0) return [];

    const offers = await this.offerModel
      .find({ _id: { $in: alerts.map((a) => a.merchantOfferId) } })
      .exec();
    const offerById = new Map(offers.map((o) => [o._id.toString(), o]));
    const ordered: MerchantOfferDocument[] = [];
    for (const alert of alerts) {
      const offer = offerById.get(alert.merchantOfferId.toString());
      if (offer) ordered.push(offer);
    }
    return this.toPublicMerchantDeals(ordered, userId);
  }

  async setAlert(
    userId: string,
    offerId: string,
    dto: { enabled: boolean; targetPrice?: number },
  ): Promise<DealAlertDocument> {
    const offer = await this.offerModel.findById(offerId).exec();
    if (!offer) throw new NotFoundException('Offer not found');

    return this.dealAlertModel
      .findOneAndUpdate(
        { userId: new Types.ObjectId(userId), merchantOfferId: offer._id },
        {
          $set: {
            enabled: dto.enabled,
            productId: offer.productId,
            // Start fresh: the price it is at right now doesn't count as a drop.
            lastAlertedPriceMinor: offer.finalPriceMinor,
            ...(dto.targetPrice !== undefined && {
              targetPriceMinor: toMinorUnits(dto.targetPrice),
            }),
          },
          ...(dto.targetPrice === undefined && { $unset: { targetPriceMinor: 1 } }),
        },
        { upsert: true, new: true },
      )
      .exec();
  }

  async recordClick(
    userId: string,
    offerId: string,
  ): Promise<{ redirectUrl: string; isAffiliateResolved: boolean }> {
    const offer = await this.offerModel.findById(offerId).exec();
    if (!offer) throw new NotFoundException('Offer not found');

    // Cuelinks link only for stores it reports as approved; otherwise the plain store link.
    const storeUrl = unwrapCuelinksUrl(offer.dealUrl);
    const resolved = await this.cuelinksProvider.resolveAffiliateUrl(storeUrl, userId);
    const destinationUrl = resolved ?? storeUrl;
    const isAffiliateResolved = Boolean(resolved);

    await this.dealClickModel.create({
      userId: new Types.ObjectId(userId),
      merchantOfferId: offer._id,
      productId: offer.productId,
      providerId: offer.providerId,
      destinationUrl,
      isAffiliateResolved,
    });

    return { redirectUrl: destinationUrl, isAffiliateResolved };
  }
}
