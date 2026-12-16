import bcrypt from 'bcryptjs';

export const BCRYPT_ROUNDS = 10;

// Pre-computed dummy hash (cost 10) for constant-time comparison when user does not exist
const DUMMY_PASSWORD_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8uJ3fO7p4T5L5l8p9W8m7G6v5Q4k3O';

export async function hashPassword(plaintext: string): Promise<string> {
  return bcrypt.hash(plaintext, BCRYPT_ROUNDS);
}

export async function verifyPassword(plaintext: string, hash: string | null | undefined): Promise<boolean> {
  const target = hash && hash.length > 0 ? hash : DUMMY_PASSWORD_HASH;
  const matched = await bcrypt.compare(plaintext, target);
  return Boolean(hash) && matched;
}
