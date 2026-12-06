import { getAliveCatalog, getRegistrySnapshot } from './catalog/discovery.js';
import { checkBridge } from './bridge.js';
import { config } from './config.js';

export async function getReadiness() {
  const bridge = await checkBridge();
  const registry = getRegistrySnapshot();
  const models = getAliveCatalog();
  // A stale last-known-good snapshot remains usable during discovery outages.
  // Readiness checks the serving dependency, not unrelated catalog endpoints.
  const catalogReady = models.some(model => model.source === 'opencode');
  const ready = bridge.ready && catalogReady;
  return {
    status: ready ? 'ready' : 'degraded',
    version: config.version,
    dependencies: { opencode: bridge },
    catalog: {
      ready: catalogReady, modelsCount: models.length,
      verifiedModels: models.filter(model => model.status === 'verified').length,
      fetchedAt: registry.fetchedAt, stale: registry.stale, refreshing: registry.refreshing,
    },
  };
}
