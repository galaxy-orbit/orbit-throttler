import 'reflect-metadata';

export const THROTTLE_METADATA = 'throttle:options';
export const THROTTLE_SKIP_METADATA = 'throttle:skip';

export interface ThrottleOptions {
  limit?: number;
  ttl?: number;
}

export function Throttle(limit: number, ttl: number): MethodDecorator & ClassDecorator;
export function Throttle(options: ThrottleOptions): MethodDecorator & ClassDecorator;
export function Throttle(
  limitOrOptions: number | ThrottleOptions,
  ttl?: number
): MethodDecorator & ClassDecorator {
  return (target: any, propertyKey?: string | symbol, descriptor?: PropertyDescriptor) => {
    const options: ThrottleOptions = typeof limitOrOptions === 'number'
      ? { limit: limitOrOptions, ttl }
      : limitOrOptions;

    if (descriptor?.value) {
      Reflect.defineMetadata(THROTTLE_METADATA, options, descriptor.value);
    } else {
      Reflect.defineMetadata(THROTTLE_METADATA, options, target);
    }

    return descriptor as any;
  };
}

export function SkipThrottle(skip: boolean = true): MethodDecorator & ClassDecorator {
  return (target: any, propertyKey?: string | symbol, descriptor?: PropertyDescriptor) => {
    if (descriptor?.value) {
      Reflect.defineMetadata(THROTTLE_SKIP_METADATA, skip, descriptor.value);
    } else {
      Reflect.defineMetadata(THROTTLE_SKIP_METADATA, skip, target);
    }

    return descriptor as any;
  };
}
