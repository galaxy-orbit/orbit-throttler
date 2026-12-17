import type { DynamicModule } from '@galaxy-stack/orbit-core';
import type { ThrottlerModuleOptions, ThrottlerStorage } from './interfaces/throttler.interface';
import { ThrottlerGuard } from './guards/throttler.guard';
import { ThrottlerMemoryStorage } from './storage/memory.storage';
import { THROTTLER_GUARD, THROTTLER_OPTIONS, THROTTLER_STORAGE } from './constants';
import { normalizeThrottlerOptions } from './throttler-options';

export { THROTTLER_GUARD, THROTTLER_OPTIONS, THROTTLER_STORAGE };

export interface ThrottlerAsyncOptions {
  imports?: any[];
  useFactory: (...args: any[]) => Promise<ThrottlerModuleOptions> | ThrottlerModuleOptions;
  inject?: any[];
}

export class ThrottlerModule {
  static forRoot(options: ThrottlerModuleOptions): DynamicModule {
    // Fail fast on invalid configuration (bad limits/ttls/names/storage).
    normalizeThrottlerOptions(options);
    return {
      module: ThrottlerModule,
      global: true,
      providers: [
        {
          provide: THROTTLER_OPTIONS,
          useValue: options,
        },
        {
          provide: THROTTLER_STORAGE,
          useFactory: (opts: ThrottlerModuleOptions) => opts.storage || new ThrottlerMemoryStorage(),
          inject: [THROTTLER_OPTIONS],
        },
        {
          provide: THROTTLER_GUARD,
          useFactory: (opts: ThrottlerModuleOptions, storage: ThrottlerStorage) => {
            return new ThrottlerGuard({ ...opts, storage });
          },
          inject: [THROTTLER_OPTIONS, THROTTLER_STORAGE],
        },
        {
          provide: ThrottlerGuard,
          useExisting: THROTTLER_GUARD,
        },
      ],
      exports: [THROTTLER_OPTIONS, THROTTLER_GUARD, THROTTLER_STORAGE, ThrottlerGuard],
    };
  }

  static forRootAsync(options: ThrottlerAsyncOptions): DynamicModule {
    return {
      module: ThrottlerModule,
      global: true,
      imports: options.imports || [],
      providers: [
        {
          provide: THROTTLER_OPTIONS,
          useFactory: options.useFactory,
          inject: options.inject || [],
        },
        {
          provide: THROTTLER_STORAGE,
          useFactory: (opts: ThrottlerModuleOptions) => {
            return opts.storage || new ThrottlerMemoryStorage();
          },
          inject: [THROTTLER_OPTIONS],
        },
        {
          provide: THROTTLER_GUARD,
          useFactory: (opts: ThrottlerModuleOptions, storage: ThrottlerStorage) => {
            return new ThrottlerGuard({ ...opts, storage });
          },
          inject: [THROTTLER_OPTIONS, THROTTLER_STORAGE],
        },
        {
          provide: ThrottlerGuard,
          useExisting: THROTTLER_GUARD,
        },
      ],
      exports: [THROTTLER_OPTIONS, THROTTLER_GUARD, THROTTLER_STORAGE, ThrottlerGuard],
    };
  }
}
