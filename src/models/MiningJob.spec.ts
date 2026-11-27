import type { ConfigService } from '@nestjs/config';
import * as bitcoinjs from 'bitcoinjs-lib';
import { miningFixture } from '../../test/helpers/mining-fixture';
import { MiningJob } from './MiningJob';
import type { IJobTemplate } from '../services/stratum-v1-jobs.service';
import { getMiningTemplateBranches, getMiningTemplateNotifyFields } from './mining-template-cache';

const address = 'tb1qumezefzdeqqwn5zfvgdrhxjzc5ylr39uhuxcz4';
const nonce1 = '57a6f09811223344';
const nonce2 = 'c7080000';
const config = (identifier?: string) => ({ get: () => identifier } as unknown as ConfigService);
const extranonceMatrix = [1, 2, 3, 4].flatMap(extraNonce1Bytes =>
    Array.from({ length: 8 }, (_, index) => index + 1).flatMap(extraNonce2Bytes =>
        ['normal', 'version-rolling'].map(mode => ({ extraNonce1Bytes, extraNonce2Bytes, mode }))));

describe('Solo MiningJob', () => {
    let template: IJobTemplate;
    beforeEach(async () => { ({ template } = await miningFixture()); });

    function candidate(job: MiningJob, extraNonce = nonce2) {
        const header = job.buildHeader(template, 0, 0x12345678, nonce1, extraNonce, template.block.timestamp);
        return { header, block: job.buildBlock(template, header, nonce1, extraNonce) };
    }

    it('pays the full node coinbasevalue to one miner, retaining a zero-value witness commitment', () => {
        const job = new MiningJob(config(), bitcoinjs.networks.testnet, '1', address, template);
        const { block } = candidate(job);
        expect(block.transactions[0].outs).toHaveLength(2);
        expect(block.transactions[0].outs[0].value).toBe(BigInt(template.blockData.coinbasevalue));
        expect(block.transactions[0].outs[0].script).toEqual(bitcoinjs.address.toOutputScript(address, bitcoinjs.networks.testnet));
        expect(block.transactions[0].outs[1].value).toBe(BigInt(0));
        expect(Buffer.from(block.transactions[0].outs[1].script).toString('hex')).toBe(`6a24aa21a9ed${Buffer.from(template.block.witnessCommit).toString('hex')}`);
    });

    it('builds the same header and roots as full transaction serialization, without mutating the template', () => {
        const original = template.block.transactions.map(tx => tx.toHex());
        const job = new MiningJob(config(), bitcoinjs.networks.testnet, '1', address, template);
        const { header, block } = candidate(job);
        expect(header).toHaveLength(80);
        expect(block.toBuffer(true)).toEqual(header);
        expect(bitcoinjs.Block.calculateMerkleRoot(block.transactions)).toEqual(header.subarray(36, 68));
        expect(bitcoinjs.Block.calculateMerkleRoot(block.transactions, true)).toEqual(template.block.witnessCommit);
        const serialized = block.toHex();
        const originalHeader = Buffer.from(header);
        candidate(job, '01020304');
        expect(header).toEqual(originalHeader);
        expect(block.toHex()).toBe(serialized);
        expect(template.block.transactions.map(tx => tx.toHex())).toEqual(original);
    });

    it('reconstructs the exact coinbase that is advertised to a Stratum miner', () => {
        const job = new MiningJob(config(), bitcoinjs.networks.testnet, '1', address, template);
        const params = JSON.parse(job.response(template)).params;
        const tx = bitcoinjs.Transaction.fromHex(params[2] + nonce1 + nonce2 + params[3]);
        expect(tx.getHash()).toEqual(candidate(job).block.transactions[0].getHash());
    });

    it('shares unchanged Merkle branches while isolating snapshots after in-place edits', () => {
        template.merkle_branch = ['11'.repeat(32)];
        const first = getMiningTemplateBranches(template);
        expect(getMiningTemplateBranches(template)).toBe(first);
        template.merkle_branch = template.merkle_branch.slice();
        expect(getMiningTemplateBranches(template)).toBe(first);

        template.merkle_branch[0] = '22'.repeat(32);
        const changed = getMiningTemplateBranches(template);
        expect(changed).not.toBe(first);
        expect(changed[0].toString('hex')).toBe('22'.repeat(32));
        expect(first[0].toString('hex')).toBe('11'.repeat(32));
        template.merkle_branch.push('33'.repeat(32));
        expect(getMiningTemplateBranches(template)).toHaveLength(2);
        expect(changed).toHaveLength(1);
        expect(getMiningTemplateBranches({ ...template })).not.toBe(changed);
    });

    it('refreshes cached notify fields after byte and numeric template mutations', () => {
        const first = getMiningTemplateNotifyFields(template);
        expect(getMiningTemplateNotifyFields(template)).toBe(first);
        template.block.prevHash[0] ^= 0xff;
        const changedHash = getMiningTemplateNotifyFields(template);
        expect(changedHash).not.toBe(first);
        expect(changedHash.previousHash).toBe(Buffer.from(template.block.prevHash).swap32().toString('hex'));

        template.block.version = 0x80000003;
        expect(getMiningTemplateNotifyFields(template).version).toBe('80000003');
        template.block.bits = 0x1d00ffff;
        expect(getMiningTemplateNotifyFields(template).bits).toBe('1d00ffff');
        template.block.timestamp++;
        const changedTime = getMiningTemplateNotifyFields(template);
        expect(changedTime.timestamp).toBe(template.block.timestamp.toString(16).padStart(8, '0'));
        expect(getMiningTemplateNotifyFields(template)).toBe(changedTime);
    });

    it('keeps cached template fields separate from each owner coinbase, job id, and clean flag', () => {
        const otherAddress = bitcoinjs.payments.p2wpkh({ hash: Buffer.alloc(20, 2), network: bitcoinjs.networks.testnet }).address;
        const first = new MiningJob(config('quoted "pool"\\identifier'), bitcoinjs.networks.testnet,
            'job"one\\', address, template, 'first-owner');
        const second = new MiningJob(config('other'), bitcoinjs.networks.testnet,
            'job-two', otherAddress, template, 'second-owner');
        const firstNotification = first.response(template, true);
        const firstParams = JSON.parse(firstNotification).params;
        const secondParams = JSON.parse(second.response(template, false)).params;
        expect(firstParams[0]).toBe('job"one\\');
        expect(secondParams[0]).toBe('job-two');
        expect(firstParams[1]).toBe(secondParams[1]);
        expect(firstParams[3]).not.toBe(secondParams[3]);
        expect(firstParams[8]).toBe(true);
        expect(secondParams[8]).toBe(false);
        const firstHeader = first.buildHeader(template, 0, 1, nonce1, nonce2, template.block.timestamp);
        const originalHeader = Buffer.from(firstHeader);
        const secondHeader = second.buildHeader(template, 0, 2, nonce1, nonce2, template.block.timestamp);
        expect(firstHeader).toEqual(originalHeader);
        expect(secondHeader.subarray(36, 68)).not.toEqual(firstHeader.subarray(36, 68));
        expect(first.response(template, true)).toBe(firstNotification);
    });

    it.each(Array.from({ length: 8 }, (_, index) => index + 1))(
        'accepts both hex cases and rejects malformed extranonces at a configured width of %i bytes', width => {
            const job = new MiningJob(config(), bitcoinjs.networks.testnet, '1', address, template,
                'owner', 1, 0, width, width);
            const lower = 'a5'.repeat(width);
            const upper = lower.toUpperCase();
            const timestamp = template.block.timestamp;
            expect(job.buildHeader(template, 0, 1, upper, lower, timestamp))
                .toEqual(job.buildHeader(template, 0, 1, lower, upper, timestamp));
            for (const invalid of ['', lower.slice(1), `${lower}00`, `g${lower.slice(1)}`, `${lower}\n`,
                `${lower.slice(0, -1)}\n`, `${lower.slice(0, -1)}\r`]) {
                expect(() => job.buildHeader(template, 0, 1, invalid, lower, timestamp))
                    .toThrow('Extranonce length does not match');
                expect(() => job.buildHeader(template, 0, 1, lower, invalid, timestamp))
                    .toThrow('Extranonce length does not match');
                expect(() => job.buildBlock(template, Buffer.alloc(80), invalid, lower))
                    .toThrow('Extranonce length does not match');
                expect(() => job.buildBlock(template, Buffer.alloc(80), lower, invalid))
                    .toThrow('Extranonce length does not match');
            }
        });

    it('replaces only negotiated version bits instead of XORing the template', () => {
        template.block.version = 0x20006000;
        const job = new MiningJob(config(), bitcoinjs.networks.testnet, '1', address, template, 'owner', 1, 0x1fffe000);
        expect(job.buildHeader(template, 0x2000, 0, nonce1, nonce2, template.block.timestamp).readUInt32LE(0)).toBe(0x20002000);
    });

    it('excludes required version bits from BIP310 rolling while retaining them in every header', () => {
        template.block.version = 0x20006000;
        template.blockData.versionRequired = 0x2000;
        const rolling = new MiningJob(config(), bitcoinjs.networks.testnet, 'rolling', address, template,
            'owner', 1, 0x1fffe000);
        expect(rolling.versionRollingMask).toBe(0x1fffc000);
        expect(rolling.buildHeader(template, 0, 0, nonce1, nonce2, template.block.timestamp).readUInt32LE(0))
            .toBe(0x20002000);
        expect(rolling.buildHeader(template, 0x4000, 0, nonce1, nonce2, template.block.timestamp).readUInt32LE(0))
            .toBe(0x20006000);
        const ordinary = new MiningJob(config(), bitcoinjs.networks.testnet, 'ordinary', address, template);
        expect(ordinary.buildHeader(template, 0, 0, nonce1, nonce2, template.block.timestamp).readUInt32LE(0))
            .toBe(0x20006000);
    });

    it('drops an identifier exceeding the consensus script size and keeps height + twelve nonce bytes', () => {
        const warning = jest.spyOn(console, 'warn').mockImplementation();
        const job = new MiningJob(config('x'.repeat(100)), bitcoinjs.networks.testnet, '1', address, template);
        const { block } = candidate(job);
        expect(block.transactions[0].ins[0].script.length).toBe(16);
        expect(warning).toHaveBeenCalledWith('Pool identifier is too long, removing the pool identifier');
        warning.mockRestore();
    });

    it('checks block weight after coinbase substitution and fails closed if the minimal coinbase cannot fit', () => {
        template.blockData.nonCoinbaseWeight = 4000000;
        const warning = jest.spyOn(console, 'warn').mockImplementation();
        expect(() => new MiningJob(config(), bitcoinjs.networks.testnet, '1', address, template)).toThrow('insufficient space');
        warning.mockRestore();
    });

    it('does not mutate shared clearJobs when a single connection changes difficulty', () => {
        template.blockData.clearJobs = false;
        const job = new MiningJob(config(), bitcoinjs.networks.testnet, '1', address, template);
        expect(JSON.parse(job.response(template, true)).params[8]).toBe(true);
        expect(template.blockData.clearJobs).toBe(false);
    });

    it.each([[1, 1], [8, 8]])('uses configured extranonce byte lengths %i/%i in the coinbase', (extraNonce1Bytes, extraNonce2Bytes) => {
        const extraNonce1 = 'ab'.repeat(extraNonce1Bytes);
        const extraNonce2 = 'cd'.repeat(extraNonce2Bytes);
        const job = new MiningJob(config(), bitcoinjs.networks.testnet, '1', address, template,
            'owner', 1, 0, extraNonce1Bytes, extraNonce2Bytes);
        const header = job.buildHeader(template, 0, 1, extraNonce1, extraNonce2, template.block.timestamp);
        const block = job.buildBlock(template, header, extraNonce1, extraNonce2);
        expect(block.transactions[0].ins[0].script.subarray(-extraNonce1Bytes - extraNonce2Bytes))
            .toEqual(Buffer.from(extraNonce1 + extraNonce2, 'hex'));
        const params = JSON.parse(job.response(template)).params;
        const advertised = bitcoinjs.Transaction.fromHex(params[2] + extraNonce1 + extraNonce2 + params[3]);
        expect(advertised.getHash()).toEqual(block.transactions[0].getHash());
    });

    it.each([
        ...Array.from({ length: 16 }, (_, index) => [index + 1, (0x51 + index).toString(16)] as const),
        [17, '0111'], [127, '017f'], [128, '028000'], [255, '02ff00'], [256, '020001'],
    ])('uses the consensus BIP34 height prefix at height %i (%s)', (height: number, prefixHex: string) => {
        template.blockData.height = height;
        const extraNonce1 = '80';
        const extraNonce2 = 'ff';
        const job = new MiningJob(config('bip34'), bitcoinjs.networks.testnet, '1', address, template,
            'owner', 1, 0, 1, 1);
        const header = job.buildHeader(template, 0, 1, extraNonce1, extraNonce2, template.block.timestamp);
        const block = job.buildBlock(template, header, extraNonce1, extraNonce2);
        expect(block.transactions[0].ins[0].script).toEqual(Buffer.concat([
            Buffer.from(prefixHex, 'hex'), Buffer.from('bip34'), Buffer.from('80ff', 'hex'),
        ]));
        const params = JSON.parse(job.response(template)).params;
        const advertised = bitcoinjs.Transaction.fromHex(params[2] + extraNonce1 + extraNonce2 + params[3]);
        expect(advertised.getHash()).toEqual(block.transactions[0].getHash());
        expect(bitcoinjs.Block.calculateMerkleRoot(block.transactions)).toEqual(header.subarray(36, 68));
    });

    it.each(extranonceMatrix)('preserves the full coinbase and header for $extraNonce1Bytes/$extraNonce2Bytes bytes ($mode)',
        ({ extraNonce1Bytes, extraNonce2Bytes, mode }) => {
            const identifier = 'width-matrix';
            const extraNonce1 = ['81', '00f1', '80a501', '00f180a5'][extraNonce1Bytes - 1];
            const highBytes = 'f180a5007fff0181';
            const extraNonce2 = mode === 'version-rolling' || extraNonce2Bytes === 1 ?
                highBytes.slice(0, extraNonce2Bytes * 2) : `00${highBytes.slice(0, (extraNonce2Bytes - 1) * 2)}`;
            const mask = mode === 'version-rolling' ? 0x1fffe000 : 0;
            const versionBits = mode === 'version-rolling' ? 0x00002000 : 0;
            const nonce = 0xfedcba98;
            template.block.version = 0x20006003;
            const originalBlock = template.block.toHex();
            const originalMetadata = { ...template.blockData };
            const originalBranches = [...template.merkle_branch];
            const job = new MiningJob(config(identifier), bitcoinjs.networks.testnet, 'a', address, template,
                'owner', 1, mask, extraNonce1Bytes, extraNonce2Bytes);
            const notification = job.response(template);
            const params = JSON.parse(notification).params;
            const advertisedBytes = Buffer.from(params[2] + extraNonce1 + extraNonce2 + params[3], 'hex');
            const advertised = bitcoinjs.Transaction.fromBuffer(advertisedBytes);
            const header = job.buildHeader(template, versionBits, nonce, extraNonce1, extraNonce2, template.block.timestamp);
            const block = job.buildBlock(template, header, extraNonce1, extraNonce2);
            const coinbase = block.transactions[0];
            const nonWitness = coinbase.clone();
            nonWitness.ins[0].witness = [];

            expect(Buffer.from(extraNonce1, 'hex')).toHaveLength(extraNonce1Bytes);
            expect(Buffer.from(extraNonce2, 'hex')).toHaveLength(extraNonce2Bytes);
            expect(BigInt(`0x${extraNonce2}`)).toBeGreaterThan(0n);
            if (extraNonce2Bytes === 8) {
                expect(BigInt(`0x${extraNonce2}`)).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER));
            }
            const height = bitcoinjs.script.number.encode(template.blockData.height);
            const expectedScript = Buffer.concat([Buffer.from([height.length]), height,
                Buffer.from(identifier), Buffer.from(extraNonce1 + extraNonce2, 'hex')]);
            expect(coinbase.ins[0].script).toEqual(expectedScript);
            expect(coinbase.ins[0].script).toHaveLength(1 + height.length + Buffer.byteLength(identifier) +
                extraNonce1Bytes + extraNonce2Bytes);
            expect(coinbase.ins[0].script.length).toBeLessThanOrEqual(100);
            expect(advertisedBytes).toEqual(nonWitness.toBuffer());
            expect(advertised.getHash()).toEqual(coinbase.getHash());

            // Reconstruct the miner's header using only advertised fields and the submitted bytes.
            let root = bitcoinjs.crypto.hash256(advertisedBytes);
            for (const branch of params[4]) {
                root = bitcoinjs.crypto.hash256(Buffer.concat([root, Buffer.from(branch, 'hex')]));
            }
            const minerHeader = Buffer.alloc(80);
            const expectedVersion = mode === 'version-rolling' ? 0x20002003 : 0x20006003;
            minerHeader.writeUInt32LE(expectedVersion, 0);
            Buffer.from(params[1], 'hex').swap32().copy(minerHeader, 4);
            minerHeader.set(root, 36);
            minerHeader.writeUInt32LE(parseInt(params[7], 16), 68);
            minerHeader.writeUInt32LE(parseInt(params[6], 16), 72);
            minerHeader.writeUInt32LE(nonce, 76);
            expect(header).toEqual(minerHeader);
            expect(header.readUInt32LE(0)).toBe(expectedVersion);
            expect(block.toBuffer(true)).toEqual(header);
            expect(bitcoinjs.Block.calculateMerkleRoot(block.transactions)).toEqual(header.subarray(36, 68));
            expect(coinbase.ins[0].witness).toEqual([Buffer.alloc(32)]);
            expect(bitcoinjs.Block.calculateMerkleRoot(block.transactions, true)).toEqual(template.block.witnessCommit);
            expect(Buffer.from(coinbase.outs[1].script).toString('hex')).toBe(`6a24aa21a9ed${Buffer.from(template.block.witnessCommit).toString('hex')}`);
            expect(bitcoinjs.Block.fromHex(block.toHex()).toBuffer(true)).toEqual(header);

            const assembled = block.toHex();
            const anotherNonce2 = Buffer.from(extraNonce2, 'hex');
            anotherNonce2[anotherNonce2.length - 1] ^= 0xff;
            const anotherHeader = job.buildHeader(template, versionBits, nonce - 1, extraNonce1,
                anotherNonce2.toString('hex'), template.block.timestamp);
            job.buildBlock(template, anotherHeader, extraNonce1, anotherNonce2.toString('hex'));
            expect(block.toHex()).toBe(assembled);
            expect(job.response(template)).toBe(notification);
            expect(template.block.toHex()).toBe(originalBlock);
            expect(template.blockData).toEqual(originalMetadata);
            expect(template.merkle_branch).toEqual(originalBranches);
        });

    it('rejects extranonce values whose byte lengths do not match the job', () => {
        const job = new MiningJob(config(), bitcoinjs.networks.testnet, '1', address, template,
            'owner', 1, 0, 1, 1);
        expect(() => job.buildHeader(template, 0, 1, nonce1, nonce2, template.block.timestamp))
            .toThrow('Extranonce length does not match');
    });

    it.each(['p2pkh', 'p2sh', 'p2wpkh', 'p2tr'])('preserves a mainnet %s payout at production height and subsidy', type => {
        bitcoinjs.initEccLib(require('tiny-secp256k1'));
        const ecc = require('tiny-secp256k1');
        const pubkey = Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 7)));
        const payment = type === 'p2tr' ? bitcoinjs.payments.p2tr({ internalPubkey: pubkey.subarray(1) }) :
            type === 'p2sh' ? bitcoinjs.payments.p2sh({ redeem: bitcoinjs.payments.p2wpkh({ pubkey }) }) :
            type === 'p2pkh' ? bitcoinjs.payments.p2pkh({ pubkey }) : bitcoinjs.payments.p2wpkh({ pubkey });
        const production = { ...template, blockData: { ...template.blockData, height: 1000000, coinbasevalue: 312503300 } };
        const job = new MiningJob(config(), bitcoinjs.networks.bitcoin, 'mainnet', payment.address, production,
            'miner', 16384, 0x1fffe000, 4, 8);
        const header = job.buildHeader(production, 0x2000, 1, '00ff01a5', '80ff01a55a7fe1cd', production.block.timestamp);
        const block = job.buildBlock(production, header, '00ff01a5', '80ff01a55a7fe1cd');
        expect(block.transactions[0].outs[0]).toEqual({ script: payment.output, value: 312503300n });
        expect(Buffer.from(block.transactions[0].ins[0].script.subarray(0, 4)).toString('hex')).toBe('0340420f');
        expect(block.checkTxRoots()).toBe(true);
    });
});
