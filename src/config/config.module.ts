import { type DynamicModule, Module } from '@nestjs/common';
import type { Env } from './env.js';
import type { Secrets } from './secrets.js';

export const ENV = Symbol('ENV');
export const SECRETS = Symbol('SECRETS');

@Module({})
export class ConfigModule {
  static forRoot(env: Env, secrets: Secrets): DynamicModule {
    return {
      module: ConfigModule,
      global: true,
      providers: [
        { provide: ENV, useValue: env },
        { provide: SECRETS, useValue: secrets },
      ],
      exports: [ENV, SECRETS],
    };
  }
}
