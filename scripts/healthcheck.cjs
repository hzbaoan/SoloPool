require('./load-config.cjs');
const http = require('node:http');
const request = http.get({
  hostname: '127.0.0.1', port: Number(process.env.API_PORT || 3334), path: '/api/health/ready',
  timeout: 4000,
}, response => {
  response.resume();
  process.exitCode = response.statusCode === 200 ? 0 : 1;
});
request.on('timeout', () => request.destroy(new Error('Readiness timeout')));
request.on('error', () => { process.exitCode = 1; });
