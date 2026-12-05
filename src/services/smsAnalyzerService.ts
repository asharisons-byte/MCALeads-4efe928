import { getAuthToken } from './messagingService.js';
import {
  SophiaSmsAnalyzerOverview,
  SophiaSmsAnalyzerRunReport,
  SophiaSmsConversationAnalysis,
} from '../types.js';

async function parseJsonSafe<T = any>(res: Response, label: string): Promise<T> {
  const text = await res.text().catch(() => '');
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('<')) {
    throw new Error(`${label} failed (HTTP ${res.status}).`);
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error(`${label} returned invalid JSON (HTTP ${res.status}).`);
  }
}

export async function fetchSmsAnalyzerOverview(): Promise<SophiaSmsAnalyzerOverview> {
  const token = await getAuthToken();
  const res = await fetch('/api/sms/analyzer/summary', {
    method: 'GET',
    cache: 'no-store',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  const data = await parseJsonSafe<any>(res, 'Sophia SMS Analyzer Summary');
  if (!res.ok) {
    throw new Error(data?.error || `Failed to load SMS analyzer summary (${res.status})`);
  }
  return data as SophiaSmsAnalyzerOverview;
}

export async function runSmsAnalyzerJob(params: {
  mode: 'new' | 'historical' | 'selected';
  conversationKeys?: string[];
  force?: boolean;
  limit?: number;
}): Promise<{ report: SophiaSmsAnalyzerRunReport; overview: SophiaSmsAnalyzerOverview }> {
  const token = await getAuthToken();
  const res = await fetch('/api/sms/analyzer/run', {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(params),
  });
  const data = await parseJsonSafe<any>(res, 'Sophia SMS Analyzer Run');
  if (!res.ok) {
    throw new Error(data?.error || `Failed to run SMS analyzer (${res.status})`);
  }
  return {
    report: data.report as SophiaSmsAnalyzerRunReport,
    overview: data.overview as SophiaSmsAnalyzerOverview,
  };
}

export async function fetchSmsAnalyzerConversationDetail(
  conversationKey: string
): Promise<SophiaSmsConversationAnalysis> {
  const token = await getAuthToken();
  const res = await fetch(
    `/api/sms/analyzer/conversation/${encodeURIComponent(conversationKey)}`,
    {
      method: 'GET',
      cache: 'no-store',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }
  );
  const data = await parseJsonSafe<any>(res, 'Sophia SMS Conversation Detail');
  if (!res.ok) {
    throw new Error(data?.error || `Failed to load conversation analysis (${res.status})`);
  }
  return data.analysis as SophiaSmsConversationAnalysis;
}
