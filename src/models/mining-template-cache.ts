import type { IJobTemplate } from '../services/stratum-v1-jobs.service';

interface BranchCache {
    source: readonly string[];
    branches: readonly Buffer[];
}

interface NotifyFields {
    previousHash: string;
    version: string;
    bits: string;
    timestamp: string;
}

interface NotifyCache extends NotifyFields {
    previousHashBytes: Buffer;
    sourceVersion: number;
    sourceBits: number;
    sourceTimestamp: number;
}

const branchCaches = new WeakMap<IJobTemplate, BranchCache>();
const notifyCaches = new WeakMap<IJobTemplate, NotifyCache>();
const EMPTY_BRANCHES: readonly string[] = [];

/** Shared buffers are read-only; a changed template gets a new branch snapshot. */
export function getMiningTemplateBranches(template: IJobTemplate): readonly Buffer[] {
    const source = template.merkle_branch || EMPTY_BRANCHES;
    const cached = branchCaches.get(template);
    if (cached && sameBranches(cached.source, source)) return cached.branches;
    const branches = source.map(hex => Buffer.from(hex, 'hex'));
    branchCaches.set(template, { source: source.slice(), branches });
    return branches;
}

/** Check values, including Buffer contents, so in-place template edits cannot stale the cache. */
export function getMiningTemplateNotifyFields(template: IJobTemplate): Readonly<NotifyFields> {
    const block = template.block;
    const cached = notifyCaches.get(template);
    if (cached && cached.sourceVersion === block.version && cached.sourceBits === block.bits &&
        cached.sourceTimestamp === block.timestamp && cached.previousHashBytes.equals(block.prevHash)) {
        return cached;
    }
    const fields: NotifyCache = {
        previousHashBytes: Buffer.from(block.prevHash),
        sourceVersion: block.version,
        sourceBits: block.bits,
        sourceTimestamp: block.timestamp,
        previousHash: Buffer.from(block.prevHash).swap32().toString('hex'),
        version: (block.version >>> 0).toString(16).padStart(8, '0'),
        bits: block.bits.toString(16).padStart(8, '0'),
        timestamp: block.timestamp.toString(16).padStart(8, '0'),
    };
    notifyCaches.set(template, fields);
    return fields;
}

function sameBranches(first: readonly string[], second: readonly string[]): boolean {
    if (first.length !== second.length) return false;
    for (let index = 0; index < first.length; index++) {
        if (first[index] !== second[index]) return false;
    }
    return true;
}
