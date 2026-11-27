import type { IBlockTemplate } from '../models/bitcoin-rpc/IBlockTemplate';

const MAX_MONEY = 21000000 * 100000000;
const UINT32_MAX = 0xffffffff;

/** Decode Bitcoin's unsigned compact PoW target, rejecting negative/zero/overflow. */
export function bitcoinTargetFromBits(bits: number): bigint {
    if (!Number.isInteger(bits) || bits < 0 || bits > UINT32_MAX) throw new Error('Invalid compact target');
    const exponent = bits >>> 24;
    const mantissa = bits & 0x007fffff;
    if (!mantissa || (bits & 0x00800000) || exponent > 34) throw new Error('Invalid compact target');
    const shift = 8 * (exponent - 3);
    const target = shift >= 0 ? BigInt(mantissa) << BigInt(shift) : BigInt(mantissa) >> BigInt(-shift);
    if (target <= 0n || target >= (1n << 256n)) throw new Error('Invalid compact target');
    return target;
}

/** Validate authoritative GBT metadata before it can revive readiness or mining work. */
export function validateBitcoinBlockTemplate(template: IBlockTemplate, network: string): void {
    if (!template || !Number.isSafeInteger(template.height) || template.height < 1 || template.height > 0x7fffffff ||
        typeof template.previousblockhash !== 'string' || !/^[0-9a-f]{64}$/i.test(template.previousblockhash) ||
        !Array.isArray(template.transactions)) throw new Error('Invalid Bitcoin block template identity');
    if (!Number.isInteger(template.version) || template.version < -0x80000000 || template.version > 0x7fffffff ||
        !Number.isSafeInteger(template.coinbasevalue) || template.coinbasevalue < 0 || template.coinbasevalue > MAX_MONEY) {
        throw new Error('Invalid Bitcoin block template version or reward');
    }
    const required = template.vbrequired ?? 0;
    if (!Number.isInteger(required) || required < 0 || required > UINT32_MAX ||
        ((template.version & required) >>> 0) !== (required >>> 0)) {
        throw new Error('Bitcoin block template omits required version bits');
    }
    const minimum = template.mintime ?? template.curtime;
    if (![template.curtime, minimum].every(value => Number.isInteger(value) && value >= 0 && value <= UINT32_MAX) ||
        minimum > template.curtime || template.curtime > Math.floor(Date.now() / 1000) + 7200) {
        throw new Error('Invalid Bitcoin block template time');
    }
    if (typeof template.bits !== 'string' || !/^[0-9a-f]{8}$/i.test(template.bits) ||
        typeof template.target !== 'string' || !/^[0-9a-f]{64}$/i.test(template.target)) {
        throw new Error('Invalid Bitcoin block template target encoding');
    }
    const target = bitcoinTargetFromBits(parseInt(template.bits, 16));
    if (BigInt(`0x${template.target}`) !== target) throw new Error('Bitcoin block template target does not match bits');
    // Bitcoin Core src/kernel/chainparams.cpp: main/test powLimit = 2^224-1,
    // regtest powLimit = 2^255-1. The configured network never inherits a GBT's limit.
    const chain = network.toLowerCase();
    const powLimit = chain === 'regtest' ? (1n << 255n) - 1n :
        ['mainnet', 'bitcoin', 'testnet'].includes(chain) ? (1n << 224n) - 1n : undefined;
    if (powLimit === undefined || target > powLimit) throw new Error('Bitcoin block template target exceeds network powLimit');
    for (const tx of template.transactions) {
        if (!tx || typeof tx.data !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(tx.data)) {
            throw new Error('Invalid Bitcoin block template transaction encoding');
        }
    }
}
