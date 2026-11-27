import { Expose, Transform } from 'class-transformer';
import { IsArray, IsString, MaxLength } from 'class-validator';

import { eRequestMethod } from '../enums/eRequestMethod';
import { StratumBaseMessage } from './StratumBaseMessage';

export class SubscriptionMessage extends StratumBaseMessage {


    @IsArray()
    params: string[];

    @Expose()
    @IsString()
    @MaxLength(128)
    @Transform(({ obj }) => {
        return obj?.params?.[0] == null ? 'unknown' : SubscriptionMessage.refineUserAgent(String(obj.params[0]));
    })
    public userAgent: string;

    constructor() {
        super();
        this.method = eRequestMethod.SUBSCRIBE;
    }

    public response(clientId: string, extraNonce2Bytes = 4) {
        if (!Number.isInteger(extraNonce2Bytes) || extraNonce2Bytes < 1 || extraNonce2Bytes > 8) {
            throw new Error('extranonce2 byte length must be from 1 to 8');
        }
        return {
            id: this.id,
            error: null,
            result: [
                [
                    ['mining.notify', clientId]
                ],
                clientId, //Extranonce1 -  Hex-encoded, per-connection unique string which will be used for coinbase serialization later. Keep it safe!
                extraNonce2Bytes // Size in bytes of the miner-generated extranonce2.
            ]
        }


    }

    public static refineUserAgent(userAgent: string): string {
        return userAgent.trim().split(/[\s/]/, 1)[0].slice(0, 128) || 'unknown';
    }
}
