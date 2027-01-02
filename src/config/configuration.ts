export interface AppConfig {
  port: number;
  /** True on Vercel or with NODE_ENV=production; turns off test-only routes. */
  isProduction: boolean;
  /** Shared secret Vercel Cron sends as `Authorization: Bearer <secret>`. Empty = cron routes refuse. */
  cronSecret: string;
  mongoUri: string;
  jwt: {
    accessSecret: string;
    accessTtl: string;
    refreshSecret: string;
    refreshTtl: string;
  };
  corsOrigins: string[];
  /** Accounts that may open the admin page, lowercase. Empty = nobody. */
  adminEmails: string[];
  geminiApiKey: string;
  openaiApiKey: string;
  email: {
    user: string;
    passcode: string;
  };
  deals: {
    /** 'provider' (default, production target) tries real marketplace providers only, e.g.
     * Cuelinks. 'legacy' uses the old Gemini-generated deal finder, kept for comparison during
     * the rollout. See deals.service.ts#discoverDeals. */
    engineMode: 'provider' | 'legacy';
  };
  cuelinks: {
    apiKey: string;
    channelId: string;
    /** `CUELINKS_AFFILIATE_LINKS=on`: wrap Buy links for approved stores. Off by default. */
    affiliateLinksEnabled: boolean;
  };
  rapidapi: {
    key: string;
  };
  /** Firebase service account for push (FCM). All three must be set, or push stays off. */
  firebase: {
    projectId: string;
    clientEmail: string;
    privateKey: string;
  };
}

export default (): AppConfig => ({
  port: parseInt(process.env.PORT ?? '4000', 10),
  isProduction: process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL),
  cronSecret: process.env.CRON_SECRET ?? '',
  mongoUri: process.env.MONGO_URI ?? 'mongodb://localhost:27017/trackkaro',
  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET ?? '',
    accessTtl: process.env.JWT_ACCESS_TTL ?? '15m',
    refreshSecret: process.env.JWT_REFRESH_SECRET ?? '',
    refreshTtl: process.env.JWT_REFRESH_TTL ?? '30d',
  },
  corsOrigins: (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  adminEmails: (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
  geminiApiKey: process.env.GEMINI_API_KEY ?? '',
  openaiApiKey: process.env.OPENAI_API_KEY ?? '',
  email: {
    user: process.env.EMAIL_USER ?? '',
    passcode: process.env.EMAIL_PASSCODE ?? '',
  },
  deals: {
    engineMode: process.env.DEALS_ENGINE_MODE === 'legacy' ? 'legacy' : 'provider',
  },
  cuelinks: {
    apiKey: process.env.CUELINKS_API_KEY ?? '',
    channelId: process.env.CUELINKS_CHANNEL_ID ?? '',
    affiliateLinksEnabled:
      (process.env.CUELINKS_AFFILIATE_LINKS ?? '').trim().toLowerCase() === 'on',
  },
  rapidapi: {
    key: process.env.RAPIDAPI_KEY ?? '',
  },
  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID ?? '',
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL ?? '',
    // Env vars hold the PEM on one line with literal "\n"; turn those back into newlines.
    privateKey: (process.env.FIREBASE_PRIVATE_KEY ?? '').replace(/\\n/g, '\n'),
  },
});
