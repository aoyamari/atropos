import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectBundle, horizonOnlyView, listOffers, NETWORKS, scanApproveEvents } from '../src/index.js';

const issuer = 'GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY';
const target = `BLND:${issuer}`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('cancelling a live check', () => {
  it('aborts both in-flight RPCs without retrying or treating cancellation as a quorum failure', async () => {
    const controller = new AbortController();
    const log = vi.fn();
    const requests: AbortSignal[] = [];
    vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) => {
      requests.push(signal);
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const result = collectBundle(target, NETWORKS.mainnet, { signal: controller.signal, log });
    expect(requests).toHaveLength(2);
    controller.abort();
    expect(requests.map((s) => s.aborted)).toEqual([true, true]);
    await expect(result).rejects.toBe(controller.signal.reason);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    { retries: 2, message: /retry 1\/2/ },
    { retries: 0, message: /round 2\/3/ },
  ])('interrupts $message immediately, without another request', async ({ retries, message }) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const log = vi.fn();
    const request = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', request);
    const result = collectBundle(target, NETWORKS.testnet, { signal: controller.signal, retries, log });
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(message));
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
    await expect(result).rejects.toBe(controller.signal.reason);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not turn cancellation of the optional Horizon offers request into a comparison', async () => {
    const controller = new AbortController();
    const request = vi.fn(async (): Promise<Response> => {
      controller.abort();
      throw controller.signal.reason;
    }).mockResolvedValueOnce(Response.json({ signers: [] }));
    vi.stubGlobal('fetch', request);
    const comparison = horizonOnlyView(NETWORKS.mainnet, { issuer, code: 'BLND' }, { signal: controller.signal });
    await expect(comparison).rejects.toMatchObject({ name: 'AbortError' });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('never starts requests or substitutes incomplete evidence for a pre-cancelled check', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const signal = AbortSignal.abort(new Error('superseded'));
    const net = NETWORKS.testnet;
    await expect(collectBundle(target, net, { signal })).rejects.toBe(signal.reason);
    await expect(horizonOnlyView(net, { issuer, code: 'BLND' }, { signal })).rejects.toBe(signal.reason);
    await expect(listOffers(net, issuer, { signal })).rejects.toBe(signal.reason);
    await expect(scanApproveEvents(net, 'unused', issuer, null, { signal })).rejects.toBe(signal.reason);
    expect(request).not.toHaveBeenCalled();
  });
});
