import 'reflect-metadata';
import type {
  ThrottlerGetTracker,
  ThrottlerKeyGenerator,
  ThrottlerSkipIf,
  ThrottlerResolvable,
} from '../interfaces/throttler.interface';

export const THROTTLE_METADATA = 'throttle:options';
export const THROTTLE_NAMED_METADATA = 'throttle:named';
export const THROTTLE_SKIP_METADATA = 'throttle:skip';
export const THROTTLE_SKIP_NAMED_METADATA = 'throttle:skip:named';

export interface ThrottleOptions {
  limit?: ThrottlerResolvable<number>;
  ttl?: ThrottlerResolvable<number>;
  keyGenerator?: ThrottlerKeyGenerator;
  getTracker?: ThrottlerGetTracker;
  skipIf?: ThrottlerSkipIf;
  ignoreUserAgents?: RegExp[];
}

/** Named throttler overrides, e.g. `{ short: { limit: 3, ttl: 10 }, long: { limit: 10, ttl: 60 } }`. */
export interface ThrottleNamedOptions {
  [name: string]: ThrottleOptions;
}

export type SkipThrottleOptions = { [name: string]: boolean };

const KNOWN_OPTION_KEYS = new Set([
  'limit',
  'ttl',
  'keyGenerator',
  'getTracker',
  'skipIf',
  'ignoreUserAgents',
]);

function describeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'function') return '[function]';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  return typeof value;
}

function validateResolvable(value: any, option: 'limit' | 'ttl', label: string): void {
  if (value === undefined || typeof value === 'function') return;
  if (option === 'limit') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`Throttle: invalid "limit" for ${label}: expected a finite number >= 0 or a function, got ${describeValue(value)}`);
    }
    return;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Throttle: invalid "ttl" for ${label}: expected a finite number > 0 (seconds) or a function, got ${describeValue(value)}`);
  }
}

function validateThrottleOptions(options: any, label: string): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error(`Throttle: ${label} must be an options object`);
  }
  for (const key of Object.keys(options)) {
    if (!KNOWN_OPTION_KEYS.has(key)) {
      throw new Error(
        `Throttle: unknown option "${key}" for ${label}. Use the flat form { limit, ttl, keyGenerator?, getTracker?, skipIf?, ignoreUserAgents? } or the named form { <name>: { limit, ttl } }.`
      );
    }
  }
  validateResolvable(options.limit, 'limit', label);
  validateResolvable(options.ttl, 'ttl', label);
  for (const fnKey of ['keyGenerator', 'getTracker', 'skipIf'] as const) {
    const value = options[fnKey];
    if (value !== undefined && typeof value !== 'function') {
      throw new Error(`Throttle: invalid "${fnKey}" for ${label}: expected a function, got ${describeValue(value)}`);
    }
  }
  if (options.ignoreUserAgents !== undefined) {
    if (
      !Array.isArray(options.ignoreUserAgents) ||
      options.ignoreUserAgents.some((pattern: unknown) => !(pattern instanceof RegExp))
    ) {
      throw new Error(`Throttle: invalid "ignoreUserAgents" for ${label}: expected an array of RegExp`);
    }
  }
}

function isNamedMap(input: any): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const keys = Object.keys(input);
  if (keys.length === 0) return false;
  if (keys.some((key) => KNOWN_OPTION_KEYS.has(key))) return false;
  // Values must all be tier option objects (arrays are rejected inside
  // validateThrottleOptions with a clear "must be an options object" error).
  return keys.every((key) => input[key] && typeof input[key] === 'object');
}

function validateNamedMap(map: Record<string, any>): void {
  for (const [name, entry] of Object.entries(map)) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error('Throttle: named throttler names must be non-empty strings');
    }
    validateThrottleOptions(entry, `throttler "${name}"`);
  }
}

export function Throttle(
  limit: ThrottlerResolvable<number>,
  ttl: ThrottlerResolvable<number>
): MethodDecorator & ClassDecorator;
export function Throttle(options: ThrottleOptions): MethodDecorator & ClassDecorator;
export function Throttle(options: ThrottleNamedOptions): MethodDecorator & ClassDecorator;
export function Throttle(
  limitOrOptions: number | ThrottlerResolvable<number> | ThrottleOptions | ThrottleNamedOptions,
  ttl?: ThrottlerResolvable<number>
): MethodDecorator & ClassDecorator {
  let flatOptions: ThrottleOptions | undefined;
  let namedOptions: Record<string, ThrottleOptions> | undefined;

  if (typeof limitOrOptions === 'number' || typeof limitOrOptions === 'function') {
    flatOptions = { limit: limitOrOptions as any, ttl };
    validateThrottleOptions(flatOptions, 'options');
  } else if (isNamedMap(limitOrOptions)) {
    validateNamedMap(limitOrOptions as Record<string, any>);
    namedOptions = {};
    for (const [name, entry] of Object.entries(limitOrOptions as Record<string, ThrottleOptions>)) {
      namedOptions[name] = Array.isArray(entry) ? entry : { ...entry };
    }
  } else {
    flatOptions = limitOrOptions as ThrottleOptions;
    validateThrottleOptions(flatOptions, 'options');
  }

  return (target: any, propertyKey?: string | symbol, descriptor?: PropertyDescriptor) => {
    const reflectionTarget = descriptor?.value ?? target;

    if (namedOptions) {
      const existing: Record<string, ThrottleOptions> =
        Reflect.getMetadata(THROTTLE_NAMED_METADATA, reflectionTarget) || {};
      Reflect.defineMetadata(
        THROTTLE_NAMED_METADATA,
        { ...existing, ...namedOptions },
        reflectionTarget
      );
    } else if (flatOptions) {
      Reflect.defineMetadata(THROTTLE_METADATA, flatOptions, reflectionTarget);
    }

    return descriptor as any;
  };
}

export function SkipThrottle(skip?: boolean): MethodDecorator & ClassDecorator;
export function SkipThrottle(skip: SkipThrottleOptions): MethodDecorator & ClassDecorator;
export function SkipThrottle(
  skipOrMap: boolean | SkipThrottleOptions = true
): MethodDecorator & ClassDecorator {
  let flatSkip: boolean | undefined;
  let namedSkip: SkipThrottleOptions | undefined;

  if (typeof skipOrMap === 'boolean') {
    flatSkip = skipOrMap;
  } else if (skipOrMap && typeof skipOrMap === 'object' && !Array.isArray(skipOrMap)) {
    namedSkip = {};
    for (const [name, value] of Object.entries(skipOrMap)) {
      if (typeof value !== 'boolean') {
        throw new Error(`SkipThrottle: invalid skip value for throttler "${name}": expected a boolean, got ${describeValue(value)}`);
      }
      namedSkip[name] = value;
    }
  } else {
    throw new Error(`SkipThrottle: expected a boolean or a { [name]: boolean } map, got ${describeValue(skipOrMap)}`);
  }

  return (target: any, propertyKey?: string | symbol, descriptor?: PropertyDescriptor) => {
    const reflectionTarget = descriptor?.value ?? target;

    if (namedSkip) {
      const existing: Record<string, boolean> =
        Reflect.getMetadata(THROTTLE_SKIP_NAMED_METADATA, reflectionTarget) || {};
      Reflect.defineMetadata(THROTTLE_SKIP_NAMED_METADATA, { ...existing, ...namedSkip }, reflectionTarget);
    } else {
      Reflect.defineMetadata(THROTTLE_SKIP_METADATA, flatSkip, reflectionTarget);
    }

    return descriptor as any;
  };
}