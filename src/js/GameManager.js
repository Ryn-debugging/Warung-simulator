/* ==========================================================
 * GameManager.js — Pengendali utama loop game, fase harian,
 * transaksi, QRIS, supplier, 12 upgrade, buka cabang,
 * pause, dan auto-save. (v2.0.0)
 * ========================================================== */
(function (global) {
  'use strict';
  const D = global.DATA;
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  class GameManager {
    constructor(canvas) {
      this.settings = SaveManager.loadSettings();
      this.audio = new AudioManager(this.settings);
      this.state = null;
      this.inventory = null;
      this.economy = null;
      this.transactions = null;
      this.customers = null;

      this.paused = false;
      this.closeDelay = 0;
      this.ownerMood = 'neutral';
      this.ownerMoodT = 0;
      this.streak = 0;
      this.callCooldown = 0;
      this.inRush = false;
      this.rushLabel = '';
      this.catEvent = null;
      this.catTimer = 22;
      this.salesOffer = null;
      this.salesDoneToday = false;
      this.salesCheckT = 8;
      this.lastClockMin = -1;
      this.lastTime = 0;

      this.renderer = new Renderer(canvas, this);
      this.ui = new UIManager(this);

      this.bindLifecycle();
      this.ui.showMenu();
      this.startLoop();
    }

    bindLifecycle() {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          this.audio.suspend();
          if (this.state) SaveManager.save(this.state);
          if (this.state && (this.state.phase === 'open' || this.state.phase === 'closing') && !this.ui.modalType) {
            this.ui.openPause();
          }
        } else {
          this.audio.resume();
        }
      });

      window.addEventListener('pagehide', () => {
        if (this.state) SaveManager.save(this.state);
      });

      const onBack = () => {
        if (!this.state) {
          if (this.ui.modalType) this.ui.closeModal();
          return;
        }
        if (this.ui.modalType === 'report') return;
        if (this.ui.modalType) this.ui.closeModal();
        else this.ui.openPause();
      };
      document.addEventListener('backbutton', onBack);
      if (global.Capacitor && global.Capacitor.Plugins && global.Capacitor.Plugins.App) {
        global.Capacitor.Plugins.App.addListener('backButton', onBack);
      }

      window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && this.state) onBack();
      });
    }

    isBlocked() {
      return this.paused || !!this.ui.modalType;
    }

    onModalChange(open) {
      this.paused = open;
    }

    applySettings() {
      this.audio.setVolumes(this.settings.music, this.settings.sfx);
      SaveManager.saveSettings(this.settings);
      if (this.state) this.ui.renderAll();
    }

    syncMusicTempo() {
      let mul = 1;
      if (this.inRush) mul += 0.16;
      if (this.streak >= 5) mul += 0.12;
      else if (this.streak >= 3) mul += 0.06;
      this.audio.setTempo(mul);
    }

    cycleSpeed() {
      const cur = this.settings.daySpeed || 1;
      const next = cur === 1 ? 2 : (cur === 2 ? 3 : 1);
      this.settings.daySpeed = next;
      this.applySettings();
      this.ui.toast('⏩ Tempo permainan ' + next + '× aktif!', 'info');
      return next;
    }

    callCustomer() {
      if (!this.state || this.state.phase !== 'open') return false;
      if (this.customers.queue.length >= this.customers.maxQueue()) {
        this.audio.sfx('ui');
        this.ui.toast('Antrean warung sudah penuh!', 'info');
        return false;
      }
      if (this.customers.queue.length > 0 && this.callCooldown > 0) {
        this.audio.sfx('ui');
        this.ui.toast('Tunggu ' + Math.ceil(this.callCooldown) + ' dtk lagi untuk panggil pelanggan.', 'info');
        return false;
      }
      const c = this.customers.callNext();
      if (!c) return false;
      this.callCooldown = D.CALL_COOLDOWN;
      this.audio.sfx('promo');
      this.renderer.hop();
      this.setOwnerMood('happy', 1.0);
      this.renderer.addFloat('📣 Mari mampir!', 312, 124, '#ffe066');
      this.ui.toast('📣 "' + pick(D.LINES.callPromo) + '"', 'ok');
      this.ui.renderAll();
      return true;
    }

    askClarification() {
      const cur = this.customers && this.customers.current();
      if (!cur || cur.state !== 'ordering' || !cur.isContextual || !cur.contextual || cur.contextual.revealed) {
        return false;
      }
      cur.contextual.revealed = true;
      cur.orderText = CustomerManager.orderText(cur.order);
      cur.patience = Math.max(5, cur.patience - cur.maxPatience * 0.08);
      this.audio.sfx('ui');
      const hintLine = pick(D.LINES.contextualHint).replace('{detail}', cur.orderText);
      this.say(cur, hintLine);
      this.customers.emote(cur, '💡', 1.8);
      this.ui.renderServe();
      return true;
    }

    breakStreak() {
      if (this.streak >= 2) {
        this.audio.sfx('comboBreak');
        this.renderer.addFloat('Combo x' + this.streak + ' Putus!', 312, 120, '#ff8a65');
      }
      this.streak = 0;
      this.syncMusicTempo();
      this.ui.renderHUD();
    }

    setOwnerMood(mood, dur) {
      this.ownerMood = mood;
      this.ownerMoodT = dur || 1.2;
    }

    // ---------- Mulai / Lanjut / Menu ----------
    initManagers(state) {
      SaveManager.syncActiveUpgrades(state);
      this.state = state;
      this.inventory = new InventoryManager(state);
      this.economy = new EconomyManager(state);
      this.transactions = new TransactionManager(state, this.inventory, this.economy);
      this.customers = new CustomerManager(this);
      this.closeDelay = 0;
      this.streak = 0;
      this.callCooldown = 0;
      this.catEvent = null;
      this.catTimer = 22;
      this.salesOffer = null;
      this.salesDoneToday = false;
      this.salesCheckT = 8;
      const rush = state.phase === 'open' ? D.getRushWindow(state.activeBranch, state.clockMin) : null;
      this.inRush = !!rush;
      this.rushLabel = rush ? rush.label : '';
      this.syncMusicTempo();
      this.lastClockMin = Math.floor(state.clockMin);
    }

    requestNewGame() {
      if (SaveManager.hasSave()) {
        this.ui.openConfirm(
          'Mulai Permainan Baru?',
          'Progres warung dan seluruh cabang yang tersimpan akan diganti dengan warung baru dari Hari 1.',
          () => this.startNewGame()
        );
      } else {
        this.startNewGame();
      }
    }

    startNewGame() {
      const state = SaveManager.createNewState();
      this.initManagers(state);
      this.economy.startDay();
      SaveManager.save(state);
      this.audio.startMusic();
      this.ui.showGame();
      this.ui.toast('Selamat datang di Warung Berkah! Cek stok lalu tekan Buka Warung.', 'ok');
    }

    continueGame() {
      const res = SaveManager.load();
      if (!res.ok) {
        this.ui.toast('Gagal memuat data: ' + res.error, 'err');
        this.ui.showMenu();
        return;
      }
      const state = res.state;
      if (state.phase === 'closing') {
        state.phase = 'prep';
        state.clockMin = D.DAY.openHour * 60;
      }
      this.initManagers(state);
      if (!state.today) this.economy.startDay();
      this.audio.startMusic();
      this.ui.showGame();
      if (state.phase === 'open') {
        this.customers.spawnTimer = 1.4;
        this.ui.toast('Melanjutkan Hari ' + state.day + ' di ' + D.branchById(state.activeBranch).name + '!', 'ok');
      } else {
        this.checkSoftlockRescue();
        this.ui.toast('Selamat pagi, Hari ' + state.day + '!', 'ok');
      }
    }

    returnToMenu() {
      this.audio.setTempo(1);
      this.audio.stopMusic();
      this.state = null;
      this.customers = null;
      this.streak = 0;
      this.inRush = false;
      this.catEvent = null;
      this.salesOffer = null;
      this.ui.showMenu();
    }

    // ---------- Siklus Hari ----------
    openWarung() {
      if (!this.state || this.state.phase !== 'prep') return;
      if (this.inventory.totalStock() <= 0) {
        this.audio.sfx('error');
        this.ui.toast('Stok warung kosong! Belanja di Supplier dulu ya.', 'warn');
        this.ui.openSupplier();
        return;
      }
      this.state.phase = 'open';
      this.state.clockMin = D.DAY.openHour * 60;
      this.streak = 0;
      this.callCooldown = 0;
      this.inRush = false;
      this.rushLabel = '';
      this.catEvent = null;
      this.catTimer = 20 + Math.random() * 14;
      this.salesOffer = null;
      this.salesDoneToday = false;
      this.salesCheckT = 6;
      this.syncMusicTempo();
      this.customers.reset();
      this.customers.spawnTimer = 1.0;
      this.transactions.clear();
      this.audio.sfx('shutter');
      SaveManager.save(this.state);
      this.ui.renderAll();
      const br = D.branchById(this.state.activeBranch);
      this.ui.toast(br.name + ' dibuka! Jaga 🔥 Combo & waspadai 🐈 Kucing Oren!', 'ok');
    }

    closeWarungEarly() {
      if (!this.state || this.state.phase !== 'open') return;
      this.state.phase = 'closing';
      this.inRush = false;
      this.rushLabel = '';
      this.catEvent = null;
      this.salesOffer = null;
      this.syncMusicTempo();
      this.closeDelay = 0.8;
      this.ui.renderAll();
      this.ui.toast('Warung mulai ditutup. Selesaikan pelanggan yang tersisa.', 'info');
    }

    rollEvent(day) {
      if (day <= 1) return { id: 'normal', itemId: null, borongDone: false };
      const total = D.EVENTS.reduce((s, e) => s + e.weight, 0);
      let r = Math.random() * total;
      let chosen = D.EVENTS[0];
      for (const e of D.EVENTS) { r -= e.weight; if (r <= 0) { chosen = e; break; } }
      return {
        id: chosen.id,
        itemId: chosen.id === 'diskon' ? pick(D.ITEMS).id : null,
        borongDone: false,
      };
    }

    finishDay() {
      const s = this.state;
      this.transactions.clear();
      this.customers.reset();
      this.streak = 0;
      this.callCooldown = 0;
      this.inRush = false;
      this.rushLabel = '';
      this.catEvent = null;
      this.salesOffer = null;
      this.syncMusicTempo();
      const report = this.economy.closeDay();

      s.day += 1;
      s.phase = 'prep';
      s.clockMin = D.DAY.openHour * 60;
      s.event = this.rollEvent(s.day);
      this.economy.startDay();
      SaveManager.save(s);

      this.audio.sfx('shutter');
      setTimeout(() => this.audio.sfx('day'), 250);
      this.ui.openReport(report);
      this.ui.renderHUD();
      this.ui.el.day.textContent = 'Hari ' + report.day;
    }

    nextDay() {
      this.ui.closeModal();
      const kasbonRes = this.economy.collectDueKasbon();
      if (kasbonRes.paidCount > 0) {
        this.audio.sfx('cash');
        this.ui.toast(
          '📒 ' + kasbonRes.paidCount + ' tetangga lunasi kasbon (+' + D.formatRp(kasbonRes.totalPaid + kasbonRes.tipTotal) + ')!',
          'ok'
        );
        SaveManager.save(this.state);
      } else if (kasbonRes.delayedNames.length > 0) {
        this.ui.toast('📒 ' + kasbonRes.delayedNames[0] + ' minta tunda bayar kasbon besok.', 'warn');
        SaveManager.save(this.state);
      }
      this.checkSoftlockRescue();
      this.ui.renderAll();
      const ev = this.state.event;
      if (ev.id !== 'normal') {
        const def = D.EVENTS.find((e) => e.id === ev.id);
        let msg = def.desc;
        if (ev.id === 'diskon' && ev.itemId) msg = msg.replace('{item}', D.itemById(ev.itemId).name);
        this.ui.toast(def.name + ': ' + msg, 'info');
      } else if (kasbonRes.paidCount === 0) {
        this.ui.toast('Hari ' + this.state.day + ' dimulai! Bisa pindah/buka cabang sebelum buka warung.', 'ok');
      }
    }

    checkSoftlockRescue() {
      if (!this.state) return;
      const minCost = Math.min.apply(null, D.ITEMS.map((it) => this.inventory.buyPrice(it.id)));
      if (this.inventory.totalStock() === 0 && this.state.money < minCost) {
        const aid = 15000;
        this.state.money += aid;
        SaveManager.save(this.state);
        this.ui.toast('Modal menipis! Pak RT memberi bantuan modal ' + D.formatRp(aid) + '.', 'ok');
      }
    }

    // ---------- Interaksi Pelanggan & Transaksi ----------
    say(c, text) {
      c.activeLine = text;
      if (this.customers && c === this.customers.current()) this.ui.renderServe();
    }

    onCustomerArrive(c) {
      this.audio.sfx('bell');
      c.activeLine = c.line;
      this.setOwnerMood('neutral', 0);
      this.ui.renderServe();
    }

    onTapCustomer(c) {
      this.audio.sfx('ui');
      const cur = this.customers.current();
      if (c === cur) {
        if (c.state === 'ordering') {
          this.say(c, c.line);
          this.customers.emote(c, '💬', 1.6);
        } else if (c.state === 'paying') {
          this.say(c, c.isQris
            ? 'Saya bayar lewat QRIS ya Bang, pas ' + D.formatRp(c.total) + '.'
            : 'Total ' + D.formatRp(c.total) + ', ini uang saya ' + D.formatRp(c.cash) + ' ya Bang.');
        }
      } else {
        this.customers.emote(c, '💬', 1.6);
        this.ui.toast(c.name + ': "' + pick(D.LINES.waiting) + '"', 'info');
      }
    }

    pickItem(id, fromCanvas) {
      if (!this.state || (this.state.phase !== 'open' && this.state.phase !== 'closing')) return;
      const cur = this.customers.current();
      if (!cur) {
        this.audio.sfx('ui');
        this.ui.toast('Belum ada pelanggan di meja kasir.', 'info');
        return;
      }
      if (cur.state === 'paying') {
        this.audio.sfx('ui');
        this.ui.toast('Pesanan sudah pas! Tinggal selesaikan pembayaran.', 'info');
        return;
      }
      const res = this.transactions.add(id);
      const it = D.itemById(id);
      if (!res.ok) {
        this.audio.sfx('error');
        this.ui.toast('Stok ' + it.name + ' habis! Beli di 📦 Supplier.', 'err');
        return;
      }
      this.audio.sfx('pick');
      this.renderer.hop();
      this.renderer.flashShelf(id);
      const pos = this.renderer.itemCenter(id);
      this.renderer.addFloat('+1 ' + it.name.split(' ')[0], pos.x, pos.y, '#ffe066');
      if (fromCanvas) this.setOwnerMood('neutral', 0.2);
      this.ui.renderServe();
    }

    removeFromCart(id) {
      if (!this.transactions.removeOne(id)) return;
      this.audio.sfx('remove');
      this.ui.renderServe();
    }

    clearCart() {
      if (this.transactions.isEmpty()) return;
      this.transactions.clear();
      this.audio.sfx('remove');
      this.ui.renderServe();
    }

    submitOrder() {
      const cur = this.customers.current();
      if (!cur || cur.state !== 'ordering') return;
      const ctxCheck = cur.isContextual ? this.transactions.checkContextual(cur.contextual) : null;
      const check = ctxCheck || this.transactions.checkOrder(cur.order);
      if (!check.match) {
        this.audio.sfx('wrong');
        cur.mistakes += 1;
        this.state.today.wrong += 1;
        this.breakStreak();
        cur.patience = Math.max(4, cur.patience - cur.maxPatience * 0.12);
        let hintText = '';
        if (check.hint) {
          hintText = check.hint;
        } else if (cur.isContextual && cur.contextual && !cur.contextual.revealed) {
          const targetUnits = Object.keys(cur.order).reduce((s, id) => s + cur.order[id], 0);
          hintText = 'baca lagi ucapan saya, total ' + targetUnits + ' barang — atau tekan 💡 Tanya';
        } else {
          const hints = [];
          if (check.missing && check.missing.length) {
            hints.push('kurang ' + check.missing.map((m) => D.itemById(m.id).name + ' ' + m.qty).join(', '));
          }
          if (check.extra && check.extra.length) {
            hints.push('kelebihan ' + check.extra.map((x) => D.itemById(x.id).name + ' ' + x.qty).join(', '));
          }
          hintText = hints.join('; ');
        }
        this.say(cur, pick(D.LINES.wrong) + (hintText ? ' (' + hintText + ')' : ''));
        this.customers.emote(cur, '❓', 2.2);
        this.setOwnerMood('angry', 0.9);
        this.renderer.addFloat('Salah pesanan!', cur.x, cur.y - 54, '#ff8a65');
        return;
      }

      // Kunci pilihan barang pemain bila pesanan fleksibel (kategori / budget)
      if (ctxCheck) {
        cur.order = Object.assign({}, this.transactions.cart);
        cur.orderText = CustomerManager.orderText(cur.order);
      }

      if (!this.transactions.canFulfill(cur.order)) {
        this.audio.sfx('error');
        this.ui.toast('Stok tidak cukup! Cek 📦 Supplier.', 'err');
        return;
      }

      cur.total = this.transactions.total(cur.order);
      const hasQris = !!(this.state.globalUpgrades && this.state.globalUpgrades.qris);
      const pay = TransactionManager.makePayment(cur.total, Math.random, cur.type, hasQris);
      cur.cash = pay.cash;
      cur.isQris = pay.isQris;
      cur.wantsKasbon = !cur.isQris
        && !cur.isContextual
        && !cur.allowNoKasbon
        && (cur.type === 'biasa' || cur.type === 'ibu')
        && this.state.day >= 1
        && Math.random() < 0.14;
      cur.changeGiven = 0;
      cur.state = 'paying';
      this.audio.sfx('ui');
      const need = cur.cash - cur.total;
      if (cur.wantsKasbon) {
        this.say(cur, pick(D.LINES.kasbonAsk).replace('{total}', D.formatRp(cur.total)));
        this.customers.emote(cur, '📒', 2.4);
      } else if (cur.isQris) {
        this.say(cur, pick(D.LINES.qris).replace('{total}', D.formatRp(cur.total)));
      } else {
        this.say(
          cur,
          need === 0
            ? 'Pas ya Bang, total ' + D.formatRp(cur.total) + '. Ini uang pasnya!'
            : 'Total ' + D.formatRp(cur.total) + ' ya. Ini uangnya ' + D.formatRp(cur.cash) + ', Bang.'
        );
      }
      this.ui.renderServe();
    }

    approveKasbon() {
      const cur = this.customers.current();
      if (!cur || cur.state !== 'paying' || !cur.wantsKasbon) return false;
      if (!this.transactions.canFulfill(cur.order)) {
        this.audio.sfx('error');
        this.ui.toast('Stok tidak cukup!', 'err');
        return false;
      }
      let cogs = 0;
      for (const id in cur.order) cogs += this.inventory.remove(id, cur.order[id]);
      this.transactions.clear();
      this.economy.addKasbon(cur.name, cur.total, cogs, cur.order);
      this.economy.changeReputation(2);
      this.state.today.served += 1;

      this.audio.sfx('kasbon');
      this.renderer.hop();
      this.setOwnerMood('happy', 1.2);
      this.customers.emote(cur, '📒', 2.2);
      this.renderer.addFloat('📒 Kasbon ' + D.formatRp(cur.total), 336, 144, '#fde68a');
      this.say(cur, pick(D.LINES.kasbonGiven));
      this.customers.leave(cur, 'happy');
      this.ui.toast('📒 Kasbon ' + cur.name + ' (' + D.formatRp(cur.total) + ') dicatat untuk besok.', 'info');
      SaveManager.save(this.state);
      this.ui.renderAll();
      return true;
    }

    denyKasbon() {
      const cur = this.customers.current();
      if (!cur || cur.state !== 'paying' || !cur.wantsKasbon) return false;
      this.transactions.clear();
      this.economy.changeReputation(-1);
      this.audio.sfx('ui');
      this.customers.emote(cur, '😔', 2.0);
      this.renderer.addFloat('-1 Rep', cur.x, cur.y - 54, '#ff9f43');
      this.say(cur, pick(D.LINES.kasbonDenied));
      this.customers.leave(cur, 'neutral');
      SaveManager.save(this.state);
      this.ui.renderAll();
      return true;
    }

    addChange(val) {
      const cur = this.customers.current();
      if (!cur || cur.state !== 'paying') return;
      if (cur.changeGiven + val > 200000) return;
      cur.changeGiven += val;
      this.audio.sfx('coin');
      this.ui.renderServe();
    }

    resetChange() {
      const cur = this.customers.current();
      if (!cur || cur.state !== 'paying') return;
      cur.changeGiven = 0;
      this.audio.sfx('remove');
      this.ui.renderServe();
    }

    giveChange() {
      const cur = this.customers.current();
      if (!cur || cur.state !== 'paying') return;
      const need = cur.cash - cur.total;
      const status = TransactionManager.checkChange(need, cur.changeGiven);

      if (status === 'short') {
        this.audio.sfx('wrong');
        cur.changeTries += 1;
        this.breakStreak();
        cur.patience = Math.max(4, cur.patience - cur.maxPatience * 0.1);
        this.say(cur, pick(D.LINES.changeShort));
        this.customers.emote(cur, '🤨', 2.0);
        this.renderer.addFloat('Kembalian kurang!', cur.x, cur.y - 54, '#ff8a65');
        return;
      }

      const sale = this.transactions.finalize(cur.order);
      if (!sale.ok) {
        this.audio.sfx('error');
        this.ui.toast('Transaksi gagal: stok tidak mencukupi.', 'err');
        return;
      }

      let line = pick(D.LINES.success);
      if (status === 'over') {
        this.breakStreak();
        const excess = cur.changeGiven - need;
        const honest = (cur.type === 'biasa' || cur.type === 'ibu') && Math.random() < 0.4;
        if (honest) {
          line = pick(D.LINES.honest);
          this.ui.toast(cur.name + ' jujur mengembalikan kelebihan ' + D.formatRp(excess) + '!', 'ok');
        } else {
          this.economy.spend(excess, 'change');
          line = pick(D.LINES.changeOver);
          this.ui.toast('Kelebihan kembalian ' + D.formatRp(excess) + ' dibawa pelanggan!', 'warn');
        }
      }

      const clean = cur.mistakes === 0 && cur.changeTries === 0 && status === 'exact';
      const patienceRatio = cur.patience / cur.maxPatience;
      if (clean && patienceRatio >= 0.3) {
        this.streak += 1;
        this.economy.recordStreak(this.streak);
        this.syncMusicTempo();
      } else if (clean) {
        // Dilayani tepat tapi terlalu lambat: streak tertahan/reset tanpa penalti
        this.streak = 0;
        this.syncMusicTempo();
      }

      let extraEarn = 0;
      if (this.state.upgrades.kasir && clean) {
        extraEarn += 500;
        this.economy.earn(500, 0);
        this.renderer.addFloat('Tip +Rp500', 312, 134, '#ffe066');
      }
      if (this.state.upgrades.gorengan) {
        extraEarn += D.GORENGAN_BONUS;
        this.economy.earn(D.GORENGAN_BONUS, 0);
        this.renderer.addFloat('+Rp1.000 Gorengan', 352, 132, '#ffb74d');
      }

      // Bonus Pesanan Kontekstual tanpa salah & tanpa minta bocoran
      if (cur.isContextual && cur.contextual && !cur.contextual.revealed && cur.mistakes === 0) {
        extraEarn += D.CONTEXTUAL_BONUS;
        this.economy.earn(D.CONTEXTUAL_BONUS, 0);
        this.state.today.contextualBonusTotal = (this.state.today.contextualBonusTotal || 0) + D.CONTEXTUAL_BONUS;
        this.renderer.addFloat('🧠 Cerdas +' + D.formatRp(D.CONTEXTUAL_BONUS), 296, 118, '#c4b5fd');
      }

      // Bonus Jam Ramai (Rush Hour)
      if (this.inRush) {
        extraEarn += D.RUSH_BONUS;
        this.economy.earn(D.RUSH_BONUS, 0);
        this.state.today.rushBonusTotal = (this.state.today.rushBonusTotal || 0) + D.RUSH_BONUS;
        this.renderer.addFloat('⚡ Ramai +' + D.formatRp(D.RUSH_BONUS), 356, 116, '#80d8ff');
      }

      // Bonus Combo Streak (mulai dari x2)
      const cBonus = clean ? D.comboBonus(this.streak) : 0;
      if (cBonus > 0) {
        extraEarn += cBonus;
        this.economy.earn(cBonus, 0);
        this.state.today.comboBonusTotal = (this.state.today.comboBonusTotal || 0) + cBonus;
        const streakTag = this.streak >= 5 ? '⚡ ON FIRE x' : '🔥 Combo x';
        this.renderer.addFloat(streakTag + this.streak + ' +' + D.formatRp(cBonus), 316, 102, '#ffab40');
        setTimeout(() => this.audio.sfx('combo', this.streak), 200);
        if (this.streak >= 3) {
          // Pelanggan di antrean ikut semangat melihat pelayanan kilat
          this.customers.queue.forEach((q) => {
            if (q !== cur) q.patience = Math.min(q.maxPatience, q.patience + q.maxPatience * 0.08);
          });
        }
      }

      const fast = patienceRatio > 0.6 && cur.mistakes === 0;
      const repGain = (fast ? 3 : 2) + (clean && this.streak >= 4 ? 1 : 0);
      this.economy.changeReputation(repGain);
      this.state.today.served += 1;

      this.audio.sfx('cash');
      setTimeout(() => this.audio.sfx('success'), 140);
      this.renderer.hop();
      this.setOwnerMood('happy', 1.4);
      this.customers.emote(cur, this.streak >= 4 ? '🤩' : '😊', 2.4);
      this.renderer.addFloat('+' + D.formatRp(sale.total + extraEarn), 348, 150, '#7bf08b');
      this.say(cur, line);
      this.customers.leave(cur, 'happy');

      SaveManager.save(this.state);
      this.ui.renderAll();
    }

    declareOutOfStock() {
      const cur = this.customers.current();
      if (!cur || cur.state !== 'ordering') return;
      const canDo = cur.isContextual
        ? this.transactions.canFulfillContextual(cur.contextual, cur.order)
        : this.transactions.canFulfill(cur.order);
      if (canDo) {
        this.audio.sfx('wrong');
        this.breakStreak();
        cur.patience = Math.max(4, cur.patience - cur.maxPatience * 0.15);
        this.say(cur, pick(D.LINES.lie));
        this.customers.emote(cur, '😠', 2.0);
        this.renderer.addFloat('Barang ada di rak!', cur.x, cur.y - 54, '#ff8a65');
        return;
      }
      this.audio.sfx('error');
      this.transactions.clear();
      this.state.today.outOfStock += 1;
      this.economy.changeReputation(-2);
      this.say(cur, pick(D.LINES.outOfStock));
      this.customers.emote(cur, '😞', 2.2);
      this.renderer.addFloat('-2 Rep', cur.x, cur.y - 54, '#ff9f43');
      this.customers.leave(cur, 'neutral');
      SaveManager.save(this.state);
      this.ui.renderAll();
    }

    onPatienceOut(c) {
      const isCur = c === this.customers.current() || c === this.customers.queue[0];
      this.audio.sfx('angry');
      this.state.today.angry += 1;
      this.breakStreak();
      this.economy.changeReputation(-4);
      if (isCur) this.transactions.clear();
      this.say(c, pick(D.LINES.angry));
      this.customers.emote(c, '😡', 2.5);
      this.setOwnerMood('angry', 1.2);
      this.renderer.addFloat('-4 Rep', c.x, c.y - 54, '#ff6b6b');
      this.customers.leave(c, 'angry');
      SaveManager.save(this.state);
      this.ui.renderAll();
    }

    // ---------- Supplier, Upgrade & Cabang Warung (v2.0.0) ----------
    buyStockBatch(qtyMap) {
      let totalCost = 0;
      let totalUnits = 0;
      for (const it of D.ITEMS) {
        const q = qtyMap[it.id] || 0;
        if (q < 0 || q > this.inventory.spaceFor(it.id)) return false;
        totalCost += q * this.inventory.buyPrice(it.id);
        totalUnits += q;
      }
      if (totalUnits <= 0 || !this.economy.canAfford(totalCost)) {
        this.audio.sfx('error');
        return false;
      }
      this.economy.spend(totalCost, 'stock');
      for (const it of D.ITEMS) {
        const q = qtyMap[it.id] || 0;
        if (q > 0) this.inventory.add(it.id, q, this.inventory.buyPrice(it.id));
      }
      this.audio.sfx('buy');
      this.ui.toast('Stok +' + totalUnits + ' barang dibeli (' + D.formatRp(totalCost) + ').', 'ok');
      SaveManager.save(this.state);
      this.ui.renderAll();
      return true;
    }

    buyUpgrade(id, isGlobal) {
      if (isGlobal) {
        const u = D.GLOBAL_UPGRADES.find((x) => x.id === id);
        if (!u || this.state.globalUpgrades[id]) return false;
        if (!this.economy.spend(u.cost, 'upgrade')) {
          this.audio.sfx('error');
          this.ui.toast('Saldo belum cukup untuk ' + u.name + '.', 'err');
          return false;
        }
        this.state.globalUpgrades[id] = true;
        if (id === 'wifi') this.economy.changeReputation(4);
        this.audio.sfx('success');
        this.ui.toast('Upgrade jaringan "' + u.name + '" aktif di semua cabang!', 'ok');
        SaveManager.save(this.state);
        this.ui.renderAll();
        return true;
      }

      const u = D.UPGRADES.find((x) => x.id === id);
      if (!u || this.state.upgrades[id]) return false;
      if (!this.economy.spend(u.cost, 'upgrade')) {
        this.audio.sfx('error');
        this.ui.toast('Saldo belum cukup untuk ' + u.name + '.', 'err');
        return false;
      }
      this.state.branches[this.state.activeBranch].upgrades[id] = true;
      SaveManager.syncActiveUpgrades(this.state);
      if (id === 'papan') this.economy.changeReputation(5);
      this.audio.sfx('success');
      const br = D.branchById(this.state.activeBranch);
      this.ui.toast('Upgrade "' + u.name + '" dipasang di ' + br.shortName + '!', 'ok');
      SaveManager.save(this.state);
      this.ui.renderAll();
      return true;
    }

    unlockBranch(branchId) {
      const br = D.branchById(branchId);
      const bData = this.state.branches[branchId];
      if (!br || !bData || bData.unlocked) return false;
      if (this.state.reputation < br.minRep) {
        this.audio.sfx('error');
        this.ui.toast('Butuh Reputasi minimal ' + br.minRep + ' untuk membuka ' + br.name + '.', 'err');
        return false;
      }
      if (!this.economy.spend(br.cost, 'branch')) {
        this.audio.sfx('error');
        this.ui.toast('Saldo belum cukup untuk membuka ' + br.name + '.', 'err');
        return false;
      }
      bData.unlocked = true;
      this.economy.changeReputation(3);
      this.audio.sfx('day');
      this.ui.toast('Selamat! ' + br.name + ' resmi dibuka (+3 Rep)!', 'ok');
      SaveManager.save(this.state);
      this.ui.renderAll();
      return true;
    }

    switchBranch(branchId) {
      const bData = this.state.branches[branchId];
      if (!bData || !bData.unlocked || this.state.activeBranch === branchId) return false;
      if (this.state.phase !== 'prep') {
        this.audio.sfx('error');
        this.ui.toast('Pindah jaga cabang hanya bisa saat Persiapan Pagi (sebelum buka warung).', 'warn');
        return false;
      }
      this.state.activeBranch = branchId;
      SaveManager.syncActiveUpgrades(this.state);
      this.audio.sfx('shutter');
      const br = D.branchById(branchId);
      this.ui.toast('Berpindah ke ' + br.name + '!', 'ok');
      SaveManager.save(this.state);
      this.ui.renderAll();
      return true;
    }

    // ---------- Gangguan Kucing Oren & Sales Keliling (v2.2.0) ----------
    spawnCat() {
      if (this.catEvent) return null;
      const spots = [{ x: 168, y: 160 }, { x: 248, y: 158 }, { x: 356, y: 156 }];
      const p = pick(spots);
      this.catEvent = { x: p.x, y: p.y, timer: D.CAT_DURATION, maxTimer: D.CAT_DURATION };
      this.audio.sfx('meow');
      this.ui.toast('🐈 Meong! Kucing Oren mengincar stok! Tap kucingnya!', 'warn');
      return this.catEvent;
    }

    shooCat() {
      if (!this.catEvent) return false;
      const cx = this.catEvent.x, cy = this.catEvent.y;
      this.catEvent = null;
      this.audio.sfx('shoo');
      this.economy.earn(D.CAT_TIP, 0);
      this.state.today.catTipTotal = (this.state.today.catTipTotal || 0) + D.CAT_TIP;
      this.economy.changeReputation(1);
      this.renderer.hop();
      this.setOwnerMood('happy', 1.0);
      this.renderer.addFloat('🐈 Husss! +' + D.formatRp(D.CAT_TIP), cx, cy - 16, '#ffe066');
      this.ui.toast('🐈 Kucing Oren diusir! Warung rapi (+' + D.formatRp(D.CAT_TIP) + ' & +1 Rep)', 'ok');
      this.ui.renderHUD();
      return true;
    }

    onCatSteal() {
      const cat = this.catEvent;
      this.catEvent = null;
      if (!cat) return;
      this.audio.sfx('angry');
      const targets = ['keripik', 'mie', 'susu', 'air'].filter((id) => this.inventory.stock(id) > 0);
      if (targets.length) {
        const stolenId = pick(targets);
        this.inventory.remove(stolenId, 1);
        const it = D.itemById(stolenId);
        this.renderer.addFloat('🐈 Nyolong ' + it.name.split(' ')[0] + '!', cat.x, cat.y - 16, '#ff8a65');
        this.ui.toast('🐈 Yah! Kucing Oren kabur membawa 1 ' + it.name + '!', 'err');
      } else {
        this.economy.spend(1000, 'change');
        this.renderer.addFloat('🐈 -Rp1.000', cat.x, cat.y - 16, '#ff8a65');
        this.ui.toast('🐈 Kucing Oren mengacak-acak warung (-Rp1.000)!', 'err');
      }
      SaveManager.save(this.state);
      this.ui.renderAll();
    }

    spawnSales() {
      if (this.salesOffer || !this.state) return null;
      const eligible = D.ITEMS.filter((it) => this.inventory.spaceFor(it.id) >= 3);
      if (!eligible.length) return null;
      const pool = eligible.slice().sort(() => Math.random() - 0.5).slice(0, 2);
      const items = pool.map((it) => ({
        id: it.id,
        name: it.name,
        normalBuy: this.inventory.buyPrice(it.id),
        price: Math.max(500, Math.round((it.buy * (1 - D.SALES_DISCOUNT)) / 100) * 100),
      }));
      this.salesOffer = { items, timer: 22 };
      this.salesDoneToday = true;
      this.audio.sfx('bell');
      this.ui.toast('🚚 Sales Keliling datang! Diskon 45% terbatas — tap 🚚 di atas!', 'warn');
      this.ui.renderHUD();
      return this.salesOffer;
    }

    buySalesItem(id, qty) {
      if (!this.salesOffer) return false;
      const offer = this.salesOffer.items.find((x) => x.id === id);
      if (!offer || qty <= 0) return false;
      const space = this.inventory.spaceFor(id);
      const actualQty = Math.min(qty, space);
      if (actualQty <= 0) {
        this.audio.sfx('error');
        this.ui.toast('Rak ' + offer.name + ' sudah penuh!', 'warn');
        return false;
      }
      const cost = offer.price * actualQty;
      if (!this.economy.spend(cost, 'stock')) {
        this.audio.sfx('error');
        this.ui.toast('Saldo tidak cukup!', 'err');
        return false;
      }
      this.inventory.add(id, actualQty, offer.price);
      this.audio.sfx('buy');
      this.ui.toast('🚚 Flash-Sale: +' + actualQty + ' ' + offer.name + ' (' + D.formatRp(cost) + ')!', 'ok');
      SaveManager.save(this.state);
      this.ui.renderAll();
      return true;
    }

    // ---------- Loop utama ----------
    startLoop() {
      const tick = (now) => {
        const dt = this.lastTime ? Math.min(0.1, (now - this.lastTime) / 1000) : 0.016;
        this.lastTime = now;
        this.update(dt);
        this.renderer.render(dt);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }

    update(dt) {
      if (this.ownerMoodT > 0) {
        this.ownerMoodT -= dt;
        if (this.ownerMoodT <= 0) this.ownerMood = 'neutral';
      }
      if (!this.state || this.isBlocked()) return;

      if (this.callCooldown > 0) {
        const prevReady = this.callCooldown <= 0;
        this.callCooldown = Math.max(0, this.callCooldown - dt);
        if (!prevReady && this.callCooldown === 0) this.ui.renderHUD();
      }

      const s = this.state;
      if (s.phase === 'open') {
        const minPerSec = ((D.DAY.closeHour - D.DAY.openHour) * 60) / D.DAY.realSeconds;
        s.clockMin += minPerSec * (this.settings.daySpeed || 1) * dt;
        if (s.clockMin >= D.DAY.closeHour * 60) {
          s.clockMin = D.DAY.closeHour * 60;
          s.phase = 'closing';
          this.inRush = false;
          this.rushLabel = '';
          this.catEvent = null;
          this.salesOffer = null;
          this.syncMusicTempo();
          this.closeDelay = 0.9;
          this.ui.renderAll();
          this.ui.toast('Jam 20:00 — Jam tutup! Layani pelanggan terakhir.', 'info');
        } else {
          const rush = D.getRushWindow(s.activeBranch, s.clockMin);
          const nowRush = !!rush;
          if (nowRush !== this.inRush) {
            this.inRush = nowRush;
            this.rushLabel = rush ? rush.label : '';
            this.syncMusicTempo();
            if (nowRush) {
              this.audio.sfx('rush');
              this.ui.toast('⚡ JAM RAMAI: ' + rush.label + ' (Bonus +' + D.formatRp(D.RUSH_BONUS) + '/transaksi!)', 'warn');
            }
            this.ui.renderHUD();
          }
          const m = Math.floor(s.clockMin);
          if (m !== this.lastClockMin) {
            this.lastClockMin = m;
            this.ui.renderHUD();
          }
        }

        // Kucing Oren: muncul berkala & mencuri bila tidak diusir
        if (this.catEvent) {
          this.catEvent.timer -= dt;
          if (this.catEvent.timer <= 0) this.onCatSteal();
        } else {
          this.catTimer -= dt;
          if (this.catTimer <= 0) {
            this.catTimer = 28 + Math.random() * 24;
            this.spawnCat();
          }
        }

        // Sales Keliling Flash-Sale tengah hari
        if (this.salesOffer) {
          this.salesOffer.timer -= dt;
          if (this.salesOffer.timer <= 0) {
            this.salesOffer = null;
            this.ui.renderHUD();
          }
        } else if (!this.salesDoneToday && s.clockMin >= 10.5 * 60 && s.clockMin <= 16.0 * 60) {
          this.salesCheckT -= dt;
          if (this.salesCheckT <= 0) {
            this.salesCheckT = 10;
            if (Math.random() < 0.65) this.spawnSales();
          }
        }

        this.customers.update(dt);
      } else if (s.phase === 'closing') {
        this.customers.update(dt);
        if (this.customers.queue.length === 0) {
          this.closeDelay -= dt;
          if (this.closeDelay <= 0) this.finishDay();
        }
      }
    }
  }

  global.GameManager = GameManager;
})(typeof window !== 'undefined' ? window : globalThis);
