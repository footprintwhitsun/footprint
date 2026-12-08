const express = require('express');
const router = express.Router();
const { pool, adminPool } = require('../db/pool');
const { mainBranchId, resolveScopedBranch } = require('../services/branches');
const { authenticateToken, requireRole, requirePermission, MANAGER_ROLES } = require('../middleware/auth');
const { logActivity } = require('../services/audit');

const ALLOWED_DOC_EXTS = new Set(['.pdf', '.csv', '.zip', '.doc', '.docx', '.jpeg', '.jpg', '.png']);
const MAX_DOC_BYTES = 5 * 1024 * 1024;

let expReady = false;
async function ensureExpensesSchema() {
    if (expReady) return;
    const ddlPool = adminPool || pool;
    if (!ddlPool) return;
    try {
        await ddlPool.query(`
            CREATE TABLE IF NOT EXISTS expense_categories (
                id SERIAL PRIMARY KEY,
                tenant_id INTEGER NOT NULL DEFAULT 1,
                name VARCHAR(100) NOT NULL,
                code VARCHAR(40) DEFAULT '',
                parent_id INT,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                UNIQUE(tenant_id, name)
            );
            ALTER TABLE expense_categories ADD COLUMN IF NOT EXISTS parent_id INT;
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS store_location VARCHAR(120) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS reference_no VARCHAR(80) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS expense_title VARCHAR(200) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_to VARCHAR(200) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS sub_category VARCHAR(120) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS expense_for VARCHAR(160) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS contact_name VARCHAR(160) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS contact_id INT;
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS document_name VARCHAR(255) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS document_data TEXT DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS tax_name VARCHAR(80) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_status VARCHAR(24) DEFAULT 'Due';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS paid_on TIMESTAMPTZ;
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_method VARCHAR(60) DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_note TEXT DEFAULT '';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS is_refund BOOLEAN DEFAULT FALSE;
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS is_recurring BOOLEAN DEFAULT FALSE;
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS recurring_interval INT DEFAULT 0;
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS recurring_interval_type VARCHAR(20) DEFAULT 'days';
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS recurring_repetitions INT;
        `);
        expReady = true;
    } catch (e) {
        console.warn('Expenses schema notice:', e.message);
        expReady = true;
    }
}

function computePaymentStatus(total, paid) {
    const t = Math.max(0, Number(total || 0));
    const p = Math.max(0, Number(paid || 0));
    if (t <= 0 || p >= t - 0.005) return 'Paid';
    if (p > 0) return 'Partial';
    return 'Due';
}

function validateAttachment(docName, docData) {
    if (!docName && !docData) return null;
    const cleanName = String(docName || '').trim();
    const dotIdx = cleanName.lastIndexOf('.');
    const ext = dotIdx >= 0 ? cleanName.slice(dotIdx).toLowerCase() : '';
    if (cleanName && !ALLOWED_DOC_EXTS.has(ext)) {
        return 'Allowed file types: .pdf, .csv, .zip, .doc, .docx, .jpeg, .jpg, .png';
    }
    if (docData && typeof docData === 'string') {
        // Rough decoded size check for base64 data URLs
        const b64 = docData.includes(',') ? docData.split(',')[1] : docData;
        const approxBytes = Math.ceil((b64.length * 3) / 4);
        if (approxBytes > MAX_DOC_BYTES) {
            return 'Attached document exceeds maximum size of 5MB';
        }
    }
    return null;
}

// ---------- Expense Categories ----------

router.get('/api/expense-categories', authenticateToken, async (req, res) => {
    await ensureExpensesSchema();
    const tenantId = req.user.tenant_id || 1;
    try {
        const r = await pool.query(
            `SELECT c.*, p.name AS parent_name
             FROM expense_categories c
             LEFT JOIN expense_categories p ON p.id = c.parent_id
             WHERE COALESCE(c.tenant_id, 1) = $1
             ORDER BY COALESCE(p.name, c.name) ASC, c.parent_id NULLS FIRST, c.name ASC`,
            [tenantId]
        );
        res.json({ categories: r.rows });
    } catch (err) {
        console.error('GET /api/expense-categories error:', err);
        res.status(500).json({ message: 'Failed to load expense categories' });
    }
});

router.post('/api/expense-categories', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('expenses', 'create'), async (req, res) => {
    await ensureExpensesSchema();
    const tenantId = req.user.tenant_id || 1;
    const { name, code = '', parent_id = null } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ message: 'Category name is required' });
    const parsedParent = parent_id ? Number(parent_id) : null;
    try {
        const r = await pool.query(
            `INSERT INTO expense_categories (tenant_id, name, code, parent_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (tenant_id, name) DO UPDATE
               SET code = EXCLUDED.code, parent_id = EXCLUDED.parent_id
             RETURNING *`,
            [tenantId, String(name).trim(), String(code || '').trim(), Number.isFinite(parsedParent) ? parsedParent : null]
        );
        await logActivity(req, 'EXPENSE_CATEGORY_SAVED', { name: r.rows[0].name, code: r.rows[0].code || '' });
        res.status(201).json({ success: true, category: r.rows[0] });
    } catch (err) {
        console.error('POST /api/expense-categories error:', err);
        res.status(500).json({ message: 'Failed to save expense category' });
    }
});

router.put('/api/expense-categories/:id', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('expenses', 'edit'), async (req, res) => {
    await ensureExpensesSchema();
    const tenantId = req.user.tenant_id || 1;
    const id = Number(req.params.id);
    const { name, code = '', parent_id = null } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ message: 'Category name is required' });
    const parsedParent = parent_id && Number(parent_id) !== id ? Number(parent_id) : null;
    try {
        const r = await pool.query(
            `UPDATE expense_categories
             SET name = $1, code = $2, parent_id = $3
             WHERE id = $4 AND COALESCE(tenant_id, 1) = $5
             RETURNING *`,
            [String(name).trim(), String(code || '').trim(), Number.isFinite(parsedParent) ? parsedParent : null, id, tenantId]
        );
        if (!r.rows.length) return res.status(404).json({ message: 'Category not found' });
        await logActivity(req, 'EXPENSE_CATEGORY_UPDATED', { id, name: r.rows[0].name, code: r.rows[0].code || '' });
        res.json({ success: true, category: r.rows[0] });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ message: 'A category with that name already exists' });
        console.error('PUT /api/expense-categories/:id error:', err);
        res.status(500).json({ message: 'Failed to update expense category' });
    }
});

router.delete('/api/expense-categories/:id', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('expenses', 'delete'), async (req, res) => {
    await ensureExpensesSchema();
    const tenantId = req.user.tenant_id || 1;
    const id = Number(req.params.id);
    try {
        await pool.query('UPDATE expense_categories SET parent_id = NULL WHERE parent_id = $1 AND COALESCE(tenant_id, 1) = $2', [id, tenantId]);
        const r = await pool.query('DELETE FROM expense_categories WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 RETURNING *', [id, tenantId]);
        if (!r.rows.length) return res.status(404).json({ message: 'Category not found' });
        await logActivity(req, 'EXPENSE_CATEGORY_DELETED', { id: r.rows[0].id, name: r.rows[0].name, code: r.rows[0].code || '' });
        res.json({ success: true });
    } catch (err) {
        console.error('DELETE /api/expense-categories/:id error:', err);
        res.status(500).json({ message: 'Failed to delete expense category' });
    }
});

// ---------- Expenses ----------

router.get('/api/expenses', authenticateToken, async (req, res) => {
    await ensureExpensesSchema();
    const tenantId = req.user.tenant_id || 1;
    const from = req.query.from ? String(req.query.from).trim() : '';
    const to = req.query.to ? String(req.query.to).trim() : '';
    const category = req.query.category ? String(req.query.category).trim() : '';
    const location = (await resolveScopedBranch(pool, req.user, req.query.location)) || '';
    const paymentStatus = req.query.payment_status ? String(req.query.payment_status).trim() : '';
    try {
        const params = [tenantId];
        const clauses = ['COALESCE(e.tenant_id, 1) = $1'];
        if (from) {
            params.push(`${from} 00:00:00`);
            clauses.push(`COALESCE(e.expense_date::timestamptz, e.created_at) >= $${params.length}`);
        }
        if (to) {
            params.push(`${to} 23:59:59.999`);
            clauses.push(`COALESCE(e.expense_date::timestamptz, e.created_at) <= $${params.length}`);
        }
        if (category) {
            params.push(category);
            clauses.push(`LOWER(COALESCE(e.category, '')) = LOWER($${params.length})`);
        }
        if (location) {
            params.push(location);
            clauses.push(`LOWER(COALESCE(e.store_location, '')) = LOWER($${params.length})`);
        }
        if (paymentStatus) {
            params.push(paymentStatus);
            clauses.push(`LOWER(COALESCE(e.payment_status, 'Due')) = LOWER($${params.length})`);
        }
        const r = await pool.query(
            `SELECT e.id, e.tenant_id, e.category, e.sub_category, e.amount, e.description,
                    e.expense_date, e.branch_id, e.store_location, e.reference_no,
                    e.expense_title, e.payment_to, e.expense_for, e.contact_name, e.contact_id,
                    e.document_name, (CASE WHEN COALESCE(e.document_data, '') <> '' THEN true ELSE false END) AS has_document,
                    e.tax_name, COALESCE(e.tax_amount, 0) AS tax_amount,
                    COALESCE(e.amount_paid, 0) AS amount_paid,
                    GREATEST(COALESCE(e.amount, 0) - COALESCE(e.amount_paid, 0), 0) AS payment_due,
                    COALESCE(NULLIF(e.payment_status, ''), CASE
                        WHEN COALESCE(e.amount_paid, 0) >= COALESCE(e.amount, 0) - 0.005 THEN 'Paid'
                        WHEN COALESCE(e.amount_paid, 0) > 0 THEN 'Partial'
                        ELSE 'Due'
                    END) AS payment_status,
                    e.paid_on, e.payment_method, e.payment_note,
                    COALESCE(e.is_refund, false) AS is_refund,
                    COALESCE(e.is_recurring, false) AS is_recurring,
                    COALESCE(e.recurring_interval, 0) AS recurring_interval,
                    COALESCE(e.recurring_interval_type, 'days') AS recurring_interval_type,
                    e.recurring_repetitions,
                    e.created_by, e.created_at,
                    COALESCE(u.name, u.username, 'Staff') AS created_by_name
             FROM expenses e
             LEFT JOIN users u ON u.id = e.created_by
             WHERE ${clauses.join(' AND ')}
             ORDER BY COALESCE(e.expense_date, e.created_at::date) DESC, e.id DESC`,
            params
        );
        res.json({ expenses: r.rows });
    } catch (err) {
        console.error('GET /api/expenses error:', err);
        res.status(500).json({ message: 'Failed to load expenses' });
    }
});

router.get('/api/expenses/:id/document', authenticateToken, async (req, res) => {
    await ensureExpensesSchema();
    const tenantId = req.user.tenant_id || 1;
    try {
        const r = await pool.query(
            'SELECT document_name, document_data FROM expenses WHERE id = $1 AND COALESCE(tenant_id, 1) = $2',
            [req.params.id, tenantId]
        );
        if (!r.rows.length || !r.rows[0].document_data) {
            return res.status(404).json({ message: 'Document not found' });
        }
        res.json({ document_name: r.rows[0].document_name, document_data: r.rows[0].document_data });
    } catch (err) {
        res.status(500).json({ message: 'Failed to load document' });
    }
});

router.post('/api/expenses', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('expenses', 'create'), async (req, res) => {
    await ensureExpensesSchema();
    const tenantId = req.user.tenant_id || 1;
    const body = req.body || {};
    const numAmt = Number(body.amount);
    const storeLocation = String(body.store_location || req.user.store_location || '').trim();
    if (!storeLocation) {
        return res.status(400).json({ message: 'Business Location is required' });
    }
    if (!Number.isFinite(numAmt) || numAmt <= 0) {
        return res.status(400).json({ message: 'A valid positive Total amount is required' });
    }
    const docErr = validateAttachment(body.document_name, body.document_data);
    if (docErr) return res.status(400).json({ message: docErr });

    const isRecurring = Boolean(body.is_recurring);
    const recInterval = isRecurring ? Number(body.recurring_interval || 0) : 0;
    const recType = ['days', 'months', 'years'].includes(String(body.recurring_interval_type || '').toLowerCase())
        ? String(body.recurring_interval_type).toLowerCase()
        : 'days';
    if (isRecurring && (!Number.isFinite(recInterval) || recInterval <= 0)) {
        return res.status(400).json({ message: 'Recurring interval must be a positive number' });
    }
    const recReps = (isRecurring && body.recurring_repetitions !== '' && body.recurring_repetitions != null)
        ? Math.max(1, parseInt(body.recurring_repetitions, 10) || 0)
        : null;

    const amountPaid = Math.max(0, Number(body.amount_paid || 0));
    const paymentStatus = computePaymentStatus(numAmt, amountPaid);
    const taxAmount = Math.max(0, Number(body.tax_amount || 0));

    let refNo = String(body.reference_no || '').trim();
    if (!refNo) {
        const y = new Date().getFullYear();
        const rand = String(Math.floor(1000 + Math.random() * 9000));
        refNo = `EP${y}/${rand}`;
    }

    const expDate = body.expense_date ? String(body.expense_date).slice(0, 10) : null;
    const paidOn = amountPaid > 0 ? (body.paid_on || new Date().toISOString()) : null;
    const categoryVal = String(body.category || 'General').trim() || 'General';

    try {
        const branchId = req.user.store_id || (await mainBranchId(pool, tenantId));
        const r = await pool.query(
            `INSERT INTO expenses (
                tenant_id, category, sub_category, amount, description, expense_date,
                branch_id, store_location, reference_no, expense_title, payment_to,
                expense_for, contact_name, contact_id, document_name, document_data,
                tax_name, tax_amount, amount_paid, payment_status, paid_on,
                payment_method, payment_note, is_refund, is_recurring,
                recurring_interval, recurring_interval_type, recurring_repetitions, created_by
             ) VALUES (
                $1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE),
                $7, $8, $9, $10, $11,
                $12, $13, $14, $15, $16,
                $17, $18, $19, $20, $21,
                $22, $23, $24, $25,
                $26, $27, $28, $29
             ) RETURNING *`,
            [
                tenantId,
                categoryVal,
                String(body.sub_category || '').trim(),
                numAmt,
                String(body.description || '').trim(),
                expDate,
                branchId,
                storeLocation,
                refNo,
                String(body.expense_title || '').trim(),
                String(body.payment_to || '').trim(),
                String(body.expense_for || '').trim(),
                String(body.contact_name || '').trim(),
                body.contact_id ? Number(body.contact_id) : null,
                String(body.document_name || '').trim(),
                String(body.document_data || ''),
                String(body.tax_name || '').trim(),
                taxAmount,
                amountPaid,
                paymentStatus,
                paidOn,
                String(body.payment_method || '').trim(),
                String(body.payment_note || '').trim(),
                Boolean(body.is_refund),
                isRecurring,
                recInterval,
                recType,
                recReps,
                req.user.id || null
            ]
        );
        await logActivity(req, 'EXPENSE_CREATED', {
            id: r.rows[0].id,
            reference_no: r.rows[0].reference_no || '',
            expense_title: r.rows[0].expense_title || '',
            category: r.rows[0].category,
            amount: numAmt,
            amount_paid: amountPaid,
            payment_status: paymentStatus,
            store_location: storeLocation
        });
        res.status(201).json({ success: true, expense: r.rows[0] });
    } catch (err) {
        console.error('POST /api/expenses error:', err);
        res.status(500).json({ message: 'Failed to record expense' });
    }
});

router.post('/api/expenses/:id/payment', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('expenses', 'edit'), async (req, res) => {
    await ensureExpensesSchema();
    const tenantId = req.user.tenant_id || 1;
    const { amount, paid_on, payment_method = 'Cash', payment_note = '' } = req.body || {};
    const addAmt = Number(amount);
    if (!Number.isFinite(addAmt) || addAmt <= 0) {
        return res.status(400).json({ message: 'Payment amount must be greater than zero' });
    }
    try {
        const cur = await pool.query(
            'SELECT * FROM expenses WHERE id = $1 AND COALESCE(tenant_id, 1) = $2',
            [req.params.id, tenantId]
        );
        if (!cur.rows.length) return res.status(404).json({ message: 'Expense not found' });
        const exp = cur.rows[0];
        const total = Number(exp.amount || 0);
        const newPaid = Math.min(total, Number(exp.amount_paid || 0) + addAmt);
        const status = computePaymentStatus(total, newPaid);
        const r = await pool.query(
            `UPDATE expenses
             SET amount_paid = $1, payment_status = $2, paid_on = COALESCE($3::timestamptz, NOW()),
                 payment_method = $4, payment_note = CASE WHEN $5 <> '' THEN $5 ELSE payment_note END
             WHERE id = $6 AND COALESCE(tenant_id, 1) = $7
             RETURNING *`,
            [newPaid, status, paid_on || null, String(payment_method || 'Cash'), String(payment_note || '').trim(), req.params.id, tenantId]
        );
        await logActivity(req, 'EXPENSE_PAYMENT_ADDED', {
            id: exp.id,
            reference_no: exp.reference_no || '',
            added_amount: addAmt,
            amount_paid: newPaid,
            payment_status: status
        });
        res.json({ success: true, expense: r.rows[0] });
    } catch (err) {
        console.error('POST /api/expenses/:id/payment error:', err);
        res.status(500).json({ message: 'Failed to record payment' });
    }
});

router.delete('/api/expenses/:id', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('expenses', 'delete'), async (req, res) => {
    await ensureExpensesSchema();
    const tenantId = req.user.tenant_id || 1;
    try {
        const r = await pool.query('DELETE FROM expenses WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 RETURNING *', [req.params.id, tenantId]);
        if (!r.rows.length) return res.status(404).json({ message: 'Expense not found' });
        const del = r.rows[0];
        await logActivity(req, 'EXPENSE_DELETED', {
            id: del.id,
            reference_no: del.reference_no || '',
            category: del.category || '',
            amount: Number(del.amount || 0),
            description: del.description || '',
            store_location: del.store_location || ''
        });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: 'Failed to delete expense' });
    }
});

module.exports = router;
