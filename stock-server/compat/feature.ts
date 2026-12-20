/**
 * Runtime replacement for Bun's build-time `feature()` from `bun:bundle`.
 *
 * The original CLI is compiled with `bun build --feature=FLAG`, which replaces
 * `feature('FLAG')` with a boolean literal and dead-code-eliminates inactive
 * branches. We run the source directly, so feature flags become runtime env
 * driven instead.
 *
 * Enabled flags come from either:
 *   - CC_FEATURES="A,B,C"
 *   - CC_FEATURE_A=1 for each individual flag
 *
 * A small set of features whose implementations are fully present in this
 * snapshot are enabled by default. Any other flag defaults to false, matching
 * an external build. Explicit CC_FEATURE_<NAME>=0 disables a default.
 */

const DEFAULT_ENABLED = ['MONITOR_TOOL', 'WORKFLOW_SCRIPTS'] as const;

const enabled = new Set<string>(DEFAULT_ENABLED);
let loaded = false;

function loadEnabled(): void {
  loaded = true;
  const list = process.env.CC_FEATURES;
  if (list) {
    for (const raw of list.split(',')) {
      const name = raw.trim().toUpperCase();
      if (name) enabled.add(name);
    }
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('CC_FEATURE_') || value === undefined) continue;
    const name = key.slice('CC_FEATURE_'.length).toUpperCase();
    if (value === '' || value === '0' || value.toLowerCase() === 'false') {
      enabled.delete(name);
      continue;
    }
    enabled.add(name);
  }
}

loadEnabled();

export function feature(name: string): boolean {
  if (!loaded) loadEnabled();
  return enabled.has(name);
}

export function listEnabledFeatures(): string[] {
  return [...enabled].sort();
}
