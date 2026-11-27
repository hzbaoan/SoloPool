import { doubleSha256 } from '../utils/hashes';
import type { ConfigService } from '@nestjs/config';
import * as bitcoinjs from 'bitcoinjs-lib';
import type { IJobTemplate } from '../services/stratum-v1-jobs.service';
import { eResponseMethod } from './enums/eResponseMethod';
import { getMiningTemplateBranches, getMiningTemplateNotifyFields } from './mining-template-cache';

const MAX_BLOCK_WEIGHT = 4000000;
const INVALID_HEX_EXTRANONCE = /[^0-9a-f]/i;

/** A job belongs to one connection and pays its entire reward to one address. */
export class MiningJob {
    private readonly coinbaseTransaction: bitcoinjs.Transaction;
    private readonly coinbasePart1: Buffer;
    private readonly coinbasePart2: Buffer;
    private readonly branches: readonly Buffer[];
    public readonly jobTemplateId: string;
    public readonly creation = Date.now();
    private readonly extranonce1Bytes: number;
    private readonly extranonce2Bytes: number;

    constructor(
        config: ConfigService,
        network: bitcoinjs.networks.Network,
        public readonly jobId: string,
        public readonly payoutAddress: string,
        template: IJobTemplate,
        public readonly ownerId: string = '',
        public readonly difficulty: number = 16384,
        public readonly versionRollingMask: number = 0,
        extranonce1Bytes = 8,
        extranonce2Bytes = 4,
    ) {
        // BIP310 may never allow a miner to clear Core's mandatory version bits.
        this.versionRollingMask = (versionRollingMask & ~(template.blockData.versionRequired || 0)) >>> 0;
        this.extranonce1Bytes = validateExtranonceBytes(extranonce1Bytes, 'extranonce1Bytes');
        this.extranonce2Bytes = validateExtranonceBytes(extranonce2Bytes, 'extranonce2Bytes');
        const extranonceBytes = this.extranonce1Bytes + this.extranonce2Bytes;
        this.jobTemplateId = template.blockData.id;
        this.branches = getMiningTemplateBranches(template);
        const tx = new bitcoinjs.Transaction();
        tx.version = 2;
        tx.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff);
        // coinbasevalue includes the subsidy and transaction rewards, in satoshis.
        tx.addOutput(bitcoinjs.address.toOutputScript(payoutAddress, network), BigInt(template.blockData.coinbasevalue));
        if (template.block.witnessCommit) {
            tx.ins[0].witness = [Buffer.alloc(32)];
            tx.addOutput(bitcoinjs.script.compile([
                bitcoinjs.opcodes.OP_RETURN,
                Buffer.concat([Buffer.from('aa21a9ed', 'hex'), template.block.witnessCommit]),
            ]), 0n);
        }
        const height = bitcoinjs.script.number.encode(template.blockData.height);
        // Core's BIP34 prefix uses OP_1..OP_16 at low heights as well as
        // minimally encoded ScriptNum pushes (including sign extension).
        const prefix = bitcoinjs.script.compile([height]);
        const padding = Buffer.alloc(extranonceBytes);
        const identifier = Buffer.from(config.get<string>('POOL_IDENTIFIER') || 'Solo-Pool');
        tx.ins[0].script = Buffer.concat([prefix, identifier, padding]);
        if (tx.ins[0].script.length > 100) {
            console.warn('Pool identifier is too long, removing the pool identifier');
            tx.ins[0].script = Buffer.concat([prefix, padding]);
        }
        const baseWeight = template.blockData.nonCoinbaseWeight ??
            template.block.weight() - (template.block.transactions[0]?.weight() || 0);
        if (baseWeight + tx.weight() > MAX_BLOCK_WEIGHT) {
            console.warn('Block weight exceeds the maximum allowed weight, removing the pool identifier');
            tx.ins[0].script = Buffer.concat([prefix, padding]);
        }
        if (baseWeight + tx.weight() > MAX_BLOCK_WEIGHT) {
            throw new Error('Template leaves insufficient space for the solo coinbase');
        }
        this.coinbaseTransaction = tx;
        const nonWitness = tx.clone();
        nonWitness.ins[0].witness = [];
        const serialized = nonWitness.toBuffer();
        // One input and a script <=100 bytes each use a one-byte CompactSize.
        const scriptEnd = 4 + 1 + 32 + 4 + 1 + tx.ins[0].script.length;
        this.coinbasePart1 = Buffer.from(serialized.subarray(0, scriptEnd - extranonceBytes));
        this.coinbasePart2 = Buffer.from(serialized.subarray(scriptEnd));
    }

    /** Hash only the coinbase and merkle branch, never clone the block's transactions. */
    public buildHeader(template: IJobTemplate, versionBits: number, nonce: number,
        extraNonce1: string, extraNonce2: string, timestamp: number): Buffer {
        this.assertExtranonces(extraNonce1, extraNonce2);
        const nonceOffset = this.coinbasePart1.length;
        const suffixOffset = nonceOffset + this.extranonce1Bytes + this.extranonce2Bytes;
        const coinbase = Buffer.allocUnsafe(suffixOffset + this.coinbasePart2.length);
        this.coinbasePart1.copy(coinbase, 0);
        coinbase.write(extraNonce1, nonceOffset, this.extranonce1Bytes, 'hex');
        coinbase.write(extraNonce2, nonceOffset + this.extranonce1Bytes, this.extranonce2Bytes, 'hex');
        this.coinbasePart2.copy(coinbase, suffixOffset);
        let root = doubleSha256(coinbase);
        const pair = this.branches.length ? Buffer.allocUnsafe(64) : undefined;
        for (const branch of this.branches) {
            pair.set(root, 0);
            pair.set(branch, 32);
            root = doubleSha256(pair);
        }
        const header = Buffer.allocUnsafe(80);
        const version = ((template.block.version & ~this.versionRollingMask) |
            (versionBits & this.versionRollingMask)) >>> 0;
        header.writeUInt32LE(version, 0);
        header.set(template.block.prevHash, 4);
        header.set(root, 36);
        header.writeUInt32LE(timestamp, 68);
        header.writeUInt32LE(template.block.bits, 72);
        header.writeUInt32LE(nonce, 76);
        return header;
    }

    /** Assemble a full block only for a network-target candidate. */
    public buildBlock(template: IJobTemplate, header: Buffer, extraNonce1: string, extraNonce2: string): bitcoinjs.Block {
        this.assertExtranonces(extraNonce1, extraNonce2);
        const block = bitcoinjs.Block.fromBuffer(header);
        const coinbase = this.coinbaseTransaction.clone();
        const script = Buffer.from(coinbase.ins[0].script);
        const nonceOffset = script.length - this.extranonce1Bytes - this.extranonce2Bytes;
        script.write(extraNonce1, nonceOffset, this.extranonce1Bytes, 'hex');
        script.write(extraNonce2, nonceOffset + this.extranonce1Bytes, this.extranonce2Bytes, 'hex');
        coinbase.ins[0].script = script;
        block.transactions = [coinbase, ...template.block.transactions.slice(1)];
        block.witnessCommit = template.block.witnessCommit;
        return block;
    }

    public response(template: IJobTemplate, clearJobs = template.blockData.clearJobs): string {
        const fields = getMiningTemplateNotifyFields(template);
        return `${JSON.stringify({
            id: null,
            method: eResponseMethod.MINING_NOTIFY,
            params: [this.jobId, fields.previousHash, this.coinbasePart1.toString('hex'),
                this.coinbasePart2.toString('hex'), template.merkle_branch,
                fields.version, fields.bits, fields.timestamp, clearJobs],
        })}\n`;
    }

    private assertExtranonces(extraNonce1: string, extraNonce2: string) {
        if (typeof extraNonce1 !== 'string' || extraNonce1.length !== this.extranonce1Bytes * 2 ||
            typeof extraNonce2 !== 'string' || extraNonce2.length !== this.extranonce2Bytes * 2 ||
            INVALID_HEX_EXTRANONCE.test(extraNonce1) || INVALID_HEX_EXTRANONCE.test(extraNonce2)) {
            throw new Error('Extranonce length does not match the configured Stratum sizes');
        }
    }
}

function validateExtranonceBytes(value: number, name: string): number {
    if (!Number.isInteger(value) || value < 1 || value > 8) {
        throw new Error(`${name} must be an integer from 1 to 8 bytes`);
    }
    return value;
}
