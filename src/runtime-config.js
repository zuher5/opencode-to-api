import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function key(value, source) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${source} must contain a nonempty API key without control characters`);
  }
  return value.trim();
}

// Read the same private profile in terminal, widget, gateway and verifier.
// DATA_DIR is intentionally separate; tests/other installations can select a
// profile explicitly without inheriting the operator's home configuration.
export function resolveRuntimeConfig({ env = process.env, cwd = process.cwd() } = {}) {
  const explicit = env.OPAPI_CONFIG_FILE !== undefined;
  if (explicit && !env.OPAPI_CONFIG_FILE.trim()) throw new Error('OPAPI_CONFIG_FILE must name a configuration file');
  const configFile = path.resolve(cwd, explicit
    ? env.OPAPI_CONFIG_FILE
    : path.join(env.HOME || os.homedir(), '.opencode-to-api', 'config.json'));
  let text;
  try { text = fs.readFileSync(configFile, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT' || explicit) {
      throw new Error(`Cannot read runtime configuration (${error.code || 'read failed'}): ${configFile}`);
    }
  }
  let saved = {};
  if (text !== undefined) {
    // JSON parser errors may quote the input, which can contain credentials.
    try { saved = JSON.parse(text); }
    catch { throw new Error(`Invalid JSON in runtime configuration: ${configFile}`); }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      throw new Error(`Runtime configuration must be a JSON object: ${configFile}`);
    }
  }
  const localApiKey = Object.hasOwn(saved, 'localApiKey')
    ? key(saved.localApiKey, 'Runtime configuration localApiKey')
    : env.LOCAL_API_KEY ? key(env.LOCAL_API_KEY, 'LOCAL_API_KEY')
      : env.BANSOS_API_KEY ? key(env.BANSOS_API_KEY, 'BANSOS_API_KEY') : 'sk-2004';
  return { configFile, configExists: text !== undefined, localApiKey };
}
