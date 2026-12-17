/** DI tokens shared by ThrottlerModule and ThrottlerGuard (kept in a leaf module to avoid circular imports). */
export const THROTTLER_OPTIONS = Symbol('THROTTLER_OPTIONS');
export const THROTTLER_GUARD = Symbol('THROTTLER_GUARD');
export const THROTTLER_STORAGE = Symbol('THROTTLER_STORAGE');
