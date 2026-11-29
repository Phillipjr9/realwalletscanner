/* Regression suite for desktop startup responsiveness and bounded brain state.
   Verifies that a bloated cognitive_brain_state.json and large pending lead
   queue never stall /api/brain-status past the launcher's health-check budget. */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const { startWorkstation } = require(path.join(ROOT, 'WebWorkstation', 'desktop', 'launcher.js'));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function getJsonTimed(port, pathname, timeoutMs = 900) {
  return new Promise((resolve) => {
    const started = Date.now();
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          resolve({ ok: res.statusCode === 200, status: res.statusCode, ms: Date.now() - started, json: JSON.parse(body) });
        } catch (err) {
          resolve({ ok: false, status: res.statusCode, ms: Date.now() - started, error: err.message });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, timeout: true, ms: Date.now() - started }); });
    req.on('error', (err) => resolve({ ok: false, error: err.message, ms: Date.now() - started }));
  });
}

async function testBloatedBrainAndPendingStartup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-startup-test-'));
  const persistentDir = path.join(dir, 'PersistentState');
  fs.mkdirSync(persistentDir, { recursive: true });

  const exhausted = {};
  for (let i = 0; i < 300000; i++) {
    exhausted[`word${i % 2000}:sub${Math.floor(i / 2000)}:L5`] = (i % 5) + 1;
  }
  const bigrams = {};
  for (let i = 0; i < 80000; i++) {
    bigrams[`w${i % 500}->w${i}`] = +(1 + (i % 10) * 0.1).toFixed(2);
  }
  const brainPath = path.join(dir, 'cognitive_brain_state.json');
  fs.writeFileSync(brainPath, JSON.stringify({
    generation: 42,
    epochs: 126,
    cognitiveIq: 188.4,
    explorationTemp: 0.55,
    totalSynthesized: 500000,
    exhaustedSubspaces: exhausted,
    learnedBigrams: bigrams,
    recentThoughts: []
  }));

  const leads = [];
  for (let i = 0; i < 10000; i++) {
    leads.push({
      key: '1Addr' + String(i).padStart(29, '0'),
      input: 'word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word12',
      source: 'Worker #1',
      btcLegacy: '1Addr' + String(i).padStart(29, '0'),
      ethAddress: '0x' + i.toString(16).padStart(40, '0'),
      leadKind: 'bloom'
    });
  }
  fs.writeFileSync(path.join(persistentDir, 'PENDING_VERIFICATION.json'), JSON.stringify(leads, null, 2));

  const port = await getFreePort();
  const smtpPort = await getFreePort();
  const prevSmtp = process.env.LOCAL_SMTP_PORT;
  const prevBloomMb = process.env.RWS_BLOOM_MB;
  process.env.LOCAL_SMTP_PORT = String(smtpPort);
  process.env.RWS_BLOOM_MB = '4';

  let ws = null;
  try {
    const t0 = Date.now();
    ws = await startWorkstation({ ports: [port], dataDir: dir });
    const bootMs = Date.now() - t0;
    assert(bootMs < 15000, `Expected fast boot under 15s, took ${bootMs}ms`);

    const health = await getJsonTimed(ws.port, '/api/health', 900);
    assert(health.ok && health.json && health.json.ok === true, '/api/health must return ok: true');
    assert(health.ms < 250, `/api/health should respond under 250ms, took ${health.ms}ms`);

    // Poll /api/brain-status repeatedly while worker threads are active
    let maxMs = 0;
    let lastBrain = null;
    for (let i = 0; i < 12; i++) {
      const r = await getJsonTimed(ws.port, '/api/brain-status', 900);
      assert(r.ok, `Poll #${i} timed out or failed: ${JSON.stringify(r)}`);
      if (r.ms > maxMs) maxMs = r.ms;
      lastBrain = r.json;
      await new Promise((res) => setTimeout(res, 150));
    }

    assert(lastBrain.generation >= 42, 'Brain generation should be preserved');
    assert(lastBrain.exhaustedSubspacesCount <= 20000, `Expected bounded subspaces <= 20000, got ${lastBrain.exhaustedSubspacesCount}`);
    assert(lastBrain.learnedBigramsCount <= 10000, `Expected bounded bigrams <= 10000, got ${lastBrain.learnedBigramsCount}`);
    assert(maxMs < 500, `Expected /api/brain-status max latency < 500ms, got ${maxMs}ms`);

    await ws.stop();
    ws = null;

    const compacted = JSON.parse(fs.readFileSync(brainPath, 'utf8'));
    assert(Object.keys(compacted.exhaustedSubspaces).length <= 20000, 'Compacted brain file must stay bounded');
    assert(Object.keys(compacted.learnedBigrams).length <= 10000, 'Compacted bigrams must stay bounded');
    console.log(`1 bloated brain + pending startup : true (boot=${bootMs}ms, maxBrainPoll=${maxMs}ms)`);
  } finally {
    if (ws) await ws.stop();
    if (prevSmtp === undefined) delete process.env.LOCAL_SMTP_PORT; else process.env.LOCAL_SMTP_PORT = prevSmtp;
    if (prevBloomMb === undefined) delete process.env.RWS_BLOOM_MB; else process.env.RWS_BLOOM_MB = prevBloomMb;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testMalformedArmsRecovery() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-arms-test-'));
  fs.writeFileSync(path.join(dir, 'cognitive_brain_state.json'), JSON.stringify({
    generation: 7,
    arms: {},
    exhaustedSubspaces: null,
    learnedBigrams: null,
    recentThoughts: null
  }));

  const port = await getFreePort();
  const smtpPort = await getFreePort();
  const prevSmtp = process.env.LOCAL_SMTP_PORT;
  const prevBloomMb = process.env.RWS_BLOOM_MB;
  process.env.LOCAL_SMTP_PORT = String(smtpPort);
  process.env.RWS_BLOOM_MB = '4';

  let ws = null;
  try {
    ws = await startWorkstation({ ports: [port], dataDir: dir });
    const r = await getJsonTimed(ws.port, '/api/brain-status', 900);
    assert(r.ok && r.json && Array.isArray(r.json.arms) && r.json.arms.length >= 8, 'Default brain arms must recover when saved arms is empty');
    console.log('2 malformed arms fallback         : true');
  } finally {
    if (ws) await ws.stop();
    if (prevSmtp === undefined) delete process.env.LOCAL_SMTP_PORT; else process.env.LOCAL_SMTP_PORT = prevSmtp;
    if (prevBloomMb === undefined) delete process.env.RWS_BLOOM_MB; else process.env.RWS_BLOOM_MB = prevBloomMb;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  try {
    await testBloatedBrainAndPendingStartup();
    await testMalformedArmsRecovery();
    console.log('ALL PASS');
    process.exit(0);
  } catch (err) {
    console.error('FAILED:', err);
    process.exit(1);
  }
})();
