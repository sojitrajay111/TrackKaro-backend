import * as dns from 'dns';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication } from '@nestjs/common';
import helmet from 'helmet';

// Fix for Node.js SRV query ECONNREFUSED on Windows / local ISP DNS. Local development only:
// in production the platform's own resolver is the right one.
if (!process.env.VERCEL && process.env.NODE_ENV !== 'production') {
  try {
    dns.setServers(['8.8.8.8', '8.8.4.4']);
  } catch {
    // Ignored in environments where setServers is restricted
  }
}

/** This project's own Vercel deployments (production and previews), not every *.vercel.app site. */
const OWN_VERCEL_ORIGIN = /^https:\/\/track-?karo[a-z0-9-]*\.vercel\.app$/;

import { AppModule } from './app.module';
import { AllExceptionsFilter } from '@/common/filters/http-exception.filter';
import { requestContext } from '@/common/http/request-context';
import { AppConfig } from '@/config/configuration';

let cachedApp: INestApplication | null = null;

export async function bootstrapApp(): Promise<INestApplication> {
  if (cachedApp) {
    return cachedApp;
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const config = app.get(ConfigService<AppConfig>);

  // Bill scans send the photo as base64 JSON; Express's default 100kb cap rejected real photos.
  // Kept under Vercel's 4.5MB request ceiling.
  app.useBodyParser('json', { limit: '4mb' });

  // Disable Express ETag so responses are not cached as 304 without CORS headers
  app.getHttpAdapter().getInstance().set('etag', false);
  // On Vercel every request arrives through its proxy; without this, req.ip is the proxy's
  // address and all users would share one rate-limit bucket. Vercel sets X-Forwarded-For itself.
  if (process.env.VERCEL) app.set('trust proxy', true);

  app.use(requestContext);
  app.use(helmet());
  const configuredOrigins = config.get('corsOrigins', { infer: true }) ?? [];
  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (
        configuredOrigins.includes('*') ||
        configuredOrigins.includes(origin) ||
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
        OWN_VERCEL_ORIGIN.test(origin)
      ) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());

  await app.init();
  cachedApp = app;
  return cachedApp;
}

// Local standalone server
if (!process.env.VERCEL) {
  bootstrapApp().then(async (app) => {
    const config = app.get(ConfigService<AppConfig>);
    const port = config.get('port', { infer: true }) ?? 4000;
    await app.listen(port);
    // eslint-disable-next-line no-console
    console.log(`TrackKaro API listening on http://localhost:${port}`);
  });
}

// Vercel Serverless Function entrypoint
export default async function handler(req: any, res: any) {
  const app = await bootstrapApp();
  const instance = app.getHttpAdapter().getInstance();
  return instance(req, res);
}
