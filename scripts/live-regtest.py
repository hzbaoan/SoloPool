"""Independent stdlib Python Stratum miner and isolated regtest validation.

Run only after npm run build. No mainnet data, existing wallet, or .env is used.
python scripts/live-regtest.py --run-dir artifacts/<new-directory>
Stop by creating <run-dir>/STOP; Core uses RPC stop and owned pool processes exit.
For an automatic six-block check, add --once --api-port 0 --stratum-port 0.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import struct
import subprocess
import time
import traceback
import urllib.error
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal, localcontext

ROOT = Path(__file__).resolve().parents[1]
DIFF_ONE = 0xFFFF << 208


def now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def sha256d(data):
    return hashlib.sha256(hashlib.sha256(data).digest()).digest()


def merkle_root(leaves):
    assert leaves, 'A Merkle tree needs at least one leaf'
    leaves = list(leaves)
    while len(leaves) > 1:
        if len(leaves) % 2:
            leaves.append(leaves[-1])
        leaves = [sha256d(leaves[i] + leaves[i + 1]) for i in range(0, len(leaves), 2)]
    return leaves[0]


class Reader:
    """Small independent Bitcoin transaction decoder; no production library."""
    def __init__(self, data):
        self.data, self.offset = data, 0

    def take(self, count):
        assert 0 <= count <= len(self.data) - self.offset, 'Truncated Bitcoin serialization'
        value = self.data[self.offset:self.offset + count]
        self.offset += count
        return value

    def compact_size(self):
        first = self.take(1)[0]
        if first < 253:
            return first
        count = {253: 2, 254: 4, 255: 8}[first]
        value = int.from_bytes(self.take(count), 'little')
        assert value >= {253: 253, 254: 65536, 255: 4294967296}[first], 'Non-minimal CompactSize'
        return value


def parse_transaction(reader):
    start = reader.offset
    version = reader.take(4)
    witness = reader.data[reader.offset:reader.offset + 1] == b'\0'
    if witness:
        assert reader.take(2) == b'\0\1', 'Unsupported witness serialization flags'
    input_start = reader.offset
    inputs = []
    for _ in range(reader.compact_size()):
        previous = reader.take(36)
        script = reader.take(reader.compact_size())
        sequence = reader.take(4)
        inputs.append({'previous': previous, 'script': script, 'sequence': sequence, 'witness': []})
    assert inputs, 'Transaction has no inputs'
    outputs = []
    for _ in range(reader.compact_size()):
        value = int.from_bytes(reader.take(8), 'little')
        outputs.append({'value': value, 'script': reader.take(reader.compact_size())})
    output_end = reader.offset
    if witness:
        for tx_input in inputs:
            tx_input['witness'] = [reader.take(reader.compact_size()) for _ in range(reader.compact_size())]
        assert any(tx_input['witness'] for tx_input in inputs), 'Superfluous witness serialization'
    locktime = reader.take(4)
    raw = reader.data[start:reader.offset]
    stripped = version + reader.data[input_start:output_end] + locktime
    return {'raw': raw, 'stripped': stripped, 'inputs': inputs, 'outputs': outputs,
            'txid': sha256d(stripped)[::-1].hex(), 'wtxid': sha256d(raw)[::-1].hex(), 'hasWitness': witness}


def decode_block(raw):
    reader = Reader(raw)
    header = reader.take(80)
    transactions = [parse_transaction(reader) for _ in range(reader.compact_size())]
    assert transactions and reader.offset == len(raw), 'Block transaction framing mismatch'
    assert merkle_root([bytes.fromhex(tx['txid'])[::-1] for tx in transactions]) == header[36:68], 'Raw block Merkle mismatch'
    return header, transactions


def bip34_height(script):
    assert script, 'Missing BIP34 height'
    opcode = script[0]
    if 0x51 <= opcode <= 0x60:
        return opcode - 0x50
    assert 1 <= opcode <= 5 and len(script) > opcode, 'Invalid BIP34 prefix'
    encoded = script[1:1 + opcode]
    assert not encoded[-1] & 0x80, 'Negative BIP34 height'
    assert opcode != 1 or encoded[0] > 16, 'Small BIP34 heights must use OP_N'
    if opcode > 1 and encoded[-1] == 0:
        assert encoded[-2] & 0x80, 'Non-minimal BIP34 height'
    return int.from_bytes(encoded, 'little')


def capture_provenance(node):
    # This Node call reads file hashes only. Mining, byte decoding, Merkle trees
    # and witness commitments are all independently implemented above/below.
    script = "process.stdout.write(JSON.stringify(require('./scripts/regtest.cjs').captureProvenance()))"
    return json.loads(subprocess.check_output([node, '-e', script], cwd=ROOT, text=True, timeout=30))


def wait_for(label, check, seconds=45):
    deadline = time.monotonic() + seconds
    last = None
    while time.monotonic() < deadline:
        try:
            result = check()
            if result:
                return result
        except (OSError, RuntimeError, ValueError) as error:
            last = str(error)
        time.sleep(0.1)
    raise TimeoutError(f'{label}: {last}')


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


class Core:
    def __init__(self, port, directory, events):
        self.port, self.directory, self.events = port, directory, events

    def rpc(self, method, params=None, wallet=None):
        cookie = (self.directory / 'regtest' / '.cookie').read_text().strip()
        endpoint = f'http://127.0.0.1:{self.port}/' + (f'wallet/{wallet}' if wallet else '')
        request = urllib.request.Request(endpoint,
            json.dumps({'id': 1, 'method': method, 'params': params or []}).encode(),
            {'Content-Type': 'application/json', 'Authorization': 'Basic ' +
             base64.b64encode(cookie.encode()).decode()})
        try:
            response = urllib.request.urlopen(request, timeout=45)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            receipt = json.load(response)
        if receipt.get('error'):
            raise RuntimeError(f'{method}: {receipt["error"]}')
        if method not in ('getblocktemplate', 'getblockchaininfo', 'getblock', 'getblockhash'):
            self.events('rpc', {'method': method, 'result': receipt['result']})
        return receipt['result']


class Miner:
    def __init__(self, address, worker, rolling, events, port):
        self.worker = address + '.' + worker
        self.address, self.rolling, self.events = address, rolling, events
        self.sock = socket.create_connection(('127.0.0.1', port), timeout=30)
        self.sock.settimeout(1)
        self.buffer, self.messages, self.message_id = b'', [], 10
        self.advertised_difficulty = None
        self.job_difficulties = {}
        if rolling:
            self.send(1, 'mining.configure', [['version-rolling'], {'version-rolling.mask': '1fffe000'}])
            configured = self.wait(lambda m: m.get('id') == 1)
            assert configured['result']['version-rolling'] is True, configured
            self.mask = int(configured['result']['version-rolling.mask'], 16)
        else:
            self.mask = 0
        handshake = json.dumps({'id': 2, 'method': 'mining.subscribe',
                                'params': ['python-independent-regtest/1.0']}).encode() + b'\n'
        self.sock.sendall(b'\n\n' + handshake[:17])
        time.sleep(0.05)
        self.sock.sendall(handshake[17:])
        self.send(3, 'mining.authorize', [self.worker, 'x'])
        subscription = self.wait(lambda m: m.get('id') == 2)
        assert self.wait(lambda m: m.get('id') == 3)['result'] is True
        self.ex1, self.ex2_size = subscription['result'][1:]
        assert len(self.ex1) == 8 and self.ex2_size == 8, subscription
        self.difficulty = self.wait(lambda m: m.get('method') == 'mining.set_difficulty')['params'][0]

    def send(self, request_id, method, params):
        message = {'id': request_id, 'method': method, 'params': params}
        self.events('stratum.send', {'worker': self.worker, **message})
        self.sock.sendall(json.dumps(message).encode() + b'\n')

    def wait(self, predicate, seconds=45):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            for index, message in enumerate(self.messages):
                if predicate(message):
                    return self.messages.pop(index)
            try:
                chunk = self.sock.recv(65536)
                if not chunk:
                    raise ConnectionError('Stratum disconnected')
                self.buffer += chunk
            except socket.timeout:
                continue
            while b'\n' in self.buffer:
                line, self.buffer = self.buffer.split(b'\n', 1)
                if line.strip():
                    message = json.loads(line)
                    if message.get('method') == 'mining.set_difficulty':
                        self.advertised_difficulty = message['params'][0]
                    elif message.get('method') == 'mining.set_version_mask':
                        self.mask = int(message['params'][0], 16)
                    elif message.get('method') == 'mining.notify':
                        # Stratum difficulty takes effect with the next job, not
                        # retroactively on older jobs retained by the server.
                        assert self.advertised_difficulty is not None
                        self.job_difficulties[message['params'][0]] = self.advertised_difficulty
                    self.events('stratum.receive', {'worker': self.worker, **message})
                    self.messages.append(message)
        raise TimeoutError('Stratum response timeout')

    def request(self, method, params):
        self.message_id += 1
        self.send(self.message_id, method, params)
        return self.wait(lambda m: m.get('id') == self.message_id)

    def mine(self, core, index, expected_txids=()):
        parent = core.rpc('getbestblockhash')
        def parent_matches(message):
            if message.get('method') != 'mining.notify':
                return False
            raw = bytes.fromhex(message['params'][1])
            decoded = b''.join(raw[i:i+4][::-1] for i in range(0, 32, 4))[::-1].hex()
            return decoded == parent
        job = self.wait(parent_matches)['params']
        job_difficulty = self.job_difficulties[job[0]]
        ex2 = ((0x80FF01A55A7FE100 + index) if self.rolling else (0x00FF01A55A7FE100 + index)).to_bytes(8, 'big').hex()
        coinbase = bytes.fromhex(job[2] + self.ex1 + ex2 + job[3])
        root = sha256d(coinbase)
        for branch in job[4]:
            root = sha256d(root + bytes.fromhex(branch))
        version = int(job[5], 16)
        version_bits = 0x2000 & self.mask
        if self.rolling:
            version = (version & ~self.mask) | version_bits
        prev = bytes.fromhex(job[1])
        prev = b''.join(prev[i:i+4][::-1] for i in range(0, 32, 4))
        bits = int(job[6], 16)
        network_target = (bits & 0x7FFFFF) << (8 * ((bits >> 24) - 3))
        with localcontext() as context:
            context.prec = 100
            share_target = int(Decimal(DIFF_ONE) / Decimal(str(job_difficulty)))
        target = min(network_target, share_target)
        prefix = struct.pack('<I', version) + prev + root + struct.pack('<II', int(job[7], 16), bits)
        started = time.monotonic()
        for nonce in range(0x100000000):
            if nonce % 65536 == 0 and time.monotonic() - started > 60:
                raise TimeoutError('Assigned Stratum difficulty exceeds the Python demo mining budget')
            header = prefix + struct.pack('<I', nonce)
            digest = sha256d(header)
            if int.from_bytes(digest, 'little') <= target:
                break
        else:
            raise RuntimeError('Python nonce range exhausted')
        elapsed = time.monotonic() - started
        block_hash = digest[::-1].hex()
        params = [self.worker, job[0], ex2, job[7], f'{nonce:08x}']
        if self.rolling:
            params.append(f'{version_bits:08x}')
        response = self.request('mining.submit', params)
        assert response['result'] is True, response
        def active_block():
            candidate = core.rpc('getblock', [block_hash, 2])
            if candidate['confirmations'] > 0 and core.rpc('getblockhash', [candidate['height']]) == block_hash:
                return candidate
            return None
        # A durable Stratum acknowledgement and even a known block can precede
        # Core's active-tip update. Acceptance requires the active-chain check.
        block = wait_for('active-chain Python block ' + block_hash, active_block)
        assert block['confirmations'] > 0 and core.rpc('getblockhash', [block['height']]) == block_hash
        raw_header, raw_transactions = decode_block(bytes.fromhex(core.rpc('getblock', [block_hash, 0])))
        assert raw_header == header
        assert raw_transactions[0]['stripped'] == coinbase, 'Actual coinbase differs from advertised work'
        coinbase_input = raw_transactions[0]['inputs'][0]
        assert 2 <= len(coinbase_input['script']) <= 100
        assert bip34_height(coinbase_input['script']) == block['height']
        assert coinbase_input['script'].endswith(bytes.fromhex(self.ex1 + ex2))
        assert block['version'] == version
        txids = [tx['txid'] for tx in block['tx']]
        assert [tx['txid'] for tx in raw_transactions] == txids, 'Independent transaction IDs differ from Core'
        assert [tx['wtxid'] for tx in raw_transactions] == [tx['hash'] for tx in block['tx']], 'Independent witness IDs differ from Core'
        assert merkle_root([bytes.fromhex(txid)[::-1] for txid in txids])[::-1].hex() == block['merkleroot']
        assert all(txid in txids for txid in expected_txids)
        address_info = core.rpc('getaddressinfo', [self.address], 'live-audit')
        outputs = raw_transactions[0]['outputs']
        paid = sum(out['value'] for out in outputs if out['script'].hex() == address_info['scriptPubKey'])
        subsidy = 5_000_000_000 >> (block['height'] // 150)
        assert paid == subsidy + 3300 * len(expected_txids), (paid, subsidy, expected_txids)
        assert sum(out['value'] for out in outputs) == paid
        witness_verified = False
        if raw_transactions[0]['hasWitness']:
            witness_root = merkle_root([bytes(32)] + [bytes.fromhex(tx['wtxid'])[::-1] for tx in raw_transactions[1:]])
            assert len(coinbase_input['witness']) == 1 and len(coinbase_input['witness'][0]) == 32
            reserved = coinbase_input['witness'][0]
            commitment = b'\x6a\x24\xaa\x21\xa9\xed' + sha256d(witness_root + reserved)
            commitments = [out['script'] for out in outputs if out['script'].startswith(b'\x6a\x24\xaa\x21\xa9\xed')]
            assert commitments and commitments[-1].startswith(commitment), 'Independent witness commitment mismatch'
            witness_verified = True
        assert not expected_txids or witness_verified, 'Witness transaction block has no commitment'
        self.wait(lambda m: m.get('method') == 'mining.notify' and m['params'][8] is True and
                  b''.join(bytes.fromhex(m['params'][1])[i:i+4][::-1] for i in range(0, 32, 4))[::-1].hex() == block_hash)
        replay = self.request('mining.submit', params)
        assert replay['error'][0] == 22 and replay['result'] is not True, replay
        return {'height': block['height'], 'hash': block_hash, 'worker': self.worker,
                'versionRolling': self.rolling, 'version': f'{version:08x}', 'extranonce1': self.ex1,
                'extranonce2': ex2, 'nonce': nonce, 'hashAttempts': nonce + 1,
                'pythonHashSeconds': round(elapsed, 6), 'stratumSubmit': response,
                'assignedDifficulty': job_difficulty,
                'duplicateAfterClean': replay, 'coinbaseSatoshis': paid,
                'transactionCount': len(block['tx']), 'feeTxids': list(expected_txids),
                'witnessCommitmentVerified': witness_verified, 'header': header.hex(),
                'independentRawTransactionsVerified': True, 'bip34AndScriptSigVerified': True,
                'initialConfirmations': block['confirmations'], 'activeChainVerified': True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-dir', required=True)
    parser.add_argument('--bitcoind', default=os.environ.get('BITCOIND_PATH') or
                        (r'C:\Program Files\Bitcoin\daemon\bitcoind.exe' if os.name == 'nt' else 'bitcoind'))
    parser.add_argument('--once', action='store_true', help='Validate initial blocks, recheck the chain and stop owned processes')
    parser.add_argument('--api-port', type=int, default=3334, help='Loopback HTTP port; 0 chooses a free port')
    parser.add_argument('--stratum-port', type=int, default=3333, help='Loopback Stratum port; 0 chooses a free port')
    parser.add_argument('--interval', type=float, default=30)
    parser.add_argument('--initial-blocks', type=int, default=6)
    args = parser.parse_args()
    assert 6 <= args.initial_blocks <= 100, '--initial-blocks must be between 6 and 100'
    assert args.interval > 0, '--interval must be positive'
    for value in (args.api_port, args.stratum_port):
        assert 0 <= value <= 65535, 'Ports must be between 0 and 65535'
    run = Path(args.run_dir).resolve()
    if args.once and run.exists():
        parser.error('--once requires a new run directory; existing data will not be overwritten')
    run.mkdir(parents=True, exist_ok=not args.once)
    node = shutil.which(os.environ.get('NODE_BINARY', 'node'))
    assert node, 'Node executable not found; set NODE_BINARY'
    bitcoind = shutil.which(args.bitcoind)
    assert bitcoind, 'Bitcoin Core executable not found; set BITCOIND_PATH or --bitcoind'
    allocated_ports = set()
    def allocate_port(requested=0):
        while True:
            value = requested or free_port()
            if value in allocated_ports:
                assert not requested, 'HTTP and Stratum ports must be different'
                continue
            with socket.socket() as probe:
                probe.bind(('127.0.0.1', value))
            allocated_ports.add(value)
            return value
    api_port, stratum_port = allocate_port(args.api_port), allocate_port(args.stratum_port)
    assert (ROOT / 'dist' / 'main.js').is_file(), 'Build the server first'
    event_log = (run / 'python-stratum.jsonl').open('a', encoding='utf8', buffering=1)
    def event(name, data):
        event_log.write(json.dumps({'time': now(), 'event': name, **data}) + '\n')
    children, handles, miners = [], [], []
    report = {'schemaVersion': 2, 'startedAt': now(), 'status': 'starting', 'testStatus': 'running',
              'root': str(ROOT), 'runDirectory': str(run), 'controllerPid': os.getpid(),
              'node': subprocess.check_output([node, '--version'], text=True).strip(),
              'bitcoind': bitcoind, 'python': os.sys.version, 'blocks': [], 'once': args.once,
              'requestedBlocks': args.initial_blocks, 'cleanupCompleted': False,
              'bitcoindSha256': hashlib.sha256(Path(bitcoind).read_bytes()).hexdigest(),
              'provenance': capture_provenance(node),
              'network': 'regtest', 'dashboard': f'http://127.0.0.1:{api_port}',
              'apiPort': api_port, 'stratumPort': stratum_port}
    def save():
        temporary = run / 'python-live-summary.json.tmp'
        temporary.write_text(json.dumps(report, indent=2) + '\n', encoding='utf8')
        temporary.replace(run / 'python-live-summary.json')
    def start(label, command, env=None):
        stdout = (run / f'{label}.stdout.log').open('ab', buffering=0)
        stderr = (run / f'{label}.stderr.log').open('ab', buffering=0)
        handles.extend([stdout, stderr])
        child = subprocess.Popen(command, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                 stdout=stdout, stderr=stderr,
                                 creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        children.append(child)
        report[label + 'Pid'] = child.pid
        return child
    core = None
    save()
    try:
        data = run / 'bitcoin-data'
        data.mkdir(exist_ok=True)
        rpc_port, p2p_port, zmq_port = (allocate_port() for _ in range(3))
        report.update({'rpcPort': rpc_port, 'p2pPort': p2p_port, 'zmqPort': zmq_port})
        start('bitcoind', [bitcoind, '-regtest', '-server=1', f'-datadir={data}',
            '-listen=1', '-bind=127.0.0.1', f'-port={p2p_port}', '-connect=0', '-dnsseed=0',
            '-discover=0', '-rpcbind=127.0.0.1', '-rpcallowip=127.0.0.1', f'-rpcport={rpc_port}',
            '-fallbackfee=0.00001', '-dbcache=64', '-par=1', '-printtoconsole=1',
            f'-zmqpubhashblock=tcp://127.0.0.1:{zmq_port}'])
        core = Core(rpc_port, data, event)
        report['coreVersion'] = wait_for('Core RPC startup', lambda: core.rpc('getnetworkinfo'))['subversion']
        assert core.rpc('getblockchaininfo')['chain'] == 'regtest'
        core.rpc('createwallet', ['live-audit'])
        funding = core.rpc('getnewaddress', ['funding', 'bech32'], 'live-audit')
        wpkh = core.rpc('getnewaddress', ['python-wpkh', 'bech32'], 'live-audit')
        taproot = core.rpc('getnewaddress', ['python-taproot', 'bech32m'], 'live-audit')
        core.rpc('generatetoaddress', [101, funding])
        source = core.rpc('listunspent', [101, 9999999, [funding]], 'live-audit')[0]
        value = int(Decimal(str(source['amount'])) * 100_000_000)
        txid, vout = source['txid'], source['vout']
        fee_txids = []
        for _ in range(3):
            value -= 3300
            raw = core.rpc('createrawtransaction', [[{'txid': txid, 'vout': vout}], {funding: value / 1e8}])
            signed = core.rpc('signrawtransactionwithwallet', [raw], 'live-audit')
            assert signed['complete']
            txid = core.rpc('sendrawtransaction', [signed['hex']])
            fee_txids.append(txid)
            vout = 0
        wait_for('Real fee transactions in GBT', lambda: len(core.rpc('getblocktemplate', [{'rules': ['segwit']}])['transactions']) == 3)
        (run / 'empty.env').write_text('', encoding='utf8')
        env = os.environ.copy()
        env.update({'DOTENV_CONFIG_PATH': str(run / 'empty.env'), 'NODE_ENV': 'production',
            'NETWORK': 'regtest', 'API_HOST': '127.0.0.1', 'API_PORT': str(api_port),
            'STRATUM_HOST': '127.0.0.1', 'STRATUM_PORT': str(stratum_port), 'STRATUM_MAX_CONNECTIONS': '128',
            'DATABASE_PATH': str(run / 'pool.sqlite'), 'BLOCK_SUBMIT_DATA_DIR': str(run),
            'P2P_FAST_DATA_DIR': str(run), 'P2P_FAST_PEER_UUID': '', 'p2p_fast_peer_uuid': '',
            'BITCOIN_P2P_FAST_PEER': '', 'BITCOIN_P2P_FAST_PEERS': '',
            'BITCOIN_RPC_URL': 'http://127.0.0.1', 'BITCOIN_RPC_PORT': str(rpc_port),
            'BITCOIN_RPC_USER': '', 'BITCOIN_RPC_PASSWORD': '',
            'BITCOIN_RPC_COOKIEFILE': str(data / 'regtest' / '.cookie'),
            'BITCOIN_RPC_TIMEOUT': '10000', 'BITCOIN_LONGPOLL_TIMEOUT_MS': '90000',
            'BITCOIN_ZMQ_HASHBLOCK_URL': f'tcp://127.0.0.1:{zmq_port}', 'BITCOIN_ZMQ_HOST': '',
            'EXTRANONCE1_BYTES': '4', 'EXTRANONCE2_BYTES': '8', 'POOL_IDENTIFIER': 'Python-Live-Regtest',
            'DIFFICULTY_DEFAULT': '0.00001', 'DIFFICULTY_MIN': '0.00001',
            'DIFFICULTY_MAX': '1000000000000', 'DIFFICULTY_RETARGET_INTERVAL_SECONDS': '86400'})
        start('pool', [node, str(ROOT / 'dist' / 'main.js')], env)
        def ready():
            with urllib.request.urlopen(f'http://127.0.0.1:{api_port}/api/health/ready', timeout=5) as response:
                return json.load(response).get('ready')
        wait_for('Production pool readiness', ready)
        miners.append(Miner(wpkh, 'python-standard', False, event, stratum_port))
        miners.append(Miner(taproot, 'python-bip310', True, event, stratum_port))
        report.update({'payoutAddresses': [wpkh, taproot], 'dashboardWorkerUrl': f'http://127.0.0.1:{api_port}/app/{wpkh}',
                       'status': 'testing', 'childPids': [child.pid for child in children]})
        save()
        for index in range(args.initial_blocks):
            result = miners[index % 2].mine(core, index, fee_txids if index == 0 else ())
            report['blocks'].append(result)
            save()
            print(f'PASS Python miner height={result["height"]} hash={result["hash"]} BIP310={result["versionRolling"]}', flush=True)
        for result in report['blocks']:
            block = core.rpc('getblock', [result['hash']])
            active_hash = core.rpc('getblockhash', [block['height']])
            assert block['height'] == result['height'] and active_hash == result['hash'] and block['confirmations'] > 0
            result['finalCheckConfirmations'] = block['confirmations']
            result['finalChainCheck'] = {'activeChainHash': active_hash, 'height': block['height'],
                                         'confirmations': block['confirmations']}
        report['finalChain'] = {'height': core.rpc('getblockcount'), 'hash': core.rpc('getbestblockhash'),
                                'checkedBlocks': len(report['blocks'])}
        report.update({'testStatus': 'passed', 'testCompletedAt': now(), 'status': 'running', 'heartbeat': now()})
        save()
        index = args.initial_blocks
        next_mine = time.monotonic() + args.interval
        while not args.once and not (run / 'STOP').exists():
            assert all(child.poll() is None for child in children), 'Owned Core/pool process exited'
            if time.monotonic() >= next_mine:
                result = miners[index % 2].mine(core, index)
                report['blocks'].append(result)
                index += 1
                next_mine = time.monotonic() + args.interval
            report.update({'heartbeat': now(), 'activeHeight': core.rpc('getblockcount'), 'ready': ready()})
            save()
            time.sleep(2)
        report['status'] = 'stopping'
    except BaseException as error:
        report.update({'status': 'failed', 'testStatus': 'failed', 'error': str(error), 'traceback': traceback.format_exc()})
        print(traceback.format_exc(), flush=True)
    finally:
        cleanup_errors = []
        for miner in miners:
            try:
                miner.sock.close()
            except Exception as error:
                cleanup_errors.append(str(error))
        # Stop the test pool before Core removes its RPC cookie, avoiding
        # artificial authentication/reconnect errors during harness cleanup.
        for child in reversed(children[1:]):
            if child.poll() is None:
                try:
                    child.terminate()
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
                except Exception as error:
                    cleanup_errors.append(str(error))
        if core:
            try:
                core.rpc('stop')
            except Exception:
                pass
        for child in reversed(children):
            if child.poll() is None:
                try:
                    child.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    try:
                        child.kill()
                        child.wait(timeout=10)
                    except Exception as error:
                        cleanup_errors.append(str(error))
        for handle in handles:
            handle.close()
        event_log.close()
        report['ownedProcesses'] = [{'pid': child.pid, 'exitCode': child.poll()} for child in children]
        report['cleanupCompleted'] = not cleanup_errors and all(child.poll() is not None for child in children)
        if not report['cleanupCompleted']:
            report.update({'status': 'failed', 'testStatus': 'failed', 'cleanupErrors': cleanup_errors})
        try:
            report['finalProvenance'] = capture_provenance(node)
            assert report['provenance']['source']['sha256'] == report['finalProvenance']['source']['sha256'], 'Sources changed during Python validation'
            assert report['provenance']['build']['sha256'] == report['finalProvenance']['build']['sha256'], 'Build changed during Python validation'
        except Exception as error:
            report.update({'status': 'failed', 'testStatus': 'failed', 'error': str(error)})
        if report['status'] != 'failed':
            report['status'] = 'stopped'
        report['stoppedAt'] = now()
        report['completedAt'] = report['stoppedAt']
        save()
        if report['cleanupCompleted']:
            print('CLEANUP: owned Core and pool processes stopped', flush=True)
    if report['status'] == 'failed':
        raise SystemExit(1)


if __name__ == '__main__':
    main()
