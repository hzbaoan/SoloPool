import { hash } from 'node:crypto';

/** Fresh owned bytes; OpenSSL SHA-256 uses the host's native implementation. */
export function doubleSha256(value: Uint8Array): Buffer {
  return hash('sha256', hash('sha256', value, 'buffer'), 'buffer');
}
