/**
 * Feature-flag seam (Sprint 7 batch C, MCA-060).
 *
 * Env-based flags with honest defaults: a flag's default reflects
 * what the code actually does today (shipped surfaces default on,
 * opt-in surfaces default off), never an aspirational state.
 * `MCA_FEATURE_<NAME>=true|false` overrides the default; the SSO
 * flag also honours the pre-existing `MCA_SSO_ENABLED` switch so
 * there is one source of truth for that gate. Unknown flags fail
 * closed (false).
 *
 * This is a seam, not a remote config service: no database, no
 * per-org targeting, no percentage rollout. Flags are read per call
 * from the supplied env so tests and operators can flip them without
 * code changes; changing a flag still requires a redeploy/restart to
 * change the process env.
 */

export type FeatureFlagName =
  | 'public_api'
  | 'client_portal'
  | 'sso'
  | 'ai_calling'
  | 'workflow_automation';

export interface FeatureFlagDefinition {
  name: FeatureFlagName;
  envVar: string;
  /** Honest default: matches current shipped behaviour. */
  defaultEnabled: boolean;
  description: string;
}

export const FEATURE_FLAGS: readonly FeatureFlagDefinition[] = [
  {
    name: 'public_api',
    envVar: 'MCA_FEATURE_PUBLIC_API',
    defaultEnabled: true,
    description: 'Versioned public API v1 with scoped keys/OAuth (Sprint 6).',
  },
  {
    name: 'client_portal',
    envVar: 'MCA_FEATURE_CLIENT_PORTAL',
    defaultEnabled: true,
    description: 'Server-side client portal for external viewers (Sprint 6).',
  },
  {
    name: 'sso',
    envVar: 'MCA_FEATURE_SSO',
    // SSO is opt-in and fail-closed until MCA_SSO_ENABLED is set
    // (Sprint 7 batch B); the default must stay off.
    defaultEnabled: false,
    description: 'SSO (SAML/OIDC) sign-in; also gated by MCA_SSO_ENABLED.',
  },
  {
    name: 'ai_calling',
    envVar: 'MCA_FEATURE_AI_CALLING',
    defaultEnabled: true,
    description:
      'Sophia AI calling surfaces; still fail-closed until a provider/agent is registered.',
  },
  {
    name: 'workflow_automation',
    envVar: 'MCA_FEATURE_WORKFLOW_AUTOMATION',
    defaultEnabled: true,
    description: 'Workflow automation with approval gates (Sprint 5).',
  },
] as const;

const FLAG_BY_NAME = new Map(FEATURE_FLAGS.map((f) => [f.name, f]));

function parseEnvBoolean(raw: string | undefined): boolean | null {
  if (raw === undefined) return null;
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes' || value === 'on') return true;
  if (value === 'false' || value === '0' || value === 'no' || value === 'off') return false;
  return null;
}

export function isFeatureEnabled(
  name: FeatureFlagName | string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const definition = FLAG_BY_NAME.get(name as FeatureFlagName);
  if (!definition) return false;
  const explicit = parseEnvBoolean(env[definition.envVar]);
  if (explicit !== null) return explicit;
  if (definition.name === 'sso') {
    const legacy = parseEnvBoolean(env.MCA_SSO_ENABLED);
    if (legacy !== null) return legacy;
  }
  return definition.defaultEnabled;
}

/** Snapshot for health/status surfaces: names + booleans only. */
export function featureFlagSnapshot(
  env: NodeJS.ProcessEnv = process.env
): Record<FeatureFlagName, boolean> {
  const snapshot = {} as Record<FeatureFlagName, boolean>;
  for (const flag of FEATURE_FLAGS) {
    snapshot[flag.name] = isFeatureEnabled(flag.name, env);
  }
  return snapshot;
}
