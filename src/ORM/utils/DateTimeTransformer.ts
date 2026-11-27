import type { ValueTransformer } from 'typeorm';
import { utcTimestamp } from '@solo-pool/shared';

export class DateTimeTransformer implements ValueTransformer {
    to(value: Date | string | null | undefined): Date | null | undefined {
        if (value === null) return null;
        if (value === undefined) return undefined;
        const timestamp = utcTimestamp(value);
        if (!timestamp) throw new Error('Invalid UTC database timestamp');
        // Leave UTC serialization to the SQLite driver; never round-trip through a locale.
        return new Date(timestamp);
    }

    from(value: Date | string | null | undefined): Date | null | undefined {
        return this.to(value);
    }
}
