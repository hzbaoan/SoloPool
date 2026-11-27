declare const expect: any;
declare const jest: any;
declare const describe: any;
declare const it: any;
declare const test: any;
declare function beforeEach(fn: (...args: any[]) => any, timeout?: number): void;
declare function afterEach(fn: (...args: any[]) => any, timeout?: number): void;
declare function beforeAll(fn: (...args: any[]) => any, timeout?: number): void;
declare function afterAll(fn: (...args: any[]) => any, timeout?: number): void;
declare namespace jest {
  type Mock<T = any, A extends any[] = any[]> = any;
  type Mocked<T> = T;
  type SpyInstance<T = any, A extends any[] = any[]> = any;
}
