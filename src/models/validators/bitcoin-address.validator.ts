import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isBitcoinAddress } from '@solo-pool/shared';
import { registerDecorator, type ValidationOptions, ValidatorConstraint, type ValidatorConstraintInterface } from 'class-validator';


@ValidatorConstraint({ name: 'bitcoinAddress', async: false })
@Injectable()
export class BitcoinAddressValidator implements ValidatorConstraintInterface {

    constructor(
        private configService: ConfigService
    ) { }

    validate(value: string): boolean {
        return isBitcoinAddress(value, this.configService.get('NETWORK'));
    }

    defaultMessage(): string {
        return 'Must be a bitcoin address';
    }
}

export function IsBitcoinAddress(validationOptions?: ValidationOptions) {
    return (object: object, propertyName: string) => {
        registerDecorator({
            name: 'isBitcoinAddress',
            target: object.constructor,
            propertyName: propertyName,
            constraints: [],
            options: validationOptions,
            validator: BitcoinAddressValidator,
        });
    };
}
