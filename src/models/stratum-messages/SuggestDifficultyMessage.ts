import { Expose, Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsNumber, IsPositive, Max } from 'class-validator';

import { eRequestMethod } from '../enums/eRequestMethod';
import { eResponseMethod } from '../enums/eResponseMethod';
import { StratumBaseMessage } from './StratumBaseMessage';

export class SuggestDifficulty extends StratumBaseMessage {
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(1)
    @IsNumber({}, { each: true })
    params: string | number[];



    @Expose()
    @IsNumber()
    @Transform(({ obj }) => {
        return Number(obj.params?.[0]);
    })
    @IsPositive()
    @Max(1e18)
    public suggestedDifficulty: number;

    constructor() {
        super();
        this.method = eRequestMethod.SUGGEST_DIFFICULTY;

    }



    public response(difficulty: number) {
        return {
            id: null,
            method: eResponseMethod.SET_DIFFICULTY,
            params: [difficulty]
        }
    }
}

