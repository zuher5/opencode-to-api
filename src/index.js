#!/usr/bin/env node
// Internal HTTP process. Public commands enter through cli.js/lifecycle.js.
import { config } from './config.js';
import { log } from './utils/logger.js';
import { initLocalAuth } from './auth/local-auth.js';
import { initCatalog, getRegistrySnapshot, stopCatalogRefresh } from './catalog/discovery.js';
import { checkBridge } from './bridge.js';
import { getReadiness } from './health.js';
import { startServer, stopServer } from './server.js';
import { setTimeout as pause } from 'node:timers/promises';

async function main() {
  initLocalAuth();
  const bridge = await checkBridge();
  if (!bridge.ready) throw new Error(`${bridge.reason}. Use opapi to start and manage the Bun dependency.`);
  await initCatalog(); // A usable saved catalog serves while refresh runs.
  let server;
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopCatalogRefresh();
    await stopServer(server);
  };
  const onSignal = () => { shutdown().then(() => process.exit(0)); };
  try {
    const listening = await startServer();
    server = listening.server;
    config.port = listening.port;
    process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
    if (process.connected) process.send({ type: 'opapi-listening', pid: process.pid, host: listening.host, port: listening.port });
    const host = ['0.0.0.0', '::'].includes(listening.host) ? '127.0.0.1' : listening.host;
    const url = `http://${host.includes(':') ? `[${host}]` : host}:${listening.port}`;
    console.log(`Listening at ${url}; checking readiness.`);
    const deadline = Date.now() + (Number(process.env.OPAPI_START_TIMEOUT_MS) || 45000);
    let ready;
    do {
      ready = await getReadiness();
      if (ready.status === 'ready') break;
      if (!getRegistrySnapshot().refreshing && !ready.catalog.ready) throw new Error('No routable OpenCode models are available after catalog refresh');
      if (shuttingDown) return;
      await pause(150);
    } while (Date.now() < deadline);
    if (ready.status !== 'ready') throw new Error('Startup readiness deadline exceeded');
    console.log(`opencode-to-api ready at ${url}`);
    console.log(`Dashboard: ${url}/ | API: ${url}/v1 | Readiness: ${url}/health/ready`);
    console.log(`Active models: ${ready.catalog.modelsCount}; authentication uses your configured LOCAL_API_KEY.`);
  } catch (error) {
    await shutdown();
    process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
    throw error;
  }
}
main().catch(error => {
  stopCatalogRefresh();
  log('error', 'Startup failed', { error: error.message });
  process.exitCode = 1;
});
