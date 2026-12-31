/**
 * One definition of sales, cost and profit, used by every page and report.
 *
 * The rules:
 *  - A sale counts once it is completed or part-paid. Pending, deleted, voided and cancelled sales do not count.
 *  - Goods sales = what the customer was charged, after discount, less the tax inside the price and less any
 *    delivery fee. Returns are taken off.
 *  - Cost = the cost price saved on the sale line when it was sold. Sales made before that was saved use the
 *    product's present cost price. The cost of returned goods is taken off.
 *  - Nothing here is estimated: a product with no cost price counts as cost 0 and is reported in
 *    items_without_cost, so the page can say that the profit is overstated.
 */

const SALE_STATUSES = ['completed', 'part-paid', 'partial', 'due', 'credit', 'paid'];
const SALE_STATUS_SQL = SALE_STATUSES.map(s => `'${s}'`).join(', ');
const isSaleStatus = (s) => SALE_STATUSES.includes(String(s || '').toLowerCase());

const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

// ---------- SQL building blocks ----------

// Text that is not a number becomes NULL (numOrNull) or 0 (num) instead of failing the whole report.
const numOrNull = (e) => `(CASE WHEN (${e}) ~ '^\\s*-?[0-9]+(\\.[0-9]+)?\\s*$' THEN (${e})::numeric END)`;
const num = (e) => `COALESCE(${numOrNull(e)}, 0)`;
const arr = (c) => `(CASE WHEN jsonb_typeof(${c}) = 'array' THEN ${c} ELSE '[]'::jsonb END)`;

// Value of a line before the sale's discount. A returned line records its own refund, already net of its share.
const LIST_VALUE = `COALESCE(${numOrNull("i->>'refund_amount'")}, ${num("i->>'qty'")} * ${num("i->>'price'")})`;

// Tax recorded on a sale: a list of { name, amount }, or an object from older versions.
const taxSql = (c) => `COALESCE(CASE jsonb_typeof(${c})
    WHEN 'array' THEN (SELECT SUM(CASE jsonb_typeof(x) WHEN 'object' THEN ${num("COALESCE(x->>'amount', x->>'value', x->>'tax')")} ELSE ${num("x #>> '{}'")} END) FROM jsonb_array_elements(${arr(c)}) x)
    WHEN 'object' THEN COALESCE(${numOrNull(`${c}->>'total'`)}, ${numOrNull(`${c}->>'totalTax'`)},
        (SELECT SUM(${num('v')}) FROM jsonb_each_text(CASE WHEN jsonb_typeof(${c}) = 'object' THEN ${c} ELSE '{}'::jsonb END) e(k, v)))
    WHEN 'number' THEN ${num(`${c} #>> '{}'`)}
    ELSE 0 END, 0)`;

// The delivery fee is part of the sale total only when delivery was switched on.
const deliverySql = (c) => `(CASE WHEN LOWER(COALESCE(${c}->>'enabled', '')) = 'true' THEN GREATEST(0, ${num(`${c}->>'fee'`)}) ELSE 0 END)`;

/**
 * CTEs: s (one row per sale or return), l (one row per line), f (one row per sale with goods, cost, discount).
 * `where` is a condition on `t` (transactions). goods, cost, qty, revenue are negative on returns.
 */
const factsCte = (where) => `
    s AS MATERIALIZED (
        SELECT t.id, t.created_at, t.store_location, t.user_id, t.payment_method, COALESCE(t.tenant_id, 1) AS tenant_id,
               COALESCE(t.is_return, false) AS is_return,
               CASE WHEN COALESCE(t.is_return, false) THEN -1 ELSE 1 END AS sign,
               ABS(COALESCE(t.total_amount, 0)) AS total,
               ${arr('t.items')} AS items,
               CASE WHEN COALESCE(t.is_return, false) THEN 0 ELSE ${deliverySql('t.delivery_info')} END AS delivery,
               CASE WHEN COALESCE(t.is_return, false)
                    THEN COALESCE(ABS(COALESCE(t.total_amount, 0)) * LEAST(1, ${taxSql('o.tax_breakdown')} / NULLIF(o.total_amount - ${deliverySql('o.delivery_info')}, 0)), 0)
                    ELSE ${taxSql('t.tax_breakdown')} END AS tax,
               COALESCE(t.discount_amount, 0) AS saved_discount
        FROM transactions t
        LEFT JOIN transactions o ON o.id = t.original_transaction_id AND COALESCE(t.is_return, false)
        WHERE ${where} AND LOWER(COALESCE(t.status, '')) IN (${SALE_STATUS_SQL})),
    p AS MATERIALIZED (
        SELECT DISTINCT ON (COALESCE(tenant_id, 1), barcode) COALESCE(tenant_id, 1) AS tenant_id, barcode, name, cost_price,
               COALESCE(NULLIF(category, ''), 'General') AS category, COALESCE(NULLIF(brand, ''), 'Unbranded') AS brand
        FROM products ORDER BY COALESCE(tenant_id, 1), barcode, (deleted_at IS NULL) DESC, id DESC),
    l0 AS MATERIALIZED (
        SELECT s.id, s.sign, s.created_at, i->>'barcode' AS barcode, i->>'name' AS name, s.total - s.delivery AS paid_for_goods, s.tax,
               ${num("i->>'qty'")} AS qty, ${LIST_VALUE} AS list_value,
               SUM(${LIST_VALUE}) OVER (PARTITION BY s.id) AS list_total,
               COALESCE(NULLIF(${num("i->>'unit_factor'")}, 0), 1) AS factor, ${num("i->>'unit_cost'")} AS unit_cost, s.tenant_id
        FROM s CROSS JOIN LATERAL jsonb_array_elements(s.items) i),
    l AS MATERIALIZED (
        SELECT l0.id, l0.created_at, l0.barcode, COALESCE(NULLIF(l0.name, ''), p.name, l0.barcode, 'Item') AS name,
               COALESCE(p.category, 'General') AS category, COALESCE(p.brand, 'Unbranded') AS brand,
               l0.sign * l0.qty AS qty, l0.list_value,
               -- what the line really sold for: its share of the sale after discount, tax included, delivery left out
               CASE WHEN l0.list_total > 0 THEN l0.sign * l0.list_value / l0.list_total * l0.paid_for_goods ELSE 0 END AS revenue,
               l0.sign * l0.qty * l0.factor * COALESCE(NULLIF(l0.unit_cost, 0), p.cost_price, 0) AS cost,
               (l0.qty > 0 AND COALESCE(NULLIF(l0.unit_cost, 0), p.cost_price, 0) = 0) AS no_cost
        FROM l0 LEFT JOIN p ON p.barcode = l0.barcode AND p.tenant_id = l0.tenant_id),
    -- sale rows and line totals are stacked and grouped instead of joined: the planner cannot guess how many rows
    -- these steps hold, and a join guessed wrong took minutes on 50,000 sales
    g AS MATERIALIZED (
        SELECT id, MAX(created_at) AS created_at, MAX(store_location) AS store_location, MAX(user_id) AS user_id, MAX(payment_method) AS payment_method,
               MAX(sign) AS sign, MAX(total) AS total, MAX(tax) AS tax, MAX(delivery) AS delivery, MAX(saved_discount) AS saved_discount,
               COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(list_value), 0) AS list_total
        FROM (SELECT id, created_at, store_location, user_id, payment_method, sign, total, tax, delivery, saved_discount, NULL::numeric AS cost, NULL::numeric AS list_value FROM s
              UNION ALL
              SELECT id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, cost, list_value FROM l) u
        GROUP BY id),
    f AS MATERIALIZED (
        SELECT g.*, g.sign < 0 AS is_return, g.sign * (g.total - g.tax - g.delivery) AS goods,
               -- older sales did not save the discount: it is the price list value less what was charged
               CASE WHEN g.sign < 0 THEN 0 WHEN g.saved_discount > 0 THEN g.saved_discount
                    ELSE GREATEST(0, g.list_total + g.delivery - g.total) END AS discount
        FROM g)`;

/** Condition on transactions `t` for a tenant (null = every tenant), branch and period; pushes onto params. */
function saleWhere(params, { tenantId, branch, from, to }) {
    params.push(`${from} 00:00:00`, `${to} 23:59:59.999`);
    let sql = `t.created_at >= $${params.length - 1} AND t.created_at <= $${params.length}`;
    if (tenantId !== null && tenantId !== undefined) { params.push(tenantId); sql += ` AND COALESCE(t.tenant_id, 1) = $${params.length}`; }
    if (branch) { params.push(branch); sql += ` AND LOWER(COALESCE(t.store_location, '')) = LOWER($${params.length})`; }
    return sql;
}

// Expenses are counted on the date entered for the expense. An expense marked as a refund is money back.
const EXPENSE_AMOUNT_SQL = `(CASE WHEN LOWER(COALESCE(to_jsonb(e)->>'is_refund', '')) = 'true' THEN -1 ELSE 1 END * COALESCE(e.amount, 0))`;
// What was really paid on an expense: part payments record the amount paid
const EXPENSE_PAID_SQL = `(CASE WHEN LOWER(COALESCE(to_jsonb(e)->>'is_refund', '')) = 'true' THEN -1 ELSE 1 END
    * CASE WHEN COALESCE((to_jsonb(e)->>'amount_paid')::numeric, 0) > 0 THEN LEAST(e.amount, (to_jsonb(e)->>'amount_paid')::numeric) ELSE COALESCE(e.amount, 0) END)`;
function expenseWhere(params, { tenantId, branch, from, to }) {
    params.push(from, to);
    let sql = `COALESCE(e.expense_date, e.created_at::date) >= $${params.length - 1}::date AND COALESCE(e.expense_date, e.created_at::date) <= $${params.length}::date`;
    if (tenantId !== null && tenantId !== undefined) { params.push(tenantId); sql += ` AND COALESCE(e.tenant_id, 1) = $${params.length}`; }
    if (branch) {
        params.push(branch);
        const b = `$${params.length}`;
        sql += ` AND (LOWER(COALESCE(e.store_location, '')) = LOWER(${b}) OR (COALESCE(e.store_location, '') = '' AND e.branch_id IN (SELECT id FROM branches WHERE LOWER(name) = LOWER(${b}) OR LOWER(location) = LOWER(${b}))))`;
    }
    return sql;
}

// When a purchase added its goods to stock: the "Stock In" record, or the entry itself for one saved as Received.
const RECEIVED_LINES_SQL = `
    SELECT i.product_barcode AS barcode, i.quantity AS qty, COALESCE(si.at, po.created_at) AS at, po.branch_id, COALESCE(po.tenant_id, 1) AS tenant_id
    FROM purchase_orders po
    JOIN purchase_order_items i ON i.po_id = po.id
    LEFT JOIN LATERAL (SELECT MIN(g.created_at) AS at FROM inventory_audit_log g
        WHERE g.reference_id = po.id AND g.reference_type = 'Purchase Order' AND g.action_type = 'Stock In') si ON true
    WHERE LOWER(COALESCE(po.status, '')) IN ('received', 'partial return', 'returned')`;

// Value of the goods sent back on each purchase, at what they were bought for (after the purchase's own discount and
// tax). Returns name their purchase in reference_no; older ones only in the reason ("Return of <reference>").
const PO_RETURNED_SQL = `
    SELECT po.id AS po_id, LEAST(COALESCE(po.total_amount, 0), ROUND(SUM(ABS(sa.quantity_adjusted) * COALESCE(NULLIF(li.unit_cost, 0), 0))
               * COALESCE((COALESCE(po.total_amount, 0) - COALESCE(po.shipping_cost, 0)) / NULLIF((SELECT SUM(quantity * unit_cost) FROM purchase_order_items WHERE po_id = po.id), 0), 1), 2)) AS returned
    FROM purchase_orders po
    JOIN stock_adjustments sa ON sa.adjustment_type = 'Purchase Return' AND COALESCE(sa.tenant_id, 1) = COALESCE(po.tenant_id, 1)
        AND CASE WHEN COALESCE(sa.reference_no, '') <> '' THEN LOWER(sa.reference_no) = LOWER(COALESCE(NULLIF(po.reference_no, ''), 'PO-' || po.id))
                 ELSE POSITION('return of ' || LOWER(COALESCE(NULLIF(po.reference_no, ''), 'PO-' || po.id)) || ' ' IN LOWER(COALESCE(sa.reason, '')) || ' ') > 0 END
    JOIN LATERAL (SELECT unit_cost FROM purchase_order_items WHERE po_id = po.id AND product_barcode = sa.product_barcode ORDER BY id LIMIT 1) li ON true
    GROUP BY po.id`;

// Every correction to stock: adjustments, plus the differences found by an approved stock take (kept only in the audit log)
const STOCK_CHANGES_SQL = `
    SELECT sa.product_barcode AS barcode, sa.quantity_adjusted AS qty, sa.created_at AS at, COALESCE(sa.adjustment_date, sa.created_at) AS entered_for,
           sa.branch_id, COALESCE(sa.tenant_id, 1) AS tenant_id, LOWER(COALESCE(sa.adjustment_type, '')) AS kind, COALESCE(sa.total_amount_recovered, 0) AS recovered
    FROM stock_adjustments sa
    UNION ALL
    SELECT g.product_barcode, COALESCE(g.quantity_after, 0) - COALESCE(g.quantity_before, 0), g.created_at, g.created_at,
           COALESCE(g.branch_id, k.branch_id), COALESCE(g.tenant_id, 1), 'stock take', 0
    FROM inventory_audit_log g LEFT JOIN stock_takes k ON k.id = g.reference_id
    WHERE g.action_type = 'Stock Take Variance'`;

/**
 * Sales, cost, expenses and profit for a period. `q` is safeQuery or any (sql, params) => rows.
 * Amounts are positive; returns and return costs are given apart and already taken off the net figures.
 */
async function profitSummary(q, scope) {
    const { tenantId = null, branch = '', from, to } = scope;
    const hasTenant = tenantId !== null && tenantId !== undefined;
    const p1 = [];
    const salesSql = `WITH ${factsCte(saleWhere(p1, scope))}
        SELECT COUNT(*) FILTER (WHERE NOT is_return)::int AS receipts, COUNT(*) FILTER (WHERE is_return)::int AS return_count,
               COALESCE(SUM(total) FILTER (WHERE NOT is_return), 0) AS charged, COALESCE(SUM(total) FILTER (WHERE is_return), 0) AS refunded,
               COALESCE(SUM(goods) FILTER (WHERE NOT is_return), 0) AS goods, COALESCE(-SUM(goods) FILTER (WHERE is_return), 0) AS goods_returned,
               COALESCE(SUM(cost) FILTER (WHERE NOT is_return), 0) AS cost, COALESCE(-SUM(cost) FILTER (WHERE is_return), 0) AS cost_returned,
               COALESCE(SUM(sign * tax), 0) AS tax, COALESCE(SUM(delivery), 0) AS delivery, COALESCE(SUM(discount), 0) AS discount,
               (SELECT COUNT(DISTINCT COALESCE(barcode, name))::int FROM l WHERE no_cost AND qty > 0) AS items_without_cost
        FROM f`;
    const p2 = [];
    const expSql = `SELECT COALESCE(SUM(${EXPENSE_AMOUNT_SQL}), 0) AS total FROM expenses e WHERE ${expenseWhere(p2, scope)}`;

    const p3 = [`${from} 00:00:00`, `${to} 23:59:59.999`, hasTenant ? tenantId : null, branch || null];
    const inBranch = (col) => `($4::text IS NULL OR ${col} IN (SELECT id FROM branches WHERE LOWER(name) = LOWER($4) OR LOWER(location) = LOWER($4)))`;
    // Opening stock is the starting quantity of a product, not a gain; goods sent back to a supplier are not a loss
    const adjSql = `SELECT
            COALESCE(SUM(-x.val) FILTER (WHERE x.val < 0 AND x.kind <> 'purchase return'), 0) AS lost,
            COALESCE(SUM(x.val) FILTER (WHERE x.val > 0 AND x.kind <> 'purchase return'), 0) AS found,
            COALESCE(SUM(-x.val) FILTER (WHERE x.kind = 'purchase return'), 0) AS sent_back,
            COALESCE(SUM(x.recovered), 0) AS recovered
        FROM (SELECT c.qty * COALESCE(p.cost_price, 0) AS val, c.recovered, c.kind
              FROM (${STOCK_CHANGES_SQL}) c
              LEFT JOIN LATERAL (SELECT cost_price FROM products WHERE barcode = c.barcode AND COALESCE(tenant_id, 1) = c.tenant_id
                                 ORDER BY (deleted_at IS NULL) DESC, id DESC LIMIT 1) p ON true
              WHERE c.entered_for >= $1 AND c.entered_for <= $2 AND ($3::int IS NULL OR c.tenant_id = $3) AND ${inBranch('c.branch_id')}
                AND c.kind <> 'opening stock') x`;
    const poSql = `SELECT
            COALESCE(SUM(COALESCE(po.total_amount, 0) - COALESCE(po.tax_amount, 0) - COALESCE(po.shipping_cost, 0)), 0) AS purchases,
            COALESCE(SUM(po.total_amount), 0) AS purchases_total,
            COALESCE(SUM(LEAST(po.total_amount, GREATEST(COALESCE(po.paid_amount, 0), COALESCE(sp.paid, 0)))), 0) AS purchases_paid,
            COALESCE(SUM(po.discount_amount) FILTER (WHERE LOWER(po.status) IN ('received', 'partial return')), 0) AS purchase_discount,
            COALESCE(SUM(po.shipping_cost) FILTER (WHERE LOWER(po.status) IN ('received', 'partial return', 'returned')), 0) AS purchase_shipping
        FROM purchase_orders po
        LEFT JOIN (SELECT purchase_order_id, SUM(amount) AS paid FROM supplier_payments GROUP BY 1) sp ON sp.purchase_order_id = po.id
        WHERE COALESCE(po.purchase_date::timestamp, po.created_at) >= $1 AND COALESCE(po.purchase_date::timestamp, po.created_at) <= $2
          AND ($3::int IS NULL OR COALESCE(po.tenant_id, 1) = $3) AND ${inBranch('po.branch_id')}
          AND LOWER(COALESCE(po.status, '')) NOT IN ('cancelled', 'void', 'voided', 'deleted')`;
    // Transfer costs belong to the branch that receives the goods
    const trSql = `SELECT COALESCE(SUM(shipping_charges), 0) AS shipping FROM stock_transfers
        WHERE transfer_date >= $1 AND transfer_date <= $2 AND ($3::int IS NULL OR COALESCE(tenant_id, 1) = $3)
          AND ($4::text IS NULL OR LOWER(COALESCE(to_location, '')) = LOWER($4)) AND LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'rejected', 'deleted')`;
    // Payroll is paid for the whole company, so it is only in the all-branches figures
    const payroll = async () => {
        if (branch) return 0;
        const has = await q(`SELECT to_regclass('public.payroll_runs') IS NOT NULL AS ok`, []);
        if (!has[0] || !has[0].ok) return 0;
        const r = await q(`SELECT COALESCE(SUM(COALESCE(total_gross, 0) + COALESCE(total_ssnit_er, 0)), 0) AS total FROM payroll_runs
            WHERE pay_date >= $1::date AND pay_date <= $2::date AND ($3::int IS NULL OR COALESCE(tenant_id, 1) = $3)`, [from, to, hasTenant ? tenantId : null]);
        return Number((r[0] && r[0].total) || 0);
    };

    const [[s = {}], [e = {}], [adj = {}], [po = {}], [tr = {}], payrollTotal] = await Promise.all([
        q(salesSql, p1), q(expSql, p2), q(adjSql, p3), q(poSql, p3), q(trSql, p3), payroll()
    ]);
    const n = (v) => Number(v || 0);

    const sales = round2(n(s.goods));
    const salesReturns = round2(n(s.goods_returned));
    const netSales = round2(sales - salesReturns);
    const cogs = round2(n(s.cost) - n(s.cost_returned));
    const grossProfit = round2(netSales - cogs);
    const expenses = round2(e.total);
    const stockLost = round2(adj.lost);
    const stockGained = round2(n(adj.found) + n(adj.recovered));
    const purchaseShipping = round2(po.purchase_shipping);
    const purchaseDiscount = round2(po.purchase_discount);
    const transferShipping = round2(tr.shipping);
    const delivery = round2(s.delivery);
    const otherIncome = round2(delivery + stockGained + purchaseDiscount);
    const runningCosts = round2(expenses + payrollTotal + stockLost + purchaseShipping + transferShipping);
    return {
        receipts: n(s.receipts), return_count: n(s.return_count),
        charged: round2(s.charged), refunded: round2(s.refunded), tax: round2(s.tax), delivery, discount: round2(s.discount),
        sales, sales_returns: salesReturns, net_sales: netSales, cogs, gross_profit: grossProfit,
        expenses, payroll: round2(payrollTotal), stock_lost: stockLost, stock_gained: stockGained,
        purchase_shipping: purchaseShipping, purchase_discount: purchaseDiscount, transfer_shipping: transferShipping,
        other_income: otherIncome, running_costs: runningCosts,
        net_profit: round2(grossProfit + otherIncome - runningCosts),
        items_without_cost: n(s.items_without_cost),
        purchases: round2(po.purchases), purchases_total: round2(po.purchases_total),
        purchases_paid: round2(po.purchases_paid), purchase_returns: round2(adj.sent_back)
    };
}

/** Sales and cost per day, or per month once the period is longer than about two months. */
async function salesTrend(q, scope) {
    const params = [];
    const rows = await q(`WITH ${factsCte(saleWhere(params, scope))},
            u AS MATERIALIZED (SELECT CASE WHEN MAX(created_at)::date - MIN(created_at)::date > 62 THEN 'month' ELSE 'day' END AS unit FROM f)
        SELECT u.unit, DATE_TRUNC(u.unit, f.created_at) AS at, TO_CHAR(DATE_TRUNC(u.unit, f.created_at), CASE u.unit WHEN 'month' THEN 'Mon YYYY' ELSE 'DD Mon' END) AS label,
               SUM(f.goods) AS revenue, SUM(f.cost) AS costs
        FROM f CROSS JOIN u GROUP BY 1, 2, 3 ORDER BY 2`, params);
    return { labels: rows.map(r => r.label), revenue: rows.map(r => round2(r.revenue)), costs: rows.map(r => round2(r.costs)) };
}

/**
 * Stock value at the start and end of the period. The quantity now is taken back through every recorded
 * movement (sales, returns, goods received, adjustments and, for one branch, transfers).
 */
async function stockPosition(q, { tenantId = 1, branch = '', from, to }) {
    const params = [tenantId, `${from} 00:00:00`, `${to} 23:59:59.999`, branch || null];
    const inBranch = (col) => `($4::text IS NULL OR ${col} IN (SELECT id FROM branches WHERE LOWER(name) = LOWER($4) OR LOWER(location) = LOWER($4)))`;
    const rows = await q(`WITH mv AS (
            SELECT i->>'barcode' AS barcode, t.created_at AS at,
                   CASE WHEN COALESCE(t.is_return, false) THEN 1 ELSE -1 END * ${num("i->>'qty'")} * COALESCE(NULLIF(${num("i->>'unit_factor'")}, 0), 1) AS qty
            FROM transactions t CROSS JOIN LATERAL jsonb_array_elements(${arr('t.items')}) i
            WHERE COALESCE(t.tenant_id, 1) = $1 AND t.created_at >= $2 AND LOWER(COALESCE(t.status, '')) NOT IN ('deleted', 'voided', 'void', 'cancelled')
              AND ($4::text IS NULL OR LOWER(COALESCE(t.store_location, '')) = LOWER($4))
            UNION ALL
            SELECT r.barcode, r.at, r.qty FROM (${RECEIVED_LINES_SQL}) r WHERE r.tenant_id = $1 AND r.at >= $2 AND ${inBranch('r.branch_id')}
            UNION ALL
            SELECT c.barcode, c.at, c.qty FROM (${STOCK_CHANGES_SQL}) c WHERE c.tenant_id = $1 AND c.at >= $2 AND ${inBranch('c.branch_id')}
            UNION ALL
            SELECT i->>'barcode', tr.transfer_date, CASE WHEN LOWER(COALESCE(tr.to_location, '')) = LOWER($4) THEN 1 ELSE -1 END * ${num("i->>'qty'")}
            FROM stock_transfers tr CROSS JOIN LATERAL jsonb_array_elements(${arr('tr.items')}) i
            WHERE $4::text IS NOT NULL AND COALESCE(tr.tenant_id, 1) = $1 AND tr.transfer_date >= $2
              AND LOWER(COALESCE(tr.from_location, '')) <> LOWER(COALESCE(tr.to_location, ''))
              AND ((LOWER(COALESCE(tr.to_location, '')) = LOWER($4) AND LOWER(COALESCE(tr.status, '')) IN ('received', 'completed', 'confirmed'))
                OR (LOWER(COALESCE(tr.from_location, '')) = LOWER($4) AND LOWER(COALESCE(tr.status, '')) NOT IN ('cancelled', 'rejected', 'deleted')))),
        m AS (SELECT barcode, SUM(qty) FILTER (WHERE at > $3) AS after_qty, SUM(qty) AS since_qty FROM mv WHERE barcode IS NOT NULL GROUP BY 1),
        x AS (SELECT p.price, COALESCE(p.cost_price, 0) AS cost, p.created_at,
                     CASE WHEN $4::text IS NULL THEN COALESCE(p.stock, 0)
                          ELSE COALESCE((SELECT SUM(${num('v')}) FROM jsonb_each_text(CASE WHEN jsonb_typeof(p.stock_levels) = 'object' THEN p.stock_levels ELSE '{}'::jsonb END) e(k, v) WHERE LOWER(k) = LOWER($4)), 0) END AS now_qty,
                     COALESCE(m.after_qty, 0) AS after_qty, COALESCE(m.since_qty, 0) AS since_qty
              FROM products p LEFT JOIN m ON m.barcode = p.barcode WHERE COALESCE(p.tenant_id, 1) = $1 AND p.deleted_at IS NULL),
        y AS (SELECT price, cost, CASE WHEN created_at > $3 THEN 0 ELSE GREATEST(0, now_qty - after_qty) END AS closing,
                     CASE WHEN created_at >= $2 THEN 0 ELSE GREATEST(0, now_qty - since_qty) END AS opening FROM x)
        SELECT COALESCE(SUM(opening * cost), 0) AS opening_cost, COALESCE(SUM(opening * price), 0) AS opening_sale,
               COALESCE(SUM(closing * cost), 0) AS closing_cost, COALESCE(SUM(closing * price), 0) AS closing_sale FROM y`, params);
    const r = rows[0] || {};
    return { opening_cost: round2(r.opening_cost), opening_sale: round2(r.opening_sale), closing_cost: round2(r.closing_cost), closing_sale: round2(r.closing_sale) };
}

// What is still owed on each sale. A payment taken on the Customers page lowers the customer's balance without
// naming a sale, so it is counted against the oldest sales first: the newest ones carry the balance.
const OWED_SQL = `
    SELECT t.id, t.created_at, t.store_location, t.customer_id, COALESCE(t.tenant_id, 1) AS tenant_id,
           CASE WHEN c.id IS NULL THEN t.balance_due
                ELSE LEAST(t.balance_due, GREATEST(0, COALESCE(c.current_balance, 0) - COALESCE(SUM(t.balance_due) OVER (
                    PARTITION BY t.customer_id ORDER BY t.created_at DESC, t.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0))) END AS owed
    FROM transactions t LEFT JOIN customers c ON c.id = t.customer_id
    WHERE COALESCE(t.balance_due, 0) > 0 AND COALESCE(t.is_return, false) = false AND LOWER(COALESCE(t.status, '')) IN (${SALE_STATUS_SQL})`;

/**
 * How a customer's sales, returns and payments moved what they owe.
 * charged: sale id -> amount put on account; cancelled: return id -> debt it wiped; payments: every payment on the account.
 */
async function customerAccount(q, customerId, tenantId) {
    const p = [customerId, tenantId];
    const [sales, returns, onSale, onAccount, cust] = await Promise.all([
        q(`SELECT id, COALESCE(balance_due, 0) AS due FROM transactions t WHERE customer_id = $1 AND COALESCE(tenant_id, 1) = $2
             AND COALESCE(is_return, false) = false AND LOWER(COALESCE(status, '')) IN (${SALE_STATUS_SQL})`, p),
        q(`SELECT id, original_transaction_id AS sale_id, ABS(COALESCE(total_amount, 0)) AS total, ABS(COALESCE(paid_amount, 0)) AS back, LOWER(COALESCE(payment_method, '')) AS method
           FROM transactions WHERE customer_id = $1 AND COALESCE(tenant_id, 1) = $2 AND is_return = true AND LOWER(COALESCE(status, '')) IN (${SALE_STATUS_SQL})`, p),
        q(`SELECT csp.id, csp.transaction_id AS sale_id, csp.amount, csp.payment_method, csp.paid_at AS date, t.receipt_number
           FROM credit_sale_payments csp JOIN transactions t ON t.id = csp.transaction_id
           WHERE t.customer_id = $1 AND COALESCE(t.tenant_id, 1) = $2 AND COALESCE(csp.notes, '') <> 'Initial deposit on credit sale'`, p),
        q(`SELECT id, amount, payment_method, payment_date, paid_on, reference, notes FROM customer_payments WHERE customer_id = $1 AND COALESCE(tenant_id, 1) = $2`, p),
        q(`SELECT COALESCE((to_jsonb(c)->>'opening_balance')::numeric, 0) AS opening, created_at,
                  COALESCE(current_balance, 0) + COALESCE((to_jsonb(c)->>'opening_balance')::numeric, 0) - COALESCE((to_jsonb(c)->>'opening_balance_paid')::numeric, 0) AS owes,
                  (SELECT MIN(created_at) FROM transactions WHERE customer_id = c.id) AS first_sale
           FROM customers c WHERE id = $1 AND COALESCE(tenant_id, 1) = $2`, p)
    ]);
    const charged = new Map(sales.map(x => [x.id, Number(x.due)]));
    const add = (id, v) => { if (charged.has(id)) charged.set(id, charged.get(id) + v); };
    const cancelled = new Map();
    for (const r of returns) {
        // the part of a refund that was not handed back wiped a debt; older returns recorded no amount handed back
        const wiped = Number(r.back) > 0 || r.method === 'credit' ? Math.max(0, Number(r.total) - Number(r.back)) : 0;
        cancelled.set(r.id, round2(wiped));
        add(r.sale_id, wiped);
    }
    for (const x of onSale) add(x.sale_id, Number(x.amount));
    for (const [id, v] of charged) charged.set(id, round2(v));
    const me = cust[0] || {};
    // What the account owes that no sale, return or payment here explains: debts brought in from the old system. Without
    // it the statement of a customer who owes only old debt closed at 0.
    const total = (list) => list.reduce((sum, v) => sum + Number(v || 0), 0);
    const explained = total([...charged.values()]) - total([...cancelled.values()]) - total(onSale.map(x => x.amount)) - total(onAccount.map(x => x.amount));
    const opening = cust[0] ? round2(Number(me.owes || 0) - explained) : 0;
    const starts = [me.created_at, me.first_sale, ...onAccount.map(x => x.paid_on || x.payment_date)].filter(Boolean).map(d => new Date(d).getTime());
    return {
        charged, cancelled, opening: Math.abs(opening) > 0.009 ? opening : 0, opened: starts.length ? new Date(Math.min(...starts) - 1000) : me.created_at,
        payments: [
            ...onSale.map(x => ({ id: `sale-${x.id}`, date: x.date, amount: Number(x.amount), method: x.payment_method, reference: x.receipt_number, notes: `Paid on ${x.receipt_number || 'sale'}` })),
            ...onAccount.map(x => ({ id: x.id, date: x.paid_on || x.payment_date, amount: Number(x.amount), method: x.payment_method, reference: x.reference, notes: x.notes }))
        ]
    };
}

// ---------- The same rules for code that already holds the sale rows ----------

const parseJson = (v, fallback) => {
    if (typeof v !== 'string') return v === null || v === undefined ? fallback : v;
    try { return JSON.parse(v || 'null') ?? fallback; } catch (_) { return fallback; }
};

function taxOf(breakdown) {
    const obj = parseJson(breakdown, 0);
    if (typeof obj === 'number') return obj;
    if (Array.isArray(obj)) return obj.reduce((s, x) => s + (Number(x && typeof x === 'object' ? (x.amount ?? x.value ?? x.tax) : x) || 0), 0);
    if (obj && typeof obj === 'object') {
        if (obj.total != null) return Number(obj.total) || 0;
        if (obj.totalTax != null) return Number(obj.totalTax) || 0;
        return Object.values(obj).reduce((s, v) => s + (Number(v) || 0), 0);
    }
    return 0;
}

/** The same tax by name. */
function taxParts(breakdown) {
    const obj = parseJson(breakdown, 0);
    if (Array.isArray(obj)) return obj.map(x => (x && typeof x === 'object' ? { name: x.name || 'Tax', amount: Number(x.amount ?? x.value ?? x.tax) || 0 } : { name: 'Tax', amount: Number(x) || 0 })).filter(x => x.amount);
    if (obj && typeof obj === 'object' && obj.total == null && obj.totalTax == null) return Object.entries(obj).map(([name, v]) => ({ name, amount: Number(v) || 0 })).filter(x => x.amount);
    const total = taxOf(obj);
    return total ? [{ name: 'Tax', amount: total }] : [];
}

function deliveryOf(info) {
    const d = parseJson(info, null);
    return d && String(d.enabled).toLowerCase() === 'true' ? Math.max(0, Number(d.fee || 0) || 0) : 0;
}

/**
 * How a sale was paid, adding up to the sale total. Change handed back comes out of the cash, and any part
 * not paid at the till is on the customer's account (credit).
 */
function paymentParts(tx) {
    const total = Math.abs(Number(tx.total_amount || 0));
    const out = { cash: 0, momo: 0, card: 0, bank: 0, credit: 0 };
    const kindOf = (m) => {
        const k = String(m || 'cash').toLowerCase();
        if (k.includes('momo') || k.includes('mobile')) return 'momo';
        if (k.includes('card')) return 'card';
        if (k.includes('bank') || k.includes('cheque')) return 'bank';
        return k.includes('credit') ? 'credit' : 'cash';
    };
    const parsed = parseJson(tx.payment_splits, []);
    const splits = Array.isArray(parsed) ? parsed.filter(Boolean) : [];
    if (!splits.length) { out[kindOf(tx.payment_method)] = total; return out; }
    for (const sp of splits) out[kindOf(sp.method || sp.type)] += Number(sp.amount || 0) || 0;
    out.cash = Math.max(0, out.cash - Math.max(0, Number(tx.change_amount || 0)));
    const left = total - (out.cash + out.momo + out.card + out.bank + out.credit);
    if (left > 0.009) out.credit += left;
    return out;
}

/** Product rows by barcode; a live product wins over a deleted one with the same barcode. */
const productMap = (rows) => {
    const m = new Map();
    for (const p of rows) if (!m.has(p.barcode) || !p.deleted_at) m.set(p.barcode, p);
    return m;
};

/** Adds orig_tax_share to the returns among the rows, so the tax inside a refund can be taken out. */
async function addReturnTax(q, rows) {
    const ids = [...new Set(rows.filter(t => t.is_return && t.original_transaction_id).map(t => t.original_transaction_id))];
    if (!ids.length) return rows;
    const orig = await q('SELECT id, total_amount, tax_breakdown, delivery_info FROM transactions WHERE id = ANY($1::int[])', [ids]);
    const share = new Map(orig.map(o => {
        const base = Number(o.total_amount || 0) - deliveryOf(o.delivery_info);
        const f = (v) => (base > 0 ? Math.min(1, v / base) : 0);
        return [o.id, { all: f(taxOf(o.tax_breakdown)), parts: taxParts(o.tax_breakdown).map(x => ({ name: x.name, share: f(x.amount) })) }];
    }));
    for (const t of rows) {
        if (!t.is_return) continue;
        const o = share.get(t.original_transaction_id) || { all: 0, parts: [] };
        t.orig_tax_share = o.all;
        t.orig_tax_parts = o.parts;
    }
    return rows;
}

/** One sale or return: goods, cost and profit in total and per line. Everything is negative on a return. */
function saleFacts(tx, products) {
    const sign = tx.is_return ? -1 : 1;
    const total = Math.abs(Number(tx.total_amount || 0));
    const delivery = tx.is_return ? 0 : deliveryOf(tx.delivery_info);
    const tax = tx.is_return ? total * Number(tx.orig_tax_share || 0) : taxOf(tx.tax_breakdown);
    const raw = parseJson(tx.items, []);
    const items = Array.isArray(raw) ? raw : [];
    const valueOf = (it) => (it.refund_amount !== undefined && it.refund_amount !== null ? Number(it.refund_amount) || 0 : (Number(it.qty || 0) || 0) * (Number(it.price || 0) || 0));
    const listTotal = items.reduce((s, it) => s + valueOf(it), 0);
    const goods = sign * (total - tax - delivery);
    let cost = 0;
    const lines = items.map((it) => {
        const product = products.get(it.barcode) || {};
        const qty = Number(it.qty || 0) || 0;
        const listValue = valueOf(it);
        const share = listTotal > 0 ? listValue / listTotal : 0;
        const unitCost = Number(it.unit_cost || 0) || Number(product.cost_price || 0) || 0;
        const lineCost = sign * qty * (Number(it.unit_factor || 1) || 1) * unitCost;
        cost += lineCost;
        return { item: it, product, qty: sign * qty, listValue, unitCost, cost: lineCost, revenue: sign * share * (total - delivery), goods: goods * share, profit: goods * share - lineCost };
    });
    const saved = Number(tx.discount_amount || 0);
    const discount = tx.is_return ? 0 : (saved > 0 ? saved : Math.max(0, listTotal + delivery - total));
    return { sign, total, tax, delivery, discount, goods, cost, profit: goods - cost, lines };
}

module.exports = {
    SALE_STATUSES, SALE_STATUS_SQL, isSaleStatus, round2, num, arr, factsCte, saleWhere, 
    EXPENSE_AMOUNT_SQL, EXPENSE_PAID_SQL, expenseWhere, RECEIVED_LINES_SQL, STOCK_CHANGES_SQL, PO_RETURNED_SQL, OWED_SQL, customerAccount, profitSummary, salesTrend, stockPosition,
    paymentParts, taxParts, taxOf, deliveryOf, parseJson, productMap, addReturnTax, saleFacts
};
