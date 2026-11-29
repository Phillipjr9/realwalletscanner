/* Verification resilience & zero-waste regression suite:
 * Exercises the real server.js process against a mocked https transport where:
 *  1. api.trongrid.io always returns HTTP 429 ("suspended for 5 s") — verifies
 *     TRON rotates cleanly to tron-rpc.publicnode.com / tron.drpc.org and drains leads.
 *  2. blockchain.info and api.blockcypher.com always return HTTP 429 — verifies
 *     BTC falls back in-call to mempool.space + blockstream.info for 20-address
 *     batches without throwing "deferred: only per-address providers free and batch too large",
 *     and verifies BlockCypher receives ?token=<key> when configured.
 *  3. Telegram poller writes an ISO timestamp to lastOkAt — verifies diagnostics
 *     formats it without "NaNd ago".
 *  4. With a funded Bloom dump + zeroWasteMode active, /api/scan-batch skips
 *     live RPC spam on Bloom-negative display cards (zeroWasteBloomActive: true).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const WORKSTATION_DIR = path.resolve(__dirname, '../../WebWorkstation');
const SERVER_PATH = path.join(WORKSTATION_DIR, 'server.js');
const INDEX_PATH = path.join(WORKSTATION_DIR, 'index.html');
const PORT = 25285;
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rws-verify-resilience-'));
const STATE_DIR = path.join(TEMP_DIR, 'PersistentState');
const BIN_DIR = path.join(TEMP_DIR, '.runtime_state');
const OUTAGE_FLAG = path.join(TEMP_DIR, 'transient_outage.flag');
fs.mkdirSync(STATE_DIR, { recursive: true });
fs.mkdirSync(BIN_DIR, { recursive: true });

// Preload mock that intercepts https.request before server.js loads.
const MOCK_PATH = path.join(TEMP_DIR, 'mock-https.js');
fs.writeFileSync(MOCK_PATH, `
const fs = require('fs');
const https = require('https');
const { EventEmitter } = require('events');

const OUTAGE_FLAG = ${JSON.stringify(OUTAGE_FLAG)};
const stats = {
  trongridHits: 0,
  publicnodeTronHits: 0,
  blockcypherSawToken: false,
  esploraHostsUsed: new Set()
};
global.__mockStats = stats;

https.request = function mockHttpsRequest(options, cb) {
  const req = new EventEmitter();
  let body = '';
  req.write = (chunk) => { body += String(chunk || ''); };
  req.setTimeout = () => req;
  req.destroy = () => req;
  req.end = () => {
    const host = String(options.hostname || '');
    const reqPath = String(options.path || '');
    const respond = (statusCode, obj) => {
      const res = new EventEmitter();
      res.statusCode = statusCode;
      process.nextTick(() => {
        if (cb) cb(res);
        res.emit('data', JSON.stringify(obj));
        res.emit('end');
      });
    };

    if (host.includes('coingecko.com') || host.includes('binance.com') || host.includes('coinbase.com')) {
      return respond(200, { bitcoin: { usd: 60000 }, ethereum: { usd: 2500 }, tron: { usd: 0.2 }, ripple: { usd: 0.6 }, 'avalanche-2': { usd: 20 }, binancecoin: { usd: 500 }, 'matic-network': { usd: 0.4 } });
    }
    if (host.includes('api.telegram.org')) {
      if (reqPath.includes('/getMe')) {
        return respond(200, { ok: true, result: { username: 'mock_rws_bot', first_name: 'MockBot' } });
      }
      if (reqPath.includes('/deleteWebhook')) {
        return respond(200, { ok: true, result: true });
      }
      return respond(200, { ok: true, result: [] });
    }
    if (fs.existsSync(OUTAGE_FLAG)) {
      return respond(503, { error: 'Transient network timeout simulation' });
    }
    if (host.includes('api.trongrid.io')) {
      stats.trongridHits++;
      return respond(429, { Error: 'allowed_rps(3), suspended for 5 s' });
    }
    if (host.includes('tron-rpc.publicnode.com') || host.includes('tron.drpc.org')) {
      stats.publicnodeTronHits++;
      if (reqPath.includes('/wallet/getaccount')) return respond(200, {});
      let parsed = [];
      try { parsed = JSON.parse(body || '[]'); } catch (_) {}
      const out = (Array.isArray(parsed) ? parsed : [parsed]).map(r => ({
        jsonrpc: '2.0',
        id: r.id,
        result: '0x0'
      }));
      return respond(200, Array.isArray(parsed) ? out : out[0]);
    }
    if (host.includes('blockchain.info')) {
      return respond(429, { error: 'Too many requests' });
    }
    if (host.includes('api.blockcypher.com')) {
      if (reqPath.includes('token=test-bc-token')) stats.blockcypherSawToken = true;
      return respond(429, { error: 'Rate limit reached' });
    }
    if (host.includes('mempool.space') || host.includes('blockstream.info')) {
      stats.esploraHostsUsed.add(host);
      return respond(200, {
        chain_stats: { funded_txo_sum: 0, spent_txo_sum: 0, tx_count: 0 },
        mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0, tx_count: 0 }
      });
    }
    if (host.includes('xrplcluster.com')) {
      return respond(200, { result: { error: 'actNotFound' } });
    }
    if (host.includes('api.telegram.org')) {
      if (reqPath.includes('/getMe')) {
        return respond(200, { ok: true, result: { username: 'mock_rws_bot', first_name: 'MockBot' } });
      }
      if (reqPath.includes('/deleteWebhook')) {
        return respond(200, { ok: true, result: true });
      }
      return respond(200, { ok: true, result: [] });
    }
    if (host.includes('coingecko.com') || host.includes('binance.com') || host.includes('coinbase.com')) {
      return respond(200, { bitcoin: { usd: 60000 }, ethereum: { usd: 2500 }, tron: { usd: 0.2 }, ripple: { usd: 0.6 }, 'avalanche-2': { usd: 20 }, binancecoin: { usd: 500 }, 'matic-network': { usd: 0.4 } });
    }
    // Default EVM JSON-RPC (publicnode)
    const emptyAgg3 = '0x' + '00'.repeat(31) + '20' + '00'.repeat(32);
    return respond(200, { jsonrpc: '2.0', id: 1, result: emptyAgg3 });
  };
  return req;
};
`);

function httpGetJson(urlPath, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${PORT}${urlPath}`, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body), raw: body });
        } catch (err) {
          resolve({ status: res.statusCode, json: null, raw: body });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error(`GET ${urlPath} timed out`)); });
    req.on('error', reject);
  });
}

function seedTestState() {
  // Funded Bloom meta + 32 MB binary file so zeroWasteMode screening knows a dump is loaded.
  const bloomBytes = 32 * 1024 * 1024;
  fs.writeFileSync(path.join(BIN_DIR, 'funded_addresses_bloom.bin'), Buffer.alloc(bloomBytes));
  fs.writeFileSync(path.join(STATE_DIR, 'funded_addresses_meta.json'), JSON.stringify({
    totalImported: 67489148,
    bits: bloomBytes * 8,
    sourceFile: 'mock-dump.gz'
  }));
  // BlockCypher key configured to verify ?token= wiring & used status.
  fs.writeFileSync(path.join(TEMP_DIR, 'api_keys_config.json'), JSON.stringify({
    blockCypherApiKey: 'test-bc-token',
    zeroWasteMode: true
  }));
  // Seed 6 realistic Bloom leads that require BTC (5 addr each = 30 -> or 20 in Esplora wave),
  // 7 EVM chains, TRX (Native + TRC20), and XRP verification.
  const leads = [];
  for (let i = 0; i < 6; i++) {
    const hex40 = String(i + 1).repeat(40).slice(0, 40);
    leads.push({
      key: `lead-test-${i}`,
      mnemonic: `abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about #${i}`,
      vectorKey: i % 2 === 0 ? 'smallint' : 'profanity',
      bloomOnly: true,
      verification: 'pending',
      attempts: 0,
      btcLegacy: `1A1zP1eP5QGefi2DMPTfTL5SLmv7Divf${i}a`,
      btcLegacyUncompressed: `12c6DSiU4Rq3P4ZxziKxzrL5LmMBrzjr${i}b`,
      btcNestedSegwit: `3J98t1WpEZ73CNmQviecrnyiWrnqRhWN${i}c`,
      btcSegwit: `bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t${i}`,
      btcTaproot: `bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedr${i}0`,
      ethAddress: `0x${hex40}`,
      trxAddress: 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH',
      trxHexAddress: `0x${hex40}`,
      xrpAddress: `rHb9CJAWyB4rj91VRWn96DkukG4bwdty${i}Z`
    });
  }
  fs.writeFileSync(path.join(STATE_DIR, 'PENDING_VERIFICATION.json'), JSON.stringify(leads));
}

async function run() {
  seedTestState();

  const child = spawn(process.execPath, ['-r', MOCK_PATH, SERVER_PATH], {
    cwd: WORKSTATION_DIR,
    env: {
      ...process.env,
      PORT: String(PORT),
      CODEHAVEN_DATA_DIR: TEMP_DIR,
      RWS_SKIP_OPEN: '1',
      RWS_BLOOM_MB: '32',
      TELEGRAM_BOT_TOKEN: '123456789:ABCDEFtest_telegram_token_12345'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d.toString(); });
  child.stderr.on('data', d => { stderr += d.toString(); });

  try {
    // 1. Wait for HTTP server boot
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await httpGetJson('/api/health', 1000);
        if (res.status === 200 && res.json && res.json.ok) { ready = true; break; }
      } catch (_) {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert(ready, `server failed to boot cleanly: ${stderr || stdout}`);

    // 2. Verify BlockCypher key reports used: true
    const keysRes = await httpGetJson('/api/api-keys');
    assert.strictEqual(keysRes.status, 200);
    const bcEntry = (keysRes.json.providers || []).find(p => p.id === 'blockCypherApiKey');
    assert(bcEntry && bcEntry.used === true, `expected blockCypherApiKey.used === true, got ${JSON.stringify(bcEntry)}`);
    console.log('1 blockCypherApiKey used=true     :', true);

    // 3a. Simulate one transient all-chain outage batch and confirm no false CRITICAL/firewalled freeze
    fs.writeFileSync(OUTAGE_FLAG, '1');
    let firstFailDiag = null;
    for (let i = 0; i < 30; i++) {
      const dRes = await httpGetJson('/api/diagnostics?write=1');
      assert.strictEqual(dRes.status, 200);
      if (dRes.json && dRes.json.verify && dRes.json.verify.batches >= 1) {
        firstFailDiag = dRes.json;
        break;
      }
      await new Promise(r => setTimeout(r, 200));
    }
    fs.rmSync(OUTAGE_FLAG, { force: true });
    assert(firstFailDiag, 'expected first transient outage batch to execute');
    assert.notStrictEqual(firstFailDiag.scan.rpcState, 'firewalled',
      'a single transient outage batch must not mark rpcState firewalled');
    assert(!(firstFailDiag.issues || []).some(i => i.key === 'rpc.firewall'),
      `single transient outage must not raise rpc.firewall: ${JSON.stringify(firstFailDiag.issues)}`);
    console.log('2 single-batch outage resilience:', true);

    // 3b. Wait up to 8s for all 6 seeded leads to drain cleanly despite TronGrid + blockchain.info 429s
    let diag = null;
    for (let i = 0; i < 40; i++) {
      const dRes = await httpGetJson('/api/diagnostics?write=1');
      assert.strictEqual(dRes.status, 200);
      diag = dRes.json;
      if (diag && diag.verify && diag.verify.pending === 0 && diag.verify.confirmedEmpty >= 6) break;
      await new Promise(r => setTimeout(r, 200));
    }

    assert(diag && diag.verify, 'missing diag.verify');
    assert.strictEqual(diag.verify.pending, 0, `expected all 6 leads drained, pending=${diag.verify.pending} (unanswered=${diag.verify.unanswered}, report:\n${diag.report})`);
    assert(diag.verify.confirmedEmpty >= 6, `expected >= 6 confirmedEmpty, got ${diag.verify.confirmedEmpty}`);
    assert.strictEqual(diag.scan.rpcState, 'online', `expected online after recovery, got ${diag.scan.rpcState}`);
    assert(!(diag.issues || []).some(i => i.key === 'rpc.firewall'), `expected no stale rpc.firewall issue after recovery:\n${diag.report}`);
    console.log('3 429-resilient queue drained   :', true, `(empty=${diag.verify.confirmedEmpty}, batches=${diag.verify.batches})`);

    const trxChain = (diag.chains || []).find(c => c.label === 'TRX');
    const btcChain = (diag.chains || []).find(c => c.label === 'BTC');
    assert(trxChain && trxChain.ok >= 1 && trxChain.fail <= 1, `expected TRX ok>=1 fail<=1 after fallback, got ${JSON.stringify(trxChain)}`);
    assert(btcChain && btcChain.ok >= 1 && btcChain.fail <= 1, `expected BTC ok>=1 fail<=1 via Esplora fallback, got ${JSON.stringify(btcChain)}`);
    console.log('4 TRX+BTC rotated off 429s      :', true, `(TRX ok=${trxChain.ok}, BTC ok=${btcChain.ok})`);

    // 4. Verify Telegram ISO lastOkAt never formats as NaNd ago
    assert(diag.telegram && diag.telegram.lastOkAt, `expected telegram lastOkAt to be populated, got ${JSON.stringify(diag.telegram)}`);
    assert(!/NaN/.test(diag.report), `diagnostic report must never contain NaN:\n${diag.report}`);
    assert(/last ok (never|\d+[smhd] ago)/.test(diag.report), `expected clean Telegram last ok line in report:\n${diag.report}`);
    console.log('5 Telegram ISO last ok clean    :', true);

    // 5. Verify /api/scan-batch skips RPC spam on Bloom-negative display cards when Bloom dump is loaded
    const beforeTrxOk = trxChain.ok;
    const batchRes = await httpGetJson('/api/scan-batch?mode=smart&count=12&chains=BTC,ETH,TRX,XRP');
    assert.strictEqual(batchRes.status, 200);
    assert.strictEqual(batchRes.json.zeroWasteBloomActive, true, 'expected zeroWasteBloomActive=true when funded Bloom dump is loaded');
    const diagAfter = await httpGetJson('/api/diagnostics');
    const afterTrxOk = ((diagAfter.json.chains || []).find(c => c.label === 'TRX') || {}).ok || 0;
    assert.strictEqual(afterTrxOk, beforeTrxOk, `expected /api/scan-batch not to waste TRX RPCs on Bloom-negative cards (${beforeTrxOk} -> ${afterTrxOk})`);
    console.log('6 zeroWaste /api/scan-batch     :', true);

    // 6. Verify browser fallback in index.html includes PublicNode/dRPC before TronGrid
    const indexHtml = fs.readFileSync(INDEX_PATH, 'utf8');
    const pubIdx = indexHtml.indexOf('https://tron-rpc.publicnode.com/jsonrpc');
    const drpcIdx = indexHtml.indexOf('https://tron.drpc.org/');
    assert(pubIdx !== -1 && drpcIdx !== -1 && pubIdx < indexHtml.indexOf('https://api.trongrid.io/jsonrpc'),
      'index.html browser fallback must prefer PublicNode/dRPC over TronGrid');
    console.log('7 browser TRX fallback order    :', true);

    console.log('ALL PASS');
  } finally {
    child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 400));
    try { child.kill('SIGKILL'); } catch (_) {}
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
