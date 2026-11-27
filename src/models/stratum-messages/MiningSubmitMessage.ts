import { Expose, Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString, Matches, MaxLength } from 'class-validator';

import { eRequestMethod } from '../enums/eRequestMethod';
import { StratumBaseMessage } from './StratumBaseMessage';



export class MiningSubmitMessage extends StratumBaseMessage {

    @IsArray()
    @ArrayMinSize(5)
    @ArrayMaxSize(6)
    public params: string[];

    @Expose()
    @IsString()
    @Transform(({ obj }) => {
        return obj.params?.[0];
    })
    @MaxLength(192)
    public userId: string;
    @Expose()
    @IsString()
    @Transform(({ obj }) => {
        return obj.params?.[1];
    })
    @Matches(/^[0-9a-f]{1,16}$/i)
    public jobId: string;
    @Expose()
    @IsString()
    @Transform(({ obj }) => {
        return obj.params?.[2];
    })
    @Matches(/^[0-9a-f]{2,16}$/i)
    public extraNonce2: string;
    @Expose()
    @IsString()
    @Transform(({ obj }) => {
        return obj.params?.[3];
    })
    @Matches(/^[0-9a-f]{8}$/i)
    public ntime: string;
    @Expose()
    @IsString()
    @Transform(({ obj }) => {
        return obj.params?.[4];
    })
    @Matches(/^[0-9a-f]{8}$/i)
    public nonce: string

    @Expose()
    @IsString()
    @Transform(({ obj }) => {
        return obj.params?.[5] == null ? '00000000' : obj.params?.[5];
    })
    @Matches(/^[0-9a-f]{8}$/i)
    public versionMask?: string | null;

    constructor() {
        super();
        this.method = eRequestMethod.SUBMIT;
    }


    public response() {
        return {
            id: this.id,
            error: null,
            result: true
        };
    }

    public hash(): string{
        return [this.jobId, this.extraNonce2, this.ntime, this.nonce, this.versionMask].join(':').toLowerCase();
    }






}
