import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOT_DIR = process.env.SHOT_DIR || '';
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

function findChrome() {
  for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function main() {
  const chromeBin = findChrome();
  if (!chromeBin) {
    console.error('Chromium/Chrome tidak ditemukan untuk pengujian E2E.');
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    const clean = (req.url || '/').split('?')[0];
    const rel = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
    const file = path.resolve(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const debugPort = 9225;
  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--window-size=800,360',
    `--remote-debugging-port=${debugPort}`,
    `http://127.0.0.1:${port}/`,
  ], { stdio: 'ignore' });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let ws;
  try {
    let wsUrl = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const pages = await res.json();
        const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch {}
      await sleep(150);
    }
    assert.ok(wsUrl, 'Gagal terhubung ke Chromium CDP');

    ws = new WebSocket(wsUrl);
    await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });

    let seq = 1;
    const pending = new Map();
    const errors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        errors.push(msg.params.entry.text);
      }
    });

    const cdp = (method, params = {}) => {
      const id = seq++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    };
    const evalJS = async (expression) => {
      const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const shot = async (name) => {
      if (!SHOT_DIR) return;
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOT_DIR, name + '.png'), Buffer.from(data, 'base64'));
    };

    await cdp('Runtime.enable');
    await cdp('Log.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 800, height: 360, deviceScaleFactor: 2, mobile: true });
    await sleep(600);

    // 1. Main menu & New Game
    assert.equal(await evalJS(`!document.getElementById('menu').classList.contains('hidden')`), true);
    await evalJS(`document.getElementById('menu-new').click()`);
    await sleep(350);
    assert.equal(await evalJS(`window.game.state.phase`), 'prep');

    // 2. Supplier beli stok
    await evalJS(`document.getElementById('prep-supplier').click()`);
    await sleep(150);
    await evalJS(`document.querySelector('.sup-act[data-id="air"][data-delta="5"]').click()`);
    const air0 = await evalJS(`window.game.inventory.stock('air')`);
    const money0 = await evalJS(`window.game.state.money`);
    await evalJS(`document.querySelector('#modal-actions .primary').click()`);
    await sleep(150);
    assert.equal(await evalJS(`window.game.inventory.stock('air')`), air0 + 5);
    assert.equal(await evalJS(`window.game.state.money`), money0 - 10000);

    // 3. v2.0.0: Buka Cabang Depan Sekolah & pindah kelola + beli upgrade baru (gorengan, ekspansi, qris, wifi)
    await evalJS(`
      window.game.state.money = 950000;
      window.game.state.reputation = 75;
      window.game.ui.renderAll();
    `);
    await evalJS(`document.getElementById('prep-branch').click()`);
    await sleep(200);
    assert.equal(await evalJS(`window.game.ui.modalType`), 'branches');
    await shot('v2_01_branches_modal');
    await evalJS(`document.querySelector('.br-unlock[data-id="sekolah"]').click()`);
    await sleep(200);
    assert.equal(await evalJS(`window.game.state.branches.sekolah.unlocked`), true);
    await evalJS(`document.querySelector('.br-switch[data-id="sekolah"]').click()`);
    await sleep(250);
    assert.equal(await evalJS(`window.game.state.activeBranch`), 'sekolah');

    // Beli upgrade cabang (gorengan + ekspansi) & global (qris + wifi)
    await evalJS(`document.getElementById('prep-upgrade').click()`);
    await sleep(200);
    await shot('v2_02_upgrades_branch');
    await evalJS(`document.querySelector('.upg-buy[data-id="gorengan"]').click()`);
    await sleep(120);
    await evalJS(`document.querySelector('.upg-buy[data-id="ekspansi"]').click()`);
    await sleep(120);
    assert.equal(await evalJS(`window.game.customers.maxQueue()`), 5);
    await evalJS(`document.querySelector('.tab-btn[data-tab="global"]').click()`);
    await sleep(150);
    await shot('v2_03_upgrades_global');
    await evalJS(`document.querySelector('.upg-buy[data-id="qris"]').click()`);
    await sleep(120);
    await evalJS(`document.querySelector('.upg-buy[data-id="wifi"]').click()`);
    await sleep(120);
    await evalJS(`window.game.ui.closeModal()`);
    await sleep(200);

    // 4. Buka Warung di Cabang Sekolah & layani pelanggan
    await evalJS(`document.getElementById('btn-open').click()`);
    let spawned = 0;
    for (let i = 0; i < 25; i++) {
      await sleep(200);
      spawned = await evalJS(`window.game.customers.queue.length`);
      if (spawned >= 1) break;
    }
    assert.ok(spawned >= 1, 'Pelanggan datang otomatis setelah warung dibuka');
    await evalJS(`
      window.game.customers.spawnTimer = 999;
      while (window.game.customers.queue.length > 1) {
        const ex = window.game.customers.queue.pop();
        window.game.customers.list = window.game.customers.list.filter((x) => x !== ex);
      }
      window.game.customers.queue[0].x = 351;
      window.game.customers.queue[0].allowNoKasbon = true;
    `);
    await sleep(300);
    assert.equal(await evalJS(`window.game.customers.current()?.state`), 'ordering');
    assert.equal(await evalJS(`document.querySelectorAll('#item-grid .item-btn').length`), 8);
    await shot('v2_04_sekolah_live');

    // 5. Selesaikan pesanan -> pembayaran -> cek saldo bertambah (termasuk +Rp1.000 gorengan)
    const order = await evalJS(`window.game.customers.current().order`);
    const stockBefore = await evalJS(`Object.assign({}, window.game.state.stock)`);
    const moneyBefore = await evalJS(`window.game.state.money`);
    for (const [id, qty] of Object.entries(order)) {
      for (let i = 0; i < qty; i++) {
        await evalJS(`document.querySelector('.item-btn[data-id="${id}"]').click()`);
      }
    }
    await evalJS(`document.getElementById('btn-submit').click()`);
    await sleep(200);
    assert.equal(await evalJS(`window.game.customers.current().state`), 'paying');

    const pay = await evalJS(`({ total: window.game.customers.current().total, cash: window.game.customers.current().cash })`);
    let need = pay.cash - pay.total;
    for (const d of [20000, 10000, 5000, 2000, 1000, 500]) {
      while (need >= d) {
        await evalJS(`document.querySelector('.change-btn.denom-${d}').click()`);
        need -= d;
      }
    }
    await evalJS(`document.getElementById('btn-pay-give').click()`);
    await sleep(200);
    // Saldo bertambah: harga pesanan + bonus gorengan Rp1.000 (dan auto-highlight mati secara default)
    assert.equal(await evalJS(`window.game.state.money`), moneyBefore + pay.total + 1000);
    assert.equal(await evalJS(`window.game.streak`), 1);
    assert.equal(await evalJS(`document.querySelectorAll('.item-btn.needed').length`), 0);
    for (const [id, qty] of Object.entries(order)) {
      assert.equal(await evalJS(`window.game.state.stock['${id}']`), stockBefore[id] - qty);
    }

    // 5b. v2.1.0: Uji tombol Kecepatan (1x -> 2x -> 3x -> 1x), Jam Ramai, Panggil Pelanggan, Pesanan Kontekstual & Combo x2!
    await evalJS(`document.getElementById('btn-speed').click()`);
    assert.equal(await evalJS(`window.game.settings.daySpeed`), 2);
    await evalJS(`document.getElementById('btn-speed').click()`);
    assert.equal(await evalJS(`window.game.settings.daySpeed`), 3);
    await evalJS(`document.getElementById('btn-speed').click()`);
    assert.equal(await evalJS(`window.game.settings.daySpeed`), 1);

    // Masuk ke Jam Ramai Cabang Sekolah (11:30) + Panggil Pelanggan Kontekstual
    await evalJS(`
      window.game.customers.reset();
      window.game.customers.spawnCount = 1;
      window.game.customers.spawnTimer = 999;
      window.game.state.clockMin = 11.5 * 60;
      window.game.update(0.05);
    `);
    assert.equal(await evalJS(`window.game.inRush`), true);
    assert.equal(await evalJS(`document.getElementById('hud-clock').classList.contains('rush')`), true);

    await evalJS(`document.getElementById('btn-call').click()`);
    assert.equal(await evalJS(`window.game.customers.queue.length`), 1);
    // Paksa pelanggan kedua membawa pesanan kontekstual kategori minuman bebas & tiba di kasir
    await evalJS(`
      const c2 = window.game.customers.queue[0];
      c2.isContextual = true;
      c2.contextual = { kind: 'category', allowed: ['air', 'kopi', 'susu'], qty: 2, label: 'Minuman Bebas', revealed: false };
      c2.line = 'Bang, haus berat! Pilihin minuman apa aja 2 biji!';
      c2.x = 350.2;
      window.game.update(0.05);
    `);
    await sleep(150);
    assert.equal(await evalJS(`!!document.querySelector('.order-chip.ctx')`), true);
    const moneyBefore2 = await evalJS(`window.game.state.money`);
    // Pilih 2 Air Mineral untuk pesanan kategori Minuman Bebas
    await evalJS(`document.querySelector('.item-btn[data-id="air"]').click()`);
    await evalJS(`document.querySelector('.item-btn[data-id="air"]').click()`);
    const expectedSale2 = await evalJS(`window.game.transactions.total()`);
    await evalJS(`document.getElementById('btn-submit').click()`);
    await sleep(150);
    assert.equal(await evalJS(`window.game.customers.current().state`), 'paying');
    const pay2 = await evalJS(`({ total: window.game.customers.current().total, cash: window.game.customers.current().cash })`);
    let need2 = pay2.cash - pay2.total;
    for (const d of [20000, 10000, 5000, 2000, 1000, 500]) {
      while (need2 >= d) {
        await evalJS(`document.querySelector('.change-btn.denom-${d}').click()`);
        need2 -= d;
      }
    }
    await evalJS(`document.getElementById('btn-pay-give').click()`);
    await sleep(180);
    // Streak naik jadi 2 -> dapat Gorengan (+1000) + Kontekstual (+500) + Jam Ramai (+400) + Combo x2 (+300) = +2200!
    assert.equal(await evalJS(`window.game.streak`), 2);
    assert.equal(await evalJS(`!document.getElementById('hud-streak').classList.contains('hidden')`), true);
    assert.equal(await evalJS(`window.game.state.money`), moneyBefore2 + expectedSale2 + 1000 + 500 + 400 + 300);

    // 5c. v2.2.0: Uji Kucing Oren, Sales Flash-Sale, dan Buku Kasbon
    const moneyBeforeCat = await evalJS(`window.game.state.money`);
    await evalJS(`window.game.spawnCat(); window.game.shooCat();`);
    assert.equal(await evalJS(`window.game.state.money`), moneyBeforeCat + 500);

    await evalJS(`window.game.spawnSales()`);
    await sleep(100);
    assert.equal(await evalJS(`!document.getElementById('btn-sales').classList.contains('hidden')`), true);
    await evalJS(`document.getElementById('btn-sales').click()`);
    await sleep(150);
    assert.equal(await evalJS(`window.game.ui.modalType`), 'sales');
    await evalJS(`document.querySelector('.sales-buy').click()`);
    await sleep(120);
    await evalJS(`window.game.ui.closeModal()`);

    // Uji permintaan Kasbon Gas LPG 3kg
    await evalJS(`
      const c3 = window.game.customers.callNext();
      c3.isContextual = false;
      c3.order = { gas: 1 };
      c3.x = 350.2;
      window.game.update(0.05);
    `);
    await sleep(120);
    await evalJS(`document.querySelector('.item-btn[data-id="gas"]').click()`);
    await evalJS(`
      const cur3 = window.game.customers.current();
      cur3.total = window.game.transactions.total(cur3.order);
      cur3.wantsKasbon = true;
      cur3.state = 'paying';
      window.game.ui.renderServe();
    `);
    await sleep(120);
    assert.equal(await evalJS(`!document.getElementById('kasbon-card').classList.contains('hidden')`), true);
    await evalJS(`document.getElementById('btn-kasbon-yes').click()`);
    await sleep(150);
    assert.equal(await evalJS(`window.game.state.kasbon.length`), 1);

    // 6. Tutup warung -> Laporan Harian memuat Setoran Cabang Pusat & Rekor Combo -> Hari 2
    await evalJS(`window.game.closeWarungEarly()`);
    await sleep(1100);
    assert.equal(await evalJS(`window.game.ui.modalType`), 'report');
    const hasBranchDeposit = await evalJS(`document.getElementById('modal-body').textContent.includes('Setoran Cabang Lain')`);
    const hasStreakReport = await evalJS(`document.getElementById('modal-body').textContent.includes('Rekor Combo Streak')`);
    assert.equal(hasBranchDeposit, true, 'Laporan harian harus menampilkan Setoran Cabang Lain');
    assert.equal(hasStreakReport, true, 'Laporan harian harus menampilkan Rekor Combo Streak');
    await shot('v2_05_report_branches');
    await evalJS(`document.querySelector('#modal-actions .primary').click()`);
    await sleep(200);
    assert.equal(await evalJS(`window.game.state.day`), 2);

    // 7. Reload -> Continue memuat cabang Sekolah & Hari 2
    await cdp('Page.reload');
    await sleep(600);
    await evalJS(`document.getElementById('menu-continue').click()`);
    await sleep(300);
    assert.equal(await evalJS(`window.game.state.day`), 2);
    assert.equal(await evalJS(`window.game.state.activeBranch`), 'sekolah');

    assert.equal(errors.length, 0, 'Console/page errors: ' + errors.join('; '));
    console.log('E2E PASS (v2.2.0): 8 Barang, Kasbon, Sales Flash-Sale, Kucing Oren, Combo, Jam Ramai & Cabang OK (0 error).');
  } finally {
    if (ws) ws.close();
    chrome.kill();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
