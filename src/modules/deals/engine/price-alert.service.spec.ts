import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Model, Types } from 'mongoose';

import { NotificationsService } from '@/modules/notifications/notifications.service';
import { DEALS_PROVIDERS, DealsProviderRegistry } from '../providers/deals-provider.registry';
import { DealAlert, DealAlertDocument, DealAlertSchema } from '../schemas/deal-alert.schema';
import { DealSearchLog, DealSearchLogSchema } from '../schemas/deal-search-log.schema';
import {
  MerchantOffer,
  MerchantOfferDocument,
  MerchantOfferSchema,
} from '../schemas/merchant-offer.schema';
import { PriceHistory, PriceHistorySchema } from '../schemas/price-history.schema';
import { Product, ProductSchema } from '../schemas/product.schema';
import { DealCacheService } from './deal-cache.service';
import { DealIngestionService } from './deal-ingestion.service';
import { MAX_PRICE_REFRESHES_PER_RUN, PriceAlertService } from './price-alert.service';

const YESTERDAY = new Date(Date.now() - 24 * 60 * 60 * 1000);

describe('PriceAlertService', () => {
  let mongod: MongoMemoryServer;
  let moduleRef: TestingModule;
  let service: PriceAlertService;
  let offerModel: Model<MerchantOfferDocument>;
  let alertModel: Model<DealAlertDocument>;
  const fetchPrice = jest.fn();
  const notify = jest.fn();

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(mongod.getUri()),
        MongooseModule.forFeature([
          { name: Product.name, schema: ProductSchema },
          { name: MerchantOffer.name, schema: MerchantOfferSchema },
          { name: PriceHistory.name, schema: PriceHistorySchema },
          { name: DealAlert.name, schema: DealAlertSchema },
          { name: DealSearchLog.name, schema: DealSearchLogSchema },
        ]),
      ],
      providers: [
        PriceAlertService,
        DealIngestionService,
        DealCacheService,
        DealsProviderRegistry,
        {
          provide: DEALS_PROVIDERS,
          useValue: [{ id: 'amazon', isConfigured: () => true, search: jest.fn(), fetchPrice }],
        },
        { provide: NotificationsService, useValue: { create: notify } },
      ],
    }).compile();
    service = moduleRef.get(PriceAlertService);
    offerModel = moduleRef.get(getModelToken(MerchantOffer.name));
    alertModel = moduleRef.get(getModelToken(DealAlert.name));
  }, 60_000);

  beforeEach(async () => {
    fetchPrice.mockReset();
    notify.mockReset().mockResolvedValue(undefined);
    await offerModel.deleteMany({});
    await alertModel.deleteMany({});
  });

  afterAll(async () => {
    await moduleRef.close();
    await mongod.stop();
  });

  /** An offer at ₹1,000, last confirmed yesterday. */
  const makeOffer = (asin = 'ASIN1') =>
    offerModel.create({
      productId: new Types.ObjectId(),
      providerId: 'amazon',
      providerProductId: asin,
      title: 'Earbuds',
      platform: 'Amazon.in',
      originalPriceMinor: 2000_00,
      currentPriceMinor: 1000_00,
      deliveryChargeMinor: 0,
      finalPriceMinor: 1000_00,
      dealUrl: 'https://www.amazon.in/dp/x',
      observedAt: YESTERDAY,
    });

  const makeAlert = (offer: MerchantOfferDocument, extra: Partial<DealAlert> = {}) =>
    alertModel.create({
      userId: new Types.ObjectId(),
      merchantOfferId: offer._id,
      productId: offer.productId,
      enabled: true,
      lastAlertedPriceMinor: 1000_00,
      ...extra,
    });

  const priceIs = (currentPrice: number) =>
    fetchPrice.mockResolvedValue({ currentPrice, originalPrice: 2000 });

  it('alerts when the refreshed price reaches the target, and saves the new price', async () => {
    const offer = await makeOffer();
    const alert = await makeAlert(offer, { targetPriceMinor: 900_00 });
    priceIs(850);

    expect(await service.checkPriceAlerts()).toEqual({
      alerts: 1,
      offersRefreshed: 1,
      alertsSent: 1,
    });
    expect(notify).toHaveBeenCalledWith(
      alert.userId.toString(),
      expect.objectContaining({ type: 'price_drop', entityId: offer._id.toString() }),
    );
    expect((await offerModel.findById(offer._id))?.finalPriceMinor).toBe(850_00);
  });

  it('stays quiet while the price is above the target', async () => {
    await makeAlert(await makeOffer(), { targetPriceMinor: 900_00 });
    priceIs(950);
    expect((await service.checkPriceAlerts()).alertsSent).toBe(0);
  });

  it('without a target, alerts on any drop below the price when it was set', async () => {
    await makeAlert(await makeOffer());
    priceIs(1000);
    expect((await service.checkPriceAlerts()).alertsSent).toBe(0);
    priceIs(990);
    expect((await service.checkPriceAlerts()).alertsSent).toBe(1);
  });

  it('handles alerts saved before the baseline price existed', async () => {
    await makeAlert(await makeOffer(), { lastAlertedPriceMinor: undefined });
    priceIs(1000);
    expect((await service.checkPriceAlerts()).alertsSent).toBe(0);
    priceIs(900);
    expect((await service.checkPriceAlerts()).alertsSent).toBe(1);
  });

  it('never repeats an alert at the same price, but alerts again on a further drop', async () => {
    await makeAlert(await makeOffer(), { targetPriceMinor: 900_00 });
    priceIs(850);
    await service.checkPriceAlerts();
    await service.checkPriceAlerts();
    expect(notify).toHaveBeenCalledTimes(1);
    priceIs(800);
    await service.checkPriceAlerts();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('sends one alert when two runs overlap', async () => {
    await makeAlert(await makeOffer(), { targetPriceMinor: 900_00 });
    priceIs(850);
    await Promise.all([service.checkPriceAlerts(), service.checkPriceAlerts()]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('checks a shared offer once for every user watching it', async () => {
    const offer = await makeOffer();
    await makeAlert(offer);
    await makeAlert(offer);
    priceIs(900);
    expect((await service.checkPriceAlerts()).alertsSent).toBe(2);
    expect(fetchPrice).toHaveBeenCalledTimes(1);
  });

  it('ignores disabled alerts', async () => {
    await makeAlert(await makeOffer(), { enabled: false });
    await service.checkPriceAlerts();
    expect(fetchPrice).not.toHaveBeenCalled();
  });

  it('does not alert on an old price when the provider fails, and checks the other offers', async () => {
    await makeAlert(await makeOffer('BAD'), {
      targetPriceMinor: 5000_00,
      lastAlertedPriceMinor: undefined,
    });
    await makeAlert(await makeOffer('GOOD'), { targetPriceMinor: 900_00 });
    fetchPrice.mockImplementation(async (asin: string) => {
      if (asin === 'BAD') throw new Error('down');
      return { currentPrice: 850, originalPrice: 2000 };
    });
    expect((await service.checkPriceAlerts()).alertsSent).toBe(1);
  });

  it('caps paid checks per run and starts with the skipped offers next time', async () => {
    for (let i = 0; i < MAX_PRICE_REFRESHES_PER_RUN + 1; i++)
      await makeAlert(await makeOffer(`A${i}`));
    priceIs(1000);
    await service.checkPriceAlerts();
    const checked = new Set(fetchPrice.mock.calls.map(([asin]) => asin as string));
    expect(checked.size).toBe(MAX_PRICE_REFRESHES_PER_RUN);
    await service.checkPriceAlerts();
    expect(new Set(fetchPrice.mock.calls.map(([asin]) => asin as string)).size).toBe(
      MAX_PRICE_REFRESHES_PER_RUN + 1,
    );
  });
});
