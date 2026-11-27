import '../scripts/load-config.cjs';
import { API_PREFIX, DEFAULT_API_PORT, DEFAULT_STRATUM_PORT } from '@solo-pool/shared';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import * as bitcoinjs from 'bitcoinjs-lib';
import { useContainer } from 'class-validator';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import * as ecc from 'tiny-secp256k1';

import { AppModule } from './app.module';
import { registerDashboard } from './http-ui';
import { registerP2pManagement } from './http-p2p-management';
import { BitcoinP2pPeerManagerService } from './services/bitcoin-p2p-peer-manager.service';
import { configurePoolLogging, PoolLogger } from './utils/pool-logger';

async function bootstrap() {
  configurePoolLogging();
  // Load before validating ports or creating the database / network services.
  const apiPort = Number(process.env.API_PORT ?? DEFAULT_API_PORT);
  const stratumPort = Number(process.env.STRATUM_PORT ?? DEFAULT_STRATUM_PORT);
  for (const [name, port] of [['API_PORT', apiPort], ['STRATUM_PORT', stratumPort]] as const) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${name} must be an integer between 1 and 65535`);
    }
  }
  const configuredNetwork = (process.env.NETWORK || 'mainnet').trim().toLowerCase();
  const network = configuredNetwork === 'bitcoin' ? 'mainnet' : configuredNetwork;
  if (!['mainnet', 'testnet', 'regtest'].includes(network)) {
    throw new Error('NETWORK must be mainnet, testnet or regtest');
  }
  process.env.NETWORK = network;
  for (const name of ['BITCOIN_RPC_PORT', 'BITCOIN_RPC_TIMEOUT', 'BITCOIN_LONGPOLL_TIMEOUT_MS', 'STRATUM_MAX_CONNECTIONS']) {
    const value = process.env[name];
    if (value && (!Number.isInteger(Number(value)) || Number(value) <= 0)) {
      throw new Error(`${name} must be a positive integer`);
    }
  }
  for (const name of ['EXTRANONCE1_BYTES', 'EXTRANONCE2_BYTES']) {
    const value = Number(process.env[name] ?? (name === 'EXTRANONCE1_BYTES' ? 8 : 4));
    if (!Number.isInteger(value) || value < 1 || value > 8) {
      throw new Error(`${name} must be an integer between 1 and 8`);
    }
  }
  for (const name of ['DIFFICULTY_DEFAULT', 'DIFFICULTY_MIN', 'DIFFICULTY_MAX', 'DIFFICULTY_TARGET_SHARES_PER_MINUTE']) {
    const raw = process.env[name];
    if (raw !== undefined && (!Number.isFinite(Number(raw)) || Number(raw) <= 0)) {
      throw new Error(`${name} must be a finite positive number`);
    }
  }
  process.env.API_PORT = String(apiPort);
  process.env.STRATUM_PORT = String(stratumPort);
  const databasePath = process.env.DATABASE_PATH || './DB/solo-pool.sqlite';
  process.env.DATABASE_PATH = isAbsolute(databasePath) ? databasePath : resolve(process.cwd(), databasePath);
  mkdirSync(dirname(process.env.DATABASE_PATH), { recursive: true });
  bitcoinjs.initEccLib(ecc);

  const app = await NestFactory.create<NestFastifyApplication>(AppModule,
    new FastifyAdapter({ routerOptions: { caseSensitive: false } }));
  app.setGlobalPrefix(API_PREFIX)
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      //forbidNonWhitelisted: true,
      //forbidUnknownValues: true
    }),
  );

  app.enableShutdownHooks();
  if (process.env.CORS_ORIGIN) {
    app.enableCors({ origin: process.env.CORS_ORIGIN.split(',').map(origin => origin.trim()) });
  }
  useContainer(app.select(AppModule), { fallbackOnErrors: true });

  registerP2pManagement(app.getHttpAdapter().getInstance(),
    app.get(BitcoinP2pPeerManagerService), app.get(ConfigService));
  await registerDashboard(app.getHttpAdapter().getInstance());
  await app.listen(apiPort, process.env.API_HOST || '127.0.0.1');
  new PoolLogger('app').info('http_listening', { address: await app.getUrl(), network });

}

bootstrap().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
