export interface ThrottlerOptions {
  ttl: number;
  limit: number;
  ignoreUserAgents?: RegExp[];
  skipIf?: (context: any) => boolean;
  getTracker?: (req: any) => string;
}

export interface ThrottlerModuleOptions extends ThrottlerOptions {
  storage?: ThrottlerStorage;
  errorMessage?: string | ((context: any, ttl: number) => string);
}

export interface ThrottlerStorage {
  increment(key: string, ttl: number): Promise<ThrottlerStorageRecord>;
  get(key: string): Promise<ThrottlerStorageRecord | undefined>;
  reset(key: string): Promise<void>;
}

export interface ThrottlerStorageRecord {
  totalHits: number;
  expiresAt: number;
  isBlocked: boolean;
  timeToExpire: number;
}

export interface ThrottlerRequest {
  ip?: string;
  headers?: Record<string, string>;
  url?: string;
  method?: string;
}

export interface ThrottlerContext {
  getRequest(): ThrottlerRequest;
  getResponse(): any;
  getHandler(): Function;
  getClass(): any;
}
