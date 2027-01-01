/* ==========================================================================
   OKWESIWA CO LTD POS — Shared UI Components (ui-components.js)
   Number cards, data tables (search/filter/export Excel & PDF/print),
   date-range picker, status badges, forms, toasts & confirmation modals.
   ========================================================================== */
(function (global) {
    'use strict';

    // Default all browser date/time formatting across the portal to Ghana Time (Africa/Accra, GMT/UTC+0)
    const OKW_TIMEZONE = 'Africa/Accra';
    global.OKW_TIMEZONE = OKW_TIMEZONE;
    if (!global.__okwTzPatched && typeof Date !== 'undefined' && Date.prototype) {
        global.__okwTzPatched = true;
        ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'].forEach((fn) => {
            const orig = Date.prototype[fn];
            if (typeof orig !== 'function') return;
            Date.prototype[fn] = function (locales, options) {
                try {
                    const opts = (options && typeof options === 'object') ? { ...options } : {};
                    if (!opts.timeZone) opts.timeZone = OKW_TIMEZONE;
                    return orig.call(this, locales, opts);
                } catch (_) {
                    return orig.apply(this, arguments);
                }
            };
        });
    }

    const escapeHtml = (val) => {
        if (val === null || val === undefined) return '';
        return String(val)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    };

    // Toast container
    function ensureToastRoot() {
        let root = document.getElementById('okw-toast-root');
        if (!root) {
            root = document.createElement('div');
            root.id = 'okw-toast-root';
            root.setAttribute('role', 'status');
            root.setAttribute('aria-live', 'polite');
            root.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:9999;display:flex;flex-direction:column;gap:8px;max-width:360px;';
            document.body.appendChild(root);
        }
        return root;
    }

    function toast(message, type = 'info', duration = 3600) {
        const root = ensureToastRoot();
        const colors = {
            success: 'var(--color-success)',
            warning: 'var(--color-warning)',
            danger: 'var(--color-danger)',
            error: 'var(--color-danger)',
            info: 'var(--color-info)'
        };
        const el = document.createElement('div');
        el.style.cssText = `
            background: var(--color-surface);
            color: var(--color-text);
            border: 1px solid var(--color-border);
            border-left: 4px solid ${colors[type] || colors.info};
            border-radius: var(--radius-md);
            padding: 12px 16px;
            box-shadow: var(--shadow-lg);
            font-size: 13.5px;
            font-weight: 500;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            animation: okwSlideIn 0.18s ease-out;
        `;
        el.innerHTML = `<span>${escapeHtml(message)}</span><button type="button" aria-label="Close" style="background:none;border:none;color:var(--color-text-muted);cursor:pointer;font-size:16px;line-height:1;">&times;</button>`;
        el.querySelector('button').onclick = () => el.remove();
        root.appendChild(el);
        if (duration > 0) {
            setTimeout(() => { if (el.parentNode) el.remove(); }, duration);
        }
    }

    function confirm(title, message, opts = {}) {
        return new Promise((resolve) => {
            const backdrop = document.createElement('div');
            backdrop.style.cssText = 'position:fixed;inset:0;background:rgba(11,16,23,0.6);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;';
            const toneClass = opts.danger ? 'okw-btn-danger' : 'okw-btn-primary';
            backdrop.innerHTML = `
                <div class="okw-card" style="max-width:440px;width:100%;box-shadow:var(--shadow-lg);">
                    <h3 style="margin:0 0 8px;font-size:18px;">${escapeHtml(title)}</h3>
                    <p style="margin:0 0 20px;color:var(--color-text-muted);font-size:14px;">${escapeHtml(message)}</p>
                    <div style="display:flex;justify-content:flex-end;gap:10px;">
                        <button type="button" class="okw-btn okw-btn-outline" data-act="cancel">${escapeHtml(opts.cancelText || 'Cancel')}</button>
                        <button type="button" class="okw-btn ${toneClass}" data-act="ok">${escapeHtml(opts.confirmText || 'Confirm')}</button>
                    </div>
                </div>
            `;
            const close = (val) => { backdrop.remove(); resolve(val); };
            backdrop.querySelector('[data-act="cancel"]').onclick = () => close(false);
            backdrop.querySelector('[data-act="ok"]').onclick = () => close(true);
            backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(false); });
            document.body.appendChild(backdrop);
        });
    }

    function badge(text, tone = 'neutral') {
        return `<span class="okw-badge okw-badge-${escapeHtml(tone)}">${escapeHtml(text)}</span>`;
    }

    function kpiCard({ label, value, subtext = '', tone = 'primary' }) {
        // Flat figure, no coloured top rule. Colour is reserved for a figure that needs attention.
        const subColour = { danger: 'var(--color-danger)', warning: 'var(--color-warning)' }[tone] || 'var(--color-text-muted)';
        return `
            <div class="okw-card okw-kpi">
                <div class="okw-kpi-label">${escapeHtml(label)}</div>
                <div class="kpi-value okw-kpi-value">${escapeHtml(value)}</div>
                ${subtext ? `<div class="okw-kpi-sub" style="color:${subColour};">${escapeHtml(subtext)}</div>` : ''}
            </div>
        `;
    }

    function ghanaTodayIso() {
        try {
            return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
        } catch (_) {
            return new Date().toISOString().slice(0, 10);
        }
    }

    // The period a page opens on. The Super Admin watches running totals, so figures and charts open on All Time
    // and never drop back to 0 at midnight or on the 1st. Everyone else keeps the page's usual period.
    function defaultRange(usual = 'month') {
        let role = '';
        try { role = String(JSON.parse(localStorage.getItem('currentUser') || '{}').role || '').toLowerCase().trim().replace(/[\s-]+/g, '_'); } catch (_) { }
        const today = ghanaTodayIso();
        if (role === 'super_admin') return { from: '2000-01-01', to: today, preset: 'all' };
        if (usual === 'today') return { from: today, to: today, preset: 'today' };
        return { from: `${today.slice(0, 8)}01`, to: today, preset: 'month' };
    }

    // Refund for `qty` of a line from /api/pos/returns/quote. The same sum as services/returns.js: by the running
    // quantity returned, in whole pesewas, so several part returns add up to what was paid.
    function returnRefund(line, qty) {
        const m = (v) => Math.round(Number(v || 0) * 1000);
        const sold = m(line.sold_qty), back = m(line.returned_qty), net = Math.round(Number(line.net || 0) * 100);
        if (!(sold > 0)) return 0;
        const upTo = (q) => Math.round((net * Math.min(sold, q)) / sold);
        return (upTo(back + Math.max(0, m(qty))) - upTo(back)) / 100;
    }

    // One row of a return window: price as sold, the line's share of the discount, and what is refunded
    function returnLineFigures(line, qty) {
        const m = (v) => Math.round(Number(v || 0) * 1000);
        const sold = m(line.sold_qty) || 1, back = m(line.returned_qty), gross = Math.round(Number(line.gross || 0) * 100);
        const upTo = (q) => Math.round((gross * Math.min(sold, q)) / sold);
        const listed = (upTo(back + Math.max(0, m(qty))) - upTo(back)) / 100;
        const refund = returnRefund(line, qty);
        return { listed, refund, discount: Math.max(0, Number((listed - refund).toFixed(2))) };
    }

    // For a page that reloads when a filter changes. Each call starts a new load and returns the fetch to use in it;
    // a load that has been replaced is cancelled and never answers, so a slow old period cannot cover the new one.
    function latestLoad() {
        let run = 0;
        let stop = null;
        return () => {
            const mine = ++run;
            if (stop) stop.abort();
            const control = stop = new AbortController();
            const never = () => new Promise(() => { });
            const keep = (p) => p.then(v => (mine === run ? v : never()), e => (mine === run ? Promise.reject(e) : never()));
            return async (url, options = {}) => {
                const res = await keep(window.fetch(url, { ...options, signal: control.signal }));
                const read = res.json.bind(res);
                res.json = () => keep(read());
                return res;
            };
        };
    }

    function dateRangePicker(container, onChange, options = {}) {
        const el = typeof container === 'string' ? document.querySelector(container) : container;
        if (!el) return;
        const today = ghanaTodayIso();
        const defaultPreset = (options && options.defaultPreset) ? String(options.defaultPreset) : 'month';
        const initFrom = defaultPreset === 'today' ? today : (defaultPreset === 'all' ? '' : `${today.slice(0, 8)}01`);
        const initTo = defaultPreset === 'all' ? '' : today;
        el.innerHTML = `
            <div class="okw-date-row">
                <select class="okw-select" data-preset aria-label="Date Range Preset">
                    <option value="today"${defaultPreset === 'today' ? ' selected' : ''}>Today</option>
                    <option value="yesterday"${defaultPreset === 'yesterday' ? ' selected' : ''}>Yesterday</option>
                    <option value="last_7_days"${defaultPreset === 'last_7_days' ? ' selected' : ''}>Last 7 Days</option>
                    <option value="last_30_days"${defaultPreset === 'last_30_days' ? ' selected' : ''}>Last 30 Days</option>
                    <option value="month"${defaultPreset === 'month' ? ' selected' : ''}>This Month</option>
                    <option value="last_month"${defaultPreset === 'last_month' ? ' selected' : ''}>Last Month</option>
                    <option value="this_month_last_year"${defaultPreset === 'this_month_last_year' ? ' selected' : ''}>This month last year</option>
                    <option value="this_year"${defaultPreset === 'this_year' ? ' selected' : ''}>This Year</option>
                    <option value="last_year"${defaultPreset === 'last_year' ? ' selected' : ''}>Last Year</option>
                    <option value="current_fy"${defaultPreset === 'current_fy' ? ' selected' : ''}>Current financial year</option>
                    <option value="last_fy"${defaultPreset === 'last_fy' ? ' selected' : ''}>Last financial year</option>
                    <option value="all"${defaultPreset === 'all' ? ' selected' : ''}>All Time</option>
                    <option value="custom"${defaultPreset === 'custom' ? ' selected' : ''}>Custom Range</option>
                </select>
                <input type="date" class="okw-input" data-from value="${initFrom}" aria-label="From Date">
                <span data-sep style="color:var(--color-text-muted);font-size:12px;">to</span>
                <input type="date" class="okw-input" data-to value="${initTo}" aria-label="To Date">
            </div>
        `;
        const preset = el.querySelector('[data-preset]');
        const fromIn = el.querySelector('[data-from]');
        const toIn = el.querySelector('[data-to]');
        const sepEl = el.querySelector('[data-sep]');
        const dateRowEl = el.querySelector('.okw-date-row');
        const syncCustomClass = () => {
            const isCust = preset.value === 'custom';
            if (dateRowEl) dateRowEl.classList.toggle('is-custom', isCust);
            el.classList.toggle('has-custom', isCust);
        };
        syncCustomClass();
        const emit = () => {
            syncCustomClass();
            if (preset.value === 'all') {
                onChange && onChange({ from: '2000-01-01', to: ghanaTodayIso(), preset: 'all' });
                return;
            }
            onChange && onChange({ from: fromIn.value, to: toIn.value, preset: preset.value });
        };

        preset.addEventListener('change', () => {
            const todayStr = ghanaTodayIso();
            const [yStr, mStr, dStr] = todayStr.split('-');
            const y = parseInt(yStr, 10);
            const m = parseInt(mStr, 10) - 1;
            const dNum = parseInt(dStr, 10);
            const fmt = (d) => {
                const yr = d.getFullYear();
                const mo = String(d.getMonth() + 1).padStart(2, '0');
                const dy = String(d.getDate()).padStart(2, '0');
                return `${yr}-${mo}-${dy}`;
            };
            const p = preset.value;
            if (p === 'today') {
                fromIn.value = todayStr; toIn.value = todayStr;
            } else if (p === 'yesterday') {
                const d = new Date(y, m, dNum - 1);
                fromIn.value = fmt(d); toIn.value = fmt(d);
            } else if (p === 'last_7_days') {
                const d = new Date(y, m, dNum - 6);
                fromIn.value = fmt(d); toIn.value = todayStr;
            } else if (p === 'last_30_days') {
                const d = new Date(y, m, dNum - 29);
                fromIn.value = fmt(d); toIn.value = todayStr;
            } else if (p === 'month') {
                fromIn.value = fmt(new Date(y, m, 1)); toIn.value = todayStr;
            } else if (p === 'last_month') {
                fromIn.value = fmt(new Date(y, m - 1, 1));
                toIn.value = fmt(new Date(y, m, 0));
            } else if (p === 'this_month_last_year') {
                fromIn.value = fmt(new Date(y - 1, m, 1));
                toIn.value = fmt(new Date(y - 1, m + 1, 0));
            } else if (p === 'this_year' || p === 'current_fy') {
                fromIn.value = `${y}-01-01`;
                toIn.value = p === 'current_fy' ? `${y}-12-31` : todayStr;
            } else if (p === 'last_year' || p === 'last_fy') {
                fromIn.value = `${y - 1}-01-01`;
                toIn.value = `${y - 1}-12-31`;
            } else if (p === 'all') {
                fromIn.value = '';
                toIn.value = '';
            } else if (p === 'custom') {
                if (!fromIn.value) fromIn.value = todayStr;
                if (!toIn.value) toIn.value = todayStr;
            }
            emit();
        });
        fromIn.addEventListener('change', () => { preset.value = 'custom'; emit(); });
        toIn.addEventListener('change', () => { preset.value = 'custom'; emit(); });
    }

    let _companyProfileCache = null;
    let _companyFetchStarted = false;
    let _companyFetchPromise = null;

    function getCompanyProfile() {
        if (!_companyProfileCache) {
            try {
                const raw = JSON.parse(localStorage.getItem('posSettings') || '{}');
                _companyProfileCache = {
                    name: raw.store_name || 'OKWESIWA CO LTD',
                    address: raw.address || raw.location || '',
                    phone: raw.phone || '',
                    email: raw.email || '',
                    taxId: raw.tax_id || '',
                    logoUrl: raw.logo_url || '/okwesiwa-logo.svg'
                };
            } catch (_) {
                _companyProfileCache = { name: 'OKWESIWA CO LTD', address: '', phone: '', email: '', taxId: '', logoUrl: '/okwesiwa-logo.svg' };
            }
        }
        if (!_companyFetchStarted && typeof fetch === 'function') {
            _companyFetchStarted = true;
            const token = localStorage.getItem('authToken') || localStorage.getItem('companyToken') || localStorage.getItem('token') || sessionStorage.getItem('token');
            if (token) {
                _companyFetchPromise = fetch('/api/settings', { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' })
                    .then(r => r.ok ? r.json() : null)
                    .then(s => {
                        if (!s || typeof s !== 'object') return _companyProfileCache;
                        _companyProfileCache = {
                            name: s.store_name || _companyProfileCache.name || 'OKWESIWA CO LTD',
                            address: s.address || s.location || _companyProfileCache.address || '',
                            phone: s.phone || _companyProfileCache.phone || '',
                            email: s.email || _companyProfileCache.email || '',
                            taxId: s.tax_id || _companyProfileCache.taxId || '',
                            logoUrl: s.logo_url || _companyProfileCache.logoUrl || '/okwesiwa-logo.svg'
                        };
                        try {
                            const prev = JSON.parse(localStorage.getItem('posSettings') || '{}');
                            localStorage.setItem('posSettings', JSON.stringify({ ...prev, ...s }));
                        } catch (_) {}
                        return _companyProfileCache;
                    })
                    .catch(() => _companyProfileCache);
            }
        }
        return _companyProfileCache;
    }

    async function getCompanyProfileAsync() {
        getCompanyProfile();
        if (_companyFetchPromise) {
            try { await _companyFetchPromise; } catch (_) {}
        }
        return _companyProfileCache;
    }

    // Warm cache on load
    getCompanyProfile();

    function formatCompanyDetailsLine(p) {
        const parts = [];
        if (p.address) parts.push(p.address);
        if (p.phone) parts.push(`Tel: ${p.phone}`);
        if (p.email) parts.push(`Email: ${p.email}`);
        if (p.taxId) parts.push(`TIN: ${p.taxId}`);
        return parts.join('  |  ');
    }

    function formatCompanyDetailsStackedHtml(p) {
        const lines = [];
        if (p.address) lines.push(p.address);
        if (p.phone) lines.push(`Tel: ${p.phone}`);
        if (p.email) lines.push(`Email: ${p.email}`);
        if (p.taxId) lines.push(`TIN: ${p.taxId}`);
        return lines.map(l => `<div>${escapeHtml(l)}</div>`).join('');
    }

    function exportRowsToExcel(columns, rows, filename = 'okwesiwa-export.xlsx', reportTitle = '') {
        const profile = getCompanyProfile();
        const title = reportTitle || filename.replace(/\.(xlsx|csv)$/i, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
        const headers = columns.map(c => c.label);
        const data = rows.map(r => columns.map(c => {
            const v = typeof c.exportValue === 'function' ? c.exportValue(r) : r[c.key];
            return v === null || v === undefined ? '' : v;
        }));
        const detailsLine = formatCompanyDetailsLine(profile);
        const bannerRow1 = [`★  ${String(profile.name || 'OKWESIWA CO LTD').toUpperCase()}`];
        const bannerRow2 = [detailsLine || 'Official Business Report'];
        const bannerRow3 = [`Report: ${title}   |   Generated: ${new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}   |   Total Records: ${rows.length}`];
        const sheetRows = [bannerRow1, bannerRow2, bannerRow3, [], headers, ...data];

        if (global.XLSX) {
            const ws = global.XLSX.utils.aoa_to_sheet(sheetRows);
            const lastCol = Math.max(0, headers.length - 1);
            ws['!merges'] = [
                { s: { r: 0, c: 0 }, e: { r: 0, c: lastCol } },
                { s: { r: 1, c: 0 }, e: { r: 1, c: lastCol } },
                { s: { r: 2, c: 0 }, e: { r: 2, c: lastCol } }
            ];
            ws['!cols'] = headers.map((h, colIdx) => {
                let maxLen = String(h || '').length;
                for (const row of data) {
                    const len = String(row[colIdx] ?? '').length;
                    if (len > maxLen) maxLen = len;
                }
                return { wch: Math.min(48, Math.max(12, maxLen + 4)) };
            });
            const wb = global.XLSX.utils.book_new();
            global.XLSX.utils.book_append_sheet(wb, ws, 'Report');
            global.XLSX.writeFile(wb, filename.endsWith('.xlsx') ? filename : filename + '.xlsx');
            return;
        }
        // Fallback CSV download if SheetJS not loaded on page
        const csv = sheetRows
            .map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(','))
            .join('\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename.replace(/\.xlsx$/i, '') + '.csv';
        a.click();
    }

    function exportRowsToCsv(columns, rows, filename = 'okwesiwa-export.csv') {
        const headers = columns.map(c => c.label);
        const data = rows.map(r => columns.map(c => {
            const v = typeof c.exportValue === 'function' ? c.exportValue(r) : r[c.key];
            return v === null || v === undefined ? '' : v;
        }));
        const csv = [headers, ...data]
            .map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(','))
            .join('\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename.replace(/\.(xlsx|csv)$/i, '') + '.csv';
        a.click();
    }

    function printRowsList(columns, rows, title = 'Report', orientation = 'portrait', recordCount = rows.length) {
        const profile = getCompanyProfile();
        const detailsStackedHtml = formatCompanyDetailsStackedHtml(profile);
        const pageOrient = orientation === 'landscape' ? 'landscape' : 'portrait';
        const printableCols = columns.filter(c => !/^(action|actions|receipt)$/i.test(String(c.label || '').trim()) || typeof c.exportValue === 'function');
        const colsToUse = printableCols.length ? printableCols : columns;
        const headerHtml = colsToUse.map(c => `<th style="text-align:${c.numeric ? 'right' : 'left'};">${escapeHtml(c.label)}</th>`).join('');
        const bodyHtml = rows.length
            ? rows.map(r => `<tr>${colsToUse.map(c => {
                const raw = typeof c.exportValue === 'function' ? c.exportValue(r) : r[c.key];
                return `<td style="text-align:${c.numeric ? 'right' : 'left'};">${escapeHtml(raw === null || raw === undefined ? '' : raw)}</td>`;
            }).join('')}</tr>`).join('')
            : `<tr><td colspan="${colsToUse.length}" style="text-align:center;padding:20px;color:#64748b;">No records to print.</td></tr>`;

        const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(profile.name)} — ${escapeHtml(title)}</title><style>
            @page { size: ${pageOrient}; margin: 12mm; }
            * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
            body { font-family: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; margin: 0; padding: 0; font-size: 12px; background: #ffffff; }
            .doc-banner { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; border-bottom: 3px solid #1F3A60; padding-bottom: 12px; margin-bottom: 16px; position: relative; }
            .doc-banner::after { content: ""; position: absolute; left: 0; bottom: -3px; width: 120px; height: 3px; background: #F9A51A; }
            .brand-wrap { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; text-align: left; }
            .brand-logo { height: 46px; max-width: 150px; object-fit: contain; margin-bottom: 4px; }
            .brand-name { font-size: 16px; font-weight: 800; color: #1F3A60; margin: 0; letter-spacing: 0.02em; text-transform: uppercase; line-height: 1.25; }
            .brand-details { font-size: 11px; color: #334155; margin: 2px 0 0; line-height: 1.45; }
            .report-meta { text-align: right; padding-top: 4px; }
            .report-title { font-size: 18px; font-weight: 800; color: #1F3A60; margin: 0 0 6px; text-transform: uppercase; letter-spacing: 0.03em; }
            .meta-pill { display: inline-block; background: #EFF4FB; color: #1F3A60; border: 1px solid #BFDBFE; border-radius: 4px; padding: 3px 9px; font-size: 10.5px; font-weight: 600; }
            table { width: 100%; border-collapse: collapse; font-size: 11.5px; border: 1px solid #CBD5E1; }
            thead th { background: #1F3A60 !important; color: #FFFFFF !important; font-weight: 700; text-transform: uppercase; font-size: 10.5px; letter-spacing: 0.04em; padding: 8px 9px; border: 1px solid #1F3A60; }
            tbody td { padding: 7px 9px; border: 1px solid #E2E8F0; color: #0f172a; background: #FFFFFF; }
            tbody tr:nth-child(even) td { background: #F4F7FC !important; }
            .doc-footer { margin-top: 24px; padding-top: 10px; border-top: 1px solid #CBD5E1; display: flex; justify-content: space-between; font-size: 10.5px; color: #64748b; }
        </style></head><body>
            <div class="doc-banner">
                <div class="brand-wrap">
                    <img class="brand-logo" src="${escapeHtml(profile.logoUrl)}" alt="${escapeHtml(profile.name)}">
                    <p class="brand-name">${escapeHtml(profile.name)}</p>
                    ${detailsStackedHtml ? `<div class="brand-details">${detailsStackedHtml}</div>` : ''}
                </div>
                <div class="report-meta">
                    <p class="report-title">${escapeHtml(title)}</p>
                    <span class="meta-pill">${recordCount} Record(s) &bull; ${escapeHtml(new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</span>
                </div>
            </div>
            <table><thead><tr>${headerHtml}</tr></thead><tbody>${bodyHtml}</tbody></table>
            <div class="doc-footer">
                <span>${escapeHtml(profile.name)} — Official Document</span>
                <span>Printed: ${escapeHtml(new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</span>
            </div>
        </body></html>`;

        let iframe = document.getElementById('okw-print-frame');
        if (iframe) iframe.remove();
        iframe = document.createElement('iframe');
        iframe.id = 'okw-print-frame';
        iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
        document.body.appendChild(iframe);
        const doc = iframe.contentWindow.document;
        doc.open();
        doc.write(html);
        doc.close();
        // a logo that fails to load is hidden (done here: the print document runs no scripts of its own)
        const logoImg = doc.querySelector('.brand-logo');
        if (logoImg) {
            const hideLogo = () => { logoImg.style.display = 'none'; };
            logoImg.addEventListener('error', hideLogo);
            if (logoImg.complete && logoImg.naturalWidth === 0) hideLogo();
        }
        iframe.contentWindow.focus();
        setTimeout(() => { iframe.contentWindow.print(); }, 100);
    }

    function printSections({ title = 'Report', meta = '', kpis = [], sections = [], orientation = 'landscape' } = {}) {
        const profile = getCompanyProfile();
        const detailsStackedHtml = formatCompanyDetailsStackedHtml(profile);
        const pageOrient = orientation === 'portrait' ? 'portrait' : 'landscape';
        const kpiHtml = kpis.length
            ? `<div class="kpi-strip">${kpis.map(k => `
                <div class="kpi-box">
                    <div class="kpi-label">${escapeHtml(k.label)}</div>
                    <div class="kpi-val">${escapeHtml(k.value)}</div>
                    ${k.sub ? `<div class="kpi-sub">${escapeHtml(k.sub)}</div>` : ''}
                </div>`).join('')}</div>`
            : '';

        const sectionsHtml = sections.map(sec => {
            const cols = Array.isArray(sec.columns) ? sec.columns : [];
            const rows = Array.isArray(sec.rows) ? sec.rows : [];
            const head = cols.map(c => `<th style="text-align:${c.numeric ? 'right' : 'left'};">${escapeHtml(c.label)}</th>`).join('');
            const body = rows.length
                ? rows.map(r => `<tr>${cols.map(c => {
                    const raw = typeof c.exportValue === 'function' ? c.exportValue(r) : r[c.key];
                    return `<td style="text-align:${c.numeric ? 'right' : 'left'};">${escapeHtml(raw === null || raw === undefined ? '' : raw)}</td>`;
                }).join('')}</tr>`).join('')
                : `<tr><td colspan="${Math.max(1, cols.length)}" style="text-align:center;padding:16px;color:#64748b;">No records available.</td></tr>`;
            return `
                <div class="sec-block">
                    <div class="sec-title">${escapeHtml(sec.title || '')}${sec.note ? ` <span class="sec-note">${escapeHtml(sec.note)}</span>` : ''}</div>
                    <table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
                </div>`;
        }).join('');

        const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(profile.name)} — ${escapeHtml(title)}</title><style>
            @page { size: ${pageOrient}; margin: 12mm; }
            * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
            body { font-family: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; margin: 0; padding: 0; font-size: 11.5px; background: #ffffff; }
            .doc-banner { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; border-bottom: 3px solid #1F3A60; padding-bottom: 12px; margin-bottom: 14px; position: relative; }
            .doc-banner::after { content: ""; position: absolute; left: 0; bottom: -3px; width: 120px; height: 3px; background: #F9A51A; }
            .brand-wrap { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; text-align: left; }
            .brand-logo { height: 46px; max-width: 150px; object-fit: contain; margin-bottom: 4px; }
            .brand-name { font-size: 16px; font-weight: 800; color: #1F3A60; margin: 0; letter-spacing: 0.02em; text-transform: uppercase; line-height: 1.25; }
            .brand-details { font-size: 11px; color: #334155; margin: 2px 0 0; line-height: 1.45; }
            .report-meta { text-align: right; padding-top: 4px; }
            .report-title { font-size: 17px; font-weight: 800; color: #1F3A60; margin: 0 0 6px; text-transform: uppercase; letter-spacing: 0.03em; }
            .meta-pill { display: inline-block; background: #EFF4FB; color: #1F3A60; border: 1px solid #BFDBFE; border-radius: 4px; padding: 3px 9px; font-size: 10.5px; font-weight: 600; }
            .kpi-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 8px; margin-bottom: 16px; }
            .kpi-box { border: 1px solid #CBD5E1; border-radius: 6px; padding: 8px 10px; background: #F8FAFC !important; }
            .kpi-label { font-size: 9.5px; font-weight: 700; text-transform: uppercase; color: #475569; letter-spacing: 0.03em; }
            .kpi-val { font-size: 14px; font-weight: 800; color: #1F3A60; margin-top: 3px; }
            .kpi-sub { font-size: 9.5px; color: #64748b; margin-top: 2px; }
            .sec-block { margin-bottom: 18px; page-break-inside: auto; }
            .sec-title { font-size: 12.5px; font-weight: 800; color: #1F3A60; text-transform: uppercase; letter-spacing: 0.03em; margin: 0 0 6px; padding-left: 8px; border-left: 3px solid #F9A51A; }
            .sec-note { font-size: 10px; font-weight: 500; color: #64748b; text-transform: none; margin-left: 6px; }
            table { width: 100%; border-collapse: collapse; font-size: 10.5px; border: 1px solid #CBD5E1; }
            thead { display: table-header-group; }
            tr { page-break-inside: avoid; }
            thead th { background: #1F3A60 !important; color: #FFFFFF !important; font-weight: 700; text-transform: uppercase; font-size: 9.5px; letter-spacing: 0.04em; padding: 6px 7px; border: 1px solid #1F3A60; }
            tbody td { padding: 5px 7px; border: 1px solid #E2E8F0; color: #0f172a; background: #FFFFFF; }
            tbody tr:nth-child(even) td { background: #F4F7FC !important; }
            .doc-footer { margin-top: 20px; padding-top: 10px; border-top: 1px solid #CBD5E1; display: flex; justify-content: space-between; font-size: 10px; color: #64748b; }
        </style></head><body>
            <div class="doc-banner">
                <div class="brand-wrap">
                    <img class="brand-logo" src="${escapeHtml(profile.logoUrl)}" alt="${escapeHtml(profile.name)}">
                    <p class="brand-name">${escapeHtml(profile.name)}</p>
                    ${detailsStackedHtml ? `<div class="brand-details">${detailsStackedHtml}</div>` : ''}
                </div>
                <div class="report-meta">
                    <p class="report-title">${escapeHtml(title)}</p>
                    <span class="meta-pill">${escapeHtml(meta || new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</span>
                </div>
            </div>
            ${kpiHtml}
            ${sectionsHtml}
            <div class="doc-footer">
                <span>${escapeHtml(profile.name)} — Official Audit Report</span>
                <span>Printed: ${escapeHtml(new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</span>
            </div>
        </body></html>`;

        let iframe = document.getElementById('okw-print-frame');
        if (iframe) iframe.remove();
        iframe = document.createElement('iframe');
        iframe.id = 'okw-print-frame';
        iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
        document.body.appendChild(iframe);
        const doc = iframe.contentWindow.document;
        doc.open();
        doc.write(html);
        doc.close();
        const logoImg = doc.querySelector('.brand-logo');
        if (logoImg) {
            const hideLogo = () => { logoImg.style.display = 'none'; };
            logoImg.addEventListener('error', hideLogo);
            if (logoImg.complete && logoImg.naturalWidth === 0) hideLogo();
        }
        iframe.contentWindow.focus();
        setTimeout(() => { iframe.contentWindow.print(); }, 100);
    }

    // One "Export" menu instead of a row of six buttons. The buttons keep their data attributes
    // and handlers; they are only moved into a menu.
    function compactExportMenu(root, sel) {
        const csv = root.querySelector(sel.csv);
        if (!csv || root.querySelector('details.okw-export-menu')) return;
        const excel = root.querySelector(sel.excel), print = root.querySelector(sel.print);
        const orient = root.querySelector(sel.orient), pdf = root.querySelector(sel.pdf);
        if (!excel || !print || !orient || !pdf) return;
        const menu = document.createElement('details');
        menu.className = 'okw-menu okw-export-menu';
        menu.innerHTML = '<summary class="okw-btn okw-btn-outline"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="margin-right:6px;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>Export</summary><div class="okw-menu-list"></div>';
        const list = menu.querySelector('.okw-menu-list');
        const row = document.createElement('div');
        row.className = 'okw-menu-row';
        [csv, excel, print, pdf].forEach(b => { b.removeAttribute('style'); b.className = 'okw-menu-item'; });
        orient.removeAttribute('style'); orient.className = 'okw-select';
        const pdfWrap = pdf.parentNode;
        row.append(pdf, orient);
        csv.parentNode.insertBefore(menu, csv);
        list.append(csv, excel, print, row);
        if (pdfWrap && pdfWrap !== list && !pdfWrap.children.length) pdfWrap.remove();
        bindMenuOutsideClose();
    }

    function closeAllMenusExcept(keepEl) {
        document.querySelectorAll('details.okw-menu[open]').forEach(d => {
            if (d !== keepEl) d.removeAttribute('open');
        });
        document.querySelectorAll('[data-col-menu], [data-t-colmenu]').forEach(m => {
            if (m !== keepEl) m.style.display = 'none';
        });
    }

    function bindMenuOutsideClose() {
        if (document.documentElement.dataset.okwMenuClose) return;
        document.documentElement.dataset.okwMenuClose = '1';
        document.addEventListener('click', (e) => {
            document.querySelectorAll('details.okw-menu[open]').forEach(d => {
                if (!d.contains(e.target)) d.removeAttribute('open');
            });
            document.querySelectorAll('[data-col-menu], [data-t-colmenu]').forEach(m => {
                if (m.style.display !== 'none' && !m.contains(e.target)) {
                    const wrap = m.parentElement;
                    if (!wrap || !wrap.contains(e.target)) m.style.display = 'none';
                }
            });
        });
        document.addEventListener('toggle', (e) => {
            const target = e.target;
            if (target && target.matches && target.matches('details.okw-menu') && target.open) {
                closeAllMenusExcept(target);
            }
        }, true);
    }

    /**
     * Builds a collapsed-by-default collapsible "Filters" panel (<details class="okw-cfilter okw-cfilter-bar">).
     * Returns HTML string ready to inject into any hub toolbar or page header.
     */
    function filterDropdown({ label = 'Filters', contentHtml = '', id = '' } = {}) {
        const idAttr = id ? ` id="${escapeHtml(id)}"` : '';
        return `
            <details class="okw-cfilter okw-cfilter-bar"${idAttr}>
                <summary class="okw-cfilter-sum">
                    <span class="okw-cfilter-left">&#9776; ${escapeHtml(label)}</span>
                    <span class="okw-cfilter-chev">&#9662;</span>
                </summary>
                <div class="okw-cfilter-body">
                    <div class="okw-cfilter-grid">
                        ${contentHtml}
                    </div>
                </div>
            </details>`;
    }

    /**
     * Opens a clean, branded printable detail modal for any clicked item/record
     * (Purchase Order, Draft, Sale, Quotation, or any table row).
     */
    /**
     * Register Details / Close Register as a pop-up window over the current page
     * (opened from the top-bar icons, the Till menu and any link to /transactions or /close-shift).
     * mode: 'details' (read-only, Print Mini / Print Detailed) or 'close' (count cash and close the shift).
     */
    let regModalOpen = false;
    function openRegisterModal(mode = 'details') {
        const isClose = String(mode) === 'close';
        if (regModalOpen) return;
        regModalOpen = true;
        const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        const money = (n) => (typeof window.formatCurrency === 'function' ? window.formatCurrency(Number(n) || 0) : 'GH₵ ' + (Number(n) || 0).toFixed(2));
        const hdrs = (json = false) => {
            const t = localStorage.getItem('authToken') || localStorage.getItem('token') || sessionStorage.getItem('token');
            const h = {};
            if (json) h['Content-Type'] = 'application/json';
            if (t && t !== 'null' && t !== 'undefined') h.Authorization = `Bearer ${t}`;
            return h;
        };
        const fmtD = (iso) => {
            if (!iso) return '—';
            const dt = new Date(iso);
            if (isNaN(dt)) return '—';
            const day = Number(dt.toLocaleString('en-GB', { timeZone: 'Africa/Accra', day: 'numeric' }));
            const suf = (day % 10 === 1 && day !== 11) ? 'st' : (day % 10 === 2 && day !== 12) ? 'nd' : (day % 10 === 3 && day !== 13) ? 'rd' : 'th';
            return `${day}${suf} ${dt.toLocaleString('en-GB', { timeZone: 'Africa/Accra', month: 'short', year: 'numeric' })} ${dt.toLocaleString('en-US', { timeZone: 'Africa/Accra', hour: '2-digit', minute: '2-digit', hour12: true })}`;
        };

        if (!document.getElementById('okw-reg-modal-style')) {
            const st = document.createElement('style');
            st.id = 'okw-reg-modal-style';
            st.textContent = `
                #okw-reg-modal { position: fixed; inset: 0; z-index: 10070; background: rgba(15, 23, 42, 0.55); overflow-y: auto; padding: 28px 12px; box-sizing: border-box; }
                #okw-reg-modal .reg-sheet { max-width: 900px; margin: 0 auto; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.3); }
                #okw-reg-modal .reg-sheet-close { font-size: 26px; }
                #okw-reg-modal .reg-tbl td, #okw-reg-modal .reg-grid-tbl td, #okw-reg-modal .reg-grid-tbl th {
                    font-size: 13.5px !important; padding: 8px 6px !important; line-height: 1.4 !important; font-weight: inherit;
                    border-left: 0 !important; border-right: 0 !important; border-top: 0 !important; text-transform: none !important; letter-spacing: 0 !important;
                    vertical-align: middle !important; color: var(--ink-2, #334155) !important; background-color: transparent;
                }
                #okw-reg-modal .reg-tbl td { border-bottom: 1px solid var(--edge, #e3e7f1) !important; }
                #okw-reg-modal .reg-grid-tbl th { font-weight: 700 !important; color: var(--brand, #273990) !important; border-bottom: 1.5px solid var(--brand, #273990) !important; background: var(--frame, transparent) !important; }
                #okw-reg-modal tr.reg-row-green td, #okw-reg-modal .reg-grid-tbl tfoot td { background: var(--frame-active, rgba(39, 57, 144, 0.10)) !important; font-weight: 700 !important; color: var(--brand, #273990) !important; border-bottom-color: var(--edge-strong, #cbd5e1) !important; }
                #okw-reg-modal tr.reg-row-cream td { background: var(--warn-bg, #FEF3C7) !important; font-weight: 700 !important; color: var(--warn, #B45309) !important; border-bottom-color: var(--edge-strong, #cbd5e1) !important; }
                #okw-reg-modal tbody tr, #okw-reg-modal tbody tr:hover { background: transparent !important; }
                #okw-reg-modal .reg-foot-link { margin-right: auto; font-size: 12.5px; color: var(--muted, #586679); text-decoration: underline; }
                #okw-reg-modal .reg-variance { margin-top: 6px; display: flex; justify-content: space-between; font-size: 11.5px; padding: 4px 8px; border-radius: 5px; background: var(--sheet-2, #eef1f8); color: var(--ink-2, #334155); }
                #okw-reg-modal .reg-variance.over { background: var(--info-bg, #dbeafe); color: var(--info, #1d4ed8); }
                #okw-reg-modal .reg-variance.short { background: var(--bad-bg, #fee2e2); color: var(--bad, #b91c1c); }
                #okw-reg-modal .reg-variance.balanced { background: var(--ok-bg, #e4f3e9); color: var(--ok, #15803d); }
                body.okw-reg-modal-open { overflow: hidden; }
                @media (max-width: 720px) { #okw-reg-modal { padding: 10px 6px; } }`;
            document.head.appendChild(st);
        }

        const overlay = document.createElement('div');
        overlay.id = 'okw-reg-modal';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.innerHTML = `
            <div class="reg-sheet">
                <div class="reg-sheet-hdr">
                    <h2 id="okwRegTitle">${isClose ? 'Current Register' : 'Register Details'}</h2>
                    <button type="button" class="reg-sheet-close" data-reg-close aria-label="Close">&times;</button>
                </div>
                <div class="reg-sheet-body" id="okwRegBody"><div style="color:var(--muted,#586679);font-size:13px;padding:12px 0;">Loading...</div></div>
                <div class="reg-sheet-foot" id="okwRegFoot"><button type="button" class="reg-btn-dark" data-reg-close>Cancel</button></div>
            </div>`;
        document.body.appendChild(overlay);
        document.body.classList.add('okw-reg-modal-open');
        const prevFocus = document.activeElement;
        let busy = false;
        const close = () => {
            if (busy) return;
            overlay.remove();
            document.body.classList.remove('okw-reg-modal-open');
            document.removeEventListener('keydown', onKey, true);
            regModalOpen = false;
            if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
        };
        const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
        document.addEventListener('keydown', onKey, true);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay || e.target.closest('[data-reg-close]')) close();
        });
        overlay.querySelector('.reg-sheet-close').focus();

        const body = overlay.querySelector('#okwRegBody');
        const foot = overlay.querySelector('#okwRegFoot');
        const title = overlay.querySelector('#okwRegTitle');

        const sectionsHtml = (rd) => {
            const cd = rd.cash_drawer || {}, ss = rd.sales_summary || {}, rec = rd.receivables || {};
            const pays = Array.isArray(rd.payments_collected) ? rd.payments_collected : [];
            const prods = Array.isArray(rd.products_sold) ? rd.products_sold : [];
            const brands = Array.isArray(rd.brands_sold) ? rd.brands_sold : [];
            const pTot = rd.products_totals || { total_qty: 0, grand_total: 0 };
            const bTot = rd.brands_totals || { total_qty: 0, grand_total: 0 };
            const rw = (l, v, cls = '') => `<tr${cls ? ` class="${cls}"` : ''}><td>${l}</td><td class="num">${money(v)}</td></tr>`;
            const T = 'class="reg-tbl" data-no-table-tools="1" data-no-pagination="1"';
            const G = 'class="reg-grid-tbl" data-no-table-tools="1" data-no-pagination="1"';
            return `
                <div class="reg-sec"><h3 class="reg-sec-title">Cash Drawer Summary</h3><table ${T}>
                    ${rw('Opening Balance:', cd.opening_balance)}
                    ${rw('(+) Cash Received (Sales):', cd.cash_sales)}
                    ${rw('(+) Cash Received (Due Payment):', cd.cash_due_payments)}
                    ${rw('(-) Cash Refunds:', cd.cash_refunds)}
                    ${rw('(-) Cash Expenses:', cd.cash_expenses)}
                    ${rw('Expected Cash in Drawer:', cd.expected_cash, 'reg-row-green')}
                </table></div>
                <div class="reg-sec"><h3 class="reg-sec-title">Sales Summary</h3><table ${T}>
                    ${rw('Gross Sales (Total Invoiced):', ss.gross_sales)}
                    ${rw('(-) Total Refund:', ss.total_refund)}
                    ${rw('Net Sales:', ss.net_sales, 'reg-row-green')}
                </table></div>
                <div class="reg-sec"><h3 class="reg-sec-title">Payments Collected</h3>
                    ${pays.length ? `<table ${T}>${pays.map(p => rw(esc(String(p.method || '').replace(/_/g, ' ').toUpperCase()) + ':', p.amount)).join('')}</table>` : '<div class="reg-no-data">No data</div>'}
                </div>
                <div class="reg-sec"><h3 class="reg-sec-title">Outstanding Receivables</h3><table ${T}>
                    ${rw('Gross Sales (Total Invoiced):', rec.gross_sales)}
                    ${rw('(-) Total Collected:', rec.total_collected)}
                    ${rw("(-) Due Collected (for this register's sales):", rec.due_collected_for_register)}
                    ${rw('Pending from Customers:', rec.pending_from_customers, 'reg-row-cream')}
                </table></div>
                <hr class="reg-divider">
                <h3 class="reg-sub-title">Details of products sold</h3>
                <div class="reg-grid-wrap"><table ${G}>
                    <thead><tr><th style="width:42px;">#</th><th>SKU</th><th>Product</th><th class="num">Quantity</th><th class="num">Total amount</th></tr></thead>
                    <tbody>${prods.map((p, i) => `<tr><td>${i + 1}</td><td>${esc(p.sku || '—')}</td><td>${esc(p.name)}</td><td class="num">${Number(p.quantity || 0)}</td><td class="num">${money(p.total_amount)}</td></tr>`).join('')}</tbody>
                    <tfoot><tr><td>#</td><td></td><td></td><td class="num">${Number(pTot.total_qty || 0)}</td><td class="num">Grand Total: ${money(pTot.grand_total)}</td></tr></tfoot>
                </table></div>
                <hr class="reg-divider">
                <h3 class="reg-sub-title">Details of products sold (By Brand)</h3>
                <div class="reg-grid-wrap"><table ${G}>
                    <thead><tr><th style="width:42px;">#</th><th>Brands</th><th class="num">Quantity</th><th class="num">Total amount</th></tr></thead>
                    <tbody>${brands.map((b, i) => `<tr><td>${i + 1}</td><td>${esc(b.brand)}</td><td class="num">${Number(b.quantity || 0)}</td><td class="num">${money(b.total_amount)}</td></tr>`).join('')}</tbody>
                    <tfoot><tr><td>#</td><td></td><td class="num">${Number(bTot.total_qty || 0)}</td><td class="num">Grand Total: ${money(bTot.grand_total)}</td></tr></tfoot>
                </table></div>`;
        };
        const metaHtml = (rd) => {
            const meta = rd.meta || {};
            return `<div class="reg-meta">
                <div><strong>User:</strong> ${esc(meta.user_name || 'Staff')}</div>
                <div><strong>Email:</strong> ${esc(meta.email || '—')}</div>
                <div><strong>Business Location:</strong> ${esc(meta.business_location || '—')}</div>
            </div>`;
        };
        const noShift = () => {
            title.textContent = isClose ? 'Close Register' : 'Register Details';
            body.innerHTML = `<div style="text-align:center;padding:28px 10px;">
                <h3 style="margin:0 0 6px;font-size:17px;color:var(--ink,#0f172a);">No Active Shift Found</h3>
                <p style="margin:0;font-size:13.5px;color:var(--muted,#586679);">You do not have an open register right now.</p></div>`;
            foot.innerHTML = `<a href="/open-shift" class="reg-btn-indigo">Open New Shift</a><button type="button" class="reg-btn-dark" data-reg-close>Cancel</button>`;
        };

        (async () => {
            try {
                const res = await fetch('/api/shifts/register-details', { headers: hdrs(), credentials: 'include' });
                if (res.status === 401) { (window.top || window).location.href = '/login'; return; }
                if (!res.ok) { noShift(); return; }
                const rd = await res.json();
                const win = rd.window || {};
                if (isClose) {
                    const sumRes = await fetch('/api/shifts/summary', { headers: hdrs(), credentials: 'include' });
                    if (!sumRes.ok) { noShift(); return; }
                }
                title.textContent = `${isClose ? 'Current Register' : 'Register Details'} ( ${fmtD(win.start_time)} - ${fmtD(win.end_time || new Date().toISOString())} )`;
                if (!isClose) {
                    body.innerHTML = sectionsHtml(rd) + '<hr class="reg-divider" style="margin-bottom:0;">' + metaHtml(rd);
                    foot.innerHTML = `
                        <a href="/transactions" class="reg-foot-link" data-okw-full-page>Shift receipts</a>
                        <button type="button" class="reg-btn-indigo" data-reg-print="mini"><i class="fas fa-print"></i> Print Mini</button>
                        <button type="button" class="reg-btn-indigo" data-reg-print="detailed"><i class="fas fa-print"></i> Print Detailed</button>
                        <button type="button" class="reg-btn-dark" data-reg-close>Cancel</button>`;
                    foot.querySelectorAll('[data-reg-print]').forEach(b => b.addEventListener('click', () => printRegisterDetails(rd, b.getAttribute('data-reg-print'))));
                    return;
                }
                const expected = Number((rd.cash_drawer || {}).expected_cash || 0);
                body.innerHTML = sectionsHtml(rd) + metaHtml(rd);
                foot.innerHTML = `
                    <button type="button" class="reg-btn-dark" data-reg-close>Cancel</button>
                    <button type="button" class="reg-btn-indigo" id="okwRegSubmit">Close Register</button>`;
                const submitBtn = foot.querySelector('#okwRegSubmit');
                submitBtn.addEventListener('click', async () => {
                    if (busy) return;
                    // Sales still waiting on this device belong to this shift: send them before closing it
                    try {
                        if (!window.OfflineQueue) {
                            await new Promise((ok, bad) => { const sc = document.createElement('script'); sc.src = '/offline-queue.js'; sc.onload = ok; sc.onerror = bad; document.head.appendChild(sc); });
                        }
                        if ((await window.OfflineQueue.getUnsentTransactions()).length) {
                            await window.OfflineQueue.syncOfflineQueue();
                            const left = (await window.OfflineQueue.getUnsentTransactions()).length;
                            if (left) { toast(`${left} sale${left === 1 ? ' has' : 's have'} not reached the server yet. Send ${left === 1 ? 'it' : 'them'} from the bar at the bottom before closing.`, 'danger', 8000); return; }
                            toast('Waiting sales were sent. The totals have changed, so check them again.', 'info', 6000);
                            close();
                            openRegisterModal('close');
                            return;
                        }
                    } catch (_) { /* no local storage in this browser: nothing can be waiting */ }
                    if (!confirm('Close this register now? You will be signed out after closing.')) return;
                    busy = true;
                    submitBtn.disabled = true;
                    submitBtn.textContent = 'Closing...';
                    const endCash = expected.toFixed(2);
                    const notes = '';
                    try {
                        const r = await fetch('/api/shifts/close', { method: 'POST', headers: hdrs(true), credentials: 'include', body: JSON.stringify({ endCash, notes }) });
                        if (!r.ok) { const er = await r.json().catch(() => ({})); throw new Error(er.message || 'Error closing shift'); }
                        try { new BroadcastChannel('footprint_customer_display').postMessage({ type: 'CLOSE' }); } catch (_) { }
                        body.innerHTML = `<div style="text-align:center;padding:36px 10px;">
                            <div style="font-size:52px;color:var(--ok,#15803d);margin-bottom:10px;"><i class="fas fa-check-circle"></i></div>
                            <h3 style="margin:0 0 6px;font-size:20px;color:var(--ink,#0f172a);">Shift Closed</h3>
                            <p style="margin:0;font-size:13.5px;color:var(--muted,#586679);">Your register has been closed. Signing you out...</p></div>`;
                        foot.innerHTML = '';
                        if (window.authGuard && typeof window.authGuard.logout === 'function') {
                            setTimeout(() => window.authGuard.logout(), 1800);
                        } else {
                            await fetch('/api/logout', { method: 'POST', headers: hdrs(), credentials: 'include' }).catch(() => { });
                            setTimeout(() => { localStorage.clear(); sessionStorage.clear(); (window.top || window).location.replace('/login?logout=true'); }, 1800);
                        }
                    } catch (err) {
                        toast(err.message || 'Error closing shift', 'danger');
                        busy = false;
                        submitBtn.disabled = false;
                        submitBtn.textContent = 'Close Register';
                    }
                });
            } catch (e) {
                body.innerHTML = '<div style="color:var(--bad,#b91c1c);font-size:13px;padding:12px 0;">Could not load the register. Check your connection and try again.</div>';
            }
        })();
    }

    function printRegisterDetails(rd, mode = 'detailed') {
        if (!rd) return;
        const isMini = String(mode || '').toLowerCase() === 'mini';
        const fmtC = (n) => (typeof window.formatCurrency === 'function'
            ? window.formatCurrency(Number(n) || 0)
            : 'GH₵ ' + (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
        const fmtD = (iso) => {
            if (!iso) return '—';
            const dt = new Date(iso);
            if (isNaN(dt)) return '—';
            const day = Number(dt.toLocaleString('en-GB', { timeZone: 'Africa/Accra', day: 'numeric' }));
            const suf = (day % 10 === 1 && day !== 11) ? 'st' : (day % 10 === 2 && day !== 12) ? 'nd' : (day % 10 === 3 && day !== 13) ? 'rd' : 'th';
            return `${day}${suf} ${dt.toLocaleString('en-GB', { timeZone: 'Africa/Accra', month: 'short', year: 'numeric' })} ${dt.toLocaleString('en-US', { timeZone: 'Africa/Accra', hour: '2-digit', minute: '2-digit', hour12: true })}`;
        };
        const profile = getCompanyProfile();
        const win = rd.window || {};
        const meta = rd.meta || {};
        const cd = rd.cash_drawer || {};
        const ss = rd.sales_summary || {};
        const rec = rd.receivables || {};
        const pays = Array.isArray(rd.payments_collected) ? rd.payments_collected : [];
        const prods = Array.isArray(rd.products_sold) ? rd.products_sold : [];
        const brands = Array.isArray(rd.brands_sold) ? rd.brands_sold : [];
        const pTot = rd.products_totals || { total_qty: 0, grand_total: 0 };
        const bTot = rd.brands_totals || { total_qty: 0, grand_total: 0 };
        const rangeLabel = `( ${fmtD(win.start_time)} - ${fmtD(win.end_time || new Date().toISOString())} )`;

        const cs = getComputedStyle(document.documentElement);
        const tv = (k, fb) => (cs.getPropertyValue(k) || '').trim() || fb;
        const tBrand = isMini ? '#000' : tv('--brand', '#273990');
        const tFrameActive = isMini ? '#f1f5f9' : tv('--frame-active', 'rgba(39, 57, 144, 0.10)');
        const tWarnBg = isMini ? '#f8fafc' : tv('--warn-bg', '#FEF3C7');
        const tWarn = isMini ? '#000' : tv('--warn', '#B45309');
        const tEdge = isMini ? '#cbd5e1' : tv('--edge', '#e2e8f0');
        const tFrame = isMini ? '#f8fafc' : tv('--frame', '#f8fafc');
        const tInk = '#0f172a';
        const tMuted = isMini ? '#334155' : tv('--muted', '#64748b');

        const kvRow = (lbl, val, tone = '') => {
            const bg = tone === 'green' ? `background:${tFrameActive};color:${tBrand};` : (tone === 'cream' ? `background:${tWarnBg};color:${tWarn};` : '');
            const fw = tone ? 'font-weight:700;' : '';
            return `<tr style="${bg}"><td style="padding:${isMini ? '4px 3px' : '6px 8px'};border-bottom:1px solid ${tEdge};${fw}">${escapeHtml(lbl)}</td><td style="padding:${isMini ? '4px 3px' : '6px 8px'};border-bottom:1px solid ${tEdge};text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;${tone ? 'font-weight:800;' : 'font-weight:600;'}">${escapeHtml(fmtC(val))}</td></tr>`;
        };

        const sectionsHtml = `
            <div class="sec">
                <h3>Cash Drawer Summary</h3>
                <table>
                    ${kvRow('Opening Balance:', cd.opening_balance)}
                    ${kvRow('(+) Cash Received (Sales):', cd.cash_sales)}
                    ${kvRow('(+) Cash Received (Due Payment):', cd.cash_due_payments)}
                    ${kvRow('(-) Cash Refunds:', cd.cash_refunds)}
                    ${kvRow('(-) Cash Expenses:', cd.cash_expenses)}
                    ${kvRow('Expected Cash in Drawer:', cd.expected_cash, 'green')}
                </table>
            </div>
            <div class="sec">
                <h3>Sales Summary</h3>
                <table>
                    ${kvRow('Gross Sales (Total Invoiced):', ss.gross_sales)}
                    ${kvRow('(-) Total Refund:', ss.total_refund)}
                    ${kvRow('Net Sales:', ss.net_sales, 'green')}
                </table>
            </div>
            <div class="sec">
                <h3>Payments Collected</h3>
                ${pays.length ? `<table>${pays.map(p => kvRow(String(p.method || '').replace(/_/g, ' ').toUpperCase() + ':', p.amount)).join('')}</table>` : `<div class="muted" style="text-align:center;">No data</div>`}
            </div>
            <div class="sec">
                <h3>Outstanding Receivables</h3>
                <table>
                    ${kvRow('Gross Sales (Total Invoiced):', rec.gross_sales)}
                    ${kvRow('(-) Total Collected:', rec.total_collected)}
                    ${kvRow("(-) Due Collected (for this register's sales):", rec.due_collected_for_register)}
                    ${kvRow('Pending from Customers:', rec.pending_from_customers, 'cream')}
                </table>
            </div>`;

        const detailsHtml = isMini ? `
            <div class="sec">
                <h3>Totals Summary</h3>
                <table>
                    <tr><td style="padding:3px 2px;border-bottom:1px solid #cbd5e1;">Products Sold (Qty):</td><td style="padding:3px 2px;border-bottom:1px solid #cbd5e1;text-align:right;font-weight:700;">${Number(pTot.total_qty || 0)}</td></tr>
                    ${kvRow('Grand Total:', pTot.grand_total, true)}
                </table>
            </div>` : `
            <div class="sec">
                <h3>Details of products sold</h3>
                <table class="grid">
                    <thead><tr><th style="width:32px;">#</th><th>SKU</th><th>Product</th><th class="num">Quantity</th><th class="num">Total amount</th></tr></thead>
                    <tbody>
                        ${prods.length ? prods.map((p, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(p.sku || '—')}</td><td>${escapeHtml(p.name)}</td><td class="num">${Number(p.quantity || 0)}</td><td class="num">${escapeHtml(fmtC(p.total_amount))}</td></tr>`).join('') : `<tr><td colspan="5" class="muted">No products sold</td></tr>`}
                    </tbody>
                    <tfoot><tr><td>#</td><td></td><td></td><td class="num">${Number(pTot.total_qty || 0)}</td><td class="num">Grand Total: ${escapeHtml(fmtC(pTot.grand_total))}</td></tr></tfoot>
                </table>
            </div>
            <div class="sec">
                <h3>Details of products sold (By Brand)</h3>
                <table class="grid">
                    <thead><tr><th style="width:32px;">#</th><th>Brands</th><th class="num">Quantity</th><th class="num">Total amount</th></tr></thead>
                    <tbody>
                        ${brands.length ? brands.map((b, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(b.brand)}</td><td class="num">${Number(b.quantity || 0)}</td><td class="num">${escapeHtml(fmtC(b.total_amount))}</td></tr>`).join('') : `<tr><td colspan="4" class="muted">No brand data</td></tr>`}
                    </tbody>
                    <tfoot><tr><td>#</td><td></td><td class="num">${Number(bTot.total_qty || 0)}</td><td class="num">Grand Total: ${escapeHtml(fmtC(bTot.grand_total))}</td></tr></tfoot>
                </table>
            </div>`;

        const docHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Register Details - ${isMini ? 'Mini' : 'Detailed'}</title>
            <style>
                @page { size: ${isMini ? '80mm auto' : 'A4 portrait'}; margin: ${isMini ? '3mm' : '12mm'}; }
                * { box-sizing: border-box; }
                body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: ${tInk}; margin: 0; padding: ${isMini ? '6px' : '16px'}; font-size: ${isMini ? '11px' : '12px'}; }
                .hdr { text-align: center; border-bottom: ${isMini ? '1px dashed #000' : `2px solid ${tBrand}`}; padding-bottom: 8px; margin-bottom: 10px; }
                .hdr h1 { margin: 0; font-size: ${isMini ? '14px' : '19px'}; text-transform: uppercase; letter-spacing: 0.02em; color: ${tBrand}; }
                .hdr .sub { font-size: ${isMini ? '10.5px' : '12px'}; color: ${tMuted}; margin-top: 2px; }
                .hdr .title { display: inline-block; margin-top: 6px; padding: 2px 10px; border: 1.5px solid ${tBrand}; color: ${tBrand}; font-weight: 800; font-size: ${isMini ? '11px' : '12.5px'}; letter-spacing: 0.04em; }
                .range { text-align: center; font-weight: 700; font-size: ${isMini ? '10.5px' : '12.5px'}; margin: 6px 0 10px; }
                .sec { margin-bottom: ${isMini ? '8px' : '14px'}; page-break-inside: avoid; }
                .sec h3 { margin: 0 0 4px; font-size: ${isMini ? '11px' : '13px'}; font-weight: 800; color: ${tBrand}; border-bottom: ${isMini ? '1px solid #000' : `2px solid ${tBrand}`}; padding-bottom: 3px; }
                table { width: 100%; border-collapse: collapse; }
                table.grid th, table.grid td { border: 1px solid ${tEdge}; padding: 6px 8px; text-align: left; }
                table.grid th { background: ${tFrame}; color: ${tBrand}; font-weight: 700; }
                table.grid tfoot td { background: ${tFrameActive}; color: ${tBrand}; font-weight: 700; }
                .num { text-align: right !important; font-variant-numeric: tabular-nums; white-space: nowrap; }
                .muted { color: ${tMuted}; padding: 4px 0; font-size: 11px; }
                .meta { margin-top: 12px; padding-top: 8px; border-top: ${isMini ? '1px dashed #000' : `1.5px solid ${tBrand}`}; font-size: ${isMini ? '10.5px' : '12px'}; line-height: 1.6; }
                .sigs { display: flex; justify-content: space-between; gap: 20px; margin-top: ${isMini ? '18px' : '28px'}; font-size: 11px; }
                .sig { flex: 1; border-top: 1px solid #475569; padding-top: 4px; text-align: center; }
            </style></head><body>
            <div class="hdr">
                <h1>${escapeHtml(profile.name || 'OKWESIWA CO LTD')}</h1>
                ${profile.address ? `<div class="sub">${escapeHtml(profile.address)}</div>` : ''}
                ${profile.phone ? `<div class="sub">Tel: ${escapeHtml(profile.phone)}</div>` : ''}
                <div class="title">${isMini ? 'REGISTER SUMMARY (MINI)' : 'REGISTER DETAILS (DETAILED STATEMENT)'}</div>
            </div>
            <div class="range">Register Details ${escapeHtml(rangeLabel)}</div>
            ${sectionsHtml}
            ${detailsHtml}
            <div class="meta">
                <div><strong>User:</strong> ${escapeHtml(meta.user_name || 'Staff')}</div>
                <div><strong>Email:</strong> ${escapeHtml(meta.email || '—')}</div>
                <div><strong>Business Location:</strong> ${escapeHtml(meta.business_location || '—')}</div>
            </div>
            <div class="sigs">
                <div class="sig">Cashier Signature</div>
                ${isMini ? '' : '<div class="sig">Manager / Supervisor</div>'}
            </div>
            </body></html>`;

        try {
            let frame = document.getElementById('okwRegisterPrintFrame');
            if (frame) frame.remove();
            frame = document.createElement('iframe');
            frame.id = 'okwRegisterPrintFrame';
            frame.setAttribute('aria-hidden', 'true');
            frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;pointer-events:none;';
            document.body.appendChild(frame);
            const doc = frame.contentDocument || frame.contentWindow.document;
            doc.open();
            doc.write(docHtml);
            doc.close();
            setTimeout(() => {
                try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch (_) {}
            }, 160);
        } catch (_) {
            const w = window.open('', '_blank', 'width=900,height=700');
            if (w) { w.document.open(); w.document.write(docHtml); w.document.close(); setTimeout(() => { try { w.print(); } catch (_) {} }, 200); }
        }
    }

    // The receipt page reports back when it has loaded. If it fails or stays silent, try once more, then say
    // so on screen with a button, so a sale never ends with a missing receipt and no explanation.
    function watchReceiptFrame(frame, url, attempt) {
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            window.removeEventListener('message', onMsg);
            if (ok || !frame.isConnected) return; // printed, or replaced by a newer receipt
            if (attempt < 2) directPrint(url, attempt + 1);
            else showPrintFailed(url);
        };
        const onMsg = (e) => {
            if (e.origin !== location.origin || e.source !== frame.contentWindow || !e.data || !e.data.okwReceipt) return;
            finish(e.data.okwReceipt === 'ready');
        };
        const timer = setTimeout(() => finish(false), 15000);
        window.addEventListener('message', onMsg);
    }
    function showPrintFailed(url) {
        const old = document.getElementById('okwPrintFailed');
        if (old) old.remove();
        const bar = document.createElement('div');
        bar.id = 'okwPrintFailed';
        bar.setAttribute('role', 'alert');
        bar.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:62px;z-index:10080;display:flex;align-items:center;gap:8px;flex-wrap:wrap;width:min(560px,calc(100vw - 24px));box-sizing:border-box;padding:10px 14px;border-radius:10px;background:#b91c1c;color:#fff;font-size:13px;font-weight:600;box-shadow:0 10px 30px rgba(0,0,0,.3);';
        bar.innerHTML = '<span style="flex:1 1 220px;">The sale is saved, but the receipt did not load for printing.</span><button type="button" data-a="again">Print again</button><button type="button" data-a="close">Dismiss</button>';
        bar.querySelectorAll('button').forEach(b => { b.style.cssText = 'border:0;border-radius:6px;padding:6px 11px;font:inherit;font-size:12px;cursor:pointer;background:#fff;color:#0f172a;'; });
        bar.addEventListener('click', (e) => {
            const a = e.target.getAttribute('data-a');
            if (!a) return;
            bar.remove();
            if (a === 'again') directPrint(url);
        });
        document.body.appendChild(bar);
    }

    function directPrint(url, attempt = 1) {
        if (!url) return;
        const fullUrl = String(url).includes('print=1')
            ? (String(url).includes('direct=1') ? String(url) : String(url) + (String(url).includes('?') ? '&' : '?') + 'direct=1')
            : String(url) + (String(url).includes('?') ? '&' : '?') + 'print=1&direct=1';
        try {
            let frame = document.getElementById('okwDirectPrintFrame');
            if (frame) frame.remove();
            frame = document.createElement('iframe');
            frame.id = 'okwDirectPrintFrame';
            frame.setAttribute('aria-hidden', 'true');
            frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;pointer-events:none;';
            frame.src = fullUrl;
            watchReceiptFrame(frame, fullUrl, attempt);
            document.body.appendChild(frame);
            if (attempt === 1) toast('Opening print dialog...', 'info');
        } catch (_) {
            window.open(fullUrl, '_blank', 'noopener');
        }
    }

    // Intercept every /receipt?...print=1 link across ALL pages so receipts, invoices, credit sales & quotations
    // open the machine print dialog directly without spawning a preview tab first.
    if (!global.__okwDirectPrintBound) {
        global.__okwDirectPrintBound = true;
        document.addEventListener('click', (e) => {
            const a = e.target && e.target.closest ? e.target.closest('a[href*="/receipt?"]') : null;
            if (!a) return;
            const href = a.getAttribute('href') || '';
            if (!/print=1/i.test(href)) return;
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            e.stopPropagation();
            directPrint(href);
        }, true);
    }

    async function openPrintableRecord(opts = {}) {
        const prev = document.getElementById('okw-printable-record-modal');
        if (prev) prev.remove();
        const profile = await getCompanyProfileAsync();
        const fmtC = (n) => (typeof window.formatCurrency === 'function'
            ? window.formatCurrency(n)
            : 'GH₵ ' + Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

        const {
            title = 'Document Details',
            refNumber = '',
            date = '',
            status = '',
            paymentStatus = '',
            partyLabel = '',
            partyName = '',
            branch = '',
            metaRows = [],
            items = [],
            subtotal = null,
            discount = null,
            tax = null,
            shipping = null,
            netTotal = null,
            paidAmount = null,
            balanceDue = null,
            notes = '',
            extraHtml = '',
            receipt = false,
            receiptLines = []
        } = opts;

        // 1. Deduplicate fields & keep the record's own Date in ONE dedicated section (never show 2 dates)
        const isDateLabel = (lbl) => /^(date|date\s*\/\s*time|time|timestamp|created(\s*at)?|transaction date|deleted on)$/i.test(String(lbl || '').trim());
        let resolvedDate = '';
        let resolvedRef = refNumber || '';
        let parsedItemsList = [];

        const rawCombined = [
            ...(partyName ? [[partyLabel || 'Name', partyName]] : []),
            ...(branch ? [['Branch', branch]] : []),
            ...(status ? [['Status', status]] : []),
            ...(paymentStatus ? [['Payment Status', paymentStatus]] : []),
            ...metaRows
        ];

        const seenKeys = new Set();
        const summaryFields = [];
        for (const pair of rawCombined) {
            if (!Array.isArray(pair) || pair.length < 2) continue;
            const label = String(pair[0] || '').trim();
            const val = pair[1] === null || pair[1] === undefined ? '' : String(pair[1]).trim();
            if (!label) continue;
            const normKey = label.toLowerCase();

            // Capture the record's own date into the single dedicated Date section
            if (isDateLabel(label)) {
                if (!resolvedDate && val && val !== '—' && val !== '-') resolvedDate = val;
                continue;
            }
            // Capture reference number for the top badge if not already set, while keeping it in the table too
            if (!resolvedRef && /^(receipt\s*#|invoice\s*(#|no\.?)|ref(\.|erence)?\s*(#|no\.?)?|po\s*#|order\s*#)$/i.test(label) && val && val !== '—') {
                resolvedRef = val;
            }
            // If there is a comma-separated "Items" text field and no structured items[] array, turn it into a proper Itemized table
            if (!items.length && /^items?$/i.test(label) && val && val !== '—' && val !== '-') {
                parsedItemsList = val.split(/\s*,\s*/).filter(Boolean).map(entry => {
                    const m = entry.match(/^(.*?)\s*\((\d+(?:\.\d+)?)\)\s*$/);
                    return m ? { name: m[1].trim(), qty: m[2] } : { name: entry.trim(), qty: '—' };
                });
                continue;
            }
            if (seenKeys.has(normKey)) continue;
            seenKeys.add(normKey);
            summaryFields.push([label, val || '—']);
        }

        if (!resolvedDate) {
            resolvedDate = date || new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        }

        // 2. Render Document Summary as clean stacked tables (max 5 columns per table, remaining columns shared below — zero horizontal scroll)
        const summaryChunks = [];
        for (let i = 0; i < summaryFields.length; i += 5) {
            summaryChunks.push(summaryFields.slice(i, i + 5));
        }
        const metaTableHtml = summaryChunks.length ? `
            <div class="pr-section-bar">Document Summary</div>
            <div style="display:flex;flex-direction:column;gap:8px;">
                ${summaryChunks.map((chunk, cIdx) => `
                    <table class="pr-col-tbl" data-no-table-tools="1" data-okw-managed="1" style="display:table !important;width:100%;table-layout:fixed;${cIdx > 0 ? 'margin-top:2px;' : ''}">
                        <thead>
                            <tr>${chunk.map(([k]) => `<th style="white-space:normal;word-break:break-word;">${escapeHtml(k)}</th>`).join('')}</tr>
                        </thead>
                        <tbody>
                            <tr>${chunk.map(([, v]) => `<td style="white-space:normal;word-break:break-word;">${escapeHtml(v)}</td>`).join('')}</tr>
                        </tbody>
                    </table>`).join('')}
            </div>` : '';

        const isStockTakeItems = items.length > 0 && items.some(it => it && (it.old_qty !== undefined || it.new_qty !== undefined || it.variance !== undefined));
        const itemsHtml = items.length ? (isStockTakeItems ? `
            <div class="pr-section-bar" style="margin-top:16px;">Stock Count Adjustments</div>
            <table class="pr-items-tbl" data-no-table-tools="1">
                <thead>
                    <tr>
                        <th style="width:36px;">#</th>
                        <th>Product</th>
                        <th>Barcode / SKU</th>
                        <th class="okw-num" style="width:90px;">Previous Qty</th>
                        <th class="okw-num" style="width:90px;">New Qty</th>
                        <th class="okw-num" style="width:95px;">Change</th>
                    </tr>
                </thead>
                <tbody>
                    ${items.map((it, idx) => {
                        const v = Number(it.variance ?? 0);
                        const vText = (v > 0 ? '+' : '') + v;
                        return `<tr>
                            <td>${idx + 1}</td>
                            <td><strong>${escapeHtml(it.name || it.product_name || 'Item')}</strong></td>
                            <td>${escapeHtml(it.barcode || it.product_barcode || '—')}</td>
                            <td class="okw-num">${escapeHtml(it.old_qty ?? '—')}</td>
                            <td class="okw-num"><strong>${escapeHtml(it.new_qty ?? it.qty ?? '—')}</strong></td>
                            <td class="okw-num" style="font-weight:700;color:${v > 0 ? '#15803d' : (v < 0 ? '#dc2626' : '#475569')};">${escapeHtml(vText)}</td>
                        </tr>`;
                    }).join('')}
                </tbody>
            </table>` : `
            <div class="pr-section-bar" style="margin-top:16px;">Itemized Breakdown</div>
            <table class="pr-items-tbl" data-no-table-tools="1">
                <thead>
                    <tr>
                        <th style="width:36px;">#</th>
                        <th>Item Description</th>
                        <th>Barcode / SKU</th>
                        <th class="okw-num" style="width:70px;">Qty</th>
                        <th class="okw-num" style="width:120px;">Unit Price / Cost</th>
                        <th class="okw-num" style="width:125px;">Line Total</th>
                    </tr>
                </thead>
                <tbody>
                    ${items.map((it, idx) => {
                        const qty = Number(it.qty ?? it.quantity ?? 1);
                        const unit = Number(it.price ?? it.unit_cost ?? it.cost ?? 0);
                        const line = Number(it.line_total ?? (qty * unit));
                        return `<tr>
                            <td>${idx + 1}</td>
                            <td><strong>${escapeHtml(it.name || it.product_name || it.product_barcode || it.barcode || 'Item')}</strong></td>
                            <td>${escapeHtml(it.barcode || it.product_barcode || '—')}</td>
                            <td class="okw-num">${escapeHtml(qty)}</td>
                            <td class="okw-num">${fmtC(unit)}</td>
                            <td class="okw-num"><strong>${fmtC(line)}</strong></td>
                        </tr>`;
                    }).join('')}
                </tbody>
            </table>`) : (parsedItemsList.length ? `
            <div class="pr-section-bar" style="margin-top:16px;">Itemized Breakdown</div>
            <table class="pr-items-tbl">
                <thead>
                    <tr>
                        <th style="width:42px;">#</th>
                        <th>Item Description</th>
                        <th class="okw-num" style="width:90px;">Qty</th>
                    </tr>
                </thead>
                <tbody>
                    ${parsedItemsList.map((it, idx) => `<tr>
                        <td>${idx + 1}</td>
                        <td><strong>${escapeHtml(it.name)}</strong></td>
                        <td class="okw-num">${escapeHtml(it.qty)}</td>
                    </tr>`).join('')}
                </tbody>
            </table>` : '');

        const totalRows = [];
        if (items.length) totalRows.push(['Total Items', `${items.length} (${items.reduce((s, i) => s + Number(i.qty ?? i.quantity ?? 1), 0)} units)`]);
        if (subtotal !== null) totalRows.push(['Subtotal', fmtC(subtotal)]);
        if (discount !== null && Number(discount) > 0) totalRows.push(['Discount', '-' + fmtC(discount)]);
        if (tax !== null && Number(tax) > 0) totalRows.push(['Tax', fmtC(tax)]);
        if (shipping !== null && Number(shipping) > 0) totalRows.push(['Shipping', fmtC(shipping)]);
        if (netTotal !== null) totalRows.push(['Net Total Amount', fmtC(netTotal), true]);
        if (paidAmount !== null) totalRows.push(['Amount Paid', fmtC(paidAmount)]);
        if (balanceDue !== null) totalRows.push(['Balance Due', fmtC(balanceDue)]);

        const totalsHtml = totalRows.length ? `
            <div style="margin-top:16px;display:flex;justify-content:flex-end;">
                <table class="pr-totals-tbl" data-no-table-tools="1">
                    <tbody>
                    ${totalRows.map(([k, v, bold]) => `
                        <tr class="${bold ? 'pr-net-row' : ''}">
                            <td class="pr-tot-lbl">${escapeHtml(k)}</td>
                            <td class="pr-tot-val">${escapeHtml(v)}</td>
                        </tr>`).join('')}
                    </tbody>
                </table>
            </div>` : '';

        const sharedDocStyles = `
            * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
            .pr-banner { display:flex; justify-content:space-between; align-items:flex-start; gap:18px; border-bottom:3px solid var(--brand, #1F3A60); padding-bottom:12px; margin-bottom:16px; position:relative; }
            .pr-banner::after { content:""; position:absolute; left:0; bottom:-3px; width:130px; height:3px; background:var(--brick, #F9A51A); }
            .pr-brand { display:flex; flex-direction:column; align-items:flex-start; gap:3px; text-align:left; }
            .pr-brand img { height:46px; max-width:150px; object-fit:contain; margin-bottom:4px; }
            .pr-company { font-size:16px; font-weight:800; color:var(--brand, #1F3A60); text-transform:uppercase; letter-spacing:0.02em; line-height:1.25; }
            .pr-company-sub { font-size:11px; color:var(--ink-2, #334155); margin-top:2px; line-height:1.45; }
            .pr-doc-right { text-align:right; display:flex; flex-direction:column; align-items:flex-end; gap:5px; }
            .pr-doc-title { font-size:17px; font-weight:800; color:var(--brand, #1F3A60); text-transform:uppercase; letter-spacing:0.03em; }
            .pr-ref-pill { display:inline-block; padding:3px 10px; border-radius:4px; background:var(--frame-active, #EFF4FB); border:1px solid var(--edge-strong, #BFDBFE); color:var(--brand, #1F3A60); font-size:11.5px; font-weight:700; }
            .pr-date-pill { display:inline-block; padding:3px 10px; border-radius:4px; background:var(--sheet-2, #F8FAFC); border:1px solid var(--edge-strong, #CBD5E1); color:var(--ink-2, #334155); font-size:11px; font-weight:600; }
            .pr-section-bar { background:var(--brand, #1F3A60); color:#FFFFFF; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; padding:6px 10px; border-radius:4px 4px 0 0; }
            .pr-col-tbl, .pr-meta-tbl, .pr-items-tbl { width:100%; border-collapse:collapse; font-size:12.5px; border:1px solid var(--edge-strong, #CBD5E1); }
            .pr-col-tbl thead th { background:var(--sheet-2, #EFF4FB); color:var(--brand, #1F3A60); font-weight:700; font-size:10.5px; text-transform:uppercase; letter-spacing:0.04em; padding:7px 10px; border:1px solid var(--edge-strong, #CBD5E1); text-align:left; }
            .pr-col-tbl tbody td { background:var(--sheet, #FFFFFF); color:var(--ink, #0f172a); font-weight:600; padding:8px 10px; border:1px solid var(--edge-strong, #CBD5E1); vertical-align:top; word-break:break-word; }
            .pr-meta-lbl { background:var(--sheet-2, #EFF4FB); color:var(--brand, #1F3A60); font-weight:700; font-size:11px; text-transform:uppercase; letter-spacing:0.03em; padding:7px 10px; border:1px solid var(--edge-strong, #CBD5E1); width:18%; }
            .pr-meta-val { background:var(--sheet, #FFFFFF); color:var(--ink, #0f172a); font-weight:600; padding:7px 10px; border:1px solid var(--edge-strong, #CBD5E1); width:32%; }
            .pr-items-tbl thead th { background:var(--brand, #273990); color:#FFFFFF; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; padding:8px 9px; border:1px solid var(--brand, #273990); text-align:left; }
            .pr-items-tbl tbody td { padding:7px 9px; border:1px solid var(--edge, #E2E8F0); background:var(--sheet, #FFFFFF); color:var(--ink, #0f172a); }
            .pr-items-tbl tbody tr:nth-child(even) td { background:var(--frame, #F4F7FC); }
            .okw-num { text-align:right !important; }
            .pr-totals-tbl { min-width:300px; border-collapse:collapse; border:1px solid var(--edge-strong, #CBD5E1); font-size:12.5px; }
            .pr-tot-lbl { background:var(--sheet-2, #EFF4FB); color:var(--brand, #1F3A60); font-weight:600; padding:7px 12px; border:1px solid var(--edge-strong, #CBD5E1); }
            .pr-tot-val { background:var(--sheet, #FFFFFF); color:var(--ink, #0f172a); font-weight:700; text-align:right; padding:7px 12px; border:1px solid var(--edge-strong, #CBD5E1); }
            .pr-net-row .pr-tot-lbl, .pr-net-row .pr-tot-val { background:var(--brand, #1F3A60) !important; color:#FFFFFF !important; font-size:14px; font-weight:800; border-color:var(--brand, #1F3A60); }
            .pr-notes-box { margin-top:14px; padding:10px 12px; border:1px solid var(--edge-strong, #BFD0E6); background:var(--sheet-2, #EFF4FB); color:var(--ink, #0f172a); font-size:12px; border-radius:6px; }
        `;

        const detailsStackedHtml = formatCompanyDetailsStackedHtml(profile);
        const bodyHtml = `
            <div class="pr-banner">
                <div class="pr-brand">
                    <img class="pr-brand-logo" src="${escapeHtml(profile.logoUrl)}" alt="${escapeHtml(profile.name)}">
                    <div class="pr-company">${escapeHtml(profile.name)}</div>
                    ${detailsStackedHtml ? `<div class="pr-company-sub">${detailsStackedHtml}</div>` : ''}
                </div>
                <div class="pr-doc-right">
                    <div class="pr-doc-title">${escapeHtml(title)}</div>
                    ${resolvedRef ? `<div class="pr-ref-pill">${escapeHtml(resolvedRef)}</div>` : ''}
                    ${resolvedDate ? `<div class="pr-date-pill">Date: ${escapeHtml(resolvedDate)}</div>` : ''}
                </div>
            </div>
            ${metaTableHtml}
            ${itemsHtml}
            ${extraHtml}
            ${totalsHtml}
            ${notes ? `<div class="pr-notes-box"><strong>Notes:</strong> ${escapeHtml(notes)}</div>` : ''}
        `;

        const backdrop = document.createElement('div');
        backdrop.id = 'okw-printable-record-modal';
        backdrop.setAttribute('role', 'dialog');
        backdrop.setAttribute('aria-modal', 'true');
        backdrop.setAttribute('aria-label', title);
        backdrop.style.cssText = 'position:fixed;inset:0;background:rgba(11,16,23,0.62);z-index:10060;display:flex;align-items:center;justify-content:center;padding:16px;';
        backdrop.innerHTML = `
            <div class="okw-card" style="width:min(1380px, calc(100vw - 24px));max-width:1380px;max-height:92vh;overflow-y:auto;padding:22px 26px;box-shadow:0 20px 50px rgba(0,0,0,0.3);background:var(--sheet, #fff);color:var(--ink, #0f172a);border:1px solid var(--edge, #e2e8f0);">
                <style>${sharedDocStyles}</style>
                ${Array.isArray(opts.actions) && opts.actions.length ? '<div id="okw-pr-extra-actions" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid var(--edge, #e2e8f0);"></div>' : ''}
                <div id="okw-print-record-body">${bodyHtml}</div>
                <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:18px;padding-top:14px;border-top:1px solid #e2e8f0;">
                    <button type="button" class="okw-btn okw-btn-outline" id="okw-pr-close">Close</button>
                    <button type="button" class="okw-btn okw-btn-primary" id="okw-pr-print">${escapeHtml(opts.printLabel || 'Print Form')}</button>
                </div>
            </div>`;
        document.body.appendChild(backdrop);
        const modalLogo = backdrop.querySelector('.pr-brand-logo');
        if (modalLogo) {
            modalLogo.addEventListener('error', () => { modalLogo.style.display = 'none'; });
        }
        const closeRecordModal = () => {
            document.removeEventListener('keydown', onEscRecord);
            backdrop.remove();
        };
        const onEscRecord = (ev) => { if (ev.key === 'Escape') closeRecordModal(); };
        document.addEventListener('keydown', onEscRecord);
        backdrop.querySelector('#okw-pr-close').onclick = closeRecordModal;
        const extraHost = backdrop.querySelector('#okw-pr-extra-actions');
        if (extraHost && Array.isArray(opts.actions) && opts.actions.length) {
            opts.actions.forEach((act) => {
                if (!act || !act.label || typeof act.onClick !== 'function') return;
                const b = document.createElement('button');
                b.type = 'button';
                b.className = act.className || 'okw-btn okw-btn-outline';
                b.textContent = act.label;
                b.addEventListener('click', () => {
                    if (act.closeFirst !== false) closeRecordModal();
                    act.onClick();
                });
                extraHost.appendChild(b);
            });
        }
        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeRecordModal(); });
        // Receipt layout: narrow 80mm thermal-printer style instead of the A4 table document.
        const buildReceiptDoc = () => {
            const rc = (n) => escapeHtml(fmtC(n));
            const itemRows = items.length ? items.map((it) => {
                const qty = Number(it.qty ?? it.quantity ?? 1);
                const unit = Number(it.price ?? it.unit_cost ?? it.cost ?? 0);
                const line = Number(it.line_total ?? (qty * unit));
                return `<div class="r-item"><div class="r-iname">${escapeHtml(it.name || it.product_name || it.product_barcode || it.barcode || 'Item')}</div>
                    <div class="r-iline"><span>${escapeHtml(qty)} x ${rc(unit)}</span><span>${rc(line)}</span></div></div>`;
            }).join('') : parsedItemsList.map((it) => `<div class="r-item"><div class="r-iline"><span class="r-iname">${escapeHtml(it.name)}</span><span>x${escapeHtml(it.qty)}</span></div></div>`).join('');
            const totQty = items.reduce((s, i) => s + Number(i.qty ?? i.quantity ?? 1), 0);
            const totals = [];
            if (items.length) totals.push(['Total Qty', String(Number(totQty.toFixed(3)))]);
            totalRows.filter(r => r[0] !== 'Total Items').forEach(r => totals.push([r[0], r[1], r[2]]));
            const sub = detailsStackedHtml ? `<div class="r-sub">${detailsStackedHtml}</div>` : '';
            return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(profile.name)} - ${escapeHtml(title)}</title><style>
                @page{size:80mm auto;margin:0 1mm 1mm;}
                *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;}
                body{margin:0;padding:0 1mm;width:100%;max-width:68mm;margin:0 auto;font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif;font-size:11px;font-weight:600;color:#000;line-height:1.35;}
                .r-c{text-align:center;}
                .r-name{font-size:15px;font-weight:800;text-transform:uppercase;margin:0 0 2px;}
                .r-sub{font-size:11px;font-weight:600;overflow-wrap:anywhere;}
                .r-type{display:inline-block;margin:6px 0 2px;padding:2px 12px;border:2px solid #000;border-radius:3px;font-size:14px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;}
                .r-hr{border:0;border-top:1px dashed #000;margin:6px 0;}
                .r-row{display:flex;justify-content:space-between;gap:8px;margin:1px 0;}
                .r-row span:last-child{text-align:right;font-weight:700;overflow-wrap:anywhere;}
                .r-item{margin:3px 0;}
                .r-iname{font-weight:700;overflow-wrap:anywhere;}
                .r-iline{display:flex;justify-content:space-between;gap:8px;}
                .r-tot{font-size:15px;font-weight:800;border-top:2px solid #000;margin-top:4px;padding-top:4px;}
                .r-note{margin-top:6px;font-size:11px;overflow-wrap:anywhere;}
                .r-foot{text-align:center;margin-top:8px;font-size:11px;}
            </style></head><body>
                <div class="r-c"><div class="r-name">${escapeHtml(profile.name)}</div>${sub}
                <div class="r-type">${escapeHtml(title)}</div></div>
                <hr class="r-hr">
                ${resolvedRef ? `<div class="r-row"><span>Ref #:</span><span>${escapeHtml(resolvedRef)}</span></div>` : ''}
                ${resolvedDate ? `<div class="r-row"><span>Date:</span><span>${escapeHtml(resolvedDate)}</span></div>` : ''}
                ${summaryFields.map(([k, v]) => `<div class="r-row"><span>${escapeHtml(k)}:</span><span>${escapeHtml(v)}</span></div>`).join('')}
                ${itemRows ? `<hr class="r-hr"><div class="r-row"><span>ITEM</span><span>TOTAL</span></div><hr class="r-hr">${itemRows}` : ''}
                <hr class="r-hr">
                ${totals.map(([k, v, big]) => `<div class="r-row ${big ? 'r-tot' : ''}"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`).join('')}
                ${receiptLines.length ? `<hr class="r-hr"><div class="r-iname">PAYMENTS</div>${receiptLines.map(([k, v]) => `<div class="r-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`).join('')}` : ''}
                ${notes ? `<div class="r-note"><strong>Notes:</strong> ${escapeHtml(notes)}</div>` : ''}
                <hr class="r-hr">
                <div class="r-foot">Thank you for your business<br>Printed: ${escapeHtml(new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</div>
            </body></html>`;
        };
        if (receipt) {
            // Preview the receipt exactly as it will print: a narrow paper-like sheet.
            const card = backdrop.firstElementChild;
            card.style.maxWidth = '380px';
            const holder = backdrop.querySelector('#okw-print-record-body');
            holder.innerHTML = '<iframe title="Receipt preview" style="width:100%;height:520px;border:1px dashed #cbd5e1;border-radius:6px;background:#fff;"></iframe>';
            const fr = holder.firstElementChild;
            fr.addEventListener('load', () => {
                try { fr.style.height = '60px'; fr.style.height = Math.min(fr.contentDocument.body.scrollHeight + 24, window.innerHeight * 0.7) + 'px'; } catch (_) { /* keep default height */ }
            });
            fr.srcdoc = buildReceiptDoc();
            const pbtn = backdrop.querySelector('#okw-pr-print');
            if (pbtn) pbtn.textContent = 'Print Receipt';
        }
        backdrop.querySelector('#okw-pr-print').onclick = () => {
            if (opts.printUrl) {
                window.open(opts.printUrl, '_blank', 'noopener');
                return;
            }
            const printDoc = receipt ? buildReceiptDoc() : `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(profile.name)} — ${escapeHtml(title)}</title><style>
                @page{size:A4 portrait;margin:13mm;}
                body{font-family:"IBM Plex Sans",system-ui,-apple-system,sans-serif;color:#0f172a;margin:0;padding:0;font-size:12px;background:#ffffff;}
                ${sharedDocStyles}
                .sig-row{display:flex;justify-content:space-between;margin-top:38px;font-size:11px;color:#475569;}
                .sig-box{width:42%;border-top:1.5px solid #1F3A60;padding-top:6px;font-weight:600;color:#1F3A60;}
                .pr-print-foot{margin-top:18px;padding-top:8px;border-top:1px solid #CBD5E1;display:flex;justify-content:space-between;font-size:10px;color:#64748b;}
            </style></head><body>${bodyHtml}
                <div class="sig-row"><div class="sig-box">Prepared By / Signature</div><div class="sig-box">Approved / Received By</div></div>
                <div class="pr-print-foot"><span>${escapeHtml(profile.name)} — Official Document</span><span>Printed: ${escapeHtml(new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}</span></div>
            </body></html>`;
            let iframe = document.getElementById('okw-print-frame');
            if (iframe) iframe.remove();
            iframe = document.createElement('iframe');
            iframe.id = 'okw-print-frame';
            iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
            document.body.appendChild(iframe);
            const doc = iframe.contentWindow.document;
            doc.open(); doc.write(printDoc); doc.close();
            iframe.contentWindow.focus();
            setTimeout(() => { iframe.contentWindow.print(); }, 120);
        };
    }

    function humanizeAction(action) {
        return String(action || 'Activity')
            .replace(/_/g, ' ')
            .toLowerCase()
            .replace(/\b\w/g, c => c.toUpperCase());
    }

    function formatAuditSummary(action, raw) {
        let d = raw;
        if (typeof d === 'string') {
            try { d = JSON.parse(d); } catch (_) { return d; }
        }
        if (!d || typeof d !== 'object') return humanizeAction(action);

        const fmtC = (n) => (typeof window.formatCurrency === 'function'
            ? window.formatCurrency(n)
            : 'GH₵ ' + Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

        const parts = [];
        if (d.receipt_number || d.receiptNumber) parts.push(`Receipt #${d.receipt_number || d.receiptNumber}`);
        if (d.return_receipt) parts.push(`Return #${d.return_receipt}`);
        if (d.original_receipt) parts.push(`Orig #${d.original_receipt}`);
        if (d.quote_number) parts.push(`Quote ${d.quote_number}`);
        if (d.reference_no) parts.push(d.reference_no);
        if (d.po_id || d.poId) parts.push(`PO #${d.po_id || d.poId}`);
        if (d.label) parts.push(d.label);
        if (d.supplier_name) parts.push(`Supplier: ${d.supplier_name}`);
        if (d.customer_name) parts.push(`Customer: ${d.customer_name}`);
        if (d.name && !d.customer_name && !d.supplier_name) parts.push(d.name);
        if (d.category && !d.changes) parts.push(d.category);

        if (d.total !== undefined) parts.push(fmtC(d.total));
        else if (d.total_amount !== undefined) parts.push(fmtC(d.total_amount));
        else if (d.refund_total !== undefined) parts.push(`Refund ${fmtC(d.refund_total)}`);
        else if (d.amount !== undefined) parts.push(fmtC(d.amount));

        const fmtItemList = (arr, limit = 10) => {
            const shown = arr.slice(0, limit).map(it => {
                const nm = it.name || it.product_name || it.barcode || 'Item';
                const unit = it.unit_name ? ` ${it.unit_name}` : '';
                if (it.old_qty !== undefined && it.new_qty !== undefined) {
                    const v = Number(it.variance ?? (Number(it.new_qty) - Number(it.old_qty)));
                    return `${nm} (${it.old_qty} → ${it.new_qty}${unit}, ${v >= 0 ? '+' : ''}${v})`;
                }
                const qty = it.returned_qty ?? it.qty ?? it.quantity ?? 1;
                return `${nm} ×${qty}${unit}`;
            }).join(', ');
            return `${shown}${arr.length > limit ? `, +${arr.length - limit} more` : ''}`;
        };

        const actUp = String(action || '').toUpperCase();
        if (Array.isArray(d.items) && d.items.length) {
            const lbl = /RETURN/.test(actUp) ? 'Returned'
                : (/SALE|CHECKOUT/.test(actUp) ? 'Sold'
                : (/STOCK_TAKE|ADJUST/.test(actUp) ? 'Qty changed'
                : (/ADD|CREATE/.test(actUp) ? 'Added' : 'Items')));
            parts.push(`${lbl} (${d.items.length}): ${fmtItemList(d.items)}`);
        } else if (d.product || d.product_name) {
            const nm = d.product || d.product_name;
            if (d.previousQty !== undefined && d.newQty !== undefined) {
                parts.push(`${nm} (${d.previousQty} → ${d.newQty}${d.change ? ', ' + d.change : ''})`);
            } else if (d.stock !== undefined) {
                parts.push(`${nm} (Qty: ${d.stock})`);
            } else {
                parts.push(nm);
            }
        }
        if (Array.isArray(d.items_added) && d.items_added.length) {
            parts.push(`Added (${d.items_added.length}): ${fmtItemList(d.items_added)}`);
        }
        if (Array.isArray(d.items_changed) && d.items_changed.length) {
            parts.push(`Qty changed (${d.items_changed.length}): ${fmtItemList(d.items_changed)}`);
        }
        if (Array.isArray(d.items_updated) && d.items_updated.length) {
            parts.push(`Updated (${d.items_updated.length}): ${fmtItemList(d.items_updated)}`);
        }
        if (Array.isArray(d.return_items) && d.return_items.length) {
            parts.push(`Returned (${d.return_items.length}): ${fmtItemList(d.return_items)}`);
        }
        if (Array.isArray(d.items_removed) && d.items_removed.length) {
            const rLbl = /RETURN/.test(actUp) ? 'Returned' : 'Removed';
            parts.push(`${rLbl} (${d.items_removed.length}): ${fmtItemList(d.items_removed)}`);
        }
        if (d.changes && typeof d.changes === 'object' && Object.keys(d.changes).length) {
            const diffStr = Object.entries(d.changes).slice(0, 6).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v.from} → ${v.to}`).join(', ');
            parts.push(`Amended (${diffStr})`);
        }
        if (d.quantity_adjusted !== undefined && !(Array.isArray(d.items) && d.items.length)) {
            parts.push(`${d.product_name || d.product_barcode || ''} (${Number(d.quantity_adjusted) >= 0 ? '+' : ''}${d.quantity_adjusted})`);
        }
        if (Array.isArray(d.itemsAdded) && d.itemsAdded.length) {
            parts.push(`Added (${d.itemsAdded.length}): ${fmtItemList(d.itemsAdded)}`);
        }
        if (Array.isArray(d.itemsChanged) && d.itemsChanged.length) {
            parts.push(`Qty changed (${d.itemsChanged.length}): ${fmtItemList(d.itemsChanged)}`);
        }
        if (Array.isArray(d.stockCredited) && d.stockCredited.length) {
            parts.push(`Reduced/Returned (${d.stockCredited.length}): ${fmtItemList(d.stockCredited)}`);
        }
        if (d.oldTotal !== undefined && d.newTotal !== undefined && Number(d.oldTotal) !== Number(d.newTotal)) {
            parts.push(`Total: ${fmtC(d.oldTotal)} → ${fmtC(d.newTotal)}`);
        }
        if (Array.isArray(d.stock_changes) && d.stock_changes.length) {
            parts.push(`Stock adjusted (${d.stock_changes.length}): ${fmtItemList(d.stock_changes)}`);
        }
        if (d.reason) parts.push(`Reason: ${d.reason}`);

        if (!parts.length) {
            const branch = d.store_location || d.branch || '';
            const actor = d.actor_name || '';
            const role = d.actor_role ? String(d.actor_role).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '';
            const summary = [humanizeAction(action)];
            if (branch) summary.push(branch);
            else if (actor) summary.push(role ? `${actor} (${role})` : actor);
            return summary.join(' · ');
        }
        const branch = d.store_location || d.branch;
        if (branch && !parts.includes(branch)) parts.push(branch);
        return parts.join(' · ');
    }

    async function openAuditDetailModal(log = {}) {
        const prev = document.getElementById('okw-audit-detail-modal');
        if (prev) prev.remove();

        let d = log.rawDetails !== undefined ? log.rawDetails : log.details;
        if (typeof d === 'string') {
            try { d = JSON.parse(d); } catch (_) { d = d ? { note: d } : {}; }
        }
        d = (d && typeof d === 'object' && !Array.isArray(d)) ? d : {};

        const fmtC = (n) => (typeof window.formatCurrency === 'function'
            ? window.formatCurrency(n)
            : 'GH₵ ' + Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

        const itemsAdded = Array.isArray(d.items) ? d.items : [];
        const itemsRemoved = Array.isArray(d.items_removed) ? d.items_removed : [];
        const changes = (d.changes && typeof d.changes === 'object') ? Object.entries(d.changes) : [];
        const payments = Array.isArray(d.payments) ? d.payments : [];
        const staffName = log.user || log.user_name || d.actor_name || 'Staff';
        const roleLabel = String(log.role || log.user_role || d.actor_role || 'Staff').replace(/_/g, ' ').toUpperCase();
        const timeStr = log.time || (log.created_at ? new Date(log.created_at).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
        const branchStr = d.store_location || d.branch || '—';
        const refNo = d.receipt_number || d.receiptNumber || d.return_receipt || d.quote_number || d.reference_no || (d.po_id ? `PO-${d.po_id}` : '');
        const totalVal = d.total ?? d.total_amount ?? d.refund_total ?? d.amount ?? null;

        const SKIP_KEYS = new Set([
            'actor_name', 'actor_role', 'branch', 'store_location', 'items', 'items_removed',
            'changes', 'payments', 'receipt_number', 'receiptNumber', 'quote_number', 'reference_no',
            'po_id', 'total', 'total_amount', 'refund_total', 'amount', 'subtotal', 'discount_amount',
            'paid_amount', 'balance_due', 'change_amount', 'customer_name', 'supplier_name', 'reason', 'notes'
        ]);
        const extraMeta = Object.entries(d)
            .filter(([k, v]) => !SKIP_KEYS.has(k) && v !== null && v !== undefined && v !== '' && typeof v !== 'object')
            .map(([k, v]) => [k.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()), String(v)]);

        const metaRows = [
            ['Action', `${humanizeAction(log.action)} (${log.action || ''})`],
            ['Staff', staffName],
            ['Role', roleLabel],
            ['Branch / Location', branchStr],
            ['Timestamp', timeStr],
            ...(log.ip || log.ip_address ? [['IP Address', log.ip || log.ip_address]] : []),
            ...(d.customer_name ? [['Customer', d.customer_name]] : []),
            ...(d.supplier_name ? [['Supplier', d.supplier_name]] : []),
            ...(payments.length ? [['Payments', payments.map(p => `${p.method}: ${fmtC(p.amount)}`).join(', ')]] : []),
            ...extraMeta
        ];

        const extraSections = [];
        if (Object.keys(d).length) {
            extraSections.push(`
                <details style="margin-top:16px;border:1px solid var(--edge,#e2e8f0);border-radius:8px;padding:10px 12px;background:var(--frame,#f8fafc);">
                    <summary style="cursor:pointer;font-size:12px;font-weight:700;color:var(--muted,#64748b);user-select:none;">Technical Event Payload (Raw Audit Data)</summary>
                    <pre style="margin:10px 0 0;padding:10px;border-radius:6px;background:var(--sheet,#fff);border:1px solid var(--edge,#e2e8f0);font-size:11.5px;overflow-x:auto;white-space:pre-wrap;word-break:break-word;color:var(--ink-2,#334155);">${escapeHtml(JSON.stringify(d, null, 2))}</pre>
                </details>`);
        }

        if (itemsRemoved.length) {
            extraSections.push(`
                <div style="margin-top:16px;">
                    <div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#b91c1c;margin-bottom:6px;">Items Removed / Returned / Deleted (${itemsRemoved.length})</div>
                    <table class="okw-table" style="width:100%;border-collapse:collapse;font-size:13px;">
                        <thead><tr><th>Item</th><th>Barcode</th><th class="okw-num">Qty</th><th class="okw-num">Unit Price</th><th class="okw-num">Total</th></tr></thead>
                        <tbody>${itemsRemoved.map(it => `<tr>
                            <td><strong>${escapeHtml(it.name || it.barcode || 'Item')}</strong></td>
                            <td>${escapeHtml(it.barcode || '—')}</td>
                            <td class="okw-num">${escapeHtml(it.qty ?? 1)}</td>
                            <td class="okw-num">${it.price !== undefined ? fmtC(it.price) : '—'}</td>
                            <td class="okw-num"><strong>${it.line_total !== undefined ? fmtC(it.line_total) : (it.price !== undefined ? fmtC(Number(it.price) * Number(it.qty || 1)) : '—')}</strong></td>
                        </tr>`).join('')}</tbody>
                    </table>
                </div>`);
        }
        if (changes.length) {
            extraSections.push(`
                <div style="margin-top:16px;">
                    <div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#b45309;margin-bottom:6px;">Amended Fields (Before → After)</div>
                    <table class="okw-table" style="width:100%;border-collapse:collapse;font-size:13px;">
                        <thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead>
                        <tbody>${changes.map(([k, v]) => `<tr>
                            <td><strong>${escapeHtml(k.replace(/_/g, ' '))}</strong></td>
                            <td>${escapeHtml(v && v.from !== undefined ? v.from : '—')}</td>
                            <td><strong>${escapeHtml(v && v.to !== undefined ? v.to : '—')}</strong></td>
                        </tr>`).join('')}</tbody>
                    </table>
                </div>`);
        }

        await openPrintableRecord({
            title: `Activity Log — ${humanizeAction(log.action)}`,
            refNumber: refNo,
            date: timeStr,
            partyLabel: d.supplier_name ? 'Supplier' : (d.customer_name ? 'Customer' : 'Performed By'),
            partyName: d.supplier_name || d.customer_name || staffName,
            branch: branchStr,
            status: d.status ? String(d.status).toUpperCase() : '',
            paymentStatus: d.payment_status || '',
            metaRows,
            items: itemsAdded,
            subtotal: d.subtotal !== undefined ? Number(d.subtotal) : null,
            discount: d.discount_amount !== undefined ? Number(d.discount_amount) : null,
            netTotal: totalVal !== null ? Number(totalVal) : null,
            paidAmount: d.paid_amount !== undefined ? Number(d.paid_amount) : null,
            balanceDue: d.balance_due !== undefined ? Number(d.balance_due) : null,
            notes: [d.reason, d.notes].filter(Boolean).join(' · '),
            extraHtml: extraSections.join('')
        });
    }

    function ensureRowExpandStyles() {
        if (document.getElementById('okw-row-expand-styles')) return;
        const st = document.createElement('style');
        st.id = 'okw-row-expand-styles';
        st.textContent = `
            table tbody tr.okw-expandable-row { cursor: pointer; transition: background-color 0.14s ease; }
            table tbody tr.okw-expandable-row:hover td { background: var(--frame-hover, rgba(39, 57, 144, 0.045)) !important; }
            table tbody tr.okw-row-expanded td { background: var(--frame-active, #EFF4FB) !important; border-bottom-color: var(--brand, #273990) !important; }
            table tbody tr.okw-row-expand-detail td { padding: 0 !important; background: var(--frame, #F8FAFC) !important; border-bottom: 2px solid var(--brand, #273990) !important; }
            .okw-expand-card { padding: 14px 18px; border-left: 4px solid var(--brand, #273990); background: var(--frame, #F8FAFC); }
            .okw-expand-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 1px solid var(--edge, #E2E8F0); }
            .okw-expand-title { font-size: 12.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.04em; color: var(--brand, #1F3A60); }
            .okw-expand-actions { display: inline-flex; gap: 8px; align-items: center; }
            .okw-expand-btn { padding: 4px 10px; border-radius: 6px; font-size: 11.5px; font-weight: 600; cursor: pointer; border: 1px solid var(--edge-strong, #CBD5E1); background: var(--sheet, #FFFFFF); color: var(--brand, #1F3A60); }
            .okw-expand-btn:hover { border-color: var(--brand, #273990); background: var(--frame-active, #EFF4FB); }
            .okw-expand-btn-primary { background: var(--brand, #1F3A60); border-color: var(--brand, #1F3A60); color: #FFFFFF; }
            .okw-expand-btn-primary:hover { background: var(--brand-hover, var(--brand, #273990)); border-color: var(--brand-hover, var(--brand, #273990)); color: #FFFFFF; }
            .okw-expand-table-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; background: var(--sheet, #FFFFFF); border: 1px solid var(--edge, #E2E8F0); border-radius: 8px; }
            .okw-expand-table { width: 100%; border-collapse: collapse; font-size: 12.5px; display: table !important; }
            .okw-expand-table th { text-align: left; padding: 8px 12px; font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted, #64748B); background: var(--sheet-2, #F1F5F9) !important; border-bottom: 1px solid var(--edge, #E2E8F0); border-right: 1px solid var(--edge, #E2E8F0); white-space: nowrap; }
            .okw-expand-table th:last-child, .okw-expand-table td:last-child { border-right: 0; }
            .okw-expand-table td { padding: 9px 12px !important; font-size: 13px; font-weight: 600; color: var(--ink, #0F172A); background: var(--sheet, #FFFFFF) !important; border-bottom: 0 !important; border-right: 1px solid var(--edge, #E2E8F0); max-width: 260px; white-space: normal; word-break: break-word; vertical-align: top; }
        `;
        document.head.appendChild(st);
    }

    function toggleExpandTableRow(tr, { title = 'Record Details', fields = [], colSpan = 1, onFullDetails = null } = {}) {
        ensureRowExpandStyles();
        if (!tr || !tr.parentNode) return;
        const next = tr.nextElementSibling;
        if (next && next.classList.contains('okw-row-expand-detail')) {
            next.remove();
            tr.classList.remove('okw-row-expanded');
            return;
        }
        tr.classList.add('okw-row-expanded');
        const detailTr = document.createElement('tr');
        detailTr.className = 'okw-row-expand-detail';
        const safeFields = (fields || []).filter(([k]) => k && !/^(action|actions|inspect)$/i.test(String(k).trim()));
        const td = document.createElement('td');
        td.colSpan = Math.max(1, colSpan);
        td.innerHTML = `
            <div class="okw-expand-card">
                <div class="okw-expand-head">
                    <span class="okw-expand-title">${escapeHtml(title)}</span>
                    <div class="okw-expand-actions">
                        ${typeof onFullDetails === 'function' ? '<button type="button" class="okw-expand-btn okw-expand-btn-primary" data-exp-full>Full Details</button>' : ''}
                        <button type="button" class="okw-expand-btn ${typeof onFullDetails === 'function' ? '' : 'okw-expand-btn-primary'}" data-exp-print>Print Record</button>
                        <button type="button" class="okw-expand-btn" data-exp-close>Collapse</button>
                    </div>
                </div>
                <div class="okw-expand-table-wrap">
                    <table class="okw-expand-table" data-okw-managed="1" data-no-pagination="1">
                        <thead>
                            <tr>${safeFields.map(([k]) => `<th>${escapeHtml(k)}</th>`).join('')}</tr>
                        </thead>
                        <tbody>
                            <tr>${safeFields.map(([, v]) => `<td>${escapeHtml(v === null || v === undefined || v === '' ? '—' : v)}</td>`).join('')}</tr>
                        </tbody>
                    </table>
                </div>
            </div>
        `;
        detailTr.appendChild(td);
        tr.insertAdjacentElement('afterend', detailTr);

        const closeBtn = detailTr.querySelector('[data-exp-close]');
        if (closeBtn) closeBtn.addEventListener('click', (e) => { e.stopPropagation(); detailTr.remove(); tr.classList.remove('okw-row-expanded'); });
        const printBtn = detailTr.querySelector('[data-exp-print]');
        if (printBtn) printBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openPrintableRecord({ title, metaRows: safeFields });
        });
        const fullBtn = detailTr.querySelector('[data-exp-full]');
        if (fullBtn && typeof onFullDetails === 'function') {
            fullBtn.addEventListener('click', (e) => { e.stopPropagation(); onFullDetails(); });
        }
    }

    // Detects when a page/tab already renders its own collapsible Filters panel or custom filter bar,
    // so dataTable() and attachTableTools() never inject a duplicate second Filters panel.
    function hasExistingFilterPanel(node) {
        if (!node || !node.closest) return false;
        const localScope = node.closest('.okw-hub-panel, .tab-content, .view-section, section, .exp-card, .um-card') || node.closest('.page-wrap, main');
        if (localScope && localScope.querySelector('details.okw-cfilter:not([data-auto-cfilter]):not([data-table-cfilter])')) return true;
        if (localScope && localScope.querySelector('.exp-filters-grid, .sr-filters, .um-filters, #bp-filter-dd-btn, .stock-filter-bar, .returns-filter-bar, .filter-bar')) return true;
        const pageScope = node.closest('.page-wrap, main');
        if (pageScope) {
            const hubBar = pageScope.querySelector('.okw-hub-bar');
            if (hubBar && hubBar.querySelector('details.okw-cfilter')) return true;
            // Direct page-level explicit collapsible panels (e.g. sell.html, pos-transactions.html, expenses.html, stock-report.html, pos-register.html)
            const explicitPanels = pageScope.querySelectorAll('details.okw-cfilter:not([data-auto-cfilter]):not([data-table-cfilter])');
            for (const p of explicitPanels) {
                if (p.closest('.tab-content, .view-section, section') && p.closest('.tab-content, .view-section, section') !== node.closest('.tab-content, .view-section, section')) continue;
                return true;
            }
            if (pageScope.querySelector('#sell-cfilter-host details.okw-cfilter, #sell-filter-panel details.okw-cfilter')) return true;
        }
        return false;
    }

    function dataTable(container, opts) {
        const el = typeof container === 'string' ? document.querySelector(container) : container;
        if (!el) return;
        const {
            columns: rawColumns = [],
            rows = [],
            searchPlaceholder = 'Search...',
            exportFilename = 'okwesiwa-report.xlsx',
            printTitle = '',
            emptyText = 'No matching records found.'
        } = opts;
        let pageSize = opts.pageSize ?? 500;

        // Place trailing Action/Actions button column on the left (matching List Purchases & All Sales)
        const columns = Array.isArray(rawColumns) ? rawColumns.slice() : [];
        if (columns.length > 1) {
            const lastCol = columns[columns.length - 1];
            const lastLbl = String(lastCol && lastCol.label || '').trim().toLowerCase();
            if (lastLbl === 'action' || lastLbl === 'actions') {
                columns.unshift(columns.pop());
            }
        }

        let query = '';
        let sortKey = null;
        let sortDir = 1;
        let page = 1;
        const hiddenKeys = new Set();
        const colFilters = {};
        let dateFilterFrom = '';
        let dateFilterTo = '';

        // Auto-detect collapsible filterable columns from real table metadata (skip when custom panel provided)
        const AUTO_FILTER_RX = /^(business location|location|branch|store|customer|customer name|supplier|supplier name|client|client name|payment status|status|payment method|method|user|added by|cashier|staff|sold by|shipping status|category|brand|role|type|tier|source|sources|subscription|subscriptions)$/i;
        const dateColObj = columns.find(c => /\b(date|created|time)\b/i.test(String(c.label || '')) && !/update|expiry|due/i.test(String(c.label || '')));
        const skipAutoFilter = Boolean(opts.disableAutoFilter) || hasExistingFilterPanel(el);
        const autoFilterCols = skipAutoFilter ? [] : columns.filter(c => {
            const lbl = String(c.label || '').trim();
            if (!AUTO_FILTER_RX.test(lbl)) return false;
            const vals = new Set(rows.map(r => String(r[c.key] ?? '').trim()).filter(v => v && v !== '—' && v !== '-'));
            return vals.size >= 1 && vals.size <= 120;
        }).slice(0, 8);
        const showAutoFilter = !skipAutoFilter && (autoFilterCols.length > 0 || Boolean(dateColObj)) && rows.length > 0;
        const autoFilterHtml = showAutoFilter ? `
            <details class="okw-cfilter" data-auto-cfilter>
                <summary class="okw-cfilter-sum">
                    <span class="okw-cfilter-left">&#9776; Filters <span class="okw-cfilter-badge" data-cf-badge>0</span></span>
                    <span class="okw-cfilter-chev">&#9662;</span>
                </summary>
                <div class="okw-cfilter-body">
                    <div class="okw-cfilter-grid">
                        ${autoFilterCols.map(c => {
                            const vals = [...new Set(rows.map(r => String(r[c.key] ?? '').trim()).filter(v => v && v !== '—' && v !== '-'))].sort((a, b) => a.localeCompare(b));
                            return `<div class="okw-cfilter-field">
                                <label>${escapeHtml(c.label)}:</label>
                                <select class="okw-select" data-cf-key="${escapeHtml(c.key)}">
                                    <option value="">All</option>
                                    ${vals.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('')}
                                </select>
                            </div>`;
                        }).join('')}
                        ${dateColObj ? `<div class="okw-cfilter-field"><label>Date Range:</label><div data-cf-date></div></div>` : ''}
                    </div>
                    <div class="okw-cfilter-foot">
                        <button type="button" class="okw-btn okw-btn-outline" data-cf-reset style="height:30px;font-size:12px;">Reset Filters</button>
                    </div>
                </div>
            </details>
        ` : '';

        const getVisibleCols = () => columns.filter(c => !hiddenKeys.has(c.key));

        el.innerHTML = `
            ${autoFilterHtml}
            <div class="okw-dt-bar" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;">
                <input type="search" class="okw-input" data-search placeholder="${escapeHtml(searchPlaceholder)}" style="min-width:220px;flex:1;max-width:340px;height:36px;">
                <div class="okw-dt-actions" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;position:relative;">
                    <button type="button" class="okw-btn okw-btn-outline" data-export-csv style="height:36px;">Export CSV</button>
                    <button type="button" class="okw-btn okw-btn-outline" data-export-excel style="height:36px;">Export Excel</button>
                    <button type="button" class="okw-btn okw-btn-outline" data-print style="height:36px;">Print</button>
                    <div style="display:inline-flex;align-items:center;gap:4px;">
                        <select class="okw-select" data-pdf-orientation aria-label="PDF Orientation" style="height:36px;padding:0 8px;font-size:12px;">
                            <option value="portrait">PDF Portrait</option>
                            <option value="landscape">PDF Landscape</option>
                        </select>
                        <button type="button" class="okw-btn okw-btn-outline" data-export-pdf style="height:36px;">Export PDF</button>
                    </div>
                    <div style="position:relative;">
                        <button type="button" class="okw-btn okw-btn-outline" data-col-vis style="height:36px;">Columns &#9662;</button>
                        <div data-col-menu style="display:none;position:absolute;right:0;top:40px;min-width:190px;max-height:260px;overflow-y:auto;background:var(--color-surface,#fff);border:1px solid var(--color-border,#e2e8f0);border-radius:8px;padding:8px 10px;box-shadow:0 8px 24px rgba(15,23,42,0.12);z-index:50;">
                            ${columns.map(c => `
                                <label style="display:flex;align-items:center;gap:8px;padding:4px 2px;font-size:13px;cursor:pointer;color:var(--color-text,#1e293b);">
                                    <input type="checkbox" data-col-toggle="${escapeHtml(c.key)}" checked>
                                    <span>${escapeHtml(c.label)}</span>
                                </label>
                            `).join('')}
                        </div>
                    </div>
                </div>
            </div>
            <div data-pager-top style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:flex-start;margin-bottom:8px;font-size:13px;color:var(--color-text-muted);"></div>
            <div class="table-card">
                <table data-okw-managed="1" style="width:100%;border-collapse:collapse;">
                    <thead><tr></tr></thead>
                    <tbody></tbody>
                </table>
            </div>
            <div data-pager style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-top:10px;font-size:13px;color:var(--color-text-muted);"></div>
        `;

        const dtBar = el.querySelector('.okw-dt-bar');
        const dtActions = el.querySelector('.okw-dt-actions');
        const searchIn = el.querySelector('[data-search]');
        const theadRow = el.querySelector('thead tr');
        const tbody = el.querySelector('tbody');
        const pagerTop = el.querySelector('[data-pager-top]');
        const pager = el.querySelector('[data-pager]');
        const colBtn = el.querySelector('[data-col-vis]');
        const colMenu = el.querySelector('[data-col-menu]');
        compactExportMenu(el, { csv: '[data-export-csv]', excel: '[data-export-excel]', print: '[data-print]', orient: '[data-pdf-orientation]', pdf: '[data-export-pdf]' });
        const pdfOrient = el.querySelector('[data-pdf-orientation]');

        // Merge into the page's single-row filter/action bar when one exists right above this table
        const pageWrap = el.closest('.page-wrap');
        const dockBar = pageWrap
            ? (pageWrap.querySelector('.okw-hub-bar .okw-hub-toolbar') || pageWrap.querySelector('.okw-action-bar'))
            : null;
        if (dockBar && dockBar.querySelector('details.okw-filter-menu')) {
            const outerBar = dockBar.closest('.okw-hub-bar') || dockBar;
            if (outerBar.style.display !== 'none') {
                outerBar.classList.add('okw-bar-unified');
                dockBar.querySelectorAll('[data-dt-docked="1"]').forEach(n => n.remove());
                searchIn.dataset.dtDocked = '1';
                searchIn.classList.add('okw-dt-docked-search');
                dtActions.dataset.dtDocked = '1';
                dtActions.classList.add('okw-dt-docked-actions');
                dockBar.insertBefore(searchIn, dockBar.firstChild);
                const filterNode = dockBar.querySelector('details.okw-filter-menu');
                const insertAnchor = filterNode && filterNode.parentNode === dockBar
                    ? filterNode.nextSibling
                    : (filterNode && filterNode.parentNode && filterNode.parentNode.parentNode === dockBar ? filterNode.parentNode.nextSibling : null);
                dockBar.insertBefore(dtActions, insertAnchor);
                if (dtBar) dtBar.style.display = 'none';
            }
        }

        function getFiltered() {
            const q = query.trim().toLowerCase();
            const visCols = getVisibleCols();
            let list = rows.filter(r => {
                if (q && !visCols.some(c => String(r[c.key] ?? '').toLowerCase().includes(q))) return false;
                for (const [fk, fv] of Object.entries(colFilters)) {
                    if (fv && String(r[fk] ?? '').trim() !== fv) return false;
                }
                if (dateColObj && (dateFilterFrom || dateFilterTo)) {
                    const rawD = String(r[dateColObj.key] ?? r.created_at ?? '').trim();
                    const isoM = rawD.match(/(\d{4})-(\d{2})-(\d{2})/);
                    const gbM = !isoM ? rawD.match(/(\d{2})\/(\d{2})\/(\d{4})/) : null;
                    const ds = isoM ? `${isoM[1]}-${isoM[2]}-${isoM[3]}` : (gbM ? `${gbM[3]}-${gbM[2]}-${gbM[1]}` : '');
                    if (ds) {
                        if (dateFilterFrom && ds < dateFilterFrom) return false;
                        if (dateFilterTo && ds > dateFilterTo) return false;
                    }
                }
                return true;
            });
            if (sortKey) {
                list.sort((a, b) => {
                    const av = a[sortKey] ?? '';
                    const bv = b[sortKey] ?? '';
                    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * sortDir;
                    return String(av).localeCompare(String(bv)) * sortDir;
                });
            }
            return list;
        }

        function render() {
            const visCols = getVisibleCols();
            theadRow.innerHTML = visCols.map(c => {
                const arrow = sortKey === c.key ? (sortDir === 1 ? ' ▲' : ' ▼') : '';
                return `<th data-sort="${escapeHtml(c.key)}" class="${c.numeric ? 'numeric' : ''}" style="cursor:pointer;user-select:none;">${escapeHtml(c.label)}<span style="opacity:0.65;font-size:10px;">${arrow}</span></th>`;
            }).join('');
            theadRow.querySelectorAll('th[data-sort]').forEach(th => {
                th.addEventListener('click', () => {
                    const key = th.dataset.sort;
                    if (sortKey === key) sortDir *= -1;
                    else { sortKey = key; sortDir = 1; }
                    render();
                });
            });

            const filtered = getFiltered();
            const effPageSize = pageSize === 'all' ? Math.max(1, filtered.length) : Number(pageSize || 500);
            const totalPages = Math.max(1, Math.ceil(filtered.length / effPageSize));
            if (page > totalPages) page = totalPages;
            const startIdx = (page - 1) * effPageSize;
            const slice = filtered.slice(startIdx, startIdx + effPageSize);

            if (!visCols.length) {
                tbody.innerHTML = `<tr><td style="text-align:center;padding:28px;color:var(--color-text-muted);">No columns selected.</td></tr>`;
            } else if (slice.length === 0) {
                tbody.innerHTML = `<tr><td colspan="${visCols.length}" style="text-align:center;padding:28px;color:var(--color-text-muted);">${escapeHtml(emptyText)}</td></tr>`;
            } else {
                tbody.innerHTML = slice.map((r, rIdx) => `<tr data-row-idx="${rIdx}" class="okw-expandable-row" style="cursor:pointer;">${visCols.map(c => {
                    const content = typeof c.render === 'function' ? c.render(r[c.key], r) : escapeHtml(r[c.key] ?? '');
                    return `<td data-label="${escapeHtml(c.label)}" class="${c.numeric ? 'numeric' : ''}">${content}</td>`;
                }).join('')}</tr>`).join('');
                tbody.querySelectorAll('tr[data-row-idx]').forEach(tr => {
                    tr.addEventListener('click', (e) => {
                        if (e.target.closest('button, a, input, select, textarea, label, details, summary, [role="menu"], [role="menuitem"], .dropdown, .dropdown-menu, [data-onclick], [onclick]')) return;
                        const td = e.target.closest('td');
                        if (td && /^(action|actions)$/i.test(String(td.getAttribute('data-label') || '').trim())) return;
                        const row = slice[Number(tr.dataset.rowIdx)];
                        if (!row) return;
                        if (typeof opts.onRowClick === 'function') {
                            opts.onRowClick(row);
                            return;
                        }
                        const viewBtn = Array.from(tr.querySelectorAll('button')).find(b => /^(view|view details|view purchase|inspect)$/i.test((b.textContent || '').trim()) || /^view\b/i.test(String(b.getAttribute('title') || '').trim()));
                        if (viewBtn) {
                            viewBtn.click();
                            return;
                        }
                        const allMetaRows = columns
                            .filter(c => !/^(action|actions|inspect)$/i.test(String(c.label || '').trim()))
                            .map(c => {
                                const rawVal = typeof c.exportValue === 'function'
                                    ? c.exportValue(row)
                                    : (row[c.key] ?? '');
                                const textVal = (rawVal && typeof rawVal === 'object')
                                    ? Object.entries(rawVal).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object').map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join(' · ')
                                    : String(rawVal);
                                return [c.label, textVal || '—'];
                            });
                        openPrintableRecord({
                            title: getTitle(),
                            metaRows: allMetaRows
                        });
                    });
                });
            }
            const fromN = filtered.length ? startIdx + 1 : 0;
            const toN = startIdx + slice.length;
            if (pagerTop) {
                pagerTop.innerHTML = `
                    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                        <span>Showing ${fromN}–${toN} of ${filtered.length}</span>
                        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--color-text-muted,#64748b);">
                            Rows:
                            <select data-pagesize class="okw-select" style="height:30px;padding:0 8px;font-size:12.5px;width:auto;">
                                <option value="25"${String(pageSize) === '25' ? ' selected' : ''}>25</option>
                                <option value="50"${String(pageSize) === '50' ? ' selected' : ''}>50</option>
                                <option value="100"${String(pageSize) === '100' ? ' selected' : ''}>100</option>
                                <option value="500"${String(pageSize) === '500' ? ' selected' : ''}>500</option>
                                <option value="all"${String(pageSize) === 'all' ? ' selected' : ''}>All</option>
                            </select>
                        </label>
                    </div>
                `;
                const psSel = pagerTop.querySelector('[data-pagesize]');
                if (psSel) psSel.onchange = () => { pageSize = psSel.value === 'all' ? 'all' : Number(psSel.value); page = 1; render(); };
            }
            pager.innerHTML = `
                <span>Showing ${fromN}–${toN} of ${filtered.length}</span>
                <div style="display:flex;gap:6px;align-items:center;">
                    <button type="button" class="okw-btn okw-btn-outline" data-prev ${page <= 1 ? 'disabled' : ''}>Prev</button>
                    <span>Page ${page} / ${totalPages}</span>
                    <button type="button" class="okw-btn okw-btn-outline" data-next ${page >= totalPages ? 'disabled' : ''}>Next</button>
                </div>
            `;
            pager.querySelector('[data-prev]').onclick = () => { if (page > 1) { page--; render(); } };
            pager.querySelector('[data-next]').onclick = () => { if (page < totalPages) { page++; render(); } };
        }

        searchIn.addEventListener('input', () => { query = searchIn.value; page = 1; render(); });

        const cfBox = el.querySelector('[data-auto-cfilter]');
        if (cfBox) {
            const cfBadge = cfBox.querySelector('[data-cf-badge]');
            const updateCfBadge = () => {
                const cnt = Object.values(colFilters).filter(Boolean).length + ((dateFilterFrom || dateFilterTo) ? 1 : 0);
                if (cfBadge) {
                    cfBadge.textContent = String(cnt);
                    cfBadge.classList.toggle('has-active', cnt > 0);
                }
            };
            cfBox.querySelectorAll('[data-cf-key]').forEach(sel => {
                sel.addEventListener('change', () => {
                    colFilters[sel.dataset.cfKey] = sel.value;
                    page = 1;
                    updateCfBadge();
                    render();
                });
            });
            const cfDateEl = cfBox.querySelector('[data-cf-date]');
            if (cfDateEl) {
                dateRangePicker(cfDateEl, (r) => {
                    if (r.preset === 'all') { dateFilterFrom = ''; dateFilterTo = ''; }
                    else { dateFilterFrom = r.from || ''; dateFilterTo = r.to || ''; }
                    page = 1;
                    updateCfBadge();
                    render();
                }, { defaultPreset: 'all' });
            }
            const cfReset = cfBox.querySelector('[data-cf-reset]');
            if (cfReset) {
                cfReset.addEventListener('click', () => {
                    Object.keys(colFilters).forEach(k => delete colFilters[k]);
                    dateFilterFrom = ''; dateFilterTo = '';
                    cfBox.querySelectorAll('[data-cf-key]').forEach(sel => { sel.value = ''; });
                    const pSel = cfBox.querySelector('[data-preset]');
                    if (pSel) { pSel.value = 'all'; pSel.dispatchEvent(new Event('change')); }
                    page = 1;
                    updateCfBadge();
                    render();
                });
            }
        }

        colBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = colMenu.style.display === 'none';
            closeAllMenusExcept(willOpen ? colMenu : null);
            colMenu.style.display = willOpen ? 'block' : 'none';
        });
        colMenu.addEventListener('click', (e) => e.stopPropagation());
        if (!document.documentElement.dataset.okwColMenuClose) {
            document.documentElement.dataset.okwColMenuClose = '1';
            document.addEventListener('click', () => {
                document.querySelectorAll('[data-col-menu], [data-t-colmenu]').forEach(m => { m.style.display = 'none'; });
            });
        }
        colMenu.querySelectorAll('[data-col-toggle]').forEach(cb => {
            cb.addEventListener('change', () => {
                const k = cb.getAttribute('data-col-toggle');
                if (cb.checked) hiddenKeys.delete(k);
                else hiddenKeys.add(k);
                render();
            });
        });

        const getExportCols = () => {
            const vis = getVisibleCols();
            const printable = vis.filter(c => !/^(action|receipt)$/i.test(String(c.label || '').trim()) || typeof c.exportValue === 'function');
            return printable.length ? printable : vis;
        };
        const getTitle = () => printTitle || exportFilename.replace(/\.(xlsx|csv)$/i, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

        dtActions.querySelector('[data-export-csv]').onclick = () => {
            exportRowsToCsv(getExportCols(), getFiltered(), exportFilename);
        };
        dtActions.querySelector('[data-export-excel]').onclick = () => {
            exportRowsToExcel(getExportCols(), getFiltered(), exportFilename, getTitle());
        };
        dtActions.querySelector('[data-print]').onclick = () => {
            printRowsList(getExportCols(), getFiltered(), getTitle(), 'portrait');
        };
        dtActions.querySelector('[data-export-pdf]').onclick = () => {
            const orient = pdfOrient ? pdfOrient.value : 'portrait';
            printRowsList(getExportCols(), getFiltered(), getTitle(), orient);
        };
        render();
    }

    function enableTableSort(table) {
        if (!table || table.dataset.okwManaged === '1' || table.dataset.okwSortable === '1' || table.dataset.noSort === '1') return;
        if (table.querySelector('thead th[data-tx-sort]')) return;
        const thead = table.querySelector('thead');
        const tbody = table.querySelector('tbody');
        if (!thead || !tbody) return;
        const ths = Array.from(thead.querySelectorAll('th'));
        if (ths.length < 2) return;
        if (table.closest('#okw-today-profit-modal, #okw-cmd-modal, #okw-printable-record-modal, .modal, .modal-content')) return;

        table.dataset.okwSortable = '1';
        let activeSortCol = -1;
        let activeSortDir = 1;
        const parseCellVal = (cell) => {
            const s = String(cell ? (cell.textContent || '') : '').replace(/\s+/g, ' ').trim();
            if (!s || s === '—' || s === '-') return { kind: 'empty', val: '' };
            const cleaned = s.replace(/^(GH₵|GHS|¢|\$|€|£)\s*/i, '').replace(/,/g, '').replace(/%$/, '').trim();
            if (/^-?\d+(\.\d+)?$/.test(cleaned)) return { kind: 'num', val: parseFloat(cleaned) };
            const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
            if (dmy) {
                const yr = dmy[3].length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
                const ts = new Date(yr, Number(dmy[2]) - 1, Number(dmy[1]), Number(dmy[4] || 0), Number(dmy[5] || 0), Number(dmy[6] || 0)).getTime();
                if (!Number.isNaN(ts)) return { kind: 'num', val: ts };
            }
            if (/^\d{4}-\d{2}-\d{2}/.test(s) || /^[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}/.test(s) || /^\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}/.test(s)) {
                const ts = Date.parse(s);
                if (!Number.isNaN(ts)) return { kind: 'num', val: ts };
            }
            return { kind: 'str', val: s.toLowerCase() };
        };
        let activeSortTh = null;
        ths.forEach((th) => {
            if (th.querySelector('input[type="checkbox"]')) return;
            const labelText = (th.textContent || '').replace(/[▲▼]/g, '').trim();
            if (!labelText || /^(action|actions|inspect)$/i.test(labelText)) return;
            th.style.cursor = 'pointer';
            th.style.userSelect = 'none';
            th.title = 'Click to sort';
            th.addEventListener('click', (e) => {
                if (e.target.closest('input, button, select, a')) return;
                // Compute live DOM index so reordered Action columns never mis-sort
                const headerRow = th.parentElement;
                const liveColIdx = headerRow ? Array.from(headerRow.children).indexOf(th) : -1;
                if (liveColIdx < 0) return;
                if (activeSortTh === th) activeSortDir *= -1;
                else { activeSortTh = th; activeSortDir = 1; }
                activeSortCol = liveColIdx;
                (headerRow ? Array.from(headerRow.children) : ths).forEach((h) => {
                    let ind = h.querySelector('.okw-sort-ind');
                    if (!ind) {
                        ind = document.createElement('span');
                        ind.className = 'okw-sort-ind';
                        ind.style.cssText = 'margin-left:4px;font-size:10px;opacity:0.65;';
                        h.appendChild(ind);
                    }
                    ind.textContent = h === activeSortTh ? (activeSortDir === 1 ? '▲' : '▼') : '';
                });
                tbody.querySelectorAll('tr.okw-row-expand-detail').forEach(d => d.remove());
                tbody.querySelectorAll('tr.okw-row-expanded').forEach(r => r.classList.remove('okw-row-expanded'));
                const trs = Array.from(tbody.querySelectorAll('tr')).filter(tr => {
                    if (tr.classList.contains('okw-row-expand-detail') || tr.classList.contains('okw-sk-tr')) return false;
                    const cells = tr.querySelectorAll('td');
                    return cells.length > 1 || (cells.length === 1 && Number(cells[0].getAttribute('colspan') || 1) <= 1);
                });
                trs.sort((ra, rb) => {
                    const a = parseCellVal(ra.cells[liveColIdx]);
                    const b = parseCellVal(rb.cells[liveColIdx]);
                    if (a.kind === 'empty' && b.kind !== 'empty') return 1;
                    if (b.kind === 'empty' && a.kind !== 'empty') return -1;
                    if (a.kind === 'num' && b.kind === 'num') return (a.val - b.val) * activeSortDir;
                    return String(a.val).localeCompare(String(b.val), undefined, { numeric: true, sensitivity: 'base' }) * activeSortDir;
                });
                trs.forEach(tr => tbody.appendChild(tr));
            });
        });
    }

    function attachTableTools(table, opts = {}) {
        if (!table || table.dataset.okwManaged === '1' || table.dataset.okwToolsAttached === '1') return;
        const thead = table.querySelector('thead');
        const tbody = table.querySelector('tbody');
        if (!thead || !tbody) return;
        // Move trailing Action/Actions column left BEFORE reading th indices so Columns & Filters match visible headers
        try { moveTrailingActionColumnsLeft(table.parentElement || document); } catch (_) { }
        const ths = Array.from(thead.querySelectorAll('th'));
        if (ths.length < 2) return;
        if (table.closest('#okw-today-profit-modal, #okw-cmd-modal, .modal, .modal-content')) return;

        table.dataset.okwToolsAttached = '1';
        const hiddenIdx = new Set();
        enableTableSort(table);
        function resolveTableDocumentTitle() {
            if (opts.title) return String(opts.title).trim();
            if (table.dataset.printTitle) return String(table.dataset.printTitle).trim();
            const cleanHeading = (el) => {
                if (!el) return '';
                const t = String(el.textContent || '').replace(/[▲▼]/g, '').replace(/\s+/g, ' ').trim();
                return t && !/^loading/i.test(t) ? t : '';
            };
            const tabContainer = table.closest('.tab-content, section, .modal-content');
            if (tabContainer) {
                const h = cleanHeading(tabContainer.querySelector('.page-header h1, .page-header h2, .page-header h3, .section-title, h2, h3'));
                if (h) return h;
            }
            const cardContainer = table.closest('.inventory-card, .card, .table-card');
            if (cardContainer && cardContainer.previousElementSibling) {
                const h = cleanHeading(cardContainer.previousElementSibling.querySelector('h1, h2, h3') || (cardContainer.previousElementSibling.matches('h1, h2, h3') ? cardContainer.previousElementSibling : null));
                if (h) return h;
            }
            const topHeading = cleanHeading(document.querySelector('#pageTitle, .topbar-title, .okw-topbar-title, main h1, .main-content .page-header h2, .main-content .page-header h3'));
            if (topHeading) return topHeading;
            return (document.title || 'Report').replace(/OKWESIWA CO LTD\s*\|\s*/i, '').replace(/\s*-\s*OKWESIWA CO LTD/i, '').trim() || 'Report';
        }
        function resolveFilename(docTitle) {
            if (opts.filename) return opts.filename;
            const slug = String(docTitle || 'report').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'report';
            return `okwesiwa-${slug}.xlsx`;
        }

        const bar = document.createElement('div');
        bar.className = 'okw-table-tools-bar';
        bar.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px;margin-bottom:10px;position:relative;';
        bar.innerHTML = `
            <button type="button" class="okw-btn okw-btn-outline" data-t-csv style="height:34px;font-size:12px;">Export CSV</button>
            <button type="button" class="okw-btn okw-btn-outline" data-t-excel style="height:34px;font-size:12px;">Export Excel</button>
            <button type="button" class="okw-btn okw-btn-outline" data-t-print style="height:34px;font-size:12px;">Print</button>
            <select class="okw-select" data-t-orient aria-label="PDF Orientation" style="height:34px;padding:0 8px;font-size:12px;">
                <option value="portrait">PDF Portrait</option>
                <option value="landscape">PDF Landscape</option>
            </select>
            <button type="button" class="okw-btn okw-btn-outline" data-t-pdf style="height:34px;font-size:12px;">Export PDF</button>
            <div style="position:relative;">
                <button type="button" class="okw-btn okw-btn-outline" data-t-colbtn style="height:34px;font-size:12px;">Columns &#9662;</button>
                <div data-t-colmenu style="display:none;position:absolute;right:0;top:38px;min-width:190px;max-height:260px;overflow-y:auto;background:var(--color-surface,#fff);border:1px solid var(--color-border,#e2e8f0);border-radius:8px;padding:8px 10px;box-shadow:0 8px 24px rgba(15,23,42,0.12);z-index:50;text-align:left;">
                    ${ths.map((th, idx) => `
                        <label style="display:flex;align-items:center;gap:8px;padding:4px 2px;font-size:13px;cursor:pointer;color:var(--color-text,#1e293b);">
                            <input type="checkbox" data-t-colidx="${idx}" checked>
                            <span>${escapeHtml(th.textContent.trim() || `Column ${idx + 1}`)}</span>
                        </label>
                    `).join('')}
                </div>
            </div>
        `;

        const TABLE_WRAP_SEL = '.table-card, .table-scroll-wrapper, .exp-table-wrap, .tbl-wrap, .stmt-table-wrap, .tx-table-wrap, .pl-table-wrap, .ap-price-table-wrap, .table-wrap, .table-responsive';
        const anchor = table.closest(TABLE_WRAP_SEL) || table;
        const hostSection = anchor.parentNode;
        const hasNativeExport = Boolean(
            hostSection && hostSection.querySelector('#exp-export-csv, #exp-export-xlsx, [id*="export-csv"], [id*="export-xlsx"], .okw-export-menu')
        );
        if (hasNativeExport) {
            ['[data-t-csv]', '[data-t-excel]', '[data-t-print]', '[data-t-orient]', '[data-t-pdf]'].forEach(sel => {
                const el = bar.querySelector(sel);
                if (el) el.remove();
            });
        }
        if (hostSection) hostSection.insertBefore(bar, anchor);
        if (!hasNativeExport) {
            compactExportMenu(bar, { csv: '[data-t-csv]', excel: '[data-t-excel]', print: '[data-t-print]', orient: '[data-t-orient]', pdf: '[data-t-pdf]' });
        }

        // Attach a collapsed-by-default universal Filters panel above standard HTML tables
        // (skips tables inside modals, receipts, or views that already have a collapsible/custom filter panel)
        const existingCf = (hostSection && hostSection.querySelector('details.okw-cfilter'))
            || hasExistingFilterPanel(table);
        if (hostSection && !existingCf && !table.closest('.modal, .modal-content, #registerDetailsCard, #csRegisterDetails, .receipt-container')) {
            const MATCH_RX = /^(business location|location|branch|store|customer|customer name|supplier|supplier name|client|client name|payment status|status|payment method|method|user|added by|cashier|staff|sold by|shipping status|category|brand|role|type|tier)$/i;
            const cleanHeaders = ths.map((th, idx) => ({ idx, label: String(th.textContent || '').replace(/[▲▼]/g, '').trim() }));
            const filterableIdxs = cleanHeaders.filter(c => MATCH_RX.test(c.label)).slice(0, 6);
            const tcfScope = table.closest('.tab-content, .view-section, section, .page-wrap, main') || document;
            const hasInlineDatePicker = Boolean(tcfScope.querySelector('#po-date-picker, #dash-date-picker'));
            const tcfDateCol = hasInlineDatePicker ? null : cleanHeaders.find(c => /\b(date|created|time)\b/i.test(c.label) && !/update|expiry|due/i.test(c.label));
            if (filterableIdxs.length > 0 || tcfDateCol) {
                const cf = document.createElement('details');
                cf.className = 'okw-cfilter';
                cf.dataset.tableCfilter = '1';
                cf.innerHTML = `
                    <summary class="okw-cfilter-sum">
                        <span class="okw-cfilter-left">&#9776; Filters <span class="okw-cfilter-badge" data-tcf-badge>0</span></span>
                        <span class="okw-cfilter-chev">&#9662;</span>
                    </summary>
                    <div class="okw-cfilter-body">
                        <div class="okw-cfilter-grid">
                            ${filterableIdxs.map(c => `<div class="okw-cfilter-field">
                                <label>${escapeHtml(c.label)}:</label>
                                <select class="okw-select" data-tcf-idx="${c.idx}"><option value="">All</option></select>
                            </div>`).join('')}
                            ${tcfDateCol ? `<div class="okw-cfilter-field"><label>Date Range:</label><div data-tcf-date></div></div>` : ''}
                        </div>
                        <div class="okw-cfilter-foot">
                            <button type="button" class="okw-btn okw-btn-outline" data-tcf-reset style="height:30px;font-size:12px;">Reset Filters</button>
                        </div>
                    </div>`;
                hostSection.insertBefore(cf, bar);
                const tcfState = {};
                let tcfFrom = '';
                let tcfTo = '';
                const populateTcf = () => {
                    const dataTrs = Array.from(tbody.querySelectorAll('tr')).filter(tr => !tr.classList.contains('okw-sk-tr') && !tr.classList.contains('okw-row-expand-detail') && tr.querySelectorAll('td').length > 1);
                    cf.querySelectorAll('[data-tcf-idx]').forEach(sel => {
                        const colI = Number(sel.dataset.tcfIdx);
                        const cur = tcfState[colI] || '';
                        const vals = [...new Set(dataTrs.map(tr => (tr.children[colI]?.textContent || '').replace(/\s+/g, ' ').trim()).filter(v => v && v !== '—' && v !== '-'))].sort((a, b) => a.localeCompare(b)).slice(0, 120);
                        sel.innerHTML = `<option value="">All</option>` + vals.map(v => `<option value="${escapeHtml(v)}"${v === cur ? ' selected' : ''}>${escapeHtml(v)}</option>`).join('');
                    });
                };
                const applyTcf = () => {
                    const cnt = Object.values(tcfState).filter(Boolean).length + ((tcfFrom || tcfTo) ? 1 : 0);
                    const badge = cf.querySelector('[data-tcf-badge]');
                    if (badge) { badge.textContent = String(cnt); badge.classList.toggle('has-active', cnt > 0); }
                    Array.from(tbody.querySelectorAll('tr')).forEach(tr => {
                        if (tr.classList.contains('okw-sk-tr') || tr.classList.contains('okw-row-expand-detail')) return;
                        const cells = tr.children;
                        if (cells.length <= 1) return;
                        let show = true;
                        for (const [ci, val] of Object.entries(tcfState)) {
                            if (!val) continue;
                            const txt = (cells[Number(ci)]?.textContent || '').replace(/\s+/g, ' ').trim();
                            if (txt !== val) { show = false; break; }
                        }
                        if (show && tcfDateCol && (tcfFrom || tcfTo)) {
                            const rawD = (cells[tcfDateCol.idx]?.textContent || '').trim();
                            const isoM = rawD.match(/(\d{4})-(\d{2})-(\d{2})/);
                            const gbM = !isoM ? rawD.match(/(\d{2})\/(\d{2})\/(\d{4})/) : null;
                            const ds = isoM ? `${isoM[1]}-${isoM[2]}-${isoM[3]}` : (gbM ? `${gbM[3]}-${gbM[2]}-${gbM[1]}` : '');
                            if (ds && ((tcfFrom && ds < tcfFrom) || (tcfTo && ds > tcfTo))) show = false;
                        }
                        tr.style.display = show ? '' : 'none';
                    });
                    if (typeof applyAutoPagination === 'function') applyAutoPagination();
                };
                cf.addEventListener('toggle', () => { if (cf.open) populateTcf(); });
                cf.querySelectorAll('[data-tcf-idx]').forEach(sel => {
                    sel.addEventListener('change', () => {
                        tcfState[Number(sel.dataset.tcfIdx)] = sel.value;
                        applyTcf();
                    });
                });
                const tcfDateEl = cf.querySelector('[data-tcf-date]');
                if (tcfDateEl) {
                    dateRangePicker(tcfDateEl, (r) => {
                        if (r.preset === 'all') { tcfFrom = ''; tcfTo = ''; }
                        else { tcfFrom = r.from || ''; tcfTo = r.to || ''; }
                        applyTcf();
                    }, { defaultPreset: 'all' });
                }
                cf.querySelector('[data-tcf-reset]').addEventListener('click', () => {
                    Object.keys(tcfState).forEach(k => delete tcfState[k]);
                    tcfFrom = ''; tcfTo = '';
                    cf.querySelectorAll('[data-tcf-idx]').forEach(sel => { sel.value = ''; });
                    const pSel = cf.querySelector('[data-preset]');
                    if (pSel) { pSel.value = 'all'; pSel.dispatchEvent(new Event('change')); }
                    else applyTcf();
                });
            }
        }

        if (!document.getElementById('okw-auto-pager-style')) {
            const ps = document.createElement('style');
            ps.id = 'okw-auto-pager-style';
            ps.textContent = `tr[data-okw-page-hidden="1"]{display:none !important;}.okw-auto-pager{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border:1px solid var(--edge,#e2e8f0);border-top:0;border-radius:0 0 10px 10px;font-size:13px;color:var(--muted,#64748b);background:var(--sheet,#fff);}.table-card:has(+ .okw-auto-pager),.table-scroll-wrapper:has(+ .okw-auto-pager),.exp-table-wrap:has(+ .okw-auto-pager),.tbl-wrap:has(+ .okw-auto-pager){border-bottom-left-radius:0;border-bottom-right-radius:0;}`;
            document.head.appendChild(ps);
        }

        const NATIVE_PAGER_SEL = '.pagination-controls, .pagination-container, .okw-table-pager, .okw-auto-pager, .exp-pager, .um-pager, .tx-pager, .bp-pager, .sa-pager, .pager';
        const hasNativePager = Boolean(
            table.dataset.noPagination === '1'
            || table.closest('.modal, .okw-dt, #okw-printable-record-modal')
            || (hostSection && hostSection.querySelector(NATIVE_PAGER_SEL))
            // a page's own pager placed beside the table's card, not inside it (no second, conflicting pager)
            || (hostSection && hostSection.parentNode && Array.from(hostSection.parentNode.children)
                .some(el => el.matches && el.matches(NATIVE_PAGER_SEL)))
        );

        let autoPager = null;
        let autoPagerTop = null;
        let autoPage = 1;
        let autoPageSize = 500;
        let autoUpdating = false;

        if (!hasNativePager && anchor.parentNode) {
            autoPagerTop = document.createElement('div');
            autoPagerTop.className = 'okw-auto-pager-top';
            autoPagerTop.style.cssText = 'display:none;flex-wrap:wrap;align-items:center;justify-content:flex-start;gap:10px;margin-bottom:8px;font-size:13px;color:var(--muted,#64748b);';
            anchor.parentNode.insertBefore(autoPagerTop, anchor);

            autoPager = document.createElement('div');
            autoPager.className = 'okw-auto-pager';
            autoPager.style.display = 'none';
            // Prev / Page / Next sit strictly at the bottom of the table
            anchor.parentNode.insertBefore(autoPager, anchor.nextSibling);
        }

        function applyAutoPagination() {
            if (!autoPager || autoUpdating) return;
            autoUpdating = true;
            try {
                const allTrs = Array.from(tbody.children).filter(el => el.tagName === 'TR');
                const dataRows = allTrs.filter(tr => {
                    if (tr.classList.contains('okw-sk-tr') || tr.classList.contains('okw-row-expand-detail')) return false;
                    if (tr.style.display === 'none') return false;
                    const cells = tr.querySelectorAll('td');
                    if (!cells.length || (cells.length === 1 && Number(cells[0].getAttribute('colspan') || 1) > 1)) return false;
                    return true;
                });
                if (dataRows.length === 0) {
                    allTrs.forEach(tr => tr.removeAttribute('data-okw-page-hidden'));
                    if (autoPagerTop) autoPagerTop.style.display = 'none';
                    autoPager.style.display = 'none';
                    return;
                }
                const effSize = autoPageSize === 'all' ? dataRows.length : Number(autoPageSize || 500);
                const totalPages = Math.max(1, Math.ceil(dataRows.length / effSize));
                if (autoPage > totalPages) autoPage = totalPages;
                const start = (autoPage - 1) * effSize;
                const end = start + effSize;

                dataRows.forEach((tr, idx) => {
                    const hide = idx < start || idx >= end;
                    if (hide) {
                        tr.setAttribute('data-okw-page-hidden', '1');
                        const next = tr.nextElementSibling;
                        if (next && next.classList.contains('okw-row-expand-detail')) {
                            next.setAttribute('data-okw-page-hidden', '1');
                        }
                    } else {
                        tr.removeAttribute('data-okw-page-hidden');
                        const next = tr.nextElementSibling;
                        if (next && next.classList.contains('okw-row-expand-detail')) {
                            next.removeAttribute('data-okw-page-hidden');
                        }
                    }
                });

                const fromN = start + 1;
                const toN = Math.min(end, dataRows.length);
                if (autoPagerTop) {
                    autoPagerTop.style.display = 'flex';
                    autoPagerTop.innerHTML = `
                        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                            <span>Showing ${fromN}–${toN} of ${dataRows.length}</span>
                            <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;">
                                Rows:
                                <select data-ap-size class="okw-select" style="height:30px;padding:0 8px;font-size:12.5px;width:auto;">
                                    <option value="25"${String(autoPageSize) === '25' ? ' selected' : ''}>25</option>
                                    <option value="50"${String(autoPageSize) === '50' ? ' selected' : ''}>50</option>
                                    <option value="100"${String(autoPageSize) === '100' ? ' selected' : ''}>100</option>
                                    <option value="500"${String(autoPageSize) === '500' ? ' selected' : ''}>500</option>
                                    <option value="all"${String(autoPageSize) === 'all' ? ' selected' : ''}>All</option>
                                </select>
                            </label>
                        </div>
                    `;
                    const szSel = autoPagerTop.querySelector('[data-ap-size]');
                    if (szSel) szSel.onchange = () => { autoPageSize = szSel.value === 'all' ? 'all' : Number(szSel.value); autoPage = 1; applyAutoPagination(); };
                }
                autoPager.style.display = 'flex';
                autoPager.innerHTML = `
                    <span>Showing ${fromN}–${toN} of ${dataRows.length}</span>
                    <div style="display:flex;gap:6px;align-items:center;">
                        <button type="button" class="okw-btn okw-btn-outline" data-ap-prev style="height:32px;padding:0 12px;font-size:12.5px;" ${autoPage <= 1 ? 'disabled' : ''}>Prev</button>
                        <span style="font-size:12.5px;font-weight:600;color:var(--ink,#0f172a);">Page ${autoPage} / ${totalPages}</span>
                        <button type="button" class="okw-btn okw-btn-outline" data-ap-next style="height:32px;padding:0 12px;font-size:12.5px;" ${autoPage >= totalPages ? 'disabled' : ''}>Next</button>
                    </div>
                `;
                autoPager.querySelector('[data-ap-prev]').onclick = () => { if (autoPage > 1) { autoPage--; applyAutoPagination(); } };
                autoPager.querySelector('[data-ap-next]').onclick = () => { if (autoPage < totalPages) { autoPage++; applyAutoPagination(); } };
            } finally {
                autoUpdating = false;
            }
        }

        function syncTableDataLabels() {
            const headCells = table.querySelectorAll('thead th');
            const labels = Array.from(headCells).map(th => String(th.textContent || '').replace(/[▲▼]/g, '').trim());
            tbody.querySelectorAll('tr').forEach(tr => {
                if (tr.classList.contains('okw-row-expand-detail')) return;
                const cells = tr.querySelectorAll('td');
                if (cells.length === 1 && Number(cells[0].getAttribute('colspan') || 1) > 1) return;
                cells.forEach((td, idx) => {
                    if (!td.hasAttribute('data-label') && labels[idx]) {
                        td.setAttribute('data-label', labels[idx]);
                    }
                });
            });
        }

        function applyColumnVisibility() {
            const headCells = table.querySelectorAll('thead th');
            headCells.forEach((th, idx) => { th.style.display = hiddenIdx.has(idx) ? 'none' : ''; });
            syncTableDataLabels();
            tbody.querySelectorAll('tr').forEach(tr => {
                if (tr.classList.contains('okw-row-expand-detail')) return;
                const cells = tr.querySelectorAll('td');
                if (cells.length === 1 && Number(cells[0].getAttribute('colspan') || 1) > 1) return;
                tr.classList.add('okw-expandable-row');
                cells.forEach((td, idx) => { td.style.display = hiddenIdx.has(idx) ? 'none' : ''; });
            });
        }

        ensureRowExpandStyles();
        applyColumnVisibility();
        applyAutoPagination();
        if (!tbody.dataset.okwExpandBound) {
            tbody.dataset.okwExpandBound = '1';
            tbody.addEventListener('click', (e) => {
                if (table.dataset.okwCustomRowClick === '1' || tbody.dataset.okwCustomRowClick === '1') return;
                if (e.target.closest('button, a, input, select, textarea, label, details, summary, [role="menu"], [role="menuitem"], .dropdown, .dropdown-menu, [data-onclick], [onclick], .okw-row-expand-detail')) return;
                const tr = e.target.closest('tr');
                if (!tr || tr.parentNode !== tbody || tr.classList.contains('okw-row-expand-detail')) return;
                const cells = Array.from(tr.querySelectorAll('td'));
                if (!cells.length || (cells.length === 1 && Number(cells[0].getAttribute('colspan') || 1) > 1)) return;
                const clickedTd = e.target.closest('td');
                const headCells = Array.from(table.querySelectorAll('thead th'));
                if (clickedTd) {
                    const tdIdx = cells.indexOf(clickedTd);
                    const hdrLbl = headCells[tdIdx] ? headCells[tdIdx].textContent.replace(/[▲▼]/g, '').trim() : '';
                    if (/^(action|actions)$/i.test(hdrLbl) || /^(action|actions)$/i.test(String(clickedTd.getAttribute('data-label') || '').trim())) return;
                }
                const viewBtn = Array.from(tr.querySelectorAll('button')).find(b => /^(view|view details|view purchase|inspect)$/i.test((b.textContent || '').trim()) || /^view\b/i.test(String(b.getAttribute('title') || '').trim()));
                if (viewBtn) {
                    viewBtn.click();
                    return;
                }
                const fields = headCells
                    .map((th, idx) => {
                        const lbl = th.textContent.replace(/[▲▼]/g, '').trim();
                        if (!lbl || /^(action|actions|inspect)$/i.test(lbl)) return null;
                        const val = cells[idx] ? cells[idx].innerText.trim().replace(/\s+/g, ' ') : '';
                        return [lbl, val || '—'];
                    })
                    .filter(Boolean);
                if (!fields.length) return;
                openPrintableRecord({
                    title: resolveTableDocumentTitle(),
                    metaRows: fields
                });
            });
        }

        const obs = new MutationObserver(() => {
            if (!table.isConnected) { obs.disconnect(); return; }
            applyColumnVisibility();
            applyAutoPagination();
        });
        obs.observe(tbody, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });

        const colBtn = bar.querySelector('[data-t-colbtn]');
        const colMenu = bar.querySelector('[data-t-colmenu]');
        colBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = colMenu.style.display === 'none';
            closeAllMenusExcept(willOpen ? colMenu : null);
            colMenu.style.display = willOpen ? 'block' : 'none';
        });
        colMenu.addEventListener('click', (e) => e.stopPropagation());
        if (!document.documentElement.dataset.okwColMenuClose) {
            document.documentElement.dataset.okwColMenuClose = '1';
            document.addEventListener('click', () => {
                document.querySelectorAll('[data-col-menu], [data-t-colmenu]').forEach(m => { m.style.display = 'none'; });
            });
        }
        colMenu.querySelectorAll('[data-t-colidx]').forEach(cb => {
            cb.addEventListener('change', () => {
                const idx = Number(cb.getAttribute('data-t-colidx'));
                if (cb.checked) hiddenIdx.delete(idx);
                else hiddenIdx.add(idx);
                applyColumnVisibility();
            });
        });

        function snapshotTableData() {
            const headCells = Array.from(table.querySelectorAll('thead th'));
            const activeIndices = headCells
                .map((th, idx) => ({ idx, label: th.textContent.replace(/[▲▼]/g, '').trim(), numeric: th.classList.contains('numeric') }))
                .filter(c => !hiddenIdx.has(c.idx) && !/^(action|actions)$/i.test(c.label));
            const cols = activeIndices.map(c => ({ key: `c${c.idx}`, label: c.label || `Col ${c.idx + 1}`, numeric: c.numeric }));
            const rows = [];
            tbody.querySelectorAll('tr').forEach(tr => {
                if (tr.style.display === 'none' || tr.classList.contains('okw-row-expand-detail')) return;
                const cells = Array.from(tr.querySelectorAll('td'));
                if (!cells.length || (cells.length === 1 && Number(cells[0].getAttribute('colspan') || 1) > 1)) return;
                const obj = {};
                for (const c of activeIndices) {
                    obj[`c${c.idx}`] = cells[c.idx] ? cells[c.idx].innerText.trim().replace(/\s+/g, ' ') : '';
                }
                rows.push(obj);
            });
            return { cols, rows };
        }

        // a table whose page has its own Export menu gets no export buttons here
        (bar.querySelector('[data-t-csv]') || {}).onclick = () => {
            const { cols, rows } = snapshotTableData();
            const docTitle = resolveTableDocumentTitle();
            exportRowsToCsv(cols, rows, resolveFilename(docTitle));
        };
        (bar.querySelector('[data-t-excel]') || {}).onclick = () => {
            const { cols, rows } = snapshotTableData();
            const docTitle = resolveTableDocumentTitle();
            exportRowsToExcel(cols, rows, resolveFilename(docTitle), docTitle);
        };
        (bar.querySelector('[data-t-print]') || {}).onclick = () => {
            const { cols, rows } = snapshotTableData();
            printRowsList(cols, rows, resolveTableDocumentTitle(), 'portrait');
        };
        (bar.querySelector('[data-t-pdf]') || {}).onclick = () => {
            const { cols, rows } = snapshotTableData();
            const orient = bar.querySelector('[data-t-orient]')?.value || 'portrait';
            printRowsList(cols, rows, resolveTableDocumentTitle(), orient);
        };
    }

    function enhanceAllTables() {
        const path = (window.location.pathname || '').toLowerCase();
        if (/\/(pos|login|receipt|customer-display|forgot-password|reset-password)/.test(path)) return;
        document.querySelectorAll('.modal').forEach(m => {
            if (!m.getAttribute('role')) m.setAttribute('role', 'dialog');
            if (!m.getAttribute('aria-modal')) m.setAttribute('aria-modal', 'true');
        });
        // Auto-label icon-only buttons & unlabeled form controls for WCAG accessibility
        const iconLabels = {
            'fa-times': 'Close', 'fa-close': 'Close', 'fa-bars': 'Toggle Menu', 'fa-search': 'Search',
            'fa-sync': 'Refresh', 'fa-sync-alt': 'Refresh', 'fa-edit': 'Edit', 'fa-pen': 'Edit',
            'fa-trash': 'Delete', 'fa-trash-alt': 'Delete', 'fa-print': 'Print', 'fa-plus': 'Add',
            'fa-chevron-left': 'Previous', 'fa-chevron-right': 'Next', 'fa-sign-out-alt': 'Logout',
            'fa-eye': 'View', 'fa-download': 'Download', 'fa-camera': 'Scan Camera', 'fa-keyboard': 'Keyboard Mode'
        };
        document.querySelectorAll('button:not([aria-label])').forEach(btn => {
            if ((btn.textContent || '').trim()) return;
            const t = btn.getAttribute('title');
            if (t) { btn.setAttribute('aria-label', t); return; }
            const icon = btn.querySelector('i');
            if (icon) {
                for (const [cls, lbl] of Object.entries(iconLabels)) {
                    if (icon.classList.contains(cls)) { btn.setAttribute('aria-label', lbl); return; }
                }
            }
        });
        document.querySelectorAll('input:not([type="hidden"]):not([aria-label]):not([aria-labelledby]), select:not([aria-label]):not([aria-labelledby]), textarea:not([aria-label]):not([aria-labelledby])').forEach(ctrl => {
            if (ctrl.id && document.querySelector(`label[for="${CSS.escape(ctrl.id)}"]`)) return;
            const grp = ctrl.closest('.form-group, div');
            const lbl = grp ? grp.querySelector('label') : null;
            if (lbl && lbl.textContent.trim()) {
                ctrl.setAttribute('aria-label', lbl.textContent.replace(/\s+/g, ' ').trim());
            } else if (ctrl.placeholder) {
                ctrl.setAttribute('aria-label', ctrl.placeholder.trim());
            }
        });
        if (!document.documentElement.dataset.okwModalEscBound) {
            document.documentElement.dataset.okwModalEscBound = '1';
            document.addEventListener('keydown', (ev) => {
                const activeModal = document.getElementById('okw-printable-record-modal')
                    || Array.from(document.querySelectorAll('.modal.active')).pop();
                if (!activeModal) return;
                if (ev.key === 'Escape' && activeModal.classList.contains('modal')) {
                    activeModal.classList.remove('active');
                    return;
                }
                if (ev.key === 'Tab') {
                    const focusables = Array.from(activeModal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
                        .filter(el => el.offsetParent !== null);
                    if (!focusables.length) return;
                    const first = focusables[0];
                    const last = focusables[focusables.length - 1];
                    if (ev.shiftKey && document.activeElement === first) {
                        ev.preventDefault();
                        last.focus();
                    } else if (!ev.shiftKey && document.activeElement === last) {
                        ev.preventDefault();
                        first.focus();
                    }
                }
            });
        }
        document.querySelectorAll('table').forEach(tbl => {
            if (tbl.closest('#okw-printable-record-modal')) return;
            enableTableSort(tbl);
            const thead = tbl.querySelector('thead');
            const tbody = tbl.querySelector('tbody');
            if (thead && tbody) {
                const labels = Array.from(thead.querySelectorAll('th')).map(th => String(th.textContent || '').replace(/[▲▼]/g, '').trim());
                const syncLabels = () => {
                    tbody.querySelectorAll('tr').forEach(tr => {
                        if (tr.classList.contains('okw-row-expand-detail')) return;
                        const cells = tr.querySelectorAll('td');
                        if (cells.length === 1 && Number(cells[0].getAttribute('colspan') || 1) > 1) return;
                        cells.forEach((td, idx) => {
                            if (!td.hasAttribute('data-label') && labels[idx]) td.setAttribute('data-label', labels[idx]);
                        });
                    });
                };
                syncLabels();
                if (tbl.dataset.okwLabelsObs !== '1') {
                    tbl.dataset.okwLabelsObs = '1';
                    new MutationObserver(() => {
                        if (!tbl.isConnected) return;
                        syncLabels();
                    }).observe(tbody, { childList: true });
                }
            }
            if (tbl.dataset.noTableTools === '1') return;
            attachTableTools(tbl);
        });
    }

    if (typeof document !== 'undefined') {
        const runEnhance = () => {
            enhanceAllTables();
            let timer = null;
            const rootObs = new MutationObserver(() => {
                clearTimeout(timer);
                timer = setTimeout(enhanceAllTables, 150);
            });
            if (document.body) rootObs.observe(document.body, { childList: true, subtree: true });
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', runEnhance);
        else runEnhance();
    }

    function productTypeahead(inputOrSelector, onSelect) {
        const input = typeof inputOrSelector === 'string' ? document.querySelector(inputOrSelector) : inputOrSelector;
        if (!input || input.dataset.okwTypeahead === '1') return;
        input.dataset.okwTypeahead = '1';
        input.setAttribute('autocomplete', 'off');

        const menu = document.createElement('div');
        menu.className = 'okw-typeahead-menu';
        menu.style.cssText = 'display:none;position:fixed;min-width:280px;max-width:440px;max-height:280px;overflow-y:auto;background:var(--color-surface,#ffffff);color:var(--color-text,#0f172a);border:1px solid var(--color-border-strong,#cbd5e1);border-radius:8px;box-shadow:0 12px 30px rgba(15,23,42,0.16);z-index:10060;';
        document.body.appendChild(menu);

        let items = [];
        let activeIdx = -1;
        let timer = null;

        function positionMenu() {
            const r = input.getBoundingClientRect();
            menu.style.left = `${Math.max(8, r.left)}px`;
            menu.style.top = `${r.bottom + 4}px`;
            menu.style.width = `${Math.max(280, r.width)}px`;
        }

        function hide() {
            menu.style.display = 'none';
            activeIdx = -1;
        }

        function choose(prod) {
            if (!prod) return;
            input.value = prod.barcode || prod.name || '';
            input.dataset.selectedBarcode = prod.barcode || '';
            input.dispatchEvent(new Event('change', { bubbles: true }));
            hide();
            if (typeof onSelect === 'function') onSelect(prod);
        }

        function renderList() {
            if (!items.length) {
                menu.innerHTML = `<div style="padding:10px 12px;font-size:12.5px;color:var(--color-text-muted,#64748b);">No matching products</div>`;
                positionMenu();
                menu.style.display = 'block';
                return;
            }
            menu.innerHTML = items.map((p, idx) => `
                <div data-ta-idx="${idx}" style="padding:8px 12px;cursor:pointer;border-bottom:1px solid var(--color-border,#e2e8f0);background:${idx === activeIdx ? 'var(--color-primary-soft,#eef2ff)' : 'transparent'};">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                        <strong style="font-size:13px;">${escapeHtml(p.name)}</strong>
                        <span style="font-size:12px;font-weight:700;color:var(--brand, #273990);white-space:nowrap;">GH₵ ${Number(p.price || 0).toFixed(2)}</span>
                    </div>
                    <div style="font-size:11.5px;color:var(--color-text-muted,#64748b);margin-top:2px;">
                        Barcode: ${escapeHtml(p.barcode)} &bull; Stock: ${Number(p.stock || 0)} ${escapeHtml(p.selling_unit || 'Unit')}
                    </div>
                </div>
            `).join('');
            positionMenu();
            menu.style.display = 'block';
        }

        menu.addEventListener('pointerdown', (e) => {
            const row = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-ta-idx]') : null;
            if (!row) return;
            e.preventDefault();
            e.stopPropagation();
            choose(items[Number(row.getAttribute('data-ta-idx'))]);
        });
        menu.addEventListener('click', (e) => {
            const row = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-ta-idx]') : null;
            if (!row) return;
            e.preventDefault();
            e.stopPropagation();
            choose(items[Number(row.getAttribute('data-ta-idx'))]);
        });

        async function search(q) {
            const token = localStorage.getItem('authToken') || localStorage.getItem('token') || sessionStorage.getItem('token');
            try {
                const res = await fetch(`/api/pos/search?q=${encodeURIComponent(q)}&limit=8`, {
                    headers: token ? { Authorization: `Bearer ${token}` } : {},
                    credentials: 'include'
                });
                const d = await res.json().catch(() => ({}));
                items = Array.isArray(d.products) ? d.products : [];
                activeIdx = items.length ? 0 : -1;
                renderList();
            } catch (_) {
                hide();
            }
        }

        input.addEventListener('input', () => {
            delete input.dataset.selectedBarcode;
            const q = input.value.trim();
            clearTimeout(timer);
            if (!q) { hide(); return; }
            timer = setTimeout(() => search(q), 160);
        });

        input.addEventListener('keydown', (e) => {
            if (menu.style.display === 'none') return;
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (items.length) { activeIdx = (activeIdx + 1) % items.length; renderList(); }
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (items.length) { activeIdx = (activeIdx - 1 + items.length) % items.length; renderList(); }
            } else if (e.key === 'Enter' && activeIdx >= 0 && items[activeIdx]) {
                e.preventDefault();
                choose(items[activeIdx]);
            } else if (e.key === 'Escape') {
                hide();
            }
        });

        input.addEventListener('blur', () => setTimeout(() => {
            if (!menu.matches(':hover')) hide();
        }, 180));
        window.addEventListener('scroll', (e) => {
            if (menu.style.display === 'none') return;
            if (e.target === menu || menu.contains(e.target)) return;
            positionMenu();
        }, true);
    }

    // Report endpoints return `warnings` when a query failed. Say so, instead of showing an
    // empty table that looks like "no data". Returns true when a warning was shown.
    function warnIfPartial(data) {
        const list = data && Array.isArray(data.warnings) ? data.warnings : [];
        if (!list.length) return false;
        toast(`Some figures could not be loaded (${list.length} database ${list.length === 1 ? 'query' : 'queries'} failed). Totals may be incomplete. Ask your administrator to check the server log.`, 'warning', 9000);
        return true;
    }

    /**
     * Section page: open, unboxed workspace shell (no iframes).
     * Layout order:
     *   1. Page heading (.okw-hub-head)
     *   2. Action & filter toolbar (.okw-hub-bar — shown only when populated)
     *   3. Top KPI strip (.okw-hub-kpis — optional, populated via ctx.kpis)
     *   4. Open content workspace (.okw-hub-panel)
     */
    function tableSkeletonRows(cols = 6, rows = 6) {
        const widths = ['68%', '82%', '54%', '74%', '60%', '48%', '70%', '45%'];
        return Array.from({ length: rows }, (_, r) => {
            const tds = Array.from({ length: cols }, (__, c) => {
                const w = widths[(r + c) % widths.length];
                return `<td><span class="okw-sk-bar" style="width:${w};height:13px;"></span></td>`;
            }).join('');
            return `<tr class="okw-sk-tr" aria-hidden="true">${tds}</tr>`;
        }).join('');
    }

    function pageSkeleton({ kpis = 4, rows = 6 } = {}) {
        const kpiHtml = kpis > 0 ? `
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin-bottom:16px;" aria-hidden="true">
                ${Array.from({ length: kpis }, () => `
                    <div class="okw-sk-card" style="background:var(--sheet,#fff);padding:16px 18px;border-radius:12px;">
                        <span class="okw-sk-bar" style="width:48%;height:11px;"></span>
                        <span class="okw-sk-bar" style="width:72%;height:22px;margin-top:4px;"></span>
                        <span class="okw-sk-bar" style="width:40%;height:10px;"></span>
                    </div>`).join('')}
            </div>` : '';
        const rowHtml = Array.from({ length: rows }, (_, i) => `
            <div style="display:grid;grid-template-columns:1.2fr 1.6fr 1fr 1fr 0.8fr;gap:14px;padding:12px 14px;border-top:1px solid var(--edge,#e2e8f0);">
                <span class="okw-sk-bar" style="width:${60 + (i % 3) * 12}%;"></span>
                <span class="okw-sk-bar" style="width:${72 + (i % 2) * 14}%;"></span>
                <span class="okw-sk-bar" style="width:${50 + (i % 3) * 10}%;"></span>
                <span class="okw-sk-bar" style="width:${58 + (i % 2) * 15}%;"></span>
                <span class="okw-sk-bar" style="width:65%;"></span>
            </div>`).join('');
        return `
            <div class="okw-sk-stack" aria-busy="true" aria-label="Loading">
                ${kpiHtml}
                <div class="okw-sk-card" style="background:var(--sheet,#fff);padding:0;border-radius:12px;overflow:hidden;">
                    <div style="display:flex;justify-content:space-between;align-items:center;padding:14px 16px;gap:12px;">
                        <span class="okw-sk-bar" style="width:210px;height:32px;border-radius:8px;"></span>
                        <span class="okw-sk-bar" style="width:120px;height:32px;border-radius:8px;"></span>
                    </div>
                    ${rowHtml}
                </div>
            </div>`;
    }

    function sectionPage({ mount, title, subtitle = '', sections = [], defaultId } = {}) {
        const root = typeof mount === 'string' ? document.querySelector(mount) : mount;
        if (!root) return null;

        let role = '';
        try {
            const raw = localStorage.getItem('currentUser') || localStorage.getItem('companyUser') || localStorage.getItem('user') || '{}';
            role = String((JSON.parse(raw) || {}).role || '').toLowerCase();
        }
        catch (_) { role = ''; }
        const allowed = sections.filter(s => !s.roles || s.roles.includes(role));
        if (!allowed.length) {
            root.innerHTML = '<div class="okw-card">You do not have access to any section of this page.</div>';
            return null;
        }

        const ids = allowed.map(s => s.id);
        const fromUrl = new URLSearchParams(window.location.search).get('tab');
        let current = ids.includes(fromUrl) ? fromUrl : (ids.includes(defaultId) ? defaultId : ids[0]);

        root.innerHTML = `
            <div class="okw-hub-head">
                <div>
                    <h1>${escapeHtml(title)}</h1>
                    ${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ''}
                </div>
            </div>
            <div class="okw-hub-bar" style="display:none;">
                <div class="okw-hub-toolbar"></div>
            </div>
            <div class="okw-hub-kpis" style="display:none;"></div>
            <div class="okw-hub-panel"><div class="okw-hub-render">Loading...</div></div>
        `;

        const head = root.querySelector('.okw-hub-head');
        const headTitle = head ? head.querySelector('h1') : null;
        const kpis = root.querySelector('.okw-hub-kpis');
        const bar = root.querySelector('.okw-hub-bar');
        const toolbar = root.querySelector('.okw-hub-toolbar');
        const panel = root.querySelector('.okw-hub-render');

        function syncBarVisibility() {
            if (bar) {
                const hasControls = toolbar.children.length > 0 || toolbar.textContent.trim().length > 0;
                bar.style.display = hasControls ? '' : 'none';
            }
            if (kpis) {
                const hasKpis = kpis.children.length > 0 || kpis.textContent.trim().length > 0;
                kpis.style.display = hasKpis ? '' : 'none';
            }
        }

        let shown = null;
        async function show(id) {
            const section = allowed.find(s => s.id === id) || allowed[0];
            if (shown && shown !== section && typeof shown.leave === 'function') {
                try { shown.leave(); } catch (_) { /* never block navigation */ }
            }
            shown = section;
            current = section.id;
            if (section.embed) {
                window.location.replace(section.embed);
                return;
            }
            if (headTitle && section.label) headTitle.textContent = section.label;
            const topTitle = document.querySelector('.okw-topbar-title');
            if (topTitle && section.label && !new URLSearchParams(window.location.search).get('report') && !new URLSearchParams(window.location.search).get('view')) {
                topTitle.textContent = section.label;
            }
            try {
                const url = new URL(window.location.href);
                url.searchParams.set('tab', current);
                window.history.replaceState(null, '', url);
            } catch (_) { /* history is a nicety, never required */ }
            toolbar.innerHTML = '';
            kpis.innerHTML = '';
            syncBarVisibility();
            try {
                panel.innerHTML = pageSkeleton({ kpis: 3, rows: 6 });
                await section.render(panel, { toolbar, kpis, show, current, syncBarVisibility });
                syncBarVisibility();
            } catch (err) {
                panel.innerHTML = '<div>This section could not be loaded.</div>';
                toast((err && err.message) || 'This section could not be loaded.', 'danger');
            }
        }

        show(current);
        return { show, get current() { return current; } };
    }

    // Unsaved-changes guard: asks before leaving a page that has unsaved work.
    // OkwUI.guardUnsaved(() => hasUnsavedWork); call OkwUI.allowLeave() before an intentional redirect.
    let _guardFn = null;
    let _guardBound = false;
    let _guardSkip = false;
    let _guardTouched = false;
    let _guardAlive = () => true;
    let _lastWriteOk = 0;
    const _modalTouched = new Set();
    const MODAL_SEL = '.modal, .modal-overlay, .modal-backdrop, .modal-container, .exp-modal-backdrop, .okw-modal, [role="dialog"]';
    const isVisible = (el) => !!(el && el.isConnected && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
    const pruneModals = () => { _modalTouched.forEach((m) => { if (!isVisible(m)) _modalTouched.delete(m); }); };
    const isIgnoredField = (t) => t.type === 'search' || /search|filter|scan|barcode/i.test((t.id || '') + ' ' + (t.name || ''));

    function bindGuard() {
        if (_guardBound) return;
        _guardBound = true;
        // A successful save (POST/PUT/PATCH/DELETE) shortly before leaving means nothing is lost
        if (typeof global.fetch === 'function') {
            const origFetch = global.fetch;
            global.fetch = function (input, init) {
                const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                const p = origFetch.apply(this, arguments);
                if (method !== 'GET' && method !== 'HEAD') {
                    p.then((r) => { if (r && r.ok) _lastWriteOk = Date.now(); }, () => {});
                }
                return p;
            };
        }
        const mark = (e) => {
            const t = e.target;
            if (!t || !t.matches || !t.matches('input, select, textarea') || isIgnoredField(t)) return;
            const modal = t.closest(MODAL_SEL);
            if (modal) { _modalTouched.add(modal); return; }
            if (t.closest('.page-wrap, main, .main-content')) _guardTouched = true;
        };
        document.addEventListener('input', mark, true);
        document.addEventListener('change', mark, true);
        const dirty = () => {
            try {
                if (_guardSkip || Date.now() - _lastWriteOk < 5000) return false;
                pruneModals();
                if (_modalTouched.size) return true;
                if (_guardFn && _guardFn()) return true;
                return _guardTouched && _guardAlive();
            } catch (e) { return false; }
        };
        document.addEventListener('click', async (e) => {
            if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
            const a = e.target.closest && e.target.closest('a[href]');
            if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
            const href = a.getAttribute('href') || '';
            if (!href || href.startsWith('#') || href.startsWith('javascript:') || href.startsWith('mailto:') || href.startsWith('tel:')) return;
            if (!dirty()) return;
            e.preventDefault();
            e.stopPropagation();
            const ok = await confirm('Leave this page?', 'You have unsaved changes. If you leave now, they will be lost.', { confirmText: 'Leave page', cancelText: 'Stay', danger: true });
            if (ok) { _guardSkip = true; window.location.href = a.href; }
        }, true);
        window.addEventListener('beforeunload', (e) => {
            if (!dirty()) return;
            e.preventDefault();
            e.returnValue = '';
        });
    }
    // Pages with their own item tables / forms register extra rules; modals are guarded everywhere.
    function guardUnsaved(isDirty, opts) {
        _guardFn = typeof isDirty === 'function' ? isDirty : null;
        _guardAlive = (opts && typeof opts.alive === 'function') ? opts.alive : () => true;
        bindGuard();
    }
    bindGuard();
    function allowLeave() { _guardSkip = true; }

    // Display dates as DD/MM/YYYY (no timezone shift for plain YYYY-MM-DD strings)
    function fmtDate(v) {
        if (v === null || v === undefined || v === '') return '';
        const s = String(v).trim();
        const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
        if (m && !/T/.test(s)) return `${m[3]}/${m[2]}/${m[1]}`;
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) return m ? `${m[3]}/${m[2]}/${m[1]}` : s;
        return d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
    }

    // ---- DD/MM/YYYY date pickers ------------------------------------------------
    // Replaces every <input type="date"> with a flatpickr that SHOWS DD/MM/YYYY while the original
    // input keeps its YYYY-MM-DD value, so existing code that reads/sets .value keeps working.
    let _fpLoad = null;
    function loadFlatpickr() {
        if (global.flatpickr) return Promise.resolve();
        if (_fpLoad) return _fpLoad;
        _fpLoad = new Promise((resolve) => {
            const css = document.createElement('link');
            css.rel = 'stylesheet';
            css.href = '/vendor/flatpickr-4.6.13.min.css';
            document.head.appendChild(css);
            const st = document.createElement('style');
            st.textContent = '.flatpickr-calendar{z-index:100000 !important;font-family:inherit}.flatpickr-input[readonly]{cursor:pointer}';
            document.head.appendChild(st);
            const sc = document.createElement('script');
            sc.src = '/vendor/flatpickr-4.6.13.min.js';
            sc.onload = () => resolve();
            sc.onerror = () => resolve();
            document.head.appendChild(sc);
        });
        return _fpLoad;
    }
    function enhanceDateInput(input) {
        if (!global.flatpickr || input._okwFp || input.dataset.okwNativeDate !== undefined) return;
        const nativeDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        const initial = input.value;
        const fp = global.flatpickr(input, {
            dateFormat: 'Y-m-d',
            altInput: true,
            altFormat: 'd/m/Y',
            allowInput: true,
            disableMobile: true,
            minDate: input.getAttribute('min') || null,
            maxDate: input.getAttribute('max') || null,
            defaultDate: initial || null,
            altInputClass: input.className
        });
        input._okwFp = fp;
        input.setAttribute('data-okw-fp-hidden', '1');
        if (fp.altInput) {
            fp.altInput.classList.add('okw-dp');
            if (input.hasAttribute('data-from')) fp.altInput.setAttribute('data-from', '');
            if (input.hasAttribute('data-to')) fp.altInput.setAttribute('data-to', '');
            fp.altInput.placeholder = input.getAttribute('placeholder') || 'DD/MM/YYYY';
            fp.altInput.disabled = input.disabled;
            if (input.style.cssText) {
                fp.altInput.style.cssText = input.style.cssText;
                if (input.hasAttribute('data-from') || input.hasAttribute('data-to')) {
                    fp.altInput.style.display = '';
                }
            }
            if (input.id) fp.altInput.setAttribute('aria-label', input.getAttribute('aria-label') || input.id);
        }
        // Programmatic `input.value = 'YYYY-MM-DD'` must refresh the visible DD/MM/YYYY box
        let busy = false;
        Object.defineProperty(input, 'value', {
            configurable: true,
            get() { return nativeDesc.get.call(input); },
            set(v) {
                nativeDesc.set.call(input, v);
                if (busy) return;
                busy = true;
                try { fp.setDate(v || null, false); } finally { busy = false; }
            }
        });
        const dis = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'disabled');
        Object.defineProperty(input, 'disabled', {
            configurable: true,
            get() { return dis.get.call(input); },
            set(v) { dis.set.call(input, v); if (fp.altInput) fp.altInput.disabled = !!v; }
        });
    }
    function enhanceDateInputs(root) {
        const list = (root || document).querySelectorAll ? (root || document).querySelectorAll('input[type="date"]') : [];
        if (!list.length) return;
        loadFlatpickr().then(() => list.forEach(enhanceDateInput));
    }
    function startDatePickers() {
        enhanceDateInputs(document);
        new MutationObserver((muts) => {
            for (const m of muts) {
                m.addedNodes.forEach((n) => {
                    if (n.nodeType !== 1) return;
                    if (n.matches && n.matches('input[type="date"]')) enhanceDateInputs({ querySelectorAll: () => [n] });
                    else if (n.querySelector && n.querySelector('input[type="date"]')) enhanceDateInputs(n);
                });
            }
        }).observe(document.documentElement, { childList: true, subtree: true });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { startDatePickers(); bindMenuOutsideClose(); });
    else { startDatePickers(); bindMenuOutsideClose(); }

    // Move trailing Action/Actions columns to the left across all static & dynamic HTML tables
    function moveTrailingActionColumnsLeft(root) {
        const scope = (root && root.querySelectorAll) ? root : document;
        const tables = scope.querySelectorAll('table');
        tables.forEach(tbl => {
            if (!tbl || tbl.closest('.receipt-container') || tbl.closest('.okw-dt-table')) return;
            const thead = tbl.tHead;
            if (!thead || !thead.rows || !thead.rows.length) return;
            const hRow = thead.rows[0];
            if (!hRow || !hRow.cells || hRow.cells.length < 2) return;
            // Skip complex headers with colspan/rowspan
            for (let i = 0; i < hRow.cells.length; i++) {
                if (hRow.cells[i].colSpan > 1 || hRow.cells[i].rowSpan > 1) return;
            }
            const totalCols = hRow.cells.length;
            const lastTh = hRow.cells[totalCols - 1];
            const cleanTxt = (el) => String((el && el.textContent) || '').replace(/[▲▼]/g, '').trim().toLowerCase();
            const lastTxt = cleanTxt(lastTh);
            const hasLeadingCheck = !!hRow.cells[0].querySelector('input[type="checkbox"]');
            const expectedInsertIdx = hasLeadingCheck ? 1 : 0;
            // Skip tables where Action/Actions is ALREADY at the left in HTML (never shift rows out of alignment)
            if (tbl.dataset.okwActionLeft === '1' && !tbl.dataset.okwActionCols) return;
            const alreadyMoved = tbl.dataset.okwActionLeft === '1';
            if (!alreadyMoved) {
                if (cleanTxt(hRow.cells[expectedInsertIdx]) === 'action' || cleanTxt(hRow.cells[expectedInsertIdx]) === 'actions') {
                    tbl.dataset.okwActionLeft = '1';
                    return;
                }
                if (lastTxt !== 'action' && lastTxt !== 'actions') return;
                tbl.dataset.okwActionLeft = '1';
                tbl.dataset.okwActionCols = String(totalCols);
                tbl.dataset.okwActionInsertIdx = String(expectedInsertIdx);
                lastTh.style.textAlign = 'left';
                lastTh.style.whiteSpace = 'nowrap';
                hRow.insertBefore(lastTh, hRow.cells[expectedInsertIdx]);
            }
            const expectedCols = parseInt(tbl.dataset.okwActionCols || '0', 10);
            const insertIdx = parseInt(tbl.dataset.okwActionInsertIdx || '0', 10);
            if (expectedCols < 2) return;
            const bodies = tbl.tBodies ? Array.from(tbl.tBodies) : [];
            bodies.forEach(tb => {
                Array.from(tb.rows).forEach(tr => {
                    if (tr.dataset.okwActionMoved === '1') return;
                    if (!tr.cells || tr.cells.length !== expectedCols) return;
                    const cell = tr.cells[expectedCols - 1];
                    if (!cell) return;
                    cell.style.textAlign = 'left';
                    cell.style.whiteSpace = 'nowrap';
                    tr.insertBefore(cell, tr.cells[insertIdx]);
                    tr.dataset.okwActionMoved = '1';
                });
            });
        });
    }

    let _okwActionRaf = 0;
    function scheduleActionColSweep() {
        if (_okwActionRaf) return;
        const run = () => { _okwActionRaf = 0; try { moveTrailingActionColumnsLeft(document); } catch (_) { } };
        if (typeof requestAnimationFrame === 'function') _okwActionRaf = requestAnimationFrame(run);
        else _okwActionRaf = setTimeout(run, 16);
    }
    function startActionColNormalizer() {
        try { moveTrailingActionColumnsLeft(document); } catch (_) { }
        if (typeof MutationObserver === 'function' && document.body) {
            const mo = new MutationObserver(scheduleActionColSweep);
            mo.observe(document.body, { childList: true, subtree: true });
        }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startActionColNormalizer);
    else startActionColNormalizer();

    global.OkwUI = {
        fmtDate,
        guardUnsaved,
        allowLeave,
        escapeHtml,
        toast,
        confirm,
        badge,
        kpiCard,
        dateRangePicker,
        directPrint,
        printRegisterDetails,
        openRegisterModal,
        defaultRange,
        returnRefund,
        returnLineFigures,
        latestLoad,
        filterDropdown,
        getCompanyProfile,
        getCompanyProfileAsync,
        exportRowsToExcel,
        exportRowsToCsv,
        printRowsList,
        printSections,
        attachTableTools,
        enhanceAllTables,
        productTypeahead,
        dataTable,
        openPrintableRecord,
        formatAuditSummary,
        openAuditDetailModal,
        warnIfPartial,
        pageSkeleton,
        tableSkeletonRows,
        sectionPage
    };
})(window);

