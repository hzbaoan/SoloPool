// Load before AppModule: TypeORM reads DATABASE_PATH while evaluating that module.
// Existing environment values (including empty strings) and .env take precedence.
require('dotenv/config');

const fs = require('node:fs');

function loadConfig(env = process.env) {
  const configPath = env.SOLO_POOL_CONFIG;
  if (configPath === undefined || configPath === '') return;

  let contents;
  try {
    contents = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    throw new Error(`Cannot read Solo Pool config "${configPath}" (${error.code || 'read error'})`);
  }

  let config;
  try {
    config = JSON.parse(contents.replace(/^\uFEFF/, ''));
  } catch {
    // JSON.parse errors may quote credentials from the original file.
    throw new Error(`Solo Pool config "${configPath}" must contain valid JSON`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Solo Pool config "${configPath}" must contain a JSON object`);
  }

  const entries = Object.entries(config).filter(([key]) => key !== '_comment');
  for (const [key, value] of entries) {
    if (!/^(?:[A-Z][A-Z0-9_]*|p2p_fast_peer_uuid)$/.test(key)) {
      throw new Error(`Solo Pool config "${configPath}" contains an invalid setting name`);
    }
    if (!['string', 'number', 'boolean'].includes(typeof value) ||
        (typeof value === 'number' && !Number.isFinite(value))) {
      throw new Error(`Solo Pool config "${configPath}" setting ${key} must be a string, finite number or boolean`);
    }
  }

  // Validate the entire file before mutating the environment.
  for (const [key, value] of entries) {
    if (env[key] === undefined) env[key] = String(value);
  }
}

loadConfig();

module.exports = { loadConfig };
