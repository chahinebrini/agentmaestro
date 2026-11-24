import { describe, expect, it, vi } from 'vitest';
import { startMdnsAdvertise, onMdnsError } from '../src/server/mdns.js';
import type { Bonjour, Service } from 'bonjour-service';

// Capture what the default createBonjour factory hands to `new Bonjour(...)`.
// The real wiring matters here: bonjour-service's default errorCallback is
// `throw err` — the 16.08. finding showed a single EADDRNOTAVAIL (VPN, network
// change, sleep/wake) taking the whole hub process down with it.
const mockState = vi.hoisted(() => ({
  errorCallback: undefined as undefined | ((err: unknown) => void),
}));

vi.mock('bonjour-service', () => ({
  Bonjour: function (_opts: unknown, errorCallback?: (err: unknown) => void) {
    mockState.errorCallback = errorCallback;
    return {
      publish: () => ({ on: () => {}, stop: () => {} }),
      destroy: () => {},
    };
  } as unknown as typeof Bonjour,
}));

describe('mDNS advertise', () => {
  it('republishes after an IP change and stops the old service first', async () => {
    let ip = '192.0.2.10';
    const calls: string[] = [];
    const published: Array<{ txt?: Record<string, string> }> = [];

    const createBonjour = () =>
      ({
        publish(opts: { txt?: Record<string, string> }) {
          calls.push(`publish:${opts.txt?.address ?? ''}`);
          published.push(opts);
          return {
            on: vi.fn(),
            stop: vi.fn(() => calls.push('stop')),
          } as unknown as Service;
        },
        destroy: vi.fn(() => calls.push('destroy')),
      }) as unknown as Bonjour;

    const handle = startMdnsAdvertise({
      port: 4377,
      pollMs: 25,
      getIp: () => ip,
      createBonjour,
    });

    expect(handle).toBeDefined();
    expect(published[0]?.txt?.address).toBe('192.0.2.10');

    ip = '192.0.2.44';
    await new Promise((resolve) => setTimeout(resolve, 70));

    expect(published).toHaveLength(2);
    expect(published[1]?.txt?.address).toBe('192.0.2.44');
    expect(calls).toEqual(['publish:192.0.2.10', 'stop', 'destroy', 'publish:192.0.2.44']);

    handle?.stop();
  });

  it('a fatal-class mDNS socket error (EADDRNOTAVAIL) is reported, never thrown — the hub stays up', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const handle = startMdnsAdvertise({ port: 4377, pollMs: 60_000 });
      try {
        expect(handle).toBeDefined();
        // The default factory must hand bonjour-service a callback…
        expect(mockState.errorCallback).toBeTypeOf('function');
        // …and that callback must swallow the exact error class that used to
        // kill the process: send EADDRNOTAVAIL 224.0.0.251:5353.
        const err = Object.assign(new Error('send EADDRNOTAVAIL 224.0.0.251:5353'), {
          code: 'EADDRNOTAVAIL',
        });
        expect(() => mockState.errorCallback!(err)).not.toThrow();
        // Reported, not hidden — the hub runs on without discovery, and says so.
        expect(errorSpy).toHaveBeenCalled();
        expect(errorSpy.mock.calls.flat().join(' ')).toContain('EADDRNOTAVAIL');
      } finally {
        handle?.stop();
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('onMdnsError tolerates non-Error values without throwing', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => onMdnsError('boom')).not.toThrow();
      expect(() => onMdnsError(undefined)).not.toThrow();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
