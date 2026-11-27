"""Golden-byte and rejection checks for the independent stdlib miner oracle."""
import hashlib
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('independent_miner', Path(__file__).resolve().parents[1] / 'scripts' / 'live-regtest.py')
miner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(miner)


def sha256d(data):
    return hashlib.sha256(hashlib.sha256(data).digest()).digest()


def transaction(witness=False):
    # One null coinbase input; minimal height 128 followed by a nonce byte.
    version = bytes.fromhex('02000000')
    body = (b'\x01' + bytes(32) + bytes.fromhex('ffffffff040280007fffffffff') +
            b'\x01' + (312503300).to_bytes(8, 'little') + bytes.fromhex('0151'))
    locktime = bytes(4)
    stripped = version + body + locktime
    raw = version + (b'\x00\x01' if witness else b'') + body
    if witness:
        raw += b'\x01\x20' + bytes(32)
    return raw + locktime, stripped


class IndependentMinerEncodingTests(unittest.TestCase):
    def test_compact_size_golden_boundaries(self):
        for encoded, value in [('fc', 252), ('fdfd00', 253), ('fdffff', 65535),
                               ('fe00000100', 65536), ('feffffffff', 4294967295),
                               ('ff0000000001000000', 4294967296)]:
            with self.subTest(encoded=encoded):
                reader = miner.Reader(bytes.fromhex(encoded))
                self.assertEqual(reader.compact_size(), value)
                self.assertEqual(reader.offset, len(reader.data))

    def test_compact_size_nonminimal_and_truncated_rejected(self):
        for encoded in ['', 'fd', 'fd01', 'fdfc00', 'feffff0000', 'ffffffffff00000000']:
            with self.subTest(encoded=encoded), self.assertRaises(AssertionError):
                miner.Reader(bytes.fromhex(encoded)).compact_size()

    def test_bip34_minimal_height_and_sign_extension(self):
        for height in range(1, 17):
            self.assertEqual(miner.bip34_height(bytes([0x50 + height, 0xff])), height)
        for encoded, height in [('0111', 17), ('017f', 127), ('028000', 128),
                                ('02ff00', 255), ('020001', 256), ('02ff7f', 32767),
                                ('03008000', 32768), ('0400008000', 8388608)]:
            self.assertEqual(miner.bip34_height(bytes.fromhex(encoded)), height)

    def test_bip34_negative_nonminimal_and_truncated_rejected(self):
        for encoded in ['', '00', '0100', '0101', '0110', '0180', '020100', '0280']:
            with self.subTest(encoded=encoded), self.assertRaises(AssertionError):
                miner.bip34_height(bytes.fromhex(encoded))

    def test_raw_nonwitness_and_witness_transactions_strip_and_hash_exact_bytes(self):
        for witness in (False, True):
            with self.subTest(witness=witness):
                raw, stripped = transaction(witness)
                reader = miner.Reader(raw)
                parsed = miner.parse_transaction(reader)
                self.assertEqual(reader.offset, len(raw))
                self.assertEqual(parsed['raw'], raw)
                self.assertEqual(parsed['stripped'], stripped)
                self.assertEqual(parsed['txid'], sha256d(stripped)[::-1].hex())
                self.assertEqual(parsed['wtxid'], sha256d(raw)[::-1].hex())
                self.assertEqual(parsed['outputs'], [{'value': 312503300, 'script': b'\x51'}])
                self.assertEqual(parsed['inputs'][0]['script'], bytes.fromhex('0280007f'))
                self.assertEqual(parsed['inputs'][0]['witness'], [bytes(32)] if witness else [])

    def test_block_framing_merkle_and_witness_flags_reject_mutation(self):
        raw, stripped = transaction(True)
        header = bytes(36) + sha256d(stripped) + bytes(12)
        block = header + b'\x01' + raw
        self.assertEqual(miner.decode_block(block)[0], header)
        for broken in [block[:-1], block + b'\0', bytes(80) + block[80:],
                       header + bytes.fromhex('fd0100') + raw,
                       header + b'\x01' + raw[:5] + b'\x02' + raw[6:]]:
            with self.subTest(broken=broken.hex()), self.assertRaises(AssertionError):
                miner.decode_block(broken)


if __name__ == '__main__':
    unittest.main()
