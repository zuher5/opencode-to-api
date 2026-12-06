// One identity policy for launcher probes and application readiness.
const NUMBER = '(?:0|[1-9]\\d*)';
const PRE = `(?:${NUMBER}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${PRE}(?:\\.${PRE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);

export function isBridgeHealth(health, expectedVersion) {
  return health !== null && typeof health === 'object' &&
    health.status === 'ok' && health.provider === 'opencode-free-bridge' &&
    typeof health.runtime === 'string' && health.runtime.startsWith('bun/') && SEMVER.test(health.runtime.slice(4)) &&
    typeof health.version === 'string' && SEMVER.test(health.version) &&
    (expectedVersion == null || expectedVersion === '' || health.version === expectedVersion);
}
