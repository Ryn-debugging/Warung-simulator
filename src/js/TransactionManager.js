/* ==========================================================
 * TransactionManager.js — Keranjang, pemeriksaan pesanan,
 * pembayaran dan kembalian. (PRD 5.2)
 * ========================================================== */
(function (global) {
  'use strict';
  const D = global.DATA || (typeof require !== 'undefined' ? require('./data.js') : null);

  class TransactionManager {
    constructor(state, inventory, economy) {
      this.state = state;
      this.inventory = inventory;
      this.economy = economy;
      this.cart = {};
    }

    inCart(id) { return this.cart[id] || 0; }

    isEmpty() { return Object.keys(this.cart).length === 0; }

    /** Tambah 1 barang ke keranjang; gagal bila stok tidak cukup. */
    add(id) {
      if (!D.itemById(id)) return { ok: false, reason: 'unknown' };
      if (this.inventory.stock(id) - this.inCart(id) <= 0) return { ok: false, reason: 'stock' };
      this.cart[id] = this.inCart(id) + 1;
      return { ok: true };
    }

    removeOne(id) {
      if (!this.cart[id]) return false;
      this.cart[id] -= 1;
      if (this.cart[id] <= 0) delete this.cart[id];
      return true;
    }

    clear() { this.cart = {}; }

    total(cart) {
      const c = cart || this.cart;
      let sum = 0;
      for (const id in c) sum += this.inventory.sellPrice(id) * c[id];
      return sum;
    }

    /** Total jumlah unit barang di dalam keranjang. */
    cartCount(cart) {
      const c = cart || this.cart;
      let count = 0;
      for (const id in c) count += c[id] || 0;
      return count;
    }

    /** Bandingkan keranjang dengan pesanan (barang & jumlah harus sama persis). */
    checkOrder(order, cart) {
      const c = cart || this.cart;
      const missing = [];
      const extra = [];
      const ids = new Set([...Object.keys(order), ...Object.keys(c)]);
      ids.forEach((id) => {
        const want = order[id] || 0;
        const got = c[id] || 0;
        if (got < want) missing.push({ id, qty: want - got });
        else if (got > want) extra.push({ id, qty: got - want });
      });
      return { match: missing.length === 0 && extra.length === 0, missing, extra };
    }

    /**
     * Validasi pesanan kontekstual fleksibel (kategori bebas atau paket budget).
     * Mengembalikan null bila pesanan memakai pencocokan `order` standar.
     */
    checkContextual(contextual, cart) {
      if (!contextual || contextual.revealed || contextual.kind === 'riddle') return null;
      const c = cart || this.cart;
      const count = this.cartCount(c);

      if (contextual.kind === 'category') {
        const allowed = contextual.allowed || [];
        const wrongIds = Object.keys(c).filter((id) => c[id] > 0 && allowed.indexOf(id) === -1);
        if (wrongIds.length) {
          const badNames = wrongIds.map((id) => D.itemById(id).name).join(', ');
          return { match: false, hint: badNames + ' tidak sesuai (' + contextual.label + ')', missing: [], extra: [] };
        }
        if (count < contextual.qty) {
          return { match: false, hint: 'kurang ' + (contextual.qty - count) + ' ' + contextual.label + ' lagi', missing: [], extra: [] };
        }
        if (count > contextual.qty) {
          return { match: false, hint: 'kelebihan ' + (count - contextual.qty) + ' barang', missing: [], extra: [] };
        }
        return { match: true, missing: [], extra: [] };
      }

      if (contextual.kind === 'budget') {
        const sum = this.total(c);
        if (count < contextual.minQty) {
          return { match: false, hint: 'minimal ' + contextual.minQty + ' barang (baru ' + count + ')', missing: [], extra: [] };
        }
        if (sum > contextual.maxTotal) {
          return { match: false, hint: 'total ' + D.formatRp(sum) + ' melebihi uang ' + D.formatRp(contextual.maxTotal), missing: [], extra: [] };
        }
        return { match: true, missing: [], extra: [] };
      }

      return null;
    }

    /** Apakah stok cukup untuk seluruh pesanan standar? */
    canFulfill(order) {
      return Object.keys(order).every((id) => this.inventory.has(id, order[id]));
    }

    /** Apakah stok warung masih mungkin memenuhi pesanan kontekstual maupun standar? */
    canFulfillContextual(contextual, fallbackOrder) {
      if (!contextual || contextual.revealed || contextual.kind === 'riddle') {
        return this.canFulfill(fallbackOrder);
      }
      if (contextual.kind === 'category') {
        const avail = (contextual.allowed || []).reduce((s, id) => s + this.inventory.stock(id), 0);
        return avail >= contextual.qty;
      }
      if (contextual.kind === 'budget') {
        const unitPrices = [];
        D.ITEMS.forEach((it) => {
          const st = Math.min(contextual.minQty, this.inventory.stock(it.id));
          const p = this.inventory.sellPrice(it.id);
          for (let i = 0; i < st; i++) unitPrices.push(p);
        });
        if (unitPrices.length < contextual.minQty) return false;
        unitPrices.sort((a, b) => a - b);
        let cheapest = 0;
        for (let i = 0; i < contextual.minQty; i++) cheapest += unitPrices[i];
        return cheapest <= contextual.maxTotal;
      }
      return this.canFulfill(fallbackOrder);
    }

    /**
     * Selesaikan penjualan: kurangi stok, tambah saldo.
     * Mengembalikan { ok, total, cogs }.
     */
    finalize(order) {
      const check = this.checkOrder(order);
      if (!check.match) return { ok: false, reason: 'mismatch' };
      if (!this.canFulfill(order)) return { ok: false, reason: 'stock' };
      const total = this.total(order);
      let cogs = 0;
      for (const id in order) cogs += this.inventory.remove(id, order[id]);
      this.economy.earn(total, cogs, order);
      this.clear();
      return { ok: true, total, cogs };
    }

    /** Uang yang diberikan pelanggan (termasuk opsi QRIS uang pas otomatis). */
    static makePayment(total, rng, typeId, hasQris) {
      const r = rng || Math.random;
      if (hasQris && r() < 0.35) return { cash: total, isQris: true };
      return { cash: TransactionManager.makeCustomerCash(total, r, typeId), isQris: false };
    }

    /** Uang yang diberikan pelanggan untuk total tertentu. */
    static makeCustomerCash(total, rng, typeId) {
      const r = rng || Math.random;
      if (r() < 0.25) return total; // uang pas
      const denoms = D.CASH_DENOMS;
      let idx = denoms.findIndex((d) => d >= total);
      if (idx === -1) return Math.ceil(total / 50000) * 50000;
      const bigBill = typeId === 'cerewet' ? 0.5 : 0.2;
      if (idx < denoms.length - 1 && r() < bigBill) idx += 1; // "Nggak ada uang kecil, Bang"
      return denoms[idx];
    }

    /** 'exact' | 'short' | 'over' */
    static checkChange(expected, given) {
      if (given === expected) return 'exact';
      return given < expected ? 'short' : 'over';
    }
  }

  global.TransactionManager = TransactionManager;
  if (typeof module !== 'undefined' && module.exports) module.exports = TransactionManager;
})(typeof window !== 'undefined' ? window : globalThis);
