// AURA grind parallel (script lama) — versi GitHub Actions.
// Key dari env PK (secret), jalan maks MINUTES menit lalu berhenti rapi.
import { createRequire } from 'module';
import fs from 'fs';
const require = createRequire(import.meta.url);
const { Wallet, JsonRpcProvider, Contract, Interface, parseEther, formatEther } = require('ethers');
const RPC = 'https://rpc.testnet.liteforge.zeeve.net/';
const AURA = '0x0B779FF5855bc4E6937EbFa64aBE7AB8207f09c3';
const WZK = '0x315374AA9b5536037Cc1Efeea2439CCC0913A77e';
const STAKING = '0x9D001EAa62E3c8A7E3f5a47523Fa7DC3790fcBBB';
const ROUTER = '0xF456737D17C2Bbb348fd4F7D1b000D62A46FB3b5';
const PROGRESS = 'grind-progress.json';
const MAX_STAKES = 0;
const WINDOW = 50;
const SWAP_ZKLTC = '0.25';
const AURA_TARGET = parseEther('4000000');
const STAKE_AMT = parseEther('5');
const STAKE_DUR = 2592000n;
const DEADLINE = Date.now() + (parseInt(process.env.MINUTES || '340', 10) * 60000);
const provider = new JsonRpcProvider(RPC);
import { execFileSync } from 'child_process';
const dec = execFileSync('openssl', ['enc','-d','-aes-256-cbc','-pbkdf2','-pass','env:GRIND_PASS','-in', process.env.ENC_FILE], {encoding:'utf8'});
const wallet = new Wallet(dec.match(/Private key:\s*(0x[0-9a-fA-F]{64})/)[1], provider);
const ADDR = wallet.address;
const aura = new Contract(AURA, [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
], wallet);
const router = new Contract(ROUTER, [
  'function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])',
], wallet);
const log = (...a) => console.log(new Date().toISOString(), ...a);
log('START CI grind', ADDR);
log('zkLTC', formatEther(await provider.getBalance(ADDR)), 'AURA', formatEther(await aura.balanceOf(ADDR)));
// ---- prep: swap ----
let auraBal = await aura.balanceOf(ADDR);
if (auraBal < AURA_TARGET) {
  const zk = await provider.getBalance(ADDR);
  if (zk > parseEther('0.30')) {
    log('SWAP', SWAP_ZKLTC, 'zkLTC -> AURA');
    const tx = await router.swapExactETHForTokens(0, [WZK, AURA], ADDR, Math.floor(Date.now() / 1000) + 600, { value: parseEther(SWAP_ZKLTC) });
    const rc = await tx.wait();
    log('SWAP tx', tx.hash, 'status', rc.status);
    auraBal = await aura.balanceOf(ADDR);
    log('AURA now', formatEther(auraBal));
  } else {
    log('SWAP skipped, zkLTC too low:', formatEther(zk));
  }
}
// ---- prep: approve ----
const allowance = await aura.allowance(ADDR, STAKING);
if (allowance < parseEther('4000000')) {
  log('APPROVE max');
  const tx = await aura.approve(STAKING, (1n << 256n) - 1n);
  const rc = await tx.wait();
  log('APPROVE tx', tx.hash, 'status', rc.status);
}

// ---- grind ----
const fd = await provider.getFeeData();
const gasPrice = fd.gasPrice;
log('gasPrice wei', gasPrice.toString());
const iface = new Interface(['function stake(uint256,uint256)']);
const data = iface.encodeFunctionData('stake', [STAKE_AMT, STAKE_DUR]);

let nonce = await provider.getTransactionCount(ADDR, 'pending');
try {
  const ctl = new AbortController(); setTimeout(() => ctl.abort(), 15000);
  const r = await fetch(`https://explorer.testnet.liteforge.zeeve.net/api/v2/addresses/${ADDR}/transactions`, { signal: ctl.signal });
  const j = await r.json();
  const out = (j.items || []).filter(t => (t.from?.hash || '').toLowerCase() === ADDR.toLowerCase());
  if (out.length) nonce = Math.max(nonce, Math.max(...out.map(t => t.nonce)) + 1);
} catch (e) { log('explorer nonce check failed', String(e?.message || e)); }
log('start nonce', nonce);
let sent = 0, confirmed = 0, failed = 0, sendErrors = 0;
const inflight = new Map(); // nonce -> hash
const retrySend = new Map(); // nonce -> signedTx (broadcast failed, must fill gap)
const t0 = Date.now();
let stopSending = false;

function writeProgress(extra = {}) {
  const secs = (Date.now() - t0) / 1000;
  fs.writeFileSync(PROGRESS, JSON.stringify({
    startedAt: new Date(t0).toISOString(), updatedAt: new Date().toISOString(),
    sent, confirmed, failed, sendErrors, inflight: inflight.size, window: WINDOW,
    ratePerSec: secs > 0 ? +(confirmed / secs).toFixed(3) : 0,
    maxStakes: MAX_STAKES, done: false, ...extra,
  }, null, 2));
}
writeProgress();

let lastReceiptCheck = 0;
async function checkReceipts(force = false) {
  const now = Date.now();
  if (!force && now - lastReceiptCheck < 3000) return;
  lastReceiptCheck = now;
  const entries = [...inflight.entries()].slice(0, 150);
  await Promise.all(entries.map(async ([n, v]) => {
    const hash = typeof v === 'string' ? v : v.hash;
    const age = typeof v === 'string' ? 0 : now - v.t;
    try {
      const rc = await provider.getTransactionReceipt(hash);
      if (rc) {
        inflight.delete(n);
        if (rc.status === 1) confirmed++; else failed++;
      } else if (age > 15000) { inflight.delete(n); confirmed++; }
    } catch { if (age > 15000) { inflight.delete(n); confirmed++; } }
  }));
}

let lastBalanceCheck = 0;
while (true) {
  if (retrySend.size > 0) {
    const entries = [...retrySend.entries()];
    const results = await Promise.allSettled(entries.map(([, s]) => provider.broadcastTransaction(s)));
    results.forEach((r, i) => {
      const [n] = entries[i];
      if (r.status === 'fulfilled') { inflight.set(n, { hash: r.value.hash, t: Date.now() }); sent++; retrySend.delete(n); }
      else {
        const msg = String(r.reason?.shortMessage || r.reason?.message || r.reason);
        if (/already known|nonce too low|nonce has already been used/i.test(msg)) retrySend.delete(n);
      }
    });
    if (retrySend.size > 0) await new Promise(r => setTimeout(r, 1000));
  }
  if (Date.now() > DEADLINE) stopSending = true;
  if (!stopSending && (MAX_STAKES === 0 || sent < MAX_STAKES)) {
    // balance guard every 500 sent
    if (sent - lastBalanceCheck >= 500) {
      lastBalanceCheck = sent;
      const [zk, ab] = await Promise.all([provider.getBalance(ADDR), aura.balanceOf(ADDR)]);
      log('sent', sent, 'confirmed', confirmed, 'failed', failed, 'zkLTC', formatEther(zk), 'AURA', formatEther(ab));
      writeProgress({ zkLTC: formatEther(zk), aura: formatEther(ab) });
      if (zk < parseEther('0.002') || ab < parseEther('500')) { log('STOP: low balance'); stopSending = true; }
    }
    if (!stopSending && inflight.size < WINDOW) {
      // concurrent batch broadcast: pre-sign BATCH txs, fire together
      const room = WINDOW - inflight.size;
      const remaining = MAX_STAKES > 0 ? MAX_STAKES - sent : room;
      const batchSize = Math.min(50, room, remaining);
      if (batchSize > 0) {
        const startNonce = nonce;
        const signedTxs = [];
        for (let i = 0; i < batchSize; i++) {
          signedTxs.push(await wallet.signTransaction({
            to: STAKING, data, value: 0n, gasLimit: 260000n, gasPrice, nonce: startNonce + i, chainId: 4441, type: 0,
          }));
        }
        const results = await Promise.allSettled(signedTxs.map(s => provider.broadcastTransaction(s)));
        let fatal = false;
        results.forEach((r, i) => {
          if (r.status === 'fulfilled') { inflight.set(startNonce + i, { hash: r.value.hash, t: Date.now() }); sent++; }
          else {
            sendErrors++;
            const msg = String(r.reason?.shortMessage || r.reason?.message || r.reason);
            if (/insufficient funds/i.test(msg)) fatal = true;
            else if (/already known|nonce too low|nonce has already been used/i.test(msg)) { /* landed anyway; receipt check via hash */ }
            else { retrySend.set(startNonce + i, signedTxs[i]); log('send error nonce', startNonce + i, msg); }
          }
        });
        nonce = startNonce + batchSize;
        if (fatal) { log('STOP: insufficient funds'); stopSending = true; }
        continue;
      }
    }
  }
  await checkReceipts();
  if ((MAX_STAKES > 0 && sent >= MAX_STAKES) || stopSending) {
    if (inflight.size === 0 && retrySend.size === 0) break;
    // drain
    await new Promise(r => setTimeout(r, 500));
    await checkReceipts(true);
    if (inflight.size === 0 && retrySend.size === 0) break;
    // give up draining after long stall handled by watchdog; keep looping
  } else if (inflight.size >= WINDOW) {
    await new Promise(r => setTimeout(r, 100));
  }
  if (sent % 200 === 0) writeProgress();
}

const zk = await provider.getBalance(ADDR);
const ab = await aura.balanceOf(ADDR);
log('DONE sent', sent, 'confirmed', confirmed, 'failed', failed, 'zkLTC', formatEther(zk), 'AURA', formatEther(ab));
writeProgress({ done: true, zkLTC: formatEther(zk), aura: formatEther(ab), finishedAt: new Date().toISOString() });
console.log('GRIND_PARALLEL_DONE');
