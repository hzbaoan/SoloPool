import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

import { TrackedEntity } from '../utils/TrackedEntity.entity';

@Entity()
export class BlocksEntity extends TrackedEntity {

    @PrimaryGeneratedColumn()
    id: number;

    @Column()
    height: number;

    @Column({ length: 62, type: 'varchar' })
    minerAddress: string;

    @Column()
    worker: string;

    @Column({ length: 16, type: 'varchar' })
    sessionId: string;

    @Column()
    blockData: string;

    @Column({ nullable: true })
    hash: string;

    @Column({ default: 0 })
    confirmations: number;

    @Column({ default: 'accepted' })
    status: string;

    @Column({ type: 'integer', nullable: true })
    rewardSatoshis: number;

}
