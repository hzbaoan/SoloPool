const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isBitcoinAddress, clientPath, utcTimestamp } = require('../dist');

test('the latest validator cannot widen payouts to unrecognized witness types', () => {
  const futureWitness = 'bc1zqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsv0qvtj';
  assert.equal(isBitcoinAddress(futureWitness, 'mainnet'), false);
});

test('payout validation rejects whitespace and oversized work before expensive decoding', () => {
  const address = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
  for (const value of [' ' + address, address + '\t', '1'.repeat(8192)]) assert.equal(isBitcoinAddress(value, 'mainnet'), false);
});

test('address validation rejects a payout address from the wrong network', () => {
  const mainnet = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
  const testnet = 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn';
  assert.equal(isBitcoinAddress(mainnet, 'mainnet'), true);
  assert.equal(isBitcoinAddress(mainnet, 'regtest'), false);
  assert.equal(isBitcoinAddress(testnet, 'testnet'), true);
  assert.equal(isBitcoinAddress(testnet, 'regtest'), true);
  assert.equal(isBitcoinAddress(testnet, 'mainnet'), false);
  for (const value of [null, undefined, '', {}, 123, 'not-an-address']) {
    assert.equal(isBitcoinAddress(value), false);
  }
});

test('regtest shares Base58 with testnet while preserving distinct SegWit prefixes', () => {
  const bitcoin = require('bitcoinjs-lib');
  const hash = Buffer.alloc(20, 7);
  for (const payment of [bitcoin.payments.p2pkh, bitcoin.payments.p2sh]) {
    const address = payment({ hash, network: bitcoin.networks.regtest }).address;
    assert.equal(isBitcoinAddress(address, 'regtest'), true);
    assert.equal(isBitcoinAddress(address, 'mainnet'), false);
  }
  const regtest = bitcoin.payments.p2wpkh({ hash, network: bitcoin.networks.regtest }).address;
  const testnet = bitcoin.payments.p2wpkh({ hash, network: bitcoin.networks.testnet }).address;
  assert.equal(isBitcoinAddress(regtest, 'regtest'), true);
  assert.equal(isBitcoinAddress(testnet, 'regtest'), false);
  assert.equal(isBitcoinAddress(regtest, 'testnet'), false);
});

test('miner-chosen identifiers cannot add a URL path, query or fragment', () => {
  const url = new URL(clientPath('bc1qtest', 'rack/a?admin=true', 'session/#'), 'https://pool.example');
  assert.equal(url.pathname, '/api/client/bc1qtest/rack%2Fa%3Fadmin%3Dtrue/session%2F%23');
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
});

test('SQLite, ISO offsets and Date timestamps share one explicit UTC representation', () => {
  const expected = '2026-11-26T08:44:51.000Z';
  for (const value of ['2026-11-26 08:44:51', '2026-11-26 08:44:51.000', '2026-11-26T08:44:51',
    expected, '2026-11-26T16:44:51+08:00', new Date(expected), Date.parse(expected)]) {
    assert.equal(utcTimestamp(value), expected);
  }
  for (const value of [null, undefined, '', 'not-a-date', new Date(NaN)]) assert.equal(utcTimestamp(value), null);
});
