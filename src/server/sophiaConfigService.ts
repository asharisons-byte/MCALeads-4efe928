/**
 * Sophia configuration versioning + eval harness (Sprint 5 batch B,
 * MCA-041) and the disclosure-log writer used by MCA-042.
 *
 * Sophia still runs on the operator's LOCAL HOME PC (batch A). This
 * service versions the configuration the PC agent should run (prompt,
 * voice, knowledge refs, tools, disclosure script, AMD policy):
 * draft -> publish (previous published becomes superseded) ->
 * rollback re-publishes a superseded version. The agent poll/heartbeat
 * response carries the active published config, and every AI call
 * sync / inbound call / dialer item is stamped with the active
 * version number.
 *
 * Evals run ONLY against an env-configured provider
 * (SOPHIA_EVAL_PROVIDER_URL + SOPHIA_EVAL_PROVIDER_API_KEY). Without
 * it a run is recorded 'unavailable' with score NULL — scores are
 * never fabricated. Latency/barge metrics are stored only when the
 * provider reports them. Publishing can be gated on a passing eval
 * run (per-config evalGateRequired + threshold, or the deployment
 * default SOPHIA_EVAL_GATE_REQUIRED=true).
 */
import {
  getSophiaConfigVersion,
  getSophiaEvalCase,
  getSophiaEvalRun,
  insertCallDisclosureLog,
  insertSophiaConfigVersion,
  insertSophiaEvalCase,
  insertSophiaEvalCaseResult,
  insertSophiaEvalRun,
  listCallDisclosureLogs,
  listSophiaConfigVersions,
  listSophiaEvalCaseResults,
  listSophiaEvalCases,
  listSophiaEvalRuns,
  updateSophiaConfigVersion,
  updateSophiaEvalCase,
  updateSophiaEvalRun,
  type CallDisclosureLog,
  type SophiaConfigVersion,
  type SophiaEvalCase,
  type SophiaEvalRun,
} from '../db/callingRepository.js';
import {
  auditCalling,
  callingBad,
  callingConflict,
  callingForbidden,
  callingNotFound,
  readDegradingCalling,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';

export const DEFAULT_EVAL_PASS_THRESHOLD_PERCENT = 80;

export interface EvalProviderConfig {
  configured: boolean;
  url: string | null;
  apiKey: string | null;
  name: string | null;
  timeoutMs: number;
}

export function evalProviderConfig(env: NodeJS.ProcessEnv = process.env): EvalProviderConfig {
  const url = String(env.SOPHIA_EVAL_PROVIDER_URL || '').trim() || null;
  const apiKey = String(env.SOPHIA_EVAL_PROVIDER_API_KEY || '').trim() || null;
  const timeout = Number(env.SOPHIA_EVAL_PROVIDER_TIMEOUT_MS);
  return {
    configured: Boolean(url && apiKey),
    url,
    apiKey,
    name: String(env.SOPHIA_EVAL_PROVIDER_NAME || '').trim() || (url ? 'configured-provider' : null),
    timeoutMs: Number.isFinite(timeout) && timeout >= 1000 ? Math.min(timeout, 120_000) : 30_000,
  };
}

let evalFetch: typeof fetch | null = null;
export function __setEvalFetchForTest(fn: typeof fetch | null) {
  evalFetch = fn;
}
const doFetch = (...args: Parameters<typeof fetch>) => (evalFetch ?? fetch)(...args);

export function publicConfigVersion(c: SophiaConfigVersion) {
  return {
    id: c.id, version: c.version, status: c.status,
    prompt: c.prompt, voice: c.voice,
    knowledgeRefs: c.knowledgeRefs ?? [], tools: c.tools ?? [],
    disclosureScript: c.disclosureScript,
    disclosureRequired: c.disclosureRequired,
    amdPolicy: c.amdPolicy,
    voicemailDropScript: c.voicemailDropScript,
    evalGateRequired: c.evalGateRequired,
    evalPassThresholdPercent: c.evalPassThresholdPercent,
    notes: c.notes,
    createdByUserId: c.createdByUserId,
    publishedByUserId: c.publishedByUserId,
    publishedAt: c.publishedAt?.toISOString() ?? null,
    supersededAt: c.supersededAt?.toISOString() ?? null,
    createdAt: c.createdAt?.toISOString() ?? null,
    updatedAt: c.updatedAt?.toISOString() ?? null,
  };
}

/** The published config the home-PC agent should run, or null. */
export async function activeSophiaConfig(
  organizationId: number
): Promise<SophiaConfigVersion | null> {
  const versions = await listSophiaConfigVersions(organizationId).catch(
    () => [] as SophiaConfigVersion[]
  );
  return versions.find((v) => v.status === 'published') ?? null;
}

/** Compact active-config payload for the PC agent poll/heartbeat. */
export function agentConfigPayload(config: SophiaConfigVersion | null) {
  if (!config) return null;
  return {
    version: config.version,
    prompt: config.prompt,
    voice: config.voice,
    knowledgeRefs: config.knowledgeRefs ?? [],
    tools: config.tools ?? [],
    disclosureScript: config.disclosureScript,
    disclosureRequired: config.disclosureRequired,
    amdPolicy: config.amdPolicy,
    voicemailDropScript: config.voicemailDropScript,
  };
}

function stringList(value: unknown, field: string, maxItems = 100, maxLen = 500): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw callingBad(`${field} must be an array of strings`);
  if (value.length > maxItems) throw callingBad(`${field} allows at most ${maxItems} entries`);
  return value.map((v) => {
    const s = String(v ?? '').trim();
    if (!s || s.length > maxLen) throw callingBad(`${field} entries must be 1..${maxLen} characters`);
    return s;
  });
}

function validateConfigInput(input: any, partial = false) {
  const out: Record<string, unknown> = {};
  if (!partial || input?.prompt !== undefined) {
    const prompt = String(input?.prompt ?? '');
    if (!prompt.trim()) throw callingBad('prompt is required');
    if (prompt.length > 50_000) throw callingBad('prompt max 50000 characters');
    out.prompt = prompt;
  }
  if (input?.voice !== undefined) {
    out.voice = String(input.voice || '').trim().slice(0, 100) || null;
  }
  if (input?.knowledgeRefs !== undefined) out.knowledgeRefs = stringList(input.knowledgeRefs, 'knowledgeRefs');
  if (input?.tools !== undefined) out.tools = stringList(input.tools, 'tools', 50, 100);
  if (input?.disclosureScript !== undefined) {
    out.disclosureScript = String(input.disclosureScript || '').trim().slice(0, 2000) || null;
  }
  if (input?.disclosureRequired !== undefined) out.disclosureRequired = input.disclosureRequired === true;
  if (input?.amdPolicy !== undefined) {
    const policy = String(input.amdPolicy);
    if (!['hangup', 'voicemail_drop'].includes(policy)) {
      throw callingBad('amdPolicy must be hangup|voicemail_drop');
    }
    out.amdPolicy = policy;
  }
  if (input?.voicemailDropScript !== undefined) {
    out.voicemailDropScript = String(input.voicemailDropScript || '').trim().slice(0, 2000) || null;
  }
  if (input?.evalGateRequired !== undefined) out.evalGateRequired = input.evalGateRequired === true;
  if (input?.evalPassThresholdPercent !== undefined) {
    if (input.evalPassThresholdPercent == null) out.evalPassThresholdPercent = null;
    else {
      const n = Number(input.evalPassThresholdPercent);
      if (!Number.isInteger(n) || n < 0 || n > 100) {
        throw callingBad('evalPassThresholdPercent must be an integer 0..100 or null');
      }
      out.evalPassThresholdPercent = n;
    }
  }
  if (input?.notes !== undefined) {
    out.notes = String(input.notes || '').trim().slice(0, 2000) || null;
  }
  return out;
}

function assertPublishableShape(fields: Record<string, unknown>, existing?: SophiaConfigVersion) {
  const disclosureRequired = (fields.disclosureRequired ?? existing?.disclosureRequired ?? true) === true;
  const disclosureScript = (fields.disclosureScript ?? existing?.disclosureScript ?? null) as string | null;
  if (disclosureRequired && !disclosureScript) {
    throw callingBad(
      'disclosureScript is required while disclosureRequired is true (MCA-042 enforcement)',
      'DISCLOSURE_SCRIPT_REQUIRED'
    );
  }
  const amdPolicy = (fields.amdPolicy ?? existing?.amdPolicy ?? 'hangup') as string;
  const dropScript = (fields.voicemailDropScript ?? existing?.voicemailDropScript ?? null) as string | null;
  if (amdPolicy === 'voicemail_drop' && !dropScript) {
    throw callingBad(
      'voicemailDropScript is required when amdPolicy is voicemail_drop',
      'VOICEMAIL_DROP_SCRIPT_REQUIRED'
    );
  }
}

export async function createConfigDraft(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const fields = validateConfigInput(input);
  assertPublishableShape(fields);
  const versions = await listSophiaConfigVersions(organizationId);
  let version = versions.reduce((max, v) => Math.max(max, v.version), 0) + 1;
  // Optional clone-from: start from an existing version's fields.
  let base: Record<string, unknown> = {};
  if (input?.cloneFromVersionId != null) {
    const source = await getSophiaConfigVersion(organizationId, Number(input.cloneFromVersionId));
    if (!source) throw callingNotFound('Sophia config version');
    base = {
      prompt: source.prompt, voice: source.voice,
      knowledgeRefs: source.knowledgeRefs, tools: source.tools,
      disclosureScript: source.disclosureScript,
      disclosureRequired: source.disclosureRequired,
      amdPolicy: source.amdPolicy,
      voicemailDropScript: source.voicemailDropScript,
      evalGateRequired: source.evalGateRequired,
      evalPassThresholdPercent: source.evalPassThresholdPercent,
    };
    if (input?.prompt === undefined) {
      // Clone without overrides: re-validate merged shape only.
      assertPublishableShape({ ...base, ...fields });
    }
  }
  let created: SophiaConfigVersion | null = null;
  for (let attempt = 0; attempt < 3 && !created; attempt++) {
    created = await insertSophiaConfigVersion({
      id: null, organizationId, version, status: 'draft',
      prompt: (fields.prompt ?? base.prompt) as string,
      voice: (fields.voice ?? base.voice ?? null) as string | null,
      knowledgeRefs: (fields.knowledgeRefs ?? base.knowledgeRefs ?? []) as string[],
      tools: (fields.tools ?? base.tools ?? []) as string[],
      disclosureScript: (fields.disclosureScript ?? base.disclosureScript ?? null) as string | null,
      disclosureRequired: (fields.disclosureRequired ?? base.disclosureRequired ?? true) as boolean,
      amdPolicy: (fields.amdPolicy ?? base.amdPolicy ?? 'hangup') as SophiaConfigVersion['amdPolicy'],
      voicemailDropScript: (fields.voicemailDropScript ?? base.voicemailDropScript ?? null) as string | null,
      evalGateRequired: (fields.evalGateRequired ?? base.evalGateRequired ?? false) as boolean,
      evalPassThresholdPercent: (fields.evalPassThresholdPercent ?? base.evalPassThresholdPercent ?? null) as number | null,
      notes: (fields.notes ?? null) as string | null,
      createdByUserId: actor.userId, publishedByUserId: null,
      publishedAt: null, supersededAt: null, createdAt: null, updatedAt: null,
    });
    version += 1;
  }
  if (!created) throw callingConflict('Config version allocation conflict; retry', 'CONFIG_VERSION_CONFLICT');
  await auditCalling(organizationId, actor, ctx, 'sophia_config.draft_create',
    'sophia_config_version', String(created.id), 'success', null,
    { version: created.version });
  return { config: publicConfigVersion(created) };
}

export async function updateConfigDraft(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  configId: number, input: any
) {
  const existing = await getSophiaConfigVersion(organizationId, configId);
  if (!existing) throw callingNotFound('Sophia config version');
  if (existing.status !== 'draft') {
    throw callingConflict(
      `Only drafts can be edited (this version is ${existing.status}); create a new draft instead`,
      'CONFIG_NOT_DRAFT'
    );
  }
  const fields = validateConfigInput(input, true);
  assertPublishableShape(fields, existing);
  const updated = await updateSophiaConfigVersion(
    organizationId, configId, fields as Partial<SophiaConfigVersion>
  );
  await auditCalling(organizationId, actor, ctx, 'sophia_config.draft_update',
    'sophia_config_version', String(configId), 'success', null,
    { version: existing.version, fields: Object.keys(fields) });
  return { config: publicConfigVersion(updated!) };
}

export async function listConfigVersionsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const [versions, runs] = await Promise.all([
      listSophiaConfigVersions(organizationId),
      listSophiaEvalRuns(organizationId),
    ]);
    return [...versions]
      .sort((a, b) => b.version - a.version)
      .map((v) => ({
        ...publicConfigVersion(v),
        latestEvalRun: (() => {
          const run = runs.filter((r) => r.configVersionId === v.id)
            .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
          return run ? publicEvalRun(run) : null;
        })(),
      }));
  }, [] as any[]);
  const provider = evalProviderConfig();
  return {
    storeAvailable,
    configs: data,
    activeVersion: data.find((c: any) => c.status === 'published')?.version ?? null,
    evalProvider: {
      configured: provider.configured,
      name: provider.name,
      note: provider.configured
        ? 'Eval provider configured; runs execute against it and scores are computed from its responses.'
        : 'No eval provider configured (SOPHIA_EVAL_PROVIDER_URL + SOPHIA_EVAL_PROVIDER_API_KEY); eval runs are recorded unavailable with no score.',
    },
  };
}

async function assertEvalGate(
  organizationId: number,
  config: SophiaConfigVersion,
  env: NodeJS.ProcessEnv
) {
  const gateRequired =
    config.evalGateRequired || env.SOPHIA_EVAL_GATE_REQUIRED === 'true';
  if (!gateRequired) return;
  const threshold =
    config.evalPassThresholdPercent ?? DEFAULT_EVAL_PASS_THRESHOLD_PERCENT;
  const runs = await listSophiaEvalRuns(organizationId, config.id!);
  const latest = [...runs].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
  if (!latest || latest.status === 'unavailable' || latest.scorePercent == null) {
    throw callingForbidden(
      'Eval gate: no completed eval run for this config version (provider unconfigured or never run); publish blocked',
      'EVAL_GATE_NO_RUN'
    );
  }
  if (latest.scorePercent < threshold) {
    throw callingForbidden(
      `Eval gate: latest score ${latest.scorePercent}% is below the ${threshold}% threshold; publish blocked`,
      'EVAL_GATE_FAILED'
    );
  }
}

async function publishVersion(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  config: SophiaConfigVersion, action: 'publish' | 'rollback',
  env: NodeJS.ProcessEnv
) {
  assertPublishableShape({}, config);
  await assertEvalGate(organizationId, config, env);
  const now = new Date();
  const versions = await listSophiaConfigVersions(organizationId);
  for (const v of versions) {
    if (v.status === 'published' && v.id !== config.id) {
      await updateSophiaConfigVersion(organizationId, v.id!, {
        status: 'superseded', supersededAt: now,
      });
    }
  }
  const updated = await updateSophiaConfigVersion(organizationId, config.id!, {
    status: 'published', publishedByUserId: actor.userId,
    publishedAt: now, supersededAt: null,
  });
  await auditCalling(organizationId, actor, ctx,
    action === 'rollback' ? 'sophia_config.rollback' : 'sophia_config.publish',
    'sophia_config_version', String(config.id), 'success', null,
    { version: config.version });
  return { config: publicConfigVersion(updated!) };
}

export async function publishConfigVersion(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, configId: number,
  env: NodeJS.ProcessEnv = process.env
) {
  const config = await getSophiaConfigVersion(organizationId, configId);
  if (!config) throw callingNotFound('Sophia config version');
  if (config.status === 'published') {
    return { config: publicConfigVersion(config), alreadyPublished: true };
  }
  if (config.status !== 'draft') {
    throw callingConflict(
      `Version ${config.version} is ${config.status}; use rollback to re-publish a superseded version`,
      'CONFIG_NOT_DRAFT'
    );
  }
  return publishVersion(organizationId, actor, ctx, config, 'publish', env);
}

export async function rollbackConfigVersion(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, configId: number,
  env: NodeJS.ProcessEnv = process.env
) {
  const config = await getSophiaConfigVersion(organizationId, configId);
  if (!config) throw callingNotFound('Sophia config version');
  if (config.status === 'published') {
    return { config: publicConfigVersion(config), alreadyPublished: true };
  }
  if (config.status !== 'superseded') {
    throw callingConflict(
      `Rollback target must be a superseded (previously published) version; this one is ${config.status}`,
      'CONFIG_ROLLBACK_INVALID'
    );
  }
  return publishVersion(organizationId, actor, ctx, config, 'rollback', env);
}

// ---------------------------------------------------------------------------
// Eval cases + runs
// ---------------------------------------------------------------------------

function publicEvalCase(c: SophiaEvalCase) {
  return {
    id: c.id, name: c.name, input: c.input, expected: c.expected,
    isActive: c.isActive,
    createdAt: c.createdAt?.toISOString() ?? null,
    updatedAt: c.updatedAt?.toISOString() ?? null,
  };
}

export function publicEvalRun(r: SophiaEvalRun) {
  return {
    id: r.id, configVersionId: r.configVersionId, configVersion: r.configVersion,
    status: r.status, providerName: r.providerName,
    totalCases: r.totalCases, passedCases: r.passedCases,
    scorePercent: r.scorePercent,
    latencyMs: r.latencyMs, bargeInCount: r.bargeInCount,
    error: r.error,
    startedAt: r.startedAt?.toISOString() ?? null,
    completedAt: r.completedAt?.toISOString() ?? null,
    createdAt: r.createdAt?.toISOString() ?? null,
  };
}

function validateExpected(input: any) {
  const expected = input?.expected ?? {};
  if (typeof expected !== 'object' || Array.isArray(expected)) {
    throw callingBad('expected must be an object {mustInclude[], mustNotInclude[], expectedOutcome}');
  }
  return {
    mustInclude: stringList(expected.mustInclude, 'expected.mustInclude', 50, 500),
    mustNotInclude: stringList(expected.mustNotInclude, 'expected.mustNotInclude', 50, 500),
    expectedOutcome:
      expected.expectedOutcome != null
        ? String(expected.expectedOutcome).trim().slice(0, 200) || null
        : null,
  };
}

export async function createEvalCase(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const name = String(input?.name || '').trim().slice(0, 200);
  const caseInput = String(input?.input || '').trim();
  if (!name) throw callingBad('name is required');
  if (!caseInput || caseInput.length > 10000) throw callingBad('input is required (max 10000 characters)');
  const created = await insertSophiaEvalCase({
    id: null, organizationId, name, input: caseInput,
    expected: validateExpected(input),
    isActive: input?.isActive !== false,
    createdByUserId: actor.userId, archivedAt: null,
    createdAt: null, updatedAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'sophia_eval.case_create',
    'sophia_eval_case', String(created!.id), 'success', null, { name });
  return { evalCase: publicEvalCase(created!) };
}

export async function updateEvalCase(
  organizationId: number, actor: CallingActor, ctx: CallingCtx,
  caseId: number, input: any
) {
  const existing = await getSophiaEvalCase(organizationId, caseId);
  if (!existing || existing.archivedAt) throw callingNotFound('Eval case');
  const patch: Partial<SophiaEvalCase> = {};
  if (input?.name !== undefined) {
    const name = String(input.name || '').trim().slice(0, 200);
    if (!name) throw callingBad('name is required');
    patch.name = name;
  }
  if (input?.input !== undefined) {
    const caseInput = String(input.input || '').trim();
    if (!caseInput || caseInput.length > 10000) throw callingBad('input is required (max 10000 characters)');
    patch.input = caseInput;
  }
  if (input?.expected !== undefined) patch.expected = validateExpected(input);
  if (input?.isActive !== undefined) patch.isActive = input.isActive === true;
  if (input?.archived === true) {
    patch.archivedAt = new Date();
    patch.isActive = false;
  }
  const updated = await updateSophiaEvalCase(organizationId, caseId, patch);
  await auditCalling(organizationId, actor, ctx, 'sophia_eval.case_update',
    'sophia_eval_case', String(caseId));
  return { evalCase: publicEvalCase(updated!) };
}

export async function listEvalCasesView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(
    async () =>
      (await listSophiaEvalCases(organizationId))
        .filter((c) => !c.archivedAt)
        .map(publicEvalCase),
    [] as any[]
  );
  return { storeAvailable, evalCases: data };
}

export function scoreEvalResponse(
  evalCase: SophiaEvalCase,
  responseText: string,
  outcome: string | null
): { passed: boolean; checks: Array<{ check: string; passed: boolean; detail?: string }> } {
  const checks: Array<{ check: string; passed: boolean; detail?: string }> = [];
  const haystack = responseText.toLowerCase();
  for (const needle of evalCase.expected.mustInclude ?? []) {
    checks.push({
      check: `must_include:${needle}`,
      passed: haystack.includes(needle.toLowerCase()),
    });
  }
  for (const needle of evalCase.expected.mustNotInclude ?? []) {
    checks.push({
      check: `must_not_include:${needle}`,
      passed: !haystack.includes(needle.toLowerCase()),
    });
  }
  if (evalCase.expected.expectedOutcome) {
    checks.push({
      check: `expected_outcome:${evalCase.expected.expectedOutcome}`,
      passed: outcome === evalCase.expected.expectedOutcome,
      detail: outcome ? `provider outcome: ${outcome}` : 'provider reported no outcome',
    });
  }
  if (!checks.length) {
    checks.push({
      check: 'response_non_empty',
      passed: responseText.trim().length > 0,
      detail: 'case defines no expectations; non-empty response required',
    });
  }
  return { passed: checks.every((c) => c.passed), checks };
}

function finiteNonNegativeInt(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * Run active eval cases against the env-configured provider.
 * Contract: POST {config, case:{name,input,expected}} with Bearer key
 * -> {responseText, outcome?, latencyMs?, bargeInCount?, bargeMetrics?}.
 * Unconfigured = run recorded 'unavailable', score NULL, no calls made.
 */
export async function runEvals(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any,
  env: NodeJS.ProcessEnv = process.env
) {
  const configId = Number(input?.configVersionId);
  if (!Number.isInteger(configId) || configId <= 0) {
    throw callingBad('configVersionId is required');
  }
  const config = await getSophiaConfigVersion(organizationId, configId);
  if (!config) throw callingNotFound('Sophia config version');
  const cases = (await listSophiaEvalCases(organizationId))
    .filter((c) => c.isActive && !c.archivedAt);
  const provider = evalProviderConfig(env);
  const now = new Date();

  const run = await insertSophiaEvalRun({
    id: null, organizationId, configVersionId: config.id!,
    configVersion: config.version,
    status: provider.configured ? 'running' : 'unavailable',
    providerName: provider.name,
    totalCases: cases.length, passedCases: 0, scorePercent: null,
    latencyMs: null, bargeInCount: null,
    error: provider.configured
      ? null
      : 'Eval provider not configured (SOPHIA_EVAL_PROVIDER_URL + SOPHIA_EVAL_PROVIDER_API_KEY); no eval was run and no score exists.',
    createdByUserId: actor.userId, startedAt: now,
    completedAt: provider.configured ? null : now,
    createdAt: null, updatedAt: null,
  });

  if (!provider.configured) {
    for (const evalCase of cases) {
      await insertSophiaEvalCaseResult({
        id: null, organizationId, evalRunId: run!.id!,
        evalCaseId: evalCase.id, caseName: evalCase.name,
        status: 'unavailable', responseText: null, checks: [],
        latencyMs: null, bargeMetrics: null,
        error: 'Eval provider not configured', createdAt: null, updatedAt: null,
      }).catch(() => null);
    }
    await auditCalling(organizationId, actor, ctx, 'sophia_eval.run',
      'sophia_eval_run', String(run!.id), 'denied',
      'EVAL_PROVIDER_NOT_CONFIGURED',
      { configVersion: config.version, totalCases: cases.length });
    return { run: publicEvalRun(run!), results: [] };
  }

  // MCA-044 budget gate (dynamic import: aiCostService depends on
  // callQualityService, which depends on this module). Eval runs are
  // AI-spend actions; a reached/unverifiable blocking budget pauses
  // them fail-closed. Core CRM is unaffected.
  const { checkAiBudget } = await import('./aiCostService.js');
  const budget = await checkAiBudget({
    organizationId, action: 'sophia_eval.run', actor, ctx, env,
  });
  if (!budget.allowed) {
    await updateSophiaEvalRun(organizationId, run!.id!, {
      status: 'failed', error: budget.reason, completedAt: new Date(),
    }).catch(() => null);
    await auditCalling(organizationId, actor, ctx, 'sophia_eval.run',
      'sophia_eval_run', String(run!.id), 'denied', budget.code,
      { configVersion: config.version, budgetId: budget.budgetId });
    throw callingForbidden(budget.reason, budget.code);
  }

  let passed = 0;
  let errors = 0;
  const latencies: number[] = [];
  let bargeTotal: number | null = null;
  const results: any[] = [];
  for (const evalCase of cases) {
    let status: 'passed' | 'failed' | 'error' = 'error';
    let responseText: string | null = null;
    let checks: Array<{ check: string; passed: boolean; detail?: string }> = [];
    let latencyMs: number | null = null;
    let bargeMetrics: Record<string, unknown> | null = null;
    let error: string | null = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), provider.timeoutMs);
    try {
      const res = await doFetch(provider.url!, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify({
          config: agentConfigPayload(config),
          case: { name: evalCase.name, input: evalCase.input, expected: evalCase.expected },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        error = `Eval provider HTTP ${res.status}`;
      } else {
        const body: any = await res.json().catch(() => null);
        responseText = String(body?.responseText ?? body?.response ?? '').slice(0, 20000);
        const outcome = body?.outcome != null ? String(body.outcome) : null;
        // Metrics recorded ONLY when the provider reports them.
        latencyMs = finiteNonNegativeInt(body?.latencyMs);
        const barge = finiteNonNegativeInt(body?.bargeInCount);
        if (barge != null) bargeTotal = (bargeTotal ?? 0) + barge;
        if (body?.bargeMetrics && typeof body.bargeMetrics === 'object') {
          bargeMetrics = body.bargeMetrics;
        }
        const scored = scoreEvalResponse(evalCase, responseText, outcome);
        checks = scored.checks;
        status = scored.passed ? 'passed' : 'failed';
      }
    } catch (err: any) {
      error = `Eval provider unreachable: ${String(err?.message || err)}`;
    } finally {
      clearTimeout(timer);
    }
    if (status === 'passed') passed += 1;
    if (status === 'error') errors += 1;
    if (latencyMs != null) latencies.push(latencyMs);
    const saved = await insertSophiaEvalCaseResult({
      id: null, organizationId, evalRunId: run!.id!,
      evalCaseId: evalCase.id, caseName: evalCase.name, status,
      responseText, checks, latencyMs, bargeMetrics, error,
      createdAt: null, updatedAt: null,
    }).catch(() => null);
    results.push({
      id: saved?.id ?? null, evalCaseId: evalCase.id, caseName: evalCase.name,
      status, checks, latencyMs, error,
    });
  }

  const total = cases.length;
  const scorePercent = total ? Math.round((passed / total) * 100) : null;
  const threshold = config.evalPassThresholdPercent ?? DEFAULT_EVAL_PASS_THRESHOLD_PERCENT;
  const finalStatus =
    total === 0 ? 'error' : errors === total ? 'error'
    : scorePercent != null && scorePercent >= threshold ? 'passed' : 'failed';
  const updated = await updateSophiaEvalRun(organizationId, run!.id!, {
    status: finalStatus as SophiaEvalRun['status'],
    passedCases: passed,
    scorePercent,
    latencyMs: latencies.length
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : null,
    bargeInCount: bargeTotal,
    error: total === 0 ? 'No active eval cases; nothing was evaluated.' : null,
    completedAt: new Date(),
  });
  await auditCalling(organizationId, actor, ctx, 'sophia_eval.run',
    'sophia_eval_run', String(run!.id),
    finalStatus === 'passed' ? 'success' : 'failed', null,
    { configVersion: config.version, totalCases: total, passedCases: passed, scorePercent });
  return { run: publicEvalRun(updated!), results };
}

export async function listEvalRunsView(organizationId: number, configVersionId?: number) {
  const { data, storeAvailable } = await readDegradingCalling(
    async () =>
      (await listSophiaEvalRuns(organizationId, configVersionId))
        .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 100)
        .map(publicEvalRun),
    [] as any[]
  );
  return { storeAvailable, runs: data };
}

export async function getEvalRunView(organizationId: number, runId: number) {
  const run = await getSophiaEvalRun(organizationId, runId);
  if (!run) throw callingNotFound('Eval run');
  const results = await listSophiaEvalCaseResults(organizationId, runId);
  return {
    run: publicEvalRun(run),
    results: results.map((r) => ({
      id: r.id, evalCaseId: r.evalCaseId, caseName: r.caseName,
      status: r.status, responseText: r.responseText, checks: r.checks,
      latencyMs: r.latencyMs, bargeMetrics: r.bargeMetrics, error: r.error,
    })),
  };
}

// ---------------------------------------------------------------------------
// Disclosure log writer (MCA-042 enforcement record)
// ---------------------------------------------------------------------------

export interface DisclosureRecordInput {
  organizationId: number;
  callRefType: string;
  callRefId: string;
  leadId?: number | null;
  disclosed: boolean;
  disclosedAt?: Date | null;
  scriptVersion?: number | null;
  scriptText?: string | null;
  required: boolean;
  source: string;
  notes?: string | null;
}

/**
 * Record (idempotently, one row per call reference) whether the AI
 * disclosure was actually given. Returns the row + violation flag:
 * required && !disclosed is a recorded violation, audited as denied
 * by the caller.
 */
export async function recordDisclosure(input: DisclosureRecordInput) {
  const row = await insertCallDisclosureLog({
    id: null,
    organizationId: input.organizationId,
    callRefType: input.callRefType,
    callRefId: String(input.callRefId),
    leadId: input.leadId ?? null,
    disclosed: input.disclosed,
    disclosedAt: input.disclosed ? (input.disclosedAt ?? new Date()) : null,
    scriptVersion: input.scriptVersion ?? null,
    scriptText: input.scriptText ? String(input.scriptText).slice(0, 2000) : null,
    required: input.required,
    source: input.source,
    notes: input.notes ?? null,
    createdAt: null, updatedAt: null,
  });
  return {
    log: row,
    violation: input.required && !input.disclosed,
  };
}

export function publicDisclosureLog(l: CallDisclosureLog) {
  return {
    id: l.id, callRefType: l.callRefType, callRefId: l.callRefId,
    leadId: l.leadId, disclosed: l.disclosed,
    disclosedAt: l.disclosedAt?.toISOString() ?? null,
    scriptVersion: l.scriptVersion, required: l.required,
    violation: l.required && !l.disclosed,
    source: l.source, notes: l.notes,
    createdAt: l.createdAt?.toISOString() ?? null,
  };
}

export async function listDisclosureLogsView(organizationId: number) {
  const { data, storeAvailable } = await readDegradingCalling(async () => {
    const logs = await listCallDisclosureLogs(organizationId);
    return {
      logs: [...logs].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, 200).map(publicDisclosureLog),
      summary: {
        total: logs.length,
        disclosed: logs.filter((l) => l.disclosed).length,
        violations: logs.filter((l) => l.required && !l.disclosed).length,
      },
    };
  }, { logs: [] as any[], summary: { total: 0, disclosed: 0, violations: 0 } });
  return { storeAvailable, ...data };
}
