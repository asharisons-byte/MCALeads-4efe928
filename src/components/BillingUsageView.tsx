import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Billing & usage view (Sprint 3, MCA-028).
 *
 * Reads GET /api/usage (current UTC calendar month vs plan caps) and
 * GET /api/billing/subscription. Honest states only: grandfathered
 * legacy orgs read as unlimited, a missing usage store (migration not
 * applied) is labelled unconfigured rather than shown as zero usage,
 * and the email row states that no email send handler exists yet.
 * No prices are shown here — plan catalogue/checkout live in the
 * billing API and are configured per environment.
 */

interface MetricUsage {
  metric: string;
  label: string;
  capUnit: string;
  quantityUnit: string;
  used: number;
  quantity: number;
  eventCount: number;
  cap: number | null;
  remaining: number | null;
  percentUsed: number | null;
  thresholdsCrossed: number[];
}

interface UsageSummary {
  period: { key: string; start: string; end: string; timezone: string };
  planId: string;
  planName: string | null;
  subscriptionStatus: string;
  grandfathered: boolean;
  enforcement: string;
  storeAvailable: boolean;
  metrics: MetricUsage[];
  alerts: Array<{
    metric: string;
    thresholdPercent: number;
    used: number;
    cap: number;
    periodKey: string;
    createdAt: string;
  }>;
  channels: { email: { handlerConfigured: boolean; note: string } };
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? n.toLocaleString() : n.toFixed(2);
}

function barColor(metric: MetricUsage): string {
  if (metric.percentUsed == null) return 'bg-slate-500';
  if (metric.percentUsed >= 100) return 'bg-red-500';
  if (metric.percentUsed >= 80) return 'bg-amber-500';
  return 'bg-emerald-500';
}

export function BillingUsageView() {
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch('/api/usage');
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.usage) {
        throw new Error(body.error || `Usage request failed (${res.status})`);
      }
      setUsage(body.usage as UsageSummary);
    } catch (err: any) {
      setError(err?.message || 'Could not load usage');
      setUsage(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="p-5 space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-100">Billing &amp; Usage</h1>
          <p className="text-sm text-slate-400">
            Usage for the current period (UTC calendar month) against your plan caps.
            Actions that would exceed a cap are blocked before they run.
          </p>
        </div>
        <button
          onClick={load}
          className="shrink-0 rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800"
        >
          Refresh
        </button>
      </div>

      {loading && <p className="text-sm text-slate-400">Loading usage…</p>}

      {!loading && error && (
        <div className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">
          Could not load usage: {error}
        </div>
      )}

      {!loading && usage && (
        <>
          <div className="rounded border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-300 space-y-1">
            <div>
              Plan:{' '}
              <span className="font-medium text-slate-100">
                {usage.planName || usage.planId}
              </span>{' '}
              · Status: {usage.subscriptionStatus} · Period: {usage.period.key} (
              {usage.period.timezone})
            </div>
            {usage.grandfathered && (
              <div className="text-slate-400">
                This organisation predates billing and is on the grandfathered legacy
                plan: full access, unlimited usage. Usage below is recorded for
                visibility only and never blocks actions.
              </div>
            )}
            {!usage.storeAvailable && (
              <div className="text-amber-300">
                Usage metering store is not available yet (database migration not
                applied), so the figures below are placeholders, not measured usage.
              </div>
            )}
          </div>

          {usage.alerts.length > 0 && (
            <div className="rounded border border-amber-900 bg-amber-950/40 p-4 text-sm text-amber-200 space-y-1">
              {usage.alerts.map((alert) => (
                <div key={`${alert.metric}-${alert.thresholdPercent}`}>
                  {alert.metric} reached {alert.thresholdPercent}% of its cap this
                  period ({formatNumber(alert.used)} of {formatNumber(alert.cap)}).
                </div>
              ))}
            </div>
          )}

          <div className="grid gap-4 md:grid-cols-2">
            {usage.metrics.map((metric) => (
              <div
                key={metric.metric}
                className="rounded border border-slate-800 bg-slate-900/60 p-4 space-y-2"
              >
                <div className="flex items-baseline justify-between">
                  <span className="font-medium text-slate-100">{metric.label}</span>
                  <span className="text-sm text-slate-400">
                    {metric.cap == null
                      ? `${formatNumber(metric.used)} ${metric.capUnit} · unlimited`
                      : `${formatNumber(metric.used)} / ${formatNumber(metric.cap)} ${metric.capUnit}`}
                  </span>
                </div>
                {metric.cap != null && metric.percentUsed != null && (
                  <div className="h-2 overflow-hidden rounded bg-slate-800">
                    <div
                      className={`h-full ${barColor(metric)}`}
                      style={{ width: `${Math.min(100, metric.percentUsed)}%` }}
                    />
                  </div>
                )}
                <div className="text-xs text-slate-400 space-y-0.5">
                  {metric.quantityUnit !== metric.capUnit && (
                    <div>
                      {formatNumber(metric.quantity)} {metric.quantityUnit} across{' '}
                      {metric.eventCount} {metric.capUnit}
                    </div>
                  )}
                  {metric.cap != null && (
                    <div>
                      {formatNumber(metric.remaining ?? 0)} {metric.capUnit} remaining
                      {metric.percentUsed != null &&
                        ` · ${metric.percentUsed.toFixed(1)}% used`}
                      {metric.thresholdsCrossed.includes(100)
                        ? ' · cap reached — further actions are blocked'
                        : metric.thresholdsCrossed.includes(80)
                          ? ' · over 80% of cap'
                          : ''}
                    </div>
                  )}
                  {metric.metric === 'email_sent' && !usage.channels.email.handlerConfigured && (
                    <div>{usage.channels.email.note}</div>
                  )}
                  {usage.storeAvailable && metric.used === 0 && metric.eventCount === 0 && (
                    <div>No usage recorded yet this period.</div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
