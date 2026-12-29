import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { formatINR, toMajorUnits } from '@/common/money/money.util';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { DealsProviderRegistry } from '../providers/deals-provider.registry';
import { DealAlert, DealAlertDocument } from '../schemas/deal-alert.schema';
import { MerchantOffer, MerchantOfferDocument } from '../schemas/merchant-offer.schema';
import { DealCacheService } from './deal-cache.service';
import { DealIngestionService } from './deal-ingestion.service';

/** Paid provider calls per run; offers left out go first in the next run. */
export const MAX_PRICE_REFRESHES_PER_RUN = 50;
const REFRESH_CONCURRENCY = 5;
/** No new price checks start after this, leaving room to send alerts within Vercel's 60 s limit. */
const REFRESH_TIME_BUDGET_MS = 30_000;

export interface PriceAlertRunResult {
  alerts: number;
  offersRefreshed: number;
  alertsSent: number;
}

/**
 * Price alerts on live marketplace offers (`DealAlert`). Run by the daily cron
 * (`GET /deals/check-tracked`): re-checks each watched offer's price once, however many users
 * watch it, then notifies the users whose alert it meets.
 */
@Injectable()
export class PriceAlertService {
  private readonly logger = new Logger(PriceAlertService.name);

  constructor(
    @InjectModel(DealAlert.name) private readonly dealAlertModel: Model<DealAlertDocument>,
    @InjectModel(MerchantOffer.name) private readonly offerModel: Model<MerchantOfferDocument>,
    private readonly dealsProviderRegistry: DealsProviderRegistry,
    private readonly dealIngestionService: DealIngestionService,
    private readonly dealCacheService: DealCacheService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async checkPriceAlerts(): Promise<PriceAlertRunResult> {
    const alerts = await this.dealAlertModel.find({ enabled: true }).exec();
    if (alerts.length === 0) return { alerts: 0, offersRefreshed: 0, alertsSent: 0 };

    const offerIds = [...new Set(alerts.map((a) => a.merchantOfferId.toString()))];
    // Least recently checked first (never checked sorts before any date).
    const before = await this.offerModel
      .find({ _id: { $in: offerIds } })
      .sort({ priceCheckedAt: 1 })
      .exec();
    const previousPrice = new Map(before.map((o) => [o._id.toString(), o.finalPriceMinor]));

    const offersRefreshed = await this.refreshPrices(before);

    const offers = await this.offerModel.find({ _id: { $in: offerIds } }).exec();
    const offerById = new Map(offers.map((o) => [o._id.toString(), o]));

    let alertsSent = 0;
    for (const alert of alerts) {
      const offer = offerById.get(alert.merchantOfferId.toString());
      // Never alert on an old price: only one confirmed recently, here or by a search.
      if (!offer || this.dealCacheService.isStale(offer.observedAt)) continue;
      try {
        if (await this.alertIfDropped(alert, offer, previousPrice.get(offer._id.toString()))) {
          alertsSent++;
        }
      } catch (err: unknown) {
        this.logger.warn(`[price-alerts] alert ${alert._id.toString()} failed: ${String(err)}`);
      }
    }

    this.logger.log(
      `[price-alerts] ${alerts.length} alerts, ${offersRefreshed}/${offerIds.length} prices refreshed, ${alertsSent} sent`,
    );
    return { alerts: alerts.length, offersRefreshed, alertsSent };
  }

  private async refreshPrices(offers: MerchantOfferDocument[]): Promise<number> {
    const queue = offers
      .filter((o) => {
        const provider = this.dealsProviderRegistry.getProvider(o.providerId);
        return Boolean(o.providerProductId && provider?.fetchPrice && provider.isConfigured());
      })
      .slice(0, MAX_PRICE_REFRESHES_PER_RUN);
    const deadline = Date.now() + REFRESH_TIME_BUDGET_MS;
    let refreshed = 0;

    const worker = async () => {
      while (queue.length > 0 && Date.now() < deadline) {
        const offer = queue.shift();
        if (!offer?.providerProductId) continue;
        try {
          // Marked before the call, so an offer that keeps failing doesn't block the others.
          await this.offerModel
            .updateOne({ _id: offer._id }, { $set: { priceCheckedAt: new Date() } })
            .exec();
          const provider = this.dealsProviderRegistry.getProvider(offer.providerId);
          const price = await provider?.fetchPrice?.(offer.providerProductId);
          if (!price) continue;
          await this.dealIngestionService.recordPrice(offer, price);
          refreshed++;
        } catch (err: unknown) {
          this.logger.warn(
            `[price-alerts] price check failed for offer ${offer._id.toString()}: ${String(err)}`,
          );
        }
      }
    };
    await Promise.all(Array.from({ length: REFRESH_CONCURRENCY }, worker));
    return refreshed;
  }

  private async alertIfDropped(
    alert: DealAlertDocument,
    offer: MerchantOfferDocument,
    previousPriceMinor?: number,
  ): Promise<boolean> {
    const price = offer.finalPriceMinor;
    const target = alert.targetPriceMinor ?? undefined;
    if (target !== undefined && price > target) return false;

    // Alerts saved before `lastAlertedPriceMinor` existed: a target is enough on its own;
    // without one, compare with the price stored before this run.
    const baseline =
      alert.lastAlertedPriceMinor ?? (target === undefined ? previousPriceMinor : undefined);
    if (baseline !== undefined && price >= baseline) return false;

    // Claim it first, atomically, so two overlapping runs can't both send it.
    const claimed = await this.dealAlertModel
      .updateOne(
        {
          _id: alert._id,
          enabled: true,
          $or: [{ lastAlertedPriceMinor: null }, { lastAlertedPriceMinor: { $gt: price } }],
        },
        { $set: { lastAlertedPriceMinor: price } },
      )
      .exec();
    if (claimed.modifiedCount === 0) return false;

    const now = formatINR(toMajorUnits(price));
    const detail =
      target !== undefined
        ? `Your target was ${formatINR(toMajorUnits(target))}.`
        : `It was ${formatINR(toMajorUnits(baseline ?? price))} before.`;
    await this.notificationsService.create(alert.userId.toString(), {
      title: `🔔 Price Drop: ${offer.platform}`,
      message: `${offer.title} is now ${now}. ${detail}`,
      type: 'price_drop',
      entityType: 'deal',
      entityId: offer._id.toString(),
    });
    return true;
  }
}
