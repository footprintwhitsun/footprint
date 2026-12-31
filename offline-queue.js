/**
 * OfflineQueue - IndexedDB Transaction & Catalog Resilience Engine
 * OKWESIWA CO LTD Enterprise POS
 * 
 * Features:
 * - Persistent IndexedDB store for offline checkouts
 * - UUIDv4 Idempotency Key protection ensuring zero duplicate charges
 * - Automatic background replay synchronization upon connection recovery
 * - Offline product catalog cache for instant barcode lookup without network
 */

(function(window) {
    'use strict';

    if (typeof window === 'undefined') return;

    const DB_NAME = 'footprint_pos_offline_db';
    const DB_VERSION = 1;
    const TX_STORE = 'offline_transactions';
    const CATALOG_STORE = 'cached_catalog';

    let dbPromise = null;

    function openDb() {
        if (dbPromise) return dbPromise;

        dbPromise = new Promise((resolve, reject) => {
            if (!('indexedDB' in window)) {
                return reject(new Error('IndexedDB not supported in this environment'));
            }

            const req = indexedDB.open(DB_NAME, DB_VERSION);

            req.onupgradeneeded = function(e) {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(TX_STORE)) {
                    const txStore = db.createObjectStore(TX_STORE, { keyPath: 'idempotencyKey' });
                    txStore.createIndex('createdAt', 'createdAt', { unique: false });
                    txStore.createIndex('status', 'status', { unique: false });
                }
                if (!db.objectStoreNames.contains(CATALOG_STORE)) {
                    const catStore = db.createObjectStore(CATALOG_STORE, { keyPath: 'barcode' });
                    catStore.createIndex('name', 'name', { unique: false });
                }
            };

            req.onsuccess = function(e) {
                resolve(e.target.result);
            };

            req.onerror = function(e) {
                reject(e.target.error);
            };
        });

        return dbPromise;
    }

    function generateUUID() {
        if (crypto && crypto.randomUUID) {
            return crypto.randomUUID();
        }
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
            const r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
            return v.toString(16);
        });
    }

    /**
     * Store transaction locally in IndexedDB when offline
     */
    async function enqueueTransaction(transactionData, options = {}) {
        const db = await openDb();
        const idempotencyKey = transactionData.idempotencyKey || transactionData.idempotency_key || generateUUID();
        const offlineReceipt = 'OFF-' + Date.now();

        const record = {
            idempotencyKey,
            receiptNumber: offlineReceipt,
            url: options.url || '/api/transactions',
            method: options.method || 'POST',
            data: transactionData,
            createdAt: new Date().toISOString(),
            status: 'pending',
            retries: 0
        };

        return new Promise((resolve, reject) => {
            const tx = db.transaction(TX_STORE, 'readwrite');
            const store = tx.objectStore(TX_STORE);
            store.put(record);

            tx.oncomplete = () => {
                refreshBar();
                console.log('📦 [OfflineQueue] Enqueued transaction locally:', idempotencyKey, offlineReceipt);
                resolve({
                    success: true,
                    offline: true,
                    idempotencyKey,
                    receiptNumber: offlineReceipt,
                    transactionId: 'offline_' + idempotencyKey
                });
            };

            tx.onerror = (e) => reject(e.target.error);
        });
    }

    /**
     * Retrieve all pending offline transactions
     */
    async function getPendingTransactions() {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(TX_STORE, 'readonly');
            const store = tx.objectStore(TX_STORE);
            const req = store.getAll();

            req.onsuccess = () => {
                const pending = (req.result || []).filter(r => r.status === 'pending');
                resolve(pending);
            };
            req.onerror = (e) => reject(e.target.error);
        });
    }

    /**
     * Delete or mark synced transaction
     */
    async function removeTransaction(idempotencyKey) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(TX_STORE, 'readwrite');
            const store = tx.objectStore(TX_STORE);
            store.delete(idempotencyKey);
            tx.oncomplete = () => resolve(true);
            tx.onerror = (e) => reject(e.target.error);
        });
    }

    /**
     * Sync all pending transactions to the backend
     */
    let isSyncing = false;

    // Stop waiting for a sale request after 30s (slow or stuck network). It is then queued with the same
    // key, so if the server did save it the resend is recognised and not recorded twice.
    function timeoutSignal(ms = 30000) {
        if (typeof AbortController === 'undefined') return undefined;
        const c = new AbortController();
        setTimeout(() => c.abort(), ms);
        return c.signal;
    }

    async function syncOfflineQueue(authToken) {
        if (isSyncing || !navigator.onLine) return;
        isSyncing = true;

        // Pages store the session under different keys, so look for all of them.
        const token = authToken || localStorage.getItem('authToken')
            || localStorage.getItem('token')
            || localStorage.getItem('companyToken');
        // No stored token is fine: the sign-in cookie is what the server checks. If it has expired the
        // server answers 401 and the sales stay queued.

        try {
            const pending = await getPendingTransactions();
            if (!pending.length) {
                isSyncing = false;
                return;
            }

            console.log(`🔄 [OfflineQueue] Syncing ${pending.length} pending offline transactions...`);
            if (window.showToast) {
                window.showToast(`Syncing ${pending.length} offline transactions...`, 'info', 2500);
            }

            for (const record of pending) {
                try {
                    const res = await fetch(record.url || '/api/transactions', {
                        method: record.method || 'POST',
                        credentials: 'include',
                        headers: {
                            'Content-Type': 'application/json',
                            ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
                            'X-Idempotency-Key': record.idempotencyKey
                        },
                        signal: timeoutSignal(),
                        body: JSON.stringify({
                            ...record.data,
                            idempotencyKey: record.idempotencyKey,
                            idempotency_key: record.idempotencyKey
                        })
                    });

                    if (res.ok || res.status === 409) {
                        // 200 OK or 409 Conflict (already recorded)
                        await removeTransaction(record.idempotencyKey);
                        console.log('✅ [OfflineQueue] Synced & cleared transaction:', record.idempotencyKey);
                    } else if (res.status === 401) {
                        // Expired session is not a bad sale: keep everything and retry after sign-in
                        await markAttempt(record, 'Sign in again to send this sale', false);
                        break;
                    } else if (res.status === 429 || res.status >= 500) {
                        await markAttempt(record, `The server is busy or restarting (${res.status})`, false);
                        break; // the rest would fail the same way; next round retries
                    } else if (res.status === 403 && /token|signed in/i.test((await res.clone().json().catch(() => ({}))).message || '')) {
                        await markAttempt(record, 'Sign in again to send this sale', false);
                        break;
                    } else {
                        // Refused (e.g. not enough stock). Resending unchanged cannot help, so keep it on
                        // screen for the cashier with the server's reason.
                        const body = await res.json().catch(() => ({}));
                        await markAttempt(record, body.message || `The server refused this sale (${res.status})`, true);
                    }
                } catch (netErr) {
                    console.warn('⚠️ [OfflineQueue] Network error during replay for', record.idempotencyKey, netErr.message);
                    await markAttempt(record, 'No connection to the server', false);
                    break; // the rest of the replay would fail too
                }
            }

            const remaining = await getUnsentTransactions(); // refused sales count too
            if (remaining.length === 0 && window.showToast) {
                window.showToast('All offline transactions synced successfully!', 'success', 3000);
            }
        } catch (e) {
            console.error('❌ [OfflineQueue] Sync failed:', e);
        } finally {
            isSyncing = false;
            refreshBar();
        }
    }

    /**
     * Note an unsuccessful replay. A sale the server refused is parked as 'failed': it is not resent on its
     * own, but stays in the bar on the till until someone deals with it. Connection, sign-in and server
     * trouble never parks a sale.
     */
    async function markAttempt(record, reason, refused) {
        const db = await openDb();
        const attempts = (record.retries || 0) + 1;
        return new Promise((resolve, reject) => {
            const tx = db.transaction(TX_STORE, 'readwrite');
            const store = tx.objectStore(TX_STORE);
            store.put({
                ...record,
                retries: attempts,
                lastError: reason,
                status: refused ? 'failed' : 'pending'
            });
            tx.oncomplete = () => resolve(attempts);
            tx.onerror = (e) => reject(e.target.error);
        });
    }

    /**
     * Cache product catalog for offline barcode scanning
     */
    async function cacheProducts(products) {
        if (!Array.isArray(products) || !products.length) return;
        try {
            const db = await openDb();
            const tx = db.transaction(CATALOG_STORE, 'readwrite');
            const store = tx.objectStore(CATALOG_STORE);
            for (const p of products) {
                if (p.barcode) store.put(p);
            }
        } catch (e) {
            console.warn('Could not cache products in IndexedDB:', e);
        }
    }

    /**
     * Lookup a product offline by barcode
     */
    async function getCachedProduct(barcode) {
        if (!barcode) return null;
        try {
            const db = await openDb();
            return new Promise((resolve) => {
                const tx = db.transaction(CATALOG_STORE, 'readonly');
                const store = tx.objectStore(CATALOG_STORE);
                const req = store.get(barcode);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            });
        } catch (e) {
            return null;
        }
    }

    async function getAllCachedProducts() {
        try {
            const db = await openDb();
            return new Promise((resolve) => {
                const tx = db.transaction(CATALOG_STORE, 'readonly');
                const store = tx.objectStore(CATALOG_STORE);
                const req = store.getAll();
                req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
                req.onerror = () => resolve([]);
            });
        } catch (e) {
            return [];
        }
    }

    /** Every sale still on this device: waiting to be sent, or refused by the server */
    async function getUnsentTransactions() {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const req = db.transaction(TX_STORE, 'readonly').objectStore(TX_STORE).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = (e) => reject(e.target.error);
        });
    }

    async function retryAll() {
        const db = await openDb();
        const all = await getUnsentTransactions();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(TX_STORE, 'readwrite');
            all.forEach(r => tx.objectStore(TX_STORE).put({ ...r, status: 'pending' }));
            tx.oncomplete = resolve;
            tx.onerror = (e) => reject(e.target.error);
        });
        return syncOfflineQueue();
    }

    const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    function describe(r) {
        const d = r.data || {};
        const items = Array.isArray(d.items) ? d.items : [];
        const total = d.total != null ? Number(d.total) : (d.payments || []).reduce((s, p) => s + Number(p.amount || 0), 0);
        return { total: total.toFixed(2), items: items.map(i => `${i.qty || i.quantity || 1} x ${i.name || i.barcode || 'item'}`).join(', '), when: new Date(r.createdAt).toLocaleString('en-GB') };
    }

    // Bar on the till while any sale has not reached the server, so none goes missing unnoticed
    async function refreshBar() {
        if (!document.body) return;
        let list = [];
        try { list = await getUnsentTransactions(); } catch (_) { return; }
        let bar = document.getElementById('okwUnsentBar');
        if (!list.length) { if (bar) bar.remove(); return; }
        const refused = list.filter(r => r.status === 'failed').length;
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'okwUnsentBar';
            bar.setAttribute('role', 'status');
            document.body.appendChild(bar);
            bar.addEventListener('click', async (e) => {
                const act = e.target.getAttribute && e.target.getAttribute('data-act');
                if (act === 'retry') { e.target.disabled = true; e.target.textContent = 'Sending...'; await retryAll(); refreshBar(); }
                if (act === 'view') { bar.dataset.open = bar.dataset.open === '1' ? '' : '1'; refreshBar(); }
                if (act === 'done') {
                    if (!confirm('Remove this sale from the list? Only do this after you have entered it again, because it is not saved anywhere else.')) return;
                    await removeTransaction(e.target.getAttribute('data-key'));
                    refreshBar();
                }
            });
        }
        bar.style.cssText = `position:fixed;left:50%;transform:translateX(-50%);bottom:34px;z-index:10040;width:min(620px,calc(100vw - 24px));box-sizing:border-box;padding:10px 14px;border-radius:10px;color:#fff;font:600 13px/1.4 Inter,system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.3);background:${refused ? '#b91c1c' : '#92400e'};`;
        const btn = 'style="border:0;border-radius:6px;padding:6px 11px;font:inherit;font-size:12px;cursor:pointer;background:#fff;color:#0f172a;"';
        const msg = refused
            ? `${refused} sale${refused === 1 ? ' was' : 's were'} refused by the server and ${refused === 1 ? 'is' : 'are'} not saved.`
            : `${list.length} sale${list.length === 1 ? '' : 's'} not sent yet. Sending automatically.`;
        bar.innerHTML = `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><span style="flex:1 1 220px;">${msg}</span>
            <button type="button" data-act="view" ${btn}>${bar.dataset.open === '1' ? 'Hide' : 'View'}</button><button type="button" data-act="retry" ${btn}>Send now</button></div>
            ${bar.dataset.open === '1' ? `<div style="margin-top:8px;max-height:220px;overflow:auto;font-weight:500;font-size:12px;">${list.map(r => {
                const d = describe(r);
                return `<div style="border-top:1px solid rgba(255,255,255,.3);padding:7px 0;"><strong>GH₵ ${esc(d.total)}</strong> · ${esc(d.when)}<br>${esc(d.items)}${r.lastError ? `<br>Reason: ${esc(r.lastError)}` : ''}${r.status === 'failed' ? `<br><button type="button" data-act="done" data-key="${esc(r.idempotencyKey)}" ${btn}>I entered it again, remove</button>` : ''}</div>`;
            }).join('')}</div>` : ''}`;
    }

    // Ask the browser not to clear this site's storage when the disk is low: unsent sales live there
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => { }); } catch (_) { }

    // 'online' is not fired when the server was down but the network was up, so also check regularly
    setInterval(() => { syncOfflineQueue(); }, 30000);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refreshBar); else refreshBar();

    // Auto-sync on connection recovery
    window.addEventListener('online', () => {
        setTimeout(() => syncOfflineQueue(), 1200);
    });

    // 'online' only fires when connectivity *changes*. A cashier who reloads the page while
    // already online would otherwise leave queued sales stranded in IndexedDB forever.
    if (navigator.onLine) {
        window.addEventListener('load', () => setTimeout(() => syncOfflineQueue(), 1500));
    }

    function enqueue(url, method, payload) {
        return enqueueTransaction(payload || {}, { url: url || '/api/transactions', method: method || 'POST' });
    }

    // Expose API
    window.OfflineQueue = {
        enqueue,
        enqueueTransaction,
        getPendingTransactions,
        getUnsentTransactions,
        syncOfflineQueue,
        timeoutSignal,
        cacheProducts,
        getCachedProduct,
        getAllCachedProducts,
        generateUUID
    };

})(typeof window !== 'undefined' ? window : this);
