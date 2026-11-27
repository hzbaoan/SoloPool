const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { loadConfig } = require('../scripts/load-config.cjs');

function fixture(t, contents) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-pool-config-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, 'config.json');
  fs.writeFileSync(configPath, typeof contents === 'string' ? contents : JSON.stringify(contents));
  return { directory, configPath };
}

test('only an explicit SOLO_POOL_CONFIG path loads JSON', t => {
  const { directory } = fixture(t, { NETWORK: 'regtest' });
  for (const env of [{}, { SOLO_POOL_CONFIG: '' }]) {
    loadConfig(env);
    assert.equal(env.NETWORK, undefined);
  }
  assert(fs.existsSync(path.join(directory, 'config.json')));
});

test('loads supported scalar values, preserves empty overrides and ignores comments', t => {
  const { configPath } = fixture(t, {
    _comment: 'Template metadata',
    NETWORK: 'mainnet', API_PORT: 3334, TEST_FLAG: false,
    BITCOIN_RPC_PASSWORD: 'json-password',
    p2p_fast_peer_uuid: '',
  });
  const env = { SOLO_POOL_CONFIG: configPath, NETWORK: 'regtest', BITCOIN_RPC_PASSWORD: '' };
  loadConfig(env);
  assert.deepEqual(env, {
    SOLO_POOL_CONFIG: configPath, NETWORK: 'regtest', BITCOIN_RPC_PASSWORD: '',
    API_PORT: '3334', TEST_FLAG: 'false',
    p2p_fast_peer_uuid: '',
  });
});

test('accepts a UTF-8 BOM from Windows editors', t => {
  const { configPath } = fixture(t, '\uFEFF{"API_PORT":3334}');
  const env = { SOLO_POOL_CONFIG: configPath };
  loadConfig(env);
  assert.equal(env.API_PORT, '3334');
});

test('loads the public mining URL from JSON and permits an empty environment override to hide it', t => {
  const { configPath } = fixture(t, {
    STRATUM_HOST: '0.0.0.0', STRATUM_PUBLIC_URL: 'stratum+tcp://mine.example.com:4333',
  });
  const env = { SOLO_POOL_CONFIG: configPath };
  loadConfig(env);
  assert.equal(env.STRATUM_PUBLIC_URL, 'stratum+tcp://mine.example.com:4333');
  const hidden = { SOLO_POOL_CONFIG: configPath, STRATUM_PUBLIC_URL: '' };
  loadConfig(hidden);
  assert.equal(hidden.STRATUM_PUBLIC_URL, '');
  assert.equal(hidden.STRATUM_HOST, '0.0.0.0');
});

test('environment wins over .env, which wins over JSON during module startup', t => {
  const { directory, configPath } = fixture(t, {
    BITCOIN_RPC_USER: 'json-user', BITCOIN_RPC_PASSWORD: 'json-password',
    API_PORT: 3334, NETWORK: 'mainnet',
  });
  fs.writeFileSync(path.join(directory, '.env'),
    'BITCOIN_RPC_USER=dotenv-user\nBITCOIN_RPC_PASSWORD=dotenv-password\nNETWORK=regtest\n');
  const childEnv = { ...process.env, SOLO_POOL_CONFIG: configPath, BITCOIN_RPC_USER: 'environment-user' };
  for (const key of ['BITCOIN_RPC_PASSWORD', 'API_PORT', 'NETWORK', 'DOTENV_CONFIG_PATH', 'DOTENV_CONFIG_OVERRIDE']) {
    delete childEnv[key];
  }
  const loader = path.resolve(__dirname, '../scripts/load-config.cjs');
  const result = spawnSync(process.execPath, ['-e',
    `require(${JSON.stringify(loader)}); process.stdout.write(JSON.stringify([process.env.BITCOIN_RPC_USER, process.env.BITCOIN_RPC_PASSWORD, process.env.API_PORT, process.env.NETWORK]));`],
  { cwd: directory, env: childEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['environment-user', 'dotenv-password', '3334', 'regtest']);
});

test('honors DOTENV_CONFIG_PATH for existing deployments', t => {
  const { directory } = fixture(t, {});
  const envPath = path.join(directory, 'custom.env');
  fs.writeFileSync(envPath, 'API_PORT=4312\n');
  const childEnv = { ...process.env, DOTENV_CONFIG_PATH: envPath };
  delete childEnv.API_PORT;
  delete childEnv.SOLO_POOL_CONFIG;
  const loader = path.resolve(__dirname, '../scripts/load-config.cjs');
  const result = spawnSync(process.execPath, ['-e',
    `require(${JSON.stringify(loader)}); process.stdout.write(process.env.API_PORT);`],
  { cwd: directory, env: childEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '4312');
});

for (const contents of ['[]', 'null', '42', 'true', '"secret"']) {
  test(`rejects non-object JSON: ${contents}`, t => {
    const { configPath } = fixture(t, contents);
    assert.throws(() => loadConfig({ SOLO_POOL_CONFIG: configPath }), /JSON object/);
  });
}

for (const value of [null, {}, [], ['secret']]) {
  test(`rejects a non-scalar setting without partially applying the config: ${JSON.stringify(value)}`, t => {
    const { configPath } = fixture(t, { API_PORT: 3334, BITCOIN_RPC_PASSWORD: value });
    const env = { SOLO_POOL_CONFIG: configPath };
    assert.throws(() => loadConfig(env), /BITCOIN_RPC_PASSWORD must be a string, finite number or boolean/);
    assert.equal(env.API_PORT, undefined);
  });
}

test('rejects non-finite JSON numbers', t => {
  const { configPath } = fixture(t, '{"API_PORT":1e999}');
  assert.throws(() => loadConfig({ SOLO_POOL_CONFIG: configPath }), /finite number/);
});

test('rejects invalid names without reflecting sensitive names or values', t => {
  const { configPath } = fixture(t, { API_PORT: 3334, 'secret-key!': 'secret-value' });
  const env = { SOLO_POOL_CONFIG: configPath };
  assert.throws(() => loadConfig(env), error => {
    assert.match(error.message, /invalid setting name/);
    assert.doesNotMatch(error.message, /secret-key|secret-value/);
    return true;
  });
  assert.equal(env.API_PORT, undefined);
});

test('malformed JSON fails without logging credentials or parser context', t => {
  const { configPath } = fixture(t, '{"BITCOIN_RPC_PASSWORD":"do-not-log-this", BROKEN}');
  assert.throws(() => loadConfig({ SOLO_POOL_CONFIG: configPath }), error => {
    assert.match(error.message, /must contain valid JSON/);
    assert.doesNotMatch(error.message, /do-not-log-this|BITCOIN_RPC_PASSWORD|BROKEN/);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test('an explicit missing file and directory both fail rather than silently using defaults', t => {
  const { directory } = fixture(t, {});
  for (const configPath of [path.join(directory, 'missing.json'), directory]) {
    assert.throws(() => loadConfig({ SOLO_POOL_CONFIG: configPath }), /Cannot read Solo Pool config/);
  }
});

test('healthcheck reads API_PORT from the same mounted JSON', async t => {
  const http = require('node:http');
  const server = http.createServer((request, response) => {
    assert.equal(request.url, '/api/health/ready');
    response.writeHead(200);
    response.end('ready');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { directory, configPath } = fixture(t, { API_PORT: server.address().port });
  const childEnv = { ...process.env, SOLO_POOL_CONFIG: configPath };
  for (const key of ['API_PORT', 'DOTENV_CONFIG_PATH']) delete childEnv[key];
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [path.resolve(__dirname, '../scripts/healthcheck.cjs')],
    { cwd: directory, env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const status = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', resolve);
  });
  assert.equal(status, 0, stderr);
});
