import { Injectable, type OnModuleInit } from '@nestjs/common';
import argon2 from 'argon2';
import { randomBytes } from 'node:crypto';

/** OWASP Password Storage Cheat Sheet minimum for Argon2id: 19 MiB memory, 2 iterations, 1 lane. */
export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, ARGON2_OPTIONS);
}

@Injectable()
export class PasswordHasher implements OnModuleInit {
  /**
   * Verified when there is no account or no password, so every login does the same work. Hashed with the
   * same ARGON2_OPTIONS as real passwords, and at startup, so the first unknown-account login is not slower.
   */
  private dummyHash?: Promise<string>;

  async onModuleInit(): Promise<void> {
    await this.dummy();
  }

  hash(password: string): Promise<string> {
    return hashPassword(password);
  }

  /** Always runs one Argon2id verification. Returns false when hash is missing, even if the dummy matches. */
  async verify(hash: string | null | undefined, password: string): Promise<boolean> {
    const target = hash ?? (await this.dummy());
    try {
      return (await argon2.verify(target, password)) && Boolean(hash);
    } catch {
      return false;
    }
  }

  needsRehash(hash: string): boolean {
    return argon2.needsRehash(hash, ARGON2_OPTIONS);
  }

  private dummy(): Promise<string> {
    this.dummyHash ??= hashPassword(randomBytes(32).toString('hex'));
    return this.dummyHash;
  }
}
