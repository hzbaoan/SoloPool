const { readdirSync, readFileSync, writeFileSync, statSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { gzipSync, brotliCompressSync, constants } = require('node:zlib');
const root = resolve(__dirname, '../ui/dist/solo-pool');
let count = 0;
function compress(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) compress(path);
    else if (entry.isFile() && /\.(html|js|css|json|svg|txt)$/.test(entry.name) && statSync(path).size >= 1024) {
      const data = readFileSync(path);
      writeFileSync(path + '.gz', gzipSync(data, { level: 9 }));
      writeFileSync(path + '.br', brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }));
      count++;
    }
  }
}
compress(root);
console.log(`Precompressed ${count} UI assets (Brotli + gzip)`);
