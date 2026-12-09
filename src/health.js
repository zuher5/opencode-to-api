import { getAliveCatalog, getRegistrySnapshot } from './catalog/discovery.js';
import { checkBridge } from './bridge.js';
import { config } from './config.js';

export async function getReadiness() {
  const bridge = await checkBridge();
  const registry = getRegistrySnapshot();
  const models = getAliveCatalog();
  // A stale last-known-good snapshot remains usable during discovery outages.
  // Readiness checks the serving dependency, not unrelated catalog endpoints.
  // A model is offered only after this process successfully fetched the bridge
  // catalog. A cached file alone cannot satisfy readiness after a restart.
  const catalogReady = models.length > 0 && registry.live;
  const ready = bridge.ready && catalogReady;
  return {
    status: ready ? 'ready' : 'degraded',
    version: config.version,
    dependencies: { opencode: bridge },
    catalog: {
      ready: catalogReady, live: registry.live, modelsCount: models.length,
      verifiedModels: models.filter(model => model.status === 'verified').length,
      fetchedAt: registry.fetchedAt, stale: registry.stale, refreshing: registry.refreshing,
    },
  };
}
