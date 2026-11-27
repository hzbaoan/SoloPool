import { IsArray, ArrayMinSize, ArrayMaxSize } from 'class-validator';
import { eRequestMethod } from '../enums/eRequestMethod';
import { StratumBaseMessage } from './StratumBaseMessage';

export class ConfigurationMessage extends StratumBaseMessage {
    @IsArray()
    @ArrayMinSize(2)
    @ArrayMaxSize(2)
    params: unknown[];

    constructor() { super(); this.method = eRequestMethod.CONFIGURE; }

    public get negotiatedMask(): number {
        const extensions = this.params?.[0];
        const options = this.params?.[1];
        if (!Array.isArray(extensions) || !extensions.includes('version-rolling') ||
            !options || typeof options !== 'object' || Array.isArray(options)) return 0;
        const requested = options['version-rolling.mask'] ?? 'ffffffff';
        if (typeof requested !== 'string' || !/^[0-9a-f]{8}$/i.test(requested)) return 0;
        return (parseInt(requested, 16) & 0x1fffe000) >>> 0;
    }

    public response(mask = this.negotiatedMask) {
        return { id: this.id, error: null, result: {
            'version-rolling': mask !== 0,
            ...(mask ? { 'version-rolling.mask': mask.toString(16).padStart(8, '0') } : {}),
        } };
    }
}
