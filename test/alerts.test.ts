import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:workers';

vi.mock('../src/actions/email.js', () => ({ sendAlert: vi.fn() }));
vi.mock('../src/actions/webhook.js', () => ({ sendWebhook: vi.fn() }));

import { sendAlert } from '../src/actions/email.js';
import { sendWebhook } from '../src/actions/webhook.js';
import {
  clearMetricFailure,
  recordMetricFailure,
  sendAlerts,
  shouldAlertMetricFailure,
} from '../src/alerts.js';

beforeEach(() => {
  vi.mocked(sendAlert).mockReset().mockResolvedValue(undefined);
  vi.mocked(sendWebhook).mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('sendAlerts', () => {
  it('sends to both channels', async () => {
    await sendAlerts(env, 'subj', 'body');
    expect(sendAlert).toHaveBeenCalledWith(env, 'subj', 'body');
    expect(sendWebhook).toHaveBeenCalledWith(env, 'subj', 'body');
  });

  it('isolates a failing channel, logs it, and never throws', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(sendAlert).mockRejectedValue(new Error('email down'));
    await expect(sendAlerts(env, 's', 'b')).resolves.toBeUndefined();
    expect(sendWebhook).toHaveBeenCalledTimes(1);
    expect(err.mock.calls.flat().join(' ')).toContain('email down');

    vi.mocked(sendAlert).mockResolvedValue(undefined);
    vi.mocked(sendWebhook).mockRejectedValue(new Error('hook down'));
    await expect(sendAlerts(env, 's', 'b')).resolves.toBeUndefined();
    expect(err.mock.calls.flat().join(' ')).toContain('hook down');
  });

  it('survives a synchronous throw from a channel', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(sendAlert).mockImplementation(() => {
      throw new Error('sync boom');
    });
    await expect(sendAlerts(env, 's', 'b')).resolves.toBeUndefined();
    expect(sendWebhook).toHaveBeenCalledTimes(1);
  });
});

describe('shouldAlertMetricFailure', () => {
  const KEY = 'metric-failure-alert-day';
  beforeEach(async () => {
    await env.KILL_SWITCH_STATE.delete(KEY);
  });

  it('returns true once per UTC day and writes KV only then', async () => {
    const put = vi.spyOn(env.KILL_SWITCH_STATE, 'put');
    expect(await shouldAlertMetricFailure(env, new Date('2026-11-17T00:00:01Z'))).toBe(true);
    expect(put).toHaveBeenCalledTimes(1);
    expect(await env.KILL_SWITCH_STATE.get(KEY)).toBe('2026-11-17');

    expect(await shouldAlertMetricFailure(env, new Date('2026-11-17T23:59:59Z'))).toBe(false);
    expect(put).toHaveBeenCalledTimes(1);

    expect(await shouldAlertMetricFailure(env, new Date('2026-11-18T00:00:00Z'))).toBe(true);
    expect(put).toHaveBeenCalledTimes(2);
  });
});

describe('recordMetricFailure / clearMetricFailure', () => {
  const KEY = 'metric-failure-since';
  beforeEach(async () => {
    await env.KILL_SWITCH_STATE.delete(KEY);
  });

  it('keeps the first failure time and writes KV only when a streak starts', async () => {
    const put = vi.spyOn(env.KILL_SWITCH_STATE, 'put');
    const first = new Date('2026-11-17T08:00:00Z');
    expect(await recordMetricFailure(env, first)).toEqual(first);
    expect(await recordMetricFailure(env, new Date('2026-11-17T08:05:00Z'))).toEqual(first);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('clearing ends the streak and deletes only when one exists', async () => {
    const del = vi.spyOn(env.KILL_SWITCH_STATE, 'delete');
    await clearMetricFailure(env);
    expect(del).not.toHaveBeenCalled();

    await recordMetricFailure(env, new Date('2026-11-17T08:00:00Z'));
    await clearMetricFailure(env);
    expect(del).toHaveBeenCalledTimes(1);
    const later = new Date('2026-11-17T09:00:00Z');
    expect(await recordMetricFailure(env, later)).toEqual(later);
  });

  it('restarts the streak from an unreadable or future value', async () => {
    const now = new Date('2026-11-17T08:00:00Z');
    await env.KILL_SWITCH_STATE.put(KEY, 'garbage');
    expect(await recordMetricFailure(env, now)).toEqual(now);
    await env.KILL_SWITCH_STATE.put(KEY, '2027-01-01T00:00:00.000Z');
    expect(await recordMetricFailure(env, now)).toEqual(now);
  });
});
