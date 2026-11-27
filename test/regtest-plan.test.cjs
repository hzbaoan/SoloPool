const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { EXTRANONCE_MATRIX_WIDTHS, enumerateExtranonceCases, extranonce2Pattern, parseOptions, regtestSubsidySatoshis } = require('../scripts/regtest.cjs');

test('the fixed 1/4/8-byte cross product contains nine widths once per submission mode', () => {
  assert.deepEqual(EXTRANONCE_MATRIX_WIDTHS, [1, 4, 8]);
  assert(Object.isFrozen(EXTRANONCE_MATRIX_WIDTHS));
  const cases = enumerateExtranonceCases();
  assert.equal(cases.length, 18);
  assert.equal(new Set(cases.map(item => item.caseId)).size, 18);
  assert.equal(new Set(cases.map(item => `${item.extranonce1Bytes}/${item.extranonce2Bytes}`)).size, 9);
  for (const ex1 of [1, 4, 8]) {
    for (const ex2 of [1, 4, 8]) {
      for (const rolling of [false, true]) {
        const match = cases.filter(item => item.extranonce1Bytes === ex1 && item.extranonce2Bytes === ex2 && item.versionRolling === rolling);
        assert.equal(match.length, 1);
        assert.equal(match[0].mode, rolling ? 'bip310' : 'standard');
        assert.equal(match[0].caseId, `ex1-${ex1}-ex2-${ex2}-${match[0].mode}`);
        assert.equal(match[0].extranonce2Hex, extranonce2Pattern(ex2, rolling));
        assert.equal(match[0].extranonce2Hex.length, ex2 * 2);
      }
    }
  }
  for (const max of [undefined, 0, 4, 8, 9, NaN, 1.5, '8']) {
    assert.throws(() => enumerateExtranonceCases(max), /fixed 1\/4\/8-byte width set/);
  }
});

test('the 18-case height plan retains ScriptNum and subsidy boundaries without counting fill blocks', () => {
  const cases = enumerateExtranonceCases();
  assert.deepEqual(cases.map(item => item.height), [
    ...Array.from({ length: 15 }, (_, index) => 102 + index), 128, 149, 150,
  ]);
  assert.equal(new Set(cases.map(item => item.height)).size, 18);
  assert.equal(cases.find(item => item.height === 128).mode, 'bip310');
  assert.equal(cases.find(item => item.height === 149).mode, 'standard');
  assert.equal(cases.find(item => item.height === 150).mode, 'bip310');
  assert.equal(cases.at(-1).height, 150);
  assert.equal(cases.reduce((fill, item, index) => fill + item.height - (index ? cases[index - 1].height : 101) - 1, 0), 31);
  assert.equal(cases.length + 16, 34, 'Final-chain checks cover matrix and low-height Stratum blocks');
});

test('both matrix CLI flags select the same fixed matrix and default to artifacts output', () => {
  const standard = parseOptions(['--extranonce-matrix']);
  const full = parseOptions(['--extranonce-full']);
  assert.deepEqual(full, standard);
  assert.equal(full.extranonceMatrix, true);
  assert(!Object.hasOwn(full, 'extranonceFull'));
  assert.equal(full.output, path.resolve(__dirname, '../artifacts/extranonce-matrix.json'));
  assert.equal(parseOptions([]).extranonceMatrix, false);
  assert.equal(parseOptions([]).output, null);
  assert.equal(parseOptions(['--help']).help, true);
  assert.equal(parseOptions(['--extranonce-full', '--output', 'artifacts/custom.json']).output,
    path.resolve(__dirname, '../artifacts/custom.json'));
  assert.equal(parseOptions(['--extranonce-matrix', '--output', 'artifacts/custom.json']).output,
    path.resolve(__dirname, '../artifacts/custom.json'));
  assert.throws(() => parseOptions(['--output', 'result.json']));
  assert.throws(() => parseOptions(['--extranonce-full', '--output']));
  assert.throws(() => parseOptions(['--extranonce-matrix', '--output', '--help']));
  assert.throws(() => parseOptions(['--unknown']));
});

test('matrix nonce patterns and subsidy arithmetic retain unsafe-integer bytes and both halving sides', () => {
  for (const rolling of [false, true]) assert(BigInt('0x' + extranonce2Pattern(8, rolling)) > BigInt(Number.MAX_SAFE_INTEGER));
  assert(extranonce2Pattern(8, false).startsWith('00'));
  assert(extranonce2Pattern(8, true).startsWith('80'));
  assert.equal(regtestSubsidySatoshis(149), 5000000000);
  assert.equal(regtestSubsidySatoshis(150), 2500000000);
  assert.equal(regtestSubsidySatoshis(229), 2500000000);
  assert.equal(regtestSubsidySatoshis(600), 312500000);
  assert.equal(regtestSubsidySatoshis(150 * 64), 0);
});
