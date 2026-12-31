const express = require('express');
const router = express.Router();
const nodemailer = require('nodemailer');
const { pool } = require('../db/pool');
const { authenticateToken, requireRole, PAGE_ROLES } = require('../middleware/auth');
const { logActivity } = require('../services/audit');
const figures = require('../services/figures');

async function ensureDailyCloseTable() {
    if (!pool) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS daily_closes (
            id SERIAL PRIMARY KEY,
            tenant_id INTEGER DEFAULT 1,
            close_date DATE NOT NULL,
            branch_name VARCHAR(120) DEFAULT 'All Branches',
            counted_cash DECIMAL(12,2) DEFAULT 0.00,
            expected_cash DECIMAL(12,2) DEFAULT 0.00,
            cash_difference DECIMAL(12,2) DEFAULT 0.00,
            total_sales DECIMAL(12,2) DEFAULT 0.00,
            total_profit DECIMAL(12,2) DEFAULT 0.00,
            closed_by INTEGER NULL,
            closed_by_name VARCHAR(120) DEFAULT '',
            summary JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ DEFAULT NOW()
        );
    `);
}

async function safeQuery(sql, params = []) {
    try {
        const r = await pool.query(sql, params);
        return r.rows;
    } catch (e) {
        console.error('[daily close query failed]', e.message, '|', String(sql).replace(/\s+/g, ' ').trim().slice(0, 120));
        return [];
    }
}

async function buildDailyCloseData(dateStr, branch = '', tenantId = 1) {
    const dayStart = `${dateStr} 00:00:00`;
    const dayEnd = `${dateStr} 23:59:59.999`;

    const isSingleBranch = Boolean(branch && branch !== 'All Branches');
    const scope = { tenantId, branch: isSingleBranch ? branch : '', from: dateStr, to: dateStr };
    const live = `LOWER(COALESCE(t.status, '')) NOT IN ('deleted', 'voided', 'void', 'cancelled')`;
    const txParams = [];
    const txWhere = figures.saleWhere(txParams, scope);
    const expParams = [];
    const expWhere = figures.expenseWhere(expParams, scope);
    const day = [dayStart, dayEnd, tenantId, isSingleBranch ? branch : null];
    const inBranch = (col) => `($4::text IS NULL OR ${col} IN (SELECT id FROM branches WHERE LOWER(name) = LOWER($4) OR LOWER(location) = LOWER($4)))`;
    // Stock moved between branches only matters when looking at one branch
    const transfersSql = `SELECT i->>'barcode' AS barcode, tr.transfer_date AS at,
                CASE WHEN LOWER(COALESCE(tr.to_location, '')) = LOWER($4) THEN 1 ELSE -1 END * ${figures.num("i->>'qty'")} AS qty
         FROM stock_transfers tr CROSS JOIN LATERAL jsonb_array_elements(${figures.arr('tr.items')}) i
         WHERE $4::text IS NOT NULL AND COALESCE(tr.tenant_id, 1) = $3 AND tr.transfer_date >= $1
           AND LOWER(COALESCE(tr.from_location, '')) <> LOWER(COALESCE(tr.to_location, ''))
           AND ((LOWER(COALESCE(tr.to_location, '')) = LOWER($4) AND LOWER(COALESCE(tr.status, '')) IN ('received', 'completed', 'confirmed'))
             OR (LOWER(COALESCE(tr.from_location, '')) = LOWER($4) AND LOWER(COALESCE(tr.status, '')) NOT IN ('cancelled', 'rejected', 'deleted')))`;
    // Quantities on the day itself and since then, so today's stock can be taken back to that day
    const splitDay = (inner) => `SELECT barcode, COALESCE(SUM(qty) FILTER (WHERE at <= $2), 0) AS day_qty, COALESCE(SUM(qty) FILTER (WHERE at > $2), 0) AS later_qty
         FROM (${inner}) x GROUP BY barcode`;

    const [allProducts, dayTxns, expenses, accountPays, adjustments, goodsReceived, transferred, laterTxns, layawayPays, summary] = await Promise.all([
        safeQuery(`SELECT id, barcode, name, COALESCE(brand, 'Unbranded') AS brand, COALESCE(category, 'General') AS category,
                          COALESCE(selling_unit, 'Unit') AS unit, COALESCE(price, 0) AS price,
                          COALESCE(cost_price, 0) AS cost_price, COALESCE(stock, 0) AS stock,
                          COALESCE(stock_levels, '{}'::jsonb) AS stock_levels,
                          COALESCE(reorder_level, 10) AS reorder_level, deleted_at
                   FROM products WHERE COALESCE(tenant_id, 1) = $1 ORDER BY brand ASC, category ASC, name ASC`, [tenantId]),
        safeQuery(`SELECT t.*,
                          CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END AS teller_name,
                          u.username AS cashier_username, u.role AS cashier_role
                   FROM transactions t
                   LEFT JOIN users u ON t.user_id = u.id
                   WHERE ${txWhere} AND ${live}
                   ORDER BY t.created_at ASC`, txParams),
        safeQuery(`SELECT COALESCE(SUM(${figures.EXPENSE_AMOUNT_SQL}), 0) AS total,
                          COALESCE(SUM(${figures.EXPENSE_PAID_SQL}) FILTER (WHERE LOWER(COALESCE(e.payment_method, 'cash')) = 'cash'), 0) AS cash
                   FROM expenses e WHERE ${expWhere}`, expParams),
        // Money customers paid on their accounts: on the Customers page, and against one credit sale (deposits included)
        safeQuery(`SELECT COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(amount) FILTER (WHERE LOWER(COALESCE(method, 'cash')) = 'cash'), 0) AS cash FROM (
                       SELECT cp.amount, cp.payment_method AS method FROM customer_payments cp LEFT JOIN users u ON u.id = cp.recorded_by
                       WHERE COALESCE(cp.tenant_id, 1) = $3 AND cp.payment_date >= $1 AND cp.payment_date <= $2 AND ($4::text IS NULL OR LOWER(COALESCE(u.store_location, '')) = LOWER($4))
                       UNION ALL
                       SELECT c.amount, c.payment_method FROM credit_sale_payments c JOIN transactions t ON t.id = c.transaction_id
                       WHERE COALESCE(c.tenant_id, 1) = $3 AND c.paid_at >= $1 AND c.paid_at <= $2 AND ($4::text IS NULL OR LOWER(COALESCE(t.store_location, '')) = LOWER($4)) AND ${live}) x`, day),
        safeQuery(splitDay(`SELECT c.barcode, c.at, c.qty FROM (${figures.STOCK_CHANGES_SQL}) c WHERE c.tenant_id = $3 AND c.at >= $1 AND ${inBranch('c.branch_id')}`), day),
        safeQuery(splitDay(`SELECT g.barcode, g.at, g.qty FROM (${figures.RECEIVED_LINES_SQL}) g WHERE g.tenant_id = $3 AND g.at >= $1 AND ${inBranch('g.branch_id')}`), day),
        isSingleBranch ? safeQuery(splitDay(transfersSql), day) : Promise.resolve([]),
        safeQuery(`SELECT t.items, t.is_return FROM transactions t WHERE COALESCE(t.tenant_id, 1) = $2 AND t.created_at > $1 AND ${live}
                     AND ($3::text IS NULL OR LOWER(COALESCE(t.store_location, '')) = LOWER($3))`, [dayEnd, tenantId, isSingleBranch ? branch : null]),
        safeQuery(`SELECT LOWER(COALESCE(payment_method,'cash')) AS method, COALESCE(SUM(amount), 0) AS total
                   FROM layaway_payments WHERE created_at >= $1 AND created_at <= $2 AND COALESCE(tenant_id, 1) = $3 AND ($4::text IS NULL OR LOWER(COALESCE(store_location, '')) = LOWER($4))
                   GROUP BY LOWER(COALESCE(payment_method,'cash'))`, day),
        figures.profitSummary(safeQuery, scope)
    ]);
    // A sale still waiting for payment has already taken its stock, but it is not money yet
    const txns = await figures.addReturnTax(safeQuery, dayTxns.filter(t => figures.isSaleStatus(t.status)));
    const waiting = dayTxns.filter(t => !figures.isSaleStatus(t.status));
    const products = allProducts.filter(p => !p.deleted_at);
    const prodMap = figures.productMap(allProducts);

    // Net stock change since the end of the selected day, per barcode
    const laterNet = new Map();
    const bump = (bc, q) => { if (bc) laterNet.set(bc, (laterNet.get(bc) || 0) + q); };
    for (const tx of laterTxns) {
        const its = Array.isArray(tx.items) ? tx.items : (typeof tx.items === 'string' ? JSON.parse(tx.items || '[]') : []);
        for (const it of its) {
            const q = Number(it.qty || 0) * Number(it.unit_factor || 1);
            bump(it.barcode, tx.is_return ? q : -q);
        }
    }
    for (const x of [...adjustments, ...goodsReceived, ...transferred]) bump(x.barcode, Number(x.later_qty || 0));

    const soldByBarcode = new Map();
    const returnedByBarcode = new Map();
    const soldItemsAgg = new Map();

    const methodTotals = { cash: 0, momo: 0, card: 0, bank: 0, credit: 0 };
    let totalReturns = 0;
    let totalDiscounts = 0;
    let totalSales = 0;
    const count = (map, bc, qty) => map.set(bc, (map.get(bc) || 0) + qty);

    for (const tx of txns) {
        const facts = figures.saleFacts(tx, prodMap);
        totalDiscounts += facts.discount;
        if (tx.is_return) {
            totalReturns += facts.total;
            // only what was handed back in cash leaves the drawer; the rest cancelled a debt
            const back = Math.abs(Number(tx.paid_amount || 0));
            if (String(tx.payment_method || 'cash').toLowerCase() === 'cash') methodTotals.cash -= back > 0 ? back : facts.total;
        } else {
            totalSales += facts.total;
            const parts = figures.paymentParts(tx);
            for (const k of Object.keys(parts)) methodTotals[k] += parts[k];
        }
        for (const line of facts.lines) {
            const it = line.item;
            const bc = it.barcode || it.name;
            count(tx.is_return ? returnedByBarcode : soldByBarcode, bc, Math.abs(line.qty) * (Number(it.unit_factor || 1) || 1));
            const prev = soldItemsAgg.get(bc) || {
                barcode: it.barcode || '', name: it.name || bc, brand: line.product.brand || 'Unbranded',
                unit: it.unit_name || line.product.unit || 'Unit', qty: 0, total: 0, discount: 0, cost: 0, profit: 0
            };
            prev.qty += line.qty;
            prev.total += line.revenue;
            prev.discount += tx.is_return ? 0 : line.listValue - line.revenue;
            prev.cost += line.cost;
            prev.profit += line.profit;
            soldItemsAgg.set(bc, prev);
        }
    }
    for (const tx of waiting) {
        for (const it of figures.parseJson(tx.items, []) || []) count(soldByBarcode, it.barcode || it.name, Number(it.qty || 0) * (Number(it.unit_factor || 1) || 1));
    }
    for (const k of Object.keys(methodTotals)) methodTotals[k] = figures.round2(methodTotals[k]);

    const adjMap = new Map();
    for (const x of [...adjustments, ...transferred]) count(adjMap, x.barcode, Number(x.day_qty || 0));
    const recMap = new Map(goodsReceived.map(g => [g.barcode, Number(g.day_qty || 0)]));

    const inventorySheet = products.map(p => {
        let current = Number(p.stock || 0);
        if (isSingleBranch) {
            const levels = typeof p.stock_levels === 'string' ? JSON.parse(p.stock_levels || '{}') : (p.stock_levels || {});
            const key = Object.keys(levels).find(k => k.toLowerCase() === branch.toLowerCase());
            current = key !== undefined ? Number(levels[key] || 0) : 0;
        }
        // Roll current stock back to the end of the selected day
        const closing = current - (laterNet.get(p.barcode) || 0);
        const sold = soldByBarcode.get(p.barcode) || 0;
        const received = recMap.get(p.barcode) || 0;
        const retOrAdj = (returnedByBarcode.get(p.barcode) || 0) + (adjMap.get(p.barcode) || 0);
        const opening = closing + sold - received - retOrAdj;
        const moved = sold !== 0 || received !== 0 || retOrAdj !== 0;
        const lowStock = closing <= Number(p.reorder_level || 10);
        return {
            barcode: p.barcode,
            name: p.name,
            brand: p.brand || 'Unbranded',
            category: p.category || 'General',
            unit: p.unit || 'Unit',
            opening_stock: Number(opening.toFixed(3)),
            received_today: Number(received.toFixed(3)),
            sold_today: Number(sold.toFixed(3)),
            returned_or_adjusted: Number(retOrAdj.toFixed(3)),
            closing_stock: Number(closing.toFixed(3)),
            cost_price: Number(p.cost_price || 0),
            value_at_cost: Number((closing * Number(p.cost_price || 0)).toFixed(2)),
            moved_today: moved,
            low_stock: lowStock
        };
    });

    const salesSheetItems = Array.from(soldItemsAgg.values()).map(it => ({
        ...it,
        avg_price: it.qty > 0 ? Number((it.total / it.qty).toFixed(2)) : 0,
        total: Number(it.total.toFixed(2)),
        discount: Number(it.discount.toFixed(2)),
        cost: Number(it.cost.toFixed(2)),
        profit: Number(it.profit.toFixed(2))
    }));

    const receipts = txns.map(tx => ({
        id: tx.id,
        receipt_number: tx.receipt_number,
        time: tx.created_at,
        teller: tx.teller_name || 'Teller',
        customer: tx.customer_name || 'Walk-in',
        payment_method: tx.payment_method || 'cash',
        total_amount: Number(tx.total_amount || 0),
        is_return: Boolean(tx.is_return)
    }));

    const expensesPaidOut = Number((expenses[0] && expenses[0].total) || 0);
    const creditPaymentsReceived = Number((accountPays[0] && accountPays[0].total) || 0);
    const layawayCash = layawayPays.filter(l => l.method === 'cash').reduce((s, l) => s + Number(l.total || 0), 0);
    const layawayTotal = layawayPays.reduce((s, l) => s + Number(l.total || 0), 0);
    const expectedCash = figures.round2(methodTotals.cash - Number((expenses[0] && expenses[0].cash) || 0) + Number((accountPays[0] && accountPays[0].cash) || 0) + layawayCash);

    return {
        date: dateStr,
        branch: branch || 'All Branches',
        closing_stock_note: 'Closing stock is today\'s stock taken back through every sale, return, delivery received, transfer and adjustment recorded after the selected day.',
        inventorySheet,
        salesSheetItems,
        receipts,
        totals: {
            total_sales: Number(totalSales.toFixed(2)),
            total_profit: summary.gross_profit,
            by_method: methodTotals,
            returns: Number(totalReturns.toFixed(2)),
            discounts: Number(totalDiscounts.toFixed(2)),
            expenses_paid_out: expensesPaidOut,
            expected_cash: expectedCash,
            credit_sales_given: methodTotals.credit,
            credit_payments_received: creditPaymentsReceived,
            layaway_payments_received: Number(layawayTotal.toFixed(2)),
            layaway_cash_received: Number(layawayCash.toFixed(2))
        }
    };
}

router.get('/api/daily-close', authenticateToken, async (req, res) => {
    try {
        await ensureDailyCloseTable();
        const tenantId = req.user.tenant_id || 1;
        const date = req.query.date || new Date().toISOString().slice(0, 10);
        const branch = req.query.branch || 'All Branches';
        const data = await buildDailyCloseData(date, branch, tenantId);
        const history = await safeQuery(
            `SELECT id, close_date, branch_name, counted_cash, expected_cash, cash_difference, total_sales, closed_by_name, created_at
             FROM daily_closes WHERE COALESCE(tenant_id, 1) = $1 ORDER BY close_date DESC, created_at DESC LIMIT 30`,
            [tenantId]
        );
        res.json({ ...data, history });
    } catch (err) {
        console.error('GET /api/daily-close error:', err);
        res.status(500).json({ message: 'Failed to generate daily close sheets' });
    }
});

router.post('/api/daily-close/close', authenticateToken, requireRole(['ceo', 'admin', 'manager', 'store_manager']), async (req, res) => {
    try {
        await ensureDailyCloseTable();
        const tenantId = req.user.tenant_id || 1;
        const { date = new Date().toISOString().slice(0, 10), branch = 'All Branches', counted_cash = 0 } = req.body;
        const data = await buildDailyCloseData(date, branch, tenantId);
        const expected = data.totals.expected_cash;
        const counted = Number(counted_cash || 0);
        const diff = Number((counted - expected).toFixed(2));

        const result = await pool.query(
            `INSERT INTO daily_closes (tenant_id, close_date, branch_name, counted_cash, expected_cash, cash_difference, total_sales, total_profit, closed_by, closed_by_name, summary)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
            [
                tenantId, date, branch, counted, expected, diff,
                data.totals.total_sales, data.totals.total_profit,
                req.user.id || null, req.user.name || 'Staff', JSON.stringify(data.totals)
            ]
        );
        await logActivity(req, 'DAILY_CLOSE_COMPLETED', { date, branch, counted_cash: counted, expected_cash: expected, diff });
        res.status(201).json({ success: true, close_record: result.rows[0], ...data });
    } catch (err) {
        console.error('POST /api/daily-close/close error:', err);
        res.status(500).json({ message: 'Failed to close day' });
    }
});

// Typing physical counts back in creates stock adjustments
// Storekeepers submit counts too (Deliveries & Counts page). A count corrects one shop: the difference is
// applied to that shop's stock and to the total. It used to overwrite the product's total with one shop's
// count, which wiped the other shops' stock out of the total.
router.post('/api/daily-close/submit-counts', authenticateToken, requireRole(['ceo', 'admin', 'manager', 'store_manager', 'storekeeper']), async (req, res) => {
    const client = await pool.connect();
    try {
        const tenantId = req.user.tenant_id || 1;
        const { counts = [] } = req.body; // [{ barcode, physical_count, closing_stock }]
        if (!counts.length) return res.status(400).json({ message: 'No physical counts provided' });
        const isLeader = ['super_admin', 'ceo', 'admin'].includes(String(req.user.role || '').toLowerCase());
        const requested = String(req.body.branch || '').trim();
        // Staff tied to a shop count their own shop; leaders may name one. 'All Branches' means the main branch.
        const branch = (isLeader && requested && requested.toLowerCase() !== 'all branches')
            ? requested
            : (req.user.store_location || '');

        await client.query('BEGIN');
        let adjusted = 0;
        for (const row of counts) {
            if (row.physical_count === '' || row.physical_count === null || row.physical_count === undefined) continue;
            const phys = Number(row.physical_count);
            const expected = Number(row.closing_stock || 0);
            const diff = Number((phys - expected).toFixed(3));
            if (diff !== 0) {
                await client.query(
                    `UPDATE products
                     SET stock = COALESCE(stock, 0) + $1,
                         stock_levels = CASE WHEN $4::text <> ''
                             THEN jsonb_set(COALESCE(stock_levels, '{}'::jsonb), ARRAY[$4::text],
                                            to_jsonb(COALESCE((stock_levels->>$4::text)::numeric, 0) + $1))
                             ELSE stock_levels END
                     WHERE barcode = $2 AND COALESCE(tenant_id, 1) = $3`,
                    [diff, row.barcode, tenantId, branch]
                );
                await client.query(
                    `INSERT INTO stock_adjustments (tenant_id, product_barcode, adjustment_type, quantity_adjusted, reason, approver_id, approved_at)
                     VALUES ($1, $2, 'Correction', $3, $4, $5, NOW())`,
                    [tenantId, row.barcode, diff, 'Daily Close Physical Count', req.user.id || null]
                );
                adjusted++;
            }
        }
        await client.query('COMMIT');
        await logActivity(req, 'DAILY_CLOSE_COUNTS_APPLIED', { adjusted_items: adjusted });
        res.json({ success: true, adjusted });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('POST /api/daily-close/submit-counts error:', err);
        res.status(500).json({ message: 'Failed to apply physical counts' });
    } finally {
        client.release();
    }
});

router.post('/api/daily-close/email-ceo', authenticateToken, requireRole(['ceo', 'admin', 'manager', 'store_manager']), async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const { date = new Date().toISOString().slice(0, 10), branch = 'All Branches' } = req.body;
        const recipient = process.env.CEO_EMAIL || process.env.ADMIN_EMAIL;
        if (!recipient || !process.env.SMTP_HOST) {
            return res.status(400).json({ message: 'CEO email or SMTP not configured in .env' });
        }
        const data = await buildDailyCloseData(date, branch, tenantId);
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: process.env.SMTP_PORT,
            secure: process.env.SMTP_SECURE === 'true',
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        });
        await transporter.sendMail({
            from: `"OKWESIWA CO LTD" <${process.env.ADMIN_EMAIL}>`,
            to: recipient,
            subject: `Daily Close Report — ${branch} (${date})`,
            html: `
                <h2>OKWESIWA CO LTD — Daily Close (${date})</h2>
                <p><strong>Branch:</strong> ${branch}</p>
                <p><strong>Total Sales:</strong> GH₵ ${data.totals.total_sales.toFixed(2)}</p>
                <p><strong>Total Profit:</strong> GH₵ ${data.totals.total_profit.toFixed(2)}</p>
                <p><strong>Expected Cash:</strong> GH₵ ${data.totals.expected_cash.toFixed(2)}</p>
                <p><strong>Receipts:</strong> ${data.receipts.length}</p>
            `
        });
        res.json({ success: true, message: `Daily close emailed to ${recipient}` });
    } catch (err) {
        res.status(500).json({ message: 'Email failed: ' + err.message });
    }
});

module.exports = router;

