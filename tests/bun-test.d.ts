declare module "bun:test" {
  type MaybePromise<T> = T | Promise<T>;

  export function test(name: string, fn: () => MaybePromise<void>): void;
  export function beforeAll(fn: () => MaybePromise<void>, timeoutMs?: number): void;
  export function afterAll(fn: () => MaybePromise<void>): void;
}
