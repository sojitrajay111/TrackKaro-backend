/**
 * Creates the admin account for the website's /admin page, in the database MONGO_URI points to:
 *
 *   npm run seed:admin -- owner@example.com "Owner Name"
 *
 * Prints a generated password once. If the email already has an account nothing changes, because
 * sign-up doesn't verify emails and it may be someone else's; add --promote once you're sure it's
 * yours (its password stays the same).
 */
import { randomBytes } from 'crypto';

import * as bcrypt from 'bcrypt';
import { config } from 'dotenv';
import { connect, disconnect, Model, model } from 'mongoose';

import { User, UserSchema } from '@/modules/users/schemas/user.schema';

export type SeedResult =
  { status: 'created'; password: string } | { status: 'promoted' | 'exists' | 'already-admin' };

export async function seedAdmin(
  users: Model<User>,
  input: { email: string; name: string; promote?: boolean },
): Promise<SeedResult> {
  const email = input.email.trim().toLowerCase();
  const existing = await users.findOne({ email }).exec();
  if (existing) {
    if (existing.isAdmin) return { status: 'already-admin' };
    if (!input.promote) return { status: 'exists' };
    existing.isAdmin = true;
    await existing.save();
    return { status: 'promoted' };
  }
  const password = randomBytes(12).toString('base64url');
  await users.create({
    email,
    name: input.name.trim(),
    passwordHash: await bcrypt.hash(password, 12),
    isAdmin: true,
  });
  return { status: 'created', password };
}

async function main() {
  config();
  const args = process.argv.slice(2);
  const [email, name = 'Admin'] = args.filter((a) => !a.startsWith('--'));
  if (!email || !/^\S+@\S+\.\S+$/.test(email)) throw new Error('Give the admin email.');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set.');

  await connect(process.env.MONGO_URI, { autoIndex: false, serverSelectionTimeoutMS: 15_000 });
  try {
    const result = await seedAdmin(model<User>(User.name, UserSchema), {
      email,
      name,
      promote: args.includes('--promote'),
    });
    console.log(`Status: ${result.status}`);
    if (result.status === 'created') console.log(`Email: ${email}\nPassword: ${result.password}`);
    if (result.status === 'exists')
      console.log('This email already has an account. Nothing changed; see --promote.');
  } finally {
    await disconnect();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
