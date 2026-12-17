import type {
  ThrottlerModuleOptions,
  ThrottlerOptions,
  ThrottlerResolvable,
} from './interfaces/throttler.interface';

export const DEFAULT_LIMIT = 100;
export const DEFAULT_TTL = 60;
export const DEFAULT_THROTTLER_NAME = 'default';

const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

function describeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'function') return '[function]';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  return typeof value;
}

function validateResolvable(value: unknown, option: 'limit' | 'ttl', label: string): void {
  if (value === undefined || typeof value === 'function') return;
  if (option === 'limit') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(
        `ThrottlerModule: invalid "limit" for ${label}: expected a finite number >= 0 or a function, got ${describeValue(value)}`
      );
    }
    return;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `ThrottlerModule: invalid "ttl" for ${label}: expected a finite number > 0 (seconds) or a function, got ${describeValue(value)}`
    );
  }
}

function validateFunction(value: unknown, option: string, label: string): void {
  if (value === undefined) return;
  if (typeof value !== 'function') {
    throw new Error(
      `ThrottlerModule: invalid "${option}" for ${label}: expected a function, got ${describeValue(value)}`
    );
  }
}

function validateCommonOptions(options: ThrottlerModuleOptions): void {
  if (options.ignoreUserAgents !== undefined) {
    if (
      !Array.isArray(options.ignoreUserAgents) ||
      options.ignoreUserAgents.some((pattern) => !(pattern instanceof RegExp))
    ) {
      throw new Error('ThrottlerModule: invalid "ignoreUserAgents": expected an array of RegExp');
    }
  }
  validateFunction(options.skipIf, 'skipIf', 'module options');
  validateFunction(options.getTracker, 'getTracker', 'module options');
  validateFunction(options.keyGenerator, 'keyGenerator', 'module options');
  if (options.errorMessage !== undefined) {
    const valid =
      typeof options.errorMessage === 'string' || typeof options.errorMessage === 'function';
    if (!valid) {
      throw new Error(
        `ThrottlerModule: invalid "errorMessage": expected a string or function, got ${describeValue(options.errorMessage)}`
      );
    }
  }
  if (options.storage !== undefined) {
    const storage = options.storage as any;
    const valid =
      storage &&
      typeof storage === 'object' &&
      typeof storage.increment === 'function' &&
      typeof storage.get === 'function' &&
      typeof storage.reset === 'function';
    if (!valid) {
      throw new Error(
        'ThrottlerModule: invalid "storage": expected an object implementing increment/get/reset'
      );
    }
  }
}

function validateTier(tier: ThrottlerOptions, index: number): void {
  const label = tier?.name ? `throttler "${tier.name}"` : `throttler at index ${index}`;
  if (!tier || typeof tier !== 'object' || Array.isArray(tier)) {
    throw new Error(`ThrottlerModule: throttler at index ${index} must be an options object`);
  }
  if (tier.name !== undefined) {
    if (typeof tier.name !== 'string' || tier.name.trim() === '') {
      throw new Error(`ThrottlerModule: invalid throttler name at index ${index}: expected a non-empty string`);
    }
    if (!NAME_PATTERN.test(tier.name)) {
      throw new Error(
        `ThrottlerModule: invalid throttler name ${JSON.stringify(tier.name)}: only letters, digits, "_" and "-" are allowed (used in keys and response headers)`
      );
    }
  }
  if (tier.limit === undefined) {
    throw new Error(`ThrottlerModule: ${label} requires a "limit"`);
  }
  if (tier.ttl === undefined) {
    throw new Error(`ThrottlerModule: ${label} requires a "ttl"`);
  }
  validateResolvable(tier.limit, 'limit', label);
  validateResolvable(tier.ttl, 'ttl', label);
  validateFunction(tier.getTracker, 'getTracker', label);
  validateFunction(tier.keyGenerator, 'keyGenerator', label);
  validateFunction(tier.skipIf, 'skipIf', label);
  if (tier.ignoreUserAgents !== undefined) {
    if (
      !Array.isArray(tier.ignoreUserAgents) ||
      tier.ignoreUserAgents.some((pattern) => !(pattern instanceof RegExp))
    ) {
      throw new Error(`ThrottlerModule: invalid "ignoreUserAgents" for ${label}: expected an array of RegExp`);
    }
  }
}

export interface NormalizedThrottlerConfig {
  throttlers: ThrottlerOptions[];
  common: Pick<
    ThrottlerModuleOptions,
    'ignoreUserAgents' | 'skipIf' | 'getTracker' | 'keyGenerator'
  >;
}

/**
 * Validate and normalize module options into named throttler tiers.
 *
 * - `throttlers: [...]` enables named/multiple tiers. Entries require `limit`
 *   and `ttl`; `name` defaults to `"default"`.
 * - Without `throttlers`, the single-tier shorthand `{ limit?, ttl? }` builds
 *   one tier named `"default"` (defaults: 100 requests / 60 seconds).
 * - Tiers are sorted by ttl ascending (function-valued ttl last) so the
 *   tightest window is enforced first, matching NestJS.
 */
export function normalizeThrottlerOptions(options?: ThrottlerModuleOptions | null): NormalizedThrottlerConfig {
  const opts: ThrottlerModuleOptions = options ?? {};
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error(
      `ThrottlerModule: options must be an object (got ${describeValue(opts)}). Use { limit, ttl } or { throttlers: [...] }.`
    );
  }

  validateCommonOptions(opts);

  const hasTopLevelLimit = opts.limit !== undefined;
  const hasTopLevelTtl = opts.ttl !== undefined;

  let rawTiers: ThrottlerOptions[];

  if (opts.throttlers !== undefined) {
    if (hasTopLevelLimit || hasTopLevelTtl) {
      throw new Error(
        'ThrottlerModule: provide either "throttlers" or top-level "limit"/"ttl", not both'
      );
    }
    if (!Array.isArray(opts.throttlers)) {
      throw new Error('ThrottlerModule: "throttlers" must be an array of throttler options');
    }
    if (opts.throttlers.length === 0) {
      throw new Error('ThrottlerModule: "throttlers" must contain at least one throttler');
    }
    rawTiers = opts.throttlers.map((tier, index) => {
      validateTier(tier, index);
      return { ...tier };
    });
  } else {
    validateResolvable(opts.limit, 'limit', 'module options');
    validateResolvable(opts.ttl, 'ttl', 'module options');
    rawTiers = [
      {
        name: DEFAULT_THROTTLER_NAME,
        limit: opts.limit ?? DEFAULT_LIMIT,
        ttl: opts.ttl ?? DEFAULT_TTL,
      },
    ];
  }

  const seen = new Set<string>();
  const normalized = rawTiers.map((tier) => {
    const name = tier.name ?? DEFAULT_THROTTLER_NAME;
    if (seen.has(name)) {
      throw new Error(`ThrottlerModule: duplicate throttler name "${name}"`);
    }
    seen.add(name);
    return { ...tier, name };
  });

  // Stable ascending ttl sort; function-valued ttl entries keep relative order at the end.
  normalized.sort((first, second) => {
    const firstFn = typeof first.ttl === 'function';
    const secondFn = typeof second.ttl === 'function';
    if (firstFn && secondFn) return 0;
    if (firstFn) return 1;
    if (secondFn) return -1;
    return (first.ttl as number) - (second.ttl as number);
  });

  return {
    throttlers: normalized,
    common: {
      ignoreUserAgents: opts.ignoreUserAgents,
      skipIf: opts.skipIf,
      getTracker: opts.getTracker,
      keyGenerator: opts.keyGenerator,
    },
  };
}

/** Validate a value resolved at request time (function-valued limit/ttl). */
export function assertResolvableNumber(
  value: unknown,
  option: 'limit' | 'ttl',
  label: string
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(
      `ThrottlerGuard: resolved ${option} for ${label} must be a finite number, got ${describeValue(value)}`
    );
  }
  if (option === 'limit' && value < 0) {
    throw new Error(`ThrottlerGuard: resolved limit for ${label} must be >= 0, got ${value}`);
  }
  if (option === 'ttl' && value <= 0) {
    throw new Error(`ThrottlerGuard: resolved ttl for ${label} must be > 0 (seconds), got ${value}`);
  }
  return value;
}

/** Resolve a static or function-valued limit/ttl option per request. */
export async function resolveResolvableNumber(
  value: ThrottlerResolvable<number>,
  option: 'limit' | 'ttl',
  label: string,
  context: any
): Promise<number> {
  const resolved = typeof value === 'function' ? await value(context) : value;
  return assertResolvableNumber(resolved, option, label);
}
