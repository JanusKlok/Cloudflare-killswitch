import type { Env } from './types.js';
import { sendAlert } from './actions/email.js';
import { sendWebhook } from './actions/webhook.js';

const METRIC_FAILURE_ALERT_KEY = 'metric-failure-alert-day';
const METRIC_FAILURE_SINCE_KEY = 'metric-failure-since';

/** Send an alert on every configured channel (email, webhook) concurrently.
 *  One channel failing never blocks another and this never throws. */
export async function sendAlerts(env: Env, subject: string, body: string): Promise<void> {
  const channels = [
    ['email', sendAlert],
    ['webhook', sendWebhook],
  ] as const;
  const results = await Promise.allSettled(
    channels.map(async ([, send]) => send(env, subject, body)),
  );
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
      console.error(`${channels[i]?.[0] ?? 'alert'} alert failed: ${msg}`);
    }
  });
}

/** Failures must last this long before alerting.  Ticks are 5 min apart, so a
 *  streak reaching 9 min means 3 consecutive failed ticks; the minute of slack
 *  absorbs cron start jitter. */
export const METRIC_FAILURE_GRACE_MS = 9 * 60_000;

/**
 * Records a failed tick and returns when the current streak of failed ticks
 * began.  KV is written only on the first failure of a streak, so an outage
 * costs one write here plus one delete when it ends.
 */
export async function recordMetricFailure(env: Env, now: Date): Promise<Date> {
  const stored = await env.KILL_SWITCH_STATE.get(METRIC_FAILURE_SINCE_KEY);
  const since = stored === null ? NaN : Date.parse(stored);
  if (Number.isFinite(since) && since <= now.getTime()) return new Date(since);
  await env.KILL_SWITCH_STATE.put(METRIC_FAILURE_SINCE_KEY, now.toISOString());
  return now;
}

/** Ends a failure streak after a fully successful tick. */
export async function clearMetricFailure(env: Env): Promise<void> {
  if ((await env.KILL_SWITCH_STATE.get(METRIC_FAILURE_SINCE_KEY)) !== null) {
    await env.KILL_SWITCH_STATE.delete(METRIC_FAILURE_SINCE_KEY);
  }
}

/**
 * True at most once per UTC day, for "metric fetch keeps failing" alerts.
 * KV is written only when this returns true: the Free plan allows 1,000 KV
 * writes/day and this Worker is itself monitoring that metric, so a failing
 * tick must not burn writes every 5 minutes.
 */
export async function shouldAlertMetricFailure(env: Env, now: Date = new Date()): Promise<boolean> {
  const today = now.toISOString().slice(0, 10);
  if ((await env.KILL_SWITCH_STATE.get(METRIC_FAILURE_ALERT_KEY)) === today) return false;
  await env.KILL_SWITCH_STATE.put(METRIC_FAILURE_ALERT_KEY, today);
  return true;
}
