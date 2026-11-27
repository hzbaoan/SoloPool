// Validate repository inputs and Compose structure without installing/running Docker.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const root = path.resolve(__dirname, '..');
const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
const generated = ['/app/node_modules', '/app/dist', '/app/ui/dist/solo-pool', '/app/packages/shared/dist', '/usr/local/lib/node_modules/npm'];
let checkedSources = 0;
for (const line of dockerfile.split(/\r?\n/).filter(line => /^COPY\s/.test(line))) {
  const tokens = line.trim().split(/\s+/).slice(1).filter(token => !token.startsWith('--'));
  for (const source of tokens.slice(0, -1)) {
    if (source === '.' || generated.includes(source)) continue;
    const relative = source.replace(/^\/app\//, '');
    assert(!relative.startsWith('/') && fs.existsSync(path.join(root, relative)), 'Missing Docker COPY input: ' + source);
    checkedSources++;
  }
}
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
assert.equal(packageJson.license, 'SEE LICENSE IN LICENSE.txt');
assert(dockerfile.includes('CMD ["node", "dist/main.js"]'));
assert(dockerfile.includes('USER node'));
assert(dockerfile.includes('node scripts/audit-production.cjs'));
assert(dockerfile.includes('/app/scripts/load-config.cjs'));
const stages = dockerfile.split(/^FROM\s/gm).slice(1);
assert(dockerfile.includes('COPY scripts/prepare-dependencies.cjs ./scripts/'), 'Dependency adaptations must run during clean installs');
assert(!dockerfile.includes('rebuild sqlite3'), 'Use the built-in Node 26 SQLite runtime');
assert(stages.every(stage => !/node:/.test(stage) || /node:26\.13\.1-trixie-slim@sha256:/.test(stage)), 'Pin the Node 26 image and digest');
const runtimeStage = stages[stages.length - 1];
assert(runtimeStage.includes('/app/scripts/check-native-runtime.cjs'));
assert(runtimeStage.indexOf('RUN node scripts/check-native-runtime.cjs') > runtimeStage.indexOf('USER node'),
  'The final image must execute its native runtime check as the application user');
const vite = fs.readFileSync(path.join(root, 'ui/vite.config.mjs'), 'utf8');
assert(/outDir: ['"]dist\/solo-pool['"]/.test(vite));
for (const file of ['docker-compose.yml', 'docker-compose.umbrel.yml']) {
  const config = YAML.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const service = config.services['solo-pool'];
  assert.equal(service.environment.DATABASE_PATH, '/app/DB/solo-pool.sqlite');
  assert(service.volumes.some(volume => typeof volume === 'string' && volume.endsWith(':/app/DB')));
  assert.equal(service.init, true);
  if (file === 'docker-compose.yml') {
    assert.equal(service.build.context, '.');
    assert.equal(service.build.dockerfile, 'Dockerfile');
    assert(service.ports.every(port => /_BIND:-127\.0\.0\.1/.test(port)), 'Local deployment must default to loopback');
  } else {
    assert.equal(service.build, undefined, 'Umbrel must run a prebuilt image');
    assert.equal(service.env_file, undefined, 'Umbrel runtime settings come from the JSON mount');
    const image = service.image.replace(/^\$\{SOLO_POOL_IMAGE:-(.+)\}$/, '$1');
    assert.match(image, /^ghcr\.io\/[a-z0-9._-]+\/[a-z0-9._/-]+(?::[\w.-]+|@sha256:[a-f0-9]{64})$/, 'Use a fully qualified GHCR image');
    assert.equal(service.environment.SOLO_POOL_CONFIG, '/app/config.json');
    assert.equal(service.environment.API_PORT, '3334');
    assert.equal(service.environment.STRATUM_PORT, '3333');
    const mount = service.volumes.find(volume => volume.target === '/app/config.json');
    assert(mount, 'Umbrel JSON config must be mounted');
    assert.equal(mount.type, 'bind');
    assert.equal(mount.source, '${SOLO_POOL_CONFIG_FILE:-./config.json}');
    assert.equal(mount.read_only, true);
    assert.equal(mount.bind.create_host_path, false, 'Missing config must not become a directory');
    assert(service.volumes.includes('solo-pool-data:/app/DB'), 'Umbrel requires a persistent application data volume');
    assert(service.ports.every(port => /_BIND:-0\.0\.0\.0/.test(port)), 'Umbrel must accept LAN connections by default');
    assert(service.ports[0].endsWith(':3333/tcp') && service.ports[1].endsWith(':3334/tcp'));
    assert(service.networks.includes('umbrel_main_network'));
    assert.equal(config.networks.umbrel_main_network.external, true);
  }
}
const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github/workflows/ghcr-build.yml'), 'utf8'));
assert(Object.hasOwn(workflow.on, 'workflow_dispatch'));
assert(workflow.on.push.tags.includes('v*'));
assert.equal(workflow.permissions.contents, 'read');
assert.equal(workflow.permissions.packages, 'write');
assert.deepEqual(Object.keys(workflow.jobs), ['build-and-push-image']);
assert.equal(workflow.jobs['build-and-push-image'].needs, undefined, 'GHCR publishing must run independently of regtest');
const regtestWorkflow = YAML.parse(fs.readFileSync(path.join(root, '.github/workflows/regtest.yml'), 'utf8'));
assert(Object.hasOwn(regtestWorkflow.on, 'workflow_call'));
const validationStep = Object.values(regtestWorkflow.jobs).flatMap(job => job.steps || [])
  .find(step => step.run?.includes('npm run validate:production'));
assert(validationStep && validationStep.run.includes('--strict-mempool'), 'Reusable release validation must retain strict mode');
assert.equal(validationStep.env.STRICT_MEMPOOL, "${{ github.event_name != 'pull_request' }}");
const imageSteps = workflow.jobs['build-and-push-image'].steps;
assert(!imageSteps.some(step => step.uses?.startsWith('docker/setup-qemu-action@')), 'AMD64 builds do not need QEMU');
const imageBuild = imageSteps.find(step => step.uses?.startsWith('docker/build-push-action@'));
assert(imageBuild, 'The GHCR workflow must build and publish the image');
assert.equal(imageBuild.with.push, true);
assert.equal(imageBuild.with.platforms, 'linux/amd64');
const ignoredConfigs = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8').split(/\r?\n/);
assert(ignoredConfigs.includes('config.json') && ignoredConfigs.includes('config.*.json'), 'Keep RPC credentials out of build contexts');
console.log(JSON.stringify({ status: 'passed', dockerExecuted: false, composeFiles: 2, ghcrWorkflows: 1, checkedCopySources: checkedSources }));
