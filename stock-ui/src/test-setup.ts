import { afterEach, expect, vi } from 'vitest';

function attachJasmineAnd<T extends object>(spy: T): T {
  if ('and' in spy) {
    return spy;
  }
  const mock = spy as unknown as {
    mockResolvedValue: (value?: unknown) => unknown;
    mockReturnValue: (value?: unknown) => unknown;
    mockImplementation: (fn: (...args: any[]) => any) => unknown;
  };
  Object.defineProperty(spy, 'and', {
    configurable: true,
    value: {
      resolveTo(value?: unknown) {
        mock.mockResolvedValue(value);
        return spy;
      },
      returnValue(value?: unknown) {
        mock.mockReturnValue(value);
        return spy;
      },
      callFake(fn: (...args: any[]) => any) {
        mock.mockImplementation(fn);
        return spy;
      },
    },
  });
  Object.defineProperty(spy, 'calls', {
    configurable: true,
    get() {
      const calls = () => (spy as any).mock.calls as unknown[][];
      return {
        reset() {
          (spy as any).mockClear();
        },
        count() {
          return calls().length;
        },
        any() {
          return calls().length > 0;
        },
        argsFor(index: number) {
          return calls()[index] ?? [];
        },
        allArgs() {
          return calls();
        },
        mostRecent() {
          const all = calls();
          return all.length ? { args: all[all.length - 1] } : undefined;
        },
        all() {
          return calls().map((args) => ({ args }));
        },
      };
    },
  });
  return spy;
}

(globalThis as any).jasmine = {
  createSpy(name?: string) {
    return attachJasmineAnd(vi.fn());
  },
  objectContaining(expected: unknown) {
    return expect.objectContaining(expected as Record<string, unknown>);
  },
  stringMatching(expected: string | RegExp) {
    return expect.stringMatching(expected);
  },
};

(globalThis as any).spyOn = (object: object, method: string | symbol) =>
  attachJasmineAnd(vi.spyOn(object as any, method as any));

if (!(globalThis as any).EventSource) {
  (globalThis as any).EventSource = class EventSourceStub {
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    readonly readyState = 0;

    constructor(public readonly url: string) {}

    close(): void {}

    addEventListener(): void {}

    removeEventListener(): void {}

    dispatchEvent(): boolean {
      return false;
    }
  };
}

expect.extend({
  toBeTrue(received: unknown) {
    return {
      pass: received === true,
      message: () => `expected ${this.utils.printReceived(received)} to be true`,
    };
  },
  toBeFalse(received: unknown) {
    return {
      pass: received === false,
      message: () => `expected ${this.utils.printReceived(received)} to be false`,
    };
  },
});

afterEach(() => {
  vi.restoreAllMocks();
});
