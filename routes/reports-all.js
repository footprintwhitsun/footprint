const express = require('express');
const router = express.Router();
const { safeQuery, withWarnings, warnings } = require('../services/safe-query');
router.use(withWarnings);
const { pool } = require('../db/pool');
const { authenticateToken, MANAGER_ROLES } = require('../middleware/auth');
const { DEFAULT_BRANCH_NAME, resolveScopedBranch, resolveStockKey, toQty } = require('../services/branches');
const figures = require('../services/figures');
const { round2 } = figures;

const isoDay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
const ghanaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

/** The Profit / Loss statement for a period: the same figures on the page, in the header pop-up and in print. */
async function profitStatement(scope) {
    const [f, stock] = await Promise.all([figures.profitSummary(safeQuery, scope), figures.stockPosition(safeQuery, scope)]);
    return {
        opening_stock_purchase: stock.opening_cost, opening_stock_sale: stock.opening_sale,
        closing_stock_purchase: stock.closing_cost, closing_stock_sale: stock.closing_sale,
        total_purchase: f.purchases, total_purchase_paid: f.purchases_paid,
        total_purchase_unpaid: round2(Math.max(0, f.purchases_total - f.purchases_paid)),
        total_purchase_return: f.purchase_returns, total_purchase_discount: f.purchase_discount,
        purchase_shipping_charge: f.purchase_shipping, transfer_shipping_charge: f.transfer_shipping,
        total_stock_adjustment: f.stock_lost, total_stock_recovered: f.stock_gained,
        total_expense: f.expenses, total_payroll: f.payroll,
        total_sales: f.sales, total_sell_return: f.sales_returns, total_sell_discount: f.discount, sell_shipping_charge: f.delivery,
        total_tax: f.tax, net_sales: f.net_sales, cogs: f.cogs, gross_profit: f.gross_profit, net_profit: f.net_profit,
        items_without_cost: f.items_without_cost
    };
}

// The dashboard's two pie charts, added up by the database. /api/reports/all loads every sale of the period
// into memory, which took seconds on All Time once there were tens of thousands of sales.
router.get('/api/reports/dashboard-charts', authenticateToken, async (req, res) => {
    if (!MANAGER_ROLES.includes((req.user.role || '').toLowerCase())) {
        return res.status(403).json({ message: 'Manager or CEO access required' });
    }
    const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    if (!isDay(req.query.from) || !isDay(req.query.to)) return res.status(400).json({ message: 'from and to dates are required' });
    try {
        const branch = await resolveScopedBranch(pool, req.user, req.query.branch);
        const scope = { tenantId: req.user.tenant_id || 1, branch: branch || '', from: req.query.from, to: req.query.to };
        const catParams = [];
        const payParams = [];
        const [cats, pays] = await Promise.all([
            pool.query(`WITH ${figures.factsCte(figures.saleWhere(catParams, scope))}
                SELECT category, SUM(qty) AS qty, SUM(revenue) AS revenue FROM l GROUP BY 1 ORDER BY 3 DESC`, catParams),
            // Change handed back comes out of the cash; what was not paid at the till is credit
            pool.query(`WITH s AS (SELECT t.id, ABS(COALESCE(t.total_amount, 0)) AS total, t.payment_method, GREATEST(0, COALESCE(t.change_amount, 0)) AS chg, ${figures.arr('t.payment_splits')} AS splits
                    FROM transactions t WHERE ${figures.saleWhere(payParams, scope)} AND COALESCE(t.is_return, false) = false AND LOWER(COALESCE(t.status, '')) IN (${figures.SALE_STATUS_SQL})),
                parts AS (SELECT s.id, s.total, jsonb_array_length(s.splits) > 0 AS split, s.chg, LOWER(COALESCE(x->>'method', x->>'type', 'cash')) AS m, ${figures.num("x->>'amount'")} AS amt
                    FROM s, jsonb_array_elements(CASE WHEN jsonb_array_length(s.splits) > 0 THEN s.splits
                        ELSE jsonb_build_array(jsonb_build_object('method', COALESCE(NULLIF(s.payment_method, ''), 'cash'), 'amount', s.total)) END) x),
                kinds AS (SELECT id, total, split, chg, amt, CASE WHEN m LIKE '%momo%' OR m LIKE '%mobile%' THEN 'momo' WHEN m LIKE '%card%' THEN 'card'
                        WHEN m LIKE '%bank%' OR m LIKE '%cheque%' THEN 'bank' WHEN m LIKE '%credit%' THEN 'credit' ELSE 'cash' END AS kind FROM parts),
                per_sale AS (SELECT id, MAX(total) AS total,
                        GREATEST(0, COALESCE(SUM(amt) FILTER (WHERE kind = 'cash'), 0) - CASE WHEN BOOL_OR(split) THEN MAX(chg) ELSE 0 END) AS cash,
                        COALESCE(SUM(amt) FILTER (WHERE kind = 'momo'), 0) AS momo, COALESCE(SUM(amt) FILTER (WHERE kind = 'card'), 0) AS card,
                        COALESCE(SUM(amt) FILTER (WHERE kind = 'bank'), 0) AS bank, COALESCE(SUM(amt) FILTER (WHERE kind = 'credit'), 0) AS credit
                    FROM kinds GROUP BY id)
                SELECT SUM(cash) AS cash, SUM(momo) AS momo, SUM(card) AS card, SUM(bank) AS bank,
                       SUM(credit + GREATEST(0, total - cash - momo - card - bank - credit)) AS credit FROM per_sale`, payParams)
        ]);
        const pay = { cash: 0, momo: 0, card: 0, bank: 0, credit: 0 };
        for (const k of Object.keys(pay)) pay[k] = Number((pays.rows[0] && pays.rows[0][k]) || 0);
        res.json({
            salesByCategory: cats.rows.map(r => ({ category: r.category, qty: Number(r.qty || 0), revenue: Number(r.revenue || 0) })),
            salesByPaymentMethod: [pay]
        });
    } catch (err) {
        console.error('GET /api/reports/dashboard-charts error:', err);
        res.status(500).json({ message: 'Failed to load the charts' });
    }
});

router.get('/api/reports/all', authenticateToken, async (req, res) => {
    if (!MANAGER_ROLES.includes((req.user.role || '').toLowerCase())) {
        return res.status(403).json({ message: 'Manager or CEO access required' });
    }
    // ?only=key1,key2 returns just those parts of the report. The full payload is tens of MB
    // with a large catalogue, and most pages (the dashboard, the overview) need two or three parts.
    const only = String(req.query.only || '').split(',').map(k => k.trim()).filter(Boolean);
    if (only.length) {
        const sendJson = res.json.bind(res);
        res.json = (body) => {
            if (!body || typeof body !== 'object' || Array.isArray(body) || res.statusCode >= 400) return sendJson(body);
            const picked = { warnings: body.warnings || [] };
            for (const k of only) if (Object.prototype.hasOwnProperty.call(body, k)) picked[k] = body[k];
            return sendJson(picked);
        };
    }
    try {
        const tenantId = req.user.tenant_id || 1;
        const today = (() => {
            try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
            catch (_) { return new Date().toISOString().slice(0, 10); }
        })();
        const from = req.query.from || (today.slice(0, 8) + '01');
        const to = req.query.to || today;
        const branch = await resolveScopedBranch(pool, req.user, req.query.branch);
        const fromTs = `${from} 00:00:00`;
        const toTs = `${to} 23:59:59.999`;

        const branchClause = branch ? ` AND LOWER(COALESCE(store_location, '')) = LOWER($4)` : '';
        const branchParams = branch ? [fromTs, toTs, tenantId, branch] : [fromTs, toTs, tenantId];

        const runBounded = async (tasks, limit = 4) => {
            const out = new Array(tasks.length);
            let idx = 0;
            const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
                while (idx < tasks.length) {
                    const cur = idx++;
                    out[cur] = await tasks[cur]();
                }
            });
            await Promise.all(workers);
            return out;
        };

        const scope = { tenantId, branch: branch || '', from, to };
        const expParams = [];
        const expWhere = figures.expenseWhere(expParams, scope);
        const poBranch = branch ? ' AND po.branch_id IN (SELECT id FROM branches WHERE LOWER(name) = LOWER($4) OR LOWER(location) = LOWER($4))' : '';
        const poParams = branch ? [tenantId, fromTs, toTs, branch] : [tenantId, fromTs, toTs];
        const [allProducts, txns, quotes, deliveries, customers, suppliers, expenses, adjustments, taxes, locations, dailyCloses, poRows, poItems, supplierPays, custGroups, activityLogs, deletedTxns, fig, owedRows, recentlySold] = await runBounded([
            () => safeQuery(`SELECT barcode, name, COALESCE(brand,'Unbranded') AS brand, COALESCE(category,'General') AS category,
                              COALESCE(description,'') AS description, COALESCE(NULLIF(selling_unit,''),'Pc(s)') AS selling_unit,
                              COALESCE(price,0) AS price, COALESCE(cost_price,0) AS cost_price, COALESCE(stock,0) AS stock, COALESCE(reorder_level,10) AS reorder_level, deleted_at
                       FROM products WHERE COALESCE(tenant_id, 1) = $1`, [tenantId]),
            () => safeQuery(`SELECT t.*,
                              CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END AS teller_name,
                              u.username AS cashier_username, u.role AS cashier_role
                       FROM transactions t LEFT JOIN users u ON t.user_id = u.id
                       WHERE COALESCE(t.tenant_id, 1) = $3 AND t.created_at >= $1 AND t.created_at <= $2
                         AND LOWER(COALESCE(t.status, '')) IN (${figures.SALE_STATUS_SQL})${branch ? ` AND LOWER(COALESCE(t.store_location, '')) = LOWER($4)` : ''} ORDER BY t.created_at DESC`, branchParams),
            () => safeQuery(`SELECT * FROM pos_quotations WHERE COALESCE(tenant_id, 1) = $3 AND created_at >= $1 AND created_at <= $2${branchClause}`, branchParams),
            () => safeQuery(`SELECT * FROM delivery_notes WHERE COALESCE(tenant_id, 1) = $3 AND created_at >= $1 AND created_at <= $2${branchClause}`, branchParams),
            () => safeQuery(`SELECT id, name, COALESCE(phone,'') AS phone, COALESCE(email,'') AS email, COALESCE(account_number,'') AS account_number, COALESCE(customer_type,'Walk-in') AS customer_type, COALESCE(current_balance,0) AS current_balance, GREATEST(0, COALESCE(opening_balance,0) - COALESCE(opening_balance_paid,0)) AS opening_due, created_at FROM customers WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL`, [tenantId]),
            () => safeQuery(`SELECT id, name, 0::numeric AS balance_owed, GREATEST(0, COALESCE(opening_balance,0) - COALESCE(opening_balance_paid,0)) AS opening_due FROM suppliers WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL`, [tenantId]),
            () => safeQuery(`SELECT * FROM expenses e WHERE ${expWhere} ORDER BY COALESCE(expense_date, created_at::date) DESC, created_at DESC`, expParams),
            () => safeQuery(`SELECT sa.*, COALESCE(b.name, '') AS branch_name, COALESCE(u.name, u.username, 'Staff') AS added_by_name
                       FROM stock_adjustments sa
                       LEFT JOIN branches b ON b.id = sa.branch_id
                       LEFT JOIN users u ON u.id = sa.approver_id
                       WHERE COALESCE(sa.tenant_id, 1) = $3
                         AND COALESCE(sa.adjustment_date, sa.created_at) >= $1
                         AND COALESCE(sa.adjustment_date, sa.created_at) <= $2
                       ORDER BY COALESCE(sa.adjustment_date, sa.created_at) DESC`, [fromTs, toTs, tenantId]),
            () => safeQuery(`SELECT name, rate FROM tax_rules WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL AND LOWER(COALESCE(status, 'active')) = 'active'`, [tenantId]),
            () => safeQuery(`SELECT name FROM branches WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL ORDER BY name ASC`, [tenantId]),
            () => safeQuery(`SELECT * FROM daily_closes WHERE COALESCE(tenant_id, 1) = $1 AND close_date >= $2::date AND close_date <= $3::date ORDER BY close_date DESC, created_at DESC`, [tenantId, from, to]),
            () => safeQuery(`SELECT po.*, s.name AS supplier_name,
                              LEAST(COALESCE(po.total_amount, 0), GREATEST(COALESCE(po.paid_amount, 0), (SELECT COALESCE(SUM(amount), 0) FROM supplier_payments WHERE purchase_order_id = po.id))) AS paid_so_far, COALESCE(rt.returned, 0) AS returned_value
                       FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN (${figures.PO_RETURNED_SQL}) rt ON rt.po_id = po.id
                       WHERE COALESCE(po.tenant_id, 1) = $1 AND COALESCE(po.purchase_date::timestamp, po.created_at) >= $2 AND COALESCE(po.purchase_date::timestamp, po.created_at) <= $3${poBranch}
                       ORDER BY COALESCE(po.purchase_date::timestamp, po.created_at) DESC`, poParams),
            () => safeQuery(`SELECT poi.*, COALESCE(po.purchase_date, po.created_at) AS purchase_date, po.created_at,
                              COALESCE(NULLIF(po.reference_no, ''), 'PO-' || po.id) AS reference_no,
                              po.status AS po_status, s.name AS supplier_name, p.name AS product_name
                       FROM purchase_order_items poi
                       JOIN purchase_orders po ON po.id = poi.po_id
                       LEFT JOIN suppliers s ON s.id = po.supplier_id
                       LEFT JOIN products p ON p.barcode = poi.product_barcode AND COALESCE(p.tenant_id, 1) = $1
                       WHERE COALESCE(po.tenant_id, 1) = $1 AND COALESCE(po.purchase_date::timestamp, po.created_at) >= $2 AND COALESCE(po.purchase_date::timestamp, po.created_at) <= $3${poBranch}
                         AND LOWER(COALESCE(po.status, '')) NOT IN ('cancelled', 'void', 'voided', 'deleted')
                       ORDER BY COALESCE(po.purchase_date, po.created_at) DESC`, poParams),
            () => safeQuery(`SELECT sp.*, s.name AS supplier_name FROM supplier_payments sp LEFT JOIN suppliers s ON s.id = sp.supplier_id WHERE COALESCE(sp.tenant_id, 1) = $1 AND sp.created_at >= $2 AND sp.created_at <= $3 ORDER BY sp.created_at DESC`, [tenantId, fromTs, toTs]),
            () => safeQuery(`SELECT * FROM customer_groups WHERE COALESCE(tenant_id, 1) = $1 ORDER BY id ASC`, [tenantId]),
            () => safeQuery(`SELECT a.*, COALESCE(u.name, u.username, 'Staff') AS user_name FROM activity_logs a LEFT JOIN users u ON u.id = a.user_id WHERE COALESCE(a.tenant_id, 1) = $1 AND a.created_at >= $2 AND a.created_at <= $3 ORDER BY a.created_at DESC LIMIT 200`, [tenantId, fromTs, toTs]),
            () => safeQuery(`SELECT t.id, t.receipt_number, COALESCE(t.customer_name, 'Walk-in') AS customer_name,
                              t.total_amount, t.status, COALESCE(t.store_location, '') AS store_location,
                              t.created_at, COALESCE(t.created_at) AS deleted_on,
                              CASE WHEN COALESCE(t.is_return, false) THEN 'Sell Return' ELSE 'Sell' END AS txn_type,
                              COALESCE(u.name, u.username, 'Staff') AS created_by_name,
                              COALESCE(ap.name, u.name, u.username, 'Manager') AS deleted_by_name
                       FROM transactions t
                       LEFT JOIN users u ON u.id = t.user_id
                       LEFT JOIN users ap ON ap.id = t.discount_approved_by
                       WHERE COALESCE(t.tenant_id, 1) = $1
                         AND LOWER(COALESCE(t.status,'')) IN ('deleted','voided','cancelled')
                         AND t.created_at >= $2 AND t.created_at <= $3
                       ORDER BY t.created_at DESC LIMIT 150`, [tenantId, fromTs, toTs]),
            () => figures.profitSummary(safeQuery, scope),
            () => safeQuery(`SELECT id, owed FROM (${figures.OWED_SQL}) o WHERE tenant_id = $1 AND created_at >= $2 AND created_at <= $3`, [tenantId, fromTs, toTs]),
            () => safeQuery(`SELECT DISTINCT i->>'barcode' AS barcode FROM transactions t CROSS JOIN LATERAL jsonb_array_elements(${figures.arr('t.items')}) i
                       WHERE COALESCE(t.tenant_id, 1) = $1 AND t.created_at > NOW() - INTERVAL '30 days' AND COALESCE(t.is_return, false) = false
                         AND LOWER(COALESCE(t.status, '')) IN (${figures.SALE_STATUS_SQL})`, [tenantId])
        ], 4);
        await figures.addReturnTax(safeQuery, txns);

        const products = allProducts.filter(p => !p.deleted_at);
        // sales of a product that was deleted later still count, with the cost it had
        const prodMap = figures.productMap(allProducts);
        const factsOf = new Map(txns.map(tx => [tx, figures.saleFacts(tx, prodMap)]));
        const owedOf = new Map(owedRows.map(o => [o.id, Number(o.owed || 0)]));
        const toShortUnit = (raw) => {
            const s = String(raw || '').trim();
            if (!s) return 'PC';
            const k = s.toLowerCase();
            const map = {
                'box': 'BX', 'boxes': 'BX', 'bx': 'BX',
                'carton': 'CTN', 'cartons': 'CTN', 'ctn': 'CTN',
                'gallon': 'GAL', 'gallons': 'GAL', 'gal': 'GAL',
                'litre': 'LT', 'litres': 'LT', 'liter': 'LT', 'liters': 'LT', 'ltr': 'LT', 'lt': 'LT',
                'bucket': 'BKT', 'buckets': 'BKT', 'bkt': 'BKT',
                'bundle': 'BND', 'bundles': 'BND', 'bnd': 'BND',
                'dozen': 'DZN', 'dzn': 'DZN',
                'kilo gram': 'KG', 'kilogram': 'KG', 'kilograms': 'KG', 'kg': 'KG',
                'pack': 'PK', 'packs': 'PK', 'pk': 'PK',
                'pair': 'PR', 'pairs': 'PR', 'pr': 'PR',
                'piece': 'PC', 'pieces': 'PC', 'pc(s)': 'PC', 'pcs': 'PC', 'pc': 'PC', 'unit': 'PC', 'units': 'PC',
                'roll': 'RL', 'rolls': 'RL', 'rl': 'RL',
                'set': 'ST', 'sets': 'ST', 'st': 'ST',
                'bag': 'BAG', 'bags': 'BAG'
            };
            return map[k] || s.toUpperCase();
        };
        const catMap = new Map();
        const dailyMap = new Map();
        const tellerMap = new Map();
        const methodDailyMap = new Map();
        const hourlyMap = new Map();
        const itemPerfMap = new Map();
        const totalSales = fig.charged; // before returns, as on the dashboard

        for (const tx of txns) {
            const isRet = Boolean(tx.is_return);
            const amt = Number(tx.total_amount || 0);
            const facts = factsOf.get(tx);
            const disc = facts.discount;
            const dt = new Date(tx.created_at);
            const day = dt.toISOString().slice(0, 10);
            const hr = `${String(dt.getHours()).padStart(2, '0')}:00`;
            const teller = tx.teller_name || 'Teller';

            // Teller summary
            const tel = tellerMap.get(teller) || { teller, sales: 0, receipts: 0, discounts: 0, voids: 0 };
            if (isRet) tel.voids += 1;
            else { tel.sales += amt; tel.receipts += 1; tel.discounts += disc; }
            tellerMap.set(teller, tel);

            // Items and profit are net: a return takes back its quantity, value and cost
            for (const line of facts.lines) {
                const p = line.product;
                const it = line.item;
                const cat = p.category || 'General';
                const cRow = catMap.get(cat) || { category: cat, qty: 0, revenue: 0, cost: 0, profit: 0 };
                cRow.qty += line.qty; cRow.revenue += line.revenue; cRow.cost += line.cost; cRow.profit += line.profit;
                catMap.set(cat, cRow);

                const key = it.barcode || it.name;
                const ip = itemPerfMap.get(key) || { name: it.name || p.name || it.barcode, brand: p.brand || 'Unbranded', qty: 0, revenue: 0, cost: 0, profit: 0, no_cost: false };
                ip.qty += line.qty; ip.revenue += line.revenue; ip.cost += line.cost; ip.profit += line.profit;
                if (!line.unitCost) ip.no_cost = true;
                itemPerfMap.set(key, ip);
            }

            const dRow = dailyMap.get(day) || { day, sales: 0, returns: 0, profit: 0, receipts: 0 };
            dRow.profit += facts.profit;
            if (isRet) dRow.returns += Math.abs(amt);
            else { dRow.sales += amt; dRow.receipts += 1; }
            dailyMap.set(day, dRow);

            if (isRet) continue;

            // Hourly
            const hRow = hourlyMap.get(hr) || { hour: hr, receipts: 0, sales: 0 };
            hRow.receipts += 1; hRow.sales += amt;
            hourlyMap.set(hr, hRow);

            // Payment method per day; the methods add up to the day's sales
            const pm = methodDailyMap.get(day) || { day, cash: 0, momo: 0, card: 0, bank: 0, credit: 0 };
            const parts = figures.paymentParts(tx);
            for (const k of Object.keys(parts)) pm[k] = round2(pm[k] + parts[k]);
            methodDailyMap.set(day, pm);
        }
        for (const m of [catMap, dailyMap]) for (const row of m.values()) for (const k of ['revenue', 'cost', 'profit', 'sales', 'returns']) if (row[k] !== undefined) row[k] = round2(row[k]);

        const totalExpenses = fig.expenses;

        // Slow movers: in stock but not sold in the last 30 days, whatever period the report shows
        const soldLately = new Set(recentlySold.map(x => x.barcode));
        const slowAll = products.filter(p => Number(p.stock || 0) > 0 && !soldLately.has(p.barcode))
            .map(p => ({ ...p, stock_value: round2(Number(p.stock) * Number(p.cost_price || 0)) }))
            .sort((x, y) => y.stock_value - x.stock_value);
        const slowMovers = slowAll.slice(0, 100);
        const slowMoverCapital = round2(slowAll.reduce((sum, p) => sum + p.stock_value, 0));

        const adjByBarcode = new Map();
        const enrichedAdjustments = adjustments
            .filter(a => !branch || !a.branch_name || a.branch_name.toLowerCase() === branch.toLowerCase())
            .map(a => {
                const prod = prodMap.get(a.product_barcode) || {};
                const qtyAdj = Number(a.quantity_adjusted ?? a.quantity_change ?? 0);
                const costPrice = Number(a.unit_price || prod.cost_price || 0);
                const rawTotal = Number(a.total_amount || 0);
                const totalAmount = rawTotal > 0 ? rawTotal : Number((Math.abs(qtyAdj) * costPrice).toFixed(2));
                const recovered = Number(a.total_amount_recovered || 0);
                const adjType = a.adjustment_type && String(a.adjustment_type).trim() ? String(a.adjustment_type).trim() : 'Normal';
                if (a.product_barcode) {
                    adjByBarcode.set(a.product_barcode, Number(((adjByBarcode.get(a.product_barcode) || 0) + Math.abs(qtyAdj)).toFixed(3)));
                }
                return {
                    ...a,
                    date: a.adjustment_date || a.created_at,
                    reference_no: (a.reference_no && String(a.reference_no).trim()) || ('ADJ-' + a.id),
                    location: (a.branch_name && String(a.branch_name).trim()) || DEFAULT_BRANCH_NAME,
                    adjustment_type: adjType,
                    total_amount: Number(totalAmount.toFixed(2)),
                    total_amount_recovered: Number(recovered.toFixed(2)),
                    added_by: a.added_by_name || 'Staff',
                    product_name: prod.name || a.product_barcode || 'Unknown Item',
                    qty_adjusted: qtyAdj,
                    cost_price: costPrice,
                    variance_value: Number((qtyAdj * costPrice).toFixed(2))
                };
            });

        const stockAdjustmentSummary = {
            total_normal: Number(enrichedAdjustments.filter(a => a.adjustment_type.toLowerCase() === 'normal').reduce((s, a) => s + a.total_amount, 0).toFixed(2)),
            total_abnormal: Number(enrichedAdjustments.filter(a => a.adjustment_type.toLowerCase() === 'abnormal').reduce((s, a) => s + a.total_amount, 0).toFixed(2)),
            total_stock_adjustment: Number(enrichedAdjustments.reduce((s, a) => s + a.total_amount, 0).toFixed(2)),
            total_amount_recovered: Number(enrichedAdjustments.reduce((s, a) => s + a.total_amount_recovered, 0).toFixed(2))
        };

        const profitByItem = Array.from(itemPerfMap.values()).map(i => {
            const goods = i.profit + i.cost; // revenue less the tax inside the price
            const margin = goods > 0 ? (i.profit / goods) * 100 : 0;
            return { ...i, revenue: round2(i.revenue), cost: round2(i.cost), profit: round2(i.profit), margin_pct: Number(margin.toFixed(1)) };
        }).sort((a, b) => a.margin_pct - b.margin_pct);

        const quoteStats = {
            total: quotes.length,
            converted: quotes.filter(q => q.status === 'converted').length,
            open: quotes.filter(q => q.status === 'open').length,
            conversion_rate: quotes.length ? Number(((quotes.filter(q => q.status === 'converted').length / quotes.length) * 100).toFixed(1)) : 0
        };

        // Tax Report from real recorded tax_breakdown
        const taxAgg = new Map();
        for (const tx of txns) {
            const parts = tx.is_return
                ? (tx.orig_tax_parts || []).map(x => ({ name: x.name, amount: -Math.abs(Number(tx.total_amount || 0)) * x.share }))
                : figures.taxParts(tx.tax_breakdown);
            for (const x of parts) taxAgg.set(x.name, (taxAgg.get(x.name) || 0) + x.amount);
        }
        const taxReport = [...new Set([...taxes.map(t => t.name), ...taxAgg.keys()])].map(name => {
            const rule = taxes.find(t => t.name === name);
            return { tax: name, rate: rule ? Number(rule.rate) : null, collected: round2(taxAgg.get(name) || 0) };
        });

        // Build extended report datasets
        const liveStatus = (p) => !['cancelled', 'void', 'voided', 'deleted'].includes(String(p.status || '').toLowerCase());
        const wholeReturn = (p) => ['returned', 'return'].includes(String(p.status || '').toLowerCase());
        const dueOn = (p) => (liveStatus(p) && !wholeReturn(p) ? Math.max(0, Number(p.total_amount || 0) - Number(p.returned_value || 0) - Number(p.paid_so_far || 0)) : 0);
        const totalPurchaseAmt = fig.purchases_total;
        const totalPurchaseReturnAmt = fig.purchase_returns;
        const totalPurchaseDue = poRows.reduce((sum, p) => sum + dueOn(p), 0);
        const totalSellReturnAmt = fig.refunded;
        const totalSaleDueAmt = txns.reduce((sum, t) => sum + (owedOf.get(t.id) || 0), 0);

        const purchaseSaleSummary = [
            { metric: 'Total Purchase', amount: Number(totalPurchaseAmt.toFixed(2)) },
            { metric: 'Purchase Including Return', amount: Number((totalPurchaseAmt - totalPurchaseReturnAmt).toFixed(2)) },
            { metric: 'Total Purchase Return', amount: Number(totalPurchaseReturnAmt.toFixed(2)) },
            { metric: 'Purchase Due', amount: round2(totalPurchaseDue) },
            { metric: 'Total Sale', amount: Number(totalSales.toFixed(2)) },
            { metric: 'Total Sell Return', amount: Number(totalSellReturnAmt.toFixed(2)) },
            { metric: 'Sale Due', amount: Number(totalSaleDueAmt.toFixed(2)) },
            { metric: 'Net (Sale - Purchase - Expense)', amount: Number((totalSales - totalSellReturnAmt - totalPurchaseAmt + totalPurchaseReturnAmt - totalExpenses).toFixed(2)) }
        ];

        const groupBy = (rows, key) => { const m = new Map(); for (const x of rows) { const k = x[key]; if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
        const posBySupplier = groupBy(poRows.filter(liveStatus), 'supplier_id');
        const txnsByCustomer = groupBy(txns, 'customer_id');
        const sumOf = (rows, fn) => round2(rows.reduce((sum, x) => sum + fn(x), 0));
        const supplierCustomerReport = [
            ...suppliers.map(s => {
                const sPos = posBySupplier.get(s.id) || [];
                const openingDue = round2(s.opening_due);
                const totalPurchase = sumOf(sPos, p => Number(p.total_amount || 0));
                return {
                    contact: s.name,
                    type: 'Supplier',
                    total_purchase: totalPurchase,
                    total_purchase_return: sumOf(sPos, p => (wholeReturn(p) ? Number(p.total_amount || 0) : Number(p.returned_value || 0))),
                    total_sale: 0,
                    total_sell_return: 0,
                    opening_balance_due: openingDue,
                    due: round2(openingDue + sumOf(sPos, dueOn)),
                    total: totalPurchase
                };
            }),
            ...customers.map(c => {
                const cTx = txnsByCustomer.get(c.id) || [];
                const totalSale = sumOf(cTx.filter(t => !t.is_return), t => Number(t.total_amount || 0));
                const openingDue = round2(c.opening_due);
                return {
                    contact: c.name,
                    type: 'Customer',
                    total_purchase: 0,
                    total_purchase_return: 0,
                    total_sale: totalSale,
                    total_sell_return: sumOf(cTx.filter(t => t.is_return), t => Math.abs(Number(t.total_amount || 0))),
                    opening_balance_due: openingDue,
                    due: round2(openingDue + Number(c.current_balance || 0)),
                    total: totalSale
                };
            })
        ];

        const customerGroupsReport = custGroups.map(g => {
            const groupCusts = customers.filter(c => String(c.customer_type || '').toLowerCase() === String(g.name || '').toLowerCase());
            const ids = new Set(groupCusts.map(c => c.id));
            const salesSum = txns.filter(t => !t.is_return && ids.has(t.customer_id)).reduce((s, t) => s + Number(t.total_amount || 0), 0);
            return { name: g.name, price_group: g.price_group, discount_pct: Number(g.discount_pct || 0), customers: groupCusts.length, total_sales: Number(salesSum.toFixed(2)) };
        });

        const stockReport = products.map(p => ({
            barcode: p.barcode, name: p.name, category: p.category, brand: p.brand,
            stock: Number(p.stock || 0), reorder_level: Number(p.reorder_level || 10),
            cost_price: Number(p.cost_price || 0), price: Number(p.price || 0),
            stock_value: Number((Math.max(0, Number(p.stock || 0)) * Number(p.cost_price || 0)).toFixed(2))
        }));

        const latestPoByBarcode = new Map();
        const productPurchaseReport = poItems.map(it => {
            const qty = Number(it.quantity || 0);
            const unitCost = Number(it.unit_cost || 0);
            const sub = Number(it.line_total || (qty * unitCost));
            const pInfo = prodMap.get(it.product_barcode) || {};
            const rowUnit = toShortUnit(it.unit || it.unit_name || pInfo.selling_unit || 'PC');
            const row = {
                product: it.product_name || it.product_barcode || 'Item',
                sku: it.product_barcode || '',
                supplier: it.supplier_name || 'Supplier',
                reference_no: it.reference_no || ('PO-' + it.po_id),
                date: it.purchase_date || it.created_at,
                quantity: qty,
                unit: rowUnit,
                total_unit_adjusted: Number(adjByBarcode.get(it.product_barcode) || 0),
                unit_purchase_price: Number(unitCost.toFixed(2)),
                subtotal: Number(sub.toFixed(2)),
                // backward-compatible aliases
                po_number: it.reference_no || ('PO-' + it.po_id),
                barcode: it.product_barcode || '',
                name: it.product_name || it.product_barcode || 'Item',
                qty,
                unit_cost: Number(unitCost.toFixed(2)),
                total: Number(sub.toFixed(2))
            };
            if (it.product_barcode && !latestPoByBarcode.has(it.product_barcode)) {
                latestPoByBarcode.set(it.product_barcode, row);
            }
            return row;
        });

        const custMap = new Map(customers.map(c => [c.id, c]));
        const catStockMap = new Map();
        const brandStockMap = new Map();
        for (const p of products) {
            const stk = Math.max(0, Number(p.stock || 0));
            const cat = p.category || 'General';
            const br = p.brand || 'Unbranded';
            catStockMap.set(cat, Number(((catStockMap.get(cat) || 0) + stk).toFixed(3)));
            brandStockMap.set(br, Number(((brandStockMap.get(br) || 0) + stk).toFixed(3)));
        }

        // the purchase a sold item most likely came from: the latest one on or before the day of the sale
        const posByBarcode = groupBy(productPurchaseReport, 'sku');
        const sourceOf = (barcode, soldAt) => (posByBarcode.get(barcode) || []).find(p => new Date(p.date) <= new Date(soldAt)) || null;

        const productSellReport = [];
        const itemsReport = [];
        const dailySalesByProductMap = new Map();
        const psGroupedByDateMap = new Map();
        const psByCatMap = new Map();
        const psByBrandMap = new Map();
        const dsSummaryMap = new Map();
        const dsByDayMap = new Map();
        const dsAllInvoices = new Set();
        let dsTotalQty = 0;
        let dsTotalSales = 0;

        const purchMap = new Map();
        for (const it of poItems) {
            const k = it.product_barcode;
            const prev = purchMap.get(k) || { qty: 0, val: 0 };
            prev.qty += Number(it.quantity || 0);
            prev.val += Number(it.quantity || 0) * Number(it.unit_cost || 0);
            purchMap.set(k, prev);
        }
        for (const tx of txns) {
            if (tx.is_return) continue;
            const day = new Date(tx.created_at).toISOString().slice(0, 10);
            const items = factsOf.get(tx).lines;
            const cust = tx.customer_id ? custMap.get(tx.customer_id) : null;
            const invNo = tx.receipt_number || ('#' + tx.id);

            if (items.length) dsAllInvoices.add(invNo);

            for (const line of items) {
                const it = line.item;
                const qty = line.qty;
                const price = Number(it.price || 0);
                const lineTotal = round2(line.revenue); // after discount, tax included
                const lineDisc = round2(line.listValue - line.revenue);
                const lineTax = round2(line.revenue - line.goods);
                const priceIncTax = qty > 0 ? round2(lineTotal / qty) : round2(price);
                const p = prodMap.get(it.barcode) || {};
                const po = sourceOf(it.barcode, tx.created_at);
                const prodName = it.name || p.name || it.barcode || 'Item';
                const sku = it.barcode || p.barcode || '';
                const category = p.category || 'General';
                const brand = p.brand || 'Unbranded';
                const curStock = Number(p.stock || 0);
                const rawItemUnit = String(it.unit || it.unit_name || it.selling_unit || '').trim();
                const dbProdUnit = String(p.selling_unit || '').trim();
                const chosenUnit = (!rawItemUnit || /^(unit|units|pc|pcs|pc\(s\))$/i.test(rawItemUnit)) && dbProdUnit ? dbProdUnit : (rawItemUnit || dbProdUnit || 'PC');
                const unitLabel = toShortUnit(chosenUnit);
                const custName = tx.customer_name || 'Walk-in Customer';
                const loc = tx.store_location || DEFAULT_BRANCH_NAME;
                const cashier = tx.teller_name || 'Staff';

                dsTotalQty += qty;
                dsTotalSales += lineTotal;

                productSellReport.push({
                    product: prodName,
                    sku,
                    category,
                    brand,
                    current_stock: curStock,
                    customer_name: custName,
                    contact_id: cust ? (cust.account_number || ('CUST-' + cust.id)) : '—',
                    contact_number: (cust && cust.phone) || '—',
                    email: (cust && cust.email) || '—',
                    invoice_no: invNo,
                    date: tx.created_at,
                    day,
                    location: loc,
                    cashier,
                    purchase_ref_no: po ? po.reference_no : '—',
                    supplier_name: po ? po.supplier : '—',
                    quantity: qty,
                    unit: unitLabel,
                    unit_price: Number(price.toFixed(2)),
                    discount: Number(lineDisc.toFixed(2)),
                    tax: lineTax,
                    price_inc_tax: priceIncTax,
                    total: lineTotal,
                    payment_method: tx.payment_method || 'Cash',
                    // backward-compatible aliases
                    receipt: invNo,
                    customer: custName,
                    barcode: sku,
                    name: prodName,
                    qty
                });
                itemsReport.push({
                    product: prodName,
                    sku,
                    description: p.description || category,
                    purchase_date: po ? po.date : '',
                    purchase: po ? po.reference_no : '—',
                    lot_number: it.batch_number || it.lot_number || '—',
                    supplier: po ? po.supplier : '—',
                    purchase_price: round2(line.unitCost),
                    sell_date: tx.created_at,
                    sale: invNo,
                    customer: custName,
                    location: loc,
                    sell_quantity: qty,
                    selling_price: Number(price.toFixed(2)),
                    subtotal: lineTotal
                });

                const dk = `${day}|${sku || prodName}`;
                const dp = dailySalesByProductMap.get(dk) || { day, barcode: sku, name: prodName, qty: 0, sales: 0 };
                dp.qty += qty; dp.sales = Number((dp.sales + lineTotal).toFixed(2));
                dailySalesByProductMap.set(dk, dp);

                // Product Sell -> Grouped (By Date)
                const gd = psGroupedByDateMap.get(dk) || { product: prodName, sku, date: day, current_stock: curStock, total_unit_sold: 0, total: 0, unit: unitLabel, unit_breakdown: {} };
                gd.total_unit_sold = Number((gd.total_unit_sold + qty).toFixed(3));
                gd.total = Number((gd.total + lineTotal).toFixed(2));
                gd.unit_breakdown[unitLabel] = Number(((gd.unit_breakdown[unitLabel] || 0) + qty).toFixed(3));
                psGroupedByDateMap.set(dk, gd);

                // Product Sell -> By Category
                const pc = psByCatMap.get(category) || { category, current_stock: catStockMap.get(category) || 0, total_unit_sold: 0, total: 0, unit_breakdown: {} };
                pc.total_unit_sold = Number((pc.total_unit_sold + qty).toFixed(3));
                pc.total = Number((pc.total + lineTotal).toFixed(2));
                pc.unit_breakdown[unitLabel] = Number(((pc.unit_breakdown[unitLabel] || 0) + qty).toFixed(3));
                psByCatMap.set(category, pc);

                // Product Sell -> By Brand
                const pb = psByBrandMap.get(brand) || { brand, current_stock: brandStockMap.get(brand) || 0, total_unit_sold: 0, total: 0, unit_breakdown: {} };
                pb.total_unit_sold = Number((pb.total_unit_sold + qty).toFixed(3));
                pb.total = Number((pb.total + lineTotal).toFixed(2));
                pb.unit_breakdown[unitLabel] = Number(((pb.unit_breakdown[unitLabel] || 0) + qty).toFixed(3));
                psByBrandMap.set(brand, pb);

                // Daily Sales by Product -> Summary
                const sk = sku || prodName;
                const ds = dsSummaryMap.get(sk) || { product: prodName, sku, category, qty_sold: 0, sales_value: 0, invoicesSet: new Set() };
                ds.qty_sold = Number((ds.qty_sold + qty).toFixed(3));
                ds.sales_value = Number((ds.sales_value + lineTotal).toFixed(2));
                ds.invoicesSet.add(invNo);
                dsSummaryMap.set(sk, ds);

                // Daily Sales by Product -> By day
                const dd = dsByDayMap.get(dk) || { date: day, product: prodName, sku, category, qty_sold: 0, sales_value: 0, invoicesSet: new Set() };
                dd.qty_sold = Number((dd.qty_sold + qty).toFixed(3));
                dd.sales_value = Number((dd.sales_value + lineTotal).toFixed(2));
                dd.invoicesSet.add(invNo);
                dsByDayMap.set(dk, dd);
            }
        }

        const productSellGroupedByDate = Array.from(psGroupedByDateMap.values()).sort((a, b) => b.date.localeCompare(a.date));
        const productSellByCategory = Array.from(psByCatMap.values()).sort((a, b) => b.total - a.total);
        const productSellByBrand = Array.from(psByBrandMap.values()).sort((a, b) => b.total - a.total);
        const dailySalesProductSummary = Array.from(dsSummaryMap.values()).map(r => ({
            product: r.product,
            sku: r.sku,
            category: r.category,
            qty_sold: r.qty_sold,
            sales_value: r.sales_value,
            avg_price: r.qty_sold > 0 ? Number((r.sales_value / r.qty_sold).toFixed(2)) : 0,
            invoices: r.invoicesSet.size
        })).sort((a, b) => b.sales_value - a.sales_value);
        const dailySalesProductByDay = Array.from(dsByDayMap.values()).map(r => ({
            date: r.date,
            product: r.product,
            sku: r.sku,
            category: r.category,
            qty_sold: r.qty_sold,
            sales_value: r.sales_value,
            avg_price: r.qty_sold > 0 ? Number((r.sales_value / r.qty_sold).toFixed(2)) : 0,
            invoices: r.invoicesSet.size
        })).sort((a, b) => b.date.localeCompare(a.date));
        const dailySalesProductKpis = {
            quantity_sold: Number(dsTotalQty.toFixed(2)),
            sales_value: Number(dsTotalSales.toFixed(2)),
            invoices: dsAllInvoices.size
        };

        // Quantity totals per selling unit (Pc(s), BX, LT ...) for the Purchase & Sale KPI tiles
        const unitTotalsOf = (map) => {
            const byUnit = new Map();
            for (const [k, v] of map.entries()) {
                const p = prodMap.get(k);
                const u = (p && p.selling_unit) || 'Pc(s)';
                byUnit.set(u, (byUnit.get(u) || 0) + Number(v.qty || 0));
            }
            return [...byUnit.entries()].filter(([, q]) => q).sort((a, b) => b[1] - a[1]).map(([unit, qty]) => ({ unit, qty: Number(qty.toFixed(2)) }));
        };
        const purchaseSaleUnits = { purchased: unitTotalsOf(purchMap), sold: unitTotalsOf(itemPerfMap) };

        const purchaseSaleProduct = products.map(p => {
            const pInfo = purchMap.get(p.barcode) || { qty: 0, val: 0 };
            const sInfo = itemPerfMap.get(p.barcode) || { qty: 0, revenue: 0, cost: 0, profit: 0 };
            const po = latestPoByBarcode.get(p.barcode) || null;
            return {
                name: p.name,
                barcode: p.barcode,
                category: p.category || 'General',
                brand: p.brand || 'Unbranded',
                unit: p.selling_unit || 'Pc(s)',
                supplier: po ? po.supplier : '—',
                purchased_qty: pInfo.qty,
                purchased_value: Number(pInfo.val.toFixed(2)),
                sold_qty: sInfo.qty,
                sold_value: Number(sInfo.revenue.toFixed(2)),
                net_margin: round2(sInfo.profit || 0)
            };
        }).filter(r => r.purchased_qty > 0 || r.sold_qty > 0);

        const poById = new Map(poRows.map(po => [po.id, po]));
        const paidPoIdsFromSp = new Set();
        const purchasePaymentReport = [
            ...supplierPays.map(sp => {
                if (sp.purchase_order_id) paidPoIdsFromSp.add(sp.purchase_order_id);
                const po = poById.get(sp.purchase_order_id);
                const poRef = po ? ((po.reference_no && String(po.reference_no).trim()) || ('PO-' + po.id)) : (sp.purchase_order_id ? ('PO-' + sp.purchase_order_id) : '—');
                return {
                    id: sp.id,
                    reference_no: (sp.reference && String(sp.reference).trim()) || ('PP-' + sp.id),
                    paid_on: sp.created_at,
                    amount: Number(sp.amount || 0),
                    supplier: sp.supplier_name || (po && po.supplier_name) || 'Supplier',
                    payment_method: sp.payment_method || 'Cash',
                    purchase: poRef,
                    notes: sp.notes || '',
                    // backward-compatible aliases
                    created_at: sp.created_at,
                    purchase_order_id: poRef,
                    supplier_name: sp.supplier_name || (po && po.supplier_name) || 'Supplier',
                    reference: (sp.reference && String(sp.reference).trim()) || ('PP-' + sp.id)
                };
            }),
            ...poRows
                .filter(po => Number(po.paid_amount || 0) > 0 && !paidPoIdsFromSp.has(po.id))
                .map(po => {
                    const poRef = (po.reference_no && String(po.reference_no).trim()) || ('PO-' + po.id);
                    return {
                        id: 'po-' + po.id,
                        reference_no: 'PP-' + po.id,
                        paid_on: po.paid_on || po.purchase_date || po.created_at,
                        amount: Number(po.paid_amount || 0),
                        supplier: po.supplier_name || 'Supplier',
                        payment_method: po.payment_method || 'Cash',
                        purchase: poRef,
                        notes: po.payment_note || '',
                        created_at: po.paid_on || po.purchase_date || po.created_at,
                        purchase_order_id: poRef,
                        supplier_name: po.supplier_name || 'Supplier',
                        reference: 'PP-' + po.id
                    };
                })
        ];

        const nowDate = Date.now();
        const sellPaymentReport = txns.filter(t => !t.is_return).map(t => {
            const cust = t.customer_id ? custMap.get(t.customer_id) : null;
            const ageDays = Math.max(0, Math.floor((nowDate - new Date(t.created_at).getTime()) / 86400000));
            const invNo = t.receipt_number || ('#' + t.id);
            const owed = owedOf.get(t.id) || 0;
            const paidAmt = Math.max(0, Number(t.total_amount || 0) - owed);
            return {
                id: t.id,
                reference_no: 'SP-' + t.id,
                paid_on: t.created_at,
                amount: Number(paidAmt.toFixed(2)),
                age: ageDays === 0 ? 'Today' : `${ageDays} day${ageDays === 1 ? '' : 's'}`,
                customer: t.customer_name || 'Walk-in Customer',
                contact_id: cust ? (cust.account_number || ('CUST-' + cust.id)) : '—',
                customer_group: (cust && cust.customer_type) || 'Walk-in',
                payment_method: t.payment_method || 'Cash',
                sell: invNo,
                user: t.teller_name || 'Staff',
                balance_due: round2(owed),
                // backward-compatible aliases
                date: new Date(t.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }),
                receipt: invNo,
                method: t.payment_method || 'Cash',
                paid_amount: Number(paidAmt.toFixed(2))
            };
        });

        const paymentByAge = txns.filter(t => !t.is_return && (owedOf.get(t.id) || 0) > 0.004).map(t => {
            const ageDays = Math.floor((nowDate - new Date(t.created_at).getTime()) / 86400000);
            const due = round2(owedOf.get(t.id));
            return {
                customer: t.customer_name || 'Walk-in',
                receipt: t.receipt_number || ('#' + t.id),
                total_due: due,
                days_0_30: ageDays <= 30 ? due : 0,
                days_31_60: ageDays > 30 && ageDays <= 60 ? due : 0,
                days_61_90: ageDays > 60 && ageDays <= 90 ? due : 0,
                days_90_plus: ageDays > 90 ? due : 0
            };
        });

        res.json({
            warnings: warnings(),
            salesByCategory: Array.from(catMap.values()).sort((a, b) => b.revenue - a.revenue),
            dailySummary: Array.from(dailyMap.values()).map(d => ({ ...d, avg_sale: d.receipts ? Number((d.sales / d.receipts).toFixed(2)) : 0 })),
            salesByTeller: Array.from(tellerMap.values()),
            salesByPaymentMethod: Array.from(methodDailyMap.values()),
            hourlySales: Array.from(hourlyMap.values()).sort((a, b) => a.hour.localeCompare(b.hour)),
            quotations: { stats: quoteStats, rows: quotes },
            deliveries,
            fastMovers: [...profitByItem].sort((a, b) => b.qty - a.qty).slice(0, 50),
            slowMovers,
            slowMoverCapital,
            profitAndLoss: {
                sales: fig.charged,
                returns: fig.refunded,
                tax: fig.tax,
                delivery: fig.delivery,
                discount: fig.discount,
                net_sales: fig.net_sales,
                cost_of_goods: fig.cogs,
                gross_profit: fig.gross_profit,
                other_income: fig.other_income,
                expenses: fig.expenses,
                payroll: fig.payroll,
                other_costs: round2(fig.running_costs - fig.expenses - fig.payroll),
                running_costs: fig.running_costs,
                net_profit: fig.net_profit,
                items_without_cost: fig.items_without_cost
            },
            profitByItem,
            purchasesBySupplier: suppliers,
            taxReport,
            stockAdjustments: enrichedAdjustments,
            stockAdjustmentSummary,
            stockVariance: enrichedAdjustments,
            zReport: dailyCloses,
            purchaseSaleSummary,
            purchaseSaleUnits,
            supplierCustomerReport,
            customerGroupsReport,
            stockReport,
            itemsReport,
            productPurchaseReport,
            productSellReport,
            productSellGroupedByDate,
            productSellByCategory,
            productSellByBrand,
            dailySalesByProduct: Array.from(dailySalesByProductMap.values()),
            dailySalesProductSummary,
            dailySalesProductByDay,
            dailySalesProductKpis,
            purchaseSaleProduct,
            purchasePaymentReport,
            sellPaymentReport,
            paymentByAge,
            expenseReport: expenses,
            activityLogReport: activityLogs,
            deletedTransactions: deletedTxns,
            branches: locations.map(l => l.name).filter(Boolean),
            categories: Array.from(new Set(products.map(p => p.category || 'General'))).sort(),
            brands: Array.from(new Set(products.map(p => p.brand || 'Unbranded'))).sort(),
            supplierNames: suppliers.map(s => s.name).filter(Boolean).sort(),
            customerCount: customers.length
        });
    } catch (err) {
        console.error('GET /api/reports/all error:', err);
        res.status(500).json({ message: 'Failed to load reports' });
    }
});

router.get('/api/reports/today-profit', authenticateToken, async (req, res) => {
    if (!MANAGER_ROLES.includes((req.user.role || '').toLowerCase())) {
        return res.status(403).json({ message: 'Manager or CEO access required' });
    }
    try {
        const tenantId = req.user.tenant_id || 1;
        const today = ghanaToday();
        const statement = await profitStatement({ tenantId, branch: (await resolveScopedBranch(pool, req.user, req.query.branch)) || '', from: today, to: today });
        res.json({ warnings: warnings(), date: today, ...statement });
    } catch (err) {
        console.error('GET /api/reports/today-profit error:', err);
        res.status(500).json({ message: 'Failed to calculate today profit' });
    }
});

// Full Profit / Loss Statement + 9 Profit Breakdown Tabs (products, categories, brands, locations, invoice, date, customer, day, staff)
router.get('/api/reports/profit-loss', authenticateToken, async (req, res) => {
    if (!MANAGER_ROLES.includes((req.user.role || '').toLowerCase())) {
        return res.status(403).json({ message: 'Manager or CEO access required' });
    }
    try {
        const { DEFAULT_BRANCH_NAME, resolveScopedBranch } = require('../services/branches');
        const tenantId = req.user.tenant_id || 1;
        const today = (() => {
            try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
            catch (_) { return new Date().toISOString().slice(0, 10); }
        })();
        const from = (req.query.from && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from)) ? req.query.from : (today.slice(0, 8) + '01');
        const to = (req.query.to && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to)) ? req.query.to : today;
        const branch = (await resolveScopedBranch(pool, req.user, req.query.branch)) || '';
        const scope = { tenantId, branch, from, to };
        const txParams = [];
        const [summary, products, txns] = await Promise.all([
            profitStatement(scope),
            safeQuery(`SELECT barcode, name, COALESCE(brand,'Unbranded') AS brand, COALESCE(category,'General') AS category, COALESCE(cost_price,0) AS cost_price, deleted_at
                       FROM products WHERE COALESCE(tenant_id, 1) = $1`, [tenantId]),
            safeQuery(`SELECT t.id, t.receipt_number, t.created_at, t.store_location, t.customer_name, t.original_transaction_id,
                              t.total_amount, t.discount_amount, t.tax_breakdown, t.is_return, t.items, t.delivery_info,
                              COALESCE(u.name, u.username, 'Staff') AS staff_name
                       FROM transactions t LEFT JOIN users u ON u.id = t.user_id
                       WHERE ${figures.saleWhere(txParams, scope)} AND LOWER(COALESCE(t.status, '')) IN (${figures.SALE_STATUS_SQL})`, txParams)
        ]);
        await figures.addReturnTax(safeQuery, txns);
        const prodMap = figures.productMap(products);

        const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const byProduct = new Map();
        const byCategory = new Map();
        const byBrand = new Map();
        const byLocation = new Map();
        const byInvoice = new Map();
        const byDate = new Map();
        const byCustomer = new Map();
        const byDay = new Map(DAY_NAMES.map(d => [d, 0]));
        const byStaff = new Map();
        const addMap = (m, k, v) => m.set(k, (m.get(k) || 0) + v);

        // Every tab adds up to the gross profit above: returns take back their own profit
        for (const tx of txns) {
            const facts = figures.saleFacts(tx, prodMap);
            let unlisted = facts.goods;
            for (const line of facts.lines) {
                unlisted -= line.goods;
                addMap(byProduct, line.item.name || line.product.name || line.item.barcode || 'Item', line.profit);
                addMap(byCategory, line.product.category || 'General', line.profit);
                addMap(byBrand, line.product.brand || 'Unbranded', line.profit);
            }
            if (Math.abs(unlisted) > 0.004) for (const m of [byProduct, byCategory, byBrand]) addMap(m, 'Sale amount not on any item', unlisted);
            const dt = new Date(tx.created_at);
            addMap(byLocation, tx.store_location || DEFAULT_BRANCH_NAME, facts.profit);
            addMap(byInvoice, tx.receipt_number || `#${tx.id}`, facts.profit);
            addMap(byDate, dt.toISOString().slice(0, 10), facts.profit);
            addMap(byCustomer, tx.customer_name || 'Walk-in Customer', facts.profit);
            addMap(byDay, DAY_NAMES[dt.getDay()], facts.profit);
            addMap(byStaff, tx.staff_name || 'Staff', facts.profit);
        }

        const toSortedList = (m, keepOrder = false) => {
            const arr = Array.from(m.entries()).map(([label, profit]) => ({ label, profit: Number(profit.toFixed(2)) }));
            return keepOrder ? arr : arr.sort((a, b) => b.profit - a.profit);
        };

        res.json({
            warnings: warnings(),
            period: { from, to, branch: branch || 'All Branches' },
            summary,
            breakdowns: {
                products: toSortedList(byProduct),
                categories: toSortedList(byCategory),
                brands: toSortedList(byBrand),
                locations: toSortedList(byLocation),
                invoice: toSortedList(byInvoice),
                date: toSortedList(byDate).sort((a, b) => b.label.localeCompare(a.label)),
                customer: toSortedList(byCustomer),
                day: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map(d => ({ label: d, profit: Number((byDay.get(d) || 0).toFixed(2)) })),
                staff: toSortedList(byStaff)
            }
        });
    } catch (err) {
        console.error('GET /api/reports/profit-loss error:', err);
        res.status(500).json({ message: 'Failed to generate Profit / Loss report' });
    }
});

// Detailed Tax Report (4 tabs: Input Tax Purchase, Output Tax Sales, Expense Tax, Output Tax Project/Proforma Invoice)
router.get('/api/reports/tax-detailed', authenticateToken, async (req, res) => {
    if (!MANAGER_ROLES.includes((req.user.role || '').toLowerCase())) {
        return res.status(403).json({ message: 'Manager or CEO access required' });
    }
    try {
        const tenantId = req.user.tenant_id || 1;
        const today = (() => {
            try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
            catch (_) { return new Date().toISOString().slice(0, 10); }
        })();
        const from = (req.query.from && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from)) ? req.query.from : (today.slice(0, 8) + '01');
        const to = (req.query.to && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to)) ? req.query.to : today;
        const branch = (await resolveScopedBranch(pool, req.user, req.query.branch)) || '';
        const fromTs = `${from} 00:00:00`;
        const toTs = `${to} 23:59:59.999`;

        const [poRows, saleRows, expRows, projRows] = await Promise.all([
            safeQuery(`
                SELECT po.id, COALESCE(po.purchase_date, po.created_at) AS date,
                       COALESCE(NULLIF(po.reference_no, ''), 'PO-' || po.id) AS reference_no,
                       COALESCE(s.name, 'Supplier') AS supplier,
                       '' AS tax_number,
                       COALESCE(po.total_amount, 0) AS total_amount,
                       COALESCE(NULLIF(po.payment_method, ''), '—') AS payment_method,
                       COALESCE(po.discount_amount, 0) AS discount,
                       COALESCE(po.tax_amount, 0) AS vat,
                       COALESCE(b.name, '') AS branch_name
                FROM purchase_orders po
                LEFT JOIN suppliers s ON s.id = po.supplier_id
                LEFT JOIN branches b ON b.id = po.branch_id
                WHERE COALESCE(po.tenant_id, 1) = $1
                  AND COALESCE(po.purchase_date, po.created_at) >= $2
                  AND COALESCE(po.purchase_date, po.created_at) <= $3
                  AND LOWER(COALESCE(po.status, '')) NOT IN ('cancelled', 'returned', 'return')
                ORDER BY COALESCE(po.purchase_date, po.created_at) DESC
            `, [tenantId, fromTs, toTs]),
            safeQuery(`
                SELECT t.id, t.created_at AS date,
                       COALESCE(NULLIF(t.receipt_number, ''), '#' || t.id) AS invoice_no,
                       COALESCE(NULLIF(t.customer_name, ''), 'Walk-in Customer') AS customer,
                       '' AS tax_number,
                       COALESCE(t.total_amount, 0) AS total_amount,
                       COALESCE(NULLIF(t.payment_method, ''), 'Cash') AS payment_method,
                       COALESCE(t.discount_amount, 0) AS discount,
                       t.tax_breakdown, t.is_return, t.original_transaction_id,
                       COALESCE(t.store_location, '') AS branch_name
                FROM transactions t
                WHERE COALESCE(t.tenant_id, 1) = $1
                  AND t.created_at >= $2 AND t.created_at <= $3
                  AND LOWER(COALESCE(t.status, '')) IN (${figures.SALE_STATUS_SQL})
                ORDER BY t.created_at DESC
            `, [tenantId, fromTs, toTs]),
            safeQuery(`
                SELECT e.id, COALESCE(e.expense_date::timestamptz, e.created_at) AS date,
                       COALESCE(NULLIF(e.reference_no, ''), 'EXP-' || e.id) AS reference_no,
                       '' AS tax_number,
                       COALESCE(e.amount, 0) AS total_amount,
                       COALESCE(NULLIF(e.payment_method, ''), '—') AS payment_method,
                       COALESCE(e.tax_amount, 0) AS vat,
                       COALESCE(e.store_location, '') AS branch_name
                FROM expenses e
                WHERE COALESCE(e.tenant_id, 1) = $1
                  AND COALESCE(e.expense_date::timestamptz, e.created_at) >= $2
                  AND COALESCE(e.expense_date::timestamptz, e.created_at) <= $3
                ORDER BY COALESCE(e.expense_date::timestamptz, e.created_at) DESC
            `, [tenantId, fromTs, toTs]),
            safeQuery(`
                SELECT pi.id, COALESCE(pi.issue_date, pi.created_at) AS date,
                       COALESCE(NULLIF(pi.invoice_number, ''), 'PRO-' || pi.id) AS invoice_no,
                       COALESCE(NULLIF(pi.client_name, ''), 'Client') AS customer,
                       COALESCE(pi.company_snapshot->>'tin_number', '') AS tax_number,
                       COALESCE(pi.total_amount, 0) AS total_amount,
                       COALESCE(pi.discount_amount, 0) AS discount,
                       COALESCE(pi.tax_amount, 0) AS vat
                FROM proforma_invoices pi
                WHERE COALESCE(pi.tenant_id, 1) = $1
                  AND COALESCE(pi.issue_date, pi.created_at) >= $2
                  AND COALESCE(pi.issue_date, pi.created_at) <= $3
                ORDER BY COALESCE(pi.issue_date, pi.created_at) DESC
            `, [tenantId, fromTs, toTs])
        ]);

        await figures.addReturnTax(safeQuery, saleRows); // a return gives back the tax its sale carried
        const matchBranch = (r) => !branch || !r.branch_name || r.branch_name.toLowerCase() === branch.toLowerCase();

        const inputTax = poRows.filter(matchBranch).map(r => ({
            date: r.date,
            reference_no: r.reference_no,
            supplier: r.supplier,
            tax_number: r.tax_number || '',
            total_amount: Number(r.total_amount || 0),
            payment_method: r.payment_method || '—',
            discount: Number(r.discount || 0),
            vat: Number(r.vat || 0)
        }));

        const outputTax = saleRows.filter(matchBranch).map(r => ({
            date: r.date,
            invoice_no: r.invoice_no,
            customer: r.customer,
            tax_number: r.tax_number || '',
            total_amount: Number(r.total_amount || 0),
            payment_method: r.payment_method || 'Cash',
            discount: Number(r.discount || 0),
            vat: round2(r.is_return ? Number(r.total_amount || 0) * (r.orig_tax_share || 0) : figures.taxOf(r.tax_breakdown))
        }));

        const expenseTax = expRows.filter(matchBranch).map(r => ({
            date: r.date,
            reference_no: r.reference_no,
            tax_number: r.tax_number || '',
            total_amount: Number(r.total_amount || 0),
            payment_method: r.payment_method || '—',
            vat: Number(r.vat || 0)
        }));

        const projectTax = projRows.map(r => ({
            date: r.date,
            invoice_no: r.invoice_no,
            customer: r.customer,
            tax_number: r.tax_number || '',
            total_amount: Number(r.total_amount || 0),
            discount: Number(r.discount || 0),
            vat: Number(r.vat || 0)
        }));

        const sumVat = (arr) => Number(arr.reduce((s, r) => s + Number(r.vat || 0), 0).toFixed(2));
        const inputVat = sumVat(inputTax);
        const outputVat = sumVat(outputTax);
        const expenseVat = sumVat(expenseTax);
        const projectVat = sumVat(projectTax);

        res.json({
            warnings: warnings(),
            period: { from, to, branch: branch || 'All Branches' },
            summary: {
                input_tax: inputVat,
                output_tax: outputVat,
                expense_tax: expenseVat,
                project_tax: projectVat,
                overall_tax: Number(((outputVat + projectVat) - (inputVat + expenseVat)).toFixed(2))
            },
            inputTax,
            outputTax,
            expenseTax,
            projectTax
        });
    } catch (err) {
        console.error('GET /api/reports/tax-detailed error:', err);
        res.status(500).json({ message: 'Failed to generate Tax Report' });
    }
});

router.get('/api/notifications/feed', authenticateToken, async (req, res) => {
    const normRole = (req.user.role || '').toLowerCase().replace(/[\s-]+/g, '_');
    if (!MANAGER_ROLES.includes(normRole)) {
        return res.status(403).json({ message: 'Manager or CEO access required' });
    }
    try {
        const tenantId = req.user.tenant_id || 1;
        const today = new Date().toISOString().slice(0, 10);
        const fromTs = `${today} 00:00:00`;
        const toTs = `${today} 23:59:59.999`;

        const [priceChanges, todayFigures, clientsOwing, lowStock, activities] = await Promise.all([
            safeQuery(`SELECT product_name, old_price, new_price, change_reason, changed_by_name, created_at
                       FROM price_history WHERE COALESCE(tenant_id, 1) = $1 ORDER BY created_at DESC LIMIT 8`, [tenantId]),
            figures.profitSummary(safeQuery, { tenantId, branch: '', from: today, to: today }),
            safeQuery(`SELECT name, current_balance FROM customers
                       WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL AND COALESCE(current_balance, 0) > 0 ORDER BY current_balance DESC LIMIT 5`, [tenantId]),
            safeQuery(`SELECT name, stock, reorder_level FROM products
                       WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL AND COALESCE(stock, 0) <= COALESCE(reorder_level, 10) ORDER BY stock ASC LIMIT 5`, [tenantId]),
            safeQuery(`SELECT a.action, a.details, a.created_at, COALESCE(u.name, u.username, 'Staff') AS user_name
                       FROM activity_logs a LEFT JOIN users u ON u.id = a.user_id
                       WHERE COALESCE(a.tenant_id, 1) = $1 ORDER BY a.created_at DESC LIMIT 8`, [tenantId])
        ]);

        const formatPlainDetails = (raw) => {
            if (!raw) return '';
            let obj = raw;
            if (typeof obj === 'string') {
                try { obj = JSON.parse(obj); } catch (_) {
                    return obj.replace(/[{}[\]()"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
                }
            }
            if (typeof obj === 'object' && obj !== null) {
                return Object.entries(obj)
                    .filter(([, v]) => v !== null && v !== undefined && v !== '')
                    .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${typeof v === 'object' ? JSON.stringify(v).replace(/[{}[\]()"]/g, '') : v}`)
                    .join(', ')
                    .replace(/[{}[\]()"]/g, '')
                    .slice(0, 90);
            }
            return String(obj).replace(/[{}[\]()"]/g, '').trim().slice(0, 90);
        };
        const formatActionTitle = (action) => String(action || 'Event')
            .toLowerCase()
            .replace(/_/g, ' ')
            .replace(/\b\w/g, c => c.toUpperCase());

        const items = [];

        const todayStartTs = new Date(`${today}T00:00:00Z`).getTime();

        // 1. Today's Profit / Loss summary alert
        const netToday = todayFigures.net_profit;
        items.push({
            category: netToday >= 0 ? 'Profit Made' : 'Profit Loss',
            tone: netToday >= 0 ? 'success' : 'danger',
            title: netToday >= 0 ? `Today's Net Profit: GH₵ ${netToday.toFixed(2)}` : `Today's Net Loss: -GH₵ ${Math.abs(netToday).toFixed(2)}`,
            detail: `Sales: GH₵ ${todayFigures.net_sales.toFixed(2)} · Cost of goods: GH₵ ${todayFigures.cogs.toFixed(2)} · Costs: GH₵ ${todayFigures.running_costs.toFixed(2)}`,
            link: '/reports?tab=detailed&report=pnl',
            time: 'Today',
            ts: todayStartTs
        });

        // 2. Price reductions & price adjustments
        for (const p of priceChanges) {
            const oldP = Number(p.old_price || 0);
            const newP = Number(p.new_price || 0);
            const isReduced = newP < oldP;
            items.push({
                category: isReduced ? 'Price Reduced' : 'Price Adjusted',
                tone: isReduced ? 'warning' : 'info',
                title: `${p.product_name || 'Product'}: GH₵ ${oldP.toFixed(2)} → GH₵ ${newP.toFixed(2)}`,
                detail: `${p.change_reason || 'Price update'} by ${p.changed_by_name || 'Manager'}`.replace(/[{}[\]()]/g, ''),
                link: '/catalog-ops',
                time: p.created_at ? new Date(p.created_at).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '',
                ts: p.created_at ? new Date(p.created_at).getTime() : 0
            });
        }

        // 3. Clients owing
        for (const c of clientsOwing) {
            items.push({
                category: 'Client Balance',
                tone: 'warning',
                title: `${c.name} owes GH₵ ${Number(c.current_balance || 0).toFixed(2)}`,
                detail: 'Outstanding credit balance',
                link: '/credit-customers',
                time: 'Active',
                ts: todayStartTs - 60000
            });
        }

        // 4. Low / Negative stock
        for (const s of lowStock) {
            const stk = Number(s.stock || 0);
            items.push({
                category: stk <= 0 ? 'Out / Negative Stock' : 'Low Stock',
                tone: 'danger',
                title: `${s.name}: ${stk} left`,
                detail: `Reorder level: ${Math.round(Number(s.reorder_level ?? 10))}`,
                link: stk < 0 ? '/negative-stock' : '/inventory?tab=stock&lowStock=true',
                time: 'Stock Alert',
                ts: todayStartTs - 30000
            });
        }

        // 5. Recent activity logs
        for (const a of activities) {
            const plain = formatPlainDetails(a.details);
            items.push({
                category: 'Activity',
                tone: 'neutral',
                title: `${formatActionTitle(a.action)} by ${a.user_name}`,
                detail: plain,
                link: '/reports?tab=detailed&report=activity_log',
                time: a.created_at ? new Date(a.created_at).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '',
                ts: a.created_at ? new Date(a.created_at).getTime() : 0
            });
        }

        items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        res.json({ count: items.length, items: items.slice(0, 25) });
    } catch (err) {
        console.error('GET /api/notifications/feed error:', err);
        res.status(500).json({ message: 'Failed to load notifications' });
    }
});

router.post('/api/reports/deleted-transactions/:id/restore', authenticateToken, async (req, res) => {
    if (!MANAGER_ROLES.includes((req.user.role || '').toLowerCase())) {
        return res.status(403).json({ message: 'Manager or CEO access required' });
    }
    const tenantId = req.user.tenant_id || 1;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const found = await client.query(
            `SELECT * FROM transactions WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND LOWER(COALESCE(status,'')) IN ('deleted','voided','cancelled') FOR UPDATE`,
            [req.params.id, tenantId]
        );
        if (!found.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Deleted transaction not found' });
        }
        const txn = found.rows[0];
        // Deleting the sale put its goods back on the shelf and took its unpaid balance off the customer: undo both
        if (!txn.is_return) {
            const br = await client.query('SELECT id FROM branches WHERE (LOWER(name) = LOWER($1) OR LOWER(location) = LOWER($1)) AND COALESCE(tenant_id, 1) = $2 LIMIT 1', [txn.store_location || '', tenantId]);
            for (const it of figures.parseJson(txn.items, []) || []) {
                const qty = toQty(Number(it.qty || 0) * (Number(it.unit_factor || 1) || 1));
                if (!it.barcode || !(qty > 0)) continue;
                const p = (await client.query('SELECT id, name, stock, stock_levels FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE', [it.barcode, tenantId])).rows[0];
                if (!p) continue;
                const levels = p.stock_levels && typeof p.stock_levels === 'object' ? p.stock_levels : {};
                const key = await resolveStockKey(client, { tenantId, branchId: br.rows[0] ? br.rows[0].id : null, barcode: it.barcode, fallbackName: txn.store_location });
                const have = Object.prototype.hasOwnProperty.call(levels, key) ? toQty(levels[key]) : toQty(p.stock);
                if (have < qty) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ message: `Cannot restore: the sale needs ${qty} of ${p.name} but only ${have} is in stock.` });
                }
                await client.query(
                    `UPDATE products SET stock = COALESCE(stock, 0) - $1::numeric,
                            stock_levels = jsonb_set(COALESCE(stock_levels, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::numeric)) WHERE id = $4`,
                    [qty, key, toQty(have - qty), p.id]
                );
            }
            if (txn.customer_id && Number(txn.balance_due || 0) > 0) {
                await client.query('UPDATE customers SET current_balance = COALESCE(current_balance, 0) + $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3', [txn.balance_due, txn.customer_id, tenantId]);
            }
        }
        const upd = await client.query(
            `UPDATE transactions SET status = CASE WHEN COALESCE(balance_due, 0) > 0.009 THEN 'part-paid' ELSE 'completed' END
             WHERE id = $1 RETURNING id, receipt_number, customer_name, total_amount`, [txn.id]);
        await client.query('COMMIT');
        const { logActivity } = require('../services/audit');
        await logActivity(req, 'RESTORE_TRANSACTION', {
            transaction_id: upd.rows[0].id,
            receipt_number: upd.rows[0].receipt_number,
            customer_name: upd.rows[0].customer_name || 'Walk-in',
            total: Number(upd.rows[0].total_amount || 0)
        });
        res.json({ success: true, transaction: upd.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        console.error('POST /api/reports/deleted-transactions/:id/restore error:', err);
        res.status(500).json({ message: 'Failed to restore transaction' });
    } finally {
        client.release();
    }
});

router.get('/api/reports/sales-representative', authenticateToken, async (req, res) => {
    if (!MANAGER_ROLES.includes((req.user.role || '').toLowerCase())) {
        return res.status(403).json({ message: 'Manager or CEO access required' });
    }
    const tenantId = req.user.tenant_id || 1;
    const today = new Date().toISOString().slice(0, 10);
    const from = req.query.from || (today.slice(0, 8) + '01');
    const to = req.query.to || today;
    const branch = (await resolveScopedBranch(pool, req.user, req.query.branch)) || '';
    const userId = req.query.user_id && req.query.user_id !== 'all' ? Number(req.query.user_id) : null;
    const fromTs = `${from} 00:00:00`;
    const toTs = `${to} 23:59:59.999`;

    try {
        const txParams = [tenantId, fromTs, toTs];
        let txWhere = `COALESCE(t.tenant_id, 1) = $1 AND t.created_at >= $2 AND t.created_at <= $3 AND LOWER(COALESCE(t.status,'')) IN (${figures.SALE_STATUS_SQL})`;
        if (branch) { txParams.push(branch); txWhere += ` AND LOWER(COALESCE(t.store_location,'')) = LOWER($${txParams.length})`; }
        if (userId) { txParams.push(userId); txWhere += ` AND t.user_id = $${txParams.length}`; }

        const expParams = [tenantId, fromTs, toTs];
        let expWhere = `COALESCE(e.tenant_id, 1) = $1 AND COALESCE(e.expense_date::timestamptz, e.created_at) >= $2 AND COALESCE(e.expense_date::timestamptz, e.created_at) <= $3`;
        if (branch) { expParams.push(branch); expWhere += ` AND LOWER(COALESCE(e.store_location,'')) = LOWER($${expParams.length})`; }
        if (userId) { expParams.push(userId); expWhere += ` AND e.created_by = $${expParams.length}`; }

        const [usersRes, brRes, txRes, expRes, sumRes, expSumRes] = await Promise.all([
            pool.query(`SELECT id, COALESCE(name, username, email) AS name, role FROM users WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL ORDER BY name ASC`, [tenantId]).catch(() => ({ rows: [] })),
            pool.query(`SELECT name FROM branches WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL ORDER BY name ASC`, [tenantId]).catch(() => ({ rows: [] })),
            pool.query(`SELECT t.id, t.created_at, t.receipt_number, COALESCE(t.customer_name, 'Walk-in') AS customer_name,
                               COALESCE(t.store_location, '') AS location, t.total_amount, o.owed,
                               t.status, t.is_return, t.user_id, COALESCE(u.name, u.username, 'Staff') AS user_name
                        FROM transactions t
                        LEFT JOIN users u ON u.id = t.user_id
                        LEFT JOIN (${figures.OWED_SQL}) o ON o.id = t.id
                        WHERE ${txWhere}
                        ORDER BY t.created_at DESC LIMIT 500`, txParams).catch(() => ({ rows: [] })),
            pool.query(`SELECT e.id, COALESCE(e.expense_date::timestamptz, e.created_at) AS date,
                               COALESCE(e.reference_no, '') AS reference_no, COALESCE(e.category, '') AS category,
                               COALESCE(e.store_location, '') AS location, e.amount, COALESCE(e.description, '') AS description,
                               COALESCE(u.name, u.username, 'Staff') AS expense_for
                        FROM expenses e
                        LEFT JOIN users u ON u.id = e.created_by
                        WHERE ${expWhere}
                        ORDER BY date DESC LIMIT 500`, expParams).catch(() => ({ rows: [] })),
            // The totals cover every sale and expense of the period; the lists show the latest 500
            pool.query(`SELECT COALESCE(SUM(t.total_amount) FILTER (WHERE COALESCE(t.is_return, false) = false), 0) AS sale,
                               COALESCE(SUM(ABS(t.total_amount)) FILTER (WHERE t.is_return = true), 0) AS returned, COALESCE(SUM(o.owed), 0) AS due
                        FROM transactions t LEFT JOIN (${figures.OWED_SQL}) o ON o.id = t.id WHERE ${txWhere}`, txParams),
            pool.query(`SELECT COALESCE(SUM(${figures.EXPENSE_AMOUNT_SQL}), 0) AS total FROM expenses e WHERE ${expWhere}`, expParams)
        ]);

        const totalSale = Number(sumRes.rows[0].sale), totalSalesReturn = Number(sumRes.rows[0].returned), sellDue = Number(sumRes.rows[0].due), sellReturnDue = 0;
        const salesAdded = txRes.rows.map(t => {
            const isRet = Boolean(t.is_return);
            const totalAmt = Math.abs(Number(t.total_amount || 0));
            const remAmt = isRet ? 0 : Math.max(0, Number(t.owed || 0));
            const paidAmt = round2(totalAmt - remAmt);
            const payStatus = remAmt <= 0.01 ? 'Paid' : (paidAmt > 0 ? 'Partial' : 'Due');
            return {
                date: t.created_at,
                invoice_no: t.receipt_number || ('#' + t.id),
                customer_name: t.customer_name,
                location: t.location || 'Main Shop',
                payment_status: payStatus,
                total_amount: totalAmt,
                total_paid: paidAmt,
                total_remaining: remAmt,
                is_return: isRet,
                user_name: t.user_name
            };
        });

        const expenses = expRes.rows.map(e => ({
            date: e.date,
            reference_no: e.reference_no || ('EXP-' + e.id),
            category: e.category || 'General',
            location: e.location || 'Main Shop',
            payment_status: 'Paid',
            total_amount: Number(e.amount || 0),
            expense_for: e.expense_for || 'Staff',
            expense_note: e.description || ''
        }));
        const totalExpense = Number(expSumRes.rows[0].total);

        res.json({
            users: usersRes.rows,
            branches: brRes.rows.map(b => b.name).filter(Boolean),
            summary: {
                total_sale: Number(totalSale.toFixed(2)),
                total_sales_return: Number(totalSalesReturn.toFixed(2)),
                net_sale: Number((totalSale - totalSalesReturn).toFixed(2)),
                total_expense: Number(totalExpense.toFixed(2)),
                sell_due: Number(sellDue.toFixed(2)),
                sell_return_due: Number(sellReturnDue.toFixed(2))
            },
            salesAdded,
            salesWithCommission: [],
            expenses
        });
    } catch (err) {
        console.error('GET /api/reports/sales-representative error:', err);
        res.status(500).json({ message: 'Failed to load sales representative report' });
    }
});

module.exports = router;

