import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { Test, type TestingModule } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';

import configuration from '@/config/configuration';
import { MailService } from '@/common/mail/mail.service';
import { DealsModule } from '@/modules/deals/deals.module';
import { DealsService } from '@/modules/deals/deals.service';
import { UsersModule } from '@/modules/users/users.module';
import { AuthService } from './auth.service';
import { PasswordResetOtp, PasswordResetOtpSchema } from './schemas/password-reset-otp.schema';
import { RefreshToken, RefreshTokenSchema } from './schemas/refresh-token.schema';
import { createHash } from 'crypto';

describe('AuthService', () => {
  let mongod: MongoMemoryServer;
  let moduleRef: TestingModule;
  let authService: AuthService;

  beforeAll(async () => {
    jest.setTimeout(30_000);
    process.env.JWT_ACCESS_SECRET = 'test-access-secret';
    process.env.JWT_ACCESS_TTL = '15m';
    process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
    process.env.JWT_REFRESH_TTL = '30d';

    mongod = await MongoMemoryServer.create();

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
        MongooseModule.forRoot(mongod.getUri()),
        MongooseModule.forFeature([
          { name: RefreshToken.name, schema: RefreshTokenSchema },
          { name: PasswordResetOtp.name, schema: PasswordResetOtpSchema },
        ]),
        JwtModule.register({ secret: 'test-access-secret', signOptions: { expiresIn: '15m' } }),
        UsersModule,
        DealsModule,
      ],
      providers: [
        AuthService,
        {
          provide: MailService,
          useValue: {
            sendPasswordResetOtp: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    authService = moduleRef.get(AuthService);
    jest.spyOn(moduleRef.get(DealsService), 'seedDefaultDeals').mockResolvedValue(undefined);
  }, 60_000);

  afterAll(async () => {
    await moduleRef.close();
    await mongod.stop();
  });

  /** Moves a consumed token's rotation time outside the reuse grace window. */
  const ageRotation = async (refreshToken: string) => {
    const model = moduleRef.get<Model<RefreshToken>>(getModelToken(RefreshToken.name));
    const tokenHash = createHash('sha256').update(refreshToken).digest('hex');
    const res = await model
      .updateOne({ tokenHash }, { rotatedAt: new Date(Date.now() - 5 * 60 * 1000) })
      .exec();
    expect(res.matchedCount).toBe(1);
  };

  const credentials = { email: 'demo@trackkaro.app', password: 'password123', name: 'Demo User' };

  it('registers a new user and issues a token pair', async () => {
    const tokens = await authService.register(credentials);

    expect(tokens.accessToken).toBeTruthy();
    expect(tokens.refreshToken).toBeTruthy();
    expect(tokens.user.email).toBe(credentials.email);
  }, 30_000); // First real DB write in the suite: bcrypt cost-12 hashing plus the in-memory Mongo connection settling can occasionally exceed 15s on Windows.

  it('rejects registering the same email twice', async () => {
    await expect(authService.register(credentials)).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects login with the wrong password', async () => {
    await expect(
      authService.login({ email: credentials.email, password: 'wrong-password' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('logs in with correct credentials and issues a fresh token pair', async () => {
    const tokens = await authService.login({
      email: credentials.email,
      password: credentials.password,
    });
    expect(tokens.refreshToken).toBeTruthy();
  });

  it('rotates the refresh token on refresh, invalidating the old one', async () => {
    const initial = await authService.login({
      email: credentials.email,
      password: credentials.password,
    });

    const rotated = await authService.refresh(initial.refreshToken);
    expect(rotated.refreshToken).not.toBe(initial.refreshToken);
    await ageRotation(initial.refreshToken);

    // Once the grace window has passed, the old (now-revoked) token must no longer work at all.
    await expect(authService.refresh(initial.refreshToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('detects refresh-token reuse and revokes the entire token family', async () => {
    const initial = await authService.login({
      email: credentials.email,
      password: credentials.password,
    });
    const rotated = await authService.refresh(initial.refreshToken);
    await ageRotation(initial.refreshToken);

    // Replaying the already-consumed `initial` token simulates a stolen token being used
    // after the legitimate client already rotated past it.
    await expect(authService.refresh(initial.refreshToken)).rejects.toThrow(/reuse detected/i);

    // Reuse detection must also revoke the token that was legitimately issued from rotation —
    // the whole family is burned, not just the replayed token.
    await expect(authService.refresh(rotated.refreshToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('lets a just-rotated token refresh again within the grace window (lost response / two tabs)', async () => {
    const initial = await authService.login({
      email: credentials.email,
      password: credentials.password,
    });
    const first = await authService.refresh(initial.refreshToken);
    const second = await authService.refresh(initial.refreshToken);

    expect(second.refreshToken).not.toBe(first.refreshToken);
    // Neither branch was burned: both new tokens keep working.
    await expect(authService.refresh(first.refreshToken)).resolves.toBeTruthy();
    await expect(authService.refresh(second.refreshToken)).resolves.toBeTruthy();
  });

  it('logout revokes the refresh token', async () => {
    const tokens = await authService.login({
      email: credentials.email,
      password: credentials.password,
    });
    await authService.logout(tokens.refreshToken);

    await expect(authService.refresh(tokens.refreshToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('logoutAll revokes all active refresh tokens for the user', async () => {
    const tokens = await authService.login({
      email: credentials.email,
      password: credentials.password,
    });
    await authService.logoutAll(tokens.user.id);

    await expect(authService.refresh(tokens.refreshToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
  describe('password reset codes', () => {
    const mail = () => moduleRef.get(MailService).sendPasswordResetOtp as jest.Mock;
    const otpModel = () =>
      moduleRef.get<Model<PasswordResetOtp>>(getModelToken(PasswordResetOtp.name));
    const requestCode = async () => {
      await otpModel().deleteMany({}).exec();
      mail().mockClear();
      await authService.forgotPassword({ email: credentials.email });
      return mail().mock.calls[0][1] as string;
    };

    it('gives parallel guesses only MAX_VERIFY_ATTEMPTS tries in total', async () => {
      const code = await requestCode();
      const wrong = code === '000000' ? '111111' : '000000';
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          authService.resetPassword({
            email: credentials.email,
            otp: wrong,
            newPassword: 'newpass123',
          }),
        ),
      );
      const incorrect = results.filter(
        (r) => r.status === 'rejected' && /Incorrect code/.test(String(r.reason?.message)),
      );
      expect(incorrect).toHaveLength(5);
      // The code is used up now, even the right one.
      await expect(
        authService.resetPassword({
          email: credentials.email,
          otp: code,
          newPassword: 'newpass123',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('sends at most one code a minute per address', async () => {
      await requestCode();
      await authService.forgotPassword({ email: credentials.email });
      expect(mail()).toHaveBeenCalledTimes(1);
    });
  });
});
