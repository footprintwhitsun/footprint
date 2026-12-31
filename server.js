require('dotenv').config({ path: require('path').join(__dirname, '.env') });

// Handle unhandled promise rejections & uncaught exceptions at the VERY TOP
process.on('unhandledRejection', (err) => {
    console.error('CRITICAL: Unhandled Rejection:', err);
    console.error('Stack:', err?.stack || 'No stack trace');
    // Keep server running - just log the error
});

process.on('uncaughtException', (err) => {
    console.error('CRITICAL: Uncaught Exception:', err);
    console.error('Stack:', err?.stack || 'No stack trace');
    // Keep server running - just log the error
});

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const PDFDocument = require('pdfkit');
const crypto = require('crypto');
const { randomUUID: uuidv4 } = crypto;
const fs = require('fs');
const { pool, adminPool, dbConfigured, tenantContext, missingConfigKeys, setRlsBootstrapComplete } = require('./db/pool');
const { DEFAULT_BRANCH_NAME, toQty, loadBranch, mainBranchId, mainBranchName, resolveStockKey } = require('./services/branches');
const figures = require('./services/figures');
const { PgRateLimitStore, hit: hitCounter, clearHits } = require('./services/shared-state');
const {
    JWT_SECRET,
    SESSION_SECRET,
    tokenBlacklist,
    revokeToken,
    PAGE_ROLES,
    MANAGER_ROLES,
    userTenantScope,
    authenticateToken,
    requireRole,
    requirePermission,
    guardPageRoute,
    makeSessionMarker,
    bearerFromHeader
} = require('./middleware/auth');

// What the browser receives as its "token" after login. By default a session marker (the real JWT stays on the
// server and the httpOnly session cookie authenticates). Scripts that really need the bearer token can send
// the header X-Token-Mode: bearer.
const tokenForClient = (req, payload, jwtToken) =>
    (String(req.headers['x-token-mode'] || '').toLowerCase() === 'bearer' ? jwtToken : makeSessionMarker(payload));
// Secrets: a production server must not start with a placeholder or a short secret.
(function checkSecrets() {
    const placeholders = ['footprint-secure-secret-key-2025', 'okwesiwa-dev-jwt-secret-local-only', 'okwesiwa-dev-session-secret-local-only', 'change_this_to_a_random_secret_string'];
    const problems = [];
    for (const [name, value] of [['JWT_SECRET', JWT_SECRET], ['SESSION_SECRET', SESSION_SECRET]]) {
        if (placeholders.includes(value)) problems.push(`${name} is a placeholder value that is published with the project`);
        else if (String(value).length < 32) problems.push(`${name} is shorter than 32 characters`);
    }
    if (!problems.length) return;
    const message = 'Insecure secrets: ' + problems.join('; ') + '. Generate new ones, for example: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"';
    if (process.env.NODE_ENV === 'production') { console.error('FATAL: ' + message); process.exit(1); }
    console.warn('WARNING: ' + message);
})();

// Errors that escape a handler are logged in one machine-readable line so they can be found and alerted on.
process.on('unhandledRejection', (reason) => {
    console.error(JSON.stringify({ level: 'error', event: 'unhandledRejection', message: reason && reason.message ? reason.message : String(reason), stack: reason && reason.stack ? String(reason.stack).split('\n').slice(0, 4).join(' | ') : undefined, at: new Date().toISOString() }));
});

const path = require('path');
const axios = require('axios');
const https = require('https');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
const security = require('./security');
const multer = require('multer');
const xlsx = require('xlsx');

const faviconPath = path.join(__dirname, 'logo.png');

const app = express();
app.set('trust proxy', 1);
const compression = require('compression');
app.use(compression());
// Override port 5000 to 5001 to avoid macOS AirPlay conflict
const port = (process.env.PORT && process.env.PORT !== '5000') ? process.env.PORT : 8080;

// Configure Multer for memory storage with upload size limit (5 MB) & spreadsheet/CSV allowlist
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const name = String(file.originalname || '').toLowerCase();
        if (/\.(csv|xlsx|xls)$/.test(name)) return cb(null, true);
        return cb(new Error('Only .csv, .xlsx, and .xls files are allowed'));
    }
});

// Serve favicon if user has added favicon.ico or logo.png
app.get(['/favicon.ico', '/favicon.png'], (req, res) => {
    const icoPath = path.join(__dirname, 'favicon.ico');
    if (req.path === '/favicon.ico' && fs.existsSync(icoPath)) return res.sendFile(icoPath);
    if (fs.existsSync(faviconPath)) return res.sendFile(faviconPath);
    return res.status(204).end();
});
app.get('/manifest.json', (req, res) => {
    res.sendFile(path.join(__dirname, 'manifest.json'));
});

// Shared PostgreSQL pool & RLS context live in ./db/pool (imported above).

// Audit Logging Helper
// Read-only VIEW_* events are recorded at most once per user+action per minute: the audit trail still shows
// who looked at what, without an extra database write on the critical path of every page load.
const recentViewLogs = new Map();
const VIEW_LOG_INTERVAL_MS = 60 * 1000;
async function logActivity(req, action, details = {}) {
    try {
        const userId = req.user?.id || req.session?.user?.id || null;
        if (typeof action === 'string' && action.startsWith('VIEW_')) {
            const key = userId + '|' + action;
            const now = Date.now();
            const last = recentViewLogs.get(key);
            if (last && now - last < VIEW_LOG_INTERVAL_MS) return;
            recentViewLogs.set(key, now);
            if (recentViewLogs.size > 5000) {
                for (const [k, t] of recentViewLogs) if (now - t > VIEW_LOG_INTERVAL_MS) recentViewLogs.delete(k);
            }
        }
        const tenantId = req.user?.tenant_id || req.session?.user?.tenant_id || 1;
        const ip = req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || '0.0.0.0';
        const payload = (details && typeof details === 'object' && !Array.isArray(details))
            ? {
                actor_name: req.user?.name || req.user?.username || undefined,
                actor_role: req.user?.role || undefined,
                branch: details.store_location || details.branch || req.user?.store_location || undefined,
                ...details
            }
            : { value: details };
        await pool.query(
            'INSERT INTO activity_logs (tenant_id, user_id, action, details, ip_address) VALUES ($1, $2, $3, $4, $5)',
            [tenantId, userId, action, payload, ip]  // Don't stringify for JSONB column
        );
    } catch (err) {
        console.error('Audit Log Error:', err.message);
    }
}

// A company document (proforma / sales invoice) is visible to users of its own company, and to staff of the
// tenant that owns that company. Everyone else gets "not found".
const COMPANY_DOC_TABLES = new Set(['proforma_invoices', 'sales_invoices']);
async function companyDocAllowed(req, table, id, db) {
    if (!COMPANY_DOC_TABLES.has(table)) return false;
    const runner = db || pool;
    const role = String(req.user?.role || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    const tenantId = req.user?.tenant_id || 1;
    if (role === 'business_client' || role === 'company' || req.user?.type === 'company') {
        let companyId = req.user.company_id;
        if (!companyId) {
            const r = await runner.query('SELECT company_id FROM company_users WHERE id = $1', [req.user.id]);
            companyId = r.rows[0]?.company_id;
        }
        if (!companyId) return false;
        const r = await runner.query(`SELECT 1 FROM ${table} WHERE id = $1 AND company_id = $2`, [id, companyId]);
        return r.rows.length > 0;
    }
    const r = await runner.query(
        `SELECT 1 FROM ${table} d JOIN companies c ON c.id = d.company_id WHERE d.id = $1 AND COALESCE(c.tenant_id, 1) = $2`,
        [id, tenantId]
    );
    return r.rows.length > 0;
}

// A stock take is scoped to a tenant through its branch.
async function stockTakeInTenant(db, id, tenantId, lock) {
    const r = await db.query(
        `SELECT st.id, st.status, st.branch_id FROM stock_takes st
         LEFT JOIN branches b ON b.id = st.branch_id
         WHERE st.id = $1 AND COALESCE(b.tenant_id, 1) = $2${lock ? ' FOR UPDATE OF st' : ''}`,
        [id, tenantId]
    );
    return r.rows[0] || null;
}

// Helper to resolve stock for a branch with exact, case-insensitive, and fuzzy alias matching (consistent with CEO portal)
function resolveBranchStockFromLevels(levels, candidates) {
    if (!levels) return 0;
    let levelsObj = levels;
    if (typeof levels === 'string') {
        try { levelsObj = JSON.parse(levels || '{}'); } catch (e) { return 0; }
    }
    if (typeof levelsObj !== 'object' || levelsObj === null) return 0;

    const candList = (Array.isArray(candidates) ? candidates : [candidates]).filter(Boolean);
    if (candList.length === 0) return 0;

    const keys = Object.keys(levelsObj);
    if (keys.length === 0) return 0;

    let stockVal = null;

    for (const cand of candList) {
        if (!cand) continue;
        const candTrim = String(cand).trim();
        const candLower = candTrim.toLowerCase();

        // 1. Exact match
        let key = keys.find(k => k === candTrim);
        // 2. Case-insensitive exact match
        if (!key) key = keys.find(k => k.trim().toLowerCase() === candLower);
        // 3. Substring/fuzzy fallback (e.g. 'OKWESIWA CO LTD Ent Dzorwulu' <-> 'Dzorwulu')
        if (!key) key = keys.find(k => {
            const kl = k.trim().toLowerCase();
            return kl.includes(candLower) || candLower.includes(kl);
        });

        if (key !== undefined && levelsObj[key] !== undefined && levelsObj[key] !== null) {
            const val = Number(levelsObj[key]);
            if (!isNaN(val)) {
                if (stockVal === null) {
                    stockVal = val;
                } else if (stockVal === 0 && val !== 0) {
                    stockVal = val;
                } else if (val < 0) {
                    stockVal = val; // Prioritize negative stock
                } else if (val > stockVal && stockVal >= 0) {
                    stockVal = val;
                }
            }
        }
    }

    return stockVal !== null ? stockVal : 0;
}

// Initialize/Migrate Database Schema
async function initDb() {
    // schema bootstrap runs as the owner role (the same pool when DATABASE_URL_ADMIN is not set)
    const pool = adminPool;
    if (!pool) {
        console.warn('initDb skipped: No database pool configured');
        return;
    }
    try {
        if (process.env.VERCEL) {
            try {
                const fastCheck = await pool.query(`
                    SELECT
                        to_regclass('public.users') IS NOT NULL AS has_users,
                        to_regclass('public.gl_accounts') IS NOT NULL AS has_gl,
                        to_regclass('public.payroll_runs') IS NOT NULL AS has_payroll,
                        EXISTS (
                            SELECT 1 FROM information_schema.columns
                            WHERE table_name = 'delivery_notes' AND column_name = 'store_location'
                        ) AS has_dn_loc
                `);
                const row = fastCheck.rows[0] || {};
                if (row.has_users && row.has_gl && row.has_payroll && row.has_dn_loc) {
                    console.log('Database schema up-to-date (fast boot)');
                    return;
                }
            } catch (_) {
                // Fall through to full schema bootstrap
            }
        }
        await pool.query(`
            -- SaaS Multitenancy Table
            CREATE TABLE IF NOT EXISTS tenants (
                id SERIAL PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                subscription_status VARCHAR(50) DEFAULT 'Active',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            INSERT INTO tenants (id, name) VALUES (1, 'Default System Business') ON CONFLICT (id) DO NOTHING;

            -- users must exist before tables that reference it (proforma_invoices.created_by etc.),
            -- otherwise startup fails on a brand-new database. Columns are added further down.
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                email VARCHAR(255) UNIQUE NOT NULL,
                password VARCHAR(255) NOT NULL,
                name VARCHAR(255),
                role VARCHAR(50),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            
            -- Company Portal Core Tables
            CREATE TABLE IF NOT EXISTS companies (
                id SERIAL PRIMARY KEY,
                tenant_id INTEGER REFERENCES tenants(id) DEFAULT 1,
                name VARCHAR(255) NOT NULL,
                tax_id VARCHAR(50),
                phone VARCHAR(50),
                email VARCHAR(255),
                address TEXT,
                registration_number VARCHAR(100),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            ALTER TABLE companies ADD COLUMN IF NOT EXISTS registration_number VARCHAR(100);
            ALTER TABLE companies ADD COLUMN IF NOT EXISTS tenant_id INTEGER REFERENCES tenants(id) DEFAULT 1;
            UPDATE companies SET tenant_id = 1 WHERE tenant_id IS NULL;
        `);

        // Force explicit separate creation for company_users to prevent transaction pooling drops
        await pool.query(`
            CREATE TABLE IF NOT EXISTS company_users (
                id SERIAL PRIMARY KEY,
                company_id INTEGER REFERENCES companies(id),
                company_name VARCHAR(255),
                contact_person VARCHAR(100),
                email VARCHAR(255) UNIQUE NOT NULL,
                password VARCHAR(255) NOT NULL,
                phone VARCHAR(50),
                address TEXT,
                status VARCHAR(20) DEFAULT 'Active',
                role VARCHAR(50) DEFAULT 'business_client',
                tenant_id INT REFERENCES tenants(id) DEFAULT 1,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS proforma_invoices (
                id SERIAL PRIMARY KEY,
                company_id INTEGER REFERENCES companies(id),
                invoice_number VARCHAR(100) UNIQUE NOT NULL,
                issue_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                expiry_date TIMESTAMP,
                subtotal DECIMAL(12,2),
                markup_type VARCHAR(20),
                markup_value DECIMAL(12,2),
                markup_amount DECIMAL(12,2),
                discount_type VARCHAR(20),
                discount_value DECIMAL(12,2),
                discount_amount DECIMAL(12,2),
                tax_amount DECIMAL(12,2) DEFAULT 0,
                total_amount DECIMAL(12,2),
                notes TEXT,
                status VARCHAR(20) DEFAULT 'Sent',
                payment_method VARCHAR(50),
                created_by INTEGER REFERENCES users(id),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS proforma_invoice_items (
                id SERIAL PRIMARY KEY,
                proforma_id INTEGER REFERENCES proforma_invoices(id) ON DELETE CASCADE,
                product_id INTEGER,
                barcode VARCHAR(50),
                product_name VARCHAR(255) NOT NULL,
                quantity DECIMAL(12,2) NOT NULL,
                unit_price DECIMAL(12,2) NOT NULL,
                line_total DECIMAL(12,2) NOT NULL
            );

            CREATE TABLE IF NOT EXISTS company_transactions (
                id SERIAL PRIMARY KEY,
                company_id INTEGER REFERENCES companies(id),
                invoice_id INTEGER,
                transaction_type VARCHAR(50),
                amount DECIMAL(12,2),
                created_by INTEGER REFERENCES users(id),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS sales_invoices (
                id SERIAL PRIMARY KEY,
                company_id INTEGER REFERENCES companies(id),
                proforma_id INTEGER REFERENCES proforma_invoices(id),
                invoice_number VARCHAR(100) UNIQUE NOT NULL,
                issue_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                due_date TIMESTAMP,
                subtotal DECIMAL(12,2),
                markup_type VARCHAR(20),
                markup_value DECIMAL(12,2),
                markup_amount DECIMAL(12,2),
                discount_type VARCHAR(20),
                discount_value DECIMAL(12,2),
                discount_amount DECIMAL(12,2),
                tax_amount DECIMAL(12,2) DEFAULT 0,
                paid_amount DECIMAL(12,2) DEFAULT 0,
                total_amount DECIMAL(12,2),
                notes TEXT,
                payment_method VARCHAR(50),
                status VARCHAR(20) DEFAULT 'Unpaid',
                created_by INTEGER REFERENCES users(id),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS sales_invoice_items (
                id SERIAL PRIMARY KEY,
                invoice_id INTEGER REFERENCES sales_invoices(id) ON DELETE CASCADE,
                product_id INTEGER,
                barcode VARCHAR(50),
                product_name VARCHAR(255) NOT NULL,
                quantity DECIMAL(12,2) NOT NULL,
                unit_price DECIMAL(12,2) NOT NULL,
                line_total DECIMAL(12,2) NOT NULL
            );

            -- Ensure barcode and product_id columns exist for migrations
            ALTER TABLE proforma_invoice_items ADD COLUMN IF NOT EXISTS product_id INTEGER;
            ALTER TABLE proforma_invoice_items ADD COLUMN IF NOT EXISTS barcode VARCHAR(50);
            ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS product_id INTEGER;
            ALTER TABLE sales_invoice_items ADD COLUMN IF NOT EXISTS barcode VARCHAR(50);

            -- Ensure tax columns exist for migrations
            ALTER TABLE proforma_invoices ADD COLUMN IF NOT EXISTS tax_amount DECIMAL(12,2) DEFAULT 0;
            ALTER TABLE proforma_invoices ADD COLUMN IF NOT EXISTS tax_details JSONB;
            ALTER TABLE proforma_invoices ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50);
            ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50);
            ALTER TABLE proforma_invoices ADD COLUMN IF NOT EXISTS client_name VARCHAR(255);
            ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS tax_amount DECIMAL(12,2) DEFAULT 0;
            ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS tax_details JSONB;
            ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS client_name VARCHAR(255);
            ALTER TABLE proforma_invoices ADD COLUMN IF NOT EXISTS customer_id INT;
            ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS customer_id INT;

            CREATE TABLE IF NOT EXISTS product_batches (
                id SERIAL PRIMARY KEY,
                product_barcode VARCHAR(255),
                batch_number VARCHAR(255),
                expiry_date DATE,
                quantity INT DEFAULT 0,
                quantity_available INT DEFAULT 0,
                quantity_received INT DEFAULT 0,
                branch_id INT DEFAULT 1,
                status VARCHAR(50) DEFAULT 'Active',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            ALTER TABLE product_batches ADD COLUMN IF NOT EXISTS quantity INT DEFAULT 0;
            ALTER TABLE product_batches ADD COLUMN IF NOT EXISTS quantity_available INT DEFAULT 0;
            ALTER TABLE product_batches ADD COLUMN IF NOT EXISTS quantity_received INT DEFAULT 0;
            ALTER TABLE product_batches ADD COLUMN IF NOT EXISTS branch_id INT DEFAULT 1;
            ALTER TABLE product_batches ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'Active';
            
            -- Fix existing data
            UPDATE product_batches SET quantity_available = quantity WHERE quantity_available = 0 AND quantity > 0;
            UPDATE product_batches SET branch_id = 1 WHERE branch_id IS NULL;

            -- Create Branches Table
            CREATE TABLE IF NOT EXISTS branches (
                id SERIAL PRIMARY KEY,
                name VARCHAR(100) NOT NULL,
                location VARCHAR(255),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            
            -- Sync branches_id_seq with the actual max id to prevent duplicate key errors
            SELECT setval(pg_get_serial_sequence('branches', 'id'), COALESCE((SELECT MAX(id) FROM branches), 0) + 1, false);

            -- Create Products Table if not exists
            CREATE TABLE IF NOT EXISTS products (
                id SERIAL PRIMARY KEY,
                barcode VARCHAR(50) NOT NULL,
                name VARCHAR(255) NOT NULL,
                category VARCHAR(100),
                price DECIMAL(10,2) NOT NULL,
                cost_price DECIMAL(10,2) DEFAULT 0,
                selling_unit VARCHAR(50) DEFAULT 'Unit',
                packaging_unit VARCHAR(50) DEFAULT 'Box',
                conversion_rate DECIMAL(10,2) DEFAULT 1,
                reorder_level INTEGER DEFAULT 10,
                track_batch BOOLEAN DEFAULT TRUE,
                track_expiry BOOLEAN DEFAULT FALSE,
                stock_levels JSONB,
                stock INTEGER DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            
            -- Hardware migration: Ensure track_expiry defaults to FALSE and existing hardware items do not require expiry
            ALTER TABLE products ALTER COLUMN track_expiry SET DEFAULT FALSE;
            
            -- Add unique constraint on barcode+name combination (not just barcode)
            -- First check for and handle any existing duplicates
            DO $$ 
            DECLARE
                dup_count INTEGER;
            BEGIN
                -- Count duplicates
                SELECT COUNT(*) INTO dup_count
                FROM (
                    SELECT barcode, name 
                    FROM products 
                    GROUP BY barcode, name 
                    HAVING COUNT(*) > 1
                ) dups;
                
                -- If no duplicates, proceed with constraint change
                IF dup_count = 0 THEN
                    -- Drop the old barcode primary key constraint only if it is NOT already on (id)
                    IF EXISTS (
                        SELECT 1
                        FROM pg_constraint con
                        JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY(con.conkey)
                        WHERE con.conrelid = 'products'::regclass
                          AND con.conname = 'products_pkey'
                          AND att.attname <> 'id'
                    ) THEN
                        ALTER TABLE products DROP CONSTRAINT products_pkey CASCADE;
                    END IF;
                    IF NOT EXISTS (
                        SELECT 1 FROM pg_constraint
                        WHERE conrelid = 'products'::regclass AND contype = 'p'
                    ) THEN
                        ALTER TABLE products ADD CONSTRAINT products_pkey PRIMARY KEY (id);
                    END IF;
                    ALTER TABLE products DROP CONSTRAINT IF EXISTS products_barcode_name_key CASCADE;
                    
                    -- Drop old hard constraint if it exists, replace with partial index
                    -- Partial index allows re-adding a product after it has been soft-deleted
                    ALTER TABLE products DROP CONSTRAINT IF EXISTS products_tenant_barcode_name_key CASCADE;
                    ALTER TABLE products DROP CONSTRAINT IF EXISTS products_barcode_name_key CASCADE;
                    -- Ensure deleted_at column exists BEFORE creating the partial index that references it
                    ALTER TABLE products ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;
                    ALTER TABLE products ADD COLUMN IF NOT EXISTS tenant_id INT DEFAULT 1;
                    -- Drop old index (may have wrong definition) and recreate with barcode+name
                    DROP INDEX IF EXISTS products_barcode_active_idx;
                    CREATE UNIQUE INDEX IF NOT EXISTS products_barcode_active_idx
                        ON products(tenant_id, barcode, name) WHERE deleted_at IS NULL AND barcode IS NOT NULL AND barcode != '';
                ELSE
                    -- Skip if duplicates exist - keep existing structure
                    RAISE NOTICE 'Skipping unique index creation - % duplicate (barcode,name) pairs found', dup_count;
                END IF;
            END $$;

            -- the main-branch lookups below need these branch columns (they are also added further down on older databases)
            ALTER TABLE branches ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE branches ADD COLUMN IF NOT EXISTS is_main BOOLEAN DEFAULT FALSE;
            ALTER TABLE branches ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

            -- 1. Initialize stock_levels from stock if missing (Legacy support)
            -- (the key is the tenant's own main branch name; 'Main Warehouse' only if the tenant has no branch)
            UPDATE products 
            SET stock_levels = jsonb_build_object(
                COALESCE((SELECT b.name FROM branches b
                          WHERE COALESCE(b.tenant_id, 1) = COALESCE(products.tenant_id, 1) AND b.deleted_at IS NULL
                          ORDER BY b.is_main DESC NULLS LAST, b.id ASC LIMIT 1), 'Main Warehouse'),
                stock)
            WHERE (stock_levels IS NULL OR stock_levels = '{}'::jsonb) AND stock > 0;

            -- 2. Force sync total stock from stock_levels (Ensures Dashboard KPI is accurate)
            -- NUMERIC (stock can be fractional), and only products that actually have levels: a product with none keeps its stock
            UPDATE products 
            SET stock = (
                SELECT COALESCE(SUM(value::numeric), 0) 
                FROM jsonb_each_text(COALESCE(stock_levels, '{}'::jsonb))
            )
            WHERE stock_levels IS NOT NULL AND stock_levels <> '{}'::jsonb;

            -- Create Users Table if not exists
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                email VARCHAR(255) UNIQUE NOT NULL,
                password VARCHAR(255) NOT NULL,
                name VARCHAR(255),
                role VARCHAR(50),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Ensure users table has all required columns for Staff Management
            ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(100) UNIQUE;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(50);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS employee_id VARCHAR(50) UNIQUE;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'Active';
            ALTER TABLE users ADD COLUMN IF NOT EXISTS store_location VARCHAR(100);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS store_id INT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token VARCHAR(255);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_expiry TIMESTAMPTZ;

            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1
                    FROM information_schema.columns
                    WHERE table_name = 'users'
                      AND column_name = 'reset_token_expiry'
                      AND data_type = 'timestamp without time zone'
                ) THEN
                    ALTER TABLE users
                        ALTER COLUMN reset_token_expiry
                        TYPE TIMESTAMPTZ
                        USING reset_token_expiry AT TIME ZONE 'UTC';
                END IF;
            END $$;

            -- Update existing users to have Active status if null
            UPDATE users SET status = 'Active' WHERE status IS NULL;
            
            -- Normalize existing emails and roles to lowercase to prevent case-sensitivity issues
            UPDATE users SET email = LOWER(email), role = LOWER(role);

            -- Ensure reorder_level has default
            UPDATE products SET reorder_level = 10 WHERE reorder_level IS NULL;

            /* Create Promotions Table if not exists */
            CREATE TABLE IF NOT EXISTS promotions (
                id SERIAL PRIMARY KEY,
                code VARCHAR(50) UNIQUE NOT NULL,
                discount_percentage DECIMAL(5,2) NOT NULL,
                total_discounted DECIMAL(10,2) DEFAULT 0.00,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            
            -- Ensure total_discounted column exists
           ALTER TABLE promotions ADD COLUMN IF NOT EXISTS total_discounted DECIMAL(10,2) DEFAULT 0.00;
           ALTER TABLE promotions ADD COLUMN IF NOT EXISTS branch_id INT;

           /* Create Promotion Usage Table for Branch Specific Tracking */
           CREATE TABLE IF NOT EXISTS promotion_usage (
                id SERIAL PRIMARY KEY,
                promotion_code VARCHAR(50),
                branch_id INT,
                total_discounted DECIMAL(10,2) DEFAULT 0.00,
                UNIQUE(promotion_code, branch_id)
           );

           -- Create Categories Table
            CREATE TABLE IF NOT EXISTS categories (
                id SERIAL PRIMARY KEY,
                name VARCHAR(100) NOT NULL,
                description TEXT,
                branch_id INT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            
            -- Ensure unique constraint on name + branch for categories to support ON CONFLICT
            DO $$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'categories_name_branch_id_key') THEN
                    ALTER TABLE categories ADD CONSTRAINT categories_name_branch_id_key UNIQUE (name, branch_id);
                END IF;
            END $$;

            -- Create Suppliers Table
            CREATE TABLE IF NOT EXISTS suppliers (
                id SERIAL PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                contact_person VARCHAR(100),
                phone VARCHAR(50),
                email VARCHAR(255),
                address TEXT,
                rating INTEGER DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Create Purchase Orders Table
            CREATE TABLE IF NOT EXISTS purchase_orders (
                id SERIAL PRIMARY KEY,
                supplier_id INTEGER,
                status VARCHAR(50) DEFAULT 'Pending',
                total_amount DECIMAL(10, 2) DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS reference_no VARCHAR(80);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS purchase_date DATE;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30) DEFAULT 'Unpaid';
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(40);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS discount_type VARCHAR(20) DEFAULT 'none';
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS discount_input NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS tax_id VARCHAR(64);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS tax_name VARCHAR(80);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(6,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS shipping_details TEXT;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS shipping_cost NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS pay_term_number INTEGER;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS pay_term_type VARCHAR(20);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS paid_on TIMESTAMP;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_note TEXT;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS document_name VARCHAR(255);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS document_mime VARCHAR(120);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS document_data TEXT;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS notes TEXT;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS created_by INTEGER;

            -- Create Purchase Order Items Table
            CREATE TABLE IF NOT EXISTS purchase_order_items (
                id SERIAL PRIMARY KEY,
                po_id INTEGER REFERENCES purchase_orders(id) ON DELETE CASCADE,
                product_barcode VARCHAR(50),
                quantity NUMERIC(12, 3) NOT NULL,
                unit_cost DECIMAL(10, 2) NOT NULL
            );
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS unit_cost_before_discount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS discount_percent NUMERIC(6,2) DEFAULT 0;
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS profit_margin NUMERIC(8,2) DEFAULT 0;
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS selling_price NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS line_total NUMERIC(12,2) DEFAULT 0;

            -- Create Transactions Table
            CREATE TABLE IF NOT EXISTS transactions (
                id SERIAL PRIMARY KEY,
                user_id INTEGER,
                store_location VARCHAR(100),
                total_amount DECIMAL(10, 2),
                original_total DECIMAL(10, 2),
                current_total DECIMAL(10, 2),
                payment_method VARCHAR(50),
                receipt_number VARCHAR(100),
                items JSONB,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS tax_breakdown JSONB;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS original_total DECIMAL(10, 2);
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS current_total DECIMAL(10, 2);
            -- the dashboard reads this column, so it must exist from boot (a POS route used to be the only thing creating it)
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS balance_due DECIMAL(12,2) DEFAULT 0.00;

            CREATE TABLE IF NOT EXISTS refunds (
                id SERIAL PRIMARY KEY,
                transaction_id INTEGER REFERENCES transactions(id),
                original_receipt_number VARCHAR(100),
                refund_receipt_number VARCHAR(100),
                refund_amount DECIMAL(10, 2),
                payment_method VARCHAR(50),
                processed_by INTEGER,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

           -- Add branch_id to other inventory tables for isolation
           ALTER TABLE categories ADD COLUMN IF NOT EXISTS branch_id INT;
           ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS branch_id INT;
           ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS branch_id INT;

            -- Ensure transactions table has status column
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'completed';
            UPDATE transactions SET status = 'completed' WHERE status IS NULL;
            
            -- Add return tracking columns
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS is_return BOOLEAN DEFAULT FALSE;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS original_transaction_id INTEGER;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS return_items JSONB;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS has_returns BOOLEAN DEFAULT FALSE;
            
            -- Create Customers Table
            CREATE TABLE IF NOT EXISTS customers (
                id SERIAL PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                phone VARCHAR(50),
                email VARCHAR(255),
                credit_limit DECIMAL(10,2) DEFAULT 0.00,
                current_balance DECIMAL(10,2) DEFAULT 0.00,
                account_number VARCHAR(10) UNIQUE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            ALTER TABLE customers ADD COLUMN IF NOT EXISTS account_number VARCHAR(10) UNIQUE;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS customer_id INT;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS customer_name VARCHAR(255);
            ALTER TABLE customers ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'Active';
            ALTER TABLE customers ADD COLUMN IF NOT EXISTS created_by INT;

            ALTER TABLE customers ADD COLUMN IF NOT EXISTS pending_credit_limit DECIMAL(12, 2);

            -- Create Shifts Table
            CREATE TABLE IF NOT EXISTS shifts (
                id SERIAL PRIMARY KEY,
                user_id INTEGER NOT NULL,
                start_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                end_time TIMESTAMP,
                start_cash DECIMAL(10,2) DEFAULT 0,
                end_cash DECIMAL(10,2),
                notes TEXT,
                status VARCHAR(20) DEFAULT 'open'
            );

            -- Create Customer Payments Table (For Statement Generation)
            CREATE TABLE IF NOT EXISTS customer_payments (
                id SERIAL PRIMARY KEY,
                customer_id INTEGER REFERENCES customers(id),
                amount DECIMAL(10, 2) NOT NULL,
                payment_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                recorded_by INTEGER
            );

            -- Durable idempotency claims. An in-process Map cannot protect replays: on
            -- serverless each invocation has its own memory, and concurrent same-key requests
            -- both pass an in-memory check before either writes.
            CREATE TABLE IF NOT EXISTS idempotency_claims (
                key TEXT PRIMARY KEY,
                user_id INTEGER,
                receipt_number TEXT,
                transaction_id INTEGER,
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
            ALTER TABLE idempotency_claims ADD COLUMN IF NOT EXISTS fingerprint TEXT;
        `);

        // Only one open shift per user at a time. Existing overlapping rows (created before
        // this guard) would violate the index, so this is best-effort and reported loudly.
        try {
            await pool.query(`
                CREATE UNIQUE INDEX IF NOT EXISTS uq_shifts_one_open_per_user
                ON shifts (user_id) WHERE end_time IS NULL
            `);
        } catch (idxErr) {
            console.error('WARNING: could not create the one-open-shift-per-user unique index (likely duplicate open shifts already exist):', idxErr.message);
        }

        // Best-effort: reject duplicate receipt numbers if none already exist.
        try {
            await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_transactions_receipt ON transactions (receipt_number)`);
        } catch (idxErr) {
            console.error('WARNING: could not unique-index transactions.receipt_number (duplicate receipts already exist):', idxErr.message);
        }

        // Replays older than this are not meaningful; keep the claim table bounded.
        try {
            await pool.query(`DELETE FROM idempotency_claims WHERE created_at < NOW() - INTERVAL '30 days'`);
        } catch (cleanErr) {
            console.error('WARNING: could not prune idempotency_claims:', cleanErr.message);
        }

        // Fix legacy schema constraints (first_name/last_name) to allow NULLs
        try {
            await pool.query(`
                    DO $$ 
                    BEGIN 
                        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'customers' AND column_name = 'first_name') THEN 
                            ALTER TABLE customers ALTER COLUMN first_name DROP NOT NULL; 
                        END IF;
                        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'customers' AND column_name = 'last_name') THEN 
                            ALTER TABLE customers ALTER COLUMN last_name DROP NOT NULL; 
                        END IF;
                    END $$;
                `);
        } catch (e) { console.error('Schema constraint fix error:', e.message); }

        await pool.query(`
            -- Create Expenses Table for Net Profit Calculation
            CREATE TABLE IF NOT EXISTS expenses (
                id SERIAL PRIMARY KEY,
                category VARCHAR(100) NOT NULL, -- Rent, Utilities, Salary, etc.
                amount DECIMAL(10,2) NOT NULL,
                description TEXT,
                expense_date DATE DEFAULT CURRENT_DATE,
                branch_id INT DEFAULT 1,
                created_by INT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Create Activity Logs Table (Audit Trail)
            CREATE TABLE IF NOT EXISTS activity_logs (
                id SERIAL PRIMARY KEY,
                user_id INT,
                action VARCHAR(100),
                details JSONB,
                ip_address VARCHAR(50),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Create System Settings Table
            CREATE TABLE IF NOT EXISTS system_settings (
                id INT PRIMARY KEY,
                store_name VARCHAR(255),
                currency_symbol VARCHAR(50),
                vat_rate DECIMAL(5,2),
                receipt_footer TEXT,
                tax_id VARCHAR(50),
                phone VARCHAR(50),
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            
            -- system_settings.id was created as a plain INT with no default, and every insert
            -- leaves it out, so saving a new location failed with "null value in column id".
            -- Give it an auto-number that starts after the highest id already in the table.
            DO $$ BEGIN
                IF (SELECT column_default FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'system_settings' AND column_name = 'id') IS NULL THEN
                    CREATE SEQUENCE IF NOT EXISTS system_settings_id_seq OWNED BY system_settings.id;
                    PERFORM setval('system_settings_id_seq', GREATEST(COALESCE((SELECT MAX(id) FROM system_settings), 0), 0) + 1, false);
                    ALTER TABLE system_settings ALTER COLUMN id SET DEFAULT nextval('system_settings_id_seq');
                END IF;
            END $$;

            -- Add branch_id to system_settings if not exists
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS branch_id INT DEFAULT 1;
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS tax_id VARCHAR(50);
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS address TEXT;
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS email VARCHAR(255);
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS logo_url TEXT;
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS phone VARCHAR(255);
            ALTER TABLE system_settings ALTER COLUMN phone TYPE VARCHAR(255);
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS bank_name VARCHAR(255);
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS bank_account_name VARCHAR(255);
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS bank_account_number VARCHAR(255);
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS bank_branch VARCHAR(255);
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS momo_number VARCHAR(255);
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS momo_name VARCHAR(255);
            
            -- Add credit_auth_code to system_settings
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS credit_auth_code VARCHAR(50);
            ALTER TABLE system_settings ALTER COLUMN credit_auth_code DROP DEFAULT;
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS credit_auth_code_expiry TIMESTAMP;
            
            -- Add monthly_target to system_settings
            ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS monthly_target DECIMAL(12,2) DEFAULT 50000.00;

            -- Ensure unique constraint on branch_id
            DO $$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'system_settings_branch_id_key') THEN
                    ALTER TABLE system_settings ADD CONSTRAINT system_settings_branch_id_key UNIQUE (branch_id);
                END IF;
            END $$;



            -- Create Customer Ledger Table (Part 2 Implementation)
            CREATE TABLE IF NOT EXISTS customer_ledger (
                id SERIAL PRIMARY KEY,
                customer_id INTEGER NOT NULL,
                date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                description VARCHAR(255),
                type VARCHAR(50),
                debit DECIMAL(12, 2) DEFAULT 0.00,
                credit DECIMAL(12, 2) DEFAULT 0.00,
                balance DECIMAL(12, 2) DEFAULT 0.00,
                transaction_id INTEGER,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_ledger_customer_date ON customer_ledger(customer_id, date);

            -- Backfill Ledger if empty (Ensures existing data appears in statements)
            DO $$
            BEGIN
                IF NOT EXISTS (SELECT 1 FROM customer_ledger LIMIT 1) THEN
                    -- Insert Sales
                    INSERT INTO customer_ledger (customer_id, date, description, type, debit, credit, transaction_id)
                    SELECT customer_id, created_at, COALESCE(receipt_number, 'TRX') || ' (Sale)', 'SALE', total_amount, 0, id
                    FROM transactions WHERE payment_method = 'credit' AND customer_id IS NOT NULL AND status = 'completed';
                    
                    -- Insert Payments
                    INSERT INTO customer_ledger (customer_id, date, description, type, debit, credit)
                    SELECT customer_id, payment_date, 'Payment Received', 'PAYMENT', 0, amount FROM customer_payments;
                END IF;
            END $$;

            -- FIX: Backfill store_id for users who have a location but no ID (Ensures Managers see correct VAT)
            UPDATE users u
            SET store_id = b.id
            FROM branches b
            WHERE (LOWER(u.store_location) = LOWER(b.location) OR LOWER(u.store_location) = LOWER(b.name))
            AND u.store_id IS NULL;
        `);

        // --- SOFT DELETE MIGRATION (Data Retention Compliance) ---
        // Records are never physically removed. deleted_at timestamp marks when they were "deleted".
        await pool.query(`
            ALTER TABLE users         ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
            ALTER TABLE products      ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
            ALTER TABLE categories    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
            ALTER TABLE suppliers     ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
            ALTER TABLE customers     ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
            ALTER TABLE branches      ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
            ALTER TABLE branches      ADD COLUMN IF NOT EXISTS is_main BOOLEAN DEFAULT FALSE;
            ALTER TABLE branches      ADD COLUMN IF NOT EXISTS phone VARCHAR(50);
            ALTER TABLE branches      ADD COLUMN IF NOT EXISTS manager VARCHAR(120);
            ALTER TABLE branches      ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'Active';
            ALTER TABLE promotions    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
            -- Ensure branch 1 is the main branch if no main branch is set yet
            -- (per tenant: its first branch, if the tenant has none marked main)
            UPDATE branches SET is_main = TRUE
            WHERE id = (SELECT MIN(b2.id) FROM branches b2 WHERE COALESCE(b2.tenant_id, 1) = COALESCE(branches.tenant_id, 1) AND b2.deleted_at IS NULL)
              AND NOT EXISTS (SELECT 1 FROM branches b3 WHERE b3.is_main = TRUE AND COALESCE(b3.tenant_id, 1) = COALESCE(branches.tenant_id, 1));

            -- Partial unique indexes: uniqueness ONLY enforced on active (non-deleted) records.
            -- This allows re-creation of the same email/barcode/code after a soft delete.
            CREATE UNIQUE INDEX IF NOT EXISTS users_email_active_idx
                ON users(LOWER(email)) WHERE deleted_at IS NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS users_username_active_idx
                ON users(username) WHERE deleted_at IS NULL AND username IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS users_employee_id_active_idx
                ON users(employee_id) WHERE deleted_at IS NULL AND employee_id IS NOT NULL;
            ALTER TABLE promotions ADD COLUMN IF NOT EXISTS tenant_id INT DEFAULT 1;
            CREATE UNIQUE INDEX IF NOT EXISTS promotions_code_tenant_active_idx
                ON promotions(code, tenant_id) WHERE deleted_at IS NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS customers_account_number_active_idx
                ON customers(account_number) WHERE deleted_at IS NULL AND account_number IS NOT NULL;
        `);

        // --- ENHANCED INVENTORY TABLES (Fix for 500 Errors) ---
        await pool.query(`
            -- Shelf Management
            CREATE TABLE IF NOT EXISTS shelf_inventory (
                id SERIAL PRIMARY KEY,
                product_barcode VARCHAR(50),
                quantity_on_shelf INTEGER DEFAULT 0,
                store_quantity INTEGER DEFAULT 0,
                branch_id INTEGER,
                last_verified TIMESTAMP,
                staff_id INTEGER,
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(product_barcode, branch_id)
            );
            
            -- Fix: Ensure branch_id exists on shelf_inventory (Migration for existing tables)
            ALTER TABLE shelf_inventory ADD COLUMN IF NOT EXISTS branch_id INTEGER;
            
            -- Fix: Update unique constraint to include branch_id if it was previously just product_barcode
            DO $$ BEGIN
                IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shelf_inventory_product_barcode_key') THEN
                    ALTER TABLE shelf_inventory DROP CONSTRAINT shelf_inventory_product_barcode_key;
                    ALTER TABLE shelf_inventory ADD CONSTRAINT shelf_inventory_product_barcode_branch_id_key UNIQUE (product_barcode, branch_id);
                END IF;
            END $$;

            CREATE TABLE IF NOT EXISTS shelf_movements (
                id SERIAL PRIMARY KEY,
                product_barcode VARCHAR(50),
                movement_type VARCHAR(50),
                quantity INTEGER,
                staff_id INTEGER,
                from_location VARCHAR(100),
                to_location VARCHAR(100),
                branch_id INTEGER,
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Stock Adjustments
            CREATE TABLE IF NOT EXISTS stock_adjustments (
                id SERIAL PRIMARY KEY,
                product_barcode VARCHAR(50),
                adjustment_type VARCHAR(50),
                quantity_adjusted INTEGER,
                reason TEXT,
                approver_id INTEGER,
                branch_id INTEGER,
                approved_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- Columns used by the stock adjustment pages and reports; a fresh database lacked
            -- them, which made the dashboard report "1 database query failed".
            ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS reference_no VARCHAR(80);
            ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS adjustment_date TIMESTAMP;
            ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS unit_price NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS total_amount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS total_amount_recovered NUMERIC(12,2) DEFAULT 0;

            -- Stock Takes
            CREATE TABLE IF NOT EXISTS stock_takes (
                id SERIAL PRIMARY KEY,
                stock_take_date DATE,
                branch_id INTEGER,
                created_by INTEGER,
                approved_by INTEGER,
                status VARCHAR(50) DEFAULT 'In Progress',
                variance_total DECIMAL(10,2),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                completed_at TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS stock_take_items (
                id SERIAL PRIMARY KEY,
                stock_take_id INTEGER REFERENCES stock_takes(id) ON DELETE CASCADE,
                product_barcode VARCHAR(50),
                physical_count NUMERIC(12,3),
                system_count NUMERIC(12,3),
                variance NUMERIC(12,3),
                variance_reason VARCHAR(255),
                counted_by VARCHAR(100),
                counted_at TIMESTAMP
            );

            -- Reorder Alerts
            CREATE TABLE IF NOT EXISTS reorder_alerts (
                id SERIAL PRIMARY KEY,
                product_barcode VARCHAR(50),
                current_stock NUMERIC(12,3),
                reorder_level NUMERIC(12,3),
                suggested_quantity NUMERIC(12,3),
                priority VARCHAR(20),
                status VARCHAR(50) DEFAULT 'Active',
                branch_id INTEGER,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                acknowledged_at TIMESTAMP,
                tenant_id INT DEFAULT 1,
                UNIQUE(tenant_id, product_barcode)
            );

            -- Inventory Audit Log
            CREATE TABLE IF NOT EXISTS inventory_audit_log (
                id SERIAL PRIMARY KEY,
                action_type VARCHAR(100),
                product_barcode VARCHAR(50),
                quantity_before INTEGER,
                quantity_after INTEGER,
                reference_id INTEGER,
                reference_type VARCHAR(50),
                user_id INTEGER,
                branch_id INTEGER,
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            
            -- Goods Received
            CREATE TABLE IF NOT EXISTS goods_received (
                id SERIAL PRIMARY KEY,
                po_id INTEGER,
                product_barcode VARCHAR(50),
                quantity_received INTEGER,
                quantity_packaging_units INTEGER,
                unit_cost DECIMAL(10,2),
                batch_number VARCHAR(100),
                expiry_date DATE,
                received_by INTEGER,
                invoice_number VARCHAR(100),
                branch_id INTEGER,
                received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Create Stock Transfers Table
            CREATE TABLE IF NOT EXISTS stock_transfers (
                id SERIAL PRIMARY KEY,
                transfer_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                from_branch_id INTEGER,
                to_branch_id INTEGER,
                status VARCHAR(50) DEFAULT 'Pending',
                created_by INTEGER,
                tenant_id INT REFERENCES tenants(id) DEFAULT 1
            );
            
            -- Ensure stock_transfers has all columns
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS branch_id INT;
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS confirmed_by INT;
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMP;
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS notes TEXT;
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS from_location VARCHAR(255);
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS to_location VARCHAR(255);
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS items JSONB;
            -- databases built by init_db_and_users.js lack this column, which made GET /api/transfers return 500
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS transfer_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS reference_no VARCHAR(80);
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS shipping_charges NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS total_amount NUMERIC(12,2) DEFAULT 0;

            CREATE TABLE IF NOT EXISTS stock_transfer_items (
                id SERIAL PRIMARY KEY,
                transfer_id INTEGER REFERENCES stock_transfers(id) ON DELETE CASCADE,
                product_barcode VARCHAR(50),
                quantity_sent INTEGER,
                quantity_received INTEGER,
                unit_cost DECIMAL(10,2),
                batch_number VARCHAR(100),
                expiry_date DATE
            );
            
            -- Price Lists
            CREATE TABLE IF NOT EXISTS price_lists (
                id SERIAL PRIMARY KEY,
                name VARCHAR(100) NOT NULL,
                list_type VARCHAR(50),
                branch_id INTEGER,
                effective_date DATE,
                status VARCHAR(20) DEFAULT 'Active',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS price_list_items (
                id SERIAL PRIMARY KEY,
                price_list_id INTEGER REFERENCES price_lists(id) ON DELETE CASCADE,
                product_barcode VARCHAR(50),
                markup_percentage DECIMAL(5,2),
                selling_price DECIMAL(10,2),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Ensure per-tenant unique constraint on product_batches for ON CONFLICT clauses
            ALTER TABLE product_batches ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            UPDATE product_batches SET tenant_id = 1 WHERE tenant_id IS NULL;
            DO $$ BEGIN
                IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_batches_barcode_batch_branch_key') THEN
                    ALTER TABLE product_batches DROP CONSTRAINT product_batches_barcode_batch_branch_key;
                END IF;
                IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_batches_tenant_barcode_batch_branch_key') THEN
                    ALTER TABLE product_batches ADD CONSTRAINT product_batches_tenant_barcode_batch_branch_key UNIQUE (tenant_id, product_barcode, batch_number, branch_id);
                END IF;
            END $$;
        `);

        // --- TAX MANAGEMENT TABLES ---
        await pool.query(`
            CREATE TABLE IF NOT EXISTS tax_rules (
                id SERIAL PRIMARY KEY,
                name VARCHAR(100) NOT NULL,
                rate DECIMAL(5,2) NOT NULL,
                branch_id INTEGER,
                status VARCHAR(20) DEFAULT 'Active',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Add branch_id column if it doesn't exist
            DO $$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='tax_rules' AND column_name='branch_id') THEN
                    ALTER TABLE tax_rules ADD COLUMN branch_id INTEGER;
                END IF;
            END $$;

            -- Migration: Set branch_id = 1 for any legacy rules where it is currently NULL
            -- This prevents them from leaking into other portals/branches
            UPDATE tax_rules SET branch_id = 1 WHERE branch_id IS NULL;
            
            -- Add soft-delete column for tax_rules
            ALTER TABLE tax_rules ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
        `);
        // MULTI-TENANT ISOLATION MIGRATIONS
        await pool.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE branches ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE categories ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE expenses ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE shifts ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE refunds ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE customers ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;
            ALTER TABLE promotions ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;

            UPDATE users SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE branches SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE products SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE categories SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE suppliers SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE transactions SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE purchase_orders SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE expenses SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE shifts SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE refunds SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE customers SET tenant_id = 1 WHERE tenant_id IS NULL;
            UPDATE promotions SET tenant_id = 1 WHERE tenant_id IS NULL;

            -- users is not covered by RLS (it is absent from the saasTables loop), so every
            -- user-management statement filters on tenant_id; index it here, after the column
            -- and backfill above exist, so a fresh database does not fail on a missing column.
            CREATE INDEX IF NOT EXISTS idx_users_tenant ON users (tenant_id);
        `);



        await ensureExtendedProductColumns();

        // Columns and tables the code uses that older setup steps never created. Each runs on its
        // own so one failure cannot skip the rest; all are no-ops when the column already exists.
        for (const sql of [
            `CREATE TABLE IF NOT EXISTS supplier_payments (
                id SERIAL PRIMARY KEY,
                tenant_id INTEGER NOT NULL DEFAULT 1,
                supplier_id INTEGER NOT NULL,
                purchase_order_id INTEGER NULL,
                amount NUMERIC(12,2) NOT NULL,
                payment_method VARCHAR(40) DEFAULT 'bank',
                reference VARCHAR(120) DEFAULT '',
                notes TEXT DEFAULT '',
                paid_by INTEGER NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )`,
            `ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS group_barcode VARCHAR(100)`,
            `ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS branch_id INT`,
            `ALTER TABLE IF EXISTS transactions ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(12,2) DEFAULT 0`,
            `ALTER TABLE IF EXISTS tax_rules ADD COLUMN IF NOT EXISTS tax_scope VARCHAR(20) DEFAULT 'both'`,
            `ALTER TABLE IF EXISTS product_batches ADD COLUMN IF NOT EXISTS quantity_sold INTEGER DEFAULT 0`,
            `ALTER TABLE IF EXISTS proforma_invoices ADD COLUMN IF NOT EXISTS company_snapshot JSONB`,
            `ALTER TABLE IF EXISTS proforma_invoices ADD COLUMN IF NOT EXISTS client_email VARCHAR(255)`,
            `ALTER TABLE IF EXISTS proforma_invoices ADD COLUMN IF NOT EXISTS client_phone VARCHAR(50)`,
            `ALTER TABLE IF EXISTS proforma_invoices ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(6,2) DEFAULT 0`,
            `ALTER TABLE IF EXISTS companies ADD COLUMN IF NOT EXISTS company_name VARCHAR(255)`,
            `ALTER TABLE IF EXISTS companies ADD COLUMN IF NOT EXISTS tin_number VARCHAR(100)`,
            `ALTER TABLE IF EXISTS companies ADD COLUMN IF NOT EXISTS revenue_target NUMERIC(14,2) DEFAULT 50000`,
            `ALTER TABLE IF EXISTS companies ADD COLUMN IF NOT EXISTS bank_name VARCHAR(255)`,
            `ALTER TABLE IF EXISTS companies ADD COLUMN IF NOT EXISTS account_name VARCHAR(255)`,
            `ALTER TABLE IF EXISTS companies ADD COLUMN IF NOT EXISTS account_number VARCHAR(100)`,
            `ALTER TABLE IF EXISTS companies ADD COLUMN IF NOT EXISTS bank_branch VARCHAR(255)`,
            `ALTER TABLE IF EXISTS companies ADD COLUMN IF NOT EXISTS momo_number VARCHAR(50)`,
            `ALTER TABLE IF EXISTS companies ADD COLUMN IF NOT EXISTS momo_name VARCHAR(255)`,
            `ALTER TABLE IF EXISTS companies ALTER COLUMN name DROP NOT NULL`,
            // Stock saved under the 'Main Warehouse' placeholder (added before any branch existed) is invisible
            // to every branch. Move it to the tenant's main branch when no branch has that name.
            // set_config: startup has no signed-in tenant, and row-level security would hide every row
            `SELECT set_config('app.is_super_admin', 'true', true);
             UPDATE products p
             SET stock_levels = (p.stock_levels - '${DEFAULT_BRANCH_NAME.replace(/'/g, "''")}')
                 || jsonb_build_object(mb.name, COALESCE((p.stock_levels->>mb.name)::numeric, 0)
                                                + COALESCE((p.stock_levels->>'${DEFAULT_BRANCH_NAME.replace(/'/g, "''")}')::numeric, 0))
             FROM (SELECT DISTINCT ON (COALESCE(tenant_id, 1)) COALESCE(tenant_id, 1) AS tid, name
                   FROM branches WHERE deleted_at IS NULL AND COALESCE(name, '') <> ''
                   ORDER BY COALESCE(tenant_id, 1), is_main DESC NULLS LAST, id ASC) mb
             WHERE COALESCE(p.tenant_id, 1) = mb.tid
               AND p.stock_levels ? '${DEFAULT_BRANCH_NAME.replace(/'/g, "''")}'
               AND LOWER(mb.name) <> LOWER('${DEFAULT_BRANCH_NAME.replace(/'/g, "''")}')
               AND NOT EXISTS (SELECT 1 FROM branches b WHERE COALESCE(b.tenant_id, 1) = mb.tid AND b.deleted_at IS NULL
                               AND LOWER(b.name) = LOWER('${DEFAULT_BRANCH_NAME.replace(/'/g, "''")}'))`,
            // Indexes for large catalogues and sales history (from migrations/006, which a fresh
            // database never ran) plus barcode and stock-history lookups.
            `CREATE INDEX IF NOT EXISTS idx_products_tenant_name_active ON products (tenant_id, name) WHERE deleted_at IS NULL`,
            `CREATE INDEX IF NOT EXISTS idx_products_tenant_barcode ON products (tenant_id, barcode)`,
            `CREATE INDEX IF NOT EXISTS idx_product_batches_barcode_active ON product_batches (product_barcode) WHERE status = 'Active'`,
            `CREATE INDEX IF NOT EXISTS idx_transactions_created_at ON transactions (created_at DESC)`,
            `CREATE INDEX IF NOT EXISTS idx_transactions_store_created ON transactions (store_location, created_at DESC)`,
            `CREATE INDEX IF NOT EXISTS idx_transactions_customer ON transactions (customer_id) WHERE customer_id IS NOT NULL`,
            `CREATE INDEX IF NOT EXISTS idx_inventory_audit_barcode ON inventory_audit_log (product_barcode, created_at DESC)`,
            `CREATE INDEX IF NOT EXISTS idx_stock_adjustments_created ON stock_adjustments (created_at DESC)`
        ]) {
            await pool.query(sql).catch(e => console.error('[schema backfill]', e.message, '|', sql.replace(/\s+/g, ' ').slice(0, 90)));
        }

        // SaaS MULTI-TENANT ARCHITECTURE LOOP
        // Natively inject tenant_id global sandboxes across all operational tables
        const saasTables = [
            'proforma_invoices', 'proforma_invoice_items', 'company_transactions',
            'sales_invoices', 'sales_invoice_items', 'product_batches', 'transactions',
            'refunds', 'customers', 'shifts', 'customer_payments', 'expenses',
            'activity_logs', 'system_settings', 'customer_ledger', 'shelf_inventory',
            'shelf_movements', 'stock_adjustments', 'stock_takes', 'stock_take_items',
            'reorder_alerts', 'inventory_audit_log', 'goods_received', 'stock_transfers',
            'stock_transfer_items', 'price_lists', 'price_list_items', 'tax_rules',
            'products', 'suppliers', 'purchase_orders', 'purchase_order_items',
            'delivery_notes', 'pos_holds', 'pos_quotations', 'pos_approval_tokens',
            'layaways', 'layaway_payments', 'staff_attendance', 'cash_accounts',
            'branch_targets', 'cash_drops', 'daily_closes', 'brands',
            'unit_conversions', 'price_history', 'customer_groups', 'customer_sites',
            'supplier_payments', 'roles', 'companies', 'company_users',
            'business_settings', 'notification_templates', 'expense_categories',
            'gl_accounts', 'gl_journal_entries', 'gl_journal_lines', 'bank_statement_lines',
            'payroll_profiles', 'payroll_runs', 'payroll_items',
            'device_models', 'product_variation_items', 'product_combo_items'
        ];

        for (const table of saasTables) {
            try {
                // Ensure table structure exists and forcefully map sandbox parameter
                await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS tenant_id INT REFERENCES tenants(id) DEFAULT 1;`);
                await pool.query(`UPDATE ${table} SET tenant_id = 1 WHERE tenant_id IS NULL;`);

                // RLS: Natively lock the database table to the current Express Session context mathematically
                await pool.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
                await pool.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
                await pool.query(`DROP POLICY IF EXISTS tenant_isolation_policy ON ${table};`);
                await pool.query(`
                    CREATE POLICY tenant_isolation_policy ON ${table}
                    FOR ALL
                    USING (
                        current_setting('app.is_super_admin', true) = 'true' 
                        OR tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::int
                    );
                `);

                // Magic Mechanism: Missing API INSERT structures automatically inherit the Sandbox Default!
                await pool.query(`
                    ALTER TABLE ${table} ALTER COLUMN tenant_id 
                    SET DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant', true), '')::int, 1);
                `);
            } catch (err) {
                // If the table doesn't exist yet, we can gracefully skip
                if (err.code !== '42P01') {
                    console.error(`Error enforcing tenant_id on sandbox table ${table}:`, err.message);
                }
            }
        }

        // Composite Indexes for Enterprise Multitenancy and Scalability
        const compositeIndexes = [
            `CREATE INDEX IF NOT EXISTS idx_sales_tenant_created ON sales (tenant_id, created_at DESC)`,
            `CREATE INDEX IF NOT EXISTS idx_transactions_tenant_created ON transactions (tenant_id, created_at DESC)`,
            `CREATE INDEX IF NOT EXISTS idx_customers_tenant_phone ON customers (tenant_id, phone)`,
            `CREATE INDEX IF NOT EXISTS idx_activity_logs_tenant_created ON activity_logs (tenant_id, created_at DESC)`
        ];
        for (const idxQuery of compositeIndexes) {
            try {
                await pool.query(idxQuery);
            } catch (idxErr) {
                // Graceful skip if table not created yet
            }
        }

        // Ensure branch-scoped reporting columns exist on delivery_notes at startup
        await pool.query(`ALTER TABLE delivery_notes ADD COLUMN IF NOT EXISTS store_location VARCHAR(120) DEFAULT '';`).catch(() => { });
        // Register Details filters sales with deleted_at; older databases never had that column.
        await (adminPool || pool).query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;`).catch((e) => console.error('[startup] transactions.deleted_at:', e.message));

        // Apply the migrations that are safe to re-run (all guarded with IF NOT EXISTS), so a database set up
        // without `npm run migrate` still gets fractional stock columns, POS controls and per-tenant reorder
        // alerts. 001 and 002 are left out: 001 conflicts with this schema and 002's summary view casts
        // quantities to integers.
        {
            const migDir = path.join(__dirname, 'migrations');
            for (const file of ['003_company_schema.sql', '004_fractional_stock.sql', '005_pos_controls_and_supplier_payments.sql',
                '006_performance_indexes.sql', '007_fractional_stock_counts.sql', '008_reorder_alerts_per_tenant.sql']) {
                try {
                    const sql = fs.readFileSync(path.join(migDir, file), 'utf8');
                    await pool.query(sql);
                } catch (e) {
                    console.error('[startup migration]', file, e.message);
                }
            }
        }

        // One-time data fix: load Okwesiwa's units (from their old system's Units export) and point existing
        // products at them, so the till, stock and receipts show BOX / BAG / LITRE etc. instead of a generic PC.
        // Runs once (recorded in okw_data_fixes); units already present are kept and only get their short name set.
        {
            const OKW_UNITS = [
                ['BAG', 'BAG', ['bag', 'bags']],
                ['BOX', 'BX', ['box', 'boxes', 'bx']],
                ['BUCKETS', 'BKT', ['bucket', 'buckets', 'bkt']],
                ['BUNDLE', 'BND', ['bundle', 'bundles', 'bnd', 'bdl']],
                ['DOZEN', 'DZN', ['dozen', 'dozens', 'dzn']],
                ['GALLON', 'gal', ['gallon', 'gallons', 'gal']],
                ['KILO GRAM', 'KG', ['kilo gram', 'kilogram', 'kilograms', 'kilo', 'kg', 'kgs']],
                ['LITRE', 'LTR', ['litre', 'litres', 'liter', 'liters', 'ltr', 'lt']],
                ['PACK', 'PK', ['pack', 'packs', 'pk']],
                ['PAIRS', 'PR', ['pair', 'pairs', 'pr']],
                ['PIECES', 'Pc(s)', ['piece', 'pieces', 'pc', 'pcs', 'pc(s)', 'pieces (pc(s))', 'each']],
                ['ROLL', 'RL', ['roll', 'rolls', 'rl']],
                ['SET', 'ST', ['set', 'sets', 'st']]
            ];
            const FIX_KEY = 'okwesiwa_units_v1';
            let client;
            try {
                await (adminPool || pool).query(`CREATE TABLE IF NOT EXISTS okw_data_fixes (fix_key VARCHAR(80) PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW(), details TEXT DEFAULT '')`);
                const done = await pool.query('SELECT 1 FROM okw_data_fixes WHERE fix_key = $1', [FIX_KEY]);
                if (!done.rows.length) {
                    const ddl = adminPool || pool;
                    await ddl.query(`CREATE TABLE IF NOT EXISTS unit_conversions (
                        id SERIAL PRIMARY KEY, tenant_id INTEGER DEFAULT 1, name VARCHAR(80) DEFAULT '', short_name VARCHAR(30) DEFAULT '',
                        allow_decimal BOOLEAN DEFAULT FALSE, is_multiple BOOLEAN DEFAULT FALSE, base_unit VARCHAR(60) NOT NULL,
                        alt_unit VARCHAR(60) NOT NULL, factor NUMERIC(12,4) NOT NULL, notes VARCHAR(200) DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW())`);
                    for (const col of [`name VARCHAR(80) DEFAULT ''`, `short_name VARCHAR(30) DEFAULT ''`, `allow_decimal BOOLEAN DEFAULT FALSE`, `is_multiple BOOLEAN DEFAULT FALSE`]) {
                        await ddl.query(`ALTER TABLE unit_conversions ADD COLUMN IF NOT EXISTS ${col}`).catch(() => { });
                    }
                    client = await pool.connect();
                    await client.query('BEGIN');
                    await client.query(`SELECT set_config('app.current_tenant', '1', true), set_config('app.is_super_admin', 'false', true)`);
                    let added = 0, productsUpdated = 0, samplesRemoved = 0;
                    for (const [name, short, aliases] of OKW_UNITS) {
                        const ex = await client.query(
                            `SELECT id FROM unit_conversions WHERE COALESCE(tenant_id, 1) = 1 AND COALESCE(is_multiple, FALSE) = FALSE AND LOWER(TRIM(COALESCE(NULLIF(name, ''), alt_unit))) = LOWER($1) ORDER BY id LIMIT 1`,
                            [name]
                        );
                        if (ex.rows.length) {
                            await client.query(`UPDATE unit_conversions SET name = $1, short_name = $2 WHERE id = $3`, [name, short, ex.rows[0].id]);
                        } else {
                            await client.query(
                                `INSERT INTO unit_conversions (tenant_id, name, short_name, allow_decimal, is_multiple, base_unit, alt_unit, factor, notes)
                                 VALUES (1, $1, $2, FALSE, FALSE, $1, $1, 1, 'Imported from OKWESIWA LTD units list')`,
                                [name, short]
                            );
                            added++;
                        }
                        const up = await client.query(
                            `UPDATE products SET selling_unit = $1
                             WHERE COALESCE(tenant_id, 1) = 1 AND LOWER(TRIM(selling_unit)) = ANY($2::text[]) AND selling_unit IS DISTINCT FROM $1`,
                            [name, aliases]
                        );
                        productsUpdated += up.rowCount || 0;
                    }
                    // Remove the demo units the app seeds into an empty table (cement pallets, rods per tonne...),
                    // only while untouched (same notes) and not used by any product.
                    const del = await client.query(
                        `DELETE FROM unit_conversions uc
                         WHERE COALESCE(uc.tenant_id, 1) = 1
                           AND (uc.name, uc.notes) IN (('Piece','Standard single item unit'), ('Kilogram','Weight in kilograms (decimals allowed)'),
                               ('Metre','Length in metres (decimals allowed)'), ('Pallet','1 pallet = 50 bags of cement'),
                               ('Tonne','1 tonne = 80 rods of 12mm'), ('Bundle','1 bundle = 10 pieces'), ('Roll','1 roll = 50 metres'))
                           AND (LOWER(uc.name) IN ('piece', 'kilogram', 'bundle', 'roll')
                                OR NOT EXISTS (SELECT 1 FROM products p WHERE COALESCE(p.tenant_id, 1) = 1 AND LOWER(TRIM(p.selling_unit)) = LOWER(uc.name)))`
                    );
                    samplesRemoved = del.rowCount || 0;
                    await client.query(`INSERT INTO okw_data_fixes (fix_key, details) VALUES ($1, $2) ON CONFLICT (fix_key) DO NOTHING`,
                        [FIX_KEY, JSON.stringify({ added, productsUpdated, samplesRemoved })]);
                    await client.query('COMMIT');
                    console.log(`[units] Okwesiwa units loaded: ${added} added, ${productsUpdated} products matched, ${samplesRemoved} sample units removed`);
                }
            } catch (e) {
                if (client) await client.query('ROLLBACK').catch(() => { });
                console.error('[units] Okwesiwa units import failed:', e.message);
            } finally {
                if (client) client.release();
            }
        }

        console.log('Database schema checked/updated');
    } catch (err) {
        console.error('DB Init Error:', err);
    } finally {
        setRlsBootstrapComplete(true);
    }
}
const initDbPromise = initDb();
console.log('initDb() called');

// Security middleware
app.use(security.securityHeaders);
app.use(security.cspReportOnly);

// Collects what the strict (report-only) content security policy would have blocked. Public by design:
// browsers send reports without credentials. Small bodies, de-duplicated, only the first of each is logged.
const cspSeen = new Map();
app.post('/api/csp-report', express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '16kb' }), (req, res) => {
    try {
        const raw = req.body && (req.body['csp-report'] || (Array.isArray(req.body) ? (req.body[0] && req.body[0].body) : req.body)) || {};
        const key = [raw['effective-directive'] || raw['violated-directive'] || raw.effectiveDirective, String(raw['document-uri'] || raw.documentURL || '').split('?')[0], raw['blocked-uri'] || raw.blockedURL, raw['line-number'] || raw.lineNumber].join('|');
        const n = (cspSeen.get(key) || 0) + 1;
        if (cspSeen.size < 2000) cspSeen.set(key, n);
        if (n === 1) console.warn('[csp-report]', key, String(raw['script-sample'] || raw.sample || '').slice(0, 80));
    } catch (_) { /* a malformed report is not worth an error */ }
    res.status(204).end();
});
app.use(security.limiter);

// Fingerprint of the pages and scripts this server is running. Open browser tabs compare it with the one
// they started with (layout.js), so a till left open all day moves to the new version after a deploy.
const APP_VERSION = (() => {
    try {
        const h = crypto.createHash('sha256');
        for (const f of fs.readdirSync(__dirname).filter(n => /\.(html|js|css)$/i.test(n)).sort()) {
            h.update(f); h.update(fs.readFileSync(path.join(__dirname, f)));
        }
        return h.digest('hex').slice(0, 16);
    } catch (e) { console.error('APP_VERSION:', e.message); return 'unknown'; }
})();
app.get('/api/app-version', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ version: APP_VERSION });
});

app.get('/healthz', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        res.status(200).json({ ok: true, db: 'connected', uptime: Math.round(process.uptime()) });
    } catch (err) {
        res.status(503).json({ ok: false, db: 'disconnected' });
    }
});

// Tighter dedicated limiter for the login endpoint (10 attempts / 15 min per IP)
// Counts only failed sign-ins, per account and address. A shop's tills share one internet address, so
// counting every sign-in per address locked the whole shop out after its tenth successful sign-in.
const loginLimiter = require('express-rate-limit')({
    windowMs: 15 * 60 * 1000,
    max: 10,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `${req.ip}|${String((req.body && req.body.email) || '').trim().toLowerCase()}`,
    message: { success: false, message: 'Too many login attempts. Please wait 15 minutes and try again.' },
    standardHeaders: true,
    legacyHeaders: false,
    store: new PgRateLimitStore('login:')
});

// Same protection for the other credential-guessing surfaces: company login, password reset
// request, and token redemption.
const authLimiter = require('express-rate-limit')({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { success: false, message: 'Too many attempts. Please wait 15 minutes and try again.' },
    standardHeaders: true,
    legacyHeaders: false,
    store: new PgRateLimitStore('auth:')
});

// Session configuration
let sessionStore;
if (pool) {
    try {
        sessionStore = new pgSession({
            pool: adminPool,
            tableName: 'user_sessions',
            createTableIfMissing: true,
            ttl: 24 * 60 * 60 // 24 hours in seconds
        });
        sessionStore.on('error', (err) => {
            console.error('SESSION STORE PG ERROR (non-fatal):', err && err.message ? err.message : err);
        });
    } catch (pgErr) {
        if (process.env.NODE_ENV === 'production') {
            // A memory store would log users out at random across serverless instances. Fail loudly instead.
            console.error('FATAL: the session store could not start: ' + (pgErr && pgErr.message ? pgErr.message : pgErr));
            process.exit(1);
        }
        console.error('SESSION STORE INIT ERROR (falling back to MemoryStore, development only):', pgErr && pgErr.message ? pgErr.message : pgErr);
        sessionStore = new session.MemoryStore();
    }
} else {
    sessionStore = new session.MemoryStore();
}

const sessionConfig = {
    store: sessionStore,
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    rolling: true, // the cookie's clock restarts on activity
    cookie: {
        secure: process.env.NODE_ENV === 'production',
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 24 * 60 * 60 * 1000, // 24 hours
        // Only set domain explicitly if COOKIE_DOMAIN env var is provided
        ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {})
    },
    name: 'pos.sid' // Custom session cookie name
};

// Initialize session middleware. Static assets never need a session, so skip the session-store
// (Postgres) round trip for them.
const sessionMiddleware = session(sessionConfig);
const STATIC_ASSET_RE = /\.(css|js|svg|png|jpg|jpeg|webp|ico|woff2?|map|webmanifest)$/i;
app.use((req, res, next) => {
    if (req.method === 'GET' && STATIC_ASSET_RE.test(req.path)) return next();
    return sessionMiddleware(req, res, next);
});

// Cross-site request check. A cookie-authenticated write must come from this site; calls that carry
// their own bearer token cannot be forged by another site and pass through.
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use((req, res, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    if (bearerFromHeader(req.headers.authorization)) return next();
    let origin = req.headers.origin;
    if (!origin && req.headers.referer) { try { origin = new URL(req.headers.referer).origin; } catch (_) { origin = ''; } }
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch (_) { originHost = ''; }
        if (originHost && originHost !== host && !ALLOWED_ORIGINS.includes(origin)) {
            return res.status(403).json({ success: false, message: 'Cross-site request blocked.' });
        }
    } else if (req.headers['sec-fetch-site'] === 'cross-site') {
        return res.status(403).json({ success: false, message: 'Cross-site request blocked.' });
    }
    next();
});

// Database & environment configuration check middleware for Vercel deployments
app.use((req, res, next) => {
    if ((!pool || missingConfigKeys.length > 0) && !req.path.startsWith('/favicon') && !req.path.endsWith('.png') && !req.path.endsWith('.css') && !req.path.endsWith('.js') && !req.path.endsWith('.ico')) {
        const missingList = missingConfigKeys.length > 0
            ? missingConfigKeys.map(k => `<li><code>${k}</code></li>`).join('')
            : '<li><code>DATABASE_URL</code></li>';

        return res.status(503).send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Configuration Required - OKWESIWA CO LTD</title>
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b0f19; color: #f3f4f6; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; box-sizing: border-box; }
        .card { background: #111827; border: 1px solid #1f2937; border-radius: 16px; padding: 36px; max-width: 600px; width: 100%; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5); }
        .badge { display: inline-flex; align-items: center; background: rgba(239, 68, 68, 0.15); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.3); padding: 4px 12px; border-radius: 9999px; font-size: 13px; font-weight: 600; margin-bottom: 16px; }
        h1 { font-size: 22px; font-weight: 700; margin: 0 0 12px 0; color: #ffffff; }
        p { color: #94a3b8; font-size: 15px; line-height: 1.6; margin: 0 0 20px 0; }
        .instructions { background: #1f2937; border-radius: 12px; padding: 20px; border: 1px solid #374151; }
        .instructions ol { margin: 0; padding-left: 20px; color: #e2e8f0; font-size: 14px; line-height: 1.8; }
        .instructions code { background: #111827; color: #38bdf8; padding: 2px 6px; border-radius: 4px; font-family: monospace; font-size: 13px; }
        .missing-box { background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.3); border-radius: 8px; padding: 12px 16px; margin-bottom: 20px; }
        .missing-box ul { margin: 6px 0 0 0; padding-left: 20px; }
        .missing-box li { color: #fca5a5; font-size: 14px; margin: 3px 0; }
        .link { display: inline-block; margin-top: 20px; color: #60a5fa; text-decoration: none; font-weight: 500; font-size: 14px; }
        .link:hover { text-decoration: underline; }
    </style>
</head>
<body>
    <div class="card">
        <div class="badge">Vercel Deployment Notice</div>
        <h1>Environment Variables Required</h1>
        <p>Your OKWESIWA CO LTD serverless function is running, but the following required environment variable(s) have not been added to your Vercel Project Settings:</p>
        <div class="missing-box">
            <strong style="color: #ef4444; font-size: 13px;">MISSING IN VERCEL SETTINGS:</strong>
            <ul>${missingList}</ul>
        </div>
        <div class="instructions">
            <ol>
                <li>Go to your <strong>Vercel Dashboard</strong> &rarr; Select this project.</li>
                <li>Navigate to <strong>Settings</strong> &rarr; <strong>Environment Variables</strong>.</li>
                <li>Add the following keys from your local <code>.env</code> file:
                    <ul>
                        <li><code>DATABASE_URL</code> (Your Supabase connection string)</li>
                        <li><code>JWT_SECRET</code></li>
                        <li><code>SESSION_SECRET</code></li>
                        <li><code>NODE_ENV</code> = <code>production</code></li>
                    </ul>
                </li>
                <li>Go to the <strong>Deployments</strong> tab &rarr; click the three dots (&hellip;) on latest deployment &rarr; <strong>Redeploy</strong>.</li>
            </ol>
        </div>
        <a class="link" href="https://vercel.com/dashboard" target="_blank">&rarr; Open Vercel Dashboard</a>
    </div>
</body>
</html>
        `);
    }
    next();
});

// CORS configuration
// Reflecting "any origin" with credentials:true lets an attacker's page read authenticated
// responses, so cross-origin access is only granted to an explicit allow-list.
const allowedOrigins = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map(s => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
if (process.env.NODE_ENV !== 'production') {
    ['http://localhost:3000', 'http://localhost:8080', 'http://127.0.0.1:3000']
        .forEach(o => { if (!allowedOrigins.includes(o)) allowedOrigins.push(o); });
}

const corsOptions = {
    origin: (origin, cb) => {
        // No Origin header: same-origin navigation, mobile apps, or server-to-server
        // callbacks such as the MoMo notification endpoint.
        if (!origin) return cb(null, true);
        if (allowedOrigins.includes(origin.replace(/\/$/, ''))) return cb(null, true);
        return cb(null, false);
    },
    credentials: true,
    optionsSuccessStatus: 200,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Idempotency-Key']
};

app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions)); // Enable pre-flight for all routes

// Body parser middleware
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Routes that run before anyone is logged in (so there is no tenant yet) work in the system context the
// row-level-security policies allow: login lookups, password reset, logout audit entries.
const PRE_LOGIN_POSTS = new Set(['/login', '/api/company/login', '/forgot-password', '/api/reset-password', '/api/logout', '/api/company/logout']);
app.use((req, res, next) => {
    if (req.method === 'POST' && PRE_LOGIN_POSTS.has(req.path)) return tenantContext.run({ tenantId: '', isSuperAdmin: true }, next);
    next();
});

// Wait for schema & RLS bootstrap before serving API/page requests (skip for static assets/healthz and cap wait to avoid serverless 504s)
app.use(async (req, res, next) => {
    const p = req.path || '';
    // Only API calls need the schema bootstrap; HTML pages and assets are served without waiting on the database.
    if (!p.startsWith('/api/')) {
        return next();
    }
    try {
        await Promise.race([
            initDbPromise,
            new Promise((resolve) => setTimeout(resolve, 5000))
        ]);
    } catch (e) {
        // initDb logs errors internally
    }
    next();
});

// Enterprise Token Blacklist & authenticateToken are imported from ./middleware/auth above.

// Session Revocation Endpoint
app.post('/api/auth/revoke', authenticateToken, async (req, res) => {
    const token = bearerFromHeader(req.headers['authorization']);
    if (token) await revokeToken(token);
    if (req.session) {
        req.session.destroy(() => { });
    }
    res.json({ success: true, message: 'Session revoked successfully' });
});

// Root Route - Redirect to login
app.get('/', (req, res) => {
    res.redirect('/login');
});

// Normalize multiple slashes and redirect .html requests to clean canonical routes
app.use((req, res, next) => {
    let cleanPath = req.path.replace(/\/+/g, '/');
    if (cleanPath.endsWith('.html')) {
        cleanPath = cleanPath.slice(0, -5);
    }
    if (cleanPath.length > 1 && cleanPath.endsWith('/')) {
        cleanPath = cleanPath.slice(0, -1);
    }
    if (cleanPath !== req.path) {
        const query = req.url.slice(req.path.length);
        return res.redirect(301, cleanPath + query);
    }
    next();
});

// PAGE_ROLES, MANAGER_ROLES, userTenantScope, and guardPageRoute are imported from ./middleware/auth above.

// All pages are served directly as full-window pages (no iframe hubs).
// Legacy hub URLs redirect cleanly to their direct page routes.
const directPage = (file, roles) => guardPageRoute(roles, file);

// Explicitly serve HTML pages with role authorization guards
app.get('/login', (req, res) => {
    res.sendFile(path.join(__dirname, 'login.html'));
});
app.get('/forgot-password', (req, res) => {
    res.sendFile(path.join(__dirname, 'forgot-password.html'));
});
app.get('/reset-password', (req, res) => {
    res.sendFile(path.join(__dirname, 'reset-password.html'));
});
app.get('/help', (req, res) => {
    res.sendFile(path.join(__dirname, 'help.html'));
});
app.get('/privacy', (req, res) => {
    res.sendFile(path.join(__dirname, 'privacy.html'));
});
app.get('/terms', (req, res) => {
    res.sendFile(path.join(__dirname, 'terms.html'));
});

// CEO & Admin Portal
app.get('/ceo-portal', guardPageRoute(PAGE_ROLES.CEO_ONLY, 'ceo-portal.html'));
app.get('/ceo-live', guardPageRoute(PAGE_ROLES.CEO_ONLY, 'ceo-live.html'));
app.get('/all-reports', (req, res) => res.redirect('/reports?tab=detailed'));
app.get('/extras', guardPageRoute(PAGE_ROLES.MANAGERS, 'extras.html'));
app.get('/roles', directPage('roles.html', PAGE_ROLES.MANAGERS));
app.get('/team', (req, res, next) => {
    const tab = String(req.query.tab || 'staff');
    if (tab === 'staff') return res.redirect('/pos-register?tab=users');
    if (tab === 'onboard') return res.redirect('/pos-register?tab=register');
    if (tab === 'roles') return res.redirect('/roles');
    if (tab === 'attendance') return res.redirect('/extras?tab=attendance');
    return guardPageRoute(PAGE_ROLES.MANAGERS, 'team.html')(req, res, next);
});
app.get('/backups', (req, res) => res.redirect('/settings?tab=backups'));
app.get('/activity-log', (req, res) => res.redirect('/settings?tab=activity'));
app.get('/tax-management', (req, res) => res.redirect('/settings?tab=taxrates'));
app.get('/settings', guardPageRoute(PAGE_ROLES.LEADERSHIP, 'settings.html'));
app.get('/business-settings', (req, res) => {
    // keep the old ?tab= (business, tax, product, invoice, barcode, printers)
    const tab = /^[a-z]+$/.test(String(req.query.tab || '')) ? req.query.tab : 'business';
    res.redirect('/settings?tab=' + tab);
});
app.get('/notification-templates', (req, res) => res.redirect('/settings?tab=notifications'));
app.get('/money', (req, res, next) => {
    const tab = String(req.query.tab || 'expenses-list');
    if (tab === 'expenses-list') return res.redirect('/expenses?tab=list');
    if (tab === 'expenses-add') return res.redirect('/expenses?tab=add');
    if (tab === 'expenses-categories') return res.redirect('/expenses?tab=categories');
    if (tab === 'cash') return res.redirect('/extras?tab=accounts');
    return guardPageRoute(PAGE_ROLES.MANAGERS, 'money.html')(req, res, next);
});
app.get('/till', (req, res) => {
    const tab = String(req.query.tab || 'open');
    const map = { open: '/open-shift', close: '/close-shift', daily: '/daily-close', transactions: '/transactions' };
    res.redirect(map[tab] || '/open-shift');
});
app.get('/expenses', directPage('expenses.html', PAGE_ROLES.MANAGERS));
app.get('/stock-adjustments', directPage('stock-adjustments.html', PAGE_ROLES.MANAGERS));
app.get('/stock-transfers', directPage('stock-transfers.html', PAGE_ROLES.MANAGERS));
const SELL_TABS = ['all', 'add', 'list_pos', 'add_draft', 'drafts', 'add_quotation', 'quotations', 'returns', 'shipments', 'discounts', 'import'];
app.get('/sales', (req, res) => {
    const tab = String(req.query.tab || 'all');
    if (tab === 'transactions') return res.redirect('/transactions');
    if (tab === 'layaway') return res.redirect('/extras?tab=layaway');
    if (tab === 'promotions') return res.redirect('/promotions');
    res.redirect('/sell?tab=' + (SELL_TABS.includes(tab) ? tab : 'all'));
});
app.get('/sell', directPage('sell.html', PAGE_ROLES.MANAGERS));
app.get('/locations', (req, res) => res.redirect('/settings?tab=locations'));

// Management & Executive Portals
app.get('/dashboard', guardPageRoute(PAGE_ROLES.LEADERSHIP, 'dashboard.html'));
const STOCK_TABS = ['stock', 'orders', 'receiving', 'shelf', 'distribution', 'stocktaking', 'barcodes', 'returns', 'suppliers'];
app.get('/stock', (req, res) => {
    const tab = String(req.query.tab || 'stock');
    if (tab === 'analytics') return res.redirect('/reports?tab=overview');
    if (tab === 'negative') return res.redirect('/negative-stock');
    if (tab === 'adj-list') return res.redirect('/stock-adjustments?tab=list');
    if (tab === 'adj-add') return res.redirect('/stock-adjustments?tab=add');
    if (tab === 'adj-bulk') return res.redirect('/stock-adjustments?tab=bulk');
    if (tab === 'tr-list') return res.redirect('/stock-transfers?tab=list');
    if (tab === 'tr-add') return res.redirect('/stock-transfers?tab=add');
    if (tab === 'deliveries') return res.redirect('/operations');
    if (tab === 'categories') return res.redirect('/categories');
    if (tab === 'catalog') return res.redirect('/catalog-ops');
    if (tab === 'import') return res.redirect('/bulk-upload');
    const qs = new URLSearchParams({ tab: STOCK_TABS.includes(tab) ? tab : 'stock' });
    if (req.query.lowStock === 'true') qs.set('lowStock', 'true');
    if (req.query.outOfStock === 'true') qs.set('outOfStock', 'true');
    res.redirect('/inventory?' + qs.toString());
});
app.get('/inventory', directPage('inventory.html', PAGE_ROLES.MANAGERS));
app.get('/reports', guardPageRoute(PAGE_ROLES.MANAGERS, 'reports.html'));
app.get('/core-reports', (req, res) => res.redirect('/reports?tab=drilldown'));
app.get('/daily-close', directPage('daily-close.html', PAGE_ROLES.MANAGERS));
app.get('/sales-dashboard', (req, res) => res.redirect('/reports?tab=overview'));
app.get('/profitability', (req, res) => res.redirect('/reports?tab=overview'));
app.get('/bulk-upload', directPage('bulk-upload.html', PAGE_ROLES.MANAGERS));
app.get('/categories', directPage('categories.html', PAGE_ROLES.MANAGERS));
app.get('/catalog-ops', directPage('catalog-ops.html', PAGE_ROLES.MANAGERS));
app.get('/print-labels', directPage('print-labels.html', PAGE_ROLES.MANAGERS));
app.get('/stock-report', directPage('stock-report.html', PAGE_ROLES.MANAGERS));
app.get('/add-product', directPage('add-product.html', PAGE_ROLES.MANAGERS));
app.get('/add-purchase', directPage('add-purchase.html', PAGE_ROLES.MANAGERS));
app.get('/operations', guardPageRoute(PAGE_ROLES.STAFF_ALL, 'operations.html'));
app.get('/negative-stock', directPage('negative-stock.html', PAGE_ROLES.MANAGERS));
app.get('/promotions', directPage('promotions.html', PAGE_ROLES.MANAGERS));
app.get('/transactions', directPage('transactions.html', PAGE_ROLES.STAFF_ALL));
app.get('/pos-transactions', directPage('pos-transactions.html', PAGE_ROLES.STAFF_ALL));
app.get('/credit-customers', directPage('credit-customers.html', PAGE_ROLES.MANAGERS));
app.get('/purchase-orders', guardPageRoute(PAGE_ROLES.MANAGERS, 'purchase-orders.html'));
app.get('/suppliers', guardPageRoute(PAGE_ROLES.MANAGERS, 'suppliers.html'));

// POS & Staff Operations
app.get('/pos', guardPageRoute(PAGE_ROLES.STAFF_ALL, 'pos.html'));
app.get('/pos-register', directPage('pos-register.html', PAGE_ROLES.MANAGERS));
app.get('/open-shift', directPage('open-shift.html', PAGE_ROLES.STAFF_ALL));
app.get('/close-shift', directPage('close-shift.html', PAGE_ROLES.STAFF_ALL));
app.get('/payment', guardPageRoute(PAGE_ROLES.STAFF_ALL, 'payment.html'));
app.get('/receipt', guardPageRoute(PAGE_ROLES.STAFF_ALL, 'receipt.html'));
app.get('/customers', (req, res, next) => {
    const tab = String(req.query.tab || 'all');
    if (tab === 'clients') return res.redirect('/credit-customers?tab=clients');
    if (tab === 'auth') return res.redirect('/credit-customers?tab=auth');
    return guardPageRoute(PAGE_ROLES.STAFF_ALL, 'customers.html')(req, res, next);
});
app.get('/customers-list', directPage('customers.html', PAGE_ROLES.STAFF_ALL));
app.get('/customer-display', guardPageRoute(PAGE_ROLES.STAFF_ALL, 'customer-display.html'));

// Corporate B2B Client Portal
app.get('/company-portal', guardPageRoute(PAGE_ROLES.LEADERSHIP, 'company-portal.html'));

// Profile & Account
app.get('/profile', guardPageRoute(PAGE_ROLES.ALL_USERS, 'profile.html'));

// Forgot Password Endpoint
app.post('/forgot-password', authLimiter, async (req, res) => {
    const { email } = req.body;
    try {
        const userResult = await pool.query('SELECT id, email, name FROM users WHERE LOWER(email) = LOWER($1)', [email]);
        if (userResult.rows.length === 0) {
            // To prevent email enumeration, we send a success response even if the user is not found.
            console.log(`Password reset attempt for non-existent user: ${email}`);
            return res.json({
                success: true,
                message: 'If an account with this email exists, a password reset link has been sent.'
            });
        }
        const user = userResult.rows[0];

        // Generate unique reset token
        const resetToken = crypto.randomBytes(32).toString('hex');
        const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex');

        const baseUrl = process.env.BASE_URL || `http://localhost:${port}`;
        const resetLink = `${baseUrl}/reset-password?token=${resetToken}`;

        // Store the hashed token and expiry in the database
        const expiry = new Date(Date.now() + 3600000); // Token expires in 1 hour
        await pool.query(
            'UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3',
            [hashedToken, expiry, user.id]
        );
        await logActivity({ user: { id: user.id, tenant_id: 1, name: user.name }, ip: req.ip, headers: req.headers, connection: req.connection }, 'PASSWORD_RESET_REQUESTED', { email: user.email });

        // Nodemailer setup
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: process.env.SMTP_PORT,
            secure: process.env.SMTP_SECURE === 'true', // true for 465, false for other ports
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        // Email content
        const mailOptions = {
            from: `"OKWESIWA CO LTD" <${process.env.ADMIN_EMAIL}>`,
            to: user.email,
            subject: 'Your Password Reset Request',
            html: `
                <p>Hello ${user.name},</p>
                <p>You requested a password reset for your OKWESIWA CO LTD account.</p>
                <p>Please click the following link to reset your password. This link is valid for 1 hour:</p>
                <a href="${resetLink}" style="background-color: #1a2a6c; color: white; padding: 10px 15px; text-decoration: none; border-radius: 5px;">Reset Password</a>
                <p>If you did not request a password reset, please ignore this email.</p>
                <p>Thank you,<br>The OKWESIWA CO LTD Team</p>
            `
        };

        // Send email
        await transporter.sendMail(mailOptions);

        res.json({
            success: true,
            message: 'If an account with this email exists, a password reset link has been sent.'
        });

    } catch (error) {
        console.error('Forgot password error:', error);
        // Generic error to prevent leaking information
        res.status(500).json({ message: 'An error occurred while processing your request' });
    }
});

// Routes

// Login Route
app.post('/login', loginLimiter, [
    // Accepts an email address or a username
    body('email').trim().notEmpty().isLength({ max: 255 }),
    body('password').isLength({ min: 6 })
], security.validateInput, async (req, res) => {
    const { email, password } = req.body;

    try {
        // Find user by email or username with branch/store and tenant information (Case Insensitive).
        // An exact email match wins over a username match.
        const userResult = await pool.query(
            `SELECT id, username, name, email, password, role, store_id, store_location, status, tenant_id
             FROM users
             WHERE (LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($1)) AND deleted_at IS NULL
             ORDER BY (LOWER(email) = LOWER($1)) DESC, id ASC
             LIMIT 1`,
            [email]
        );

        if (userResult.rows.length === 0) {
            // Check company_users fallback
            const companyRes = await pool.query(
                'SELECT id, company_id, company_name, email, password, contact_person, phone, address, status, tenant_id FROM company_users WHERE LOWER(email) = LOWER($1)',
                [email]
            );
            if (companyRes.rows.length > 0) {
                const compUser = companyRes.rows[0];
                if (compUser.status !== 'Active') {
                    return res.status(403).json({ success: false, message: 'Company account is inactive.' });
                }
                const validPass = await bcrypt.compare(password, compUser.password);
                if (validPass) {
                    req.session.companyUser = {
                        id: compUser.id,
                        company_id: compUser.company_id,
                        company_name: compUser.company_name,
                        email: compUser.email,
                        role: 'company',
                        type: 'company',
                        tenant_id: compUser.tenant_id || 1
                    };
                    const jwtToken = jwt.sign(req.session.companyUser, JWT_SECRET, { expiresIn: '8h' });
                    return res.json({
                        success: true,
                        message: 'Login successful',
                        user: req.session.companyUser,
                        token: tokenForClient(req, req.session.companyUser, jwtToken),
                        redirectTo: '/company-portal'
                    });
                }
            }
            await logActivity({ user: { tenant_id: 1 }, ip: req.ip, headers: req.headers, connection: req.connection }, 'LOGIN_FAILED', { identifier: String(email || '').trim(), reason: 'user_not_found' });
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials'
            });
        }

        const user = userResult.rows[0];

        // Check if user is active
        const userStatusLower = String(user.status || '').toLowerCase();
        if (userStatusLower !== 'active') {
            return res.status(403).json({
                success: false,
                message: userStatusLower === 'suspended'
                    ? 'Account is suspended. Please contact administrator.'
                    : 'Account is inactive. Please contact administrator.'
            });
        }

        // Verify password with bcrypt
        const validPassword = await bcrypt.compare(password, user.password);
        if (!validPassword) {
            await logActivity({ user: { id: user.id, tenant_id: user.tenant_id || 1, name: user.name, username: user.username, role: user.role, store_location: user.store_location }, ip: req.ip, headers: req.headers, connection: req.connection }, 'LOGIN_FAILED', { identifier: String(email || '').trim(), reason: 'invalid_password' });
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials'
            });
        }

        // Normalize role to lowercase for internal processing and resolve canonical branch
        const normalizedRole = user.role.toLowerCase();
        const tenantId = user.tenant_id || 1;
        let resolvedStoreId = user.store_id || null;
        let resolvedStoreLoc = user.store_location || null;
        try {
            const brRes = await pool.query(
                `SELECT id, name FROM branches
                 WHERE COALESCE(tenant_id, 1) = $1
                   AND (($2::int IS NOT NULL AND id = $2::int) OR ($3::text IS NOT NULL AND (LOWER(name) = LOWER($3::text) OR LOWER(location) = LOWER($3::text))))
                 LIMIT 1`,
                [tenantId, resolvedStoreId, resolvedStoreLoc]
            );
            if (brRes.rows.length > 0) {
                resolvedStoreId = brRes.rows[0].id;
                resolvedStoreLoc = brRes.rows[0].name;
            } else {
                const fallbackBr = await pool.query(
                    'SELECT id, name FROM branches WHERE COALESCE(tenant_id, 1) = $1 ORDER BY is_main DESC NULLS LAST, id ASC LIMIT 1',
                    [tenantId]
                );
                if (fallbackBr.rows.length > 0) {
                    resolvedStoreId = resolvedStoreId || fallbackBr.rows[0].id;
                    resolvedStoreLoc = resolvedStoreLoc || fallbackBr.rows[0].name;
                }
            }
        } catch (_) { }
        const resolvedUsername = user.username || (user.email ? user.email.split('@')[0] : 'staff');
        const finalStoreLoc = resolvedStoreLoc || DEFAULT_BRANCH_NAME;

        // Set session
        req.session.user = {
            id: user.id,
            username: resolvedUsername,
            email: user.email,
            name: user.name,
            role: normalizedRole,
            tenant_id: tenantId,
            store_id: resolvedStoreId || (await mainBranchId(pool, tenantId)),
            store_location: finalStoreLoc
        };

        // Log Login Activity
        await logActivity(req, 'LOGIN', { email: user.email, username: resolvedUsername, role: user.role });

        // Generate JWT Token
        const token = jwt.sign(req.session.user, JWT_SECRET, { expiresIn: '8h' });

        // Set redirect path based on role
        const userRole = user.role.toLowerCase();
        let redirectTo = '/open-shift';
        if (userRole === 'super_admin' || userRole === 'admin' || userRole === 'manager') redirectTo = '/dashboard';
        if (userRole === 'ceo') redirectTo = '/ceo-portal';
        // Storekeepers and drivers do not run a till: Open Shift turns them away, so start them on their own page
        if (userRole === 'storekeeper' || userRole === 'driver') redirectTo = '/operations';

        // Check for active shift for cashiers to prevent flash
        if (userRole === 'cashier' || userRole === 'teller') {
            const activeShift = await pool.query('SELECT id FROM shifts WHERE user_id = $1 AND end_time IS NULL', [user.id]);
            if (activeShift.rows.length > 0) {
                redirectTo = '/pos';
            }
        }

        res.json({
            success: true,
            token: tokenForClient(req, req.session.user, token),
            redirectTo: redirectTo.replace(/^\//, ''),
            user: {
                id: user.id,
                username: resolvedUsername,
                email: user.email,
                name: user.name,
                role: user.role,
                tenant_id: tenantId,
                store_id: resolvedStoreId || (await mainBranchId(pool, tenantId)),
                store_location: finalStoreLoc
            }
        });

    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ success: false, message: 'An error occurred during login' });
    }
});

// Session Check Endpoint
app.get('/api/session', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });
    if (req.user.type === 'company') {
        return res.json({ user: req.user });
    }
    try {
        const uRes = await pool.query(
            'SELECT id, username, name, email, role, store_id, store_location, tenant_id FROM users WHERE id = $1 AND deleted_at IS NULL LIMIT 1',
            [req.user.id]
        );
        if (uRes.rows.length === 0) {
            return res.json({ user: req.user });
        }
        const dbUser = uRes.rows[0];
        const tenantId = dbUser.tenant_id || req.user.tenant_id || 1;
        let storeId = dbUser.store_id || req.user.store_id || null;
        let storeLocation = dbUser.store_location || req.user.store_location || null;
        try {
            const brRes = await pool.query(
                `SELECT id, name FROM branches
                 WHERE COALESCE(tenant_id, 1) = $1
                   AND (($2::int IS NOT NULL AND id = $2::int) OR ($3::text IS NOT NULL AND (LOWER(name) = LOWER($3::text) OR LOWER(location) = LOWER($3::text))))
                 LIMIT 1`,
                [tenantId, storeId, storeLocation]
            );
            if (brRes.rows.length > 0) {
                storeId = brRes.rows[0].id;
                storeLocation = brRes.rows[0].name;
            } else {
                const fallbackBr = await pool.query(
                    'SELECT id, name FROM branches WHERE COALESCE(tenant_id, 1) = $1 ORDER BY is_main DESC NULLS LAST, id ASC LIMIT 1',
                    [tenantId]
                );
                if (fallbackBr.rows.length > 0) {
                    storeId = storeId || fallbackBr.rows[0].id;
                    storeLocation = storeLocation || fallbackBr.rows[0].name;
                }
            }
        } catch (_) { }
        const username = dbUser.username || (dbUser.email ? dbUser.email.split('@')[0] : 'staff');
        res.json({
            user: {
                ...req.user,
                ...dbUser,
                role: (dbUser.role || req.user.role || '').toLowerCase(),
                username,
                tenant_id: tenantId,
                store_id: storeId || (await mainBranchId(pool, req.user.tenant_id || 1)),
                store_location: storeLocation || DEFAULT_BRANCH_NAME
            }
        });
    } catch (err) {
        res.json({ user: req.user });
    }
});

// Logout Endpoint
app.post('/api/logout', async (req, res) => {
    // Destroying the session alone left an issued bearer token valid for its full 8h life.
    const bearer = bearerFromHeader(req.headers['authorization']);
    if (bearer) await revokeToken(bearer);
    await logActivity(req, 'LOGOUT');
    req.session.destroy((err) => {
        if (err) {
            return res.status(500).json({ message: 'Could not log out' });
        }
        res.clearCookie('pos.sid');
        res.json({ message: 'Logged out successfully' });
    });
});

// Company Login Endpoint
app.post('/api/company/login', authLimiter, [
    body('email').isEmail(),
    body('password').isLength({ min: 6 })
], security.validateInput, async (req, res) => {
    const { email, password } = req.body;

    try {
        // Find company user by email
        const userResult = await pool.query(
            'SELECT id, company_id, company_name, email, password, contact_person, phone, address, status, tenant_id FROM company_users WHERE LOWER(email) = LOWER($1)',
            [email]
        );

        if (userResult.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials'
            });
        }

        const user = userResult.rows[0];

        // Check if user is active
        const userStatusLower = String(user.status || '').toLowerCase();
        if (userStatusLower !== 'active') {
            return res.status(403).json({
                success: false,
                message: userStatusLower === 'suspended'
                    ? 'Account is suspended. Please contact administrator.'
                    : 'Account is inactive. Please contact administrator.'
            });
        }

        // Verify password with bcrypt
        const validPassword = await bcrypt.compare(password, user.password);
        if (!validPassword) {
            await logActivity({ user: { id: user.id, tenant_id: user.tenant_id || 1, name: user.name, username: user.username, role: user.role, store_location: user.store_location }, ip: req.ip, headers: req.headers, connection: req.connection }, 'LOGIN_FAILED', { identifier: String(email || '').trim(), reason: 'invalid_password' });
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials'
            });
        }

        // Set company session
        req.session.companyUser = {
            id: user.id,
            company_id: user.company_id,
            email: user.email,
            company_name: user.company_name,
            contact_person: user.contact_person,
            phone: user.phone,
            address: user.address,
            store_id: user.id + 1000, // Use a unique offset to avoid collision with physical branches
            role: 'company',
            type: 'company',
            tenant_id: user.tenant_id || 1
        };

        // Generate JWT Token
        const token = jwt.sign(req.session.companyUser, JWT_SECRET, { expiresIn: '8h' });

        res.json({
            success: true,
            token: tokenForClient(req, req.session.companyUser, token),
            user: {
                id: user.id,
                company_id: user.company_id,
                email: user.email,
                company_name: user.company_name,
                contact_person: user.contact_person,
                phone: user.phone,
                address: user.address,
                store_id: user.id + 1000,
                role: 'company',
                type: 'company',
                tenant_id: user.tenant_id || 1
            }
        });

    } catch (error) {
        console.error('Company login error:', error);
        res.status(500).json({ success: false, message: 'An error occurred during login' });
    }
});

// Company Session Check Endpoint
app.get('/api/company/session', (req, res) => {
    if (req.session.companyUser) {
        res.json({ user: req.session.companyUser });
    } else {
        res.status(401).json({ message: 'Not authenticated' });
    }
});

// Company Logout Endpoint
app.post('/api/company/logout', async (req, res) => {
    req.session.destroy((err) => {
        if (err) {
            return res.status(500).json({ message: 'Could not log out' });
        }
        res.clearCookie('pos.sid');
        res.json({ message: 'Logged out successfully' });
    });
});

// ============ COMPANY PROFILE ENDPOINTS ============

// Get Company Profile
app.get('/api/company/profile', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        const result = await pool.query(
            `SELECT cu.id, cu.company_name, cu.contact_person, cu.email, cu.phone, cu.address, cu.status, cu.role,
                    c.tax_id, c.registration_number
             FROM company_users cu
             LEFT JOIN companies c ON cu.company_id = c.id
             WHERE cu.id = $1`,
            [userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Company profile not found' });
        }

        res.json({ profile: result.rows[0] });
    } catch (error) {
        console.error('Error fetching company profile:', error);
        res.status(500).json({ message: 'Error fetching company profile' });
    }
});

// Update Company Profile
app.put('/api/company/profile', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        const { company_name, contact_person, phone, address, tax_id, registration_number } = req.body;

        // Update company_users table
        await pool.query(
            `UPDATE company_users 
             SET company_name = $1, contact_person = $2, phone = $3, address = $4
             WHERE id = $5`,
            [company_name, contact_person, phone, address, userId]
        );

        // Update companies table (tax_id, registration_number)
        const userRow = await pool.query('SELECT company_id FROM company_users WHERE id = $1', [userId]);
        if (userRow.rows.length > 0 && userRow.rows[0].company_id) {
            await pool.query(
                `UPDATE companies SET name = $1, phone = $2, address = $3, tax_id = $4, registration_number = $5
                 WHERE id = $6`,
                [company_name, phone, address, tax_id, registration_number, userRow.rows[0].company_id]
            );
        }

        res.json({ success: true, message: 'Profile updated successfully' });
    } catch (error) {
        console.error('Error updating company profile:', error);
        res.status(500).json({ message: 'Error updating company profile' });
    }
});

// Change Company Password
app.post('/api/company/change-password', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return res.status(400).json({ message: 'Current and new passwords are required' });
        }

        if (newPassword.length < 6) {
            return res.status(400).json({ message: 'New password must be at least 6 characters' });
        }

        // Verify current password
        const userResult = await pool.query('SELECT password FROM company_users WHERE id = $1', [userId]);
        if (userResult.rows.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        const validPassword = await bcrypt.compare(currentPassword, userResult.rows[0].password);
        if (!validPassword) {
            return res.status(401).json({ message: 'Current password is incorrect' });
        }

        // Hash and update new password
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await pool.query('UPDATE company_users SET password = $1 WHERE id = $2', [hashedPassword, userId]);

        res.json({ success: true, message: 'Password changed successfully' });
    } catch (error) {
        console.error('Error changing password:', error);
        res.status(500).json({ message: 'Error changing password' });
    }
});

// ============ USER MANAGEMENT ENDPOINTS ============

// Get all users
app.get('/api/users', authenticateToken, async (req, res) => {
    try {
        // users has no RLS policy, so tenant scoping must be applied here.
        // CEO is the platform owner and keeps cross-tenant visibility.
        if (!MANAGER_ROLES.includes(req.user.role)) {
            return res.status(403).json({ message: 'Unauthorized' });
        }

        let query = `
            SELECT id, username, name as "fullName", employee_id as "employeeId", 
                   phone, email, role, store_location as store, status, created_at 
            FROM users 
            WHERE deleted_at IS NULL
        `;
        const params = [];
        let paramIndex = 1;

        if (req.user.role !== 'ceo') {
            query += ` AND tenant_id = $${paramIndex}`;
            params.push(req.user.tenant_id || 1);
            paramIndex++;
        }

        // If the requester is a manager, never show CEO or Admin accounts in user management
        if (req.user.role === 'manager' || req.user.role === 'store_manager') {
            query += ` AND LOWER(role) NOT IN ('ceo', 'admin')`;
        } else if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_location) {
            query += ` AND store_location = $${paramIndex}`;
            params.push(req.user.store_location);
        }

        query += ` ORDER BY created_at DESC`;

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Create user
app.post('/api/users', authenticateToken, async (req, res) => {
    const { username, fullName, employeeId, phone, email, role, store, password } = req.body;

    try {
        const userRole = String(req.user.role || '').toLowerCase();
        if (!['super_admin', 'admin', 'manager', 'store_manager', 'ceo'].includes(userRole)) return res.status(403).json({ message: 'Unauthorized' });

        const targetRole = String(role || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
        const ALLOWED_CREATE_ROLES = ['super_admin', 'ceo', 'admin', 'manager', 'store_manager', 'cashier', 'teller', 'storekeeper', 'driver', 'company', 'business_client'];
        let isValidRole = ALLOWED_CREATE_ROLES.includes(targetRole);
        if (!isValidRole && targetRole) {
            const customRoleCheck = await pool.query(
                'SELECT slug FROM roles WHERE LOWER(slug) = $1 AND COALESCE(tenant_id, 1) = $2 LIMIT 1',
                [targetRole, req.user.tenant_id || 1]
            ).catch(() => ({ rows: [] }));
            if (customRoleCheck.rows.length > 0) isValidRole = true;
        }
        if (!isValidRole) {
            return res.status(400).json({ message: 'Invalid role specified' });
        }
        // Strict role hierarchy: only super_admin can create super_admin; only super_admin/ceo can create ceo/admin
        if (targetRole === 'super_admin' && userRole !== 'super_admin') {
            return res.status(403).json({ message: 'Only a Super Profile can create another Super Profile account' });
        }
        if ((targetRole === 'ceo' || targetRole === 'admin') && !['super_admin', 'ceo'].includes(userRole)) {
            return res.status(403).json({ message: 'Insufficient privileges to create CEO or Administrator accounts' });
        }

        // Resolve store_id from branches table to ensure correct settings/VAT linkage
        let storeId = null;
        if (store) {
            const branchRes = await pool.query('SELECT id FROM branches WHERE location = $1 OR name = $1', [store]);
            if (branchRes.rows.length > 0) storeId = branchRes.rows[0].id;
        }

        // Require an explicit password (>= 8 chars) or DEFAULT_USER_PASS env var
        const rawPassword = (password && String(password).trim()) || process.env.DEFAULT_USER_PASS || '';
        if (rawPassword.length < 8) {
            return res.status(400).json({ message: 'Password must be at least 8 characters' });
        }
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(rawPassword, salt);

        const rawEmail = String(email || '').trim().toLowerCase();
        const rawUsername = String(username || '').trim() || (rawEmail ? rawEmail.split('@')[0] : '');
        const normalizedUsername = rawUsername
            ? rawUsername.charAt(0).toUpperCase() + rawUsername.slice(1)
            : '';
        const normalizedEmail = rawEmail || (normalizedUsername
            ? `${normalizedUsername.toLowerCase().replace(/[^a-z0-9._-]/g, '')}@okwesiwa.com`
            : '');

        if (!normalizedUsername || !normalizedEmail) {
            return res.status(400).json({ message: 'Username and email are required' });
        }

        const tenantId = req.user.tenant_id || 1;
        let normalizedEmployeeId = employeeId && String(employeeId).trim() ? String(employeeId).trim() : '';
        if (!normalizedEmployeeId) {
            const prefix = targetRole.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) || 'EMP';
            const existingRes = await pool.query(
                'SELECT employee_id, role FROM users WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL',
                [tenantId]
            );
            let maxSeq = 0;
            let roleCount = 0;
            for (const row of existingRes.rows) {
                if (String(row.role || '').toLowerCase() === targetRole) roleCount++;
                const eid = String(row.employee_id || '').trim();
                const m = eid.match(new RegExp(`^${prefix}-(\\d+)$`, 'i'));
                if (m) {
                    const n = parseInt(m[1], 10);
                    if (!isNaN(n) && n < 100000 && n > maxSeq) maxSeq = n;
                }
            }
            normalizedEmployeeId = `${prefix}-${String(Math.max(maxSeq, roleCount) + 1).padStart(3, '0')}`;
        }

        await pool.query(`
            INSERT INTO users (username, name, employee_id, phone, email, role, store_location, store_id, password, status, tenant_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Active', $10)
        `, [normalizedUsername, fullName, normalizedEmployeeId, phone, normalizedEmail, role.toLowerCase(), store, storeId, hashedPassword, tenantId]);

        await logActivity(req, 'CREATE_USER', { username: normalizedUsername, employeeId: normalizedEmployeeId, role, store });

        res.json({ success: true, message: 'User created successfully' });
    } catch (err) {
        console.error(err);

        if (err.code === '23505') { // Unique violation
            return res.status(400).json({ message: 'Username, Email or Employee ID already exists' });
        }
        res.status(500).json({ message: 'Error creating user' });
    }
});

// Update user
app.put('/api/users/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const userRole = req.user.role;
    if (!['super_admin', 'admin', 'manager', 'store_manager', 'ceo'].includes(userRole)) return res.status(403).json({ message: 'Unauthorized' });
    const { fullName, username, email, phone, role, store, status } = req.body;

    const tenantId = userTenantScope(req);

    try {
        // Prevent managers from modifying CEO or Admin accounts
        const targetRes = await pool.query(
            `SELECT role FROM users WHERE id = $1${tenantId ? ' AND tenant_id = $2' : ''}`,
            tenantId ? [id, tenantId] : [id]
        );
        if (targetRes.rows.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }
        const targetRole = (targetRes.rows[0].role || '').toLowerCase();
        if ((userRole === 'manager' || userRole === 'store_manager') && (targetRole === 'ceo' || targetRole === 'admin')) {
            return res.status(403).json({ message: 'Managers cannot modify executive accounts' });
        }

        // Resolve store_id
        let storeId = null;
        if (store) {
            const branchRes = await pool.query('SELECT id FROM branches WHERE location = $1 OR name = $1', [store]);
            if (branchRes.rows.length > 0) storeId = branchRes.rows[0].id;
        }

        // Fetch current status to determine action type
        const userRes = await pool.query('SELECT status FROM users WHERE id = $1', [id]);
        const currentStatus = userRes.rows[0]?.status;

        // Convert empty strings to null to prevent unique constraint violations on ''
        const dbUsername = username && username.trim() !== '' ? username.trim() : null;
        const dbPhone = phone && phone.trim() !== '' ? phone.trim() : null;

        const finalRole = (role || targetRes.rows[0]?.role || 'staff').toLowerCase();
        // Only the platform owner may hand out executive roles; otherwise any manager could
        // promote themselves or an accomplice to admin.
        if ((finalRole === 'super_admin' || finalRole === 'ceo' || finalRole === 'admin') && userRole !== 'ceo' && userRole !== 'super_admin') {
            return res.status(403).json({ message: 'Only the CEO can assign CEO or Admin roles' });
        }
        await pool.query(`
            UPDATE users 
            SET name = $1, username = $2, email = $3, phone = $4, role = $5, store_location = $6, store_id = $7, status = $8
            WHERE id = $9${tenantId ? ' AND tenant_id = $10' : ''}
        `, tenantId
            ? [fullName, dbUsername, email, dbPhone, finalRole, store, storeId, status, id, tenantId]
            : [fullName, dbUsername, email, dbPhone, finalRole, store, storeId, status, id]);

        let action = 'UPDATE_USER';
        if (status && currentStatus !== status) {
            if (status === 'Suspended') action = 'SUSPEND_USER';
            else if (status === 'Inactive') action = 'DEACTIVATE_USER';
            else if (status === 'Active') action = 'ACTIVATE_USER';
        }

        await logActivity(req, action, { id, username, role, status, previousStatus: currentStatus });

        res.json({ success: true, message: 'User updated successfully' });
    } catch (err) {
        console.error(err);
        if (err.code === '23505') {
            return res.status(400).json({ message: 'Username, Email or Employee ID already exists' });
        }
        res.status(500).json({ message: 'Error updating user: ' + err.message });
    }
});

// Quick status change (Active / Suspended / Inactive)
app.patch('/api/users/:id/status', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const userRole = String(req.user.role || '').toLowerCase();
    if (!['super_admin', 'admin', 'manager', 'store_manager', 'ceo'].includes(userRole)) {
        return res.status(403).json({ message: 'Unauthorized' });
    }
    const nextStatus = String(req.body?.status || '').trim();
    if (!['Active', 'Suspended', 'Inactive'].includes(nextStatus)) {
        return res.status(400).json({ message: 'Status must be Active, Suspended, or Inactive' });
    }
    if (parseInt(id, 10) === parseInt(req.user.id, 10) && nextStatus !== 'Active') {
        return res.status(400).json({ message: 'You cannot suspend or deactivate your own account' });
    }
    const tenantId = userTenantScope(req);
    try {
        const targetRes = await pool.query(
            `SELECT id, username, role, status FROM users WHERE id = $1${tenantId ? ' AND tenant_id = $2' : ''}`,
            tenantId ? [id, tenantId] : [id]
        );
        if (targetRes.rows.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }
        const target = targetRes.rows[0];
        const targetRole = String(target.role || '').toLowerCase();
        if ((userRole === 'manager' || userRole === 'store_manager') && ['ceo', 'admin', 'super_admin'].includes(targetRole)) {
            return res.status(403).json({ message: 'Managers cannot modify executive accounts' });
        }
        if (targetRole === 'super_admin' && userRole !== 'super_admin') {
            return res.status(403).json({ message: 'Only a Super Profile can modify another Super Profile account' });
        }

        await pool.query(
            `UPDATE users SET status = $1 WHERE id = $2${tenantId ? ' AND tenant_id = $3' : ''}`,
            tenantId ? [nextStatus, id, tenantId] : [nextStatus, id]
        );

        const action = nextStatus === 'Suspended' ? 'SUSPEND_USER' : (nextStatus === 'Inactive' ? 'DEACTIVATE_USER' : 'ACTIVATE_USER');
        await logActivity(req, action, { id, username: target.username, role: target.role, status: nextStatus, previousStatus: target.status });
        res.json({ success: true, status: nextStatus, message: `User status updated to ${nextStatus}` });
    } catch (err) {
        console.error('PATCH /api/users/:id/status error:', err);
        res.status(500).json({ message: 'Failed to update user status' });
    }
});

// Delete user (Permanent delete)
app.delete('/api/users/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const userRole = req.user.role;
    if (!MANAGER_ROLES.includes(userRole)) return res.status(403).json({ message: 'Unauthorized' });
    const tenantId = userTenantScope(req);
    try {
        // Scope the target to the caller's tenant and require it to exist
        const targetRes = await pool.query(
            `SELECT role FROM users WHERE id = $1${tenantId ? ' AND tenant_id = $2' : ''}`,
            tenantId ? [id, tenantId] : [id]
        );
        if (targetRes.rows.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }
        const targetRole = (targetRes.rows[0].role || '').toLowerCase();
        if ((userRole === 'manager' || userRole === 'store_manager') && (targetRole === 'ceo' || targetRole === 'admin')) {
            return res.status(403).json({ message: 'Managers cannot delete executive accounts' });
        }
        if (parseInt(id, 10) === parseInt(req.user.id, 10)) {
            return res.status(400).json({ message: 'You cannot delete your own account' });
        }
        // Soft delete: mark as deleted, revoke access — record kept for data retention
        await pool.query(
            `UPDATE users SET deleted_at = NOW(), status = 'Deleted' WHERE id = $1${tenantId ? ' AND tenant_id = $2' : ''}`,
            tenantId ? [id, tenantId] : [id]
        );
        await logActivity(req, 'SOFT_DELETE_USER', { id });
        res.json({ success: true, message: 'User deactivated (data retained for compliance)' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error deleting user' });
    }
});

// Reset Password
app.post('/api/users/:id/reset-password', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const { password } = req.body;
    const userRole = req.user.role;
    if (!MANAGER_ROLES.includes(userRole)) return res.status(403).json({ message: 'Unauthorized' });
    if (!password || String(password).length < 8) {
        return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }
    const tenantId = userTenantScope(req);

    try {
        // Scope the target to the caller's tenant and require it to exist
        const targetRes = await pool.query(
            `SELECT role FROM users WHERE id = $1${tenantId ? ' AND tenant_id = $2' : ''}`,
            tenantId ? [id, tenantId] : [id]
        );
        if (targetRes.rows.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }
        const targetRole = (targetRes.rows[0].role || '').toLowerCase();
        if ((userRole === 'manager' || userRole === 'store_manager') && (targetRole === 'ceo' || targetRole === 'admin')) {
            return res.status(403).json({ message: 'Managers cannot reset executive passwords' });
        }
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        await pool.query(
            `UPDATE users SET password = $1 WHERE id = $2${tenantId ? ' AND tenant_id = $3' : ''}`,
            tenantId ? [hashedPassword, id, tenantId] : [hashedPassword, id]
        );
        await logActivity(req, 'RESET_PASSWORD', { userId: id });
        res.json({ success: true, message: 'Password reset successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error resetting password' });
    }
});

// Update Password (Self)
app.post('/api/update-password', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    const { currentPassword, newPassword } = req.body;

    try {
        const result = await pool.query('SELECT password FROM users WHERE id = $1', [req.user.id]);
        if (result.rows.length === 0) return res.status(404).json({ message: 'User not found' });

        const valid = await bcrypt.compare(currentPassword, result.rows[0].password);
        if (!valid) return res.status(400).json({ message: 'Incorrect current password' });

        const salt = await bcrypt.genSalt(10);
        const hash = await bcrypt.hash(newPassword, salt);

        await pool.query('UPDATE users SET password = $1 WHERE id = $2', [hash, req.user.id]);
        await logActivity(req, 'UPDATE_PASSWORD_SELF');
        res.json({ success: true, message: 'Password updated successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Dashboard Data Endpoint
// How many rows a dashboard table asks for (its own Rows choice goes up to 500); 5 when it does not say
const listRows = (req) => Math.min(500, Math.max(1, parseInt(req.query.rows, 10) || 5));

app.get('/api/dashboard', authenticateToken, async (req, res) => {
    const dashRole = (req.user?.role || '').toLowerCase();
    if (!req.user || !['super_admin', 'admin', 'manager', 'store_manager', 'ceo'].includes(dashRole)) {
        return res.status(403).json({ message: 'Unauthorized' });
    }

    try {
        // Fetch fresh user info from DB to ensure we have the latest store assignment
        const userRes = await pool.query('SELECT store_id, store_location FROM users WHERE id = $1', [req.user.id]);
        const dbUser = userRes.rows[0];

        const user = req.user;
        const tenantId = user.tenant_id || 1;
        // Super Admin, CEO and Admin see every branch, or the one picked in the filter; others see their own
        const isGlobalDash = ['super_admin', 'admin', 'ceo'].includes(dashRole);
        const pickedBranch = String(req.query.branch || '').trim();
        const branchFilter = isGlobalDash && pickedBranch && pickedBranch !== 'All Branches' ? pickedBranch : null;
        const storeLocation = isGlobalDash ? branchFilter : (dbUser?.store_location || user.store_location);

        const todayStr = (() => {
            try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
            catch (_) { return new Date().toISOString().slice(0, 10); }
        })();
        const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? req.query.from : todayStr;
        const toDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? req.query.to : todayStr;
        const isAllTimeRange = fromDate <= '2001-01-01';
        const fromTs = `${fromDate} 00:00:00`;
        const toTs = `${toDate} 23:59:59.999`;

        // Filter parameters
        let locationFilter = "AND COALESCE(t.tenant_id, 1) = $3";
        let queryParams = [fromTs, toTs, tenantId];

        if (storeLocation) {
            locationFilter = "AND t.store_location = $4 AND COALESCE(t.tenant_id, 1) = $3";
            queryParams.push(storeLocation);
        }

        const _salesP = (async () => {
            // Gross Sales, Sell Returns, Invoice Due & Transactions in selected date range
            const salesSummaryRes = await pool.query(
                `SELECT
                COALESCE(SUM(t.total_amount) FILTER (WHERE COALESCE(t.is_return, false) = false), 0) AS gross_sales,
                COALESCE(SUM(ABS(t.total_amount)) FILTER (WHERE t.is_return = true), 0) AS sell_return,
                (SELECT COALESCE(SUM(t.owed), 0) FROM (${figures.OWED_SQL}) t WHERE t.created_at >= $1 AND t.created_at <= $2 ${locationFilter}) AS invoice_due,
                COUNT(*) FILTER (WHERE COALESCE(t.is_return, false) = false)::int AS txn_count
             FROM transactions t
             WHERE LOWER(t.status) IN (${figures.SALE_STATUS_SQL})
               AND t.created_at >= $1 AND t.created_at <= $2 ${locationFilter}`,
                queryParams
            );

            const grossSales = Number(salesSummaryRes.rows[0]?.gross_sales || 0);
            const totalSellReturn = Number(salesSummaryRes.rows[0]?.sell_return || 0);
            const netSales = Number((grossSales - totalSellReturn).toFixed(2));
            let invoiceDue = Number(salesSummaryRes.rows[0]?.invoice_due || 0);
            if (invoiceDue === 0 && isAllTimeRange) {
                try {
                    const custDueRes = await pool.query(
                        'SELECT COALESCE(SUM(GREATEST(current_balance, 0)), 0) AS due FROM customers WHERE COALESCE(tenant_id, 1) = $1',
                        [tenantId]
                    );
                    invoiceDue = Number(custDueRes.rows[0]?.due || 0);
                } catch (_) { }
            }

            return { salesSummaryRes, grossSales, totalSellReturn, netSales, invoiceDue };
        })();

        const _purchP = (async () => {
            // Purchases, amount still owed on them, and goods sent back, on the purchase date
            const r = await pool.query(
                `SELECT COALESCE(SUM(po.total_amount), 0) AS total_purchase,
                        COALESCE(SUM(GREATEST(COALESCE(po.total_amount, 0) - COALESCE(rt.returned, 0) - GREATEST(COALESCE(po.paid_amount, 0), COALESCE(sp.paid, 0)), 0))
                            FILTER (WHERE LOWER(COALESCE(po.status, '')) <> 'returned'), 0) AS purchase_due,
                        (SELECT COALESCE(SUM(ABS(c.qty) * COALESCE(p.cost_price, 0)), 0) FROM (${figures.STOCK_CHANGES_SQL}) c
                         LEFT JOIN LATERAL (SELECT cost_price FROM products WHERE barcode = c.barcode AND COALESCE(tenant_id, 1) = $1 ORDER BY (deleted_at IS NULL) DESC, id DESC LIMIT 1) p ON true
                         WHERE c.kind = 'purchase return' AND c.tenant_id = $1 AND c.entered_for >= $2 AND c.entered_for <= $3
                           AND ($4::text IS NULL OR c.branch_id IN (SELECT id FROM branches WHERE name = $4 OR location = $4))) AS purchase_return
                 FROM purchase_orders po
                 LEFT JOIN (SELECT purchase_order_id, SUM(amount) AS paid FROM supplier_payments WHERE COALESCE(tenant_id, 1) = $1 GROUP BY purchase_order_id) sp ON sp.purchase_order_id = po.id
                 LEFT JOIN (${figures.PO_RETURNED_SQL}) rt ON rt.po_id = po.id
                 WHERE COALESCE(po.tenant_id, 1) = $1 AND COALESCE(po.purchase_date::timestamp, po.created_at) >= $2 AND COALESCE(po.purchase_date::timestamp, po.created_at) <= $3
                   AND LOWER(COALESCE(po.status, '')) NOT IN ('cancelled', 'void', 'voided', 'deleted')
                   AND ($4::text IS NULL OR po.branch_id IN (SELECT id FROM branches WHERE name = $4 OR location = $4))`,
                [tenantId, fromTs, toTs, storeLocation || null]
            );
            return {
                totalPurchase: Number(r.rows[0].total_purchase), purchaseDue: Number(r.rows[0].purchase_due), totalPurchaseReturn: Number(r.rows[0].purchase_return)
            };
        })();

        const _expP = (async () => {
            const p = [];
            const where = figures.expenseWhere(p, { tenantId, branch: storeLocation || '', from: fromDate, to: toDate });
            const r = await pool.query(`SELECT COALESCE(SUM(${figures.EXPENSE_AMOUNT_SQL}), 0) AS total FROM expenses e WHERE ${where}`, p);
            return { totalExpense: Number(r.rows[0].total) };
        })();

        const _stockP = (async () => {
            // Low & Out of Stock Logic
            let lowStockCount = 0;
            let outOfStockCount = 0;

            if (storeLocation && !isGlobalDash) {
                // Generic branch lookup — fetch BOTH name and location from branches table
                // stock_levels keys may be stored under the branch name, location, or a historical variant
                const branchLookup = await pool.query(
                    'SELECT name, location FROM branches WHERE name = $1 OR location = $1 LIMIT 1',
                    [storeLocation]
                );
                const branchRow = branchLookup.rows[0];

                const candidates = [storeLocation, branchRow?.name, branchRow?.location].filter(Boolean);

                const productsRes = await pool.query(
                    'SELECT stock_levels, reorder_level FROM products WHERE tenant_id = $1 AND deleted_at IS NULL',
                    [req.user.tenant_id]
                );

                for (const product of productsRes.rows) {
                    const branchStock = resolveBranchStockFromLevels(product.stock_levels, candidates);
                    const reorder = product.reorder_level ?? 10;
                    if (branchStock <= 0) outOfStockCount++;
                    else if (branchStock <= reorder) lowStockCount++;
                }
            } else {
                // Admin/CEO global view — sum total stock across all branches per product
                const stockRes = await pool.query(
                    `WITH BranchTotals AS (
                    SELECT 
                        COALESCE((
                            SELECT SUM(CAST(value AS NUMERIC)) 
                            FROM jsonb_each_text(COALESCE(stock_levels, '{}'))
                        ), COALESCE(stock, 0)) as total_stock,
                        COALESCE(reorder_level, 10) as target_reorder
                    FROM products 
                    WHERE tenant_id = $1 AND deleted_at IS NULL
                 )
                 SELECT 
                    SUM(CASE WHEN total_stock <= 0 THEN 1 ELSE 0 END) as out_of_stock,
                    SUM(CASE WHEN total_stock > 0 AND total_stock <= target_reorder THEN 1 ELSE 0 END) as low_stock
                 FROM BranchTotals`,
                    [req.user.tenant_id]
                );
                outOfStockCount = parseInt(stockRes.rows[0].out_of_stock || 0);
                lowStockCount = parseInt(stockRes.rows[0].low_stock || 0);
            }

            return { lowStockCount, outOfStockCount };
        })();

        const _recentP = (async () => {
            // Recent Transactions (scoped to selected date range)
            let recentWhere = "WHERE LOWER(t.status) IN ('completed', 'part-paid') AND COALESCE(t.is_return, false) = FALSE AND COALESCE(t.tenant_id, 1) = $3 AND t.created_at >= $1 AND t.created_at <= $2";
            let recentParams = [fromTs, toTs, tenantId];

            if (storeLocation) {
                recentParams.push(storeLocation);
                recentWhere += ` AND t.store_location = $${recentParams.length}`;
            }

            const recentRes = await pool.query(
                `SELECT t.*,
             CASE WHEN t.is_return THEN 'RETURN' ELSE 'SALE' END as type,
             CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END as cashier_name,
             u.username as cashier_username, u.role as cashier_role
             FROM transactions t 
             LEFT JOIN users u ON t.user_id = u.id 
             ${recentWhere}
             ORDER BY t.created_at DESC LIMIT ${listRows(req)}`,
                recentParams
            );
            // The table shows one line per sale: leave the item lists out of a long answer
            if (listRows(req) > 5) for (const t of recentRes.rows) { delete t.items; delete t.delivery_info; delete t.tax_breakdown; }

            return { recentRes };
        })();

        const _cashierP = (async () => {
            // Cashier Performance Stats (in selected date range)
            let cashierWhere = "AND COALESCE(t.tenant_id, 1) = $3";
            const cashierParams = [fromTs, toTs, tenantId];
            if (storeLocation) {
                cashierWhere += " AND t.store_location = $4";
                cashierParams.push(storeLocation);
            }

            const cashierRes = await pool.query(
                `SELECT CONCAT(u.name, ' (@', u.username, ' - ', u.role, ')') as cashier, 
                    COUNT(t.id) FILTER (WHERE COALESCE(t.is_return, false) = false) as transaction_count,
                    SUM(t.total_amount) as total_sales
             FROM transactions t
             LEFT JOIN users u ON t.user_id = u.id
             WHERE LOWER(t.status) IN (${figures.SALE_STATUS_SQL}) AND t.created_at >= $1 AND t.created_at <= $2 ${cashierWhere}
             GROUP BY u.name, u.username, u.role
             ORDER BY total_sales DESC LIMIT ${listRows(req)}`,
                cashierParams
            );

            return { cashierRes };
        })();

        // Company invoices and proformas of the period, for the leadership dashboard
        const _companyP = (async () => {
            if (!['super_admin', 'ceo', 'admin'].includes(String(req.user.role || '').toLowerCase())) return [];
            return (await pool.query(
                `SELECT * FROM (
                    SELECT 'Proforma' AS type, invoice_number, issue_date AS date, total_amount AS amount, status, id FROM proforma_invoices
                    WHERE COALESCE(tenant_id, 1) = $3 AND issue_date >= $1::timestamp::date AND issue_date <= $2::timestamp::date
                    UNION ALL
                    SELECT 'Sales', invoice_number, issue_date, total_amount, status, id FROM sales_invoices
                    WHERE COALESCE(tenant_id, 1) = $3 AND issue_date >= $1::timestamp::date AND issue_date <= $2::timestamp::date
                 ) a ORDER BY date DESC, id DESC LIMIT ${listRows(req)}`, [fromTs, toTs, tenantId])).rows;
        })().catch((e) => { console.error('Dashboard company activity:', e.message); return []; });

        const [{ salesSummaryRes, grossSales, totalSellReturn, netSales, invoiceDue }, { totalPurchase, purchaseDue, totalPurchaseReturn }, { totalExpense }, { lowStockCount, outOfStockCount }, { recentRes }, { cashierRes }] =
            await Promise.all([_salesP, _purchP, _expP, _stockP, _recentP, _cashierP]);
        const companyActivity = await _companyP;

        res.json({
            stats: {
                totalSales: grossSales,
                invoiceDue,
                netSales,
                totalSellReturn,
                totalPurchase,
                purchaseDue,
                totalPurchaseReturn,
                totalExpense,
                totalTransactions: parseInt(salesSummaryRes.rows[0]?.txn_count || 0),
                lowStockCount: lowStockCount,
                outOfStockCount: outOfStockCount
            },
            recentTransactions: recentRes.rows,
            cashierStats: cashierRes.rows,
            companyActivity,
            branch: storeLocation || 'All Branches',
            range: { from: fromDate, to: toDate }
        });
        await logActivity(req, 'VIEW_DASHBOARD');
    } catch (err) {
        console.error('Dashboard error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Shift Management Endpoints
app.get('/api/shifts/active', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    try {
        const result = await pool.query(
            "SELECT * FROM shifts WHERE user_id = $1 AND end_time IS NULL",
            [req.user.id]
        );
        if (result.rows.length > 0) {
            return res.json({ active: true, shift: result.rows[0] });
        }
        if (MANAGER_ROLES.includes((req.user.role || '').toLowerCase())) {
            return res.json({
                active: true,
                managerBypass: true,
                shift: {
                    id: 'mgr-' + req.user.id,
                    user_id: req.user.id,
                    role: req.user.role,
                    store_location: req.user.store_location
                }
            });
        }
        res.json({ active: false, shift: undefined });
    } catch (err) {
        res.status(500).json({ message: 'Server error' });
    }
});

app.post('/api/shifts/open', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    const { startCash, notes } = req.body;
    const openingCash = parseFloat(startCash);
    if (startCash === undefined || startCash === null || String(startCash).trim() === '' || !Number.isFinite(openingCash) || openingCash < 0) {
        return res.status(400).json({ message: 'Cash in hand is required and must be 0 or greater' });
    }

    try {
        const existing = await pool.query(
            'SELECT id FROM shifts WHERE user_id = $1 AND end_time IS NULL',
            [req.user.id]
        );
        if (existing.rows.length > 0) {
            return res.status(409).json({ message: 'A shift is already open', shiftId: existing.rows[0].id });
        }

        // The partial unique index on shifts(user_id) WHERE end_time IS NULL makes a
        // simultaneous double-open fail loudly instead of creating two overlapping shifts.
        await pool.query(
            "INSERT INTO shifts (user_id, start_cash, notes) VALUES ($1, $2, $3)",
            [req.user.id, Number.isFinite(openingCash) ? openingCash : 0, notes]
        );
        // Automatically log staff attendance clock-in when shift opens
        try {
            const now = new Date();
            const isLate = now.getHours() > 8 || (now.getHours() === 8 && now.getMinutes() > 15);
            await pool.query(
                `INSERT INTO staff_attendance (tenant_id, user_id, staff_name, is_late)
                 SELECT $1, $2, $3, $4
                 WHERE NOT EXISTS (SELECT 1 FROM staff_attendance WHERE user_id = $2 AND tenant_id = $1 AND clock_out IS NULL)`,
                [req.user.tenant_id || 1, req.user.id, req.user.name || req.user.username || 'Staff', isLate]
            );
        } catch (_) { }
        await logActivity(req, 'OPEN_SHIFT', { startCash });
        res.json({ success: true });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ message: 'A shift is already open' });
        }
        console.error('Shift open error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Same figures as Register Details, so no two screens can disagree about the cash in the drawer
app.get('/api/shifts/summary', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });
    try {
        const open = await pool.query('SELECT 1 FROM shifts WHERE user_id = $1 AND end_time IS NULL', [req.user.id]);
        if (!open.rows.length) return res.status(404).json({ message: 'No active shift found' });
        let code = 200, rd = null;
        await registerDetails({ user: req.user, query: {} }, { status(c) { code = c; return this; }, json(d) { rd = d; return this; } });
        if (code !== 200 || !rd) return res.status(500).json({ message: 'Server error' });
        const by = (test) => rd.payments_collected.filter(p => test(String(p.method))).reduce((t, p) => t + p.amount, 0);
        res.json({
            startCash: rd.cash_drawer.opening_balance,
            cashSales: rd.cash_drawer.cash_sales,
            momoSales: by(m => m.startsWith('momo') || m.includes('mobile')),
            cardSales: by(m => m === 'card'),
            expectedCash: rd.cash_drawer.expected_cash
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

async function registerDetails(req, res) {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });
    const tenantId = req.user.tenant_id || 1;
    try {
        const shiftId = req.query.shift_id ? parseInt(req.query.shift_id, 10) : null;
        let shift = null;
        if (shiftId) {
            const sr = await pool.query('SELECT * FROM shifts WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 LIMIT 1', [shiftId, tenantId]);
            shift = sr.rows[0] || null;
        }
        if (!shift) {
            const sr = await pool.query(
                'SELECT * FROM shifts WHERE user_id = $1 AND end_time IS NULL ORDER BY start_time DESC LIMIT 1',
                [req.user.id]
            );
            shift = sr.rows[0] || null;
        }
        const nowIso = new Date().toISOString();
        const ghanaToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
        const startTime = shift ? new Date(shift.start_time).toISOString() : `${ghanaToday}T00:00:00.000Z`;
        const endTime = (shift && shift.end_time) ? new Date(shift.end_time).toISOString() : nowIso;
        const openingBalance = shift ? Number(shift.start_cash || 0) : 0;
        const targetUserId = shift ? shift.user_id : req.user.id;

        const txRes = await pool.query(
            `SELECT id, total_amount, paid_amount, balance_due, change_amount, payment_method, payment_splits,
                    items, is_return, status, store_location, created_at
             FROM transactions
             WHERE COALESCE(tenant_id, 1) = $1
               AND user_id = $2
               AND created_at >= $3::timestamptz
               AND created_at <= $4::timestamptz
               AND status IN ('completed', 'part-paid', 'due')
               AND deleted_at IS NULL`,
            [tenantId, targetUserId, startTime, endTime]
        );
        const txns = txRes.rows;
        const regTxnIds = txns.map(t => t.id);

        let grossSales = 0, totalRefund = 0, cashSales = 0, cashRefunds = 0, totalCollected = 0;
        const payMap = new Map();
        const prodMap = new Map();
        const allBarcodes = new Set();

        for (const t of txns) {
            const amt = Math.abs(Number(t.total_amount || 0));
            const isRet = Boolean(t.is_return);
            const pm = String(t.payment_method || 'cash').toLowerCase();
            if (isRet) {
                totalRefund += amt;
                // paid_amount on a return is the money handed back; the rest cancelled a debt. Older returns have none.
                const back = Math.abs(Number(t.paid_amount || 0));
                if (pm === 'cash') cashRefunds += back > 0 ? back : amt;
            } else {
                grossSales += amt;
                const due = Math.max(0, Number(t.balance_due || 0));
                const rawPaid = Number(t.paid_amount || 0);
                const collected = rawPaid > 0 ? Math.min(amt, rawPaid) : (due <= 0.009 ? amt : 0);
                totalCollected += collected;

                let splits = t.payment_splits;
                if (typeof splits === 'string') { try { splits = JSON.parse(splits || '[]'); } catch (_) { splits = []; } }
                if (Array.isArray(splits) && splits.length) {
                    const chg = Number(t.change_amount || 0);
                    let chgLeft = chg;
                    for (const sp of splits) {
                        const sm = String(sp.method || 'cash').toLowerCase();
                        if (sm === 'customer_credit' || sm === 'credit') continue;
                        let sa = Number(sp.amount || 0);
                        if (sm === 'cash' && chgLeft > 0) {
                            const take = Math.min(sa, chgLeft);
                            sa -= take;
                            chgLeft -= take;
                        }
                        if (sa <= 0) continue;
                        payMap.set(sm, (payMap.get(sm) || 0) + sa);
                        if (sm === 'cash') cashSales += sa;
                    }
                } else if (collected > 0) {
                    payMap.set(pm, (payMap.get(pm) || 0) + collected);
                    if (pm === 'cash') cashSales += collected;
                }

                let items = t.items;
                if (typeof items === 'string') { try { items = JSON.parse(items || '[]'); } catch (_) { items = []; } }
                if (Array.isArray(items)) {
                    for (const it of items) {
                        const bc = String(it.barcode || it.sku || '').trim();
                        if (bc) allBarcodes.add(bc);
                        const nm = String(it.name || it.product_name || 'Item').trim();
                        const qty = Number(it.qty ?? it.quantity ?? 0);
                        const lineAmt = Number(it.line_total ?? it.total ?? (Number(it.price || 0) * qty));
                        const key = bc || nm.toLowerCase();
                        const prev = prodMap.get(key) || { sku: bc, name: nm, quantity: 0, total_amount: 0 };
                        prev.quantity = Number((prev.quantity + qty).toFixed(3));
                        prev.total_amount = Number((prev.total_amount + lineAmt).toFixed(2));
                        prodMap.set(key, prev);
                    }
                }
            }
        }

        // Due payments collected in this shift window (cash & all)
        let cashDuePayments = 0;
        let dueCollectedForReg = 0;
        try {
            const dpRes = await pool.query(
                `SELECT amount, payment_method, transaction_id
                 FROM credit_sale_payments
                 WHERE tenant_id = $1 AND paid_at >= $2::timestamptz AND paid_at <= $3::timestamptz
                   AND received_by = $4`,
                [tenantId, startTime, endTime, targetUserId]
            );
            for (const dp of dpRes.rows) {
                const a = Number(dp.amount || 0);
                const m = String(dp.payment_method || 'cash').toLowerCase();
                if (m === 'cash') cashDuePayments += a;
                if (regTxnIds.includes(dp.transaction_id)) dueCollectedForReg += a;
            }
        } catch (_) {}

        // Debt payments taken on the Customers page by this user
        try {
            const cpRes = await pool.query(
                `SELECT COALESCE(SUM(amount), 0) AS total FROM customer_payments
                 WHERE COALESCE(tenant_id, 1) = $1 AND payment_date >= $2::timestamptz AND payment_date <= $3::timestamptz
                   AND recorded_by = $4 AND LOWER(COALESCE(payment_method, 'cash')) = 'cash'`,
                [tenantId, startTime, endTime, targetUserId]
            );
            cashDuePayments += Number(cpRes.rows[0]?.total || 0);
        } catch (_) {}

        // Cash expenses recorded by this user in this shift window (other tills have their own drawers)
        let cashExpenses = 0;
        try {
            const exRes = await pool.query(
                `SELECT COALESCE(SUM(${figures.EXPENSE_PAID_SQL}), 0) AS total
                 FROM expenses e
                 WHERE COALESCE(tenant_id, 1) = $1
                   AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz
                   AND created_by = $4
                   AND LOWER(COALESCE(payment_method, 'cash')) = 'cash'`,
                [tenantId, startTime, endTime, targetUserId]
            );
            cashExpenses = Number(exRes.rows[0]?.total || 0);
        } catch (_) {}

        // Map SKUs to Brands
        const brandLookup = new Map();
        if (allBarcodes.size > 0) {
            try {
                const bRes = await pool.query(
                    `SELECT barcode, COALESCE(NULLIF(TRIM(brand), ''), 'Unbranded') AS brand
                     FROM products WHERE COALESCE(tenant_id, 1) = $1 AND barcode = ANY($2::text[])`,
                    [tenantId, [...allBarcodes]]
                );
                bRes.rows.forEach(r => brandLookup.set(String(r.barcode).trim(), r.brand));
            } catch (_) {}
        }

        const productsSold = [...prodMap.values()].sort((a, b) => b.total_amount - a.total_amount);
        const brandMap = new Map();
        for (const p of productsSold) {
            const br = (p.sku && brandLookup.get(p.sku)) || 'Unbranded';
            const prev = brandMap.get(br) || { brand: br, quantity: 0, total_amount: 0 };
            prev.quantity = Number((prev.quantity + p.quantity).toFixed(3));
            prev.total_amount = Number((prev.total_amount + p.total_amount).toFixed(2));
            brandMap.set(br, prev);
        }
        const brandsSold = [...brandMap.values()].sort((a, b) => b.total_amount - a.total_amount);

        let userMeta = { name: req.user.name || req.user.username || 'Staff', email: req.user.email || '', store_location: '' };
        try {
            const uRes = await pool.query(
                `SELECT COALESCE(NULLIF(TRIM(name), ''), NULLIF(TRIM(username), ''), 'Staff') AS name,
                        COALESCE(TRIM(email), '') AS email,
                        COALESCE(TRIM(store_location), '') AS store_location
                 FROM users WHERE id = $1 LIMIT 1`,
                [targetUserId]
            );
            if (uRes.rows[0]) userMeta = uRes.rows[0];
        } catch (_) {}
        const firstTxLoc = txns.find(t => t && t.store_location)?.store_location || '';
        const businessLocation = String((shift && shift.store_location) || firstTxLoc || userMeta.store_location || '').trim() || '—';

        const expectedCash = Number((openingBalance + cashSales + cashDuePayments - cashRefunds - cashExpenses).toFixed(2));
        const netSales = Number((grossSales - totalRefund).toFixed(2));
        const pendingFromCustomers = Math.max(0, Number((grossSales - totalCollected).toFixed(2)));

        res.json({
            meta: {
                user_name: userMeta.name || 'Staff',
                email: userMeta.email || '—',
                business_location: businessLocation
            },
            window: { start_time: startTime, end_time: endTime, opening_balance: openingBalance, has_active_shift: Boolean(shift && !shift.end_time) },
            cash_drawer: {
                opening_balance: Number(openingBalance.toFixed(2)),
                cash_sales: Number(cashSales.toFixed(2)),
                cash_due_payments: Number(cashDuePayments.toFixed(2)),
                cash_refunds: Number(cashRefunds.toFixed(2)),
                cash_expenses: Number(cashExpenses.toFixed(2)),
                expected_cash: expectedCash
            },
            sales_summary: {
                gross_sales: Number(grossSales.toFixed(2)),
                total_refund: Number(totalRefund.toFixed(2)),
                net_sales: netSales
            },
            payments_collected: [...payMap.entries()].map(([method, amount]) => ({ method, amount: Number(amount.toFixed(2)) })),
            receivables: {
                gross_sales: Number(grossSales.toFixed(2)),
                total_collected: Number(totalCollected.toFixed(2)),
                due_collected_for_register: Number(dueCollectedForReg.toFixed(2)),
                pending_from_customers: pendingFromCustomers
            },
            products_sold: productsSold,
            products_totals: {
                total_qty: Number(productsSold.reduce((s, p) => s + p.quantity, 0).toFixed(3)),
                grand_total: Number(productsSold.reduce((s, p) => s + p.total_amount, 0).toFixed(2))
            },
            brands_sold: brandsSold,
            brands_totals: {
                total_qty: Number(brandsSold.reduce((s, b) => s + b.quantity, 0).toFixed(3)),
                grand_total: Number(brandsSold.reduce((s, b) => s + b.total_amount, 0).toFixed(2))
            }
        });
    } catch (err) {
        console.error('GET /api/shifts/register-details error:', err);
        res.status(500).json({ message: 'Failed to load register details' });
    }
}
app.get('/api/shifts/register-details', authenticateToken, registerDetails);

app.post('/api/shifts/close', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });
    const { endCash, notes } = req.body;
    try {
        const result = await pool.query(
            "UPDATE shifts SET end_time = NOW(), end_cash = $1, notes = $2, status = 'closed' WHERE user_id = $3 AND end_time IS NULL RETURNING id",
            [endCash, notes, req.user.id]
        );
        await logActivity(req, 'CLOSE_SHIFT', { endCash });
        if (result.rowCount === 0) return res.status(400).json({ message: 'No active shift to close' });
        // Automatically clock out open attendance record when shift closes
        try {
            await pool.query(
                `UPDATE staff_attendance
                 SET clock_out = NOW(),
                     hours_worked = ROUND(EXTRACT(EPOCH FROM (NOW() - clock_in)) / 3600.0, 2)
                 WHERE user_id = $1 AND COALESCE(tenant_id, 1) = $2 AND clock_out IS NULL`,
                [req.user.id, req.user.tenant_id || 1]
            );
        } catch (_) { }
        res.json({ success: true });
    } catch (err) { console.error(err); res.status(500).json({ message: 'Server error' }); }
});

// Get shift history for reports
app.get('/api/shifts/history', authenticateToken, async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const isRestricted = !['super_admin', 'admin', 'ceo'].includes((req.user.role || '').toLowerCase());
        const userBranch = req.user.store_location || DEFAULT_BRANCH_NAME;

        let query = `
            SELECT s.*, u.name as user_name, u.store_location as branch,
                   COALESCE(SUM(t.total_amount), 0) as total_sales
            FROM shifts s
            LEFT JOIN users u ON s.user_id = u.id
            LEFT JOIN transactions t ON t.user_id = s.user_id 
                AND COALESCE(t.tenant_id, 1) = $1
                AND t.created_at >= s.start_time 
                AND (s.end_time IS NULL OR t.created_at <= s.end_time)
                AND LOWER(t.status) IN (${figures.SALE_STATUS_SQL})
            WHERE COALESCE(s.tenant_id, 1) = $1
        `;
        let params = [tenantId];

        // Filter by branch for non-admin/CEO users
        if (isRestricted) {
            query += ` AND u.store_location = $2`;
            params.push(userBranch);
        }

        query += ` GROUP BY s.id, u.name, u.store_location ORDER BY s.start_time DESC`;

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error('Shift history error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Promotions Endpoints
app.get('/api/promotions', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });
    try {
        let query;
        let params = [];

        // Filter by branch for non-CEO/Admin users if they are assigned to a store
        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            // For branch users, show only their branch's usage in 'total_discounted'
            query = `
                SELECT p.code, p.discount_percentage, p.created_at, p.branch_id,
                       COALESCE(b.name, 'Global') as branch_name,
                       COALESCE(pu.total_discounted, 0) as total_discounted
                FROM promotions p
                LEFT JOIN branches b ON p.branch_id = b.id
                LEFT JOIN promotion_usage pu ON p.code = pu.promotion_code AND pu.branch_id = $1
                WHERE p.tenant_id = $2 AND p.branch_id = $1 AND p.deleted_at IS NULL
                ORDER BY p.created_at DESC`;
            params.push(req.user.store_id, req.user.tenant_id);
        } else {
            // For Admin/CEO, show global total_discounted
            query = `
                SELECT p.*, COALESCE(b.name, 'Global') as branch_name 
                FROM promotions p
                LEFT JOIN branches b ON p.branch_id = b.id
                WHERE p.tenant_id = $1 AND p.deleted_at IS NULL
                ORDER BY p.created_at DESC`;
            params.push(req.user.tenant_id);
        }

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

app.post('/api/promotions', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });
    const { code, discount } = req.body;
    const branchId = req.user.store_id;

    try {
        // Check if a soft-deleted promotion with the same code exists for this tenant
        const deletedRes = await pool.query(
            'SELECT id FROM promotions WHERE code = $1 AND tenant_id = $2 AND deleted_at IS NOT NULL LIMIT 1',
            [code, req.user.tenant_id]
        );

        if (deletedRes.rows.length > 0) {
            // RESTORE: clear deleted_at and update discount/branch with new values
            await pool.query(
                'UPDATE promotions SET discount_percentage = $1, branch_id = $2, deleted_at = NULL WHERE code = $3 AND tenant_id = $4',
                [discount, branchId, code, req.user.tenant_id]
            );
            await logActivity(req, 'RESTORE_PROMOTION', { code, discount, branchId });
            return res.json({ success: true, restored: true });
        }

        // Fresh INSERT — no deleted record found for this code
        await pool.query(
            'INSERT INTO promotions (code, discount_percentage, branch_id, tenant_id) VALUES ($1, $2, $3, $4)',
            [code, discount, branchId, req.user.tenant_id]
        );
        await logActivity(req, 'CREATE_PROMOTION', { code, discount, branchId, tenantId: req.user.tenant_id });
        res.json({ success: true });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ message: `Promotion code "${code}" already exists and is active.` });
        }
        console.error(err);
        res.status(500).json({ message: 'Error creating promotion' });
    }
});

app.delete('/api/promotions/:code', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });
    try {
        // Soft delete: hidden from frontend but kept for compliance
        let query = 'UPDATE promotions SET deleted_at = NOW() WHERE code = $1 AND tenant_id = $2 AND deleted_at IS NULL';
        let params = [req.params.code, req.user.tenant_id];

        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ' AND branch_id = $3';
            params.push(req.user.store_id);
        }

        const result = await pool.query(query, params);
        if (result.rowCount === 0) {
            return res.status(404).json({ message: 'Promotion not found or access denied' });
        }

        await logActivity(req, 'SOFT_DELETE_PROMOTION', { code: req.params.code });
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error deleting promotion' });
    }
});

app.get('/api/promotions/validate/:code', authenticateToken, async (req, res) => {
    try {
        let query = 'SELECT * FROM promotions WHERE code = $1 AND tenant_id = $2 AND deleted_at IS NULL';
        let params = [req.params.code, req.user.tenant_id];

        // Validate branch applicability
        if (req.user && req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ' AND branch_id = $3';
            params.push(req.user.store_id);
        }

        const result = await pool.query(query, params);
        if (result.rows.length > 0) {
            res.json(result.rows[0]);
        } else {
            res.status(404).json({ message: 'Invalid promo code' });
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Products Endpoints
const stockLevelsInitTenants = new Set();
app.get('/products', authenticateToken, async (req, res) => {
    try {
        const userBranch = req.user.store_location;
        const isRestricted = !['super_admin', 'admin', 'ceo'].includes((req.user.role || '').toLowerCase());

        // Initialize stock_levels once per tenant (avoid write-on-read on every GET)
        const _tid = req.user.tenant_id || 1;
        if (!stockLevelsInitTenants.has(_tid)) {
            const _mainName = await mainBranchName(pool, _tid);
            await pool.query(`
                UPDATE products 
                SET stock_levels = jsonb_build_object($2::text, COALESCE(stock, 0))
                WHERE (stock_levels IS NULL OR stock_levels = '{}'::jsonb) AND tenant_id = $1
            `, [_tid, _mainName]);
            stockLevelsInitTenants.add(_tid);
        }

        // Support Pagination & Search parameters (cap limit=all at 5000 to prevent OOM)
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limitParam = req.query.limit;
        const limit = limitParam === 'all' ? 5000 : Math.min(5000, Math.max(1, parseInt(limitParam) || 20));
        const offset = (page - 1) * limit;
        const search = req.query.search ? req.query.search.trim() : null;

        let queryParams = [req.user.tenant_id];
        let whereClause = `WHERE tenant_id = $1 AND deleted_at IS NULL`;

        if (search) {
            queryParams.push(`%${search}%`);
            whereClause += ` AND (name ILIKE $2 OR barcode ILIKE $2 OR category ILIKE $2)`;
        }

        let limitClause = '';
        if (limit !== null) {
            queryParams.push(limit);
            limitClause = `LIMIT $${queryParams.length}`;
            queryParams.push(offset);
            limitClause += ` OFFSET $${queryParams.length}`;
        }

        // Get products and ensure total stock matches sum of location stocks
        const productsOrder = search
            ? 'ORDER BY CASE WHEN COALESCE(stock, 0) > 0 THEN 0 ELSE 1 END, name'
            : 'ORDER BY name';
        const result = await pool.query(`
            SELECT 
                *,
                COUNT(*) OVER() AS total_count,
                COALESCE(
                    (SELECT SUM(CAST(value AS NUMERIC)) 
                     FROM jsonb_each_text(COALESCE(stock_levels, '{}'))),
                    0
                ) as calculated_total
            FROM products 
            ${whereClause}
            ${productsOrder}
            ${limitClause}
        `, queryParams);

        const totalItems = result.rows.length > 0 ? parseInt(result.rows[0].total_count) : 0;
        const totalPages = limit ? Math.ceil(totalItems / limit) : 1;

        // Process rows - recalculate stock from stock_levels to keep in sync
        const rows = result.rows.map(p => {
            if (isRestricted && userBranch) {
                // Branch View: Show only stock for this branch (dynamic — works for any branch name)
                const levels = p.stock_levels || {};
                const levelsObj = typeof levels === 'string' ? JSON.parse(levels) : levels;
                let bStock = 0;
                for (const key of Object.keys(levelsObj)) {
                    if (key.toLowerCase() === (userBranch || '').toLowerCase()) {
                        bStock += toQty(levelsObj[key]);
                    }
                }
                p.stock = bStock;
            } else {
                // Admin/CEO View: Show total stock
                if (p.stock_levels && typeof p.stock_levels === 'object') {
                    p.stock = p.calculated_total;
                } else if (!p.stock_levels) {
                    p.stock_levels = { [_mainName]: p.stock || 0 };
                }
            }
            delete p.calculated_total; // Remove the helper column
            return p;
        });

        // Pass Pagination Meta Data via Headers
        res.setHeader('X-Total-Count', totalItems);
        res.setHeader('X-Total-Pages', totalPages);
        res.setHeader('X-Current-Page', page);

        await logActivity(req, 'VIEW_INVENTORY_LIST');
        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// API-prefixed routes for front-end compatibility
app.get('/api/products', authenticateToken, async (req, res) => {
    try {
        const uRes = await pool.query('SELECT store_id, store_location FROM users WHERE id = $1', [req.user.id]).catch(() => ({ rows: [] }));
        const dbUser = uRes.rows[0] || {};
        const userStoreId = dbUser.store_id || req.user.store_id || null;
        const userBranch = dbUser.store_location || req.user.store_location || '';
        const isRestricted = !['super_admin', 'admin', 'ceo'].includes((req.user.role || '').toLowerCase());
        const bRes = isRestricted
            ? await pool.query(
                'SELECT id, name, location FROM branches WHERE ($1::int IS NOT NULL AND id = $1::int) OR LOWER(name) = LOWER($2) OR LOWER(location) = LOWER($2) LIMIT 1',
                [userStoreId, userBranch]
            ).catch(() => ({ rows: [] }))
            : { rows: [] };
        const branchRow = bRes.rows[0] || {};
        const branchCandidates = [branchRow.name, userBranch, branchRow.location].filter(Boolean);

        // Ensure all products have stock_levels initialized
        const _mainName = await mainBranchName(pool, req.user.tenant_id || 1);
        await pool.query(`
            UPDATE products 
            SET stock_levels = jsonb_build_object($2::text, COALESCE(stock, 0))
            WHERE (stock_levels IS NULL OR stock_levels = '{}'::jsonb) AND tenant_id = $1
        `, [req.user.tenant_id || 1, _mainName]);

        // Support Pagination & Search parameters (cap limit=all at 5000 to prevent OOM)
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limitParam = req.query.limit;
        // limit=all feeds the product pickers (stock adjustments, transfers, purchases, labels, sell).
        // It returns the whole catalogue, so it leaves out the heavy columns those pages never use;
        // a 5000 cap here hid every product after the first 5000 from those pages.
        const isAll = limitParam === 'all';
        const limit = isAll ? 200000 : Math.min(5000, Math.max(1, parseInt(limitParam) || 20));
        const offset = (page - 1) * limit;
        const search = req.query.search ? req.query.search.trim() : null;

        let queryParams = [req.user.tenant_id || 1];
        let whereClause = `WHERE tenant_id = $1 AND deleted_at IS NULL`;

        if (search) {
            queryParams.push(`%${search}%`);
            whereClause += ` AND (name ILIKE $2 OR barcode ILIKE $2 OR category ILIKE $2)`;
        }

        let limitClause = '';
        if (limit !== null) {
            queryParams.push(limit);
            limitClause = `LIMIT $${queryParams.length}`;
            queryParams.push(offset);
            limitClause += ` OFFSET $${queryParams.length}`;
        }

        const productsOrder = search
            ? 'ORDER BY CASE WHEN COALESCE(stock, 0) > 0 THEN 0 ELSE 1 END, name'
            : 'ORDER BY name';
        const columns = isAll
            ? `id, barcode, name, category, sub_category, brand, price, cost_price, stock, stock_levels, reorder_level,
               selling_unit, packaging_unit, conversion_rate, units, price_groups, applicable_tax, applicable_tax_name, tax_type,
               product_type, manage_stock, not_for_selling, track_batch, track_expiry, enable_sr_no,
               warranty_id, warranty_name, warranty_duration, warranty_duration_type, business_locations, created_at`
            : '*';
        const result = await pool.query(`
            SELECT 
                ${columns},
                COUNT(*) OVER() AS total_count,
                COALESCE(
                    (SELECT SUM(CAST(value AS NUMERIC)) 
                     FROM jsonb_each_text(COALESCE(stock_levels, '{}'))),
                    0
                ) as calculated_total
            FROM products 
            ${whereClause}
            ${productsOrder}
            ${limitClause}
        `, queryParams);

        const totalItems = result.rows.length > 0 ? parseInt(result.rows[0].total_count) : 0;
        const totalPages = limit ? Math.ceil(totalItems / limit) : 1;

        const rows = result.rows.map(p => {
            if (isRestricted && branchCandidates.length) {
                const bStock = resolveBranchStockFromLevels(p.stock_levels, branchCandidates);
                p.stock_for_branch = bStock;
                p.stock = bStock;
            } else {
                if (p.stock_levels && typeof p.stock_levels === 'object') {
                    p.stock = p.calculated_total;
                } else if (!p.stock_levels) {
                    p.stock_levels = { [_mainName]: p.stock || 0 };
                }
            }
            delete p.calculated_total;
            return p;
        });

        // Pass Pagination Meta Data via Headers
        res.setHeader('X-Total-Count', totalItems);
        res.setHeader('X-Total-Pages', totalPages);
        res.setHeader('X-Current-Page', page);

        await logActivity(req, 'VIEW_INVENTORY_LIST');
        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Get product by barcode (for returns)
app.get('/api/products/barcode/:barcode', authenticateToken, async (req, res) => {
    try {
        const { barcode } = req.params;

        const result = await pool.query(`
            SELECT p.*,
                COALESCE(
                    (SELECT stock_levels::jsonb ->> $2 
                     FROM products p2 
                     WHERE p2.id = p.id AND stock_levels::jsonb ? $2),
                    p.stock::text
                ) as stock_for_branch
            FROM products p
            WHERE (p.barcode = $1 OR p.group_barcode = $1) AND p.tenant_id = $3
            LIMIT 1
        `, [barcode, req.user.store_location || DEFAULT_BRANCH_NAME, req.user.tenant_id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Product not found' });
        }

        res.json(result.rows[0]);
    } catch (err) {
        console.error('Error fetching product by barcode:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

const stockLevelsInitDone = new Set();
// Full product endpoint with branch-specific stock_for_branch field
app.get('/api/products/full', authenticateToken, async (req, res) => {
    try {
        // Refresh user store info from DB to ensure accuracy
        const userRes = await pool.query('SELECT store_id, store_location FROM users WHERE id = $1', [req.user.id]);
        const dbUser = userRes.rows[0] || {};

        let userBranch = dbUser.store_location || req.user.store_location || DEFAULT_BRANCH_NAME;
        const isRestricted = !['super_admin', 'admin', 'ceo'].includes((req.user.role || '').toLowerCase());

        // Core mapping: Always link external company portals directly to the primary/main warehouse
        if (req.user.role === 'business_client' || req.user.type === 'company') {
            // Resolve main branch name from DB so it matches actual stock_levels keys
            try {
                // this tenant's main branch (or its first branch if none is marked main)
                const mb = await loadBranch(pool, req.user.tenant_id || 1, null);
                userBranch = (mb && (mb.name || mb.location)) || DEFAULT_BRANCH_NAME;
            } catch (branchErr) {
                userBranch = DEFAULT_BRANCH_NAME;
            }
        }


        // Ensure all products have stock_levels initialized (once per tenant per instance, not on every read)
        const _initTenant = req.user.tenant_id || 1;
        if (!stockLevelsInitDone.has(_initTenant)) {
            await pool.query(`
                UPDATE products 
                SET stock_levels = jsonb_build_object($2::text, COALESCE(stock, 0))
                WHERE (stock_levels IS NULL OR stock_levels = '{}'::jsonb) AND tenant_id = $1
            `, [_initTenant, await mainBranchName(pool, _initTenant)]);
            stockLevelsInitDone.add(_initTenant);
        }

        // Support Pagination & Search parameters
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limitParam = req.query.limit;
        const lowStockOnly = req.query.lowStock === 'true';
        const outOfStockOnly = req.query.outOfStock === 'true';
        const stockFilter = lowStockOnly || outOfStockOnly;

        const requestedLimit = limitParam === 'all' ? 5000 : Math.min(5000, Math.max(1, parseInt(limitParam) || 20));
        const search = req.query.search ? req.query.search.trim() : null;

        let queryParams = [req.user.tenant_id || 1];
        let whereClause = `WHERE tenant_id = $1 AND deleted_at IS NULL`;
        if (search) {
            queryParams.push(`%${search}%`);
            whereClause += ` AND (name ILIKE $2 OR barcode ILIKE $2 OR category ILIKE $2)`;
        }

        // Branch lookup runs in parallel with the first product query (prefer store_id, fallback to name/location)
        const userStoreId = dbUser.store_id || req.user.store_id || null;
        const branchPromise = pool.query(
            'SELECT id, name, location FROM branches WHERE ($1::int IS NOT NULL AND id = $1::int) OR LOWER(name) = LOWER($2) OR LOWER(location) = LOWER($2) LIMIT 1',
            [userStoreId, userBranch]
        );

        // Full-row query for a set of products; batch stats are aggregated once instead of two subselects per row.
        const fullSelect = (where, params, tail) => pool.query(`
            SELECT p.*,
                COALESCE((SELECT SUM(CAST(value AS NUMERIC)) FROM jsonb_each_text(COALESCE(p.stock_levels, '{}'))), 0) AS calculated_total,
                COALESCE(pb.batch_count, 0) AS batch_count,
                pb.next_expiry AS next_expiry
            FROM products p
            LEFT JOIN (
                SELECT product_barcode, COUNT(*) AS batch_count, MIN(expiry_date) AS next_expiry
                FROM product_batches WHERE status = 'Active' AND COALESCE(tenant_id, 1) = $1 GROUP BY product_barcode
            ) pb ON pb.product_barcode = p.barcode
            ${where}
            ${search ? 'ORDER BY CASE WHEN COALESCE(p.stock, 0) > 0 THEN 0 ELSE 1 END, p.name' : 'ORDER BY p.name'}
            ${tail || ''}
        `, params);

        let result, totalItems, branchRes;
        let idFilterRows = null; // light rows used only when a stock filter is active

        if (stockFilter) {
            // Light pass: only the columns the stock/reorder rule needs, for every matching product.
            const [lightRes, br] = await Promise.all([
                pool.query(`
                    SELECT id, stock, reorder_level, stock_levels,
                        COALESCE((SELECT SUM(CAST(value AS NUMERIC)) FROM jsonb_each_text(COALESCE(stock_levels, '{}'))), 0) AS calculated_total
                    FROM products ${whereClause} ORDER BY name
                `, queryParams),
                branchPromise
            ]);
            branchRes = br;
            idFilterRows = lightRes.rows;
        } else {
            const pageLimit = requestedLimit;
            const pageParams = queryParams.slice();
            let tail = '';
            if (pageLimit !== null) {
                pageParams.push(pageLimit);
                tail = `LIMIT $${pageParams.length}`;
                pageParams.push((page - 1) * pageLimit);
                tail += ` OFFSET $${pageParams.length}`;
            }
            const [res1, br] = await Promise.all([
                pool.query(`
                    SELECT p.*,
                        COUNT(*) OVER() AS total_count,
                        COALESCE((SELECT SUM(CAST(value AS NUMERIC)) FROM jsonb_each_text(COALESCE(p.stock_levels, '{}'))), 0) AS calculated_total,
                        COALESCE(pb.batch_count, 0) AS batch_count,
                        pb.next_expiry AS next_expiry
                    FROM products p
                    LEFT JOIN (
                        SELECT product_barcode, COUNT(*) AS batch_count, MIN(expiry_date) AS next_expiry
                        FROM product_batches WHERE status = 'Active' GROUP BY product_barcode
                    ) pb ON pb.product_barcode = p.barcode
                    ${whereClause.replace(/\b(tenant_id|deleted_at|name|barcode|category)\b/g, 'p.$1')}
                    ORDER BY p.name
                    ${tail}
                `, pageParams),
                branchPromise
            ]);
            result = res1;
            branchRes = br;
            totalItems = result.rows.length > 0 ? parseInt(result.rows[0].total_count) : 0;
        }

        const branchRow = branchRes.rows[0];
        const branchStockKey = branchRow?.name || userBranch;
        const branchCandidates = [userBranch, branchStockKey, branchRow?.location].filter(Boolean);

        const displayStock = (p) => {
            const branchStock = resolveBranchStockFromLevels(p.stock_levels, branchCandidates);
            p.stock_for_branch = branchStock;
            if ((isRestricted && userBranch) || req.user.role === 'business_client') {
                p.stock = branchStock;
            } else if (p.stock_levels && typeof p.stock_levels === 'object' && Object.keys(p.stock_levels).length > 0) {
                p.stock = p.calculated_total;
            }
            // The number the stock table shows and the Low/Out filters use: the branch's stock for branch staff,
            // the all-branch total for admin/CEO (matches what the POS shows for the same product).
            p.stock_display = Number(p.stock ?? 0);
            if (p.reorder_level !== undefined && p.reorder_level !== null) {
                p.reorder_level = Math.round(Number(p.reorder_level));
            }
            return p;
        };

        let finalRows, finalTotal;
        if (stockFilter) {
            // Same rule as before (p.stock as displayed vs reorder level), but on light rows only.
            const matched = idFilterRows.filter(p => {
                displayStock(p);
                const s = Number(p.stock_display ?? p.stock ?? 0);
                const reorder = (p.reorder_level !== null && p.reorder_level !== undefined) ? Number(p.reorder_level) : 10;
                if (outOfStockOnly && !lowStockOnly) return s <= 0;
                if (lowStockOnly && !outOfStockOnly) return s > 0 && s <= reorder;
                return s <= reorder;
            });
            finalTotal = matched.length;
            const startIdx = (page - 1) * (requestedLimit || finalTotal);
            const pageIds = (requestedLimit ? matched.slice(startIdx, startIdx + requestedLimit) : matched).map(p => p.id);
            if (pageIds.length === 0) {
                finalRows = [];
            } else {
                const full = await fullSelect(`WHERE p.tenant_id = $1 AND p.id = ANY($2::int[])`, [_initTenant, pageIds]);
                finalRows = full.rows.map(p => { displayStock(p); delete p.calculated_total; return p; });
            }
        } else {
            finalRows = result.rows.map(p => { displayStock(p); delete p.calculated_total; return p; });
            finalTotal = totalItems;
        }

        // Attach total_unit_sold per product barcode in a single bulk query (matches /stock-summary)
        if (finalRows.length > 0) {
            const barcodes = finalRows.map(p => String(p.barcode || '')).filter(Boolean);
            const soldMap = new Map();
            if (barcodes.length > 0) {
                try {
                    const soldRes = await pool.query(
                        `SELECT elem->>'barcode' AS barcode,
                                COALESCE(SUM(
                                    CASE WHEN COALESCE(t.is_return, false) THEN -1 ELSE 1 END *
                                    COALESCE(NULLIF(elem->>'qty', '')::numeric, NULLIF(elem->>'quantity', '')::numeric, 0) *
                                    COALESCE(NULLIF(elem->>'unit_factor', '')::numeric, 1)
                                ), 0) AS total_sold
                         FROM transactions t,
                              jsonb_array_elements(CASE WHEN jsonb_typeof(t.items) = 'array' THEN t.items ELSE '[]'::jsonb END) AS elem
                         WHERE COALESCE(t.tenant_id, 1) = $1
                           AND LOWER(COALESCE(t.status, '')) NOT IN ('deleted', 'voided', 'cancelled')
                           AND elem->>'barcode' = ANY($2::text[])
                         GROUP BY elem->>'barcode'`,
                        [_initTenant, barcodes]
                    );
                    for (const row of soldRes.rows) {
                        soldMap.set(row.barcode, Number(Number(row.total_sold || 0).toFixed(2)));
                    }
                } catch (soldErr) {
                    console.warn('GET /api/products total_unit_sold lookup skipped:', soldErr.message);
                }
            }
            for (const p of finalRows) {
                p.total_unit_sold = soldMap.get(String(p.barcode || '')) || 0;
            }
        }

        // Set header with branch key for frontend reference
        res.setHeader('X-Branch-Stock-Key', branchStockKey);

        // Pass Pagination Meta Data via Headers (filtered counts when lowStock=true)
        res.setHeader('X-Total-Count', finalTotal);
        res.setHeader('X-Total-Pages', requestedLimit ? Math.ceil(finalTotal / requestedLimit) : 1);
        res.setHeader('X-Current-Page', page);

        await logActivity(req, 'VIEW_INVENTORY_LIST');
        res.json(finalRows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

let _extProdColsReady = false;
let _productColsCache = null;

async function getProductColumns() {
    if (_productColsCache) return _productColsCache;
    try {
        const r = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'products'`);
        if (r.rows.length > 0) {
            _productColsCache = new Set(r.rows.map((row) => row.column_name));
            return _productColsCache;
        }
    } catch (_) { }
    return new Set(['id', 'barcode', 'name', 'category', 'price', 'stock', 'stock_levels', 'cost_price', 'selling_unit', 'packaging_unit', 'conversion_rate', 'reorder_level', 'track_batch', 'track_expiry', 'branch_id', 'tenant_id']);
}

async function ensureExtendedProductColumns() {
    if (_extProdColsReady) return;
    const alterStmts = [
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS barcode_type VARCHAR(30) DEFAULT 'C128'`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS brand VARCHAR(120)`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS sub_category VARCHAR(120)`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS business_locations VARCHAR(255) DEFAULT 'All Locations'`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS manage_stock BOOLEAN DEFAULT TRUE`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS image_url TEXT`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS brochure_url TEXT`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS brochure_name VARCHAR(255)`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS applicable_tax NUMERIC(6,2) DEFAULT 0`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS applicable_tax_name VARCHAR(80) DEFAULT 'None'`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS tax_type VARCHAR(30) DEFAULT 'Exclusive'`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS product_type VARCHAR(30) DEFAULT 'Single'`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_inc_tax NUMERIC(12,2) DEFAULT 0`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS selling_price_exc_tax NUMERIC(12,2) DEFAULT 0`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS margin_pct NUMERIC(8,2) DEFAULT 0`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS varying_prices JSONB DEFAULT '[]'::jsonb`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS device_model VARCHAR(160)`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS enable_sr_no BOOLEAN DEFAULT FALSE`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS not_for_selling BOOLEAN DEFAULT FALSE`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS weight VARCHAR(60)`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS preparation_time_minutes INTEGER DEFAULT 0`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS disable_woocommerce_sync BOOLEAN DEFAULT FALSE`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS variation_items JSONB DEFAULT '[]'::jsonb`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS combo_items JSONB DEFAULT '[]'::jsonb`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_id INTEGER`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_name VARCHAR(160) DEFAULT ''`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_duration INTEGER DEFAULT 0`,
        `ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_duration_type VARCHAR(20) DEFAULT 'Months'`
    ];
    let anySucceeded = false;
    for (const sql of alterStmts) {
        try {
            await adminPool.query(sql);
            anySucceeded = true;
        } catch (_) { /* ignore if non-owner role */ }
    }
    try {
        await adminPool.query(`
            CREATE TABLE IF NOT EXISTS device_models (
                id SERIAL PRIMARY KEY,
                name VARCHAR(160) NOT NULL,
                brand VARCHAR(120),
                tenant_id INT DEFAULT 1,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS product_variation_items (
                id SERIAL PRIMARY KEY,
                product_id INT REFERENCES products(id) ON DELETE CASCADE,
                variation_name VARCHAR(120),
                variation_value VARCHAR(120),
                sub_sku VARCHAR(120),
                purchase_price_exc_tax NUMERIC(12,2) DEFAULT 0,
                purchase_price_inc_tax NUMERIC(12,2) DEFAULT 0,
                margin_pct NUMERIC(8,2) DEFAULT 0,
                selling_price_exc_tax NUMERIC(12,2) DEFAULT 0,
                selling_price_inc_tax NUMERIC(12,2) DEFAULT 0,
                image_url TEXT,
                tenant_id INT DEFAULT 1,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS product_combo_items (
                id SERIAL PRIMARY KEY,
                product_id INT REFERENCES products(id) ON DELETE CASCADE,
                item_product_id INT,
                item_barcode VARCHAR(120),
                item_name VARCHAR(255),
                quantity NUMERIC(12,3) DEFAULT 1,
                unit_purchase_price NUMERIC(12,2) DEFAULT 0,
                total_purchase_price NUMERIC(12,2) DEFAULT 0,
                tenant_id INT DEFAULT 1,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            DO $$
            DECLARE r RECORD;
            BEGIN
                FOR r IN
                    SELECT con.conname, con.conrelid::regclass AS tbl, att.attname AS col
                    FROM pg_constraint con
                    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
                    WHERE con.contype = 'f'
                      AND con.confrelid = 'products'::regclass
                      AND con.confupdtype <> 'c'
                      AND array_length(con.conkey, 1) = 1
                      AND (SELECT a2.attname FROM pg_attribute a2 WHERE a2.attrelid = con.confrelid AND a2.attnum = con.confkey[1]) = 'barcode'
                LOOP
                    BEGIN
                        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
                        EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES products(barcode) ON UPDATE CASCADE ON DELETE CASCADE', r.tbl, r.conname, r.col);
                    EXCEPTION WHEN OTHERS THEN
                        NULL;
                    END;
                END LOOP;
            END $$;
        `);
    } catch (_) { }
    if (anySucceeded) _productColsCache = null;
    _extProdColsReady = true;
}

app.get('/api/device-models', authenticateToken, async (req, res) => {
    try {
        await ensureExtendedProductColumns();
        const tenantId = req.user.tenant_id || 1;
        const r = await pool.query(
            'SELECT id, name, brand FROM device_models WHERE COALESCE(tenant_id, 1) = $1 ORDER BY name ASC',
            [tenantId]
        );
        res.json({ device_models: r.rows });
    } catch (err) {
        console.error('GET /api/device-models error:', err);
        res.status(500).json({ message: 'Failed to load device models' });
    }
});

app.post('/api/device-models', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const { name, brand = '' } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ message: 'Device model name is required' });
    try {
        await ensureExtendedProductColumns();
        const tenantId = req.user.tenant_id || 1;
        const cleanName = String(name).trim();
        const existing = await pool.query(
            'SELECT id, name, brand FROM device_models WHERE LOWER(name) = LOWER($1) AND COALESCE(tenant_id, 1) = $2 LIMIT 1',
            [cleanName, tenantId]
        );
        if (existing.rows.length) return res.json({ device_model: existing.rows[0] });
        const r = await pool.query(
            'INSERT INTO device_models (name, brand, tenant_id) VALUES ($1, $2, $3) RETURNING id, name, brand',
            [cleanName, String(brand || '').trim(), tenantId]
        );
        res.status(201).json({ device_model: r.rows[0] });
    } catch (err) {
        console.error('POST /api/device-models error:', err);
        res.status(500).json({ message: 'Failed to save device model' });
    }
});

app.post('/api/products', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const {
        barcode, name, category, price, stock, cost_price, selling_unit, packaging_unit,
        conversion_rate, reorder_level, track_batch, track_expiry, batch_number, expiry_date,
        barcode_type = 'C128', brand = '', sub_category = '', business_locations = 'All Locations',
        manage_stock = true, description = '', image_url = '', brochure_url = '', brochure_name = '',
        applicable_tax = 0, applicable_tax_name = 'None', tax_type = 'Exclusive', product_type = 'Single',
        cost_inc_tax = 0, selling_price_exc_tax = 0, margin_pct = 0,
        device_model = '', enable_sr_no = false, not_for_selling = false, weight = '',
        preparation_time_minutes = 0, disable_woocommerce_sync = false,
        variation_items = [], combo_items = [],
        warranty_id = null, warranty_name = '', warranty_duration = 0, warranty_duration_type = 'Months'
    } = req.body;
    try {
        await ensureExtendedProductColumns();
        const tenantId = req.user.tenant_id || 1;
        const finalBarcode = (barcode && barcode.trim()) ? barcode.trim() : ('FP-' + Date.now());
        const varList = Array.isArray(variation_items) ? variation_items : [];
        const comboList = Array.isArray(combo_items) ? combo_items : [];
        const cleanReorder = Math.max(0, Math.round(Number(reorder_level ?? 10) || 0));
        const cleanPrepMins = Math.max(0, Math.round(Number(preparation_time_minutes || 0) || 0));

        // Refresh store info from DB to ensure accuracy
        const userRes = await pool.query('SELECT store_id, store_location FROM users WHERE id = $1', [req.user.id]);
        const dbUser = userRes.rows[0];

        // A user with no branch of their own (a super admin) adds stock to the main branch. The name in the
        // sign-in token can be the 'Main Warehouse' placeholder from before any branch existed.
        const userBranch = dbUser?.store_location || (await mainBranchName(pool, req.user.tenant_id || 1)) || DEFAULT_BRANCH_NAME;
        const branchId = dbUser?.store_id || req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));

        const stockValue = manage_stock === false ? 0 : toQty(stock);
        const stockLevels = JSON.stringify({ [userBranch]: stockValue });

        const syncChildItems = async (prodId) => {
            if (!prodId) return;
            await pool.query('DELETE FROM product_variation_items WHERE product_id = $1 AND COALESCE(tenant_id, 1) = $2', [prodId, tenantId]).catch(() => { });
            for (const v of varList) {
                await pool.query(
                    `INSERT INTO product_variation_items (
                        product_id, variation_name, variation_value, sub_sku,
                        purchase_price_exc_tax, purchase_price_inc_tax, margin_pct,
                        selling_price_exc_tax, selling_price_inc_tax, image_url, tenant_id
                     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                    [prodId, String(v.variation_name || ''), String(v.variation_value || ''), String(v.sub_sku || ''),
                        Number(v.purchase_price_exc_tax || 0), Number(v.purchase_price_inc_tax || 0), Number(v.margin_pct || 0),
                        Number(v.selling_price_exc_tax || 0), Number(v.selling_price_inc_tax || 0), String(v.image_url || ''), tenantId]
                ).catch(() => { });
            }
            await pool.query('DELETE FROM product_combo_items WHERE product_id = $1 AND COALESCE(tenant_id, 1) = $2', [prodId, tenantId]).catch(() => { });
            for (const c of comboList) {
                await pool.query(
                    `INSERT INTO product_combo_items (
                        product_id, item_product_id, item_barcode, item_name,
                        quantity, unit_purchase_price, total_purchase_price, tenant_id
                     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                    [prodId, c.item_product_id ? Number(c.item_product_id) : null, String(c.item_barcode || ''),
                        String(c.item_name || ''), Number(c.quantity || 1), Number(c.unit_purchase_price || 0),
                        Number(c.total_purchase_price || 0), tenantId]
                ).catch(() => { });
            }
        };

        const prodCols = await getProductColumns();
        const optEntries = [
            ['barcode_type', barcode_type],
            ['brand', brand],
            ['sub_category', sub_category],
            ['business_locations', business_locations],
            ['manage_stock', manage_stock !== false],
            ['description', description],
            ['image_url', image_url],
            ['brochure_url', brochure_url],
            ['brochure_name', brochure_name],
            ['applicable_tax', Number(applicable_tax || 0)],
            ['applicable_tax_name', applicable_tax_name],
            ['tax_type', tax_type],
            ['product_type', product_type],
            ['cost_inc_tax', Number(cost_inc_tax || 0)],
            ['selling_price_exc_tax', Number(selling_price_exc_tax || 0)],
            ['margin_pct', Number(margin_pct || 0)],
            ['device_model', device_model],
            ['enable_sr_no', !!enable_sr_no],
            ['not_for_selling', !!not_for_selling],
            ['weight', String(weight || '')],
            ['preparation_time_minutes', cleanPrepMins],
            ['disable_woocommerce_sync', !!disable_woocommerce_sync],
            ['variation_items', JSON.stringify(varList), '::jsonb'],
            ['combo_items', JSON.stringify(comboList), '::jsonb'],
            ['warranty_id', warranty_id ? Number(warranty_id) : null],
            ['warranty_name', String(warranty_name || '')],
            ['warranty_duration', Math.max(0, Math.round(Number(warranty_duration || 0)))],
            ['warranty_duration_type', ['Days', 'Months', 'Years'].includes(warranty_duration_type) ? warranty_duration_type : 'Months']
        ].filter(([col]) => prodCols.has(col));

        // Check if a soft-deleted product with the same barcode+name already exists
        const deletedRes = await pool.query(
            `SELECT id FROM products WHERE barcode = $1 AND name = $2 AND tenant_id = $3 AND deleted_at IS NOT NULL LIMIT 1`,
            [finalBarcode, name, tenantId]
        );

        if (deletedRes.rows.length > 0) {
            const existingId = deletedRes.rows[0].id;
            const updCols = [
                ['name', name], ['category', category], ['price', price], ['stock', stockValue],
                ['stock_levels', stockLevels], ['cost_price', cost_price || 0],
                ['selling_unit', selling_unit || 'Unit'], ['packaging_unit', packaging_unit || 'Box'],
                ['conversion_rate', conversion_rate || 1], ['reorder_level', cleanReorder],
                ['track_batch', track_batch ?? true], ['track_expiry', track_expiry ?? false],
                ...optEntries
            ];
            const updParams = updCols.map(([, v]) => v);
            const updSets = updCols.map(([c, , cast], i) => `${c} = $${i + 1}${cast || ''}`);
            updSets.push('deleted_at = NULL');
            updParams.push(existingId, tenantId);
            await pool.query(
                `UPDATE products SET ${updSets.join(', ')} WHERE id = $${updParams.length - 1} AND tenant_id = $${updParams.length}`,
                updParams
            );
            await syncChildItems(existingId);
            await logActivity(req, 'RESTORE_PRODUCT', { barcode: finalBarcode, name, stock: stockValue });
            return res.json({ success: true, restored: true, id: existingId });
        }

        // Fresh INSERT — no deleted record found for this barcode
        const insCols = [
            ['barcode', finalBarcode], ['name', name], ['category', category], ['price', price],
            ['stock', stockValue], ['stock_levels', stockLevels], ['cost_price', cost_price || 0],
            ['selling_unit', selling_unit || 'Unit'], ['packaging_unit', packaging_unit || 'Box'],
            ['conversion_rate', conversion_rate || 1], ['reorder_level', cleanReorder],
            ['track_batch', track_batch ?? true], ['track_expiry', track_expiry ?? false],
            ['branch_id', branchId], ['tenant_id', tenantId],
            ...optEntries
        ];
        const insNames = insCols.map(([c]) => c);
        const insPlaceholders = insCols.map(([, , cast], i) => `$${i + 1}${cast || ''}`);
        const insParams = insCols.map(([, v]) => v);
        const insRes = await pool.query(
            `INSERT INTO products (${insNames.join(', ')}) VALUES (${insPlaceholders.join(', ')}) RETURNING id`,
            insParams
        );
        const newProductId = insRes.rows[0]?.id;
        await syncChildItems(newProductId);

        // Insert Batch if provided and stock > 0
        if (stockValue > 0 && (batch_number || expiry_date)) {
            const finalBatchNum = batch_number || `BATCH-${Date.now()}`;
            await pool.query(
                `INSERT INTO product_batches (product_barcode, batch_number, expiry_date, quantity, quantity_available, quantity_received, branch_id, status, tenant_id)
                 VALUES ($1, $2, $3, $4::numeric, $5::numeric, $6::numeric, $7, 'Active', $8)
                 ON CONFLICT (tenant_id, product_barcode, batch_number, branch_id) 
                 DO UPDATE SET 
                     expiry_date = EXCLUDED.expiry_date,
                     quantity = EXCLUDED.quantity,
                     quantity_available = EXCLUDED.quantity_available,
                     quantity_received = EXCLUDED.quantity_received`,
                [finalBarcode, finalBatchNum, expiry_date || null, stockValue, stockValue, stockValue, branchId, tenantId]
            );
        }

        await logActivity(req, 'CREATE_PRODUCT', { barcode: finalBarcode, name, stock: stockValue });
        res.json({ success: true, id: newProductId });
    } catch (err) {
        if (err.code === '23505' && err.constraint === 'products_barcode_active_idx') {
            return res.status(409).json({ message: `A product named "${name}" with barcode "${barcode}" already exists. Use a different barcode/name combination or edit the existing product.` });
        }
        console.error('Error adding product:', err);
        res.status(500).json({ message: 'Error adding product: ' + (err.message || '') });
    }
});

// --- FLEXIBLE DATE PARSER HELPER ---
// Intelligently parses dates in format DD/MM/YYYY, MM/DD/YYYY, YYYY-MM-DD, etc.
// Handles any separator (/, -, .) and determines month/day based on numeric values
function parseFlexibleDate(dateInput) {
    if (!dateInput) return null;

    // If it's a number, it's likely an Excel date serial
    if (typeof dateInput === 'number') {
        const excelEpoch = new Date(1900, 0, 1);
        const date = new Date(excelEpoch.getTime() + (dateInput - 2) * 24 * 60 * 60 * 1000);
        if (!isNaN(date.getTime())) {
            return date.toISOString().split('T')[0];
        }
    }

    // If it's a string
    if (typeof dateInput === 'string') {
        dateInput = dateInput.trim();

        // Try common separators: /, -, .
        let parts = [];

        if (dateInput.includes('/')) {
            parts = dateInput.split('/').map(p => parseInt(p));
        } else if (dateInput.includes('-')) {
            parts = dateInput.split('-').map(p => parseInt(p));
        } else if (dateInput.includes('.')) {
            parts = dateInput.split('.').map(p => parseInt(p));
        }

        if (parts.length === 3 && parts.every(p => !isNaN(p))) {
            let day, month, year;
            const p0 = parts[0];
            const p1 = parts[1];
            const p2 = parts[2];

            // Smart detection based on numeric values
            // If any part > 31, it's definitely the year
            // If any part > 12, it must be the day

            if (p0 > 31) {
                // YYYY/MM/DD or YYYY/DD/MM - p0 is year
                year = p0;
                if (p1 > 12) {
                    day = p1;
                    month = p2;
                } else if (p2 > 12) {
                    day = p2;
                    month = p1;
                } else {
                    // Both <= 12, assume MM/DD
                    month = p1;
                    day = p2;
                }
            } else if (p2 > 31) {
                // MM/DD/YYYY or DD/MM/YYYY - p2 is year
                year = p2;
                if (p0 > 12) {
                    day = p0;
                    month = p1;
                } else if (p1 > 12) {
                    month = p0;
                    day = p1;
                } else {
                    // Both <= 12, assume first part is day (DD/MM format is common)
                    day = p0;
                    month = p1;
                }
            } else {
                // None > 31, year might be in different position or 2-digit
                // Check if any looks like a year (> current realistic year or < current year)
                if (p0 > 31 || (p0 > 12 && p1 <= 12 && p2 <= 31)) {
                    year = p0;
                    if (p1 > 12) {
                        day = p1; month = p2;
                    } else if (p2 > 12) {
                        day = p2; month = p1;
                    } else {
                        month = p1; day = p2;
                    }
                } else if (p1 > 31 || (p1 > 12 && p0 <= 12 && p2 <= 31)) {
                    year = p1;
                    day = p0; month = p2;
                } else if (p2 > 31 || p2 > 0) {
                    // p2 is most likely year (most common format)
                    year = p2;
                    if (p0 > 12) {
                        day = p0; month = p1;
                    } else if (p1 > 12) {
                        month = p0; day = p1;
                    } else {
                        day = p0; month = p1;
                    }
                }
            }

            // Validate ranges
            if (!day || !month || !year) return null;
            if (day < 1 || day > 31 || month < 1 || month > 12) {
                return null;
            }

            // Handle 2-digit years
            if (year < 100) {
                year += year < 50 ? 2000 : 1900;
            }

            // Create date (Date constructor: year, month (0-indexed), day)
            const date = new Date(year, month - 1, day);
            if (!isNaN(date.getTime())) {
                return date.toISOString().split('T')[0];
            }
        }
    }

    return null;
}

// --- BULK UPLOAD ENDPOINT ---
app.post('/api/products/bulk', authenticateToken, requireRole(MANAGER_ROLES), upload.single('file'), async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    try {
        if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

        // Parse Excel/CSV File
        const fileExt = req.file.originalname?.toLowerCase() || '';
        const isCSV = fileExt.endsWith('.csv');

        const workbook = xlsx.read(req.file.buffer, {
            type: 'buffer',
            raw: isCSV
        });

        const sheetName = workbook.SheetNames[0];
        const data = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], {
            defval: '',
            raw: false
        });
        if (data.length > 5000) {
            return res.status(400).json({ message: 'Bulk upload is limited to 5,000 rows per file. Please split your spreadsheet.' });
        }



        const results = { success: 0, failed: 0, errors: [] };
        const userBranch = req.user.store_location || DEFAULT_BRANCH_NAME;
        const branchId = req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));

        // Helper to extract clean numeric value (handles "GHS 10.00", "₵5", "1,000")
        const cleanNum = (val) => {
            if (typeof val === 'number') return val;
            if (!val || typeof val !== 'string') return 0;
            return parseFloat(val.replace(/[^0-9.-]/g, '')) || 0;
        };

        // The company's units (Products > Units): an imported unit such as "box" or "BX" is saved as the
        // unit's own name ("BOX"), so the till, stock and receipts show the right unit.
        const unitLookup = new Map();
        try {
            const uRes = await pool.query(
                `SELECT name, short_name FROM unit_conversions WHERE COALESCE(tenant_id, 1) = $1 AND COALESCE(is_multiple, FALSE) = FALSE AND COALESCE(name, '') <> ''`,
                [req.user.tenant_id || 1]
            );
            for (const u of uRes.rows) {
                const nm = String(u.name).trim();
                if (u.short_name) unitLookup.set(String(u.short_name).trim().toLowerCase(), nm);
                unitLookup.set(nm.toLowerCase(), nm);
            }
        } catch (_) { /* units table not set up yet */ }
        const canonicalUnit = (raw) => {
            const v = String(raw == null ? '' : raw).trim();
            if (!v) return '';
            return unitLookup.get(v.toLowerCase()) || v;
        };

        // storage for stock-take items (barcode + physical count)
        const stockTakeItems = [];
        for (const rawRow of data) {
            // Normalize keys: trim and lowercase to handle CSV header variations
            const row = {};
            Object.keys(rawRow).forEach(k => {
                row[k.trim().toLowerCase()] = rawRow[k];
            });

            let name, category, cost, price, markup, stock, sellingUnit, packagingUnit, conversionRate, reorderLevel;
            let batchNumber, expiryDate, barcode, physicalCount, stockLevels;

            try {
                // Map Excel Columns to Database Fields
                // Handle encoding issues by stripping special chars and normalizing
                const normalizeKey = (k) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
                const rowKeys = Object.keys(row);

                const findColumn = (patterns) => {
                    for (const pattern of patterns) {
                        const normalizedPattern = normalizeKey(pattern);
                        const match = rowKeys.find(k => normalizeKey(k).includes(normalizedPattern));
                        if (match) {
                            return row[match];
                        }
                    }
                    return '';
                };

                name = findColumn(['product name', 'name']).toString().trim();
                if (!name) {
                    continue; // Skip empty rows
                }

                category = findColumn(['category', 'type']).toString().trim() || 'General';
                // ensure category exists in categories table
                if (category) {
                    await pool.query(
                        `INSERT INTO categories (name, branch_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                        [category, branchId]
                    );
                }

                cost = cleanNum(findColumn(['cost', 'costprice']));
                price = cleanNum(findColumn(['price', 'sellingprice']));
                markup = cleanNum(findColumn(['markup', 'margin']));

                // Auto-calculate price if missing but Cost & Markup exist
                if (price === 0 && cost > 0 && markup > 0) {
                    price = cost * (1 + (markup / 100));
                }

                stock = toQty(findColumn(['newstock', 'currentstock', 'stock', 'quantity']));
                // Exact unit column first, so "Unit Price"/"Unit Cost" columns are never read as the unit
                const exactUnitKey = rowKeys.find(k => ['unit', 'units', 'sellingunit', 'unitname', 'uom', 'unitofmeasure'].includes(normalizeKey(k)));
                sellingUnit = canonicalUnit(exactUnitKey ? row[exactUnitKey] : findColumn(['sellingunit'])) || 'Unit';
                packagingUnit = findColumn(['packagingunit', 'box', 'pack']) || 'Box';
                conversionRate = cleanNum(findColumn(['itemsperpackage', 'conversion', 'perpackage']) || 1);
                reorderLevel = parseInt(findColumn(['reorderlevel', 'reorder', 'threshold']) || 10);

                // Extract Batch Information
                batchNumber = findColumn(['batchnumber', 'batch', 'lot']).toString().trim();
                expiryDate = findColumn(['expirydate', 'expiry', 'expirationdate', 'expires']);

                // Parse expiry date using flexible parser (handles any format/separator)
                if (expiryDate) {
                    const parsedDate = parseFlexibleDate(expiryDate);
                    expiryDate = parsedDate || '';
                }

                // --- SMART PRODUCT MATCHING ---
                let existingProduct = null;
                const barcodeProvided = findColumn(['barcode', 'sku', 'productcode']).toString().trim();

                if (barcodeProvided) {
                    const barcodeRes = await pool.query('SELECT * FROM products WHERE barcode = $1 AND tenant_id = $2', [barcodeProvided, req.user.tenant_id]);
                    if (barcodeRes.rows.length > 0) {
                        existingProduct = barcodeRes.rows[0];
                        barcode = barcodeProvided;
                    }
                }

                // If not found by barcode, try finding by Name + Category (Case-Insensitive)
                if (!existingProduct) {
                    const nameCatRes = await pool.query(
                        'SELECT * FROM products WHERE LOWER(name) = LOWER($1) AND LOWER(category) = LOWER($2) AND tenant_id = $3',
                        [name, category, req.user.tenant_id]
                    );
                    if (nameCatRes.rows.length > 0) {
                        existingProduct = nameCatRes.rows[0];
                        barcode = existingProduct.barcode; // Use existing barcode
                    }
                }

                // Final Barcode Resolution for new products
                if (!existingProduct && !barcodeProvided) {
                    const prefix = name.substring(0, 3).toUpperCase().replace(/[^A-Z]/g, 'X');
                    barcode = `${prefix}-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
                } else if (!existingProduct && barcodeProvided) {
                    barcode = barcodeProvided;
                }

                // Optional physical count for stock take
                physicalCount = toQty(findColumn(['physicalcount', 'stocktake', 'count', 'physical']));
                if (!isNaN(physicalCount) && physicalCount > 0) {
                    stockTakeItems.push({ barcode, name, physicalCount });
                }

                // --- STOCK LEVEL UPDATES ---
                if (existingProduct) {
                    // 1. Calculate NEW TOTAL STOCK
                    const currentTotalStock = toQty(existingProduct.stock);
                    const newTotalStock = currentTotalStock + stock;

                    // 2. Update BRANCH-SPECIFIC STOCK in JSONB
                    let currentLevels = existingProduct.stock_levels;
                    if (typeof currentLevels === 'string') {
                        try { currentLevels = JSON.parse(currentLevels); } catch (e) { currentLevels = {}; }
                    } else if (!currentLevels) {
                        currentLevels = {};
                    }

                    const currentBranchStock = parseInt(currentLevels[userBranch] || 0);
                    currentLevels[userBranch] = currentBranchStock + stock;
                    const newStockLevels = JSON.stringify(currentLevels);

                    // 3. Update existing product
                    await pool.query(
                        `UPDATE products SET 
                            name = $1, category = $2, price = $3, cost_price = $4, 
                            stock = $5, stock_levels = $6, selling_unit = $7, 
                            packaging_unit = $8, conversion_rate = $9, reorder_level = $10,
                            track_batch = true, track_expiry = false
                         WHERE id = $11`,
                        [name, category, price, cost, newTotalStock, newStockLevels, sellingUnit, packagingUnit, conversionRate, reorderLevel, existingProduct.id]
                    );
                } else {
                    // NEW: Calculate initial stock levels
                    stockLevels = JSON.stringify({ [userBranch]: stock });

                    // Insert brand new product (Hardware default: track_expiry = false)
                    await pool.query(
                        `INSERT INTO products (barcode, name, category, price, cost_price, stock, stock_levels, selling_unit, packaging_unit, conversion_rate, reorder_level, track_batch, track_expiry, tenant_id)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, false, $12)`,
                        [barcode, name, category, price, cost, stock, stockLevels, sellingUnit, packagingUnit, conversionRate, reorderLevel, req.user.tenant_id]
                    );
                }

                // If batch number is provided, create/update batch record
                if (batchNumber) {
                    const tenantId = req.user.tenant_id || 1;
                    await pool.query(
                        `INSERT INTO product_batches (product_barcode, batch_number, expiry_date, quantity, quantity_available, quantity_received, branch_id, tenant_id, status)
                         VALUES ($1, $2, $3, $4::numeric, $5::numeric, $6::numeric, $7, $8, 'Active')
                         ON CONFLICT (tenant_id, product_barcode, batch_number, branch_id) DO NOTHING`,
                        [barcode, batchNumber, expiryDate || null, stock, stock, stock, branchId, tenantId]
                    );
                }

                // record barcode for stock take entry after product exists
                if (stockTakeItems.length && stockTakeItems[stockTakeItems.length - 1].name === name && !stockTakeItems[stockTakeItems.length - 1].barcode) {
                    stockTakeItems[stockTakeItems.length - 1].barcode = barcode;
                }

                results.success++;
            } catch (e) {
                results.failed++;
                const productName = name || 'Unknown Product';
                console.error(`[BULK UPLOAD] ERROR processing ${productName}:`, e.message);
                console.error(`[BULK UPLOAD] Full error:`, e);
                results.errors.push(`Error adding ${productName}: ${e.message}`);
            }
        }

        // if physical counts were provided, create a stock take record
        if (stockTakeItems.length) {
            try {
                const stRes = await pool.query(
                    `INSERT INTO stock_takes (stock_take_date, branch_id, created_by, status)
                     VALUES (CURRENT_DATE, $1, $2, 'In Progress') RETURNING id`,
                    [branchId, req.user.id]
                );
                const stId = stRes.rows[0].id;

                for (const item of stockTakeItems) {
                    // fetch current system count (may have been just inserted)
                    const sysRes = await pool.query('SELECT stock FROM products WHERE barcode = $1', [item.barcode]);
                    const systemCount = (sysRes.rows[0] && sysRes.rows[0].stock) || 0;
                    const variance = item.physicalCount - systemCount;
                    await pool.query(
                        `INSERT INTO stock_take_items (stock_take_id, product_barcode, physical_count, system_count, variance, counted_by, counted_at)
                         VALUES ($1,$2,$3,$4,$5,$6,CURRENT_TIMESTAMP)`,
                        [stId, item.barcode, item.physicalCount, systemCount, variance, req.user.id]
                    );
                }
            } catch (stErr) {
                console.error('Error creating stock take from bulk upload', stErr);
            }
        }

        await logActivity(req, 'BULK_PRODUCT_UPLOAD', { count: results.success, failed: results.failed });
        res.json({ success: true, results });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error processing bulk upload' });
    }
});

// Bulk Import Opening Stock for existing products (supports dry-run preview & idempotent replace/add modes)
app.post('/api/products/opening-stock/bulk', authenticateToken, requireRole(MANAGER_ROLES), upload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ success: false, message: 'No file uploaded' });
    }
    const isDryRun = String(req.query.dryRun || req.body?.dryRun || '') === '1';
    const importMode = String(req.query.mode || req.body?.mode || 'replace').toLowerCase() === 'add' ? 'add' : 'replace';
    try {
        const tenantId = req.user.tenant_id || 1;
        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        const sheetName = workbook.SheetNames[0];
        const rawData = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName]);
        if (!rawData || rawData.length === 0) {
            return res.status(400).json({ success: false, message: 'The uploaded file is empty' });
        }

        const [userRes, branchesRes] = await Promise.all([
            pool.query('SELECT store_id, store_location FROM users WHERE id = $1', [req.user.id]),
            pool.query('SELECT id, name FROM branches WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL', [tenantId]).catch(() => ({ rows: [] }))
        ]);
        const dbUser = userRes.rows[0];
        const defaultBranchName = dbUser?.store_location || req.user.store_location || DEFAULT_BRANCH_NAME;
        const defaultBranchId = dbUser?.store_id || req.user.store_id || (await mainBranchId(pool, tenantId));
        const branchList = branchesRes.rows || [];

        const results = { success: 0, failed: 0, errors: [] };
        const preview = [];
        const cleanNum = (val) => {
            if (typeof val === 'number') return val;
            if (!val) return 0;
            const n = parseFloat(String(val).replace(/[^0-9.-]+/g, ''));
            return Number.isFinite(n) ? n : 0;
        };

        for (let i = 0; i < rawData.length; i++) {
            const row = rawData[i];
            const rowNum = i + 2;
            const findCol = (keys) => {
                for (const k of keys) {
                    const m = Object.keys(row).find((rk) => rk.toLowerCase().replace(/[^a-z0-9]/g, '') === k.toLowerCase().replace(/[^a-z0-9]/g, ''));
                    if (m && row[m] !== undefined && row[m] !== null && String(row[m]).trim() !== '') return row[m];
                }
                return '';
            };

            const sku = String(findCol(['sku', 'barcode', 'productcode']) || '').trim();
            if (!sku) continue;

            try {
                const qty = toQty(findCol(['quantity', 'openingstock', 'qty', 'newstock', 'stock']));
                if (!Number.isFinite(qty) || qty <= 0) {
                    throw new Error('Quantity must be greater than 0');
                }
                const locRaw = String(findCol(['location', 'businesslocation', 'branch']) || '').trim();
                const unitCost = cleanNum(findCol(['unitcostbeforetax', 'unitcost', 'cost', 'costprice']));
                const lotNumber = String(findCol(['lotnumber', 'batchnumber', 'batch', 'lot']) || '').trim();
                const expiryRaw = findCol(['expirydate', 'expiry', 'expirationdate']);
                const expiryDate = expiryRaw ? (parseFlexibleDate(expiryRaw) || null) : null;

                const prodRes = await pool.query(
                    'SELECT * FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL LIMIT 1',
                    [sku, tenantId]
                );
                if (!prodRes.rows.length) {
                    throw new Error(`SKU "${sku}" not found in catalog (import the product first)`);
                }
                const prod = prodRes.rows[0];

                let targetBranchName = defaultBranchName;
                let targetBranchId = defaultBranchId;
                if (locRaw) {
                    const matchedBranch = branchList.find((b) => String(b.name || '').toLowerCase() === locRaw.toLowerCase());
                    if (matchedBranch) {
                        targetBranchName = matchedBranch.name;
                        targetBranchId = matchedBranch.id;
                    } else {
                        targetBranchName = locRaw;
                    }
                }

                let levels = prod.stock_levels;
                if (typeof levels === 'string') {
                    try { levels = JSON.parse(levels); } catch (_) { levels = {}; }
                }
                if (!levels || typeof levels !== 'object') levels = {};

                const existingBranchQty = toQty(levels[targetBranchName] || 0);
                const existingTotalQty = toQty(prod.stock || 0);

                // Check for prior Opening Stock adjustment at this branch
                let prevOpeningId = null;
                const prevOpenRes = await pool.query(
                    `SELECT id FROM stock_adjustments
                     WHERE product_barcode = $1 AND COALESCE(tenant_id, 1) = $2
                       AND LOWER(COALESCE(adjustment_type, '')) LIKE '%opening%'
                       AND (branch_id = $3 OR branch_id IS NULL)
                     ORDER BY id DESC LIMIT 1`,
                    [sku, tenantId, targetBranchId]
                ).catch(() => ({ rows: [] }));
                if (prevOpenRes.rows.length) {
                    prevOpeningId = prevOpenRes.rows[0].id;
                }

                const newBranchQty = importMode === 'replace'
                    ? qty
                    : Number((existingBranchQty + qty).toFixed(3));

                if (isDryRun) {
                    preview.push({
                        row: rowNum,
                        sku,
                        product_name: prod.name,
                        location: targetBranchName,
                        current_stock: existingBranchQty,
                        total_stock: existingTotalQty,
                        opening_qty: qty,
                        new_stock: newBranchQty,
                        unit_cost: unitCost > 0 ? unitCost : Number(prod.cost_price || 0),
                        status: importMode === 'replace' && existingBranchQty > 0 ? 'replace' : 'ready',
                        note: importMode === 'replace'
                            ? `Sets ${targetBranchName} stock from ${existingBranchQty} to ${newBranchQty}`
                            : `Adds ${qty} to ${existingBranchQty} → ${newBranchQty}`
                    });
                    results.success++;
                    continue;
                }

                levels[targetBranchName] = newBranchQty;
                const newTotalStock = Object.values(levels).reduce((s, v) => s + toQty(v), 0);

                if (unitCost > 0) {
                    await pool.query(
                        'UPDATE products SET stock = $1, stock_levels = $2, cost_price = $3 WHERE id = $4 AND COALESCE(tenant_id, 1) = $5',
                        [newTotalStock, JSON.stringify(levels), unitCost, prod.id, tenantId]
                    );
                } else {
                    await pool.query(
                        'UPDATE products SET stock = $1, stock_levels = $2 WHERE id = $3 AND COALESCE(tenant_id, 1) = $4',
                        [newTotalStock, JSON.stringify(levels), prod.id, tenantId]
                    );
                }

                // Log or update Opening Stock movement so Product Stock History -> Quantities In -> Opening Stock stays exact
                if (importMode === 'replace' && prevOpeningId) {
                    await pool.query(
                        `UPDATE stock_adjustments SET quantity_adjusted = $1::numeric, reason = $2 WHERE id = $3 AND COALESCE(tenant_id, 1) = $4`,
                        [qty, `Opening Stock (${targetBranchName})`, prevOpeningId, tenantId]
                    ).catch(() => { });
                } else {
                    await pool.query(
                        `INSERT INTO stock_adjustments (product_barcode, adjustment_type, quantity_adjusted, reason, branch_id, tenant_id)
                         VALUES ($1, 'Opening Stock', $2::numeric, $3, $4, $5)`,
                        [sku, qty, `Opening Stock (${targetBranchName})`, targetBranchId, tenantId]
                    ).catch(() => { });
                }

                if (lotNumber || expiryDate) {
                    const finalLot = lotNumber || `OPEN-${Date.now()}`;
                    await pool.query(
                        `INSERT INTO product_batches (product_barcode, batch_number, expiry_date, quantity, quantity_available, quantity_received, branch_id, tenant_id, status)
                         VALUES ($1, $2, $3, $4::numeric, $5::numeric, $6::numeric, $7, $8, 'Active')
                         ON CONFLICT (tenant_id, product_barcode, batch_number, branch_id)
                         DO UPDATE SET
                             expiry_date = COALESCE(EXCLUDED.expiry_date, product_batches.expiry_date),
                             quantity = EXCLUDED.quantity,
                             quantity_available = EXCLUDED.quantity_available,
                             quantity_received = EXCLUDED.quantity_received`,
                        [sku, finalLot, expiryDate, qty, qty, qty, targetBranchId, tenantId]
                    ).catch(() => { });
                }

                results.success++;
            } catch (e) {
                results.failed++;
                results.errors.push(`Row ${rowNum} (${sku}): ${e.message}`);
                if (isDryRun) {
                    preview.push({
                        row: rowNum,
                        sku,
                        product_name: '—',
                        location: '—',
                        current_stock: 0,
                        opening_qty: 0,
                        new_stock: 0,
                        unit_cost: 0,
                        status: 'error',
                        note: e.message
                    });
                }
            }
        }

        if (isDryRun) {
            return res.json({ success: true, dryRun: true, mode: importMode, results, preview });
        }
        await logActivity(req, 'IMPORT_OPENING_STOCK', { mode: importMode, updated: results.success, failed: results.failed });
        res.json({ success: true, mode: importMode, results });
    } catch (err) {
        console.error('POST /api/products/opening-stock/bulk error:', err);
        res.status(500).json({ success: false, message: 'Error importing opening stock' });
    }
});

app.put('/api/products/:id', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const {
        barcode: newBarcode, name, category, price, stock, cost_price, selling_unit, packaging_unit,
        conversion_rate, reorder_level, track_batch, track_expiry, stock_levels: incomingStockLevels,
        barcode_type, brand, sub_category, business_locations, manage_stock, description,
        image_url, brochure_url, brochure_name, applicable_tax, applicable_tax_name, tax_type, product_type,
        cost_inc_tax, selling_price_exc_tax, margin_pct,
        device_model, enable_sr_no, not_for_selling, weight, preparation_time_minutes,
        disable_woocommerce_sync, variation_items, combo_items
    } = req.body;
    const { id } = req.params;
    const tenantId = req.user.tenant_id || 1;
    try {
        await ensureExtendedProductColumns();
        const userRes = await pool.query('SELECT store_id, store_location FROM users WHERE id = $1', [req.user.id]);
        const dbUser = userRes.rows[0];
        const userBranch = dbUser?.store_location || DEFAULT_BRANCH_NAME;
        const branchId = dbUser?.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));

        const stockValue = Number(stock) || 0;

        // Get existing product snapshot using ID scoped to tenant for accurate amendment diff logging
        const checkRes = await pool.query(
            'SELECT * FROM products WHERE id = $1 AND COALESCE(tenant_id, 1) = $2',
            [id, tenantId]
        );

        if (checkRes.rows.length === 0) {
            return res.status(404).json({ message: 'Product not found' });
        }
        const current = checkRes.rows[0];
        const currentBarcode = current.barcode; // old barcode from DB
        const finalBarcode = newBarcode || currentBarcode; // use new if provided, else keep old

        // Use incoming stock_levels if provided, otherwise merge with existing
        let stockLevels = incomingStockLevels || current.stock_levels || {};

        if (typeof stockLevels === 'string') {
            try {
                stockLevels = JSON.parse(stockLevels);
            } catch (e) {
                stockLevels = {};
            }
        }

        // Fallback: update branch stock manually using the 'stock' field if stock_levels wasn't explicitly provided
        if (!incomingStockLevels) {
            const existingBranches = Object.keys(stockLevels).filter(k => Number.isFinite(Number(stockLevels[k])));
            const targetBranch = existingBranches.length > 0 ? existingBranches[0] : userBranch;
            stockLevels[targetBranch] = stockValue;
        }

        // Recalculate total stock from all branches
        const totalStock = Object.values(stockLevels).reduce((sum, val) => sum + (parseFloat(val) || 0), 0);
        const numOrNull = (v) => (v === undefined || v === null || v === '') ? null : (Number.isFinite(Number(v)) ? Number(v) : null);
        const intOrNull = (v) => (v === undefined || v === null || v === '') ? null : (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : null);

        const setClauses = [
            'barcode = $1', 'name = $2', 'category = $3', 'price = $4', 'stock = $5',
            'cost_price = $6', 'selling_unit = $7', 'packaging_unit = $8',
            'conversion_rate = $9', 'reorder_level = $10', 'track_batch = $11',
            'track_expiry = $12', 'stock_levels = $13'
        ];
        const params = [
            finalBarcode, name ?? current.name, category ?? current.category,
            numOrNull(price) ?? current.price, totalStock,
            numOrNull(cost_price) ?? current.cost_price,
            selling_unit ?? current.selling_unit,
            packaging_unit ?? current.packaging_unit,
            numOrNull(conversion_rate) ?? current.conversion_rate,
            intOrNull(reorder_level) ?? current.reorder_level,
            track_batch ?? current.track_batch, track_expiry ?? current.track_expiry,
            JSON.stringify(stockLevels)
        ];

        const hasCol = (c) => Object.prototype.hasOwnProperty.call(current, c);
        const addOptCol = (col, val, mode = 'coalesce') => {
            if (!hasCol(col)) return;
            params.push(val);
            const idx = params.length;
            if (mode === 'nonempty') setClauses.push(`${col} = CASE WHEN $${idx} <> '' THEN $${idx} ELSE ${col} END`);
            else if (mode === 'jsonb') setClauses.push(`${col} = COALESCE($${idx}::jsonb, ${col})`);
            else setClauses.push(`${col} = COALESCE($${idx}, ${col})`);
        };

        addOptCol('barcode_type', barcode_type ?? null);
        addOptCol('brand', brand ?? null);
        addOptCol('sub_category', sub_category ?? null);
        addOptCol('business_locations', business_locations ?? null);
        addOptCol('manage_stock', manage_stock !== undefined && manage_stock !== null ? !!manage_stock : null);
        addOptCol('description', description ?? null);
        addOptCol('image_url', image_url || '', 'nonempty');
        addOptCol('brochure_url', brochure_url || '', 'nonempty');
        addOptCol('brochure_name', brochure_name || '', 'nonempty');
        addOptCol('applicable_tax', numOrNull(applicable_tax));
        addOptCol('applicable_tax_name', applicable_tax_name ?? null);
        addOptCol('tax_type', tax_type ?? null);
        addOptCol('product_type', product_type ?? null);
        addOptCol('cost_inc_tax', numOrNull(cost_inc_tax));
        addOptCol('selling_price_exc_tax', numOrNull(selling_price_exc_tax));
        addOptCol('margin_pct', numOrNull(margin_pct));
        addOptCol('device_model', device_model ?? null);
        addOptCol('enable_sr_no', enable_sr_no !== undefined && enable_sr_no !== null ? !!enable_sr_no : null);
        addOptCol('not_for_selling', not_for_selling !== undefined && not_for_selling !== null ? !!not_for_selling : null);
        addOptCol('weight', weight ?? null);
        addOptCol('preparation_time_minutes', intOrNull(preparation_time_minutes));
        addOptCol('disable_woocommerce_sync', disable_woocommerce_sync !== undefined && disable_woocommerce_sync !== null ? !!disable_woocommerce_sync : null);
        addOptCol('variation_items', Array.isArray(variation_items) ? JSON.stringify(variation_items) : null, 'jsonb');
        addOptCol('combo_items', Array.isArray(combo_items) ? JSON.stringify(combo_items) : null, 'jsonb');

        params.push(id, tenantId);
        const idIdx = params.length - 1;
        const tenantIdx = params.length;

        const result = await pool.query(
            `UPDATE products SET ${setClauses.join(', ')} WHERE id = $${idIdx} AND COALESCE(tenant_id, 1) = $${tenantIdx} RETURNING *`,
            params
        );

        // Cascade barcode change to related tables if barcode actually changed
        if (newBarcode && newBarcode !== currentBarcode) {
            const cascadeTables = [
                'product_batches', 'purchase_order_items', 'stock_adjustments',
                'stock_transfer_items', 'shelf_inventory', 'shelf_movements',
                'reorder_alerts', 'inventory_audit_log', 'price_history'
            ];
            for (const tbl of cascadeTables) {
                await pool.query(`UPDATE ${tbl} SET product_barcode = $1 WHERE product_barcode = $2`, [newBarcode, currentBarcode]).catch(() => { });
            }
        }

        const updatedProd = result.rows[0];
        const changes = {};
        const trackFields = [
            ['barcode', current.barcode, updatedProd.barcode],
            ['name', current.name, updatedProd.name],
            ['category', current.category, updatedProd.category],
            ['price', Number(current.price || 0), Number(updatedProd.price || 0)],
            ['cost_price', Number(current.cost_price || 0), Number(updatedProd.cost_price || 0)],
            ['stock', Number(current.stock || 0), Number(updatedProd.stock || 0)],
            ['selling_unit', current.selling_unit, updatedProd.selling_unit],
            ['reorder_level', Number(current.reorder_level || 0), Number(updatedProd.reorder_level || 0)]
        ];
        for (const [k, oldV, newV] of trackFields) {
            if (String(oldV ?? '') !== String(newV ?? '')) changes[k] = { from: oldV, to: newV };
        }
        const stockDelta = Number(updatedProd.stock || 0) - Number(current.stock || 0);
        await logActivity(req, 'AMEND_PRODUCT', {
            product_id: updatedProd.id,
            barcode: updatedProd.barcode,
            name: updatedProd.name,
            branch: userBranch,
            stock_delta: stockDelta,
            changes
        });

        res.json({ message: 'Product updated successfully', product: updatedProd });
    } catch (err) {
        console.error('PUT /api/products/:id error:', err);
        if (err && err.code === '23505') {
            return res.status(409).json({ message: 'A product with this barcode already exists.' });
        }
        res.status(500).json({ message: 'Error updating product: ' + (err.message || 'Unknown error') });
    }
});

// Product Stock History (Sales, Returns, Purchases, Stock Adjustments, Inventory Audit)
app.get('/api/products/:barcode/stock-history', authenticateToken, async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const barcode = String(req.params.barcode || '').trim();
    if (!barcode) return res.status(400).json({ message: 'Barcode is required' });
    try {
        const [prodRes, auditRes, adjRes] = await Promise.all([
            pool.query('SELECT id, barcode, name, stock, stock_levels, selling_unit FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 LIMIT 1', [barcode, tenantId]),
            pool.query(
                `SELECT ial.created_at, ial.action_type, ial.quantity_before, ial.quantity_after, ial.reference_type, ial.reference_id, ial.notes,
                        COALESCE(u.name, u.username, 'Staff') AS user_name, COALESCE(b.name, '') AS branch_name
                 FROM inventory_audit_log ial
                 LEFT JOIN users u ON u.id = ial.user_id
                 LEFT JOIN branches b ON b.id = ial.branch_id
                 WHERE ial.product_barcode = $1
                 ORDER BY ial.created_at DESC
                 LIMIT 200`,
                [barcode]
            ).catch(() => ({ rows: [] })),
            pool.query(
                `SELECT sa.created_at, sa.adjustment_type AS action_type, sa.quantity_adjusted, sa.reason AS notes,
                        COALESCE(u.name, u.username, 'Staff') AS user_name, COALESCE(b.name, '') AS branch_name
                 FROM stock_adjustments sa
                 LEFT JOIN users u ON u.id = sa.approver_id
                 LEFT JOIN branches b ON b.id = sa.branch_id
                 WHERE sa.product_barcode = $1 AND COALESCE(sa.tenant_id, 1) = $2
                 ORDER BY sa.created_at DESC
                 LIMIT 100`,
                [barcode, tenantId]
            ).catch(() => ({ rows: [] }))
        ]);

        const history = [
            ...auditRes.rows.map(r => ({
                date: r.created_at,
                type: r.action_type || r.reference_type || 'Stock Change',
                qty_change: (r.quantity_after !== null && r.quantity_before !== null) ? Number((Number(r.quantity_after) - Number(r.quantity_before)).toFixed(3)) : null,
                qty_before: r.quantity_before,
                qty_after: r.quantity_after,
                reference: r.reference_id ? `${r.reference_type || 'Ref'} #${r.reference_id}` : (r.reference_type || '—'),
                branch: r.branch_name || '—',
                staff: r.user_name || 'Staff',
                notes: r.notes || ''
            })),
            ...adjRes.rows.map(r => ({
                date: r.created_at,
                type: `Adjustment (${r.action_type || 'Correction'})`,
                qty_change: Number(r.quantity_adjusted || 0),
                qty_before: null,
                qty_after: null,
                reference: 'Stock Adjustment',
                branch: r.branch_name || '—',
                staff: r.user_name || 'Staff',
                notes: r.notes || ''
            }))
        ].sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 200);

        res.json({ product: prodRes.rows[0] || null, history });
    } catch (err) {
        console.error('GET /api/products/:barcode/stock-history error:', err);
        res.status(500).json({ message: 'Failed to load stock history' });
    }
});

// Product Stock Summary (Total Unit Sold, Total Unit Transferred, Total Unit Adjusted)
app.get('/api/products/:barcode/stock-summary', authenticateToken, async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const barcode = String(req.params.barcode || '').trim();
    if (!barcode) return res.status(400).json({ message: 'Barcode is required' });
    try {
        const [soldRes, adjRes, trRes] = await Promise.all([
            pool.query(
                `SELECT COALESCE(SUM(
                    CASE WHEN COALESCE(t.is_return, false) THEN -1 ELSE 1 END *
                    COALESCE(NULLIF(elem->>'qty', '')::numeric, NULLIF(elem->>'quantity', '')::numeric, 0) *
                    COALESCE(NULLIF(elem->>'unit_factor', '')::numeric, 1)
                 ), 0) AS total_sold
                 FROM transactions t,
                      jsonb_array_elements(CASE WHEN jsonb_typeof(t.items) = 'array' THEN t.items ELSE '[]'::jsonb END) AS elem
                 WHERE COALESCE(t.tenant_id, 1) = $1
                   AND LOWER(COALESCE(t.status, '')) NOT IN ('deleted', 'voided', 'cancelled')
                   AND elem->>'barcode' = $2`,
                [tenantId, barcode]
            ).catch(() => ({ rows: [{ total_sold: 0 }] })),
            pool.query(
                `SELECT COALESCE(SUM(ABS(COALESCE(quantity_adjusted, 0))), 0) AS total_adjusted
                 FROM stock_adjustments
                 WHERE COALESCE(tenant_id, 1) = $1 AND product_barcode = $2`,
                [tenantId, barcode]
            ).catch(() => ({ rows: [{ total_adjusted: 0 }] })),
            pool.query(
                `SELECT COALESCE(SUM(
                    COALESCE(NULLIF(elem->>'qty', '')::numeric, NULLIF(elem->>'quantity', '')::numeric, 0)
                 ), 0) AS total_transferred
                 FROM stock_transfers st,
                      jsonb_array_elements(CASE WHEN jsonb_typeof(st.items) = 'array' THEN st.items ELSE '[]'::jsonb END) AS elem
                 WHERE COALESCE(st.tenant_id, 1) = $1
                   AND LOWER(COALESCE(st.status, '')) NOT IN ('cancelled', 'void')
                   AND (elem->>'barcode' = $2 OR elem->>'product_barcode' = $2)`,
                [tenantId, barcode]
            ).catch(() => ({ rows: [{ total_transferred: 0 }] }))
        ]);

        let totalTransferred = Number(trRes.rows[0]?.total_transferred || 0);
        if (totalTransferred === 0) {
            const trItemsRes = await pool.query(
                `SELECT COALESCE(SUM(COALESCE(sti.quantity, 0)), 0) AS total_transferred
                 FROM stock_transfer_items sti
                 JOIN stock_transfers st ON st.id = sti.transfer_id
                 WHERE COALESCE(st.tenant_id, 1) = $1
                   AND LOWER(COALESCE(st.status, '')) NOT IN ('cancelled', 'void')
                   AND sti.product_barcode = $2`,
                [tenantId, barcode]
            ).catch(() => ({ rows: [{ total_transferred: 0 }] }));
            totalTransferred = Number(trItemsRes.rows[0]?.total_transferred || 0);
        }

        res.json({
            barcode,
            total_unit_sold: Number(Number(soldRes.rows[0]?.total_sold || 0).toFixed(2)),
            total_unit_transferred: Number(totalTransferred.toFixed(2)),
            total_unit_adjusted: Number(Number(adjRes.rows[0]?.total_adjusted || 0).toFixed(2))
        });
    } catch (err) {
        console.error('GET /api/products/:barcode/stock-summary error:', err);
        res.status(500).json({ message: 'Failed to load stock summary' });
    }
});

// Recalculate Stock Balance (syncs products.stock with sum of branch stock_levels and returns movement reconciliation)
app.post('/api/products/:barcode/recalculate-stock', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const barcode = String(req.params.barcode || '').trim();
    if (!barcode) return res.status(400).json({ message: 'Barcode is required' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const prodRes = await client.query(
            'SELECT id, name, barcode, COALESCE(stock, 0) AS stock, COALESCE(stock_levels, \'{}\'::jsonb) AS stock_levels, COALESCE(selling_unit, \'Pc(s)\') AS selling_unit FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL FOR UPDATE',
            [barcode, tenantId]
        );
        if (!prodRes.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Product not found' });
        }
        const prod = prodRes.rows[0];
        const prevStock = Number(prod.stock || 0);
        let levels = prod.stock_levels || {};
        if (typeof levels === 'string') {
            try { levels = JSON.parse(levels); } catch (_) { levels = {}; }
        }
        if (!levels || typeof levels !== 'object' || Object.keys(levels).length === 0) {
            const mainName = await mainBranchName(client, tenantId);
            levels = { [mainName]: prevStock };
        }
        const cleanLevels = {};
        let recalculated = 0;
        for (const [k, v] of Object.entries(levels)) {
            const num = toQty(v);
            cleanLevels[k] = num;
            recalculated += num;
        }
        recalculated = Number(recalculated.toFixed(3));

        // Movement summary for transparency
        const [purRes, soldRes, adjRes] = await Promise.all([
            client.query(
                `SELECT COALESCE(SUM(poi.quantity), 0) AS total_purchased
                 FROM purchase_order_items poi
                 JOIN purchase_orders po ON po.id = poi.po_id
                 WHERE COALESCE(po.tenant_id, 1) = $1
                   AND LOWER(COALESCE(po.status, '')) IN ('received', 'completed', 'partial return', 'returned')
                   AND poi.product_barcode = $2`,
                [tenantId, barcode]
            ).catch(() => ({ rows: [{ total_purchased: 0 }] })),
            client.query(
                `SELECT COALESCE(SUM(
                    CASE WHEN COALESCE(t.is_return, false) THEN -1 ELSE 1 END *
                    COALESCE(NULLIF(elem->>'qty', '')::numeric, NULLIF(elem->>'quantity', '')::numeric, 0) *
                    COALESCE(NULLIF(elem->>'unit_factor', '')::numeric, 1)
                 ), 0) AS total_sold
                 FROM transactions t,
                      jsonb_array_elements(CASE WHEN jsonb_typeof(t.items) = 'array' THEN t.items ELSE '[]'::jsonb END) AS elem
                 WHERE COALESCE(t.tenant_id, 1) = $1
                   AND LOWER(COALESCE(t.status, '')) NOT IN ('deleted', 'voided', 'cancelled')
                   AND elem->>'barcode' = $2`,
                [tenantId, barcode]
            ).catch(() => ({ rows: [{ total_sold: 0 }] })),
            client.query(
                `SELECT COALESCE(SUM(COALESCE(quantity_adjusted, 0)), 0) AS total_adjusted
                 FROM stock_adjustments
                 WHERE COALESCE(tenant_id, 1) = $1 AND product_barcode = $2`,
                [tenantId, barcode]
            ).catch(() => ({ rows: [{ total_adjusted: 0 }] }))
        ]);

        const totalPurchased = Number(Number(purRes.rows[0]?.total_purchased || 0).toFixed(3));
        const totalSold = Number(Number(soldRes.rows[0]?.total_sold || 0).toFixed(3));
        const totalAdjusted = Number(Number(adjRes.rows[0]?.total_adjusted || 0).toFixed(3));
        const movementNet = Number((totalPurchased - totalSold + totalAdjusted).toFixed(3));

        await client.query(
            'UPDATE products SET stock = $1::numeric, stock_levels = $2::jsonb WHERE id = $3 AND COALESCE(tenant_id, 1) = $4',
            [recalculated, JSON.stringify(cleanLevels), prod.id, tenantId]
        );

        if (Math.abs(recalculated - prevStock) > 0.0005) {
            await client.query(
                `INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_type, user_id, notes)
                 VALUES ('Recalculate Stock', $1, $2, $3, 'Product', $4, $5)`,
                [barcode, prevStock, recalculated, req.user.id || null, `Recalculated stock balance from branch stock_levels (${prevStock} -> ${recalculated})`]
            ).catch(() => {});
        }

        await client.query('COMMIT');
        await logActivity(req, 'RECALCULATE_STOCK_BALANCE', {
            barcode,
            name: prod.name,
            previous_stock: prevStock,
            recalculated_stock: recalculated,
            total_purchased: totalPurchased,
            total_sold: totalSold,
            total_adjusted: totalAdjusted
        });

        res.json({
            success: true,
            barcode,
            name: prod.name,
            unit: prod.selling_unit,
            previous_stock: prevStock,
            recalculated_stock: recalculated,
            branch_levels: cleanLevels,
            total_purchased: totalPurchased,
            total_sold: totalSold,
            total_adjusted: totalAdjusted,
            movement_net: movementNet
        });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('POST /api/products/:barcode/recalculate-stock error:', err);
        res.status(500).json({ message: 'Failed to recalculate stock balance' });
    } finally {
        client.release();
    }
});

// Varying Quantity Prices for a Product
app.put('/api/products/:id/varying-prices', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const { tiers = [] } = req.body || {};
    if (!Array.isArray(tiers)) return res.status(400).json({ message: 'tiers must be an array' });
    const clean = tiers
        .map(t => ({ min_qty: Math.max(1, Number(t.min_qty || 0)), price: Math.max(0, Number(t.price || 0)), label: String(t.label || '').trim() }))
        .filter(t => Number.isFinite(t.min_qty) && Number.isFinite(t.price) && t.price > 0)
        .sort((a, b) => a.min_qty - b.min_qty);
    try {
        await ensureExtendedProductColumns();
        const upd = await pool.query(
            'UPDATE products SET varying_prices = $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3 RETURNING id, barcode, name, varying_prices',
            [JSON.stringify(clean), req.params.id, tenantId]
        );
        if (!upd.rows.length) return res.status(404).json({ message: 'Product not found' });
        await logActivity(req, 'AMEND_VARYING_PRICES', { product_id: upd.rows[0].id, barcode: upd.rows[0].barcode, name: upd.rows[0].name, tiers: clean });
        res.json({ success: true, product: upd.rows[0] });
    } catch (err) {
        console.error('PUT /api/products/:id/varying-prices error:', err);
        res.status(500).json({ message: 'Failed to save varying quantity prices' });
    }
});

app.delete('/products/:barcode', authenticateToken, async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const userBranch = req.user.store_location;
        const isGlobalAdmin = req.user.role === 'super_admin' || req.user.role === 'admin' || req.user.role === 'ceo';

        const productRes = await pool.query('SELECT name, stock_levels, stock FROM products WHERE (barcode = $1 OR id::text = $1) AND tenant_id = $2', [req.params.barcode, tenantId]);
        if (productRes.rows.length === 0) {
            return res.status(404).json({ message: 'Product not found or unauthorized' });
        }

        const product = productRes.rows[0];
        const productName = product.name || 'Unknown';

        if (isGlobalAdmin) {
            // Soft delete: product hidden globally but retained for 10-year compliance
            await pool.query('UPDATE products SET deleted_at = NOW() WHERE (barcode = $1 OR id::text = $1) AND tenant_id = $2', [req.params.barcode, tenantId]);
            await logActivity(req, 'SOFT_DELETE_PRODUCT_GLOBAL', { identifier: req.params.barcode, name: productName });
        } else {
            // Branch Managers ONLY remove their isolated branch stock keys
            let levels = typeof product.stock_levels === 'string' ? JSON.parse(product.stock_levels || '{}') : (product.stock_levels || {});

            const branchRes = await pool.query('SELECT name, location FROM branches WHERE name = $1 OR location = $1', [userBranch]);
            const branchRow = branchRes.rows[0] || {};
            const branchKeySet = new Set([userBranch, branchRow.name, branchRow.location].filter(Boolean));

            let branchStockDeduction = 0;
            const newLevels = { ...levels };
            for (const key of branchKeySet) {
                if (newLevels[key] !== undefined) {
                    branchStockDeduction += parseInt(newLevels[key]) || 0;
                    delete newLevels[key];
                }
            }

            await pool.query(`
                 UPDATE products 
                 SET stock_levels = $1, stock = COALESCE(stock, 0) - $2
                 WHERE (barcode = $3 OR id::text = $3) AND tenant_id = $4
             `, [JSON.stringify(newLevels), branchStockDeduction, req.params.barcode, tenantId]);

            await logActivity(req, 'DELETE_PRODUCT_LOCAL_BRANCH', { identifier: req.params.barcode, branch: userBranch, deductedStock: branchStockDeduction });
        }
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error deleting product' });
    }
});

// new API prefix delete route for front-end compatibility
app.delete('/api/products/:barcode', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const userBranch = req.user.store_location;

        const productRes = await pool.query(
            'SELECT name, stock_levels, stock FROM products WHERE (barcode = $1 OR id::text = $1) AND tenant_id = $2 AND deleted_at IS NULL',
            [req.params.barcode, tenantId]
        );
        if (productRes.rows.length === 0) {
            return res.status(404).json({ message: 'Product not found or already deleted' });
        }

        const product = productRes.rows[0];
        const productName = product.name || 'Unknown';

        // Zero out this branch's stock from stock_levels before soft-deleting
        if (userBranch) {
            let levels = typeof product.stock_levels === 'string'
                ? JSON.parse(product.stock_levels || '{}')
                : (product.stock_levels || {});

            const branchRes = await pool.query(
                'SELECT name, location FROM branches WHERE (name = $1 OR location = $1) AND deleted_at IS NULL',
                [userBranch]
            );
            const branchRow = branchRes.rows[0] || {};
            const branchKeySet = new Set([userBranch, branchRow.name, branchRow.location].filter(Boolean));

            let branchStockDeduction = 0;
            const newLevels = { ...levels };
            for (const key of branchKeySet) {
                if (newLevels[key] !== undefined) {
                    branchStockDeduction += parseInt(newLevels[key]) || 0;
                    delete newLevels[key];
                }
            }

            // Update stock_levels first to accurately record the deduction
            await pool.query(`
                UPDATE products
                SET stock_levels = $1, stock = GREATEST(0, COALESCE(stock, 0) - $2)
                WHERE (barcode = $3 OR id::text = $3) AND tenant_id = $4
            `, [JSON.stringify(newLevels), branchStockDeduction, req.params.barcode, tenantId]);
        }

        // Soft-delete globally so the product disappears from all views
        await pool.query(
            'UPDATE products SET deleted_at = NOW() WHERE (barcode = $1 OR id::text = $1) AND tenant_id = $2',
            [req.params.barcode, tenantId]
        );

        await logActivity(req, 'SOFT_DELETE_PRODUCT', {
            identifier: req.params.barcode,
            name: productName,
            branch: userBranch || 'Global',
            role: req.user.role
        });

        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error deleting product' });
    }
});

// Transactions Endpoint
app.get(['/transactions/all', '/api/transactions'], authenticateToken, async (req, res) => {
    const trxRole = (req.user?.role || '').toLowerCase();
    if (!req.user || !['super_admin', 'ceo', 'admin', 'manager', 'store_manager', 'cashier', 'teller'].includes(trxRole)) {
        return res.status(403).json({ message: 'Unauthorized' });
    }

    try {
        const tenantId = req.user.tenant_id || 1;
        const isGlobalTrx = ['super_admin', 'ceo', 'admin'].includes(trxRole);
        const storeLocation = isGlobalTrx ? null : req.user.store_location;
        let query = `SELECT t.*,
             CASE
                WHEN COALESCE(t.paid_amount, 0) <= 0 AND COALESCE(t.balance_due, 0) <= 0 AND t.status = 'completed' AND COALESCE(t.is_return, false) = false
                THEN COALESCE(t.total_amount, 0)
                ELSE COALESCE(t.paid_amount, 0)
             END as paid_amount,
             CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END as cashier_name,
             COALESCE(u.name, u.username, 'Staff') as added_by_name,
             u.username as cashier_username, u.role as cashier_role,
             COALESCE(c.phone, '') as customer_phone,
             COALESCE(o.owed, 0) AS owed_now
             FROM transactions t 
             LEFT JOIN users u ON t.user_id = u.id
             LEFT JOIN customers c ON t.customer_id = c.id
             LEFT JOIN (${figures.OWED_SQL}) o ON o.id = t.id
             WHERE t.status IN ('completed', 'part-paid') AND COALESCE(t.tenant_id, 1) = $1`;

        const params = [tenantId];
        if (storeLocation) {
            query += ` AND t.store_location = $2`;
            params.push(storeLocation);
        }
        // ?mine=1: only the sales made by the signed-in user (the till's "Transactions" list)
        if (String(req.query.mine || '') === '1') {
            params.push(req.user.id);
            query += ` AND t.user_id = $${params.length}`;
        }

        query += ` ORDER BY t.created_at DESC`;

        const result = await pool.query(query, params);
        const rows = result.rows;
        if (rows.length > 0) {
            try {
                const logRes = await pool.query(
                    `SELECT a.id, a.action, a.details, a.created_at,
                            COALESCE(u.name, u.username, 'Staff') AS user_name
                     FROM activity_logs a
                     LEFT JOIN users u ON a.user_id = u.id
                     WHERE COALESCE(a.tenant_id, 1) = $1
                       AND a.action IN ('EDIT_RECEIPT', 'POS_RETURN_PROCESSED', 'RETURN_SALE', 'DELETE_TRANSACTION', 'FINALIZE_TRANSACTION')
                     ORDER BY a.created_at DESC
                     LIMIT 1500`,
                    [tenantId]
                );
                const byId = new Map();
                const byRef = new Map();
                const pushMap = (map, key, item) => {
                    if (!key) return;
                    const k = String(key).trim().toLowerCase();
                    if (!k) return;
                    if (!map.has(k)) map.set(k, []);
                    map.get(k).push(item);
                };
                const formatSaleEvent = (ev) => {
                    const d = (ev.details && typeof ev.details === 'object') ? ev.details : {};
                    const act = String(ev.action || '');
                    let label = act.replace(/_/g, ' ');
                    let tone = 'info';
                    let summary = '';
                    if (act === 'EDIT_RECEIPT') {
                        label = 'Edited';
                        tone = 'warning';
                        const parts = [];
                        if (d.oldTotal != null && d.newTotal != null && Number(d.oldTotal) !== Number(d.newTotal)) {
                            parts.push(`${Number(d.oldTotal).toFixed(2)} → ${Number(d.newTotal).toFixed(2)}`);
                        }
                        const cred = Array.isArray(d.stockCredited) ? d.stockCredited.length : 0;
                        const added = Array.isArray(d.itemsAdded) ? d.itemsAdded.length : 0;
                        if (added > 0) parts.push(`+${added} added`);
                        if (cred > 0) parts.push(`${cred} reduced/removed`);
                        if (d.reason) parts.push(String(d.reason));
                        summary = parts.join(' · ') || 'Receipt modified';
                    } else if (act === 'POS_RETURN_PROCESSED' || act === 'RETURN_SALE') {
                        label = 'Return';
                        tone = 'purple';
                        const amt = d.refund_total != null ? Number(d.refund_total) : Math.abs(Number(d.total || 0));
                        const cnt = Number(d.item_count || (Array.isArray(d.items_removed) ? d.items_removed.length : 0));
                        const parts = [];
                        if (amt > 0) parts.push(`GH₵ ${amt.toFixed(2)}`);
                        if (cnt > 0) parts.push(`${cnt} item${cnt === 1 ? '' : 's'}`);
                        if (d.return_receipt) parts.push(String(d.return_receipt));
                        if (d.reason) parts.push(String(d.reason));
                        summary = parts.join(' · ') || 'Sale returned';
                    } else if (act === 'DELETE_TRANSACTION') {
                        label = 'Deleted';
                        tone = 'danger';
                        summary = d.reason ? String(d.reason) : 'Transaction deleted';
                    } else if (act === 'FINALIZE_TRANSACTION') {
                        label = 'Finalized';
                        tone = 'success';
                        summary = d.paymentMethod ? `Method: ${String(d.paymentMethod)}` : 'Payment completed';
                    }
                    return {
                        id: ev.id,
                        action: act,
                        label,
                        tone,
                        by: ev.user_name || 'Staff',
                        at: ev.created_at,
                        summary
                    };
                };
                for (const ev of logRes.rows) {
                    const d = (ev.details && typeof ev.details === 'object') ? ev.details : {};
                    const formatted = formatSaleEvent(ev);
                    const idKeys = [d.transactionId, d.original_transaction_id, d.transaction_id].filter(Boolean);
                    const refKeys = [d.receiptNumber, d.receipt_number, d.original_receipt].filter(Boolean);
                    idKeys.forEach(k => pushMap(byId, k, formatted));
                    refKeys.forEach(k => pushMap(byRef, k, formatted));
                }
                for (const row of rows) {
                    const seen = new Set();
                    const list = [];
                    const candidates = [
                        ...(byId.get(String(row.id)) || []),
                        ...(row.receipt_number ? (byRef.get(String(row.receipt_number).toLowerCase()) || []) : [])
                    ];
                    candidates.sort((a, b) => new Date(b.at) - new Date(a.at));
                    for (const item of candidates) {
                        if (seen.has(item.id)) continue;
                        seen.add(item.id);
                        list.push(item);
                        if (list.length >= 20) break;
                    }
                    row.activities = list;
                    row.activity_count = list.length;
                }
            } catch (actErr) {
                console.warn('GET /api/transactions activity lookup skipped:', actErr.message);
            }
        }
        await logActivity(req, 'VIEW_TRANSACTION_HISTORY');
        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// --- CATEGORIES MANAGEMENT ---
let categoryCodeReady = false;
async function ensureCategoryCodeColumn() {
    if (categoryCodeReady) return;
    const ddl = adminPool || pool;
    try {
        await ddl.query(`ALTER TABLE categories ADD COLUMN IF NOT EXISTS code VARCHAR(60) DEFAULT ''`);
    } catch (_) { }
    categoryCodeReady = true;
}

app.get('/api/categories', authenticateToken, async (req, res) => {
    try {
        await ensureCategoryCodeColumn();
        const tenantId = req.user.tenant_id || 1;
        let query = 'SELECT * FROM categories WHERE tenant_id = $1 AND deleted_at IS NULL';
        let params = [tenantId];

        // Filter by branch for non-CEO/Admin users
        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ' AND branch_id = $2';
            params.push(req.user.store_id);
        }
        query += ' ORDER BY name';

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { console.error(err); res.status(500).json({ message: 'Server error' }); }
});

app.post('/api/categories', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureCategoryCodeColumn();
    const name = String(req.body.name || '').trim();
    const code = String(req.body.code || req.body.category_code || '').trim();
    const description = String(req.body.description || '').trim();
    if (!name) return res.status(400).json({ message: 'Category name is required' });
    const branchId = req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
    const tenantId = req.user.tenant_id || 1;
    try {
        // Restore if soft-deleted category with same name exists in this branch
        const deletedRes = await pool.query(
            'SELECT id FROM categories WHERE name = $1 AND branch_id = $2 AND tenant_id = $3 AND deleted_at IS NOT NULL LIMIT 1',
            [name, branchId, tenantId]
        );
        if (deletedRes.rows.length > 0) {
            try {
                await pool.query(
                    'UPDATE categories SET code = $1, description = $2, deleted_at = NULL WHERE id = $3 AND tenant_id = $4',
                    [code, description, deletedRes.rows[0].id, tenantId]
                );
            } catch (_) {
                await pool.query(
                    'UPDATE categories SET description = $1, deleted_at = NULL WHERE id = $2 AND tenant_id = $3',
                    [description, deletedRes.rows[0].id, tenantId]
                );
            }
            await logActivity(req, 'RESTORE_CATEGORY', { name, code, branchId });
            return res.json({ success: true, restored: true });
        }
        try {
            await pool.query(
                'INSERT INTO categories (name, code, description, branch_id, tenant_id) VALUES ($1, $2, $3, $4, $5)',
                [name, code, description, branchId, tenantId]
            );
        } catch (colErr) {
            if (colErr.code === '23505') throw colErr;
            await pool.query(
                'INSERT INTO categories (name, description, branch_id, tenant_id) VALUES ($1, $2, $3, $4)',
                [name, description, branchId, tenantId]
            );
        }
        await logActivity(req, 'CREATE_CATEGORY', { name, code, branchId });
        res.json({ success: true });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ message: `Category "${name}" already exists.` });
        console.error('Error creating category:', err);
        res.status(500).json({ message: 'Error creating category: ' + (err.message || '') });
    }
});

app.put('/api/categories/:id', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureCategoryCodeColumn();
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ message: 'Invalid category ID' });
    const name = String(req.body.name || '').trim();
    const code = String(req.body.code || req.body.category_code || '').trim();
    const description = String(req.body.description || '').trim();
    if (!name) return res.status(400).json({ message: 'Category name is required' });
    const tenantId = req.user.tenant_id || 1;
    const isAdmin = ['super_admin', 'admin', 'ceo'].includes(req.user.role);
    try {
        let result;
        try {
            let q = 'UPDATE categories SET name = $1, code = $2, description = $3 WHERE id = $4 AND tenant_id = $5 AND deleted_at IS NULL';
            const p = [name, code, description, id, tenantId];
            if (!isAdmin && req.user.store_id) { q += ' AND branch_id = $6'; p.push(req.user.store_id); }
            result = await pool.query(q + ' RETURNING *', p);
        } catch (colErr) {
            if (colErr.code === '23505') throw colErr;
            let q = 'UPDATE categories SET name = $1, description = $2 WHERE id = $3 AND tenant_id = $4 AND deleted_at IS NULL';
            const p = [name, description, id, tenantId];
            if (!isAdmin && req.user.store_id) { q += ' AND branch_id = $5'; p.push(req.user.store_id); }
            result = await pool.query(q + ' RETURNING *', p);
        }
        if (result.rowCount === 0) return res.status(404).json({ message: 'Category not found or access denied' });
        await logActivity(req, 'UPDATE_CATEGORY', { id, name, code });
        res.json({ success: true, category: result.rows[0] });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ message: `Category "${name}" already exists.` });
        console.error('Error updating category:', err);
        res.status(500).json({ message: 'Error updating category' });
    }
});

app.delete('/api/categories/:id', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    try {
        // Soft delete: category hidden but retained
        let query = 'UPDATE categories SET deleted_at = NOW() WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL';
        let params = [req.params.id, req.user.tenant_id];

        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ' AND branch_id = $3';
            params.push(req.user.store_id);
        }

        const result = await pool.query(query, params);
        if (result.rowCount === 0) return res.status(404).json({ message: 'Category not found or access denied' });

        await logActivity(req, 'SOFT_DELETE_CATEGORY', { id: req.params.id });
        res.json({ success: true });
    } catch (err) { console.error(err); res.status(500).json({ message: 'Error deleting category' }); }
});

// --- SUPPLIER MANAGEMENT ---
let supplierExtSchemaReady = false;
async function ensureSupplierExtendedSchema() {
    if (supplierExtSchemaReady) return;
    const ddl = adminPool || pool;
    try {
        await ddl.query(`
            ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'Active';
            ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS opening_balance NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS opening_balance_paid NUMERIC(12,2) DEFAULT 0;
            CREATE TABLE IF NOT EXISTS supplier_payments (
                id SERIAL PRIMARY KEY,
                tenant_id INTEGER NOT NULL DEFAULT 1,
                supplier_id INTEGER NOT NULL,
                purchase_order_id INTEGER NULL,
                amount NUMERIC(12,2) NOT NULL,
                payment_method VARCHAR(40) DEFAULT 'bank',
                reference VARCHAR(120) DEFAULT '',
                notes TEXT DEFAULT '',
                paid_by INTEGER NULL,
                paid_on TIMESTAMPTZ DEFAULT NOW(),
                document_name VARCHAR(255) DEFAULT '',
                document_mime VARCHAR(120) DEFAULT '',
                document_data TEXT DEFAULT '',
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
            ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS paid_on TIMESTAMPTZ DEFAULT NOW();
            ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS document_name VARCHAR(255) DEFAULT '';
            ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS document_mime VARCHAR(120) DEFAULT '';
            ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS document_data TEXT DEFAULT '';
            CREATE TABLE IF NOT EXISTS supplier_documents (
                id SERIAL PRIMARY KEY,
                tenant_id INTEGER NOT NULL DEFAULT 1,
                supplier_id INTEGER NOT NULL,
                kind VARCHAR(20) DEFAULT 'document',
                title VARCHAR(255) DEFAULT '',
                note TEXT DEFAULT '',
                file_name VARCHAR(255) DEFAULT '',
                file_mime VARCHAR(120) DEFAULT '',
                file_data TEXT DEFAULT '',
                created_by INTEGER NULL,
                created_by_name VARCHAR(120) DEFAULT '',
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        supplierExtSchemaReady = true;
    } catch (e) {
        console.warn('Supplier extended schema notice:', e.message);
    }
}

const SUPPLIER_ALLOWED_DOC_EXT = /\.(pdf|csv|zip|doc|docx|jpeg|jpg|png)$/i;
const SUPPLIER_MAX_DOC_DATA_LEN = 7 * 1024 * 1024; // ~5MB file encoded as base64 data URL

app.get('/api/suppliers', authenticateToken, async (req, res) => {
    try {
        await ensureSupplierExtendedSchema();
        const tenantId = req.user.tenant_id || 1;
        let where = `WHERE COALESCE(s.tenant_id, 1) = $1 AND s.deleted_at IS NULL`;
        const params = [tenantId];

        const role = String(req.user.role || '').toLowerCase();
        if (role !== 'super_admin' && role !== 'admin' && role !== 'ceo' && req.user.store_id) {
            where += ' AND (s.branch_id = $2 OR s.branch_id IS NULL)';
            params.push(req.user.store_id);
        }

        const [supRes, bizProfile] = await Promise.all([
            pool.query(
                `SELECT s.*, b.name AS branch_name, b.location AS branch_location
                 FROM suppliers s
                 LEFT JOIN branches b ON s.branch_id = b.id
                 ${where}
                 ORDER BY s.name`,
                params
            ),
            resolveTenantBusinessProfile(tenantId, req.user.store_id || null).catch(() => ({}))
        ]);
        const businessName = (bizProfile && bizProfile.store_name) || 'OKWESIWA CO LTD';

        // Attach live purchase totals, paid amounts, balance owed, and pending order counts
        const statsBySupplier = new Map();
        try {
            const poRes = await pool.query(
                `SELECT *
                 FROM purchase_orders
                 WHERE COALESCE(tenant_id, 1) = $1
                   AND LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'void')`,
                [tenantId]
            );
            const spByPo = new Map();
            const spUnlinked = new Map();
            try {
                const spRes = await pool.query(
                    `SELECT supplier_id, purchase_order_id, COALESCE(amount, 0) AS amount
                     FROM supplier_payments
                     WHERE COALESCE(tenant_id, 1) = $1`,
                    [tenantId]
                );
                for (const p of spRes.rows) {
                    const amt = Number(p.amount || 0);
                    if (p.purchase_order_id) {
                        spByPo.set(p.purchase_order_id, (spByPo.get(p.purchase_order_id) || 0) + amt);
                    } else if (p.supplier_id) {
                        spUnlinked.set(p.supplier_id, (spUnlinked.get(p.supplier_id) || 0) + amt);
                    }
                }
            } catch (_) { /* supplier_payments table may not exist yet */ }

            const returned = await purchaseReturns(tenantId);
            for (const po of poRes.rows) {
                if (!po.supplier_id) continue;
                const st = statsBySupplier.get(po.supplier_id) || { purchase_count: 0, total_purchased: 0, total_paid: 0, pending_orders: 0 };
                const total = Number(po.total_amount || 0);
                const paid = Math.max(Number(po.paid_amount || 0), spByPo.get(po.id) || 0);
                st.returned = (st.returned || 0) + purchaseReturned(po, returned);
                st.purchase_count += 1;
                st.total_purchased += total;
                st.total_paid += paid;
                if (['pending', 'ordered'].includes(String(po.status || '').toLowerCase())) {
                    st.pending_orders += 1;
                }
                statsBySupplier.set(po.supplier_id, st);
            }
            for (const [sid, extraPaid] of spUnlinked.entries()) {
                const st = statsBySupplier.get(sid) || { purchase_count: 0, total_purchased: 0, total_paid: 0, pending_orders: 0 };
                st.total_paid += extraPaid;
                statsBySupplier.set(sid, st);
            }
        } catch (_) { /* ignore aggregation fallback */ }

        const enriched = supRes.rows.map((s) => {
            const st = statsBySupplier.get(s.id) || { purchase_count: 0, total_purchased: 0, total_paid: 0, pending_orders: 0 };
            const totalPurchased = Number(st.total_purchased.toFixed(2));
            const totalPaid = Number(st.total_paid.toFixed(2));
            const purchaseDue = Math.max(0, Number((totalPurchased - Number(st.returned || 0) - totalPaid).toFixed(2)));
            const openingBal = Number(s.opening_balance || 0);
            const openingPaid = Number(s.opening_balance_paid || 0);
            const openingDue = Math.max(0, Number((openingBal - openingPaid).toFixed(2)));
            const balanceOwed = Number((purchaseDue + openingDue).toFixed(2));
            return {
                ...s,
                status: s.status || 'Active',
                business_name: businessName,
                purchase_count: st.purchase_count,
                total_purchased: totalPurchased,
                total_paid: totalPaid,
                total_purchase_return: Number(Number(st.returned || 0).toFixed(2)),
                total_purchase_due: purchaseDue,
                opening_balance: openingBal,
                opening_balance_paid: openingPaid,
                opening_balance_due: openingDue,
                balance_owed: balanceOwed,
                pending_orders: st.pending_orders
            };
        });

        await logActivity(req, 'VIEW_SUPPLIER_LIST');
        res.json(enriched);
    } catch (err) {
        console.error('GET /api/suppliers error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Detailed Supplier Profile, Purchase History, Payables, Reorder Needs & Printable Statement
app.get('/api/suppliers/:id/profile-statement', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    try {
        const supplierId = parseInt(req.params.id, 10);
        if (!Number.isFinite(supplierId) || supplierId <= 0) {
            return res.status(400).json({ message: 'Invalid supplier ID' });
        }
        const tenantId = req.user.tenant_id || 1;
        const supRes = await pool.query(
            `SELECT s.*, b.name AS branch_name, b.location AS branch_location
             FROM suppliers s
             LEFT JOIN branches b ON s.branch_id = b.id
             WHERE s.id = $1 AND COALESCE(s.tenant_id, 1) = $2 AND s.deleted_at IS NULL`,
            [supplierId, tenantId]
        );
        if (supRes.rows.length === 0) {
            return res.status(404).json({ message: 'Supplier not found' });
        }
        const supplier = supRes.rows[0];

        const dateRe = /^\d{4}-\d{2}-\d{2}$/;
        const fromDate = (req.query.from && dateRe.test(String(req.query.from))) ? String(req.query.from) : null;
        const toDate = (req.query.to && dateRe.test(String(req.query.to))) ? String(req.query.to) : null;

        const biz = await resolveTenantBusinessProfile(tenantId, req.user.store_id || null);
        const business = {
            name: biz.store_name || 'OKWESIWA CO LTD',
            address: biz.address || biz.location || '',
            phone: biz.phone || '',
            email: biz.email || '',
            tin: biz.tax_id || '',
            logo_url: biz.logo_url || '/okwesiwa-logo.svg',
            bank_name: biz.bank_name || '',
            bank_account_name: biz.bank_account_name || '',
            bank_account_number: biz.bank_account_number || '',
            bank_branch: biz.bank_branch || '',
            momo_number: biz.momo_number || '',
            momo_name: biz.momo_name || ''
        };

        // Fetch all purchase orders for this supplier (avoid referencing optional migration columns in SQL)
        const poRes = await pool.query(
            `SELECT po.*, b.name AS branch_name
             FROM purchase_orders po
             LEFT JOIN branches b ON po.branch_id = b.id
             WHERE po.supplier_id = $1 AND COALESCE(po.tenant_id, 1) = $2
               AND LOWER(COALESCE(po.status, '')) NOT IN ('cancelled', 'void')
             ORDER BY po.created_at ASC, po.id ASC`,
            [supplierId, tenantId]
        );

        const poIds = poRes.rows.map((p) => p.id);
        const poRefById = new Map();
        for (const p of poRes.rows) {
            poRefById.set(p.id, p.reference_no || `PO-${String(p.id).padStart(4, '0')}`);
        }
        const itemsByPo = new Map();
        const suppliedBarcodes = new Set();
        if (poIds.length > 0) {
            try {
                const itemsRes = await pool.query(
                    `SELECT poi.po_id, poi.product_barcode, poi.quantity, poi.unit_cost,
                            COALESCE(p.name, poi.product_barcode) AS product_name
                     FROM purchase_order_items poi
                     LEFT JOIN products p ON p.barcode = poi.product_barcode AND COALESCE(p.tenant_id, 1) = $2
                     WHERE poi.po_id = ANY($1::int[])
                     ORDER BY poi.id ASC`,
                    [poIds, tenantId]
                );
                for (const it of itemsRes.rows) {
                    if (it.product_barcode) suppliedBarcodes.add(it.product_barcode);
                    const list = itemsByPo.get(it.po_id) || [];
                    const qty = Number(it.quantity || 0);
                    const price = Number(it.unit_cost || 0);
                    list.push({
                        barcode: it.product_barcode || '',
                        name: String(it.product_name || 'Item'),
                        qty,
                        price,
                        total: Number((qty * price).toFixed(2))
                    });
                    itemsByPo.set(it.po_id, list);
                }
            } catch (_) { /* ignore if purchase_order_items schema differs */ }
        }

        // Fetch supplier payments
        let paymentRows = [];
        try {
            const payRes = await pool.query(
                `SELECT *
                 FROM supplier_payments
                 WHERE supplier_id = $1 AND COALESCE(tenant_id, 1) = $2
                 ORDER BY created_at ASC, id ASC`,
                [supplierId, tenantId]
            );
            paymentRows = payRes.rows;
        } catch (_) { /* supplier_payments may not exist yet */ }

        const spByPo = new Map();
        for (const p of paymentRows) {
            if (p.purchase_order_id) {
                spByPo.set(p.purchase_order_id, (spByPo.get(p.purchase_order_id) || 0) + Number(p.amount || 0));
            }
        }

        const fmtMethod = (m) => {
            const s = String(m || '').toLowerCase();
            if (!s) return 'Credit';
            if (s === 'momo' || s === 'mobile_money') return 'Mobile Money';
            if (s === 'bank' || s === 'bank_transfer') return 'Bank Transfer';
            if (s === 'credit') return 'Credit';
            return s.charAt(0).toUpperCase() + s.slice(1);
        };

        const events = [];
        let lifetimePurchased = 0;
        let lifetimeOrders = 0;
        let totalPaidAll = 0;
        const pendingOrders = [];
        const unpaidPos = [];
        const returned = await purchaseReturns(tenantId);
        let returnedAll = 0;

        for (const po of poRes.rows) {
            const total = Number(po.total_amount || 0);
            const sentBack = purchaseReturned(po, returned);
            returnedAll += sentBack;
            const poPaidField = Number(po.paid_amount || 0);
            const loggedPayments = spByPo.get(po.id) || 0;
            const effectivePaid = Math.max(poPaidField, loggedPayments);
            const outstanding = Math.max(0, Number((total - sentBack - effectivePaid).toFixed(2)));
            const items = itemsByPo.get(po.id) || [];
            const ref = po.reference_no || `PO-${String(po.id).padStart(4, '0')}`;
            const status = po.status || 'Pending';
            const poDate = po.purchase_date || po.created_at;

            lifetimePurchased += total;
            lifetimeOrders += 1;
            totalPaidAll += effectivePaid;

            if (['pending', 'ordered'].includes(String(status).toLowerCase())) {
                pendingOrders.push({
                    id: po.id,
                    ref,
                    date: poDate,
                    branch: po.branch_name || '',
                    status,
                    total_amount: total,
                    outstanding,
                    items
                });
            }
            if (outstanding > 0.004) {
                unpaidPos.push({
                    id: po.id,
                    ref,
                    date: poDate,
                    total_amount: total,
                    paid_amount: effectivePaid,
                    outstanding
                });
            }

            // If paid_amount was recorded directly on PO without matching supplier_payments rows, reflect the upfront payment
            const upfrontPaid = Math.max(0, Number((poPaidField - loggedPayments).toFixed(2)));
            events.push({
                date: poDate,
                ref,
                branch: po.branch_name || '',
                type: status === 'Received' ? 'Purchase (Received)' : `Purchase (${status})`,
                status,
                payment_method: fmtMethod(po.payment_method || (outstanding > 0 ? 'credit' : 'cash')),
                description: po.notes ? po.notes : (status === 'Received' ? 'Received Purchase' : `Purchase Order (${status})`),
                items,
                debit: total,
                credit: upfrontPaid,
                balance_impact: Number((total - upfrontPaid).toFixed(2))
            });
            if (sentBack > 0) {
                const back = await pool.query(`SELECT MAX(created_at) AS at FROM stock_adjustments WHERE adjustment_type = 'Purchase Return' AND COALESCE(tenant_id, 1) = $1
                    AND (LOWER(COALESCE(reference_no, '')) = LOWER($2) OR (COALESCE(reference_no, '') = '' AND POSITION('return of ' || LOWER($2) || ' ' IN LOWER(COALESCE(reason, '')) || ' ') > 0))`,
                    [tenantId, po.reference_no || `PO-${po.id}`]);
                events.push({
                    date: back.rows[0].at || poDate, ref, branch: po.branch_name || '', type: 'Purchase Return', status: 'Returned', payment_method: '',
                    description: `Goods sent back (${ref})`, items: [], debit: 0, credit: sentBack, balance_impact: -sentBack
                });
            }
        }

        for (const pay of paymentRows) {
            const amt = Math.abs(Number(pay.amount || 0));
            if (!pay.purchase_order_id) totalPaidAll += amt;
            const ref = pay.reference || `SPAY-${String(pay.id).padStart(4, '0')}`;
            const poTag = pay.purchase_order_id ? ` (${poRefById.get(pay.purchase_order_id) || `PO-${String(pay.purchase_order_id).padStart(4, '0')}`})` : '';
            events.push({
                date: pay.created_at,
                ref,
                branch: '',
                type: 'Payment',
                status: 'Paid',
                payment_method: fmtMethod(pay.payment_method || 'bank'),
                description: pay.notes ? `Supplier Payment${poTag} — ${pay.notes}` : `Supplier Payment${poTag}`,
                items: [],
                debit: 0,
                credit: amt,
                balance_impact: -amt
            });
        }

        events.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

        const fromTs = fromDate ? new Date(`${fromDate}T00:00:00.000Z`).getTime() : null;
        const toTs = toDate ? new Date(`${toDate}T23:59:59.999Z`).getTime() : null;

        let openingBalance = 0;
        let runningBalance = 0;
        let periodBilled = 0;
        let periodPaid = 0;
        let periodReturned = 0;
        let periodOrders = 0;
        const entries = [];

        for (const ev of events) {
            const ts = new Date(ev.date).getTime();
            if (fromTs !== null && ts < fromTs) {
                openingBalance += ev.balance_impact;
                runningBalance = openingBalance;
                continue;
            }
            if (toTs !== null && ts > toTs) {
                continue;
            }
            runningBalance += ev.balance_impact;
            periodBilled += ev.debit;
            if (ev.type === 'Purchase Return') periodReturned += ev.credit; else periodPaid += ev.credit;
            if (ev.type.startsWith('Purchase (')) periodOrders += 1;
            entries.push({
                ...ev,
                running_balance: Number(runningBalance.toFixed(2))
            });
        }

        // Identify low-stock items previously supplied by this vendor ("what else is needed")
        let lowStockItems = [];
        if (suppliedBarcodes.size > 0) {
            try {
                const lowRes = await pool.query(
                    `SELECT barcode, name, COALESCE(stock, 0) AS stock,
                            COALESCE(reorder_level, 10) AS reorder_level,
                            COALESCE(cost_price, 0) AS cost_price
                     FROM products
                     WHERE COALESCE(tenant_id, 1) = $1
                       AND barcode = ANY($2::text[])
                       AND COALESCE(stock, 0) <= COALESCE(reorder_level, 10)
                     ORDER BY COALESCE(stock, 0) ASC, name ASC
                     LIMIT 30`,
                    [tenantId, Array.from(suppliedBarcodes)]
                );
                lowStockItems = lowRes.rows.map((p) => ({
                    barcode: p.barcode,
                    name: p.name,
                    stock: Number(p.stock || 0),
                    reorder_level: Number(p.reorder_level || 10),
                    suggested_qty: Math.max(1, Math.ceil((Number(p.reorder_level || 10) * 2) - Number(p.stock || 0))),
                    cost_price: Number(p.cost_price || 0)
                }));
            } catch (_) { /* ignore if reorder_level column differs */ }
        }

        const balanceOwed = Math.max(0, Number((lifetimePurchased - returnedAll - totalPaidAll).toFixed(2)));
        const pendingValue = Number(pendingOrders.reduce((sum, p) => sum + Number(p.total_amount || 0), 0).toFixed(2));

        res.json({
            business,
            supplier: {
                id: supplier.id,
                name: supplier.name,
                contact_person: supplier.contact_person || '',
                phone: supplier.phone || '',
                email: supplier.email || '',
                address: supplier.address || '',
                status: supplier.status || 'Active',
                branch_name: supplier.branch_name || '',
                opening_balance: Number(supplier.opening_balance || 0),
                opening_balance_paid: Number(supplier.opening_balance_paid || 0),
                opening_balance_due: Math.max(0, Number((Number(supplier.opening_balance || 0) - Number(supplier.opening_balance_paid || 0)).toFixed(2)))
            },
            period: {
                from: fromDate || (entries.length ? new Date(entries[0].date).toISOString().slice(0, 10) : null),
                to: toDate || new Date().toISOString().slice(0, 10)
            },
            summary: {
                opening_balance: Number(openingBalance.toFixed(2)),
                period_billed: Number(periodBilled.toFixed(2)),
                period_paid: Number(periodPaid.toFixed(2)),
                period_returned: Number(periodReturned.toFixed(2)),
                period_orders: periodOrders,
                closing_balance: Number(runningBalance.toFixed(2)),
                lifetime_purchased: Number(lifetimePurchased.toFixed(2)),
                lifetime_orders: lifetimeOrders,
                total_paid: Number(totalPaidAll.toFixed(2)),
                total_purchase_due: balanceOwed,
                opening_balance_total: Number(supplier.opening_balance || 0),
                opening_balance_due: Math.max(0, Number((Number(supplier.opening_balance || 0) - Number(supplier.opening_balance_paid || 0)).toFixed(2))),
                balance_owed: Number((balanceOwed + Math.max(0, Number(supplier.opening_balance || 0) - Number(supplier.opening_balance_paid || 0))).toFixed(2)),
                pending_count: pendingOrders.length,
                pending_value: pendingValue
            },
            entries,
            unpaid_pos: unpaidPos,
            pending_orders: pendingOrders,
            low_stock_items: lowStockItems
        });
    } catch (err) {
        console.error('GET /api/suppliers/:id/profile-statement error:', err);
        res.status(500).json({ message: err.message || 'Failed to load supplier statement' });
    }
});

// Record a payment to a supplier (against a specific PO, opening balance, or general supplier account)
app.post('/api/suppliers/:id/payment', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureSupplierExtendedSchema();
    const supplierId = parseInt(req.params.id, 10);
    const {
        purchase_order_id = null,
        apply_to = '',
        amount,
        payment_method = 'bank',
        paid_on = null,
        reference = '',
        notes = '',
        document_name = '',
        document_mime = '',
        document_data = ''
    } = req.body || {};
    const amt = Number(amount);
    if (!Number.isFinite(supplierId) || supplierId <= 0 || !Number.isFinite(amt) || amt <= 0) {
        return res.status(400).json({ message: 'Valid supplier and positive payment amount are required' });
    }
    const cleanDocName = String(document_name || '').trim().slice(0, 255);
    const cleanDocData = String(document_data || '');
    const cleanDocMime = String(document_mime || '').trim().slice(0, 120);
    if (cleanDocName && !SUPPLIER_ALLOWED_DOC_EXT.test(cleanDocName)) {
        return res.status(400).json({ message: 'Unsupported file type. Allowed: .pdf, .csv, .zip, .doc, .docx, .jpeg, .jpg, .png' });
    }
    if (cleanDocData.length > SUPPLIER_MAX_DOC_DATA_LEN) {
        return res.status(400).json({ message: 'Attached document exceeds the 5MB limit' });
    }
    const resolvedPaidOn = (paid_on && !Number.isNaN(new Date(paid_on).getTime())) ? new Date(paid_on) : new Date();
    const tenantId = req.user.tenant_id || 1;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const supCheck = await client.query(
            'SELECT id, name, COALESCE(opening_balance, 0) AS opening_balance, COALESCE(opening_balance_paid, 0) AS opening_balance_paid FROM suppliers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL FOR UPDATE',
            [supplierId, tenantId]
        );
        if (supCheck.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Supplier not found' });
        }

        let resolvedPoId = null;
        if (apply_to === 'opening') {
            const supRow = supCheck.rows[0];
            const nextOpeningPaid = Number((Number(supRow.opening_balance_paid || 0) + amt).toFixed(2));
            await client.query(
                'UPDATE suppliers SET opening_balance_paid = $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3',
                [nextOpeningPaid, supplierId, tenantId]
            );
        } else if (purchase_order_id) {
            await client.query(`
                ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12,2) DEFAULT 0;
                ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30) DEFAULT 'Unpaid';
            `);
            const poRes = await client.query(
                'SELECT id, status, total_amount, COALESCE(paid_amount, 0) AS paid_amount FROM purchase_orders WHERE id = $1 AND supplier_id = $2 AND COALESCE(tenant_id, 1) = $3 FOR UPDATE',
                [purchase_order_id, supplierId, tenantId]
            );
            if (poRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: 'Purchase order not found for this supplier' });
            }
            const po = poRes.rows[0];
            resolvedPoId = po.id;
            const prevSpRes = await client.query(
                'SELECT COALESCE(SUM(amount), 0) AS paid FROM supplier_payments WHERE purchase_order_id = $1 AND COALESCE(tenant_id, 1) = $2',
                [po.id, tenantId]
            );
            const alreadyPaid = Math.max(Number(po.paid_amount || 0), Number(prevSpRes.rows[0].paid || 0));
            const newPaid = Number((alreadyPaid + amt).toFixed(2));
            const total = Number(po.total_amount || 0);
            const newPayStatus = newPaid >= total - purchaseReturned(po, await purchaseReturns(tenantId)) - 0.01 ? 'Paid' : 'Partial';
            await client.query(
                'UPDATE purchase_orders SET paid_amount = $1, payment_status = $2 WHERE id = $3 AND COALESCE(tenant_id, 1) = $4',
                [Math.min(newPaid, total), newPayStatus, po.id, tenantId]
            );
        }

        const ins = await client.query(
            `INSERT INTO supplier_payments (tenant_id, supplier_id, purchase_order_id, amount, payment_method, reference, notes, paid_by, paid_on, document_name, document_mime, document_data)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, tenant_id, supplier_id, purchase_order_id, amount, payment_method, reference, notes, paid_on, document_name, created_at`,
            [tenantId, supplierId, resolvedPoId, amt, payment_method, String(reference || '').trim(), String(notes || '').trim(), req.user.id || null, resolvedPaidOn, cleanDocName, cleanDocMime, cleanDocData]
        );

        // If a document was attached, mirror it into supplier_documents so it appears in Documents & Note
        if (cleanDocName && cleanDocData) {
            await client.query(
                `INSERT INTO supplier_documents (tenant_id, supplier_id, kind, title, note, file_name, file_mime, file_data, created_by, created_by_name)
                 VALUES ($1, $2, 'document', $3, $4, $5, $6, $7, $8, $9)`,
                [
                    tenantId,
                    supplierId,
                    `Payment Receipt (${amt.toFixed(2)})`,
                    String(notes || `Attached to ${payment_method} payment on ${resolvedPaidOn.toISOString().slice(0, 10)}`).trim(),
                    cleanDocName,
                    cleanDocMime,
                    cleanDocData,
                    req.user.id || null,
                    String(req.user.name || req.user.username || 'Staff')
                ]
            );
        }

        await client.query('COMMIT');
        await logActivity(req, 'SUPPLIER_PAYMENT_RECORDED', { supplier_id: supplierId, purchase_order_id: resolvedPoId, apply_to: apply_to || (resolvedPoId ? 'po' : 'general'), amount: amt, paid_on: resolvedPaidOn.toISOString(), has_document: Boolean(cleanDocName) });
        res.status(201).json({ success: true, payment: ins.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        console.error('POST /api/suppliers/:id/payment error:', err);
        res.status(500).json({ message: err.message || 'Failed to record supplier payment' });
    } finally {
        client.release();
    }
});

// Toggle / set supplier status (Active / Inactive)
app.patch('/api/suppliers/:id/status', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureSupplierExtendedSchema();
    const supplierId = parseInt(req.params.id, 10);
    if (!Number.isFinite(supplierId) || supplierId <= 0) return res.status(400).json({ message: 'Invalid supplier ID' });
    const nextStatus = String(req.body?.status || '').trim().toLowerCase() === 'inactive' ? 'Inactive' : 'Active';
    try {
        let query = 'UPDATE suppliers SET status = $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3 AND deleted_at IS NULL RETURNING id, name, status';
        const params = [nextStatus, supplierId, req.user.tenant_id || 1];
        if (!['super_admin', 'admin', 'ceo'].includes(String(req.user.role || '').toLowerCase()) && req.user.store_id) {
            query = 'UPDATE suppliers SET status = $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3 AND deleted_at IS NULL AND (branch_id = $4 OR branch_id IS NULL) RETURNING id, name, status';
            params.push(req.user.store_id);
        }
        const r = await pool.query(query, params);
        if (!r.rows.length) return res.status(404).json({ message: 'Supplier not found or access denied' });
        await logActivity(req, 'UPDATE_SUPPLIER_STATUS', { id: supplierId, name: r.rows[0].name, status: nextStatus });
        res.json({ success: true, supplier: r.rows[0] });
    } catch (err) {
        console.error('PATCH /api/suppliers/:id/status error:', err);
        res.status(500).json({ message: 'Failed to update supplier status' });
    }
});

// Supplier Stock Report (all products purchased from this supplier with current stock)
app.get('/api/suppliers/:id/stock-report', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const supplierId = parseInt(req.params.id, 10);
    if (!Number.isFinite(supplierId) || supplierId <= 0) return res.status(400).json({ message: 'Invalid supplier ID' });
    const tenantId = req.user.tenant_id || 1;
    try {
        const supRes = await pool.query(
            'SELECT id, name, contact_person, phone FROM suppliers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL',
            [supplierId, tenantId]
        );
        if (!supRes.rows.length) return res.status(404).json({ message: 'Supplier not found' });

        const rowsRes = await pool.query(
            `SELECT poi.product_barcode AS barcode,
                    COALESCE(MAX(p.name), poi.product_barcode) AS name,
                    COALESCE(MAX(p.selling_unit), 'Pc(s)') AS unit,
                    COALESCE(SUM(poi.quantity), 0) AS total_purchased_qty,
                    COALESCE(SUM(poi.quantity * poi.unit_cost), 0) AS total_purchased_value,
                    MAX(po.created_at) AS last_purchase_date,
                    COALESCE(MAX(p.stock), 0) AS current_stock,
                    COALESCE(MAX(p.reorder_level), 10) AS reorder_level,
                    COALESCE(MAX(p.cost_price), AVG(poi.unit_cost), 0) AS cost_price
             FROM purchase_order_items poi
             JOIN purchase_orders po ON po.id = poi.po_id
             LEFT JOIN products p ON p.barcode = poi.product_barcode AND COALESCE(p.tenant_id, 1) = $2 AND p.deleted_at IS NULL
             WHERE po.supplier_id = $1
               AND COALESCE(po.tenant_id, 1) = $2
               AND LOWER(COALESCE(po.status, '')) NOT IN ('cancelled', 'void')
             GROUP BY poi.product_barcode
             ORDER BY name ASC`,
            [supplierId, tenantId]
        );
        const items = rowsRes.rows.map((r) => {
            const stock = Number(r.current_stock || 0);
            const reorder = Number(r.reorder_level || 10);
            const cost = Number(r.cost_price || 0);
            return {
                barcode: r.barcode || '',
                name: r.name || r.barcode || 'Item',
                unit: r.unit || 'Pc(s)',
                total_purchased_qty: Number(r.total_purchased_qty || 0),
                total_purchased_value: Number(Number(r.total_purchased_value || 0).toFixed(2)),
                last_purchase_date: r.last_purchase_date,
                current_stock: stock,
                reorder_level: reorder,
                cost_price: Number(cost.toFixed(2)),
                stock_value: Number((Math.max(0, stock) * cost).toFixed(2)),
                stock_status: stock <= 0 ? 'Out of Stock' : (stock <= reorder ? 'Low Stock' : 'In Stock')
            };
        });
        res.json({ supplier: supRes.rows[0], items });
    } catch (err) {
        console.error('GET /api/suppliers/:id/stock-report error:', err);
        res.status(500).json({ message: 'Failed to load supplier stock report' });
    }
});

// Supplier Documents & Notes
app.get('/api/suppliers/:id/documents', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureSupplierExtendedSchema();
    const supplierId = parseInt(req.params.id, 10);
    if (!Number.isFinite(supplierId) || supplierId <= 0) return res.status(400).json({ message: 'Invalid supplier ID' });
    const tenantId = req.user.tenant_id || 1;
    try {
        const docsRes = await pool.query(
            `SELECT id, kind, title, note, file_name, file_mime, (LENGTH(COALESCE(file_data, '')) > 0) AS has_file, created_by_name, created_at
             FROM supplier_documents
             WHERE supplier_id = $1 AND COALESCE(tenant_id, 1) = $2
             ORDER BY created_at DESC, id DESC`,
            [supplierId, tenantId]
        );
        res.json({ documents: docsRes.rows });
    } catch (err) {
        console.error('GET /api/suppliers/:id/documents error:', err);
        res.status(500).json({ message: 'Failed to load supplier documents' });
    }
});

app.get('/api/suppliers/:id/documents/:docId/download', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureSupplierExtendedSchema();
    const supplierId = parseInt(req.params.id, 10);
    const docId = parseInt(req.params.docId, 10);
    if (!Number.isFinite(supplierId) || !Number.isFinite(docId)) return res.status(400).json({ message: 'Invalid ID' });
    const tenantId = req.user.tenant_id || 1;
    try {
        const r = await pool.query(
            'SELECT file_name, file_mime, file_data FROM supplier_documents WHERE id = $1 AND supplier_id = $2 AND COALESCE(tenant_id, 1) = $3',
            [docId, supplierId, tenantId]
        );
        if (!r.rows.length || !r.rows[0].file_data) return res.status(404).json({ message: 'Document not found' });
        res.json(r.rows[0]);
    } catch (err) {
        res.status(500).json({ message: 'Failed to retrieve document' });
    }
});

app.post('/api/suppliers/:id/documents', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureSupplierExtendedSchema();
    const supplierId = parseInt(req.params.id, 10);
    if (!Number.isFinite(supplierId) || supplierId <= 0) return res.status(400).json({ message: 'Invalid supplier ID' });
    const tenantId = req.user.tenant_id || 1;
    const title = String(req.body?.title || '').trim().slice(0, 255);
    const note = String(req.body?.note || '').trim();
    const fileName = String(req.body?.file_name || '').trim().slice(0, 255);
    const fileMime = String(req.body?.file_mime || '').trim().slice(0, 120);
    const fileData = String(req.body?.file_data || '');
    if (!note && !fileData) return res.status(400).json({ message: 'Provide a note or attach a document' });
    if (fileName && !SUPPLIER_ALLOWED_DOC_EXT.test(fileName)) {
        return res.status(400).json({ message: 'Unsupported file type. Allowed: .pdf, .csv, .zip, .doc, .docx, .jpeg, .jpg, .png' });
    }
    if (fileData.length > SUPPLIER_MAX_DOC_DATA_LEN) {
        return res.status(400).json({ message: 'Document exceeds the 5MB limit' });
    }
    try {
        const supOk = await pool.query(
            'SELECT id FROM suppliers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL',
            [supplierId, tenantId]
        );
        if (!supOk.rows.length) return res.status(404).json({ message: 'Supplier not found' });
        const kind = fileData ? 'document' : 'note';
        const ins = await pool.query(
            `INSERT INTO supplier_documents (tenant_id, supplier_id, kind, title, note, file_name, file_mime, file_data, created_by, created_by_name)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING id, kind, title, note, file_name, file_mime, (LENGTH(COALESCE(file_data, '')) > 0) AS has_file, created_by_name, created_at`,
            [tenantId, supplierId, kind, title || (fileData ? fileName : 'Supplier Note'), note, fileName, fileMime, fileData, req.user.id || null, String(req.user.name || req.user.username || 'Staff')]
        );
        await logActivity(req, 'ADD_SUPPLIER_DOCUMENT', { supplier_id: supplierId, kind, title: ins.rows[0].title, file_name: fileName });
        res.status(201).json({ success: true, document: ins.rows[0] });
    } catch (err) {
        console.error('POST /api/suppliers/:id/documents error:', err);
        res.status(500).json({ message: 'Failed to save document/note' });
    }
});

app.delete('/api/suppliers/:id/documents/:docId', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureSupplierExtendedSchema();
    const supplierId = parseInt(req.params.id, 10);
    const docId = parseInt(req.params.docId, 10);
    if (!Number.isFinite(supplierId) || !Number.isFinite(docId)) return res.status(400).json({ message: 'Invalid ID' });
    const tenantId = req.user.tenant_id || 1;
    try {
        const del = await pool.query(
            'DELETE FROM supplier_documents WHERE id = $1 AND supplier_id = $2 AND COALESCE(tenant_id, 1) = $3 RETURNING id',
            [docId, supplierId, tenantId]
        );
        if (!del.rows.length) return res.status(404).json({ message: 'Document/note not found' });
        await logActivity(req, 'DELETE_SUPPLIER_DOCUMENT', { supplier_id: supplierId, doc_id: docId });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: 'Failed to delete document/note' });
    }
});

app.post('/api/suppliers', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureSupplierExtendedSchema();
    const { contact, phone, email, address, opening_balance = 0 } = req.body;
    const name = String(req.body.name || '').trim();
    const openingBal = Math.max(0, Number(opening_balance) || 0);
    if (!name) return res.status(400).json({ message: 'Supplier name is required' });
    const branchId = req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
    const tenantId = req.user.tenant_id || 1;
    try {
        // Restore if soft-deleted supplier with same name exists in this branch
        const deletedRes = await pool.query(
            'SELECT id FROM suppliers WHERE name = $1 AND branch_id = $2 AND tenant_id = $3 AND deleted_at IS NOT NULL LIMIT 1',
            [name, branchId, tenantId]
        );
        if (deletedRes.rows.length > 0) {
            await pool.query(
                'UPDATE suppliers SET contact_person=$1, phone=$2, email=$3, address=$4, opening_balance=$5, status=\'Active\', deleted_at=NULL WHERE id=$6 AND tenant_id=$7',
                [contact, phone, email, address, openingBal, deletedRes.rows[0].id, tenantId]
            );
            await logActivity(req, 'RESTORE_SUPPLIER', { name, branchId });
            return res.json({ success: true, restored: true, id: deletedRes.rows[0].id });
        }
        const created = await pool.query(
            'INSERT INTO suppliers (name, contact_person, phone, email, address, opening_balance, branch_id, tenant_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
            [name, contact, phone, email, address, openingBal, branchId, tenantId]
        );
        await logActivity(req, 'CREATE_SUPPLIER', { name, branchId, opening_balance: openingBal });
        res.json({ success: true, id: created.rows[0].id });
    } catch (err) {
        console.error('Error adding supplier:', err);
        res.status(500).json({ message: 'Error adding supplier: ' + (err.message || '') });
    }
});

app.put('/api/suppliers/:id', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureSupplierExtendedSchema();
    const { name, contact, phone, email, address, opening_balance } = req.body;
    const hasOpening = opening_balance !== undefined && opening_balance !== null && opening_balance !== '';
    const openingBal = hasOpening ? Math.max(0, Number(opening_balance) || 0) : null;
    try {
        let query = hasOpening
            ? 'UPDATE suppliers SET name = $1, contact_person = $2, phone = $3, email = $4, address = $5, opening_balance = $8 WHERE id = $6 AND tenant_id = $7'
            : 'UPDATE suppliers SET name = $1, contact_person = $2, phone = $3, email = $4, address = $5 WHERE id = $6 AND tenant_id = $7';
        let params = hasOpening
            ? [name, contact, phone, email, address, req.params.id, req.user.tenant_id, openingBal]
            : [name, contact, phone, email, address, req.params.id, req.user.tenant_id];

        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ` AND branch_id = $${params.length + 1}`;
            params.push(req.user.store_id);
        }

        const result = await pool.query(query, params);
        if (result.rowCount === 0) return res.status(404).json({ message: 'Supplier not found or access denied' });

        await logActivity(req, 'UPDATE_SUPPLIER', { id: req.params.id, name, ...(hasOpening ? { opening_balance: openingBal } : {}) });
        res.json({ success: true });
    } catch (err) { res.status(500).json({ message: 'Error updating supplier' }); }
});

app.delete('/api/suppliers/:id', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    try {
        // Soft delete: supplier hidden but retained for compliance
        let query = 'UPDATE suppliers SET deleted_at = NOW() WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL';
        let params = [req.params.id, req.user.tenant_id];

        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ' AND branch_id = $3';
            params.push(req.user.store_id);
        }

        const result = await pool.query(query, params);
        if (result.rowCount === 0) return res.status(404).json({ message: 'Supplier not found or access denied' });

        await logActivity(req, 'SOFT_DELETE_SUPPLIER', { id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error deleting supplier' });
    }
});

// Dead shadowed PUT /api/products/:identifier route removed.

// --- PROCUREMENT (Purchase Orders) ---
app.get('/api/purchase-orders', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const params = [tenantId];
        let branchCond = '';
        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            branchCond = ' AND po.branch_id = $2';
            params.push(req.user.store_id);
        }

        let result;
        try {
            result = await pool.query(`
                SELECT po.*,
                       s.name AS supplier_name,
                       b.name AS branch_name,
                       COALESCE(u.name, u.username, '') AS added_by_name
                FROM purchase_orders po
                LEFT JOIN suppliers s ON po.supplier_id = s.id AND COALESCE(s.tenant_id, 1) = $1
                LEFT JOIN branches b ON po.branch_id = b.id
                LEFT JOIN users u ON po.created_by = u.id
                WHERE COALESCE(po.tenant_id, 1) = $1${branchCond}
                ORDER BY po.created_at DESC
            `, params);
        } catch (_) {
            result = await pool.query(`
                SELECT po.*, s.name AS supplier_name, b.name AS branch_name, '' AS added_by_name
                FROM purchase_orders po
                LEFT JOIN suppliers s ON po.supplier_id = s.id AND COALESCE(s.tenant_id, 1) = $1
                LEFT JOIN branches b ON po.branch_id = b.id
                WHERE COALESCE(po.tenant_id, 1) = $1${branchCond}
                ORDER BY po.created_at DESC
            `, params);
        }
        const poRows = result.rows;
        const returned = await purchaseReturns(tenantId);
        for (const p of poRows) p.returned_value = purchaseReturned(p, returned);
        if (poRows.length > 0) {
            try {
                const [logRes, retAdjRes] = await Promise.all([
                    pool.query(
                        `SELECT a.id, a.action, a.details, a.created_at,
                                COALESCE(u.name, u.username, 'Staff') AS user_name
                         FROM activity_logs a
                         LEFT JOIN users u ON a.user_id = u.id
                         WHERE COALESCE(a.tenant_id, 1) = $1
                           AND a.action IN ('CREATE_PO', 'EDIT_PO', 'PO_STATUS', 'PO_PAYMENT', 'SUPPLIER_PAYMENT_RECORDED', 'PURCHASE_RETURN', 'DELETE_PO', 'RECEIVE_PO')
                         ORDER BY a.created_at DESC
                         LIMIT 1500`,
                        [tenantId]
                    ),
                    pool.query(
                        `SELECT sa.id, sa.product_barcode, sa.quantity_adjusted, sa.reason, sa.created_at,
                                COALESCE(p.name, sa.product_barcode) AS product_name,
                                COALESCE(u.name, u.username, 'Staff') AS user_name
                         FROM stock_adjustments sa
                         LEFT JOIN products p ON p.barcode = sa.product_barcode AND COALESCE(p.tenant_id, 1) = $1
                         LEFT JOIN users u ON sa.approver_id = u.id
                         WHERE COALESCE(sa.tenant_id, 1) = $1
                           AND sa.adjustment_type = 'Purchase Return'
                         ORDER BY sa.created_at DESC
                         LIMIT 500`,
                        [tenantId]
                    ).catch(() => ({ rows: [] }))
                ]);

                const byId = new Map();
                const byRef = new Map();
                const pushMap = (map, key, item) => {
                    if (!key) return;
                    const k = String(key).trim().toLowerCase();
                    if (!k) return;
                    if (!map.has(k)) map.set(k, []);
                    map.get(k).push(item);
                };
                const allRefs = poRows.map(p => String(p.reference_no || '').trim()).filter(Boolean);
                const formatPoEvent = (ev) => {
                    const d = (ev.details && typeof ev.details === 'object') ? ev.details : {};
                    const act = String(ev.action || '');
                    let label = act.replace(/_/g, ' ');
                    let tone = 'info';
                    let summary = '';
                    if (act === 'CREATE_PO') {
                        label = 'Created';
                        tone = 'neutral';
                        const parts = [];
                        if (d.purchase_status) parts.push(String(d.purchase_status));
                        if (d.total != null) parts.push(`GH₵ ${Number(d.total).toFixed(2)}`);
                        summary = parts.join(' · ') || 'Purchase order created';
                    } else if (act === 'EDIT_PO') {
                        label = 'Edited';
                        tone = 'warning';
                        const parts = [];
                        if (d.purchase_status) parts.push(String(d.purchase_status));
                        if (d.total != null) parts.push(`GH₵ ${Number(d.total).toFixed(2)}`);
                        if (d.note) parts.push(String(d.note));
                        summary = parts.join(' · ') || 'Purchase order updated';
                    } else if (act === 'PO_STATUS') {
                        label = 'Status';
                        tone = 'info';
                        const st = d.changes && d.changes.status;
                        summary = st ? `${st.from || '—'} → ${st.to || '—'}` : 'Status updated';
                    } else if (act === 'PO_PAYMENT' || act === 'SUPPLIER_PAYMENT_RECORDED') {
                        label = 'Payment';
                        tone = 'success';
                        const parts = [];
                        if (d.amount != null) parts.push(`GH₵ ${Number(d.amount).toFixed(2)}`);
                        if (d.payment_method) parts.push(String(d.payment_method));
                        if (d.note) parts.push(String(d.note));
                        summary = parts.join(' · ') || 'Payment recorded';
                    } else if (act === 'PURCHASE_RETURN') {
                        label = 'Return';
                        tone = 'purple';
                        const parts = [];
                        if (d.product) parts.push(String(d.product));
                        if (d.change) parts.push(String(d.change));
                        if (d.total != null) parts.push(`GH₵ ${Number(d.total).toFixed(2)}`);
                        if (d.reason) parts.push(String(d.reason));
                        summary = parts.join(' · ') || 'Purchase returned';
                    } else if (act === 'RECEIVE_PO') {
                        label = 'Received';
                        tone = 'success';
                        summary = 'Goods received into stock';
                    } else if (act === 'DELETE_PO') {
                        label = 'Deleted';
                        tone = 'danger';
                        summary = 'Purchase order deleted';
                    }
                    return {
                        id: 'log-' + ev.id,
                        action: act,
                        label,
                        tone,
                        by: ev.user_name || 'Staff',
                        at: ev.created_at,
                        summary
                    };
                };

                for (const ev of logRes.rows) {
                    const d = (ev.details && typeof ev.details === 'object') ? ev.details : {};
                    const formatted = formatPoEvent(ev);
                    const idKeys = [d.po_id, d.purchase_order_id].filter(Boolean);
                    const refKeys = [d.reference_no].filter(Boolean);
                    idKeys.forEach(k => pushMap(byId, k, formatted));
                    refKeys.forEach(k => pushMap(byRef, k, formatted));
                    if (ev.action === 'PURCHASE_RETURN' && typeof d.reason === 'string') {
                        const rLow = d.reason.toLowerCase();
                        for (const ref of allRefs) {
                            if (rLow.includes(ref.toLowerCase())) pushMap(byRef, ref, formatted);
                        }
                    }
                }

                // Fold in stock_adjustments Purchase Return rows (ensures pre-log returns show too)
                for (const adj of retAdjRes.rows) {
                    const rText = String(adj.reason || '');
                    const rLow = rText.toLowerCase();
                    for (const ref of allRefs) {
                        if (!rLow.includes(ref.toLowerCase())) continue;
                        const existing = byRef.get(ref.toLowerCase()) || [];
                        const dup = existing.some(x => x.action === 'PURCHASE_RETURN' && Math.abs(new Date(x.at) - new Date(adj.created_at)) < 15000);
                        if (!dup) {
                            pushMap(byRef, ref, {
                                id: 'adj-' + adj.id,
                                action: 'PURCHASE_RETURN',
                                label: 'Return',
                                tone: 'purple',
                                by: adj.user_name || 'Staff',
                                at: adj.created_at,
                                summary: `${adj.product_name} (${Number(adj.quantity_adjusted || 0)}) · ${rText}`
                            });
                        }
                    }
                }

                for (const po of poRows) {
                    const seen = new Set();
                    const list = [];
                    const poIdVal = po.id || po.PO_ID;
                    const candidates = [
                        ...(poIdVal ? (byId.get(String(poIdVal)) || []) : []),
                        ...(po.reference_no ? (byRef.get(String(po.reference_no).toLowerCase()) || []) : [])
                    ];
                    candidates.sort((a, b) => new Date(b.at) - new Date(a.at));
                    for (const item of candidates) {
                        if (seen.has(item.id)) continue;
                        seen.add(item.id);
                        list.push(item);
                        if (list.length >= 20) break;
                    }
                    po.activities = list;
                    po.activity_count = list.length;
                }
            } catch (actErr) {
                console.warn('GET /api/purchase-orders activity lookup skipped:', actErr.message);
            }
        }
        res.json(poRows);
    } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

app.get('/api/purchase-orders/:id', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const { id } = req.params;
    const tenantId = req.user.tenant_id || 1;
    try {
        const poRes = await pool.query(`
            SELECT po.*, s.name as supplier_name, s.address as supplier_address, b.name as branch_name,
                   COALESCE(u.name, u.username, '') AS added_by_name
            FROM purchase_orders po 
            LEFT JOIN suppliers s ON po.supplier_id = s.id AND COALESCE(s.tenant_id, 1) = $2
            LEFT JOIN branches b ON po.branch_id = b.id
            LEFT JOIN users u ON po.created_by = u.id
            WHERE po.id = $1 AND COALESCE(po.tenant_id, 1) = $2
        `, [id, tenantId]);

        if (poRes.rows.length === 0) return res.status(404).json({ message: 'PO not found' });

        const itemsRes = await pool.query(`
            SELECT poi.*, p.name 
            FROM purchase_order_items poi
            LEFT JOIN products p ON poi.product_barcode = p.barcode AND COALESCE(p.tenant_id, 1) = $2
            WHERE poi.po_id = $1 AND COALESCE(poi.tenant_id, 1) = $2
        `, [id, tenantId]);

        const po = poRes.rows[0];
        po.items = itemsRes.rows;
        po.activities = [];
        try {
            const poRef = String(po.reference_no || '').trim();
            const [logRes, retAdjRes] = await Promise.all([
                pool.query(
                    `SELECT a.id, a.action, a.details, a.created_at,
                            COALESCE(u.name, u.username, 'Staff') AS user_name
                     FROM activity_logs a
                     LEFT JOIN users u ON a.user_id = u.id
                     WHERE COALESCE(a.tenant_id, 1) = $1
                       AND a.action IN ('CREATE_PO', 'EDIT_PO', 'PO_STATUS', 'PO_PAYMENT', 'SUPPLIER_PAYMENT_RECORDED', 'PURCHASE_RETURN', 'DELETE_PO', 'RECEIVE_PO')
                       AND (
                         COALESCE(a.details->>'po_id', '') = $2
                         OR COALESCE(a.details->>'purchase_order_id', '') = $2
                         OR ($3 <> '' AND LOWER(COALESCE(a.details->>'reference_no', '')) = LOWER($3))
                         OR ($3 <> '' AND a.action = 'PURCHASE_RETURN' AND LOWER(COALESCE(a.details->>'reason', '')) LIKE '%' || LOWER($3) || '%')
                       )
                     ORDER BY a.created_at DESC
                     LIMIT 50`,
                    [tenantId, String(po.id), poRef]
                ),
                poRef ? pool.query(
                    `SELECT sa.id, sa.product_barcode, sa.quantity_adjusted, sa.reason, sa.created_at,
                            COALESCE(p.name, sa.product_barcode) AS product_name,
                            COALESCE(u.name, u.username, 'Staff') AS user_name
                     FROM stock_adjustments sa
                     LEFT JOIN products p ON p.barcode = sa.product_barcode AND COALESCE(p.tenant_id, 1) = $1
                     LEFT JOIN users u ON sa.approver_id = u.id
                     WHERE COALESCE(sa.tenant_id, 1) = $1
                       AND sa.adjustment_type = 'Purchase Return'
                       AND LOWER(COALESCE(sa.reason, '')) LIKE '%' || LOWER($2) || '%'
                     ORDER BY sa.created_at DESC
                     LIMIT 30`,
                    [tenantId, poRef]
                ).catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] })
            ]);
            const events = [];
            for (const ev of logRes.rows) {
                const d = (ev.details && typeof ev.details === 'object') ? ev.details : {};
                const act = String(ev.action || '');
                let label = act.replace(/_/g, ' ');
                let tone = 'info';
                let summary = '';
                if (act === 'CREATE_PO') {
                    label = 'Created'; tone = 'neutral';
                    summary = [d.purchase_status, d.total != null ? `GH₵ ${Number(d.total).toFixed(2)}` : ''].filter(Boolean).join(' · ') || 'Purchase order created';
                } else if (act === 'EDIT_PO') {
                    label = 'Edited'; tone = 'warning';
                    summary = [d.purchase_status, d.total != null ? `GH₵ ${Number(d.total).toFixed(2)}` : '', d.note].filter(Boolean).join(' · ') || 'Purchase order updated';
                } else if (act === 'PO_STATUS') {
                    label = 'Status'; tone = 'info';
                    const st = d.changes && d.changes.status;
                    summary = st ? `${st.from || '—'} → ${st.to || '—'}` : 'Status updated';
                } else if (act === 'PO_PAYMENT' || act === 'SUPPLIER_PAYMENT_RECORDED') {
                    label = 'Payment'; tone = 'success';
                    summary = [d.amount != null ? `GH₵ ${Number(d.amount).toFixed(2)}` : '', d.payment_method, d.note].filter(Boolean).join(' · ') || 'Payment recorded';
                } else if (act === 'PURCHASE_RETURN') {
                    label = 'Return'; tone = 'purple';
                    summary = [d.product, d.change, d.total != null ? `GH₵ ${Number(d.total).toFixed(2)}` : '', d.reason].filter(Boolean).join(' · ') || 'Purchase returned';
                } else if (act === 'RECEIVE_PO') {
                    label = 'Received'; tone = 'success';
                    summary = 'Goods received into stock';
                } else if (act === 'DELETE_PO') {
                    label = 'Deleted'; tone = 'danger';
                    summary = 'Purchase order deleted';
                }
                events.push({ id: 'log-' + ev.id, action: act, label, tone, by: ev.user_name || 'Staff', at: ev.created_at, summary });
            }
            for (const adj of retAdjRes.rows) {
                const dup = events.some(x => x.action === 'PURCHASE_RETURN' && Math.abs(new Date(x.at) - new Date(adj.created_at)) < 15000);
                if (!dup) {
                    events.push({
                        id: 'adj-' + adj.id, action: 'PURCHASE_RETURN', label: 'Return', tone: 'purple',
                        by: adj.user_name || 'Staff', at: adj.created_at,
                        summary: `${adj.product_name} (${Number(adj.quantity_adjusted || 0)}) · ${String(adj.reason || '')}`
                    });
                }
            }
            events.sort((a, b) => new Date(b.at) - new Date(a.at));
            po.activities = events;
        } catch (actErr) {
            console.warn('GET /api/purchase-orders/:id activity lookup skipped:', actErr.message);
        }

        res.json(po);
    } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

app.post('/api/purchase-orders', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('purchases', 'create'), async (req, res) => {
    const {
        supplierId,
        branchId: requestedBranchId = null,
        items,
        referenceNo = '',
        purchaseDate = null,
        purchaseStatus = 'Pending',
        payTermNumber = null,
        payTermType = '',
        paymentStatus = '',
        paymentMethod = 'Cash',
        paidAmount = 0,
        paidOn = null,
        paymentNote = '',
        discountType = 'none',
        discountAmount = 0,
        taxId = null,
        taxName = '',
        taxRate = 0,
        taxAmount = 0,
        shippingDetails = '',
        shippingCost = 0,
        notes = '',
        document = null
    } = req.body;
    const tenantId = req.user.tenant_id || 1;
    if (!supplierId || !Array.isArray(items) || !items.length) {
        return res.status(400).json({ message: 'Supplier and items are required' });
    }

    // Validate optional attached document (max 5MB, allowed extensions)
    let docName = null;
    let docMime = null;
    let docData = null;
    if (document && document.name && document.data) {
        const allowedExt = /\.(pdf|csv|zip|doc|docx|jpeg|jpg|png)$/i;
        const cleanName = String(document.name).trim().slice(0, 200);
        if (!allowedExt.test(cleanName)) {
            return res.status(400).json({ message: 'Unsupported file type. Allowed: .pdf, .csv, .zip, .doc, .docx, .jpeg, .jpg, .png' });
        }
        const rawData = String(document.data);
        const commaIdx = rawData.indexOf(',');
        const b64 = commaIdx >= 0 ? rawData.slice(commaIdx + 1) : rawData;
        const approxBytes = Math.floor((b64.length * 3) / 4);
        if (approxBytes > 5 * 1024 * 1024) {
            return res.status(400).json({ message: 'Attached document exceeds the 5MB maximum file size' });
        }
        docName = cleanName;
        docMime = String(document.mime || '').slice(0, 120);
        docData = rawData;
    }

    const userRole = String(req.user.role || '').toLowerCase();
    const isCrossBranch = ['super_admin', 'admin', 'ceo'].includes(userRole);
    let branchId = req.user.store_id || null;
    let branchName = req.user.store_location || DEFAULT_BRANCH_NAME;

    if (requestedBranchId && (isCrossBranch || !branchId || Number(requestedBranchId) === Number(branchId))) {
        try {
            const bRes = await pool.query(
                'SELECT id, name FROM branches WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL',
                [Number(requestedBranchId), tenantId]
            );
            if (bRes.rows.length > 0) {
                branchId = bRes.rows[0].id;
                branchName = bRes.rows[0].name;
            }
        } catch (e) { console.error('Requested branch lookup error in PO creation:', e); }
    }

    if (!branchId) {
        if (req.user.store_location) {
            try {
                const bRes = await pool.query('SELECT id, name FROM branches WHERE name = $1 OR location = $1', [req.user.store_location]);
                if (bRes.rows.length > 0) { branchId = bRes.rows[0].id; branchName = bRes.rows[0].name; }
            } catch (e) { console.error('Branch lookup error in PO creation:', e); }
        }
        if (!branchId) branchId = await mainBranchId(pool, tenantId);
    }

    const ddlPool = adminPool || pool;
    try {
        await ddlPool.query(`
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS reference_no VARCHAR(80);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS purchase_date DATE;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30) DEFAULT 'Unpaid';
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(40);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS discount_type VARCHAR(20) DEFAULT 'none';
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS discount_input NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS tax_id VARCHAR(64);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS tax_name VARCHAR(80);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(6,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS shipping_details TEXT;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS shipping_cost NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS pay_term_number INTEGER;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS pay_term_type VARCHAR(20);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS paid_on TIMESTAMP;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_note TEXT;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS document_name VARCHAR(255);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS document_mime VARCHAR(120);
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS document_data TEXT;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS notes TEXT;
            ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS created_by INTEGER;
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS unit_cost_before_discount NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS discount_percent NUMERIC(6,2) DEFAULT 0;
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS profit_margin NUMERIC(8,2) DEFAULT 0;
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS selling_price NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS line_total NUMERIC(12,2) DEFAULT 0;
        `);
    } catch (ddlErr) {
        console.warn('PO DDL check warning (non-fatal if columns exist):', ddlErr.message);
    }
    if (!global.__okwPoWidened) {
        global.__okwPoWidened = true;
        for (const stmt of [
            'ALTER TABLE purchase_order_items ALTER COLUMN profit_margin TYPE NUMERIC(14,2)',
            'ALTER TABLE purchase_order_items ALTER COLUMN unit_cost TYPE NUMERIC(14,2)',
            'ALTER TABLE purchase_orders ALTER COLUMN total_amount TYPE NUMERIC(14,2)'
        ]) {
            await ddlPool.query(stmt).catch((e) => console.warn('PO column widen notice:', e.message));
        }
    }

    let committed = false, poId = null, poRef = null;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const supCheck = await client.query('SELECT id, name FROM suppliers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [supplierId, tenantId]);
        if (!supCheck.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Supplier not found' });
        }
        const supplierName = supCheck.rows[0].name;

        const normalizedItems = items.map((item) => {
            const qty = Math.max(0, Number(item.qty || 0));
            const costBeforeDisc = Math.max(0, Number(item.unitCostBeforeDiscount ?? item.cost ?? 0));
            const discPct = Math.min(100, Math.max(0, Number(item.discountPercent || 0)));
            const unitCost = Number((costBeforeDisc * (1 - discPct / 100)).toFixed(2));
            const lineTotal = Number((qty * unitCost).toFixed(2));
            const sellingPrice = Math.max(0, Number(item.sellingPrice || 0));
            const rawMargin = item.profitMargin != null && item.profitMargin !== ''
                ? Number(item.profitMargin)
                : (unitCost > 0 && sellingPrice > 0 ? (((sellingPrice - unitCost) / unitCost) * 100) : 0);
            // A tiny cost against a normal selling price gives margins like 2,000,000% - keep it storable
            // instead of failing the whole purchase with "numeric field overflow".
            const profitMargin = Number.isFinite(rawMargin) ? Number(Math.max(-999999.99, Math.min(999999.99, rawMargin)).toFixed(2)) : 0;
            return {
                barcode: item.barcode || '',
                name: item.name || item.barcode || 'Item',
                qty,
                costBeforeDisc,
                discPct,
                unitCost,
                lineTotal,
                profitMargin,
                sellingPrice
            };
        }).filter(it => it.qty > 0);

        if (!normalizedItems.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'At least one item with quantity greater than 0 is required' });
        }

        const subtotal = Number(normalizedItems.reduce((sum, it) => sum + it.lineTotal, 0).toFixed(2));
        const safeDiscountType = ['none', 'fixed', 'percentage'].includes(String(discountType).toLowerCase())
            ? String(discountType).toLowerCase()
            : (Number(discountAmount || 0) > 0 ? 'fixed' : 'none');
        const safeDiscountInput = Math.max(0, Number(discountAmount || 0));
        let safeDiscount = 0;
        if (safeDiscountType === 'percentage') {
            safeDiscount = Number((subtotal * (Math.min(100, safeDiscountInput) / 100)).toFixed(2));
        } else if (safeDiscountType === 'fixed') {
            safeDiscount = Number(Math.min(subtotal, safeDiscountInput).toFixed(2));
        }

        const afterDiscount = Math.max(0, subtotal - safeDiscount);
        const safeTaxRate = Math.max(0, Number(taxRate || 0));
        const safeTax = safeTaxRate > 0
            ? Number((afterDiscount * (safeTaxRate / 100)).toFixed(2))
            : Number(Math.max(0, Number(taxAmount || 0)).toFixed(2));
        const safeShipping = Number(Math.max(0, Number(shippingCost || 0)).toFixed(2));
        const netTotal = Number(Math.max(0, afterDiscount + safeTax + safeShipping).toFixed(2));

        const safeStatus = ['Pending', 'Ordered', 'Received'].includes(String(purchaseStatus)) ? String(purchaseStatus) : 'Pending';
        let safePaid = Number(Math.max(0, Number(paidAmount || 0)).toFixed(2));
        let safePayStatus = ['Paid', 'Partial', 'Unpaid'].includes(String(paymentStatus)) ? String(paymentStatus) : '';
        if (!safePayStatus) {
            if (safePaid >= netTotal && netTotal > 0) safePayStatus = 'Paid';
            else if (safePaid > 0) safePayStatus = 'Partial';
            else safePayStatus = 'Unpaid';
        } else {
            if (safePayStatus === 'Paid' && safePaid <= 0) safePaid = netTotal;
            if (safePayStatus === 'Unpaid') safePaid = 0;
            if (safePaid >= netTotal && netTotal > 0) safePayStatus = 'Paid';
            else if (safePaid > 0 && safePaid < netTotal) safePayStatus = 'Partial';
        }

        const safePayTermNum = payTermNumber !== null && payTermNumber !== '' && Number(payTermNumber) > 0 ? Math.floor(Number(payTermNumber)) : null;
        const safePayTermType = ['Days', 'Months'].includes(String(payTermType)) ? String(payTermType) : null;
        const safePaidOn = paidOn ? new Date(paidOn) : (safePaid > 0 ? new Date() : null);
        const validPaidOn = safePaidOn && !Number.isNaN(safePaidOn.getTime()) ? safePaidOn.toISOString() : null;

        const refNo = String(referenceNo || '').trim() || ('PO-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomInt(1000, 9999));

        const poRes = await client.query(
            `INSERT INTO purchase_orders
                (supplier_id, total_amount, status, branch_id, tenant_id, reference_no, purchase_date,
                 payment_status, payment_method, paid_amount, paid_on, payment_note,
                 discount_type, discount_input, discount_amount,
                 tax_id, tax_name, tax_rate, tax_amount,
                 shipping_details, shipping_cost,
                 pay_term_number, pay_term_type,
                 document_name, document_mime, document_data,
                 notes, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::date, CURRENT_DATE),
                     $8,$9,$10,$11::timestamp,$12,
                     $13,$14,$15,
                     $16,$17,$18,$19,
                     $20,$21,
                     $22,$23,
                     $24,$25,$26,
                     $27,$28)
             RETURNING id, reference_no`,
            [
                supplierId, netTotal, safeStatus, branchId, tenantId, refNo, purchaseDate || null,
                safePayStatus, String(paymentMethod || 'Cash'), safePaid, validPaidOn, String(paymentNote || ''),
                safeDiscountType, safeDiscountInput, safeDiscount,
                taxId ? String(taxId) : null, String(taxName || ''), safeTaxRate, safeTax,
                String(shippingDetails || ''), safeShipping,
                safePayTermNum, safePayTermType,
                docName, docMime, docData,
                String(notes || ''), req.user.id || null
            ]
        );
        poId = poRes.rows[0].id;
        poRef = poRes.rows[0].reference_no;

        for (const item of normalizedItems) {
            await client.query(
                `INSERT INTO purchase_order_items
                    (po_id, product_barcode, quantity, unit_cost, unit_cost_before_discount, discount_percent, profit_margin, selling_price, line_total, tenant_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                [poId, item.barcode, item.qty, item.unitCost, item.costBeforeDisc, item.discPct, item.profitMargin, item.sellingPrice, item.lineTotal, tenantId]
            );
            if (safeStatus === 'Received' && item.qty > 0 && item.barcode) {
                await client.query(
                    `UPDATE products
                     SET stock = COALESCE(stock, 0) + $1,
                         cost_price = CASE WHEN $2::numeric > 0 THEN $2::numeric ELSE cost_price END,
                         price = CASE WHEN $3::numeric > 0 THEN $3::numeric ELSE price END,
                         stock_levels = jsonb_set(COALESCE(stock_levels, '{}'::jsonb), ARRAY[$4::text], to_jsonb(COALESCE((stock_levels->>$4::text)::numeric, 0) + $1))
                     WHERE barcode = $5 AND COALESCE(tenant_id, 1) = $6`,
                    [item.qty, item.unitCost, item.sellingPrice, branchName, item.barcode, tenantId]
                );
            }
        }
        await client.query('COMMIT');
        committed = true;
        await logActivity(req, 'CREATE_PO', {
            po_id: poId,
            reference_no: refNo,
            supplier_id: supplierId,
            supplier_name: supplierName,
            branch_id: branchId,
            branch_name: branchName,
            purchase_status: safeStatus,
            pay_term: safePayTermNum ? `${safePayTermNum} ${safePayTermType || 'Days'}` : '',
            payment_status: safePayStatus,
            payment_method: paymentMethod,
            subtotal,
            discount_type: safeDiscountType,
            discount_amount: safeDiscount,
            tax_name: taxName,
            tax_rate: safeTaxRate,
            tax_amount: safeTax,
            shipping_cost: safeShipping,
            total: netTotal,
            paid_amount: safePaid,
            document_name: docName || '',
            item_count: normalizedItems.length,
            items: normalizedItems.map(it => ({
                barcode: it.barcode,
                name: it.name,
                qty: it.qty,
                price: it.unitCost,
                selling_price: it.sellingPrice,
                line_total: it.lineTotal
            }))
        }).catch((e) => console.error('CREATE_PO activity log failed (purchase was saved):', e.message));
        res.json({ success: true, id: poId, reference_no: refNo, total: netTotal, status: safeStatus, payment_status: safePayStatus });
    } catch (err) {
        if (committed) {
            // The purchase is saved; only something after the save failed.
            console.error('POST /api/purchase-orders after-save error:', err);
            return res.json({ success: true, id: poId, reference_no: poRef });
        }
        await client.query('ROLLBACK').catch(() => { });
        console.error('POST /api/purchase-orders error:', err);
        const why = err && err.code === '22003' ? 'A number on this purchase is too large (check the costs, quantities and selling prices).'
            : err && err.code === '23503' ? 'A product or supplier on this purchase no longer exists. Refresh the page and try again.'
            : err && err.code === '22P02' ? 'One of the numbers or dates on this purchase is not valid.'
            : (err && err.message ? String(err.message).slice(0, 200) : '');
        res.status(500).json({ message: 'Error creating purchase' + (why ? ': ' + why : '') });
    } finally { client.release(); }
});

// ---------------------------------------------------------------------------
// Purchase list actions: edit, delete, payments, status
// ---------------------------------------------------------------------------
const PO_EDITABLE_STATUSES = ['pending', 'ordered'];

app.put('/api/purchase-orders/:id', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('purchases', 'edit'), async (req, res) => {
    const poIdParam = parseInt(req.params.id, 10);
    const tenantId = req.user.tenant_id || 1;
    const b = req.body || {};
    if (!Number.isInteger(poIdParam)) return res.status(400).json({ message: 'Invalid purchase id' });
    if (!b.supplierId || !Array.isArray(b.items) || !b.items.length) {
        return res.status(400).json({ message: 'Supplier and items are required' });
    }
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const cur = await client.query(
            `SELECT po.*, s.name AS supplier_name FROM purchase_orders po
             LEFT JOIN suppliers s ON po.supplier_id = s.id AND COALESCE(s.tenant_id, 1) = $2
             WHERE po.id = $1 AND COALESCE(po.tenant_id, 1) = $2 FOR UPDATE OF po`,
            [poIdParam, tenantId]
        );
        if (!cur.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Purchase not found' }); }
        const before = cur.rows[0];
        const beforeItems = (await client.query('SELECT product_barcode, quantity, unit_cost, selling_price FROM purchase_order_items WHERE po_id = $1 AND COALESCE(tenant_id, 1) = $2', [poIdParam, tenantId])).rows;
        const isReceived = poGoodsIn(before.status);
        const sentBack = new Map((await client.query(
            `SELECT product_barcode, SUM(ABS(quantity_adjusted)) AS q FROM stock_adjustments
             WHERE COALESCE(tenant_id, 1) = $1 AND adjustment_type = 'Purchase Return'
               AND (LOWER(COALESCE(reference_no, '')) = LOWER($2) OR (COALESCE(reference_no, '') = '' AND POSITION('return of ' || LOWER($2) || ' ' IN LOWER(COALESCE(reason, '')) || ' ') > 0))
             GROUP BY product_barcode`, [tenantId, before.reference_no || `PO-${before.id}`])).rows.map((x) => [x.product_barcode, Number(x.q)]));
        const sup = await client.query('SELECT id FROM suppliers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [b.supplierId, tenantId]);
        if (!sup.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Supplier not found' }); }

        const items = b.items.map((item) => {
            const qty = Math.max(0, Number(item.qty || 0));
            const costBefore = Math.max(0, Number(item.unitCostBeforeDiscount ?? item.cost ?? 0));
            const discPct = Math.min(100, Math.max(0, Number(item.discountPercent || 0)));
            const unitCost = Number((costBefore * (1 - discPct / 100)).toFixed(2));
            const sellingPrice = Math.max(0, Number(item.sellingPrice || 0));
            const rawMargin = item.profitMargin != null && item.profitMargin !== ''
                ? Number(item.profitMargin)
                : (unitCost > 0 && sellingPrice > 0 ? (((sellingPrice - unitCost) / unitCost) * 100) : 0);
            const profitMargin = Number.isFinite(rawMargin) ? Number(Math.max(-999999.99, Math.min(999999.99, rawMargin)).toFixed(2)) : 0;
            return { barcode: item.barcode || '', qty, costBefore, discPct, unitCost, lineTotal: Number((qty * unitCost).toFixed(2)), sellingPrice, profitMargin };
        }).filter((it) => it.qty > 0 && it.barcode);
        if (!items.length) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'At least one item with quantity greater than 0 is required' }); }

        const subtotal = Number(items.reduce((t, it) => t + it.lineTotal, 0).toFixed(2));
        const dType = ['none', 'fixed', 'percentage'].includes(String(b.discountType).toLowerCase()) ? String(b.discountType).toLowerCase() : 'none';
        const dInput = Math.max(0, Number(b.discountAmount || 0));
        const discount = dType === 'percentage' ? Number((subtotal * (Math.min(100, dInput) / 100)).toFixed(2))
            : dType === 'fixed' ? Number(Math.min(subtotal, dInput).toFixed(2)) : 0;
        const afterDiscount = Math.max(0, subtotal - discount);
        const taxRate = Math.max(0, Number(b.taxRate || 0));
        const tax = taxRate > 0 ? Number((afterDiscount * taxRate / 100).toFixed(2)) : Number(Math.max(0, Number(b.taxAmount || 0)).toFixed(2));
        const shipping = Number(Math.max(0, Number(b.shippingCost || 0)).toFixed(2));
        const total = Number(Math.max(0, afterDiscount + tax + shipping).toFixed(2));
        const status = isReceived ? before.status : (['Pending', 'Ordered'].includes(String(b.purchaseStatus)) ? String(b.purchaseStatus) : 'Pending');
        const paid = Number(before.paid_amount || 0);
        const payStatus = paid >= total && total > 0 ? 'Paid' : (paid > 0 ? 'Partial' : 'Unpaid');
        const termNum = b.payTermNumber !== null && b.payTermNumber !== '' && Number(b.payTermNumber) > 0 ? Math.floor(Number(b.payTermNumber)) : null;
        const termType = ['Days', 'Months'].includes(String(b.payTermType)) ? String(b.payTermType) : null;

        // A received purchase has already added stock: correct stock by the difference between the old and new quantities.
        const stockChanges = [];
        if (isReceived) {
            const oldQty = new Map(); const oldCost = new Map(); const oldSell = new Map();
            beforeItems.forEach((r) => {
                oldQty.set(r.product_barcode, Number(((oldQty.get(r.product_barcode) || 0) + Number(r.quantity || 0)).toFixed(3)));
                oldCost.set(r.product_barcode, Number(r.unit_cost || 0));
                oldSell.set(r.product_barcode, Number(r.selling_price || 0));
            });
            const newQty = new Map();
            items.forEach((it) => newQty.set(it.barcode, Number(((newQty.get(it.barcode) || 0) + it.qty).toFixed(3))));
            for (const [bc, back] of sentBack) {
                if (oldQty.has(bc) && (newQty.get(bc) || 0) < back - 0.0005) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ message: `${back} of ${bc} already went back to the supplier, so this purchase cannot list fewer than that.` });
                }
            }
            if (sentBack.size && String(b.referenceNo || '').trim() && String(b.referenceNo).trim() !== before.reference_no) {
                await client.query('ROLLBACK');
                return res.status(409).json({ message: 'Goods were already sent back under this reference number, so it cannot be changed.' });
            }
            const brRow = before.branch_id ? await client.query('SELECT name FROM branches WHERE id = $1', [before.branch_id]) : { rows: [] };
            const branchName = (brRow.rows[0] && brRow.rows[0].name) || DEFAULT_BRANCH_NAME;
            for (const bc of new Set([...oldQty.keys(), ...newQty.keys()])) {
                const delta = Number(((newQty.get(bc) || 0) - (oldQty.get(bc) || 0)).toFixed(3));
                const ni = items.find((i) => i.barcode === bc);
                const costChanged = !!ni && ni.unitCost > 0 && Math.abs(ni.unitCost - (oldCost.get(bc) || 0)) > 0.0049;
                const sellChanged = !!ni && ni.sellingPrice > 0 && Math.abs(ni.sellingPrice - (oldSell.get(bc) || 0)) > 0.0049;
                if (delta === 0 && !costChanged && !sellChanged) continue;
                const pr = await client.query('SELECT id, name, stock, stock_levels FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE', [bc, tenantId]);
                if (!pr.rows.length) {
                    if (delta !== 0) { await client.query('ROLLBACK'); return res.status(409).json({ message: `Product ${bc} no longer exists, so its stock cannot be corrected.` }); }
                    continue;
                }
                const prod = pr.rows[0];
                const levels = (prod.stock_levels && typeof prod.stock_levels === 'object') ? prod.stock_levels : {};
                const prevBranch = Object.prototype.hasOwnProperty.call(levels, branchName) ? Number(levels[branchName] || 0) : Number(prod.stock || 0);
                if (delta < 0 && prevBranch + delta < -0.0005) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ message: `Cannot reduce "${prod.name}" by ${Math.abs(delta)}: only ${prevBranch} in stock at ${branchName} (the rest has already been sold or moved).` });
                }
                const newBranch = Number((prevBranch + delta).toFixed(3));
                const newTotal = Number((Number(prod.stock || 0) + delta).toFixed(3));
                await client.query(
                    `UPDATE products SET stock = $1::numeric,
                         stock_levels = jsonb_set(COALESCE(stock_levels, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::numeric)),
                         cost_price = CASE WHEN $4::boolean THEN $5::numeric ELSE cost_price END,
                         price = CASE WHEN $6::boolean THEN $7::numeric ELSE price END
                     WHERE id = $8 AND COALESCE(tenant_id, 1) = $9`,
                    [newTotal, branchName, newBranch, costChanged, ni ? ni.unitCost : 0, sellChanged, ni ? ni.sellingPrice : 0, prod.id, tenantId]
                );
                if (delta !== 0) {
                    // Batches and the stock audit trail are best-effort: a problem here must not undo the correction itself.
                    await client.query('SAVEPOINT po_edit_extras');
                    try {
                        let remaining = Math.round(Math.abs(delta));
                        if (remaining > 0 && before.branch_id) {
                            if (delta > 0) {
                                await client.query(
                                    `UPDATE product_batches SET quantity = quantity + $1::numeric, quantity_available = quantity_available + $1::numeric, quantity_received = quantity_received + $1::numeric
                                     WHERE id = (SELECT id FROM product_batches WHERE product_barcode = $2 AND branch_id = $3 AND COALESCE(tenant_id, 1) = $4 AND status = 'Active' ORDER BY created_at DESC, id DESC LIMIT 1)`,
                                    [remaining, bc, before.branch_id, tenantId]);
                            } else {
                                const bs = await client.query(
                                    `SELECT id, quantity_available FROM product_batches WHERE product_barcode = $1 AND branch_id = $2 AND COALESCE(tenant_id, 1) = $3 AND quantity_available > 0
                                     ORDER BY created_at DESC, id DESC FOR UPDATE`, [bc, before.branch_id, tenantId]);
                                for (const bt of bs.rows) {
                                    if (remaining <= 0) break;
                                    const take = Math.min(remaining, Number(bt.quantity_available));
                                    await client.query('UPDATE product_batches SET quantity = GREATEST(0, quantity - $1::numeric), quantity_available = quantity_available - $1::numeric WHERE id = $2', [take, bt.id]);
                                    remaining -= take;
                                }
                            }
                        }
                        await client.query(
                            `INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_id, reference_type, user_id, branch_id, tenant_id, notes)
                             VALUES ('Stock Adjustment', $1, ROUND($2::numeric), ROUND($3::numeric), $4, 'Purchase Order Edit', $5, $6, $7, $8)`,
                            [bc, prevBranch, newBranch, poIdParam, req.user.id || null, before.branch_id || null, tenantId, `Purchase ${before.reference_no || poIdParam} edited: quantity ${oldQty.get(bc) || 0} -> ${newQty.get(bc) || 0}`]);
                        await client.query('RELEASE SAVEPOINT po_edit_extras');
                    } catch (extraErr) {
                        console.warn('PO edit: batch/audit-trail update skipped:', extraErr.message);
                        await client.query('ROLLBACK TO SAVEPOINT po_edit_extras');
                    }
                }
                stockChanges.push({ barcode: bc, name: prod.name, branch: branchName, old_qty: prevBranch, new_qty: newBranch, variance: delta, purchase_qty_before: oldQty.get(bc) || 0, purchase_qty_after: newQty.get(bc) || 0, cost_updated: costChanged, price_updated: sellChanged });
            }
        }

        await client.query(
            `UPDATE purchase_orders SET
                supplier_id = $1, total_amount = $2, status = $3,
                reference_no = COALESCE(NULLIF($4, ''), reference_no),
                purchase_date = COALESCE($5::date, purchase_date),
                payment_status = $6,
                discount_type = $7, discount_input = $8, discount_amount = $9,
                tax_id = $10, tax_name = $11, tax_rate = $12, tax_amount = $13,
                shipping_details = $14, shipping_cost = $15,
                pay_term_number = $16, pay_term_type = $17,
                notes = $18
             WHERE id = $19 AND COALESCE(tenant_id, 1) = $20`,
            [b.supplierId, total, status, String(b.referenceNo || '').trim(), b.purchaseDate || null, payStatus,
             dType, dInput, discount, b.taxId ? String(b.taxId) : null, String(b.taxName || ''), taxRate, tax,
             String(b.shippingDetails || ''), shipping, termNum, termType, String(b.notes || ''), poIdParam, tenantId]
        );
        await client.query('DELETE FROM purchase_order_items WHERE po_id = $1 AND COALESCE(tenant_id, 1) = $2', [poIdParam, tenantId]);
        for (const it of items) {
            await client.query(
                `INSERT INTO purchase_order_items
                    (po_id, product_barcode, quantity, unit_cost, unit_cost_before_discount, discount_percent, profit_margin, selling_price, line_total, tenant_id)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [poIdParam, it.barcode, it.qty, it.unitCost, it.costBefore, it.discPct, it.profitMargin, it.sellingPrice, it.lineTotal, tenantId]
            );
        }
        const supAfter = await client.query('SELECT name FROM suppliers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [b.supplierId, tenantId]);
        await client.query('COMMIT');
        const changes = {};
        const diff = (k, from, to) => { if (String(from ?? '') !== String(to ?? '')) changes[k] = { from: from ?? '', to: to ?? '' }; };
        diff('supplier', before.supplier_name, supAfter.rows[0] && supAfter.rows[0].name);
        diff('status', before.status, status);
        diff('reference_no', before.reference_no, String(b.referenceNo || '').trim() || before.reference_no);
        diff('purchase_date', before.purchase_date ? new Date(before.purchase_date).toISOString().slice(0, 10) : '', b.purchaseDate || (before.purchase_date ? new Date(before.purchase_date).toISOString().slice(0, 10) : ''));
        diff('total', Number(before.total_amount || 0).toFixed(2), total.toFixed(2));
        diff('discount', Number(before.discount_amount || 0).toFixed(2), discount.toFixed(2));
        diff('tax', Number(before.tax_amount || 0).toFixed(2), tax.toFixed(2));
        diff('shipping', Number(before.shipping_cost || 0).toFixed(2), shipping.toFixed(2));
        diff('payment_status', before.payment_status, payStatus);
        diff('notes', before.notes, String(b.notes || ''));
        await logActivity(req, 'EDIT_PO', {
            po_id: poIdParam,
            reference_no: String(b.referenceNo || '').trim() || before.reference_no,
            supplier_name: supAfter.rows[0] ? supAfter.rows[0].name : before.supplier_name,
            purchase_status: status,
            payment_status: payStatus,
            subtotal, discount_amount: discount, tax_amount: tax, shipping_cost: shipping,
            total,
            paid_amount: paid,
            item_count: items.length,
            changes,
            stock_adjusted: stockChanges.length > 0,
            stock_changes: stockChanges,
            items_before: beforeItems.map((r) => ({ barcode: r.product_barcode, qty: Number(r.quantity), price: Number(r.unit_cost) })),
            items: items.map((it) => ({ barcode: it.barcode, qty: it.qty, price: it.unitCost, selling_price: it.sellingPrice, line_total: it.lineTotal }))
        }).catch(() => {});
        res.json({ success: true, id: poIdParam, total, payment_status: payStatus, stock_changes: stockChanges });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('PUT /api/purchase-orders/:id error:', err);
        res.status(500).json({ message: 'Error updating purchase' + (err && err.code === '22003' ? ': a number is too large' : '') });
    } finally { client.release(); }
});

app.delete('/api/purchase-orders/:id', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('purchases', 'delete'), async (req, res) => {
    const poIdParam = parseInt(req.params.id, 10);
    const tenantId = req.user.tenant_id || 1;
    if (!Number.isInteger(poIdParam)) return res.status(400).json({ message: 'Invalid purchase id' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const cur = await client.query(
            `SELECT po.*, s.name AS supplier_name FROM purchase_orders po
             LEFT JOIN suppliers s ON po.supplier_id = s.id AND COALESCE(s.tenant_id, 1) = $2
             WHERE po.id = $1 AND COALESCE(po.tenant_id, 1) = $2 FOR UPDATE OF po`,
            [poIdParam, tenantId]
        );
        if (!cur.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Purchase not found' }); }
        const snapItems = (await client.query(
            `SELECT poi.product_barcode, poi.quantity, poi.unit_cost, poi.line_total, p.name
             FROM purchase_order_items poi LEFT JOIN products p ON poi.product_barcode = p.barcode AND COALESCE(p.tenant_id, 1) = $2
             WHERE poi.po_id = $1 AND COALESCE(poi.tenant_id, 1) = $2`, [poIdParam, tenantId])).rows;
        if (poGoodsIn(cur.rows[0].status)) {
            await client.query('ROLLBACK');
            return res.status(409).json({ message: 'Received purchases have already added stock and cannot be deleted. Record a Purchase Return instead.' });
        }
        await client.query('DELETE FROM supplier_payments WHERE purchase_order_id = $1 AND COALESCE(tenant_id, 1) = $2', [poIdParam, tenantId]);
        await client.query('DELETE FROM purchase_order_items WHERE po_id = $1 AND COALESCE(tenant_id, 1) = $2', [poIdParam, tenantId]);
        await client.query('DELETE FROM purchase_orders WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [poIdParam, tenantId]);
        await client.query('COMMIT');
        const dp = cur.rows[0];
        await logActivity(req, 'DELETE_PO', {
            po_id: poIdParam,
            reference_no: dp.reference_no,
            supplier_name: dp.supplier_name || '',
            purchase_status: dp.status,
            payment_status: dp.payment_status,
            total: Number(dp.total_amount || 0),
            paid_amount: Number(dp.paid_amount || 0),
            item_count: snapItems.length,
            items: snapItems.map((r) => ({ name: r.name || r.product_barcode, barcode: r.product_barcode, qty: Number(r.quantity), price: Number(r.unit_cost), line_total: Number(r.line_total || 0) }))
        }).catch(() => {});
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('DELETE /api/purchase-orders/:id error:', err);
        res.status(500).json({ message: 'Error deleting purchase' });
    } finally { client.release(); }
});

app.put('/api/purchase-orders/:id/status', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('purchases', 'edit'), async (req, res) => {
    const poIdParam = parseInt(req.params.id, 10);
    const tenantId = req.user.tenant_id || 1;
    const next = String((req.body && req.body.status) || '');
    if (!Number.isInteger(poIdParam)) return res.status(400).json({ message: 'Invalid purchase id' });
    if (next === 'Received') return res.status(400).json({ message: 'Use Receive Goods to mark a purchase as received (it adds the stock).' });
    if (!['Pending', 'Ordered'].includes(next)) return res.status(400).json({ message: 'Status must be Pending or Ordered' });
    try {
        const cur = await pool.query(
            `SELECT po.status, po.reference_no, po.total_amount, s.name AS supplier_name FROM purchase_orders po
             LEFT JOIN suppliers s ON po.supplier_id = s.id AND COALESCE(s.tenant_id, 1) = $2
             WHERE po.id = $1 AND COALESCE(po.tenant_id, 1) = $2`, [poIdParam, tenantId]);
        if (!cur.rows.length) return res.status(404).json({ message: 'Purchase not found' });
        if (poGoodsIn(cur.rows[0].status)) {
            return res.status(409).json({ message: 'A received purchase cannot change status.' });
        }
        await pool.query('UPDATE purchase_orders SET status = $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3', [next, poIdParam, tenantId]);
        await logActivity(req, 'PO_STATUS', { po_id: poIdParam, reference_no: cur.rows[0].reference_no, supplier_name: cur.rows[0].supplier_name || '', total: Number(cur.rows[0].total_amount || 0), changes: { status: { from: cur.rows[0].status, to: next } } }).catch(() => {});
        res.json({ success: true, status: next });
    } catch (err) {
        console.error('PUT /api/purchase-orders/:id/status error:', err);
        res.status(500).json({ message: 'Error updating status' });
    }
});

app.get('/api/purchase-orders/:id/payments', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const poIdParam = parseInt(req.params.id, 10);
    const tenantId = req.user.tenant_id || 1;
    if (!Number.isInteger(poIdParam)) return res.status(400).json({ message: 'Invalid purchase id' });
    try {
        const po = await pool.query(
            `SELECT id, status, reference_no, total_amount, paid_amount, payment_method, paid_on, created_at, payment_status
             FROM purchase_orders WHERE id = $1 AND COALESCE(tenant_id, 1) = $2`, [poIdParam, tenantId]);
        if (!po.rows.length) return res.status(404).json({ message: 'Purchase not found' });
        const rows = (await pool.query(
            `SELECT sp.id, sp.amount, sp.payment_method, sp.reference, sp.notes, sp.created_at,
                    COALESCE(u.name, u.username, '') AS paid_by_name
             FROM supplier_payments sp LEFT JOIN users u ON sp.paid_by = u.id
             WHERE sp.purchase_order_id = $1 AND COALESCE(sp.tenant_id, 1) = $2
             ORDER BY sp.created_at ASC, sp.id ASC`, [poIdParam, tenantId])).rows;
        const p = po.rows[0];
        const returned = await purchaseReturns(tenantId);
        const total = Number(p.total_amount || 0);
        const paid = Number(p.paid_amount || 0);
        const recorded = rows.reduce((t, r) => t + Number(r.amount || 0), 0);
        const initial = Number((paid - recorded).toFixed(2));
        const payments = rows.slice();
        if (initial > 0.009) {
            payments.unshift({ id: null, initial: true, amount: initial, payment_method: p.payment_method || '', reference: '', notes: 'Paid when the purchase was created', created_at: p.paid_on || p.created_at, paid_by_name: '' });
        }
        res.json({ po_id: p.id, reference_no: p.reference_no, total, paid, returned: purchaseReturned(p, returned), due: Number(Math.max(0, total - purchaseReturned(p, returned) - paid).toFixed(2)), payment_status: p.payment_status, payments });
    } catch (err) {
        console.error('GET purchase payments error:', err);
        res.status(500).json({ message: 'Error loading payments' });
    }
});

app.post('/api/purchase-orders/:id/payments', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('purchases', 'edit'), async (req, res) => {
    const poIdParam = parseInt(req.params.id, 10);
    const tenantId = req.user.tenant_id || 1;
    const amount = Number(Number((req.body && req.body.amount) || 0).toFixed(2));
    const method = String((req.body && req.body.paymentMethod) || 'Cash').slice(0, 40);
    const reference = String((req.body && req.body.reference) || '').slice(0, 120);
    const notes = String((req.body && req.body.notes) || '').slice(0, 500);
    const paidOnRaw = req.body && req.body.paidOn ? new Date(req.body.paidOn) : null;
    const paidOn = paidOnRaw && !Number.isNaN(paidOnRaw.getTime()) ? paidOnRaw.toISOString() : null;
    if (!Number.isInteger(poIdParam)) return res.status(400).json({ message: 'Invalid purchase id' });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ message: 'Enter a payment amount greater than 0' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const po = await client.query(
            `SELECT po.id, po.status, po.supplier_id, po.total_amount, po.paid_amount, po.payment_status, po.reference_no, s.name AS supplier_name
             FROM purchase_orders po LEFT JOIN suppliers s ON po.supplier_id = s.id AND COALESCE(s.tenant_id, 1) = $2
             WHERE po.id = $1 AND COALESCE(po.tenant_id, 1) = $2 FOR UPDATE OF po`,
            [poIdParam, tenantId]);
        if (!po.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Purchase not found' }); }
        const total = Number(po.rows[0].total_amount || 0);
        const paid = Number(po.rows[0].paid_amount || 0);
        const net = total - purchaseReturned(po.rows[0], await purchaseReturns(tenantId)); // goods sent back need no payment
        const due = Number(Math.max(0, net - paid).toFixed(2));
        if (due <= 0) { await client.query('ROLLBACK'); return res.status(409).json({ message: 'This purchase is already fully paid' }); }
        if (amount > due + 0.009) { await client.query('ROLLBACK'); return res.status(400).json({ message: `Payment is more than the amount due (${due.toFixed(2)})` }); }
        await client.query(
            `INSERT INTO supplier_payments (tenant_id, supplier_id, purchase_order_id, amount, payment_method, reference, notes, paid_by, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8, COALESCE($9::timestamptz, NOW()))`,
            [tenantId, po.rows[0].supplier_id, poIdParam, amount, method, reference, notes, req.user.id || null, paidOn]);
        const newPaid = Number((paid + amount).toFixed(2));
        const newStatus = newPaid >= net - 0.004 && total > 0 ? 'Paid' : 'Partial';
        await client.query(
            `UPDATE purchase_orders SET paid_amount = $1, payment_status = $2, payment_method = $3, paid_on = COALESCE($4::timestamp, NOW())
             WHERE id = $5 AND COALESCE(tenant_id, 1) = $6`,
            [newPaid, newStatus, method, paidOn, poIdParam, tenantId]);
        await client.query('COMMIT');
        await logActivity(req, 'PO_PAYMENT', {
            po_id: poIdParam,
            reference_no: po.rows[0].reference_no,
            supplier_name: po.rows[0].supplier_name || '',
            total,
            amount,
            payment_method: method,
            payment_reference: reference,
            note: notes,
            paid_amount: newPaid,
            balance_due: Number(Math.max(0, total - newPaid).toFixed(2)),
            changes: { payment_status: { from: po.rows[0].payment_status || 'Unpaid', to: newStatus } }
        }).catch(() => {});
        res.status(201).json({ success: true, paid: newPaid, due: Number(Math.max(0, total - newPaid).toFixed(2)), payment_status: newStatus });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('POST purchase payment error:', err);
        res.status(500).json({ message: 'Error recording payment' });
    } finally { client.release(); }
});

app.post('/api/purchase-orders/:id/receive', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('purchases', 'edit'), async (req, res) => {
    const { id } = req.params;
    const { receivedItems } = req.body; // Array of { product_barcode, batch_number, expiry_date }
    const tenantId = req.user.tenant_id || 1;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Get PO details including supplier name for batch generation.
        // FOR UPDATE + a status gate stops a double-click or concurrent receive from
        // crediting the same stock twice.
        const poRes = await client.query(`
            SELECT po.*, s.name as supplier_name, b.name as branch_name
            FROM purchase_orders po
            LEFT JOIN suppliers s ON po.supplier_id = s.id AND COALESCE(s.tenant_id, 1) = $2
            LEFT JOIN branches b ON po.branch_id = b.id
            WHERE po.id = $1 AND COALESCE(po.tenant_id, 1) = $2
            FOR UPDATE OF po
        `, [id, tenantId]);

        if (poRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'PO not found' });
        }
        const po = poRes.rows[0];
        if (poGoodsIn(po.status)) {
            await client.query('ROLLBACK');
            return res.status(409).json({ message: 'Purchase order has already been received' });
        }

        // Get PO items
        const itemsRes = await client.query('SELECT * FROM purchase_order_items WHERE po_id = $1 AND COALESCE(tenant_id, 1) = $2', [id, tenantId]);

        const today = new Date();
        const dateStr = today.toISOString().slice(2, 10).replace(/-/g, ''); // YYMMDD
        const supplierCode = (po.supplier_name || 'SUP').substring(0, 3).toUpperCase().replace(/\s/g, '');

        // Update stock and create batches for the PO's target Business Location
        const branchId = po.branch_id || req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
        const branchName = po.branch_name || req.user.store_location || DEFAULT_BRANCH_NAME;
        for (const item of itemsRes.rows) {
            // Fetch product details for conversion
            const prodRes = await client.query('SELECT name, conversion_rate, track_expiry FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2', [item.product_barcode, tenantId]);
            const product = prodRes.rows[0] || { name: 'ITEM', conversion_rate: 1 };

            // Determine quantity to receive (respect explicit 0 input!)
            let qtyToReceive = toQty(item.quantity);
            let finalBatchNum = null;
            let finalExpiry = null;

            if (receivedItems && Array.isArray(receivedItems)) {
                const provided = receivedItems.find(ri => ri.product_barcode === item.product_barcode);
                if (provided) {
                    if (provided.quantity_received !== undefined && provided.quantity_received !== null && String(provided.quantity_received).trim() !== '') {
                        qtyToReceive = Math.max(0, toQty(provided.quantity_received));
                    }
                    if (provided.batch_number) finalBatchNum = provided.batch_number;
                    if (provided.expiry_date) finalExpiry = new Date(provided.expiry_date);
                }
            }

            const totalUnits = qtyToReceive;
            if (totalUnits <= 0) continue;

            // 1. Update Product Stock, Cost & Selling Price for the PO's target branch
            const itemCost = Math.max(0, Number(item.unit_cost || 0));
            const itemSell = Math.max(0, Number(item.selling_price || 0));
            await client.query(`
                UPDATE products 
                SET stock = COALESCE(stock, 0) + $1,
                    cost_price = CASE WHEN $5::numeric > 0 THEN $5::numeric ELSE cost_price END,
                    price = CASE WHEN $6::numeric > 0 THEN $6::numeric ELSE price END,
                    stock_levels = jsonb_set(
                        COALESCE(stock_levels, '{}'::jsonb), 
                        ARRAY[$3::text], 
                        to_jsonb(COALESCE((stock_levels->>$3)::numeric, 0) + $1)
                    )
                WHERE barcode = $2 AND COALESCE(tenant_id, 1) = $4
            `, [totalUnits, item.product_barcode, branchName, tenantId, itemCost, itemSell]);

            // Auto-generate if missing
            const itemCode = product.name.substring(0, 3).toUpperCase().replace(/\s/g, '');
            const trackExpiry = product.track_expiry === true;
            if (trackExpiry && !finalExpiry) {
                finalExpiry = new Date();
                finalExpiry.setFullYear(finalExpiry.getFullYear() + 1);
            }
            const expStr = finalExpiry ? finalExpiry.toISOString().slice(2, 10).replace(/-/g, '') : 'LOT';
            if (!finalBatchNum) finalBatchNum = `${supplierCode}-${dateStr}-${itemCode}-${expStr}`;

            // Check for existing batch with same number
            const existingBatchRes = await client.query(
                'SELECT expiry_date FROM product_batches WHERE product_barcode = $1 AND batch_number = $2 AND branch_id = $3 AND COALESCE(tenant_id, 1) = $4',
                [item.product_barcode, finalBatchNum, branchId, tenantId]
            );

            if (existingBatchRes.rows.length > 0 && finalExpiry) {
                const existingExpiry = existingBatchRes.rows[0].expiry_date ? new Date(existingBatchRes.rows[0].expiry_date) : null;
                if (existingExpiry && existingExpiry.toISOString().slice(0, 10) !== finalExpiry.toISOString().slice(0, 10)) {
                    finalBatchNum = `${finalBatchNum}-${expStr}`;
                }
            }

            await client.query(`
                INSERT INTO product_batches (product_barcode, batch_number, quantity, quantity_available, quantity_received, expiry_date, branch_id, tenant_id, status) 
                VALUES ($1, $2, $3::numeric, $3::numeric, $3::numeric, $4, $5, $6, 'Active')
                ON CONFLICT (tenant_id, product_barcode, batch_number, branch_id) 
                DO UPDATE SET 
                    quantity = product_batches.quantity + $3::numeric,
                    quantity_available = product_batches.quantity_available + $3::numeric,
                    quantity_received = product_batches.quantity_received + $3::numeric
            `, [item.product_barcode, finalBatchNum, totalUnits, finalExpiry, branchId, tenantId]);

            // Log to inventory_audit_log
            await client.query(`
                INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_id, reference_type, user_id, branch_id, tenant_id)
                SELECT 'Stock In', $1::varchar, stock - $2, stock, $3, 'Purchase Order', $4, $5, $6 FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $6
            `, [item.product_barcode, totalUnits, id, req.user.id, branchId, tenantId]);
        }

        // Update PO status
        await client.query("UPDATE purchase_orders SET status = 'Received' WHERE id = $1", [id]);

        await client.query('COMMIT');
        await logActivity(req, 'RECEIVE_GOODS', {
            po_id: id,
            items_received: itemsRes.rows.length,
            items: itemsRes.rows.map(it => ({
                barcode: it.product_barcode,
                name: it.product_name || it.product_barcode,
                qty: Number(it.quantity || 0),
                price: Number(it.unit_cost || 0),
                line_total: Number((Number(it.quantity || 0) * Number(it.unit_cost || 0)).toFixed(2))
            }))
        });
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ message: 'Error receiving goods' });
    } finally { client.release(); }
});

// Get Goods Received History
app.get('/api/goods-received', authenticateToken, async (req, res) => {
    try {
        let query = `
            SELECT gr.*, p.name as product_name 
            FROM goods_received gr
            JOIN products p ON gr.product_barcode = p.barcode
        `;
        let params = [];
        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ' WHERE gr.branch_id = $1';
            params.push(req.user.store_id);
        }
        query += ' ORDER BY gr.received_at DESC LIMIT 100';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

// --- DISTRIBUTION ---
app.get('/api/transfers', authenticateToken, async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        let query = 'SELECT * FROM stock_transfers WHERE COALESCE(tenant_id, 1) = $1';
        let params = [tenantId];

        // Filter transfers relevant to the user's branch (either sending or receiving)
        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_location) {
            const userCanonicalLocation = await getBranchNameFromLocation(req.user.store_location, pool);
            query += ' AND (from_location = $2 OR to_location = $2)';
            params.push(userCanonicalLocation);
        }

        query += ' ORDER BY transfer_date DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error('GET /api/transfers Error:', err.message);
        res.status(500).json({ message: 'Server error: ' + err.message });
    }
});

app.post('/api/transfers', authenticateToken, requirePermission('stock', 'create'), async (req, res) => {
    const { from, to, items } = req.body;
    const tenantId = req.user.tenant_id || 1;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');


        // Get branch mapping to find correct stock_levels keys
        const branchesRes = await client.query('SELECT id, name, location FROM branches WHERE deleted_at IS NULL AND COALESCE(tenant_id, 1) = $1', [tenantId]);
        const branches = branchesRes.rows;

        // Map the 'from' location to the correct branch name
        let mappedFrom = from;
        const fromMatch = branches.find(b => b.name === from || b.location === from);
        if (fromMatch) mappedFrom = fromMatch.name;

        // Map the 'to' location to the canonical branch name as well
        let mappedTo = to;
        const toMatch = branches.find(b => b.name === to || b.location === to);
        if (toMatch) mappedTo = toMatch.name;


        if (mappedFrom === mappedTo) {
            throw new Error(`Invalid Transfer: Both the 'From' (${from}) and 'To' (${to}) locations map to the exact same physical branch (${mappedFrom}). You cannot transfer stock into the same store.`);
        }

        // Deduct Stock FIRST (validate and update)
        for (const item of items) {
            // Get current product stock data using product_id or barcode/name fallback
            const pid = item.product_id ? Number(item.product_id) : null;
            const bc = item.barcode ? String(item.barcode).trim() : null;
            const checkRes = await client.query(`
                SELECT stock, stock_levels, barcode, id FROM products
                WHERE tenant_id = $3 AND deleted_at IS NULL
                  AND (($1::int IS NOT NULL AND id = $1::int) OR ($2::varchar IS NOT NULL AND (barcode = $2::varchar OR LOWER(name) = LOWER($2::varchar))))
                ORDER BY (id = $1::int) DESC NULLS LAST
                LIMIT 1
                FOR UPDATE
            `, [pid, bc, req.user.tenant_id]);

            if (checkRes.rows.length === 0) {
                throw new Error(`Product ${item.barcode || item.name || item.product_id} not found`);
            }

            const product = checkRes.rows[0];

            // Determine location stock - check multiple possible keys
            let stockLevels = product.stock_levels || {};
            if (typeof stockLevels === 'string') {
                try {
                    stockLevels = JSON.parse(stockLevels);
                } catch (e) {
                    stockLevels = {};
                }
            }

            // FIX: Use a Set to ensure each possible key/alias is only processed ONCE to prevent doubling stock
            const possibleKeys = [...new Set([mappedFrom, from, fromMatch?.location, fromMatch?.name].filter(Boolean))];
            let consolidatedStock = 0;
            let primaryKey = mappedFrom;

            // Consolidate all alias keys into the primary key to prevent split stock
            for (const key of possibleKeys) {
                if (stockLevels[key] !== undefined && stockLevels[key] !== null) {
                    consolidatedStock += toQty(stockLevels[key]);
                    if (key !== primaryKey) delete stockLevels[key];
                }
            }
            stockLevels[primaryKey] = consolidatedStock;

            if (consolidatedStock < item.qty) {
                throw new Error(`Insufficient stock at ${from} for product ${item.barcode}. Available: ${consolidatedStock}, Requested: ${item.qty}`);
            }

            // Deduct from Total Stock and Source Location to keep values in sync
            // The items are "In Transit" and thus temporarily removed from available inventory

            await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [item.qty, product.id]);

            stockLevels[primaryKey] = consolidatedStock - item.qty;

            await client.query('UPDATE products SET stock_levels = $1 WHERE id = $2', [JSON.stringify(stockLevels), product.id]);

        }

        // Insert Transfer AFTER validating and deducting stock
        const {
            transferDate = null,
            referenceNo = '',
            status: reqStatus = 'In Transit',
            shippingCharges = 0,
            notes = ''
        } = req.body;
        const safeStatus = ['Pending', 'In Transit', 'Completed', 'Received'].includes(String(reqStatus)) ? String(reqStatus) : 'In Transit';
        const safeShipping = Number(Math.max(0, Number(shippingCharges || 0)).toFixed(2));
        const normalizedItems = items.map(it => {
            const qty = Math.max(0, Number(it.qty || 0));
            const unitPrice = Math.max(0, Number(it.unit_price ?? it.price ?? 0));
            return {
                ...it,
                qty,
                unit_price: unitPrice,
                subtotal: Number((qty * unitPrice).toFixed(2))
            };
        });
        const itemsTotal = normalizedItems.reduce((s, it) => s + it.subtotal, 0);
        const totalAmount = Number((itemsTotal + safeShipping).toFixed(2));
        const refNo = String(referenceNo || '').trim() || ('ST-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomInt(1000, 9999));
        const parsedDate = transferDate && !Number.isNaN(new Date(transferDate).getTime()) ? new Date(transferDate).toISOString() : null;

        // If created directly as Completed/Received, also credit the destination branch immediately
        if (safeStatus === 'Completed' || safeStatus === 'Received') {
            for (const item of normalizedItems) {
                const pid = item.product_id ? Number(item.product_id) : null;
                const bc = item.barcode ? String(item.barcode).trim() : null;
                await client.query(
                    `UPDATE products
                     SET stock = COALESCE(stock, 0) + $1,
                         stock_levels = jsonb_set(COALESCE(stock_levels, '{}'::jsonb), ARRAY[$2::text], to_jsonb(COALESCE((stock_levels->>$2::text)::numeric, 0) + $1))
                     WHERE tenant_id = $3 AND deleted_at IS NULL
                       AND (($4::int IS NOT NULL AND id = $4::int) OR ($5::varchar IS NOT NULL AND barcode = $5::varchar))`,
                    [item.qty, mappedTo, req.user.tenant_id || 1, pid, bc]
                );
            }
        }

        const trIns = await client.query(
            `INSERT INTO stock_transfers
                (from_location, to_location, from_branch_id, to_branch_id, items, status, branch_id, tenant_id, created_by, transfer_date, reference_no, shipping_charges, total_amount, notes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamp, CURRENT_TIMESTAMP), $11, $12, $13, $14)
             RETURNING id, reference_no`,
            [
                mappedFrom, mappedTo, fromMatch ? fromMatch.id : null, toMatch ? toMatch.id : null,
                JSON.stringify(normalizedItems), safeStatus,
                req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1)),
                req.user.tenant_id || 1, req.user.id || null,
                parsedDate, refNo, safeShipping, totalAmount, String(notes || '')
            ]
        );

        await client.query('COMMIT');
        await logActivity(req, 'CREATE_TRANSFER', { id: trIns.rows[0].id, reference_no: refNo, from: mappedFrom, to: mappedTo, status: safeStatus, shipping_charges: safeShipping, total_amount: totalAmount, itemCount: normalizedItems.length });
        res.json({ success: true, id: trIns.rows[0].id, reference_no: refNo, total_amount: totalAmount });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(`Transfer error:`, err.message);
        res.status(500).json({ message: err.message || 'Error creating transfer' });
    } finally {
        client.release();
    }
});

app.post('/api/transfers/:id/receive', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Get Transfer. The row lock is what makes the status check below reliable: without it
        // two concurrent receives both read 'In Transit' and both credit stock twice.
        const resTr = await client.query('SELECT * FROM stock_transfers WHERE id = $1 FOR UPDATE', [id]);
        if (resTr.rows.length === 0) throw new Error('Transfer not found');
        const transfer = resTr.rows[0];

        if (!['in transit', 'pending'].includes(String(transfer.status || '').toLowerCase())) {
            await client.query('ROLLBACK');
            return res.status(409).json({ message: 'Transfer already processed' });
        }

        // FIX: Authorization - Allow Admin/CEO or the specific destination branch
        const userBranchName = await getBranchNameFromLocation(req.user.store_location, pool);
        const userRole = (req.user.role || '').toLowerCase();

        const isAuthorized = userRole === 'super_admin' || userRole === 'admin' || userRole === 'ceo' ||
            (userBranchName.toLowerCase().trim() === (transfer.to_location || '').toLowerCase().trim());

        if (!isAuthorized) {
            await client.query('ROLLBACK');
            return res.status(403).json({
                message: `Unauthorized: Only the destination branch (${transfer.to_location}) can receive this transfer. Your current branch is: ${userBranchName}`
            });
        }

        const items = typeof transfer.items === 'string' ? JSON.parse(transfer.items) : transfer.items;

        // Add Stock to Destination Location and restore to Global Total Stock
        for (const item of items) {

            // Get current stock before update
            // Transfers can be created by product id or by barcode, so resolve either here.
            const currentStockRes = await client.query(
                `SELECT id, stock, stock_levels FROM products
                 WHERE COALESCE(tenant_id, 1) = $3 AND deleted_at IS NULL
                   AND (($1::int IS NOT NULL AND id = $1::int) OR ($2::varchar IS NOT NULL AND barcode = $2::varchar))
                 ORDER BY (id = $1::int) DESC NULLS LAST LIMIT 1 FOR UPDATE`,
                [item.product_id ? Number(item.product_id) : null, item.barcode || item.product_barcode || null, req.user.tenant_id || 1]
            );
            const currentStock = currentStockRes.rows[0];
            if (!currentStock) throw new Error(`Product ${item.product_id || item.barcode} not found for this tenant`);
            item.product_id = currentStock.id;
            item.qty = toQty(item.qty ?? item.quantity);

            let currentBranchStock = 0;
            if (currentStock.stock_levels) {
                let levels = currentStock.stock_levels;
                if (typeof levels === 'string') {
                    try {
                        levels = JSON.parse(levels);
                    } catch (e) {
                        levels = {};
                    }
                }
                currentBranchStock = toQty(levels[transfer.to_location]);
            }


            // Restore to total stock now that items are available in a branch again
            await client.query('UPDATE products SET stock = stock + $1 WHERE id = $2', [item.qty, item.product_id]);

            // Update destination location stock - ensure we use the exact branch name from the transfer
            await client.query(`
                UPDATE products 
                SET stock_levels = jsonb_set(
                    COALESCE(stock_levels, '{}'::jsonb), 
                    ARRAY[$1::text], 
                    to_jsonb(COALESCE((stock_levels->>$1::text)::numeric, 0) + $2)
                )
                WHERE id = $3
            `, [transfer.to_location, item.qty, item.product_id]);

            // Get updated stock after update
            const updatedStockRes = await client.query('SELECT stock, stock_levels FROM products WHERE id = $1 AND tenant_id = $2', [item.product_id, req.user.tenant_id]);
            const updatedStock = updatedStockRes.rows[0];

            let updatedBranchStock = 0;
            if (updatedStock.stock_levels) {
                let levels = updatedStock.stock_levels;
                if (typeof levels === 'string') {
                    try {
                        levels = JSON.parse(levels);
                    } catch (e) {
                        levels = {};
                    }
                }
                updatedBranchStock = toQty(levels[transfer.to_location]);
            }

        }

        await client.query("UPDATE stock_transfers SET status = 'Received' WHERE id = $1", [id]);

        await client.query('COMMIT');
        await logActivity(req, 'RECEIVE_TRANSFER', { transferId: id });
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ message: 'Error receiving transfer' });
    } finally {
        client.release();
    }
});

// --- STOCK CONTROL (Expiry & Batches) ---
app.get('/api/batches/expiry', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        let query = `
            SELECT b.*, 
                   (SELECT name FROM products p WHERE p.barcode = b.product_barcode AND p.tenant_id = $1 ORDER BY id LIMIT 1) as name,
                   (SELECT SUM(stock) FROM products p WHERE p.barcode = b.product_barcode AND p.tenant_id = $1) as current_stock
            FROM product_batches b 
            WHERE b.quantity > 0 AND COALESCE(b.tenant_id, 1) = $1
        `;
        let params = [tenantId];

        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ` AND b.branch_id = $2`;
            params.push(req.user.store_id);
        }

        query += ` ORDER BY b.expiry_date ASC NULLS LAST, b.created_at ASC, b.id ASC`;

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

// Stock Take Adjustment
app.post('/api/stock-take', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    const { adjustments, notes = '' } = req.body; // Array of { barcode, physicalQty }
    if (!Array.isArray(adjustments) || !adjustments.length) {
        return res.status(400).json({ message: 'No stock adjustments provided' });
    }
    const tenantId = req.user.tenant_id || 1;
    const auditBranchId = req.user.store_id || (await mainBranchId(pool, tenantId));
    const client = await pool.connect();

    try {
        await client.query('BEGIN');
        const changedItems = [];
        let lastBranchKey = req.user.store_location || DEFAULT_BRANCH_NAME;

        for (const adj of adjustments) {
            // Get full product details to calculate variance and record complete audit trail
            const resProd = await client.query(
                'SELECT id, name, barcode, category, brand, price, cost_price, stock, stock_levels FROM products WHERE barcode = $1 AND tenant_id = $2 FOR UPDATE',
                [adj.barcode, tenantId]
            );
            if (resProd.rows.length === 0) continue;

            const product = resProd.rows[0];
            const stockLevels = (product.stock_levels && typeof product.stock_levels === 'object') ? product.stock_levels : {};
            const branchKey = await resolveStockKey(client, {
                tenantId,
                branchId: auditBranchId,
                barcode: adj.barcode,
                fallbackName: req.user.store_location
            });
            lastBranchKey = branchKey;

            const hasKey = Object.prototype.hasOwnProperty.call(stockLevels, branchKey);
            const currentBranchStock = hasKey ? toQty(stockLevels[branchKey]) : toQty(product.stock);
            const newBranchStock = Math.max(0, toQty(adj.physicalQty));
            const variance = Number((newBranchStock - currentBranchStock).toFixed(3));

            if (variance !== 0) {
                const updatedLevels = { ...stockLevels, [branchKey]: newBranchStock };
                const newTotalStock = Object.values(updatedLevels).reduce((s, v) => s + Math.max(0, toQty(v)), 0);

                await client.query(`
                    UPDATE products
                    SET stock = $1::numeric,
                        stock_levels = jsonb_set(
                            COALESCE(stock_levels, '{}'::jsonb),
                            ARRAY[$2::text],
                            to_jsonb($3::numeric)
                        )
                    WHERE barcode = $4 AND tenant_id = $5
                `, [newTotalStock, branchKey, newBranchStock, adj.barcode, tenantId]);

                // Log inventory audit
                await client.query(`
                    INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_id, reference_type, user_id, branch_id, notes)
                    VALUES ('Stock Take', $1, $2, $3, NULL, 'Stock Take', $4, $5, $6)
                `, [adj.barcode, currentBranchStock, newBranchStock, req.user.id, auditBranchId, String(notes || 'Quick Update')]);

                // Also log to stock_adjustments so Product Stock History reflects the count update
                await client.query('SAVEPOINT sp_st_adj');
                try {
                    await client.query(`
                        INSERT INTO stock_adjustments (tenant_id, product_barcode, adjustment_type, quantity_adjusted, reason, approver_id, branch_id, approved_at)
                        VALUES ($1, $2, 'Stock Take', $3, $4, $5, $6, CURRENT_TIMESTAMP)
                    `, [tenantId, adj.barcode, variance, String(notes || `Stock Take (${currentBranchStock} -> ${newBranchStock})`), req.user.id, auditBranchId]);
                    await client.query('RELEASE SAVEPOINT sp_st_adj');
                } catch (_) {
                    await client.query('ROLLBACK TO SAVEPOINT sp_st_adj');
                }

                const unitCost = Number(product.cost_price || product.price || 0);
                changedItems.push({
                    product_id: product.id,
                    name: product.name,
                    barcode: product.barcode,
                    category: product.category || '',
                    brand: product.brand || '',
                    branch: branchKey,
                    old_qty: currentBranchStock,
                    new_qty: newBranchStock,
                    variance,
                    qty: newBranchStock,
                    price: unitCost,
                    line_total: Number((Math.abs(variance) * unitCost).toFixed(2))
                });
            }
        }
        await client.query('COMMIT');

        const totalVariance = Number(changedItems.reduce((s, i) => s + Number(i.variance || 0), 0).toFixed(3));
        const auditPayload = {
            branch: lastBranchKey,
            adjustmentsCount: changedItems.length,
            totalVariance: (totalVariance > 0 ? '+' : '') + totalVariance,
            notes: String(notes || 'Quick Update'),
            items: changedItems
        };
        if (changedItems.length === 1) {
            const one = changedItems[0];
            auditPayload.product = one.name;
            auditPayload.sku = one.barcode;
            auditPayload.previousQty = one.old_qty;
            auditPayload.newQty = one.new_qty;
            auditPayload.change = (one.variance > 0 ? '+' : '') + one.variance;
        }
        await logActivity(req, 'STOCK_TAKE_UPDATE', auditPayload);
        res.json({ success: true, updated: changedItems.length, items: changedItems });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ message: 'Error processing stock take' });
    } finally { client.release(); }
});

// Reorder Suggestions
app.get('/api/inventory/reorder', authenticateToken, async (req, res) => {
    try {
        let query;
        let params = [];

        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_location) {
            // Branch specific check using stock_levels JSON
            query = `
                SELECT * FROM products 
                WHERE deleted_at IS NULL
                AND (COALESCE(stock_levels->>$1, '0'))::numeric < COALESCE(reorder_level, 10)
                ORDER BY (COALESCE(stock_levels->>$1, '0'))::numeric ASC
            `;
            params.push(req.user.store_location);
        } else {
            // Global check
            query = 'SELECT * FROM products WHERE deleted_at IS NULL AND stock < COALESCE(reorder_level, 10) ORDER BY stock ASC';
        }

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

// Negative Stock Analysis
app.get('/api/inventory/negative-analysis', authenticateToken, async (req, res) => {
    try {
        const isAdmin = req.user.role === 'super_admin' || req.user.role === 'admin' || req.user.role === 'ceo';
        const isCompany = req.user.type === 'company';

        let userBranch = req.user.store_location || DEFAULT_BRANCH_NAME;
        const branchRes = await pool.query('SELECT name FROM branches WHERE name = $1 OR location = $1', [userBranch]);
        const branchStockKey = branchRes.rows[0]?.name || userBranch;

        // Fetch all products to safely parse JSON levels in Node.js
        const result = await pool.query(
            `SELECT id, barcode, name, stock, stock_levels, reorder_level, category, cost_price FROM products WHERE deleted_at IS NULL AND tenant_id = $1`,
            [req.user.tenant_id]
        );

        let items = [];
        const pushItem = (row, qty, location) => {
            const cost = Number(row.cost_price || 0);
            items.push({
                id: row.id,
                name: row.name,
                barcode: row.barcode,
                category: row.category,
                location,
                stock: qty,
                units_owed: Math.abs(qty),
                cost_price: cost,
                debt_value: Number((Math.abs(qty) * cost).toFixed(2))
            });
        };

        result.rows.forEach(row => {
            const levels = typeof row.stock_levels === 'string' ? JSON.parse(row.stock_levels) : (row.stock_levels || {});
            const keys = Object.keys(levels);

            if (isCompany || !isAdmin) {
                // Branch staff: only their own branch
                const candidates = [userBranch, branchStockKey, branchRes.rows[0]?.location].filter(Boolean);
                const q = resolveBranchStockFromLevels(levels, candidates);
                if (q < 0) pushItem(row, q, branchStockKey);
            } else if (keys.length) {
                // Admin/CEO: every location that has gone below zero, even when the all-location total is positive
                keys.forEach(k => {
                    const q = toQty(levels[k]);
                    if (q < 0) pushItem(row, q, k);
                });
            } else {
                const q = toQty(row.stock);
                if (q < 0) pushItem(row, q, 'All locations');
            }
        });

        items.sort((a, b) => a.stock - b.stock); // Most negative first

        // Calculate summary
        const summary = {
            negative_items: items.length,
            total_units_owed: items.reduce((sum, item) => sum + item.units_owed, 0),
            total_debt_value: items.reduce((sum, item) => sum + item.debt_value, 0)
        };

        res.json({ items, summary });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// --- ANALYTICS & YTD ---
// Year-to-date unit sales and revenue, all products or one barcode. Summed in the database: pulling
// every sale of the year into Node took several seconds once a shop had a large catalogue.
async function purchaseReturns(tenantId) {
    const r = await pool.query(`SELECT rt.po_id, rt.returned FROM (${figures.PO_RETURNED_SQL}) rt JOIN purchase_orders po ON po.id = rt.po_id WHERE COALESCE(po.tenant_id, 1) = $1`, [tenantId]);
    return new Map(r.rows.map(x => [x.po_id, Number(x.returned || 0)]));
}
// The goods of these purchases came in and added stock, also when some or all went back since
const poGoodsIn = (status) => ['received', 'partial return', 'returned'].includes(String(status || '').toLowerCase());
// Value of a purchase that went back to the supplier: what is still owed is total - this - paid
const purchaseReturned = (po, returned) => (['returned', 'return'].includes(String(po.status || '').toLowerCase()) ? Number(po.total_amount || 0) : (returned.get(po.id) || 0));

async function ytdSales(req, barcode) {
    const params = [req.user.tenant_id || 1];
    // ?all=1: every sale ever, for the Super Admin's running totals (the year's figures restart on 1 January)
    let where = 'COALESCE(t.tenant_id, 1) = $1';
    if (String(req.query.all || '') !== '1') where += ` AND t.created_at >= date_trunc('year', CURRENT_DATE)`;
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_location) {
        params.push(req.user.store_location);
        where += ` AND t.store_location = $${params.length}`;
    }
    if (barcode) {
        params.push(barcode);
        where += ` AND t.items @> jsonb_build_array(jsonb_build_object('barcode', $${params.length}::text))`;
    }
    const result = await pool.query(`
        WITH ${figures.factsCte(where)}
        SELECT EXTRACT(MONTH FROM created_at)::int AS month_no, barcode, MAX(name) AS name, SUM(qty) AS qty, SUM(revenue) AS revenue
        FROM l ${barcode ? `WHERE barcode = $${params.length}` : ''}
        GROUP BY 1, 2
    `, params);

    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlySales = {};
    months.forEach(m => { monthlySales[m] = 0; });
    const byProduct = {};
    let totalUnits = 0;
    let totalRevenue = 0;
    for (const r of result.rows) {
        const qty = Number(r.qty || 0);
        const revenue = Number(r.revenue || 0);
        totalUnits += qty;
        totalRevenue += revenue;
        monthlySales[months[r.month_no - 1]] += qty;
        const p = byProduct[r.barcode] || (byProduct[r.barcode] = { name: r.name, barcode: r.barcode, qty: 0, revenue: 0 });
        p.qty += qty;
        p.revenue += revenue;
    }
    return { totalUnits, totalRevenue, monthlySales, breakdown: Object.values(byProduct).sort((a, b) => b.revenue - a.revenue) };
}

app.get('/api/analytics/ytd/all', authenticateToken, async (req, res) => {
    try {
        res.json(await ytdSales(req, null));
    } catch (err) { console.error(err); res.status(500).json({ message: 'Server error' }); }
});

app.get('/api/analytics/ytd/:barcode', authenticateToken, async (req, res) => {
    const { barcode } = req.params;
    try {
        const data = await ytdSales(req, barcode);
        const row = data.breakdown[0];
        res.json({
            barcode,
            totalUnits: data.totalUnits,
            totalRevenue: data.totalRevenue,
            monthlySales: data.monthlySales,
            breakdown: [{ name: (row && row.name) || 'Unknown', barcode, qty: data.totalUnits, revenue: data.totalRevenue }]
        });
    } catch (err) { console.error(err); res.status(500).json({ message: 'Server error' }); }
});

// User Transactions Endpoint
app.get('/transactions/me', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    try {
        // Get current shift for the user
        const shiftRes = await pool.query(
            "SELECT id, start_time FROM shifts WHERE user_id = $1 AND end_time IS NULL",
            [req.user.id]
        );

        let query = `SELECT * FROM transactions WHERE user_id = $1 AND LOWER(status) IN (${figures.SALE_STATUS_SQL})`;
        let params = [req.user.id];

        // If user has an active shift, filter transactions from shift start time
        if (shiftRes.rows.length > 0) {
            const currentShift = shiftRes.rows[0];
            query += " AND created_at >= $2";
            params.push(currentShift.start_time);
        }

        query += " ORDER BY created_at DESC";

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Get Single Transaction Endpoint
app.get('/transactions/:id', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    let { id } = req.params;
    const tenantId = req.user.tenant_id || 1;
    const isReceiptFormat = id.startsWith('RCP') || id.startsWith('REF') || (id.length > 10 && !isNaN(id));

    try {
        let result;
        if (isReceiptFormat) {
            // Query by receipt_number column
            const receiptNum = (id.startsWith('RCP') || id.startsWith('REF')) ? id : 'RCP' + id;
            result = await pool.query(`
                SELECT t.*, CASE WHEN t.is_return THEN 'RETURN' ELSE 'SALE' END as type,
                       CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END AS cashier_name,
                       u.username AS cashier_username, u.role AS cashier_role,
                       u.store_id, c.name AS customer_name, c.current_balance, c.credit_limit
                FROM transactions t
                LEFT JOIN users u ON t.user_id = u.id
                LEFT JOIN customers c ON t.customer_id = c.id
                WHERE t.receipt_number = $1 AND COALESCE(t.tenant_id, 1) = $2
            `, [receiptNum, tenantId]);
        } else {
            // Query by numeric ID
            const numericId = parseInt(id);
            if (isNaN(numericId)) return res.status(400).json({ message: 'Invalid transaction ID format' });

            result = await pool.query(`
            SELECT t.*, CASE WHEN t.is_return THEN 'RETURN' ELSE 'SALE' END as type,
                   CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END AS cashier_name,
                   u.username AS cashier_username, u.role AS cashier_role,
                   u.store_id, c.name AS customer_name, c.current_balance, c.credit_limit
            FROM transactions t
            LEFT JOIN users u ON t.user_id = u.id
            LEFT JOIN customers c ON t.customer_id = c.id
            WHERE t.id = $1 AND COALESCE(t.tenant_id, 1) = $2
            `, [numericId, tenantId]);
        }

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Transaction not found' });
        }

        const txn = result.rows[0];
        let taxBreakdown = [];
        let totalTax = 0;
        let subtotal = 0;

        // Use stored breakdown if available (New System)
        // Check for non-null to distinguish new transactions (even with 0 tax) from legacy ones
        if (txn.tax_breakdown !== null) {
            taxBreakdown = Array.isArray(txn.tax_breakdown) ? txn.tax_breakdown : [];
            totalTax = taxBreakdown.reduce((sum, t) => sum + parseFloat(t.amount), 0);
            subtotal = parseFloat(txn.total_amount) - totalTax;
        } else {
            // Nothing was recorded for tax on this sale, so none is shown
            subtotal = parseFloat(txn.total_amount);
        }

        await logActivity(req, 'VIEW_TRANSACTION_DETAIL', { id });
        res.json({
            ...txn,
            subtotal,
            tax: totalTax,
            taxBreakdown,
            discount: 0
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Finalize Transaction Endpoint
app.put('/transactions/:id/finalize', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    const { id } = req.params;
    const { paymentMethod, receiptNumber, customerId, paidAmount, dueDate, note } = req.body;
    const tenantId = req.user.tenant_id || 1;
    const parsedCustomerId = customerId ? parseInt(customerId) : null;

    try {
        const client = await pool.connect();
        let outStatus = 'completed';
        let outBalanceDue = 0;
        try {
            await client.query('BEGIN');

            const txnRes = await client.query(
                'SELECT id, total_amount, receipt_number, is_return, status, store_location, balance_due FROM transactions WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE',
                [id, tenantId]
            );
            if (txnRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: 'Transaction not found' });
            }
            const curStatus = (txnRes.rows[0].status || '').toLowerCase();
            const alreadyFinalized = ['completed', 'part-paid', 'partial', 'due', 'credit', 'paid'].includes(curStatus);
            const total = Math.abs(parseFloat(txnRes.rows[0].total_amount || 0));
            const isReturn = txnRes.rows[0].is_return || false;
            // Finished once is finished: a second request used to mark a credit sale Paid while the customer still owed it
            if (alreadyFinalized && !isReturn) {
                await client.query('ROLLBACK');
                return res.json({ success: true, status: txnRes.rows[0].status, balance_due: Number(txnRes.rows[0].balance_due || 0) });
            }
            if (['deleted', 'void', 'voided', 'cancelled'].includes(curStatus)) {
                await client.query('ROLLBACK');
                return res.status(409).json({ message: 'This sale was deleted, so it cannot be completed.' });
            }
            const receiptNum = receiptNumber || txnRes.rows[0].receipt_number || ('RCP' + String(txnRes.rows[0].id || 0).padStart(6, '0'));
            const isCredit = String(paymentMethod || '').toLowerCase() === 'credit';
            const safePaidNow = (isCredit && !isReturn)
                ? Math.max(0, Math.min(total, Number((parseFloat(paidAmount || 0) || 0).toFixed(2))))
                : (isReturn ? 0 : total);
            const balanceDueAmt = (isCredit && !isReturn)
                ? Math.max(0, Number((total - safePaidNow).toFixed(2)))
                : 0;
            outBalanceDue = balanceDueAmt;
            outStatus = (!isReturn && isCredit && balanceDueAmt > 0.009) ? 'part-paid' : 'completed';

            let customerName = null;
            let customerPhone = null;
            if (parsedCustomerId) {
                const custCheck = await client.query(
                    'SELECT name, phone, current_balance, credit_limit FROM customers WHERE id = $1 AND deleted_at IS NULL AND COALESCE(tenant_id, 1) = $2 FOR UPDATE',
                    [parsedCustomerId, tenantId]
                );
                if (custCheck.rows.length === 0) {
                    await client.query('ROLLBACK');
                    return res.status(404).json({ message: 'Customer not found' });
                }
                customerName = custCheck.rows[0].name;
                customerPhone = custCheck.rows[0].phone || null;

                if (isCredit && !alreadyFinalized) {
                    const balanceChange = isReturn ? -total : balanceDueAmt;
                    const custRes = await client.query(
                        'UPDATE customers SET current_balance = current_balance + $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3 RETURNING current_balance',
                        [balanceChange, parsedCustomerId, tenantId]
                    );
                    const newBalance = custRes.rows[0].current_balance;
                    const ledgerDesc = isReturn ? `Credit Return - ${receiptNum}` : `Credit Sale - ${receiptNum}`;
                    const ledgerType = isReturn ? 'RETURN' : 'SALE';
                    await client.query(
                        `INSERT INTO customer_ledger (customer_id, date, description, type, debit, credit, balance, transaction_id) 
                         VALUES ($1, NOW(), $2, $3, $4, $5, $6, $7)`,
                        [parsedCustomerId, ledgerDesc, ledgerType, isReturn ? 0 : balanceDueAmt, isReturn ? total : 0, newBalance, id]
                    );
                }
            }

            if (isCredit && !isReturn && !alreadyFinalized) {
                const csStatus = balanceDueAmt <= 0.009 ? 'Paid' : (safePaidNow > 0.009 ? 'Partial' : 'Due');
                const csIns = await client.query(
                    `INSERT INTO credit_sales
                        (tenant_id, transaction_id, receipt_number, customer_id, customer_name, customer_phone,
                         store_location, total_amount, paid_amount, balance_due, due_date, payment_status, notes, created_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
                     RETURNING id`,
                    [
                        tenantId, id, receiptNum, parsedCustomerId || null, customerName || 'Walk-in', customerPhone,
                        txnRes.rows[0].store_location || '', total, safePaidNow, balanceDueAmt, dueDate || null,
                        csStatus, note ? String(note).trim() : null, req.user.id || null
                    ]
                );
                if (safePaidNow > 0.009 && csIns.rows[0]) {
                    await client.query(
                        `INSERT INTO credit_sale_payments (tenant_id, credit_sale_id, transaction_id, amount, payment_method, notes, received_by)
                         VALUES ($1,$2,$3,$4,'cash','Initial deposit on credit sale',$5)`,
                        [tenantId, csIns.rows[0].id, id, safePaidNow, req.user.id || null]
                    );
                }
            }

            await client.query(
                `UPDATE transactions
                 SET payment_method = $1, receipt_number = $2, customer_id = $3, customer_name = $4,
                     paid_amount = $5, balance_due = $6, change_amount = 0, status = $7
                 WHERE id = $8 AND COALESCE(tenant_id, 1) = $9`,
                [paymentMethod, receiptNum, parsedCustomerId || null, customerName, safePaidNow, balanceDueAmt, outStatus, id, tenantId]
            );
            await client.query('COMMIT');
        } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }

        await logActivity(req, 'FINALIZE_TRANSACTION', { id, paymentMethod, receiptNumber, balance_due: outBalanceDue, status: outStatus });
        res.json({ success: true, status: outStatus, balance_due: outBalanceDue });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// List Credit Sales (tenant-scoped)
app.get('/api/credit-sales', authenticateToken, async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const statusFilter = req.query.status ? String(req.query.status).trim() : '';
    try {
        const params = [tenantId];
        let where = 'WHERE tenant_id = $1';
        if (statusFilter && ['Due', 'Partial', 'Paid'].includes(statusFilter)) {
            params.push(statusFilter);
            where += ` AND payment_status = $${params.length}`;
        }
        const r = await pool.query(
            `SELECT * FROM credit_sales ${where} ORDER BY created_at DESC LIMIT 1000`,
            params
        );
        res.json(r.rows);
    } catch (err) {
        console.error('GET /api/credit-sales error:', err);
        res.status(500).json({ message: 'Failed to load credit sales' });
    }
});

// Record a payment against a Credit Sale / Due transaction (no manager code required)
app.post('/api/transactions/:id/pay', authenticateToken, async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const txnId = parseInt(req.params.id, 10);
    const amount = Number((parseFloat(req.body.amount || 0) || 0).toFixed(2));
    const method = String(req.body.payment_method || 'cash').trim().toLowerCase() || 'cash';
    const notes = req.body.notes ? String(req.body.notes).trim() : null;
    if (!Number.isFinite(txnId) || txnId <= 0) return res.status(400).json({ message: 'Invalid sale ID' });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ message: 'Enter a valid payment amount' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const tRes = await client.query(
            `SELECT id, total_amount, paid_amount, balance_due, customer_id, customer_name, receipt_number, store_location
             FROM transactions WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE`,
            [txnId, tenantId]
        );
        if (!tRes.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Sale not found' });
        }
        const txn = tRes.rows[0];
        const total = Number(txn.total_amount || 0);
        const curPaid = Number(txn.paid_amount || 0);
        const curDue = Math.max(0, Number(txn.balance_due != null ? txn.balance_due : (total - curPaid)));
        if (curDue <= 0.009) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'This sale is already fully paid' });
        }
        const applied = Math.min(curDue, amount);
        const newPaid = Number((curPaid + applied).toFixed(2));
        const newDue = Math.max(0, Number((curDue - applied).toFixed(2)));
        const newTxStatus = newDue <= 0.009 ? 'completed' : 'part-paid';
        const payStatus = newDue <= 0.009 ? 'Paid' : 'Partial';

        await client.query(
            `UPDATE transactions SET paid_amount = $1, balance_due = $2, status = $3 WHERE id = $4 AND COALESCE(tenant_id, 1) = $5`,
            [newPaid, newDue, newTxStatus, txnId, tenantId]
        );

        let csRes = await client.query(
            `SELECT id FROM credit_sales WHERE transaction_id = $1 AND tenant_id = $2 ORDER BY id DESC LIMIT 1`,
            [txnId, tenantId]
        );
        let csId;
        if (csRes.rows.length) {
            csId = csRes.rows[0].id;
            await client.query(
                `UPDATE credit_sales SET paid_amount = $1, balance_due = $2, payment_status = $3, updated_at = NOW() WHERE id = $4`,
                [newPaid, newDue, payStatus, csId]
            );
        } else {
            const ins = await client.query(
                `INSERT INTO credit_sales (tenant_id, transaction_id, receipt_number, customer_id, customer_name, store_location, total_amount, paid_amount, balance_due, payment_status, created_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
                [tenantId, txnId, txn.receipt_number || ('#' + txnId), txn.customer_id || null, txn.customer_name || 'Walk-in', txn.store_location || '', total, newPaid, newDue, payStatus, req.user.id || null]
            );
            csId = ins.rows[0].id;
        }
        await client.query(
            `INSERT INTO credit_sale_payments (tenant_id, credit_sale_id, transaction_id, amount, payment_method, notes, received_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [tenantId, csId, txnId, applied, method, notes, req.user.id || null]
        );

        if (txn.customer_id) {
            const cUpd = await client.query(
                `UPDATE customers SET current_balance = GREATEST(0, COALESCE(current_balance, 0) - $1) WHERE id = $2 AND COALESCE(tenant_id, 1) = $3 RETURNING current_balance`,
                [applied, txn.customer_id, tenantId]
            );
            if (cUpd.rows.length) {
                await client.query(
                    `INSERT INTO customer_ledger (customer_id, date, description, type, debit, credit, balance, transaction_id)
                     VALUES ($1, NOW(), $2, 'PAYMENT', 0, $3, $4, $5)`,
                    [txn.customer_id, `Credit Sale Payment - ${txn.receipt_number || '#' + txnId} (${method.toUpperCase()})`, applied, cUpd.rows[0].current_balance, txnId]
                );
            }
        }

        await client.query('COMMIT');
        await logActivity(req, 'CREDIT_SALE_PAYMENT', { transaction_id: txnId, receipt_number: txn.receipt_number, amount: applied, method, payment_status: payStatus, balance_due: newDue });
        res.json({ success: true, paid_amount: newPaid, balance_due: newDue, payment_status: payStatus });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('POST /api/transactions/:id/pay error:', err);
        res.status(500).json({ message: 'Failed to record payment' });
    } finally {
        client.release();
    }
});

// Edit Receipt (same-day only; reduced items are credited back to stock like a sale return)
app.put('/api/transactions/:id/edit-receipt', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ message: 'Invalid transaction id' });
    const tenantId = req.user.tenant_id || 1;
    const incomingItems = Array.isArray(req.body?.items) ? req.body.items : [];
    const reason = String(req.body?.reason || '').trim();
    if (!incomingItems.length) return res.status(400).json({ message: 'Updated items are required' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const txnRes = await client.query(
            `SELECT *, ((created_at AT TIME ZONE 'Africa/Accra')::date = (NOW() AT TIME ZONE 'Africa/Accra')::date) AS is_same_day
             FROM transactions
             WHERE id = $1 AND COALESCE(tenant_id, 1) = $2
             FOR UPDATE`,
            [id, tenantId]
        );
        if (!txnRes.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Receipt not found' });
        }
        const txn = txnRes.rows[0];
        if (txn.is_return) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Return receipts cannot be edited' });
        }
        if (!['completed', 'part-paid'].includes(String(txn.status || '').toLowerCase())) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Only completed or part-paid receipts can be edited' });
        }
        const returned = await client.query(
            `SELECT 1 FROM transactions WHERE original_transaction_id = $1 AND is_return = true AND LOWER(COALESCE(status, '')) IN (${figures.SALE_STATUS_SQL}) LIMIT 1`, [id]);
        if (returned.rows.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Goods from this sale have been returned, so the receipt can no longer be edited. Process another return instead.' });
        }
        if (!txn.is_same_day) {
            await client.query('ROLLBACK');
            return res.status(403).json({
                message: 'Same-day receipt editing has expired. After 1 day, please process a Sale Return so prior-day finances are not mixed up.'
            });
        }

        const origItems = Array.isArray(txn.items)
            ? txn.items
            : (() => { try { return JSON.parse(txn.items || '[]'); } catch (_) { return []; } })();
        if (!origItems.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Receipt has no editable line items' });
        }

        const branchInfo = await loadBranch(client, tenantId, txn.store_id || null);
        const branchId = branchInfo ? branchInfo.id : (txn.store_id || null);
        const branchFallback = txn.store_location || (branchInfo && branchInfo.name) || '';

        const updatedItems = [];
        const creditedSummary = [];
        const addedSummary = [];
        const matchedIncomingIndices = new Set();
        let newTotal = 0;

        for (let idx = 0; idx < origItems.length; idx++) {
            const orig = origItems[idx];
            let matchIdx = -1;
            if (incomingItems[idx] && !matchedIncomingIndices.has(idx) && (
                (!orig.barcode && !incomingItems[idx].barcode) ||
                String(incomingItems[idx].barcode || '') === String(orig.barcode || '')
            )) {
                matchIdx = idx;
            } else {
                matchIdx = incomingItems.findIndex((x, xi) =>
                    !matchedIncomingIndices.has(xi) &&
                    ((orig.barcode && String(x.barcode || '') === String(orig.barcode)) || String(x.name || '') === String(orig.name || ''))
                );
            }
            const match = matchIdx >= 0 ? incomingItems[matchIdx] : null;
            if (matchIdx >= 0) matchedIncomingIndices.add(matchIdx);

            const origQty = toQty(orig.qty ?? orig.quantity ?? 0);
            const nextQty = match ? toQty(match.qty ?? match.quantity ?? origQty) : origQty;
            if (nextQty < 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: `Quantity cannot be negative for ${orig.name || 'item'}` });
            }

            const unitFactor = Number(orig.unit_factor || 1) || 1;
            const delta = Number(((origQty - nextQty) * unitFactor).toFixed(3)); // > 0 means reduced -> credit stock back
            if (delta !== 0 && orig.barcode) {
                const prodRes = await client.query(
                    'SELECT id, stock, stock_levels FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE',
                    [orig.barcode, tenantId]
                );
                if (prodRes.rows.length > 0) {
                    const prod = prodRes.rows[0];
                    const levels = (prod.stock_levels && typeof prod.stock_levels === 'object') ? prod.stock_levels : {};
                    const branchKey = await resolveStockKey(client, {
                        tenantId,
                        branchId,
                        barcode: orig.barcode,
                        fallbackName: branchFallback
                    });
                    const hasKey = Object.prototype.hasOwnProperty.call(levels, branchKey);
                    const curBranch = hasKey ? toQty(levels[branchKey]) : toQty(prod.stock);
                    const nextBranch = Number((curBranch + delta).toFixed(3));
                    if (nextBranch < 0) {
                        await client.query('ROLLBACK');
                        return res.status(400).json({ message: `Insufficient stock to increase quantity for ${orig.name || orig.barcode}` });
                    }
                    const updatedLevels = { ...levels, [branchKey]: nextBranch };
                    const newTotalStock = Object.values(updatedLevels).reduce((s, v) => s + Math.max(0, toQty(v)), 0);

                    await client.query(
                        `UPDATE products
                         SET stock = $1::numeric,
                             stock_levels = jsonb_set(COALESCE(stock_levels, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::numeric))
                         WHERE barcode = $4 AND COALESCE(tenant_id, 1) = $5`,
                        [newTotalStock, branchKey, nextBranch, orig.barcode, tenantId]
                    );
                    await client.query('SAVEPOINT sp_edit_audit');
                    try {
                        await client.query(
                            `INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_id, reference_type, user_id, branch_id, notes)
                             VALUES ($1, $2, $3, $4, $5, 'Transaction', $6, $7, $8)`,
                            [
                                delta > 0 ? 'Edit Receipt Return' : 'Edit Receipt Adjustment',
                                orig.barcode,
                                Math.round(curBranch),
                                Math.round(nextBranch),
                                id,
                                req.user.id,
                                branchId,
                                reason || `Same-day receipt edit (${txn.receipt_number || id})`
                            ]
                        );
                        await client.query('RELEASE SAVEPOINT sp_edit_audit');
                    } catch (_) {
                        await client.query('ROLLBACK TO SAVEPOINT sp_edit_audit');
                    }
                    if (delta > 0) creditedSummary.push({ barcode: orig.barcode, name: orig.name, credited: delta });
                }
            }

            if (nextQty > 0) {
                const unitPrice = Number(orig.price ?? orig.unit_price ?? 0) || 0;
                const origDisc = Number(orig.discount || 0) || 0;
                const scaledDisc = origQty > 0 ? Number(((origDisc * nextQty) / origQty).toFixed(2)) : 0;
                const lineTotal = Math.max(0, Number(((unitPrice * nextQty) - scaledDisc).toFixed(2)));
                newTotal = Number((newTotal + lineTotal).toFixed(2));
                updatedItems.push({ ...orig, qty: nextQty, discount: scaledDisc });
            }
        }

        // Handle newly added items that were not on the original receipt
        for (let xi = 0; xi < incomingItems.length; xi++) {
            if (matchedIncomingIndices.has(xi)) continue;
            const inc = incomingItems[xi];
            const addQty = toQty(inc?.qty ?? inc?.quantity ?? 0);
            const barcode = String(inc?.barcode || '').trim();
            if (addQty <= 0) continue;
            if (!barcode) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Newly added items must include a valid product barcode.' });
            }
            const prodRes = await client.query(
                `SELECT id, barcode, name, price, cost_price, stock, stock_levels, COALESCE(selling_unit, 'Pc(s)') AS selling_unit
                 FROM products
                 WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL
                 FOR UPDATE`,
                [barcode, tenantId]
            );
            if (!prodRes.rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: `Product not found for barcode ${barcode}` });
            }
            const prod = prodRes.rows[0];
            const unitFactor = Number(inc.unit_factor || 1) || 1;
            const deductBase = Number((addQty * unitFactor).toFixed(3));
            const levels = (prod.stock_levels && typeof prod.stock_levels === 'object') ? prod.stock_levels : {};
            const branchKey = await resolveStockKey(client, {
                tenantId,
                branchId,
                barcode,
                fallbackName: branchFallback
            });
            const hasKey = Object.prototype.hasOwnProperty.call(levels, branchKey);
            const curBranch = hasKey ? toQty(levels[branchKey]) : toQty(prod.stock);
            const nextBranch = Number((curBranch - deductBase).toFixed(3));
            if (nextBranch < 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: `Insufficient stock to add ${addQty} of ${prod.name} (available: ${curBranch})` });
            }
            const updatedLevels = { ...levels, [branchKey]: nextBranch };
            const newTotalStock = Object.values(updatedLevels).reduce((s, v) => s + Math.max(0, toQty(v)), 0);

            await client.query(
                `UPDATE products
                 SET stock = $1::numeric,
                     stock_levels = jsonb_set(COALESCE(stock_levels, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::numeric))
                 WHERE barcode = $4 AND COALESCE(tenant_id, 1) = $5`,
                [newTotalStock, branchKey, nextBranch, barcode, tenantId]
            );
            await client.query('SAVEPOINT sp_edit_add_audit');
            try {
                await client.query(
                    `INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_id, reference_type, user_id, branch_id, notes)
                     VALUES ('Edit Receipt Add', $1, $2, $3, $4, 'Transaction', $5, $6, $7)`,
                    [barcode, Math.round(curBranch), Math.round(nextBranch), id, req.user.id, branchId, reason || `Same-day receipt edit add (${txn.receipt_number || id})`]
                );
                await client.query('RELEASE SAVEPOINT sp_edit_add_audit');
            } catch (_) {
                await client.query('ROLLBACK TO SAVEPOINT sp_edit_add_audit');
            }

            const unitPrice = Number(prod.price || 0);
            const lineTotal = Math.max(0, Number((unitPrice * addQty).toFixed(2)));
            newTotal = Number((newTotal + lineTotal).toFixed(2));
            updatedItems.push({
                barcode: prod.barcode,
                name: prod.name,
                qty: addQty,
                price: unitPrice,
                unit_name: prod.selling_unit || 'Pc(s)',
                unit_factor: unitFactor,
                unit_cost: Number(prod.cost_price || 0),
                discount: 0
            });
            addedSummary.push({ barcode: prod.barcode, name: prod.name, added: addQty, price: unitPrice });
        }

        if (!updatedItems.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Cannot reduce all items to 0. Process a Sale Return instead.' });
        }

        const oldTotal = Number(txn.total_amount || 0);
        // Keep the sale's own discount (in proportion to what is left) and delivery fee: the lines alone are the price before both
        const lineValue = (list) => list.reduce((sum, it) => sum + Math.max(0, toQty(it.qty ?? it.quantity ?? 0) * (Number(it.price ?? it.unit_price ?? 0) || 0) - (Number(it.discount || 0) || 0)), 0);
        const deliveryFee = figures.deliveryOf(txn.delivery_info);
        const oldLines = lineValue(origItems);
        const oldDiscount = Math.max(0, Number((oldLines + deliveryFee - oldTotal).toFixed(2)));
        const newDiscount = oldLines > 0 ? Number((oldDiscount * Math.min(1, newTotal / oldLines)).toFixed(2)) : 0;
        newTotal = Number(Math.max(0, newTotal - newDiscount + deliveryFee).toFixed(2));
        const ratio = oldTotal - deliveryFee > 0 ? ((newTotal - deliveryFee) / (oldTotal - deliveryFee)) : 1;
        const newTax = Number((Number(txn.tax_amount ?? txn.tax ?? 0) * ratio).toFixed(2));
        let newTaxBreakdown = txn.tax_breakdown;
        if (Array.isArray(txn.tax_breakdown)) {
            newTaxBreakdown = txn.tax_breakdown.map(t => ({ ...t, amount: Number((Number(t.amount || 0) * ratio).toFixed(2)) }));
        }
        const oldPaid = Number(txn.paid_amount ?? oldTotal);
        const newPaid = Math.min(newTotal, Math.max(0, oldPaid));
        const oldBalanceDue = Number(txn.balance_due || 0);
        const newBalanceDue = Math.max(0, Number((newTotal - newPaid).toFixed(2)));

        await client.query(
            `UPDATE transactions
             SET items = $1::jsonb,
                 total_amount = $2,
                 tax_amount = $3,
                 tax_breakdown = $4::jsonb,
                 paid_amount = $5,
                 balance_due = $6,
                 discount_amount = $9
             WHERE id = $7 AND COALESCE(tenant_id, 1) = $8`,
            [
                JSON.stringify(updatedItems),
                newTotal,
                newTax,
                JSON.stringify(newTaxBreakdown || []),
                newPaid,
                newBalanceDue,
                id,
                tenantId,
                newDiscount
            ]
        );

        if (txn.customer_id && newBalanceDue !== oldBalanceDue) {
            const balDiff = Number((newBalanceDue - oldBalanceDue).toFixed(2));
            await client.query(
                'UPDATE customers SET current_balance = GREATEST(0, COALESCE(current_balance, 0) + $1) WHERE id = $2 AND COALESCE(tenant_id, 1) = $3',
                [balDiff, txn.customer_id, tenantId]
            );
        }

        await client.query('COMMIT');
        await logActivity(req, 'EDIT_RECEIPT', {
            transactionId: id,
            receiptNumber: txn.receipt_number,
            oldTotal,
            newTotal,
            stockCredited: creditedSummary,
            itemsAdded: addedSummary,
            reason
        });

        res.json({
            success: true,
            total_amount: newTotal,
            creditedSummary,
            addedSummary
        });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('PUT /api/transactions/:id/edit-receipt error:', err);
        res.status(500).json({ message: 'Failed to edit receipt' });
    } finally {
        client.release();
    }
});

// Delete / Void a Sale Transaction (soft-deletes with status='deleted', restores stock, reverses unpaid credit balance, writes audit log)
app.delete('/api/transactions/:id', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ message: 'Invalid transaction id' });
    const tenantId = req.user.tenant_id || 1;
    const reason = String(req.body?.reason || req.query?.reason || '').trim();

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const txnRes = await client.query(
            `SELECT * FROM transactions WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE`,
            [id, tenantId]
        );
        if (!txnRes.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Sale not found' });
        }
        const txn = txnRes.rows[0];
        const statusLower = String(txn.status || '').toLowerCase();
        if (['deleted', 'voided', 'cancelled'].includes(statusLower)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Sale has already been deleted or voided' });
        }
        // Either of these would leave stock and money wrong: the goods are counted back once by the return already
        if (txn.is_return) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'A return cannot be deleted. If the customer kept the goods, ring them up as a new sale.' });
        }
        const retRes = await client.query(
            `SELECT 1 FROM transactions WHERE original_transaction_id = $1 AND is_return = true AND LOWER(COALESCE(status, '')) IN (${figures.SALE_STATUS_SQL}) LIMIT 1`, [id]);
        if (retRes.rows.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Goods from this sale have been returned, so it cannot be deleted. Return the remaining items instead.' });
        }

        const origItems = Array.isArray(txn.items)
            ? txn.items
            : (() => { try { return JSON.parse(txn.items || '[]'); } catch (_) { return []; } })();

        const branchInfo = await loadBranch(client, tenantId, txn.store_id || null);
        const branchId = branchInfo ? branchInfo.id : (txn.store_id || null);
        const branchFallback = txn.store_location || (branchInfo && branchInfo.name) || '';
        const restoredItems = [];

        // Restore stock for non-return completed/part-paid sales
        if (!txn.is_return && ['completed', 'part-paid'].includes(statusLower)) {
            for (const it of origItems) {
                const barcode = it.barcode;
                const baseQty = Number((toQty(it.qty ?? it.quantity ?? 0) * (Number(it.unit_factor || 1) || 1)).toFixed(3));
                if (!barcode || baseQty <= 0) continue;
                const prodRes = await client.query(
                    'SELECT id, stock, stock_levels FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE',
                    [barcode, tenantId]
                );
                if (!prodRes.rows.length) continue;
                const prod = prodRes.rows[0];
                const levels = (prod.stock_levels && typeof prod.stock_levels === 'object') ? prod.stock_levels : {};
                const branchKey = await resolveStockKey(client, {
                    tenantId,
                    branchId,
                    barcode,
                    fallbackName: branchFallback
                });
                const hasKey = Object.prototype.hasOwnProperty.call(levels, branchKey);
                const curBranch = hasKey ? toQty(levels[branchKey]) : toQty(prod.stock);
                const nextBranch = Number((curBranch + baseQty).toFixed(3));
                const updatedLevels = { ...levels, [branchKey]: nextBranch };
                const newTotalStock = Object.values(updatedLevels).reduce((s, v) => s + Math.max(0, toQty(v)), 0);

                await client.query(
                    `UPDATE products
                     SET stock = $1::numeric,
                         stock_levels = jsonb_set(COALESCE(stock_levels, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::numeric))
                     WHERE barcode = $4 AND COALESCE(tenant_id, 1) = $5`,
                    [newTotalStock, branchKey, nextBranch, barcode, tenantId]
                );
                await client.query('SAVEPOINT sp_del_audit');
                try {
                    await client.query(
                        `INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_id, reference_type, user_id, branch_id, notes)
                         VALUES ('Delete Sale Restore', $1, $2, $3, $4, 'Transaction', $5, $6, $7)`,
                        [barcode, Math.round(curBranch), Math.round(nextBranch), id, req.user.id, branchId, reason || `Deleted sale (${txn.receipt_number || id})`]
                    );
                    await client.query('RELEASE SAVEPOINT sp_del_audit');
                } catch (_) {
                    await client.query('ROLLBACK TO SAVEPOINT sp_del_audit');
                }
                restoredItems.push({ barcode, name: it.name || barcode, restored: baseQty });
            }

            // Reverse any unpaid customer credit balance attached to this sale
            const unpaidDue = Number(txn.balance_due || 0);
            if (txn.customer_id && unpaidDue > 0) {
                await client.query(
                    'UPDATE customers SET current_balance = GREATEST(0, COALESCE(current_balance, 0) - $1) WHERE id = $2 AND COALESCE(tenant_id, 1) = $3',
                    [unpaidDue, txn.customer_id, tenantId]
                );
            }
        }

        await client.query(
            `UPDATE transactions SET status = 'deleted' WHERE id = $1 AND COALESCE(tenant_id, 1) = $2`,
            [id, tenantId]
        );

        await client.query('COMMIT');
        await logActivity(req, 'DELETE_TRANSACTION', {
            transactionId: id,
            receiptNumber: txn.receipt_number,
            customerName: txn.customer_name || 'Walk-in',
            totalAmount: Number(txn.total_amount || 0),
            restoredItems,
            reason
        });

        res.json({
            success: true,
            id,
            receipt_number: txn.receipt_number,
            restoredItems
        });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('DELETE /api/transactions/:id error:', err);
        res.status(500).json({ message: 'Failed to delete sale' });
    } finally {
        client.release();
    }
});

// Get Transaction by Receipt Number (for returns)
app.get('/transactions/receipt/:receiptNumber', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    const { receiptNumber } = req.params;
    const tenantId = req.user.tenant_id || 1;

    try {
        let result;

        // Try to determine if the input is numeric or text
        const isNumeric = /^\d+$/.test(receiptNumber);

        if (isNumeric) {
            // Search by ID if input is numeric
            result = await pool.query(`
                SELECT t.*,
                       CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END AS cashier_name,
                       u.username AS cashier_username, u.role AS cashier_role,
                       u.store_id, c.name AS customer_name, c.phone AS customer_phone, c.current_balance, c.credit_limit
                FROM transactions t
                LEFT JOIN users u ON t.user_id = u.id
                LEFT JOIN customers c ON t.customer_id = c.id
                WHERE t.id = $1 AND t.status IN ('completed', 'part-paid', 'due') AND COALESCE(t.tenant_id, 1) = $2
            `, [receiptNumber, tenantId]);
        } else {
            // Search by receipt_number if input contains letters
            result = await pool.query(`
                SELECT t.*,
                       CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END AS cashier_name,
                       u.username AS cashier_username, u.role AS cashier_role,
                       u.store_id, c.name AS customer_name, c.phone AS customer_phone, c.current_balance, c.credit_limit
                FROM transactions t
                LEFT JOIN users u ON t.user_id = u.id
                LEFT JOIN customers c ON t.customer_id = c.id
                WHERE t.receipt_number = $1 AND t.status IN ('completed', 'part-paid', 'due') AND COALESCE(t.tenant_id, 1) = $2
            `, [receiptNumber, tenantId]);
        }

        if (result.rows.length === 0) {
            // FALLBACK: Search in sales_invoices (Company Portal Quick Sales)
            const invoiceResult = await pool.query(`
                SELECT 
                    si.id, 
                    si.invoice_number as receipt_number, 
                    si.total_amount, 
                    si.subtotal, 
                    si.tax_amount as tax,
                    si.tax_details as tax_breakdown,
                    si.created_at, 
                    si.client_name as customer_name,
                    si.payment_method,
                    COALESCE(u.name, 'Admin') as cashier_name,
                    'SALE' as type,
                    TRUE as is_invoice,
                    (SELECT COALESCE(json_agg(json_build_object(
                        'name', product_name,
                        'qty', quantity,
                        'price', unit_price,
                        'barcode', barcode,
                        'total', line_total
                    )), '[]'::json) FROM sales_invoice_items WHERE invoice_id = si.id) as items
                FROM sales_invoices si
                LEFT JOIN users u ON si.created_by = u.id
                WHERE (si.invoice_number = $1 OR si.id::text = $1) AND COALESCE(si.tenant_id, 1) = $2
            `, [receiptNumber, tenantId]);

            if (invoiceResult.rows.length > 0) {
                result = invoiceResult;
            } else {
                return res.status(404).json({ message: 'Transaction not found' });
            }
        }

        const txn = result.rows[0];
        let taxBreakdown = [];
        let totalTax = 0;
        let subtotal = 0;

        // Use stored breakdown if available (New System)
        if (txn.tax_breakdown !== null) {
            taxBreakdown = Array.isArray(txn.tax_breakdown) ? txn.tax_breakdown : [];
            totalTax = taxBreakdown.reduce((sum, t) => sum + parseFloat(t.amount), 0);
            subtotal = parseFloat(txn.total_amount) - totalTax;
        } else {
            // Legacy fallback
            totalTax = parseFloat(txn.tax) || 0;
            subtotal = parseFloat(txn.total_amount) - totalTax;
        }

        // Backfill / abbreviate item unit names from products.selling_unit + unit_conversions.short_name (BX, GAL, LT, etc.)
        const toReceiptShortUnit = (raw, shortMap) => {
            const s = String(raw || '').trim();
            if (!s) return 'PC';
            const key = s.toLowerCase();
            if (shortMap && shortMap.has(key)) return shortMap.get(key);
            const BUILTIN = {
                'box': 'BX', 'boxes': 'BX', 'bx': 'BX',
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
            if (BUILTIN[key]) return BUILTIN[key];
            if (shortMap && shortMap.has(key)) return shortMap.get(key);
            return s.toUpperCase();
        };

        let enrichedItems = Array.isArray(txn.items)
            ? txn.items
            : (() => { try { return JSON.parse(txn.items || '[]'); } catch (_) { return txn.items; } })();
        if (Array.isArray(enrichedItems) && enrichedItems.length > 0) {
            const shortMap = new Map();
            const ucRes = await pool.query(
                `SELECT name, short_name, base_unit, alt_unit FROM unit_conversions WHERE COALESCE(tenant_id, 1) = $1`,
                [tenantId]
            ).catch(() => ({ rows: [] }));
            for (const u of ucRes.rows) {
                const sh = String(u.short_name || '').trim();
                if (!sh) continue;
                const normSh = ['ltr'].includes(sh.toLowerCase()) ? 'LT' : (['pc(s)', 'pcs'].includes(sh.toLowerCase()) ? 'PC' : sh.toUpperCase());
                if (u.name) shortMap.set(String(u.name).trim().toLowerCase(), normSh);
                if (u.alt_unit) shortMap.set(String(u.alt_unit).trim().toLowerCase(), normSh);
                shortMap.set(sh.toLowerCase(), normSh);
            }

            const barcodes = [...new Set(enrichedItems.map(it => String(it?.barcode || '').trim()).filter(Boolean))];
            const names = [...new Set(enrichedItems.map(it => String(it?.name || '').trim().toLowerCase()).filter(Boolean))];
            const byBc = new Map();
            const byNm = new Map();
            if (barcodes.length || names.length) {
                const pRes = await pool.query(
                    `SELECT barcode, LOWER(name) AS lname, COALESCE(NULLIF(TRIM(selling_unit), ''), 'PC') AS selling_unit
                     FROM products
                     WHERE COALESCE(tenant_id, 1) = $1
                       AND ((CARDINALITY($2::text[]) > 0 AND barcode = ANY($2::text[]))
                         OR (CARDINALITY($3::text[]) > 0 AND LOWER(name) = ANY($3::text[])))`,
                    [tenantId, barcodes, names]
                ).catch(() => ({ rows: [] }));
                for (const r of pRes.rows) {
                    if (r.barcode) byBc.set(String(r.barcode).trim(), r.selling_unit);
                    if (r.lname) byNm.set(String(r.lname).trim(), r.selling_unit);
                }
            }

            enrichedItems = enrichedItems.map(it => {
                if (!it) return it;
                const existingRaw = String(it.unit || it.unit_name || it.selling_unit || it.unit_short || it.uom || '').trim();
                const bc = String(it.barcode || '').trim();
                const nm = String(it.name || '').trim().toLowerCase();
                const dbUnit = (bc && byBc.get(bc)) || (nm && byNm.get(nm)) || '';
                // Prefer specific DB product unit if item only stored generic 'Unit'/'Pc', otherwise abbreviate item's unit
                const chosen = (!existingRaw || /^(unit|units|pc|pcs|pc\(s\))$/i.test(existingRaw)) && dbUnit ? dbUnit : (existingRaw || dbUnit || 'PC');
                return { ...it, unit: toReceiptShortUnit(chosen, shortMap) };
            });
        }

        // A document is an invoice when it came from Add Sale / import / the company portal, or when money is still owed on it.
        let saleSource = '';
        try {
            const di = typeof txn.delivery_info === 'string' ? JSON.parse(txn.delivery_info || '{}') : (txn.delivery_info || {});
            saleSource = String((di && di.sale_source) || '').toLowerCase();
        } catch (_) { /* ignore malformed delivery_info */ }
        const isInvoice = txn.is_invoice === true
            || ['add_sale', 'import'].includes(saleSource)
            || (!txn.is_return && Number(txn.balance_due || 0) > 0.009);

        const finalTransaction = {
            ...txn,
            is_invoice: isInvoice,
            items: enrichedItems,
            subtotal: subtotal,
            tax: totalTax,
            taxBreakdown: taxBreakdown
        };

        await logActivity(req, 'RECEIPT_VIEWED', {
            receipt_number: txn.receipt_number || txn.invoice_number || receiptNumber,
            transaction_id: txn.id,
            total_amount: Number(txn.total_amount || 0),
            payment_method: txn.payment_method || null
        });
        res.json(finalTransaction);
    } catch (err) {
        console.error('Error fetching transaction by receipt:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Get All Return Transactions
app.get('/api/transactions/returns', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    try {
        const result = await pool.query(`
            SELECT t.*,
                   CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END AS cashier_name,
                   u.username AS cashier_username, u.role AS cashier_role,
                   u.store_id, c.name AS customer_name, c.current_balance, c.credit_limit
            FROM transactions t
            LEFT JOIN users u ON t.user_id = u.id
            LEFT JOIN customers c ON t.customer_id = c.id
            WHERE t.is_return = TRUE AND t.status = 'completed' AND COALESCE(t.tenant_id, 1) = $1
            ORDER BY t.created_at DESC
        `, [req.user.tenant_id || 1]);

        res.json({ returns: result.rows });
    } catch (err) {
        console.error('Error fetching returns:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Get Sales Summary (Accounts for Returns)
app.get('/api/sales-summary', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });

    try {
        const { startDate, endDate, branchId } = req.query;

        // Build WHERE clause
        let whereClause = 'WHERE t.status = $1';
        let params = ['completed'];
        let paramIndex = 2;

        if (startDate) {
            whereClause += ` AND t.created_at >= $${paramIndex}`;
            params.push(startDate);
            paramIndex++;
        }

        if (endDate) {
            whereClause += ` AND t.created_at <= $${paramIndex}`;
            params.push(endDate);
            paramIndex++;
        }

        if (branchId && req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') {
            whereClause += ` AND t.user_id IN (SELECT id FROM users WHERE store_id = $${paramIndex})`;
            params.push(branchId);
            paramIndex++;
        }

        // Get sales data with returns accounted for
        const query = `
            SELECT 
                COUNT(*) as total_transactions,
                COUNT(CASE WHEN t.is_return = FALSE THEN 1 END) as sales_transactions,
                COUNT(CASE WHEN t.is_return = TRUE THEN 1 END) as return_transactions,
                COALESCE(SUM(CASE WHEN t.is_return = FALSE THEN t.total_amount ELSE 0 END), 0) as gross_sales,
                COALESCE(SUM(CASE WHEN t.is_return = TRUE THEN t.total_amount ELSE 0 END), 0) as returns_amount,
                COALESCE(SUM(CASE WHEN t.is_return = FALSE THEN t.total_amount ELSE 0 END), 0) + 
                COALESCE(SUM(CASE WHEN t.is_return = TRUE THEN t.total_amount ELSE 0 END), 0) as net_sales,
                COALESCE(SUM(t.total_amount), 0) as total_amount
            FROM transactions t
            ${whereClause}
        `;

        const result = await pool.query(query, params);

        // Get top selling products (excluding returns)
        const productsQuery = `
            SELECT 
                p.name,
                SUM(CASE WHEN t.is_return = FALSE THEN (item->>'qty')::numeric ELSE 0 END) as total_sold,
                SUM(CASE WHEN t.is_return = TRUE THEN (item->>'qty')::numeric ELSE 0 END) as total_returned,
                SUM(CASE WHEN t.is_return = FALSE THEN (item->>'qty')::numeric ELSE 0 END) - 
                SUM(CASE WHEN t.is_return = TRUE THEN (item->>'qty')::numeric ELSE 0 END) as net_sold
            FROM transactions t, jsonb_array_elements(t.items) as item
            JOIN products p ON p.barcode = item->>'barcode'
            ${whereClause}
            GROUP BY p.name
            ORDER BY net_sold DESC
            LIMIT 10
        `;

        const productsResult = await pool.query(productsQuery, params);

        res.json({
            summary: result.rows[0],
            topProducts: productsResult.rows
        });

    } catch (err) {
        console.error('Error fetching sales summary:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Mobile Money Payment Endpoints (require live gateway integration)
app.post('/pay/momo', authenticateToken, (req, res) => {
    res.status(501).json({
        success: false,
        message: 'Live MTN MoMo API integration is not active yet. Confirm MoMo payment on your merchant phone and record it manually.'
    });
});

app.get('/pay/momo/status/:id', authenticateToken, (req, res) => {
    res.status(501).json({
        status: 'UNAVAILABLE',
        message: 'Live MTN MoMo status check is not active yet.'
    });
});

// --- DEBUG: Check Database Schema (admin only) ---
app.get('/api/debug/schema/:tableName', authenticateToken, async (req, res) => {
    if (process.env.NODE_ENV === 'production') return res.status(404).json({ message: 'Not found' });
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') {
        return res.status(403).json({ message: 'Unauthorized' });
    }
    try {
        const result = await pool.query(
            "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = $1",
            [req.params.tableName]
        );
        res.json(result.rows);
    } catch (err) { res.status(500).json({ message: 'Error fetching schema' }); }
});

// Helper function to get branch name from user location
async function getBranchNameFromLocation(userLocation, pool) {
    try {
        const branchesRes = await pool.query('SELECT id, name, location FROM branches WHERE deleted_at IS NULL');
        const branches = branchesRes.rows;

        // Check if user location matches any branch name or location
        const match = branches.find(b =>
            b.name === userLocation ||
            b.location === userLocation
        );

        return match ? match.name : userLocation;
    } catch (err) {
        console.error('Error getting branch mapping:', err);
        return userLocation;
    }
}

// --- BRANCH MAPPING ENDPOINT ---
app.get('/api/branch-mapping', authenticateToken, async (req, res) => {
    try {
        const userLocation = req.user.store_location;

        // Get all branches to find the matching one
        const branchesRes = await pool.query('SELECT id, name, location FROM branches WHERE deleted_at IS NULL AND COALESCE(tenant_id, 1) = $1', [req.user.tenant_id || 1]);
        const branches = branchesRes.rows;

        // Try to find a match
        let mappedLocation = userLocation;

        // Check if user location matches any branch name or location
        const match = branches.find(b =>
            b.name === userLocation ||
            b.location === userLocation
        );

        if (match) {
            // Use the branch name for stock lookup (as stored in stock_levels JSON)
            mappedLocation = match.name;
        }

        res.json({
            originalLocation: userLocation,
            mappedLocation: mappedLocation,
            branches: branches.map(b => ({ id: b.id, name: b.name, location: b.location }))
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// --- Role Emulator / Switcher (executive preview tool) ---
app.post('/api/debug/switch-role', authenticateToken, async (req, res) => {
    if (process.env.NODE_ENV === 'production') {
        return res.status(404).json({ message: 'Not found' });
    }
    const { role } = req.body;
    try {
        // Handing out a signed token for an arbitrary role is a privilege-escalation path,
        // so it is restricted to executives and scoped to their own tenant.
        if (req.user.role !== 'ceo' && req.user.role !== 'admin') {
            return res.status(403).json({ message: 'Only CEO or Admin can switch roles' });
        }

        let targetRole = String(role || '').toLowerCase();
        if (targetRole === 'teller') targetRole = 'cashier';
        if (!PAGE_ROLES.ALL_USERS.includes(targetRole)) {
            return res.status(400).json({ message: 'Unknown role' });
        }

        const tenantId = req.user.tenant_id || 1;
        let result = await pool.query(
            "SELECT * FROM users WHERE role = $1 AND tenant_id = $2 AND deleted_at IS NULL LIMIT 1",
            [targetRole, tenantId]
        );

        // Fallback for Manager -> Admin if no manager exists
        if (result.rows.length === 0 && targetRole === 'manager') {
            result = await pool.query(
                "SELECT * FROM users WHERE role = 'admin' AND tenant_id = $1 AND deleted_at IS NULL LIMIT 1",
                [tenantId]
            );
        }

        if (result.rows.length === 0) {
            return res.status(404).json({ message: `No user found for role: ${targetRole}` });
        }

        const user = result.rows[0];
        req.session.user = {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            store_id: user.store_id,
            store_location: user.store_location
        };

        let redirectTo = '/open-shift';
        if (user.role === 'super_admin' || user.role === 'admin' || user.role === 'manager') redirectTo = '/dashboard';
        if (user.role === 'ceo') redirectTo = '/ceo-portal';
        if (user.role === 'storekeeper' || user.role === 'driver') redirectTo = '/operations';

        const token = jwt.sign(req.session.user, JWT_SECRET, { expiresIn: '8h' });
        await logActivity(req, 'DEBUG_SWITCH_ROLE', { targetRole });

        res.json({ success: true, token: tokenForClient(req, req.session.user, token), redirectTo: redirectTo.replace(/^\//, ''), user: req.session.user });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error switching role' });
    }
});

// ============ CEO PORTAL INTELLIGENCE ============

// 1. Executive Financial Pulse (Global View)
app.get('/api/ceo/financials', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });

    const { branch, startDate, endDate } = req.query;

    try {
        const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
        const scope = {
            tenantId: userTenantScope(req),
            branch: branch && branch !== 'All Branches' ? String(branch) : '',
            from: isDay(startDate) && isDay(endDate) ? startDate : today.slice(0, 8) + '01', // this month when no dates are given
            to: isDay(startDate) && isDay(endDate) ? endDate : today
        };
        const rowsOf = async (sql, params) => (await pool.query(sql, params)).rows;
        const topParams = [];
        const topSql = `WITH ${figures.factsCte(figures.saleWhere(topParams, scope))},
            t AS MATERIALIZED (SELECT name, SUM(qty) AS units_sold, ROUND(SUM(revenue), 2) AS revenue FROM l GROUP BY name)
            SELECT 'top' AS list, * FROM (SELECT * FROM t ORDER BY revenue DESC LIMIT ${listRows(req)}) a
            UNION ALL SELECT 'slow', * FROM (SELECT * FROM t ORDER BY units_sold ASC LIMIT ${listRows(req)}) b`;
        const payParams = [];
        const paySql = `SELECT payment_method, payment_splits, total_amount, change_amount FROM transactions t
            WHERE ${figures.saleWhere(payParams, scope)} AND COALESCE(is_return, false) = false AND LOWER(COALESCE(status, '')) IN (${figures.SALE_STATUS_SQL})`;
        // The revenue target is monthly, whatever period is shown
        const monthParams = [];
        const monthSql = `SELECT COALESCE(SUM(total_amount), 0) AS total FROM transactions t
            WHERE ${figures.saleWhere(monthParams, { ...scope, from: today.slice(0, 8) + '01', to: today })} AND LOWER(COALESCE(status, '')) IN (${figures.SALE_STATUS_SQL})`;
        const [fig, productRows, paidRows, monthRows] = await Promise.all([
            figures.profitSummary(rowsOf, scope), rowsOf(topSql, topParams), rowsOf(paySql, payParams), rowsOf(monthSql, monthParams)
        ]);
        // each part of a split payment under its own method
        const paid = {};
        for (const row of paidRows) for (const [k, v] of Object.entries(figures.paymentParts(row))) paid[k] = (paid[k] || 0) + v;
        const paymentStats = Object.entries(paid).filter(([, v]) => v > 0).map(([payment_method, v]) => ({ payment_method, total: figures.round2(v) }));

        // --- NEW: Company Portal Revenue (All Time) ---
        const companyRevRes = await pool.query('SELECT COALESCE(SUM(total_amount), 0) as total FROM sales_invoices WHERE ($1::int IS NULL OR COALESCE(tenant_id, 1) = $1)', [scope.tenantId]);
        const companyRevenue = parseFloat(companyRevRes.rows[0].total) || 0;

        // Total Asset Value (Current Stock * Cost Price)
        let assetValue = 0;
        if (branch && branch !== 'All Branches') {
            // Calculate assets for specific branch using stock_levels JSON
            const assetsRes = await pool.query(`
                SELECT SUM(COALESCE((stock_levels->>$1)::numeric, 0) * cost_price) as asset_value FROM products WHERE deleted_at IS NULL AND ($2::int IS NULL OR COALESCE(tenant_id, 1) = $2)
            `, [branch, scope.tenantId]);
            assetValue = parseFloat(assetsRes.rows[0].asset_value) || 0;
        } else {
            // Global assets
            const assetsRes = await pool.query(`SELECT SUM(GREATEST(stock, 0) * cost_price) as asset_value FROM products WHERE deleted_at IS NULL AND ($1::int IS NULL OR COALESCE(tenant_id, 1) = $1)`, [scope.tenantId]);
            assetValue = parseFloat(assetsRes.rows[0].asset_value) || 0;
        }

        // Active Branches Count
        const branchRes = await pool.query("SELECT COUNT(*) as count FROM branches WHERE deleted_at IS NULL AND ($1::int IS NULL OR COALESCE(tenant_id, 1) = $1)", [scope.tenantId]);
        const branchCount = parseInt(branchRes.rows[0].count || 0);

        // Fetch Monthly Target: this tenant's settings (the main branch's row first), not one global row
        let target = 0; // no invented target: the CEO page shows "No target set"
        const _targetTenant = req.user.tenant_id || 1;
        const targetRes = await pool.query(
            "SELECT monthly_target FROM system_settings WHERE COALESCE(tenant_id, 1) = $1 ORDER BY (branch_id = $2) DESC NULLS LAST, id ASC LIMIT 1",
            [_targetTenant, await mainBranchId(pool, _targetTenant)]
        );
        if (targetRes.rows.length > 0 && targetRes.rows[0].monthly_target) {
            target = parseFloat(targetRes.rows[0].monthly_target);
        }

        await logActivity(req, 'VIEW_CEO_FINANCIALS');
        res.json({
            revenue: Number((fig.charged - fig.refunded).toFixed(2)),
            monthRevenue: Number(monthRows[0].total || 0),
            companyRevenue,
            netSales: fig.net_sales,
            taxCollected: fig.tax,
            cogs: fig.cogs,
            opex: fig.running_costs,
            otherIncome: fig.other_income,
            grossProfit: fig.gross_profit,
            netProfit: fig.net_profit,
            itemsWithoutCost: fig.items_without_cost,
            assetValue,
            branchCount,
            target,
            topProducts: productRows.filter(r => r.list === 'top'),
            slowMoving: productRows.filter(r => r.list === 'slow'),
            paymentStats
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// 1b. Update Monthly Revenue Target
app.post('/api/ceo/target', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    const { target } = req.body;
    const tenantId = req.user.tenant_id || 1;
    try {
        const targetBranchId = await mainBranchId(pool, tenantId);
        await pool.query(`
            INSERT INTO system_settings (branch_id, tenant_id, store_name, currency_symbol, vat_rate, receipt_footer, monthly_target)
            VALUES ($2, $3, 'OKWESIWA CO LTD', '₵ (GHS)', 0.00, 'Thank you!', $1)
            ON CONFLICT (branch_id) DO UPDATE SET monthly_target = $1
        `, [target, targetBranchId, tenantId]);
        await logActivity(req, 'UPDATE_REVENUE_TARGET', { target, branch_id: targetBranchId });
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// 2. Branch Performance Matrix
app.get('/api/ceo/branches', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });

    const { startDate, endDate } = req.query;
    const tenantScope = userTenantScope(req);

    try {
        let whereClause = `LOWER(status) IN (${figures.SALE_STATUS_SQL})`;
        let params = [];

        if (tenantScope !== null) {
            params.push(tenantScope);
            whereClause += ` AND COALESCE(tenant_id, 1) = $${params.length}`;
        }
        if (startDate && endDate) {
            params.push(startDate, endDate);
            whereClause += ` AND created_at >= $${params.length - 1} AND created_at <= $${params.length}::date + INTERVAL '1 day' - INTERVAL '1 second'`;
        } else {
            // this month when no dates are given, like the other figures on the CEO page
            whereClause += " AND created_at >= date_trunc('month', CURRENT_DATE)";
        }

        const result = await pool.query(`
            SELECT 
                COALESCE(store_location, 'Main Branch') as branch,
                COUNT(CASE WHEN is_return = FALSE THEN 1 END) as txn_count,
                SUM(total_amount) as revenue
            FROM transactions
            WHERE ${whereClause}
            GROUP BY store_location
            ORDER BY revenue DESC
        `, params);
        await logActivity(req, 'VIEW_CEO_BRANCHES');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error' });
    }
});

// Comprehensive Branch Revenue, Transaction & Audit Report
app.get('/api/reports/branches-audit', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const today = new Date().toISOString().slice(0, 10);
    const from = (req.query.from && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from)) ? req.query.from : (today.slice(0, 8) + '01');
    const to = (req.query.to && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to)) ? req.query.to : today;
    const { resolveScopedBranch } = require('./services/branches');
    const branchFilter = (await resolveScopedBranch(pool, req.user, req.query.branch)) || '';
    const tenantScope = userTenantScope(req);

    try {
        const bParams = [];
        let bWhere = 'deleted_at IS NULL';
        if (tenantScope !== null) {
            bParams.push(tenantScope);
            bWhere += ` AND COALESCE(tenant_id, 1) = $${bParams.length}`;
        }
        if (branchFilter) {
            bParams.push(branchFilter);
            bWhere += ` AND LOWER(name) = LOWER($${bParams.length})`;
        }

        const tParams = [`${from} 00:00:00`, `${to} 23:59:59.999`];
        let tWhere = 't.created_at >= $1 AND t.created_at <= $2';
        if (tenantScope !== null) {
            tParams.push(tenantScope);
            tWhere += ` AND COALESCE(t.tenant_id, 1) = $${tParams.length}`;
        }
        if (branchFilter) {
            tParams.push(branchFilter);
            tWhere += ` AND LOWER(COALESCE(NULLIF(t.store_location, ''), '${DEFAULT_BRANCH_NAME.replace(/'/g, "''")}')) = LOWER($${tParams.length})`;
        }

        const eParams = [`${from} 00:00:00`, `${to} 23:59:59.999`];
        let eWhere = 'COALESCE(e.expense_date::timestamptz, e.created_at) >= $1 AND COALESCE(e.expense_date::timestamptz, e.created_at) <= $2';
        if (tenantScope !== null) {
            eParams.push(tenantScope);
            eWhere += ` AND COALESCE(e.tenant_id, 1) = $${eParams.length}`;
        }
        if (branchFilter) {
            eParams.push(branchFilter);
            eWhere += ` AND LOWER(COALESCE(NULLIF(e.store_location, ''), '${DEFAULT_BRANCH_NAME.replace(/'/g, "''")}')) = LOWER($${eParams.length})`;
        }

        const aParams = [`${from} 00:00:00`, `${to} 23:59:59.999`];
        let aWhere = 'a.created_at >= $1 AND a.created_at <= $2';
        if (tenantScope !== null) {
            aParams.push(tenantScope);
            aWhere += ` AND COALESCE(a.tenant_id, 1) = $${aParams.length}`;
        }

        const [branchesRes, txnsRes, expRes, auditRes] = await Promise.all([
            pool.query(`SELECT id, name, location, phone, manager, COALESCE(status, 'Active') AS status, is_main FROM branches WHERE ${bWhere} ORDER BY is_main DESC, name ASC`, bParams),
            pool.query(`
                SELECT t.id, t.receipt_number, t.created_at,
                       COALESCE(NULLIF(t.store_location, ''), '') AS branch,
                       COALESCE(u.name, u.username, 'Staff') AS cashier_name,
                       COALESCE(t.customer_name, 'Walk-in Customer') AS customer_name,
                       COALESCE(t.payment_method, 'Cash') AS payment_method,
                       t.payment_splits, t.change_amount,
                       COALESCE(t.total_amount, 0) AS total_amount,
                       COALESCE(t.paid_amount, 0) AS paid_amount,
                       COALESCE(t.balance_due, 0) AS balance_due,
                       COALESCE(t.discount_amount, 0) AS discount_amount,
                       t.tax_breakdown,
                       COALESCE(t.status, 'completed') AS status,
                       COALESCE(t.is_return, FALSE) AS is_return
                FROM transactions t
                LEFT JOIN users u ON u.id = t.user_id
                WHERE ${tWhere}
                ORDER BY t.created_at DESC
            `, tParams),
            pool.query(`
                SELECT COALESCE(NULLIF(e.store_location, ''), '') AS branch,
                       COUNT(*)::int AS expense_count,
                       COALESCE(SUM(${figures.EXPENSE_AMOUNT_SQL}), 0) AS expense_total
                FROM expenses e
                WHERE ${eWhere}
                GROUP BY COALESCE(NULLIF(e.store_location, ''), '')
            `, eParams).catch(() => ({ rows: [] })),
            pool.query(`
                SELECT a.id, a.created_at, COALESCE(u.name, u.username, 'System') AS username,
                       COALESCE(u.role, '') AS role, a.action, a.details, COALESCE(a.ip_address, '') AS ip_address
                FROM activity_logs a
                LEFT JOIN users u ON u.id = a.user_id
                WHERE ${aWhere}
                ORDER BY a.created_at DESC
                LIMIT 200
            `, aParams).catch(() => ({ rows: [] }))
        ]);

        const fallbackBranch = DEFAULT_BRANCH_NAME;
        const branchMap = new Map();
        const ensureBranch = (name, meta = {}) => {
            const key = String(name || fallbackBranch).trim() || fallbackBranch;
            const lower = key.toLowerCase();
            if (!branchMap.has(lower)) {
                branchMap.set(lower, {
                    branch: key,
                    location: meta.location || '',
                    manager: meta.manager || '—',
                    status: meta.status || 'Active',
                    txn_count: 0,
                    gross_revenue: 0,
                    return_count: 0,
                    return_amount: 0,
                    void_count: 0,
                    void_amount: 0,
                    net_revenue: 0,
                    discount_total: 0,
                    tax_total: 0,
                    paid_total: 0,
                    balance_due: 0,
                    cash_total: 0,
                    momo_total: 0,
                    card_total: 0,
                    bank_total: 0,
                    credit_total: 0,
                    expense_count: 0,
                    expense_total: 0,
                    net_contribution: 0,
                    avg_ticket: 0,
                    share_pct: 0,
                    cashiers: new Set()
                });
            }
            return branchMap.get(lower);
        };

        for (const b of branchesRes.rows) {
            ensureBranch(b.name, b);
        }

        const extractTax = (tb) => {
            if (!tb) return 0;
            try {
                const obj = typeof tb === 'string' ? JSON.parse(tb) : tb;
                if (typeof obj === 'number') return obj;
                if (Array.isArray(obj)) {
                    return obj.reduce((s, item) => {
                        if (item && typeof item === 'object') {
                            return s + (Number(item.amount ?? item.value ?? item.tax ?? 0) || 0);
                        }
                        return s + (Number(item) || 0);
                    }, 0);
                }
                if (obj && typeof obj === 'object') {
                    if (obj.total != null) return Number(obj.total) || 0;
                    if (obj.totalTax != null) return Number(obj.totalTax) || 0;
                    return Object.values(obj).reduce((s, v) => s + (Number(v) || 0), 0);
                }
            } catch (_) { }
            return 0;
        };

        const addPaymentBucket = (row, method, amt) => {
            const m = String(method || 'Cash').toLowerCase();
            if (m.includes('momo') || m.includes('mobile')) row.momo_total += amt;
            else if (m.includes('card') || m.includes('pos') || m.includes('visa')) row.card_total += amt;
            else if (m.includes('bank') || m.includes('transfer') || m.includes('cheque')) row.bank_total += amt;
            else if (m.includes('credit') || m.includes('invoice')) row.credit_total += amt;
            else row.cash_total += amt;
        };

        const detailTransactions = [];
        for (const t of txnsRes.rows) {
            const entry = ensureBranch(t.branch);
            const st = String(t.status || 'completed').toLowerCase();
            const amt = Number(t.total_amount || 0);
            const disc = Number(t.discount_amount || 0);
            const tax = extractTax(t.tax_breakdown);
            const paid = Number(t.paid_amount || 0);
            const due = Number(t.balance_due || 0);

            if (st === 'void' || st === 'voided' || st === 'cancelled' || st === 'deleted') {
                entry.void_count += 1;
                entry.void_amount += Math.abs(amt);
            } else if (t.is_return || st === 'refunded' || st === 'returned') {
                entry.return_count += 1;
                entry.return_amount += Math.abs(amt);
            } else if (figures.isSaleStatus(st)) {
                entry.txn_count += 1;
                entry.gross_revenue += amt;
                entry.discount_total += disc;
                entry.tax_total += tax;
                entry.paid_total += Math.max(0, amt - due);
                entry.balance_due += due;
                if (t.cashier_name) entry.cashiers.add(t.cashier_name);

                let usedSplits = false;
                if (t.payment_splits) {
                    try {
                        const splits = typeof t.payment_splits === 'string' ? JSON.parse(t.payment_splits) : t.payment_splits;
                        if (Array.isArray(splits) && splits.length) {
                            // change handed back came out of the cash; an unpaid balance is credit
                            let change = Math.max(0, Number(t.change_amount || 0));
                            let entered = 0;
                            for (const sp of splits) {
                                const method = sp.method || sp.type;
                                let part = Number(sp.amount || 0);
                                if (/cash/i.test(String(method || 'cash'))) { const back = Math.min(part, change); part -= back; change -= back; }
                                entered += part;
                                addPaymentBucket(entry, method, part);
                            }
                            if (amt - entered > 0.009) entry.credit_total += amt - entered;
                            usedSplits = true;
                        }
                    } catch (_) { }
                }
                if (!usedSplits) addPaymentBucket(entry, t.payment_method, amt);
            }

            if (detailTransactions.length < 500) {
                detailTransactions.push({
                    id: t.id,
                    receipt_number: t.receipt_number || `#${t.id}`,
                    created_at: t.created_at,
                    branch: t.branch,
                    cashier_name: t.cashier_name,
                    customer_name: t.customer_name,
                    payment_method: t.payment_method,
                    discount_amount: disc,
                    tax_amount: Number(tax.toFixed(2)),
                    total_amount: amt,
                    paid_amount: paid > 0 ? paid : Math.max(0, amt - due),
                    balance_due: due,
                    status: t.is_return ? 'Return' : t.status
                });
            }
        }

        for (const e of expRes.rows) {
            const entry = ensureBranch(e.branch);
            entry.expense_count += Number(e.expense_count || 0);
            entry.expense_total += Number(e.expense_total || 0);
        }

        const branches = Array.from(branchMap.values()).map(b => {
            const netRev = b.gross_revenue - b.return_amount;
            const netContrib = netRev - b.expense_total;
            return {
                branch: b.branch,
                location: b.location,
                manager: b.manager,
                status: b.status,
                txn_count: b.txn_count,
                gross_revenue: Number(b.gross_revenue.toFixed(2)),
                return_count: b.return_count,
                return_amount: Number(b.return_amount.toFixed(2)),
                void_count: b.void_count,
                void_amount: Number(b.void_amount.toFixed(2)),
                net_revenue: Number(netRev.toFixed(2)),
                discount_total: Number(b.discount_total.toFixed(2)),
                tax_total: Number(b.tax_total.toFixed(2)),
                paid_total: Number(b.paid_total.toFixed(2)),
                balance_due: Number(b.balance_due.toFixed(2)),
                cash_total: Number(b.cash_total.toFixed(2)),
                momo_total: Number(b.momo_total.toFixed(2)),
                card_total: Number(b.card_total.toFixed(2)),
                bank_total: Number(b.bank_total.toFixed(2)),
                credit_total: Number(b.credit_total.toFixed(2)),
                expense_count: b.expense_count,
                expense_total: Number(b.expense_total.toFixed(2)),
                net_contribution: Number(netContrib.toFixed(2)),
                avg_ticket: b.txn_count > 0 ? Number((netRev / b.txn_count).toFixed(2)) : 0,
                active_cashiers: b.cashiers.size,
                share_pct: 0
            };
        }).sort((a, b) => b.net_revenue - a.net_revenue);

        const totalNetRev = branches.reduce((s, b) => s + b.net_revenue, 0);
        branches.forEach((b, idx) => {
            b.rank = idx + 1;
            b.share_pct = totalNetRev > 0 ? Number(((b.net_revenue / totalNetRev) * 100).toFixed(1)) : 0;
        });

        const totalTxns = branches.reduce((s, b) => s + b.txn_count, 0);
        const totalGross = branches.reduce((s, b) => s + b.gross_revenue, 0);
        const totalReturns = branches.reduce((s, b) => s + b.return_amount, 0);
        const totalReturnCount = branches.reduce((s, b) => s + b.return_count, 0);
        const totalVoids = branches.reduce((s, b) => s + b.void_count, 0);
        const totalTax = branches.reduce((s, b) => s + b.tax_total, 0);
        const totalDiscount = branches.reduce((s, b) => s + b.discount_total, 0);
        const totalExpenses = branches.reduce((s, b) => s + b.expense_total, 0);
        const totalDue = branches.reduce((s, b) => s + b.balance_due, 0);
        const top = branches[0] || null;

        await logActivity(req, 'GENERATE_BRANCH_AUDIT_REPORT', { from, to, branch: branchFilter || 'All Branches', branch_count: branches.length });

        res.json({
            summary: {
                period_from: from,
                period_to: to,
                branch_filter: branchFilter || 'All Branches',
                generated_at: new Date().toISOString(),
                total_branches: branches.length,
                total_txns: totalTxns,
                gross_revenue: Number(totalGross.toFixed(2)),
                return_count: totalReturnCount,
                return_amount: Number(totalReturns.toFixed(2)),
                void_count: totalVoids,
                net_revenue: Number(totalNetRev.toFixed(2)),
                total_tax: Number(totalTax.toFixed(2)),
                total_discount: Number(totalDiscount.toFixed(2)),
                total_expenses: Number(totalExpenses.toFixed(2)),
                balance_due: Number(totalDue.toFixed(2)),
                net_contribution: Number((totalNetRev - totalExpenses).toFixed(2)),
                avg_ticket: totalTxns > 0 ? Number((totalNetRev / totalTxns).toFixed(2)) : 0,
                top_branch: top ? top.branch : '—',
                top_branch_revenue: top ? top.net_revenue : 0
            },
            branches,
            transactions: detailTransactions,
            audit_logs: auditRes.rows
        });
    } catch (err) {
        console.error('GET /api/reports/branches-audit error:', err);
        res.status(500).json({ message: 'Failed to generate branch audit report' });
    }
});

// 3. Risk & Audit Radar
app.get('/api/ceo/risks', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });

    try {
        const risks = [];
        const tenantScope = userTenantScope(req);

        // Risk: Low Stock Only
        const lowStockRes = tenantScope !== null
            ? await pool.query(`SELECT COUNT(*) as count FROM products WHERE deleted_at IS NULL AND stock <= reorder_level AND tenant_id = $1`, [tenantScope])
            : await pool.query(`SELECT COUNT(*) as count FROM products WHERE deleted_at IS NULL AND stock <= reorder_level`);

        if (parseInt(lowStockRes.rows[0].count) > 0) {
            risks.push({ type: 'Stockout Risk', message: `${lowStockRes.rows[0].count} items are critically low on stock.`, severity: 'high' });
        }

        await logActivity(req, 'VIEW_CEO_RISKS');
        res.json(risks);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// 4. Analytics Trend: goods sales and their real cost for the chosen period, or the last 7 days
app.get('/api/ceo/analytics/trend', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
        const dated = isDay(req.query.startDate) && isDay(req.query.endDate);
        const branch = String(req.query.branch || '').trim();
        const day = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
        res.json(await figures.salesTrend(async (sql, params) => (await pool.query(sql, params)).rows, {
            tenantId: userTenantScope(req),
            branch: branch && branch !== 'All Branches' ? branch : '',
            from: dated ? req.query.startDate : day(Date.now() - 6 * 86400000),
            to: dated ? req.query.endDate : day(Date.now())
        }));
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Server error" });
    }
});

// 5. Pending Credit Approvals
app.get('/api/ceo/approvals/credit-customers', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const result = await pool.query(`
            SELECT c.*, u.name as created_by_name, u.store_location as branch,
            CASE 
                WHEN c.pending_credit_limit IS NOT NULL THEN 'Limit Increase' 
                ELSE 'New Account' 
            END as request_type
            FROM customers c
            LEFT JOIN users u ON c.created_by = u.id
            WHERE c.status = 'Pending' OR c.pending_credit_limit IS NOT NULL
            ORDER BY c.created_at DESC
        `);
        await logActivity(req, 'VIEW_CEO_APPROVALS_PENDING');
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Server error" });
    }
});

// 5b. Credit Approval History
app.get('/api/ceo/approvals/history', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const result = await pool.query("SELECT * FROM customers WHERE status IN ('Active', 'Rejected') AND deleted_at IS NULL ORDER BY created_at DESC");
        await logActivity(req, 'VIEW_CEO_APPROVALS_HISTORY');
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Server error" });
    }
});


// 6. Approve Credit Customer
app.post('/api/ceo/approvals/credit-customers/:id/approve', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const { id } = req.params;
        const tenantScope = userTenantScope(req);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            if (tenantScope !== null) {
                await client.query('UPDATE customers SET credit_limit = COALESCE(pending_credit_limit, credit_limit), pending_credit_limit = NULL WHERE id = $1 AND tenant_id = $2 AND pending_credit_limit IS NOT NULL', [id, tenantScope]);
                await client.query("UPDATE customers SET status = 'Active' WHERE id = $1 AND tenant_id = $2 AND status = 'Pending'", [id, tenantScope]);
            } else {
                await client.query('UPDATE customers SET credit_limit = COALESCE(pending_credit_limit, credit_limit), pending_credit_limit = NULL WHERE id = $1 AND pending_credit_limit IS NOT NULL', [id]);
                await client.query("UPDATE customers SET status = 'Active' WHERE id = $1 AND status = 'Pending'", [id]);
            }
            await client.query('COMMIT');
        } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }

        await logActivity(req, 'APPROVE_CREDIT_CUSTOMER', { customerId: id });
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Server error" });
    }
});

// 7. Reject Credit Customer
app.post('/api/ceo/approvals/credit-customers/:id/reject', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const { id } = req.params;
        const tenantScope = userTenantScope(req);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            if (tenantScope !== null) {
                await client.query('UPDATE customers SET pending_credit_limit = NULL WHERE id = $1 AND tenant_id = $2', [id, tenantScope]);
                await client.query("UPDATE customers SET status = 'Rejected' WHERE id = $1 AND tenant_id = $2 AND status = 'Pending'", [id, tenantScope]);
            } else {
                await client.query('UPDATE customers SET pending_credit_limit = NULL WHERE id = $1', [id]);
                await client.query("UPDATE customers SET status = 'Rejected' WHERE id = $1 AND status = 'Pending'", [id]);
            }
            await client.query('COMMIT');
        } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }

        await logActivity(req, 'REJECT_CREDIT_CUSTOMER', { customerId: id });
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Server error" });
    }
});

// 12. Peak Sales Hours (New)
app.get('/api/ceo/analytics/peak-hours', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const tenantScope = userTenantScope(req);
        const todayIso = (() => {
            try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
            catch (_) { return new Date().toISOString().slice(0, 10); }
        })();
        const rawFrom = String(req.query.startDate || req.query.from || '').trim();
        const rawTo = String(req.query.endDate || req.query.to || '').trim();
        const fromD = /^\d{4}-\d{2}-\d{2}$/.test(rawFrom) ? rawFrom : todayIso.slice(0, 8) + '01'; // this month when no dates are given
        const toD = /^\d{4}-\d{2}-\d{2}$/.test(rawTo) ? rawTo : todayIso;
        const branch = String(req.query.branch || '').trim();
        const tParams = [`${fromD} 00:00:00`, `${toD} 23:59:59.999`];
        let where = "LOWER(COALESCE(status,'')) IN ('completed', 'part-paid') AND COALESCE(is_return, false) = false AND created_at >= $1 AND created_at <= $2";
        if (tenantScope !== null) {
            tParams.push(tenantScope);
            where += ` AND COALESCE(tenant_id, 1) = $${tParams.length}`;
        }
        if (branch && branch !== 'All Branches') {
            tParams.push(branch);
            where += ` AND LOWER(COALESCE(store_location, '')) = LOWER($${tParams.length})`;
        }
        const result = await pool.query(`
            SELECT EXTRACT(HOUR FROM created_at) as hour, COUNT(*) as count, SUM(total_amount) as revenue
            FROM transactions
            WHERE ${where}
            GROUP BY hour
            ORDER BY hour
        `, tParams);
        await logActivity(req, 'VIEW_CEO_PEAK_HOURS');
        res.json(result.rows);
    } catch (err) { res.status(500).json({ message: "Server error" }); }
});

// 13. High Value Transactions (New)
app.get('/api/ceo/transactions/high-value', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const tenantScope = userTenantScope(req);
        const todayIso = (() => {
            try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
            catch (_) { return new Date().toISOString().slice(0, 10); }
        })();
        const rawFrom = String(req.query.startDate || req.query.from || '').trim();
        const rawTo = String(req.query.endDate || req.query.to || '').trim();
        const fromD = /^\d{4}-\d{2}-\d{2}$/.test(rawFrom) ? rawFrom : todayIso.slice(0, 8) + '01'; // this month when no dates are given
        const toD = /^\d{4}-\d{2}-\d{2}$/.test(rawTo) ? rawTo : todayIso;
        const branch = String(req.query.branch || '').trim();
        const tParams = [`${fromD} 00:00:00`, `${toD} 23:59:59.999`];
        let where = "LOWER(COALESCE(t.status,'')) IN ('completed', 'part-paid') AND COALESCE(t.is_return, false) = false AND t.created_at >= $1 AND t.created_at <= $2";
        if (tenantScope !== null) {
            tParams.push(tenantScope);
            where += ` AND COALESCE(t.tenant_id, 1) = $${tParams.length}`;
        }
        if (branch && branch !== 'All Branches') {
            tParams.push(branch);
            where += ` AND LOWER(COALESCE(t.store_location, '')) = LOWER($${tParams.length})`;
        }
        const result = await pool.query(`
            SELECT t.*,
                   CASE WHEN u.id IS NOT NULL THEN COALESCE(u.name, u.username, 'Staff') || ' (@' || COALESCE(u.username, SPLIT_PART(u.email, '@', 1)) || ' · ' || UPPER(COALESCE(u.role, 'staff')) || ')' ELSE NULL END as cashier_name,
                   u.username as cashier_username, u.role as cashier_role
            FROM transactions t
            LEFT JOIN users u ON t.user_id = u.id
            WHERE ${where}
            ORDER BY t.total_amount DESC
            LIMIT ${listRows(req)}
        `, tParams);
        if (listRows(req) > 5) for (const t of result.rows) { delete t.items; delete t.delivery_info; delete t.tax_breakdown; }
        await logActivity(req, 'VIEW_CEO_HIGH_VALUE_TXNS');
        res.json(result.rows);
    } catch (err) { res.status(500).json({ message: "Server error" }); }
});

// 8. Staff Performance
app.get('/api/ceo/staff-performance', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        // The chosen dates, or this month
        const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
        const dated = isDay(req.query.startDate) && isDay(req.query.endDate);
        const branch = String(req.query.branch || '').trim();
        const params = [];
        const where = figures.saleWhere(params, {
            tenantId: userTenantScope(req), branch: branch && branch !== 'All Branches' ? branch : '',
            from: dated ? req.query.startDate : today.slice(0, 8) + '01', to: dated ? req.query.endDate : today
        });
        const result = await pool.query(`
            SELECT u.name, COUNT(*) FILTER (WHERE COALESCE(t.is_return, false) = false) AS transactions, SUM(t.total_amount) AS sales
            FROM transactions t JOIN users u ON u.id = t.user_id
            WHERE ${where} AND LOWER(COALESCE(t.status, '')) IN (${figures.SALE_STATUS_SQL})
            GROUP BY u.id, u.name
            ORDER BY sales DESC
            LIMIT 10
        `, params);

        // High: at or above the average of the staff listed
        const average = result.rows.reduce((sum, r) => sum + Number(r.sales || 0), 0) / (result.rows.length || 1);
        const staff = result.rows.map(r => ({
            name: r.name,
            transactions: r.transactions,
            sales: r.sales || 0,
            performance: Number(r.sales || 0) >= average ? 'High' : 'Normal'
        }));

        const countRes = await pool.query("SELECT COUNT(*) FROM users WHERE status = 'Active' AND deleted_at IS NULL");

        await logActivity(req, 'VIEW_CEO_STAFF_PERFORMANCE');
        res.json({ staff, headcount: countRes.rows[0].count });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Server error" });
    }
});

// 9. Low Stock (CEO View)
app.get('/api/ceo/inventory/low-stock', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const result = await pool.query(`
            SELECT name, stock, reorder_level 
            FROM products 
            WHERE deleted_at IS NULL AND tenant_id = $1 AND stock <= reorder_level 
            ORDER BY stock ASC 
            LIMIT 10
        `, [req.user.tenant_id]);
        await logActivity(req, 'VIEW_CEO_LOW_STOCK');
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Server error" });
    }
});

// ============ CEO: Aggregation endpoints (paged, branch-aware) ============

// GET /api/ceo/suppliers?branch=&limit=&offset=
app.get('/api/ceo/suppliers', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const { branch, limit = 50, offset = 0 } = req.query;
        const lim = Math.min(parseInt(limit) || 50, 100);
        const off = parseInt(offset) || 0;

        let params = [];
        let where = '';
        if (branch && branch !== 'All Branches') {
            // try resolve branch id by name or location
            const branchRes = await pool.query('SELECT id FROM branches WHERE name = $1 OR location = $1 LIMIT 1', [branch]);
            if (branchRes.rows.length > 0) {
                params.push(branchRes.rows[0].id);
                where = 'WHERE s.branch_id = $1';
            } else {
                // fallback to no-match
                where = 'WHERE 1=0';
            }
        }

        const q = `SELECT s.id, s.name, s.contact_person, s.phone, s.email, s.address, s.branch_id FROM suppliers s ${where} ORDER BY s.name LIMIT ${lim} OFFSET ${off}`;
        const result = await pool.query(q, params);
        const data = { items: result.rows, count: result.rowCount };

        await logActivity(req, 'VIEW_CEO_SUPPLIERS', { branch });
        res.json(data);
    } catch (e) { console.error(e); res.status(500).json({ message: 'Server error' }); }
});

// GET /api/ceo/purchase-orders?branch=&status=&limit=&offset=
app.get('/api/ceo/purchase-orders', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const { branch, status, limit = 50, offset = 0 } = req.query;
        const lim = Math.min(parseInt(limit) || 50, 200);
        const off = parseInt(offset) || 0;

        const params = [];
        let whereClauses = [];
        if (status) { params.push(status); whereClauses.push(`po.status = $${params.length}`); }
        if (branch && branch !== 'All Branches') {
            const branchRes = await pool.query('SELECT id FROM branches WHERE name = $1 OR location = $1 LIMIT 1', [branch]);
            if (branchRes.rows.length > 0) { params.push(branchRes.rows[0].id); whereClauses.push(`po.branch_id = $${params.length}`); }
            else whereClauses.push('1=0');
        }

        const where = whereClauses.length ? ('WHERE ' + whereClauses.join(' AND ')) : '';
        const q = `SELECT po.id, po.supplier_id, po.total_amount, po.status, po.created_at, s.name as supplier_name, po.branch_id, b.name as branch_name FROM purchase_orders po LEFT JOIN suppliers s ON po.supplier_id = s.id LEFT JOIN branches b ON po.branch_id = b.id ${where} ORDER BY po.created_at DESC LIMIT ${lim} OFFSET ${off}`;
        const result = await pool.query(q, params);
        const data = { items: result.rows, count: result.rowCount };

        await logActivity(req, 'VIEW_CEO_POS', { branch, status });
        res.json(data);
    } catch (e) { console.error(e); res.status(500).json({ message: 'Server error' }); }
});

// GET /api/ceo/top-products?branch=&start=&end=&limit=
app.get('/api/ceo/top-products', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const { branch, start, end, limit = 10 } = req.query;
        const lim = Math.min(parseInt(limit) || 10, 100);
        const startDate = start || (new Date(new Date().getFullYear(), new Date().getMonth(), 1)).toISOString();
        const endDate = end || new Date().toISOString();

        const params = [startDate, endDate];
        let branchFilter = '';
        if (branch && branch !== 'All Branches') {
            params.push(branch);
            branchFilter = `AND t.store_location = $${params.length}`;
        }
        const q = `
            WITH ${figures.factsCte(`t.created_at BETWEEN $1 AND $2 ${branchFilter}`)}
            SELECT name, SUM(qty) as qty, ROUND(SUM(revenue), 2) as revenue FROM l
            GROUP BY name
            ORDER BY revenue DESC
            LIMIT ${lim}
        `;
        const result = await pool.query(q, params);
        const data = { items: result.rows };

        await logActivity(req, 'VIEW_CEO_TOP_PRODUCTS', { branch, start: startDate, end: endDate });
        res.json(data);
    } catch (e) { console.error(e); res.status(500).json({ message: 'Server error' }); }
});

// GET /api/ceo/branch-performance?start=&end=&limit=
app.get('/api/ceo/branch-performance', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    try {
        const { start, end, limit = 50 } = req.query;
        const lim = Math.min(parseInt(limit) || 50, 500);
        const startDate = start || (new Date(new Date().getFullYear(), new Date().getMonth(), 1)).toISOString();
        const endDate = end || new Date().toISOString();

        const q = `
            SELECT COALESCE(store_location, 'Main Branch') as branch, COUNT(CASE WHEN is_return = FALSE THEN 1 END) as txn_count, SUM(total_amount) as revenue
            FROM transactions
            WHERE LOWER(status) IN (${figures.SALE_STATUS_SQL}) AND created_at BETWEEN $1 AND $2
            GROUP BY store_location
            ORDER BY revenue DESC
            LIMIT ${lim}
        `;
        const result = await pool.query(q, [startDate, endDate]);
        const data = result.rows;

        await logActivity(req, 'VIEW_CEO_BRANCH_PERFORMANCE', { start: startDate, end: endDate });
        res.json(data);
    } catch (e) { console.error(e); res.status(500).json({ message: 'Server error' }); }
});

// Create Transaction Endpoint
app.post('/api/transactions', authenticateToken, async (req, res) => {
    if (!req.user) return res.status(401).json({ message: 'Not authenticated' });
    if (!req.body) return res.status(400).json({ message: 'Invalid request: No body provided' });

    const idempotencyKey = req.headers['x-idempotency-key'] || req.body?.idempotencyKey;

    const { items, total, refundAmount, paymentMethod, promoCode, discount, customerId, taxBreakdown, status, isReturn, originalTransactionId, returnItems } = req.body;
    const tenantId = req.user.tenant_id || 1;
    let scopedIdemKey = idempotencyKey ? `${tenantId}:${String(idempotencyKey)}` : null;

    // The sign-in cookie is shared by every tab. If someone else signed in on another tab, this till would
    // record its sales under them, so stop and say so.
    const tillUser = req.headers['x-till-user'];
    if (tillUser && String(tillUser) !== String(req.user.id)) {
        return res.status(403).json({ message: `This browser is now signed in as ${req.user.name || 'another user'}. Refresh the page and sign in again before selling.`, code: 'USER_CHANGED' });
    }

    if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ message: 'Invalid request: items must be a non-empty array' });
    }
    if (typeof total !== 'number' || !Number.isFinite(total) || (!isReturn && total < 0)) {
        return res.status(400).json({ message: 'Invalid request: total must be a valid number' });
    }
    if (isReturn) {
        const userRole = (req.user.role || '').toLowerCase();
        if (!MANAGER_ROLES.includes(userRole)) {
            return res.status(403).json({ message: 'Returns require Manager or CEO approval' });
        }
        if (!originalTransactionId) {
            return res.status(400).json({ message: 'Returns must reference an original transaction' });
        }
        // Returns go through /api/pos/returns, which checks what was sold and what was already returned.
        // Only a till page opened before that change still sends them here.
        return res.status(400).json({ message: 'Refresh the till page, then process the return again.' });
    }

    try {
        const client = await pool.connect();
        let released = false;
        try {
            await client.query('BEGIN');

            if (scopedIdemKey) {
                // What is being sold. A resend of the same sale has the same items; the same key with other
                // items is a different sale and must be recorded, never answered as "already saved".
                const fingerprint = crypto.createHash('sha256').update(JSON.stringify(
                    items.map(i => `${i.barcode || i.id || i.name || ''}|${Number(i.qty ?? i.quantity ?? 0)}`).sort()
                )).digest('hex').slice(0, 32);
                const claimKey = () => client.query(
                    `INSERT INTO idempotency_claims (key, user_id, fingerprint) VALUES ($1, $2, $3)
                     ON CONFLICT (key) DO NOTHING RETURNING key`,
                    [scopedIdemKey, req.user.id, fingerprint]
                );
                const readClaim = () => client.query(
                    'SELECT receipt_number, transaction_id, fingerprint FROM idempotency_claims WHERE key = $1',
                    [scopedIdemKey]
                );
                let claim = await claimKey();
                let prior = claim.rows.length === 0 ? await readClaim() : null;
                if (prior && prior.rows[0]?.fingerprint && prior.rows[0].fingerprint !== fingerprint) {
                    scopedIdemKey = `${scopedIdemKey}:${fingerprint}`;
                    claim = await claimKey();
                    prior = claim.rows.length === 0 ? await readClaim() : null;
                }
                if (claim.rows.length === 0) {
                    await client.query('ROLLBACK');
                    return res.json({
                        success: true,
                        receiptNumber: prior.rows[0]?.receipt_number || null,
                        transactionId: prior.rows[0]?.transaction_id || null,
                        isReplay: true
                    });
                }
            }

            // Convert customerId to integer if provided (scoped to tenant)
            const parsedCustomerId = customerId ? parseInt(customerId) : null;
            let customerName = null;
            if (parsedCustomerId) {
                const cRes = await client.query('SELECT name FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL', [parsedCustomerId, tenantId]);
                if (cRes.rows.length > 0) customerName = cRes.rows[0].name;
            }

            // 1. Verify products exist, enforce non-negative stock & compute server-authoritative prices
            const computeWarrantyExpiry = (dur, type) => {
                const n = Number(dur || 0);
                if (!Number.isFinite(n) || n <= 0) return null;
                const d = new Date();
                if (type === 'Days') d.setDate(d.getDate() + n);
                else if (type === 'Years') d.setFullYear(d.getFullYear() + n);
                else d.setMonth(d.getMonth() + n);
                return d.toISOString();
            };
            let serverSubtotal = 0;
            const verifiedItems = [];
            for (const item of items) {
                const qty = Number(item.qty);
                if (!item.barcode || !Number.isFinite(qty) || qty <= 0) {
                    await client.query('ROLLBACK');
                    return res.status(400).json({ message: 'Each item must have a valid barcode and positive quantity' });
                }
                const pRes = await client.query('SELECT * FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE', [item.barcode, tenantId]);
                if (pRes.rows.length === 0) {
                    await client.query('ROLLBACK');
                    return res.status(400).json({ message: `Product ${item.name || item.barcode} is no longer in the system. Remove it and add it again.` });
                }
                const prod = pRes.rows[0];
                if (!isReturn) {
                    const totalAvail = Number(prod.stock || 0);
                    if (totalAvail <= 0 || qty > totalAvail) {
                        await client.query('ROLLBACK');
                        return res.status(400).json({ message: `Insufficient stock for ${prod.name} (Available: ${Math.max(0, totalAvail)}, Requested: ${qty}). Negative stock sales are not allowed.` });
                    }
                }
                const callerRoleLc = (req.user.role || '').toLowerCase();
                const rawOverride = item.price_override !== undefined ? item.price_override : item.price;
                const canOverridePrice = callerRoleLc === 'super_admin' && !isReturn && rawOverride !== undefined && rawOverride !== null && rawOverride !== '' && Number.isFinite(Number(rawOverride)) && Number(rawOverride) >= 0;
                const unitPrice = canOverridePrice ? Number(Number(rawOverride).toFixed(4)) : Number(prod.price || 0);
                serverSubtotal += unitPrice * qty;
                const wId = item.warranty_id !== undefined ? item.warranty_id : (prod.warranty_id || null);
                const wName = item.warranty_name !== undefined ? String(item.warranty_name || '') : String(prod.warranty_name || '');
                const wDur = Number(item.warranty_duration !== undefined ? item.warranty_duration : (prod.warranty_duration || 0));
                const wType = item.warranty_duration_type || prod.warranty_duration_type || 'Months';
                const wExpires = (!isReturn && wDur > 0 && wName) ? computeWarrantyExpiry(wDur, wType) : null;
                verifiedItems.push({
                    ...item,
                    id: prod.id,
                    name: prod.name,
                    qty,
                    unit: item.unit || item.unit_name || prod.selling_unit || 'Pc',
                    price: unitPrice,
                    // cost on the day of the sale: a later change of cost price must not change past profit
                    unit_cost: Number(prod.cost_price || 0),
                    // this sale prices and takes stock by the single unit
                    unit_factor: isReturn ? (Number(item.unit_factor || 1) || 1) : 1,
                    warranty_id: wId || null,
                    warranty_name: wExpires ? wName : '',
                    warranty_duration: wExpires ? wDur : 0,
                    warranty_duration_type: wExpires ? wType : '',
                    warranty_expires_at: wExpires,
                    serial_no: item.serial_no ? String(item.serial_no).trim() : ''
                });
            }

            const safeDiscount = Math.max(0, Number(discount || 0));
            const role = (req.user.role || '').toLowerCase();
            const capPct = (role === 'super_admin' || role === 'ceo' || role === 'admin') ? 100 : (MANAGER_ROLES.includes(role) ? 20 : 5);
            const discPct = serverSubtotal > 0 ? (safeDiscount / serverSubtotal) * 100 : 0;
            if (!isReturn && discPct > capPct) {
                await client.query('ROLLBACK');
                return res.status(403).json({ message: `Discount (${discPct.toFixed(1)}%) exceeds your ${capPct}% role limit` });
            }
            const authoritativeTotal = isReturn ? -Math.abs(Number(total)) : Math.max(0, Number((serverSubtotal - safeDiscount).toFixed(2)));

            // Compute tendered / paid / change / balance due server-authoritatively
            const rawTendered = req.body.amountTendered !== undefined ? req.body.amountTendered : req.body.paidAmount;
            const hasTendered = rawTendered !== undefined && rawTendered !== null && rawTendered !== '';
            const parsedTendered = hasTendered ? Number(rawTendered) : null;
            if (!isReturn && hasTendered && (!Number.isFinite(parsedTendered) || parsedTendered < 0)) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Invalid tendered amount' });
            }
            const isCreditTx = String(paymentMethod || '').toLowerCase() === 'credit';
            const safeTendered = isReturn
                ? 0
                : (hasTendered ? Number(parsedTendered.toFixed(2)) : (isCreditTx ? 0 : authoritativeTotal));
            const computedBalanceDue = (!isReturn && safeTendered < authoritativeTotal)
                ? Number((authoritativeTotal - safeTendered).toFixed(2))
                : 0;
            const computedChange = (!isReturn && safeTendered > authoritativeTotal)
                ? Number((safeTendered - authoritativeTotal).toFixed(2))
                : 0;
            const normalizedMethod = String(paymentMethod || '').toLowerCase();
            if (!isReturn && computedBalanceDue > 0.009 && normalizedMethod !== 'credit' && normalizedMethod !== 'customer_credit') {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    message: `Amount received (${safeTendered.toFixed(2)}) is less than total due (${authoritativeTotal.toFixed(2)}). Still owed: ${computedBalanceDue.toFixed(2)}.`
                });
            }

            const tempReceipt = (isReturn ? 'REF' : 'RCP') + 'T' + crypto.randomInt(100000, 999999);
            // Resolve canonical store for the logged-in seller (manager or teller)
            let sellerStoreLoc = req.user.store_location || null;
            let sellerStoreId = req.user.store_id || null;
            const uStoreRes = await client.query('SELECT store_id, store_location FROM users WHERE id = $1 LIMIT 1', [req.user.id]);
            if (uStoreRes.rows.length > 0) {
                sellerStoreId = uStoreRes.rows[0].store_id || sellerStoreId;
                sellerStoreLoc = uStoreRes.rows[0].store_location || sellerStoreLoc;
            }
            const brCanon = await client.query(
                `SELECT name FROM branches
                 WHERE COALESCE(tenant_id, 1) = $1
                 ORDER BY CASE
                     WHEN ($2::int IS NOT NULL AND id = $2::int) THEN 0
                     WHEN ($3::text IS NOT NULL AND (LOWER(name) = LOWER($3::text) OR LOWER(location) = LOWER($3::text))) THEN 1
                     ELSE 2
                 END, is_main DESC NULLS LAST, id ASC
                 LIMIT 1`,
                [tenantId, sellerStoreId, sellerStoreLoc]
            );
            const canonicalStoreLoc = brCanon.rows.length > 0 ? brCanon.rows[0].name : (sellerStoreLoc || DEFAULT_BRANCH_NAME);

            const txnRes = await client.query(
                `INSERT INTO transactions
                (tenant_id, user_id, store_location, total_amount, original_total, current_total, payment_method, paid_amount, balance_due, change_amount, receipt_number, items, created_at, customer_id, customer_name, status, tax_breakdown, is_return, original_transaction_id, return_items, discount_amount)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), $13, $14, $15, $16, $17, $18, $19, $20) RETURNING id`,
                [tenantId, req.user.id, canonicalStoreLoc, authoritativeTotal, isReturn ? 0 : authoritativeTotal, authoritativeTotal, paymentMethod, safeTendered, computedBalanceDue, computedChange, tempReceipt, JSON.stringify(verifiedItems), parsedCustomerId, customerName, status || 'pending', JSON.stringify(taxBreakdown || []), isReturn || false, originalTransactionId || null, JSON.stringify(returnItems || []), isReturn ? 0 : safeDiscount]
            );
            const receiptNumber = (isReturn ? 'REF' : 'RCP') + String(txnRes.rows[0].id).padStart(6, '0');
            await client.query('UPDATE transactions SET receipt_number = $1 WHERE id = $2', [receiptNumber, txnRes.rows[0].id]);

            // Handle Stock Management (Deduction for sales, Restoration for returns)
            if (isReturn) {
                const origTxn = await client.query(
                    'SELECT id, total_amount, original_total, current_total, store_location, receipt_number, items, is_return FROM transactions WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE',
                    [originalTransactionId, tenantId]
                );
                if (origTxn.rows.length === 0 || origTxn.rows[0].is_return) {
                    await client.query('ROLLBACK');
                    return res.status(404).json({ message: 'Original transaction not found' });
                }

                const refAmt = (typeof refundAmount === 'number' && Number.isFinite(refundAmount)) ? Math.abs(refundAmount) : Math.abs(serverSubtotal - safeDiscount);
                const baseTotal = parseFloat(origTxn.rows[0].total_amount) || 0;
                const originalTotal = origTxn.rows[0].original_total !== null && origTxn.rows[0].original_total !== undefined
                    ? parseFloat(origTxn.rows[0].original_total)
                    : baseTotal;
                const priorCurrentTotal = origTxn.rows[0].current_total !== null && origTxn.rows[0].current_total !== undefined
                    ? parseFloat(origTxn.rows[0].current_total)
                    : originalTotal;
                const newTotal = Math.max(0, priorCurrentTotal - refAmt);

                await client.query(
                    'UPDATE transactions SET has_returns = TRUE, original_total = $1, current_total = $2 WHERE id = $3 AND COALESCE(tenant_id, 1) = $4',
                    [originalTotal, newTotal, originalTransactionId, tenantId]
                );

                // Record entry in refunds table
                await client.query(
                    `INSERT INTO refunds (tenant_id, transaction_id, original_receipt_number, refund_receipt_number, refund_amount, payment_method, processed_by)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [tenantId, originalTransactionId, origTxn.rows[0].receipt_number, receiptNumber, refAmt, paymentMethod, req.user.id]
                );

                // Resolve canonical branch name once for this tenant (prefer the original sale's branch)
                let storeLoc = origTxn.rows[0].store_location || req.user.store_location || DEFAULT_BRANCH_NAME;
                let returnBranchId = req.user.store_id || null;
                const branchRes = await client.query(
                    'SELECT id, name FROM branches WHERE (LOWER(name) = LOWER($1) OR LOWER(location) = LOWER($1)) AND COALESCE(tenant_id, 1) = $2 LIMIT 1',
                    [storeLoc, tenantId]
                );
                if (branchRes.rows.length > 0) {
                    returnBranchId = branchRes.rows[0].id;
                    storeLoc = branchRes.rows[0].name;
                }

                // For returns, ADD back stock using tenant-verified barcodes/products only
                for (const item of verifiedItems) {
                    const prodRes = await client.query(
                        'SELECT id, barcode, stock, stock_levels FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 LIMIT 1 FOR UPDATE',
                        [item.barcode, tenantId]
                    );
                    if (prodRes.rows.length === 0) {
                        console.error(`[RETURN] Cannot restore stock: Product ${item.barcode} not found in tenant ${tenantId}`);
                        continue;
                    }
                    const prod = prodRes.rows[0];
                    const productId = prod.id;
                    const productBarcode = prod.barcode;
                    const unitFactor = Number(item.unit_factor || 1) || 1;
                    const baseQty = Number((Number(item.qty || 0) * unitFactor).toFixed(3));
                    const levels = (prod.stock_levels && typeof prod.stock_levels === 'object') ? prod.stock_levels : {};
                    const branchKey = await resolveStockKey(client, {
                        tenantId,
                        branchId: returnBranchId,
                        barcode: productBarcode,
                        fallbackName: storeLoc
                    });
                    const hasKey = Object.prototype.hasOwnProperty.call(levels, branchKey);
                    const curBranch = hasKey ? toQty(levels[branchKey]) : toQty(prod.stock);
                    const nextBranch = Number((curBranch + baseQty).toFixed(3));
                    const updatedLevels = { ...levels, [branchKey]: nextBranch };
                    const newTotalStock = Number(Object.values(updatedLevels).reduce((s, v) => s + Math.max(0, toQty(v)), 0).toFixed(3));

                    const updateRes = await client.query(`
                        UPDATE products 
                        SET stock = $1::numeric,
                            stock_levels = jsonb_set(
                                COALESCE(stock_levels, '{}'::jsonb), 
                                ARRAY[$2::text], 
                                to_jsonb($3::numeric)
                            )
                        WHERE id = $4 AND COALESCE(tenant_id, 1) = $5
                        RETURNING id, name, stock
                    `, [newTotalStock, branchKey, nextBranch, productId, tenantId]);

                    if (updateRes.rows.length === 0) {
                        console.error(`[RETURN] Failed to update stock for product ID ${productId}`);
                    }

                    const batches = await client.query(
                        'SELECT * FROM product_batches WHERE product_barcode = $1 AND COALESCE(tenant_id, 1) = $2 ORDER BY expiry_date ASC FOR UPDATE',
                        [productBarcode, tenantId]
                    );

                    let remainingQty = baseQty;
                    for (const batch of batches.rows) {
                        if (remainingQty <= 0) break;

                        const addQty = Math.min(remainingQty, 999999);
                        await client.query(
                            'UPDATE product_batches SET quantity = quantity + $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3',
                            [addQty, batch.id, tenantId]
                        );
                        remainingQty -= addQty;
                    }
                }

            } else {
                // Normal sale - deduct stock
                // Resolve canonical branch name for POS user
                let storeLoc = req.user.store_location || DEFAULT_BRANCH_NAME;
                const branchRes = await client.query('SELECT id, name FROM branches WHERE name = $1 OR location = $1', [storeLoc]);
                let branchId = req.user.store_id || (await mainBranchId(client, req.user.tenant_id || 1));

                if (branchRes.rows.length > 0) {
                    storeLoc = branchRes.rows[0].name;
                    branchId = branchRes.rows[0].id;
                }

                // Update stock and batches.
                // Process in a fixed product order: two carts touching the same products in
                // opposite orders would otherwise take the batch row locks in conflicting
                // sequence and deadlock (40P01).
                // verifiedItems carries the server's own product id: carts loaded from a draft or quotation have none,
                // and stock was silently left untouched for them.
                const saleItems = [...verifiedItems].sort((a, b) => String(a.id || a.barcode).localeCompare(String(b.id || b.barcode)));
                for (const item of saleItems) {
                    // Deduct from total stock and specific location using product ID (not barcode)
                    // This prevents affecting other products sharing the same barcode

                    await client.query(`
                        UPDATE products 
                        SET stock = COALESCE(stock, 0) - $1,
                            stock_levels = jsonb_set(
                                COALESCE(stock_levels, '{}'::jsonb), 
                                ARRAY[$3::text], 
                                to_jsonb(COALESCE((stock_levels->>$3::text)::numeric, 0) - $1)
                            )
                        WHERE id = $2
                    `, [item.qty, item.id, storeLoc]);

                    // FIFO/FEFO Batch Deduction
                    // Get batches ordered by expiry (FEFO) or FIFO for hardware items (expiry_date NULLS LAST)
                    const batches = await client.query(
                        'SELECT * FROM product_batches WHERE product_barcode = $1 AND quantity > 0 ORDER BY expiry_date ASC NULLS LAST, created_at ASC, id ASC FOR UPDATE',
                        [item.barcode]
                    );

                    let remainingQty = item.qty;
                    for (const batch of batches.rows) {
                        if (remainingQty <= 0) break;
                        const deduct = Math.min(remainingQty, batch.quantity);
                        await client.query(
                            'UPDATE product_batches SET quantity = quantity - $1 WHERE id = $2',
                            [deduct, batch.id]
                        );
                        remainingQty -= deduct;
                    }

                    // Log audit for each item sold (using product id for accurate lookup)
                    await client.query(`
                        INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_id, reference_type, user_id, branch_id)
                        SELECT 'Sale', $1, stock + $2, stock, $3, 'Transaction', $4, $5 FROM products WHERE id = $6
                    `, [item.barcode, item.qty, txnRes.rows[0].id, req.user.id, branchId, item.id]);
                }
            }

            // Update Promotion Usage (for both sales and returns)
            if (promoCode && discount > 0) {
                const discountChange = isReturn ? -discount : discount;

                // Update global total
                await client.query(
                    'UPDATE promotions SET total_discounted = COALESCE(total_discounted, 0) + $1 WHERE code = $2',
                    [discountChange, promoCode]
                );

                // Update branch specific usage
                const branchId = req.user.store_id || (await mainBranchId(client, req.user.tenant_id || 1));
                await client.query(`
                    INSERT INTO promotion_usage (promotion_code, branch_id, total_discounted)
                    VALUES ($1, $2, $3)
                    ON CONFLICT (promotion_code, branch_id)
                    DO UPDATE SET total_discounted = promotion_usage.total_discounted + $3
                `, [promoCode, branchId, discountChange]);
            }

            if (scopedIdemKey) {
                // Claims are stored under the tenant-scoped key; updating the raw key matched nothing,
                // so a retried sale got back an empty receipt / transaction id.
                await client.query(
                    'UPDATE idempotency_claims SET receipt_number = $1, transaction_id = $2 WHERE key = $3',
                    [receiptNumber, txnRes.rows[0].id, scopedIdemKey]
                );
            }

            await client.query('COMMIT');
            // Give the connection back before anything else needs one. Holding it while the activity log waits
            // for a second connection made busy tills block each other.
            client.release();
            released = true;

            // Log appropriate activity with full itemized breakdown
            const mappedItems = verifiedItems.map(it => ({
                barcode: it.barcode,
                name: it.name,
                qty: Number(it.qty || 0),
                price: Number(it.price || 0),
                line_total: Number((Number(it.qty || 0) * Number(it.price || 0)).toFixed(2))
            }));
            if (isReturn) {
                await logActivity(req, 'RETURN_SALE', {
                    receipt_number: receiptNumber,
                    original_transaction_id: originalTransactionId,
                    customer_name: customerName || 'Walk-in',
                    payment_method: paymentMethod || 'cash',
                    total: -Math.abs(Number(total || 0)),
                    item_count: mappedItems.length,
                    items_removed: mappedItems
                });
            } else {
                await logActivity(req, 'POS_SALE', {
                    receipt_number: receiptNumber,
                    customer_name: customerName || 'Walk-in',
                    payment_method: paymentMethod || 'cash',
                    subtotal: Number(serverSubtotal.toFixed(2)),
                    discount_amount: safeDiscount,
                    total: authoritativeTotal,
                    paid_amount: safeTendered,
                    change_amount: computedChange,
                    balance_due: computedBalanceDue,
                    item_count: mappedItems.length,
                    items: mappedItems
                });
            }

            res.json({
                success: true,
                receiptNumber,
                transactionId: txnRes.rows[0].id,
                paidAmount: safeTendered,
                changeAmount: computedChange,
                balanceDue: computedBalanceDue
            });
        } catch (e) {
            if (!released) await client.query('ROLLBACK').catch(() => { });
            throw e;
        } finally {
            if (!released) client.release();
        }
    } catch (err) {
        console.error('Transaction error:', err);
        res.status(500).json({ message: 'Error processing transaction' });
    }
});

// Get batches for a specific product (for dropdowns)
app.get('/api/batches/product/:barcode', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { barcode } = req.params;
    try {
        const result = await pool.query(`
            SELECT * FROM product_batches 
            WHERE product_barcode = $1 AND quantity_available > 0 AND COALESCE(tenant_id, 1) = $2
            ORDER BY expiry_date ASC NULLS LAST, created_at ASC
        `, [barcode, req.user.tenant_id || 1]);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error fetching product batches' });
    }
});

// 8. Get expiring batches (FEFO alert)
app.get('/api/batches/expiring/:days', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const parsedDays = parseInt(req.params.days, 10);
    if (!Number.isFinite(parsedDays) || parsedDays < 0 || parsedDays > 3650) {
        return res.status(400).json({ message: 'Invalid days parameter (must be 0-3650)' });
    }
    req.params.days = String(parsedDays);
    const { days } = req.params;
    const userBranchId = req.user.store_id;
    const isRestricted = req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo';

    try {
        let query = `
            SELECT pb.*, p.name, p.selling_unit,
                (pb.expiry_date - CURRENT_DATE) as days_to_expiry
            FROM product_batches pb
            JOIN products p ON pb.product_barcode = p.barcode
            WHERE pb.status = 'Active'
            AND pb.expiry_date IS NOT NULL
            AND pb.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '1 day' * $1
        `;
        let params = [days];

        if (isRestricted && userBranchId) {
            query += ` AND pb.branch_id = $2`;
            params.push(userBranchId);
        }

        query += ` ORDER BY pb.expiry_date ASC`;

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching expiring batches' });
    }
});

// 9. Get next available batch (FIFO/FEFO)
app.get('/api/batches/next/:product_barcode', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { product_barcode } = req.params;
    try {
        const result = await pool.query(`
            SELECT * FROM product_batches
            WHERE product_barcode = $1 AND status = 'Active' AND quantity_available > 0 AND COALESCE(tenant_id, 1) = $2
            ORDER BY expiry_date ASC NULLS LAST, created_at ASC, id ASC
            LIMIT 1
        `, [product_barcode, req.user.tenant_id || 1]);
        res.json(result.rows[0] || null);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching next batch' });
    }
});

// Move stock from the store to the shelf (Inventory > Batch & lot tracking).
// Managers only. Tenant-scoped. The staff id comes from the login, never from the body.
app.post('/api/shelf/move', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const barcode = String(req.body.product_barcode || '').trim();
    const qty = Number(req.body.quantity);
    const notes = String(req.body.notes || '').slice(0, 500);
    const batchNumber = String(req.body.batch_number || '').slice(0, 100);
    if (!barcode) return res.status(400).json({ message: 'Choose a product to move.' });
    if (!Number.isInteger(qty) || qty <= 0) {
        return res.status(400).json({ message: 'Quantity must be a whole number greater than zero.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const prod = await client.query(
            'SELECT barcode FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE',
            [barcode, tenantId]
        );
        if (!prod.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Product not found.' });
        }

        // The branch must belong to this tenant; fall back to the user's own branch.
        const requestedBranch = Number(req.body.branch_id) || Number(req.user.store_id) || 1;
        const branch = await client.query(
            'SELECT id FROM branches WHERE id = $1 AND deleted_at IS NULL AND COALESCE(tenant_id, 1) = $2',
            [requestedBranch, tenantId]
        );
        if (!branch.rows.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Branch not found.' });
        }
        const branchId = branch.rows[0].id;

        await client.query(`
            INSERT INTO shelf_inventory (product_barcode, branch_id, quantity_on_shelf, last_verified, staff_id, notes, tenant_id)
            VALUES ($1, $2, $3, NOW(), $4, $5, $6)
            ON CONFLICT (product_barcode, branch_id)
            DO UPDATE SET quantity_on_shelf = COALESCE(shelf_inventory.quantity_on_shelf, 0) + EXCLUDED.quantity_on_shelf,
                          last_verified = NOW(), staff_id = EXCLUDED.staff_id, notes = EXCLUDED.notes
        `, [barcode, branchId, qty, req.user.id || null, notes, tenantId]);

        await client.query(`
            INSERT INTO shelf_movements (product_barcode, movement_type, quantity, staff_id, from_location, to_location, branch_id, notes, tenant_id)
            VALUES ($1, 'store_to_shelf', $2, $3, 'Store', 'Shelf', $4, $5, $6)
        `, [barcode, qty, req.user.id || null, branchId, [batchNumber && ('Batch ' + batchNumber), notes].filter(Boolean).join(' - '), tenantId]);

        await client.query('COMMIT');
        await logActivity(req, 'SHELF_MOVE', { barcode, quantity: qty, branch_id: branchId });
        res.json({ success: true, message: 'Stock moved to shelf' });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        console.error('Shelf move error:', err);
        res.status(500).json({ message: 'Could not move stock to the shelf.' });
    } finally {
        client.release();
    }
});

// Get all batches for a user// Get shelf/batch inventory for a specific branch
app.get('/api/shelf/inventory/:branch_id', authenticateToken, async (req, res) => {
    try {
        const { branch_id } = req.params;
        const result = await pool.query(`
            SELECT b.*, p.name, p.selling_unit, p.stock_levels 
            FROM product_batches b 
            JOIN products p ON b.product_barcode = p.barcode AND COALESCE(p.tenant_id, 1) = $2
            WHERE (b.branch_id = $1 OR b.branch_id IS NULL OR b.branch_id = 1) AND COALESCE(b.tenant_id, 1) = $2
            ORDER BY b.created_at DESC
        `, [branch_id, req.user.tenant_id || 1]);

        // Get exact branch name for stock map
        const branchRes = await pool.query('SELECT name FROM branches WHERE id = $1', [branch_id]);
        const branchName = branchRes.rows[0]?.name;

        const rows = result.rows.map(row => {
            const levels = typeof row.stock_levels === 'string' ? JSON.parse(row.stock_levels) : (row.stock_levels || {});

            let bStock = 0;
            if (req.user && req.user.type === 'company') {
                // Dynamically resolve stock for this branch — no hardcoded names
                const matchKey = Object.keys(levels).find(k => k.toLowerCase() === (branchName || '').toLowerCase());
                bStock = toQty(matchKey ? levels[matchKey] : 0);
            } else {
                const manualFallback = req.user && req.user.store_location ? req.user.store_location : DEFAULT_BRANCH_NAME;
                bStock = toQty(levels[branchName] || levels[manualFallback] || levels[DEFAULT_BRANCH_NAME] || 0);
            }

            row.branch_stock = bStock;
            delete row.stock_levels;
            return row;
        });

        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error fetching shelf inventory' });
    }
});

app.get('/api/batches', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT b.*, p.name 
            FROM product_batches b 
            JOIN products p ON b.product_barcode = p.barcode AND COALESCE(p.tenant_id, 1) = $1
            WHERE COALESCE(b.tenant_id, 1) = $1
            ORDER BY b.created_at DESC
        `, [req.user.tenant_id || 1]);
        res.json(result.rows || []);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error fetching batches' });
    }
});

// Create or update a batch
app.post('/api/batches', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { product_barcode, batch_number, expiry_date, quantity, quantity_available } = req.body;

    if (!product_barcode || !batch_number) {
        return res.status(400).json({ message: 'product_barcode and batch_number are required' });
    }

    const tenantId = req.user.tenant_id || 1;
    try {
        // Check if batch already exists for this tenant
        const existing = await pool.query(`
            SELECT id FROM product_batches 
            WHERE product_barcode = $1 AND batch_number = $2 AND COALESCE(tenant_id, 1) = $3
        `, [product_barcode, batch_number, tenantId]);

        if (existing.rows.length > 0) {
            // Update existing batch
            const result = await pool.query(`
                UPDATE product_batches 
                SET expiry_date = $1, quantity = $2, quantity_available = $3
                WHERE id = $4 AND COALESCE(tenant_id, 1) = $5
                RETURNING *
            `, [expiry_date || null, quantity || 0, quantity_available || quantity || 0, existing.rows[0].id, tenantId]);
            res.json(result.rows[0]);
        } else {
            // Create new batch
            const result = await pool.query(`
                INSERT INTO product_batches (tenant_id, product_barcode, batch_number, expiry_date, quantity, quantity_available, status)
                VALUES ($1, $2, $3, $4, $5, $6, 'Active')
                RETURNING *
            `, [tenantId, product_barcode, batch_number, expiry_date || null, quantity || 0, quantity_available || quantity || 0]);
            res.json(result.rows[0]);
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error saving batch', error: err.message });
    }
});

// 10. Create stock adjustment
app.post('/api/stock-adjustments', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('stock', 'create'), async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const { product_barcode, adjustment_type, quantity_adjusted, reason, approver_id, branch_id, user_id } = req.body;
    if (!Number.isFinite(Number(quantity_adjusted)) || quantity_adjusted === '' || quantity_adjusted === null) {
        return res.status(400).json({ message: 'quantity_adjusted must be a number' });
    }

    try {
        // The branch must be one of this tenant's; stock is written under that branch's real name (never a name
        // guessed from the id), reusing the key the product already has stock under.
        const effBranchId = (branch_id !== undefined && branch_id !== null && branch_id !== '') ? branch_id : (req.user.store_id || null);
        if (effBranchId && !(await loadBranch(pool, tenantId, effBranchId))) return res.status(400).json({ message: 'Branch not found' });
        const branchName = await resolveStockKey(pool, { tenantId, branchId: effBranchId, barcode: product_barcode, fallbackName: req.user.store_location });
        const prodBeforeRes = await pool.query(
            'SELECT name, stock, stock_levels FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 LIMIT 1',
            [product_barcode, tenantId]
        );
        const prodBefore = prodBeforeRes.rows[0] || {};
        const prodName = prodBefore.name || product_barcode;
        const levelsBefore = (prodBefore.stock_levels && typeof prodBefore.stock_levels === 'object') ? prodBefore.stock_levels : {};
        const prevBranchQty = Object.prototype.hasOwnProperty.call(levelsBefore, branchName) ? toQty(levelsBefore[branchName]) : toQty(prodBefore.stock);
        const adjQty = Number(quantity_adjusted || 0);
        const newBranchQty = Number((prevBranchQty + adjQty).toFixed(3));

        const result = await pool.query(`
            INSERT INTO stock_adjustments (tenant_id, product_barcode, adjustment_type, quantity_adjusted, reason, approver_id, branch_id, approved_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
            RETURNING id
        `, [tenantId, product_barcode, adjustment_type || 'Correction', quantity_adjusted, reason || '', approver_id || req.user.id || null, branch_id || req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1))]);

        await pool.query(`
            UPDATE products 
            SET stock = COALESCE(stock, 0) + $1,
                stock_levels = jsonb_set(
                    COALESCE(stock_levels, '{}'::jsonb), 
                    ARRAY[$3::text], 
                    to_jsonb(COALESCE((stock_levels->>$3::text)::numeric, 0) + $1)
                )
            WHERE barcode = $2 AND COALESCE(tenant_id, 1) = $4
        `, [quantity_adjusted, product_barcode, branchName, tenantId]);

        await pool.query(`
            INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_after, reference_id, reference_type, user_id, branch_id, notes)
            SELECT 'Stock Adjustment', $1::varchar, stock - $6, stock, $2, 'Adjustment', $3, $4, $5 FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $7
        `, [product_barcode, result.rows[0].id, user_id || req.user.id || null, branch_id || req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1)), reason || '', quantity_adjusted, tenantId]).catch(() => { });

        await logActivity(req, 'STOCK_ADJUSTMENT', {
            product: prodName,
            product_name: prodName,
            sku: product_barcode,
            product_barcode,
            adjustment_type: adjustment_type || 'Correction',
            branch: branchName,
            previousQty: prevBranchQty,
            newQty: newBranchQty,
            change: (adjQty > 0 ? '+' : '') + adjQty,
            quantity_adjusted: adjQty,
            direction: adjQty >= 0 ? 'added' : 'removed',
            reason: reason || '',
            items: [{
                name: prodName,
                barcode: product_barcode,
                old_qty: prevBranchQty,
                new_qty: newBranchQty,
                variance: adjQty,
                qty: newBranchQty
            }]
        });
        res.json({ success: true, id: result.rows[0].id });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error creating adjustment' });
    }
});

app.post('/api/stock-adjustments/bulk', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('stock', 'create'), async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const {
        adjustments = [],
        branch_id = null,
        reference_no = '',
        adjustment_date = null,
        adjustment_type = '',
        total_amount_recovered = 0,
        reason = ''
    } = req.body || {};
    if (!Array.isArray(adjustments) || !adjustments.length) {
        return res.status(400).json({ message: 'No adjustments provided' });
    }
    const effBranchId = (branch_id !== undefined && branch_id !== null && branch_id !== '')
        ? Number(branch_id)
        : (req.user.store_id || (await mainBranchId(pool, tenantId)));
    const refNo = String(reference_no || '').trim() || ('SA-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomInt(1000, 9999));
    const parsedDate = adjustment_date && !Number.isNaN(new Date(adjustment_date).getTime()) ? new Date(adjustment_date).toISOString() : null;
    const totalRecovered = Math.max(0, Number(total_amount_recovered || 0));

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        let count = 0;
        const validAdjs = adjustments.filter(a => a && a.product_barcode && Number.isFinite(Number(a.quantity_adjusted)) && Number(a.quantity_adjusted) !== 0);
        if (!validAdjs.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'At least one non-zero adjustment is required' });
        }
        for (let i = 0; i < validAdjs.length; i++) {
            const adj = validAdjs[i];
            const qty = Number(adj.quantity_adjusted);
            const unitPrice = Math.max(0, Number(adj.unit_price ?? adj.price ?? 0));
            const lineAmt = Number((Math.abs(qty) * unitPrice).toFixed(2));
            const rowRecovered = i === 0 ? totalRecovered : 0;
            const rowType = String(adj.adjustment_type || adjustment_type || (qty > 0 ? 'Increase' : 'Decrease'));
            const rowReason = String(adj.reason || reason || 'Bulk Adjustment');
            const branchName = await resolveStockKey(client, { tenantId, branchId: effBranchId, barcode: adj.product_barcode, fallbackName: req.user.store_location });

            await client.query(
                `INSERT INTO stock_adjustments
                    (tenant_id, product_barcode, adjustment_type, quantity_adjusted, reason, approver_id, branch_id, approved_at,
                     reference_no, adjustment_date, unit_price, total_amount, total_amount_recovered)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP, $8, COALESCE($9::timestamp, CURRENT_TIMESTAMP), $10, $11, $12)`,
                [tenantId, adj.product_barcode, rowType, qty, rowReason, req.user.id || null, effBranchId, refNo, parsedDate, unitPrice, lineAmt, rowRecovered]
            );
            await client.query(
                `UPDATE products
                 SET stock = COALESCE(stock, 0) + $1,
                     stock_levels = jsonb_set(
                         COALESCE(stock_levels, '{}'::jsonb),
                         ARRAY[$3::text],
                         to_jsonb(COALESCE((stock_levels->>$3::text)::numeric, 0) + $1)
                     )
                 WHERE barcode = $2 AND COALESCE(tenant_id, 1) = $4`,
                [qty, adj.product_barcode, branchName, tenantId]
            );
            count++;
        }
        await client.query('COMMIT');
        const adjItems = validAdjs.map(a => ({
            barcode: a.product_barcode,
            name: a.product_name || a.name || a.product_barcode,
            qty: Number(a.quantity_adjusted || 0),
            unit_price: Number(a.unit_price || 0),
            reason: a.reason || reason || a.adjustment_type || 'Bulk Adjustment'
        }));
        await logActivity(req, 'BULK_STOCK_ADJUSTMENT', {
            reference_no: refNo,
            count,
            total_amount_recovered: totalRecovered,
            items: adjItems.filter(a => a.qty > 0),
            items_removed: adjItems.filter(a => a.qty < 0).map(a => ({ ...a, qty: Math.abs(a.qty) }))
        });
        res.json({ success: true, count, reference_no: refNo });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        console.error('POST /api/stock-adjustments/bulk error:', err);
        res.status(500).json({ message: 'Bulk stock adjustment failed' });
    } finally {
        client.release();
    }
});

// Get Stock Adjustments History
app.get('/api/stock-adjustments', authenticateToken, async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    try {
        let query = `
            SELECT sa.*,
                   p.name as product_name,
                   COALESCE(p.price, 0) as product_price,
                   COALESCE(b.name, 'Main Shop') as location_name,
                   COALESCE(u.name, u.username, 'Staff') as approver_name
            FROM stock_adjustments sa
            LEFT JOIN products p ON sa.product_barcode = p.barcode AND COALESCE(p.tenant_id, 1) = $1
            LEFT JOIN branches b ON sa.branch_id = b.id
            LEFT JOIN users u ON sa.approver_id = u.id
            WHERE COALESCE(sa.tenant_id, 1) = $1
              AND COALESCE(sa.adjustment_type, '') <> 'Purchase Return'
        `;
        const params = [tenantId];
        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ` AND sa.branch_id = $2`;
            params.push(req.user.store_id);
        }
        query += ` ORDER BY COALESCE(sa.adjustment_date, sa.created_at) DESC, sa.id DESC`;
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

// 11. Start stock take
app.post('/api/stock-takes', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { branch_id } = req.body;
    try {
        const tenantId = req.user.tenant_id || 1;
        const branchOk = await pool.query('SELECT 1 FROM branches WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [branch_id, tenantId]);
        if (branchOk.rows.length === 0) return res.status(404).json({ message: 'Branch not found' });
        const result = await pool.query(`
            INSERT INTO stock_takes (stock_take_date, branch_id, created_by, status)
            VALUES (CURRENT_DATE, $1, $2, 'In Progress')
            RETURNING id
        `, [branch_id, req.user.id]);
        await logActivity(req, 'START_STOCK_TAKE', { branch_id });
        res.json({ success: true, id: result.rows[0].id });
    } catch (err) {
        res.status(500).json({ message: 'Error starting stock take' });
    }
});

// Get Stock Takes History
app.get('/api/stock-takes', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    try {
        let query = `
            SELECT st.*, u.name as created_by_name 
            FROM stock_takes st
            LEFT JOIN users u ON st.created_by = u.id
            LEFT JOIN branches b ON b.id = st.branch_id
            WHERE COALESCE(b.tenant_id, 1) = $1
        `;
        let params = [req.user.tenant_id || 1];
        if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.store_id) {
            query += ` AND st.branch_id = $2`;
            params.push(req.user.store_id);
        }
        query += ` ORDER BY st.stock_take_date DESC`;
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

// 12. Record stock take item
app.post('/api/stock-takes/:id/items', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { id } = req.params;
    const { product_barcode } = req.body;
    const counted_by = req.user.id;
    // stock can be fractional (2.5 m, 3.75 kg), so a count is any number 0 or more, to 3 decimals
    const physical_count = Math.round(Number(req.body.physical_count) * 1000) / 1000;
    if (req.body.physical_count === '' || req.body.physical_count === null || !Number.isFinite(physical_count) || physical_count < 0) {
        return res.status(400).json({ message: 'physical_count must be a number, 0 or more' });
    }
    try {
        const tenantId = req.user.tenant_id || 1;
        const take = await stockTakeInTenant(pool, id, tenantId, false);
        if (!take) return res.status(404).json({ message: 'Stock take not found' });
        if ((take.status || '').toLowerCase() === 'approved') return res.status(409).json({ message: 'Stock take has already been approved' });
        const systemCount = await pool.query('SELECT stock FROM products WHERE barcode = $1 AND tenant_id = $2 AND deleted_at IS NULL', [product_barcode, tenantId]);
        if (systemCount.rows.length === 0) return res.status(404).json({ message: 'Product not found' });
        const variance = physical_count - systemCount.rows[0].stock;

        await pool.query(`
            INSERT INTO stock_take_items (stock_take_id, product_barcode, physical_count, system_count, variance, counted_by, counted_at)
            VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
        `, [id, product_barcode, physical_count, systemCount.rows[0].stock, variance, counted_by]);

        res.json({ success: true, variance });
    } catch (err) {
        console.error('Error recording stock count:', err.message);
        res.status(500).json({ message: 'Error recording stock count' });
    }
});

// 13. Approve stock take
app.post('/api/stock-takes/:id/approve', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Lock the count itself: without FOR UPDATE two concurrent approvals both read a
        // pending row and apply the same variance twice. The count must belong to this tenant.
        const lockRow = await stockTakeInTenant(client, id, req.user.tenant_id || 1, true);
        const lockRes = { rows: lockRow ? [lockRow] : [] };
        if (lockRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Stock take not found' });
        }
        if ((lockRes.rows[0].status || '').toLowerCase() === 'approved') {
            await client.query('ROLLBACK');
            return res.status(409).json({ message: 'Stock take has already been approved' });
        }
        const bId = lockRes.rows[0].branch_id || null;

        const items = await client.query('SELECT * FROM stock_take_items WHERE stock_take_id = $1', [id]);
        for (const item of items.rows) {
            // variance is NUMERIC, which the driver returns as a string ("0.000"): compare as a number
            if (toQty(item.variance) !== 0) {
                const branchName = await resolveStockKey(client, { tenantId: req.user.tenant_id || 1, branchId: bId, barcode: item.product_barcode, fallbackName: req.user.store_location });
                await client.query(`
                    UPDATE products 
                    SET stock = COALESCE(stock, 0) + $1,
                        stock_levels = jsonb_set(
                            COALESCE(stock_levels, '{}'::jsonb), 
                            ARRAY[$3::text], 
                            to_jsonb(COALESCE((stock_levels->>$3::text)::numeric, 0) + $1)
                        )
                    WHERE barcode = $2 AND tenant_id = $4
                `, [item.variance, item.product_barcode, branchName, req.user.tenant_id || 1]);

                await client.query(`
                    INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_id, reference_type, user_id)
                    VALUES ('Stock Take Variance', $1, $2, $3, $4, 'Stock Take', $5)
                `, [item.product_barcode, item.system_count, item.physical_count, id, req.user.id]);
            }
        }
        const varianceResult = await client.query('SELECT COALESCE(SUM(variance), 0) as total_variance FROM stock_take_items WHERE stock_take_id = $1', [id]);
        const approvedItemRows = await client.query(`
            SELECT sti.product_barcode, COALESCE(p.name, sti.product_barcode) AS product_name,
                   sti.system_count, sti.physical_count, sti.variance
            FROM stock_take_items sti
            LEFT JOIN products p ON p.barcode = sti.product_barcode AND COALESCE(p.tenant_id, 1) = $2
            WHERE sti.stock_take_id = $1 AND COALESCE(sti.variance, 0) <> 0
        `, [id, req.user.tenant_id || 1]).catch(() => ({ rows: [] }));
        await client.query(`
            UPDATE stock_takes SET status = 'Approved', approved_by = $1, completed_at = CURRENT_TIMESTAMP, variance_total = $2 WHERE id = $3
        `, [req.user.id, varianceResult.rows[0].total_variance, id]);

        await client.query('COMMIT');
        const approvedItems = approvedItemRows.rows.map(r => ({
            name: r.product_name,
            barcode: r.product_barcode,
            old_qty: toQty(r.system_count),
            new_qty: toQty(r.physical_count),
            variance: toQty(r.variance),
            qty: toQty(r.physical_count)
        }));
        await logActivity(req, 'APPROVE_STOCK_TAKE', {
            id,
            branch: req.user.store_location || DEFAULT_BRANCH_NAME,
            adjustmentsCount: approvedItems.length,
            total_variance: toQty(varianceResult.rows[0].total_variance),
            items: approvedItems
        });
        res.json({ success: true, message: 'Stock take approved' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ message: 'Error approving stock take' });
    } finally { client.release(); }
});

// 14. Check reorder alerts
app.post('/api/reorder/check', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { branch_id } = req.body;
    const reorderTenant = req.user.tenant_id || 1;
    try {
        const result = await pool.query(`
            SELECT p.barcode, p.name, p.stock, p.reorder_level,
                CASE 
                    WHEN p.stock = 0 THEN 'Critical'
                    WHEN p.stock <= p.reorder_level THEN 'High'
                    ELSE 'Normal'
                END as priority,
                (p.reorder_level * 2) as suggested_quantity
            FROM products p
            WHERE p.stock <= p.reorder_level AND COALESCE(p.tenant_id, 1) = $1 AND p.deleted_at IS NULL
            ORDER BY p.stock ASC
        `, [reorderTenant]);

        for (const product of result.rows) {
            const upsert = (target) => pool.query(`
                INSERT INTO reorder_alerts (product_barcode, current_stock, reorder_level, suggested_quantity, priority, branch_id, status, tenant_id)
                VALUES ($1, $2, $3, $4, $5, $6, 'Active', $7)
                ON CONFLICT ${target} DO UPDATE SET
                    current_stock = $2, reorder_level = $3, suggested_quantity = $4, priority = $5, created_at = CURRENT_TIMESTAMP
                WHERE reorder_alerts.tenant_id = EXCLUDED.tenant_id
            `, [product.barcode, product.stock, product.reorder_level, product.suggested_quantity, product.priority, branch_id, reorderTenant]);
            try {
                await upsert('(tenant_id, product_barcode)');
            } catch (e) {
                if (e.code !== '42P10') throw e;
                // until migration 008 has run, the table is still unique on the barcode alone. Another tenant's alert
                // for the same barcode is never overwritten (that was the bug), and never fails the whole check.
                try { await upsert('(product_barcode)'); }
                catch (e2) { if (e2.code !== '42501') throw e2; console.warn('reorder alert skipped: another tenant already has one for', product.barcode, '(run migration 008)'); }
            }
        }
        await logActivity(req, 'CHECK_REORDER_ALERTS', { branch_id, alertsFound: result.rows.length });
        res.json({ success: true, alerts: result.rows });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error checking reorder alerts' });
    }
});

// 15. Get reorder alerts
app.get('/api/reorder/alerts/:branch_id', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { branch_id } = req.params;
    try {
        const result = await pool.query(`
            SELECT ra.*, p.name, p.selling_unit, p.price
            FROM reorder_alerts ra
            JOIN products p ON ra.product_barcode = p.barcode AND COALESCE(p.tenant_id, 1) = $2
            WHERE ra.branch_id = $1 AND ra.status = 'Active'
            ORDER BY 
                CASE WHEN ra.priority = 'Critical' THEN 1 WHEN ra.priority = 'High' THEN 2 ELSE 3 END,
                ra.current_stock ASC
        `, [branch_id, req.user.tenant_id || 1]);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching alerts' });
    }
});

// 16. Confirm transfer receipt
app.post('/api/transfers/:id/confirm', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { id } = req.params;
    const items_received = Array.isArray(req.body.items_received) ? req.body.items_received : [];
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const tr = await client.query(
            'SELECT id, status FROM stock_transfers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 FOR UPDATE',
            [id, req.user.tenant_id || 1]
        );
        if (tr.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Transfer not found' });
        }
        if ((tr.rows[0].status || '').toLowerCase() === 'confirmed') {
            await client.query('ROLLBACK');
            return res.status(409).json({ message: 'Transfer has already been confirmed' });
        }
        for (const item of items_received) {
            const qty = Number(item.quantity_received);
            if (!Number.isInteger(qty) || qty < 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'quantity_received must be a whole number, 0 or more' });
            }
            await client.query(
                'UPDATE stock_transfer_items SET quantity_received = $1 WHERE id = $2 AND transfer_id = $3',
                [qty, item.id, id]
            );
        }
        await client.query(
            `UPDATE stock_transfers SET status = 'Confirmed', confirmed_by = $1, confirmed_at = CURRENT_TIMESTAMP WHERE id = $2`,
            [req.user.id, id]
        );
        await client.query('COMMIT');
        await logActivity(req, 'CONFIRM_TRANSFER', { id });
        res.json({ success: true, message: 'Transfer confirmed' });
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) { }
        res.status(500).json({ message: 'Error confirming transfer' });
    } finally { client.release(); }
});

// 17. Low stock report
app.get('/api/reports/low-stock/:branch_id', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { branch_id } = req.params;
    try {
        const result = await pool.query(`
            SELECT p.barcode, p.name, p.category, p.stock, p.reorder_level,
                (p.reorder_level - p.stock) as shortage,
                ROUND((p.stock::decimal / NULLIF(p.reorder_level, 0)) * 100, 2) as stock_percentage
            FROM products p
            WHERE p.stock < p.reorder_level AND COALESCE(p.tenant_id, 1) = $1 AND p.deleted_at IS NULL
            ORDER BY shortage DESC
        `, [req.user.tenant_id || 1]);
        await logActivity(req, 'VIEW_REPORT_LOW_STOCK', { branch_id });
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ message: 'Error generating report' });
    }
});

// 18. Expiry report
app.get('/api/reports/expiry/:branch_id', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { branch_id } = req.params;
    try {
        const result = await pool.query(`
            SELECT pb.*, p.name, p.selling_unit,
                (pb.expiry_date - CURRENT_DATE) as days_to_expiry,
                CASE 
                    WHEN pb.expiry_date < CURRENT_DATE THEN 'Expired'
                    WHEN pb.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '7 days' THEN 'Expiring Soon'
                    WHEN pb.expiry_date BETWEEN CURRENT_DATE + INTERVAL '7 days' AND CURRENT_DATE + INTERVAL '30 days' THEN 'Near Expiry'
                    ELSE 'OK'
                END as status
            FROM product_batches pb
            JOIN products p ON pb.product_barcode = p.barcode AND COALESCE(p.tenant_id, 1) = $2
            WHERE pb.branch_id = $1 AND pb.status = 'Active' AND COALESCE(pb.tenant_id, 1) = $2
            ORDER BY pb.expiry_date ASC
        `, [branch_id, req.user.tenant_id || 1]);
        await logActivity(req, 'VIEW_REPORT_EXPIRY', { branch_id });
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ message: 'Error generating expiry report' });
    }
});

// 20. Stock summary
app.get('/api/reports/stock-summary/:branch_id', authenticateToken, async (req, res) => {
    const { branch_id } = req.params;
    try {
        const result = await pool.query(`
            SELECT 
                COUNT(*) as total_products,
                SUM(stock) as total_units,
                SUM(stock * cost_price) as total_cost_value,
                SUM(stock * price) as total_retail_value,
                COUNT(CASE WHEN stock = 0 THEN 1 END) as out_of_stock_count,
                COUNT(CASE WHEN stock <= reorder_level THEN 1 END) as low_stock_count
            FROM products p
            WHERE COALESCE(p.tenant_id, 1) = $1 AND p.deleted_at IS NULL
        `, [req.user.tenant_id || 1]);
        await logActivity(req, 'VIEW_REPORT_SUMMARY', { branch_id });
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ message: 'Error generating summary' });
    }
});

// 21. Get product for POS with FEFO/FIFO batch selection
app.get('/api/pos/product/:barcode', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { barcode } = req.params;
    try {
        const product = await pool.query('SELECT * FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL', [barcode, req.user.tenant_id || 1]);
        if (product.rows.length === 0) {
            return res.status(404).json({ message: 'Product not found' });
        }
        const prod = product.rows[0];
        if (prod.stock <= 0) {
            return res.status(400).json({ message: 'Out of stock' });
        }
        let batches = [];
        if (prod.track_batch) {
            const batchResult = await pool.query(`
                SELECT * FROM product_batches
                WHERE product_barcode = $1 AND status = 'Active' AND quantity_available > 0
                ORDER BY expiry_date ASC NULLS LAST, created_at ASC, id ASC
            `, [barcode]);
            batches = batchResult.rows;
        }
        res.json({ ...prod, batches });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching product' });
    }
});

// 22. Process POS sale with batch tracking
app.post('/api/pos/sale/:barcode', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { barcode } = req.params;
    const { quantity, batch_id, branch_id } = req.body;
    const qty = toQty(quantity);
    if (!(qty > 0)) {
        return res.status(400).json({ message: 'quantity must be a positive number' });
    }
    const tenantId = req.user.tenant_id || 1;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const saleBranchId = (branch_id !== undefined && branch_id !== null && branch_id !== '') ? branch_id : (req.user.store_id || null);
        if (saleBranchId && !(await loadBranch(client, tenantId, saleBranchId))) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Branch not found' });
        }
        const branchName = await resolveStockKey(client, { tenantId, branchId: saleBranchId, barcode, fallbackName: req.user.store_location });

        // Locking the product row makes the stock comparison reliable; previously two
        // concurrent scans could both pass the check and oversell.
        const product = await client.query(
            'SELECT id, stock FROM products WHERE barcode = $1 AND tenant_id = $2 FOR UPDATE',
            [barcode, tenantId]
        );
        if (product.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Product not found' });
        }
        const stockBefore = toQty(product.rows[0].stock);
        if (stockBefore < qty) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Insufficient stock', available: stockBefore });
        }

        if (batch_id) {
            const batchRes = await client.query(
                'UPDATE product_batches SET quantity_sold = quantity_sold + $1, quantity_available = quantity_available - $1 WHERE id = $2 AND quantity_available >= $1',
                [qty, batch_id]
            );
            if (batchRes.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Insufficient stock in the selected batch' });
            }
        }

        await client.query(`
            UPDATE products 
            SET stock = COALESCE(stock, 0) - $1,
                stock_levels = jsonb_set(
                    COALESCE(stock_levels, '{}'::jsonb), 
                    ARRAY[$3::text], 
                    to_jsonb(COALESCE((stock_levels->>$3::text)::numeric, 0) - $1)
                )
            WHERE barcode = $2 AND tenant_id = $4
        `, [qty, barcode, branchName, tenantId]);

        await client.query(`
            INSERT INTO inventory_audit_log (action_type, product_barcode, quantity_before, quantity_after, reference_id, reference_type, user_id, branch_id)
            SELECT 'Sale', $1::varchar, $2::numeric, stock, NULL, 'POS Sale', $3, $4 FROM products WHERE barcode = $1 AND COALESCE(tenant_id, 1) = $5
        `, [barcode, stockBefore, req.user.id, saleBranchId, tenantId]);
        await client.query('COMMIT');

        await logActivity(req, 'POS_SALE_ITEM', { barcode, quantity: qty, batch_id });
        res.json({ success: true, remaining_stock: toQty(stockBefore - qty) });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ message: 'Error processing sale' });
    } finally { client.release(); }
});

// ============ SYSTEM SETTINGS ENDPOINTS ============

async function resolveTenantBusinessProfile(tenantId, preferredBranchId = null) {
    const pick = (...vals) => {
        for (const v of vals) {
            if (v !== null && v !== undefined && String(v).trim() !== '') return String(v).trim();
        }
        return '';
    };
    const rows = [];
    try {
        const res = await pool.query(
            `SELECT * FROM system_settings
             WHERE COALESCE(tenant_id, 1) = $1
             ORDER BY CASE WHEN ($2::int IS NOT NULL AND branch_id = $2::int) THEN 0 ELSE 1 END,
                      branch_id ASC NULLS LAST, id ASC`,
            [tenantId, preferredBranchId]
        );
        rows.push(...res.rows);
    } catch (_) { /* ignore */ }

    let branchRow = null;
    try {
        const bRes = await pool.query(
            `SELECT * FROM branches
             WHERE COALESCE(tenant_id, 1) = $1
             ORDER BY CASE WHEN ($2::int IS NOT NULL AND id = $2::int) THEN 0 ELSE 1 END,
                      id ASC
             LIMIT 1`,
            [tenantId, preferredBranchId]
        );
        branchRow = bRes.rows[0] || null;
    } catch (_) { /* ignore */ }

    let bizCfg = {};
    try {
        const cfgRes = await pool.query('SELECT config FROM business_settings WHERE tenant_id = $1 LIMIT 1', [tenantId]);
        bizCfg = (cfgRes.rows[0] && cfgRes.rows[0].config) || {};
    } catch (_) { /* ignore */ }

    const firstField = (key) => pick(...rows.map(r => r[key]));
    const primary = rows[0] || {};

    return {
        ...primary,
        store_name: pick(firstField('store_name'), bizCfg.business_name, 'OKWESIWA CO LTD'),
        name: pick(firstField('store_name'), bizCfg.business_name, 'OKWESIWA CO LTD'),
        address: pick(firstField('address'), branchRow && branchRow.address, branchRow && branchRow.location, bizCfg.address, bizCfg.location, branchRow && branchRow.name),
        location: pick(branchRow && branchRow.location, firstField('address'), branchRow && branchRow.name),
        phone: pick(firstField('phone'), branchRow && branchRow.phone, bizCfg.phone, bizCfg.mobile),
        email: pick(firstField('email'), branchRow && branchRow.email, bizCfg.email),
        tax_id: pick(firstField('tax_id'), bizCfg.tax_1_no),
        tin: pick(firstField('tax_id'), bizCfg.tax_1_no),
        logo_url: pick(firstField('logo_url'), bizCfg.logo_url, '/okwesiwa-logo.svg'),
        bank_name: firstField('bank_name'),
        bank_account_name: firstField('bank_account_name'),
        bank_account_number: firstField('bank_account_number'),
        bank_branch: firstField('bank_branch'),
        momo_number: firstField('momo_number'),
        momo_name: firstField('momo_name')
    };
}

app.get('/api/settings', authenticateToken, async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        // Company portal users always manage the tenant's master settings (the main branch)
        let branchId = await mainBranchId(pool, tenantId);
        if (req.user.type !== 'company') {
            const userRes = await pool.query('SELECT store_id FROM users WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [req.user.id, tenantId]);
            const dbStoreId = userRes.rows[0]?.store_id;
            branchId = dbStoreId || req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
        }

        const merged = await resolveTenantBusinessProfile(tenantId, branchId);
        res.json(merged || {});
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});


app.post('/api/settings', authenticateToken, async (req, res) => {
    // Allow super_admin, admin, ceo, manager, store_manager, or company users
    const userRole = (req.user.role || '').toLowerCase().replace(/[\s-]+/g, '_');
    if (!['super_admin', 'admin', 'ceo', 'manager', 'store_manager'].includes(userRole) && req.user.type !== 'company') {
        return res.status(403).json({ message: 'Unauthorized. Only authorized users can change settings.' });
    }

    const tenantId = req.user.tenant_id || 1;
    const {
        storeName, currencySymbol, vatRate, receiptFooter, taxId, phone, monthlyTarget,
        bankName, bankAccountName, bankAccountNumber, bankBranch, momoNumber, momoName,
        address, email, logoUrl
    } = req.body;
    // Company portal users always manage the master settings (branch_id=1)
    const branchId = req.user.type === 'company' ? await mainBranchId(pool, req.user.tenant_id || 1) : (req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1)));

    try {
        const existing = await pool.query(
            'SELECT id FROM system_settings WHERE branch_id = $1 AND COALESCE(tenant_id, 1) = $2 LIMIT 1',
            [branchId, tenantId]
        );
        const vals = [
            storeName || null, currencySymbol || null, vatRate || null, receiptFooter || null,
            taxId || null, phone || null, monthlyTarget || null, bankName || null,
            bankAccountName || null, bankAccountNumber || null, bankBranch || null,
            momoNumber || null, momoName || null, address || null, email || null, logoUrl || null
        ];
        if (existing.rows.length > 0) {
            await pool.query(`
                UPDATE system_settings SET
                    store_name = COALESCE($1, store_name),
                    currency_symbol = COALESCE($2, currency_symbol),
                    vat_rate = COALESCE($3, vat_rate),
                    receipt_footer = COALESCE($4, receipt_footer),
                    tax_id = COALESCE($5, tax_id),
                    phone = COALESCE($6, phone),
                    monthly_target = COALESCE($7, monthly_target),
                    bank_name = COALESCE($8, bank_name),
                    bank_account_name = COALESCE($9, bank_account_name),
                    bank_account_number = COALESCE($10, bank_account_number),
                    bank_branch = COALESCE($11, bank_branch),
                    momo_number = COALESCE($12, momo_number),
                    momo_name = COALESCE($13, momo_name),
                    address = COALESCE($14, address),
                    email = COALESCE($15, email),
                    logo_url = COALESCE($16, logo_url),
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $17 AND COALESCE(tenant_id, 1) = $18
            `, [...vals, existing.rows[0].id, tenantId]);
        } else {
            await pool.query(`
                INSERT INTO system_settings (
                    branch_id, tenant_id, store_name, currency_symbol, vat_rate, receipt_footer, tax_id,
                    phone, monthly_target, bank_name, bank_account_name, bank_account_number,
                    bank_branch, momo_number, momo_name, address, email, logo_url, updated_at
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, CURRENT_TIMESTAMP)
            `, [branchId, tenantId, ...vals]);
        }
        await logActivity(req, 'UPDATE_SETTINGS', { storeName, vatRate });
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error saving settings' });
    }
});

// Delete System VAT (Set to 0)
app.delete('/api/settings/vat', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    const branchId = req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
    const tenantId = req.user.tenant_id || 1;
    try {
        const upd = await pool.query(
            'UPDATE system_settings SET vat_rate = 0 WHERE branch_id = $1 AND COALESCE(tenant_id, 1) = $2',
            [branchId, tenantId]
        );
        if (upd.rowCount === 0) {
            await pool.query(
                'INSERT INTO system_settings (branch_id, tenant_id, vat_rate) VALUES ($1, $2, 0)',
                [branchId, tenantId]
            );
        }
        await logActivity(req, 'DELETE_SYSTEM_VAT');
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error removing VAT' });
    }
});

// Add Branch Management Endpoints
app.get('/api/branches', authenticateToken, async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        // Join with system_settings to get VAT
        const result = await pool.query(`
            SELECT b.*, COALESCE(ss.vat_rate, 0.00) as vat_rate, COALESCE(b.is_main, FALSE) as is_main 
            FROM branches b
            LEFT JOIN system_settings ss ON b.id = ss.branch_id
            WHERE b.deleted_at IS NULL AND COALESCE(b.tenant_id, 1) = $1
            ORDER BY b.id
        `, [tenantId]);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

app.post('/api/branches', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    const { name, location, vat_rate, is_main } = req.body;
    const phone = String(req.body.phone || '').trim().slice(0, 50);
    const manager = String(req.body.manager || '').trim().slice(0, 120);
    const status = ['Active', 'Maintenance', 'Closed'].includes(req.body.status) ? req.body.status : 'Active';
    if (!String(name || '').trim()) return res.status(400).json({ message: 'Give the location a name.' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const tenantId = req.user.tenant_id || 1;
        const resBranch = await client.query(
            'INSERT INTO branches (name, location, is_main, tenant_id, phone, manager, status) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
            [String(name).trim(), location, is_main || false, tenantId, phone, manager, status]
        );
        const branchId = resBranch.rows[0].id;

        // Create settings for this branch with ON CONFLICT (branch_id)
        await client.query(
            `INSERT INTO system_settings (branch_id, store_name, currency_symbol, vat_rate, receipt_footer, tenant_id)
             VALUES ($1, $2, 'GH₵', $3, 'Thank you for shopping with us!', $4)
             ON CONFLICT (branch_id) DO UPDATE SET 
                 store_name = EXCLUDED.store_name, 
                 vat_rate = EXCLUDED.vat_rate, 
                 tenant_id = EXCLUDED.tenant_id`,
            [branchId, name, vat_rate || 0.0, tenantId]
        );

        await client.query('COMMIT');
        await logActivity(req, 'CREATE_BRANCH', { name, branchId });
        res.json({ success: true, id: branchId });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error creating branch:', err);
        res.status(500).json({ message: 'Error creating branch: ' + (err.message || '') });
    } finally { client.release(); }
});

app.put('/api/branches/:id', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    const { id } = req.params;
    const { name, location, vat_rate } = req.body;
    if (!String(name || '').trim()) return res.status(400).json({ message: 'Give the location a name.' });
    // Fields the caller leaves out keep their current value (the Locations page does not send VAT).
    const vatProvided = vat_rate !== undefined && vat_rate !== null && vat_rate !== '';
    const phone = req.body.phone === undefined ? null : String(req.body.phone).trim().slice(0, 50);
    const manager = req.body.manager === undefined ? null : String(req.body.manager).trim().slice(0, 120);
    const status = ['Active', 'Maintenance', 'Closed'].includes(req.body.status) ? req.body.status : null;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const tenantId = req.user.tenant_id || 1;
        await client.query(
            'UPDATE branches SET name = $1, location = $2, phone = COALESCE($5, phone), manager = COALESCE($6, manager), status = COALESCE($7, status) WHERE id = $3 AND (tenant_id = $4 OR tenant_id IS NULL)',
            [String(name).trim(), location, id, tenantId, phone, manager, status]
        );

        // Update VAT in settings
        await client.query(`
            INSERT INTO system_settings (branch_id, store_name, currency_symbol, vat_rate, receipt_footer, tenant_id)
            VALUES ($1, $2, 'GH₵', $3, 'Thank you for shopping with us!', $4)
            ON CONFLICT (branch_id) DO UPDATE SET 
                vat_rate = CASE WHEN $5 THEN EXCLUDED.vat_rate ELSE system_settings.vat_rate END,
                store_name = EXCLUDED.store_name,
                tenant_id = EXCLUDED.tenant_id
        `, [id, String(name).trim(), vat_rate || 0.0, tenantId, vatProvided]);

        await client.query('COMMIT');
        await logActivity(req, 'UPDATE_BRANCH', { id, vat_rate });
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error updating branch:', err);
        res.status(500).json({ message: 'Error updating branch: ' + (err.message || '') });
    } finally { client.release(); }
});

// Delete Branch
app.delete('/api/branches/:id', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') {
        return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    const branchId = parseInt(req.params.id, 10);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const tenantId = req.user.tenant_id || 1;

        // Ensure this branch belongs to the user's tenant (or tenant_id is null)
        const checkBranch = await client.query('SELECT name, is_main FROM branches WHERE id = $1 AND (tenant_id = $2 OR tenant_id IS NULL)', [branchId, tenantId]);
        if (checkBranch.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'Branch not found.' });
        }

        // A company must keep at least one location
        const remaining = await client.query(
            'SELECT COUNT(*)::int AS n FROM branches WHERE deleted_at IS NULL AND id <> $1 AND (tenant_id = $2 OR tenant_id IS NULL)',
            [branchId, tenantId]
        );
        if (remaining.rows[0].n === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'You cannot delete your only location.' });
        }

        // Soft delete: the row and all its history stay in the database, hidden from every list.
        // To bring one back, clear deleted_at on that branch.
        const wasMain = checkBranch.rows[0].is_main;
        await client.query('UPDATE branches SET deleted_at = NOW(), is_main = FALSE WHERE id = $1', [branchId]);

        // If deleted branch was main, promote the first remaining active branch of the same company
        if (wasMain) {
            await client.query(`
                UPDATE branches SET is_main = TRUE
                WHERE id = (SELECT id FROM branches WHERE deleted_at IS NULL AND (tenant_id = $1 OR tenant_id IS NULL) ORDER BY id ASC LIMIT 1)
            `, [tenantId]);
        }

        await client.query('COMMIT');

        await logActivity(req, 'DELETE_BRANCH', { branchId, branchName: checkBranch.rows[0].name });
        res.json({ success: true, message: 'Branch removed. Its history is kept.' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Delete Branch Error:', err);

        // If a DB constrained error occurs (e.g. Sales exist pointing to branch ID)
        if (err.code === '23503') {
            return res.status(400).json({ success: false, message: 'Cannot delete branch because historical transaction data or active users are currently tied to it.' });
        }
        res.status(500).json({ success: false, message: 'Server error' });
    } finally {
        client.release();
    }
});

// Get current main branch
app.get('/api/branches/main', authenticateToken, async (req, res) => {
    try {
        // the tenant's main branch, or its first branch if none is marked main
        const main = await loadBranch(pool, req.user.tenant_id || 1, null);
        res.json(main || { id: null, name: DEFAULT_BRANCH_NAME, location: DEFAULT_BRANCH_NAME });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Set a branch as the main branch (CEO/admin only)
app.patch('/api/branches/:id/set-main', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') {
        return res.status(403).json({ success: false, message: 'Unauthorized' });
    }
    const branchId = parseInt(req.params.id, 10);
    const tenantId = req.user.tenant_id || 1;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        // Verify branch exists, belongs to this tenant, and is not deleted
        const check = await client.query(
            'SELECT id, name FROM branches WHERE id = $1 AND deleted_at IS NULL AND COALESCE(tenant_id, 1) = $2', [branchId, tenantId]
        );
        if (check.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'Branch not found.' });
        }
        // Atomically unset all mains for this tenant only, then set the chosen one
        await client.query('UPDATE branches SET is_main = FALSE WHERE is_main = TRUE AND COALESCE(tenant_id, 1) = $1', [tenantId]);
        await client.query('UPDATE branches SET is_main = TRUE WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [branchId, tenantId]);
        await client.query('COMMIT');
        await logActivity(req, 'SET_MAIN_BRANCH', { branchId, branchName: check.rows[0].name });
        res.json({ success: true, message: `"${check.rows[0].name}" is now the main branch.` });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Set Main Branch Error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    } finally {
        client.release();
    }
});

// --- CREDIT AUTHORIZATION CODE ---
const FACTORY_AUTH_CODE = '123456'; // the old built-in default: refused until a manager sets a real one
const safeEqual = (a, b) => {
    const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

app.post('/api/verify-auth-code', authenticateToken, async (req, res) => {
    const { code, customer_id, customer_name, context } = req.body;
    const tenantId = req.user.tenant_id || 1;
    const attemptKey = `authcode:${tenantId}:${req.user.id}`;
    const attempt = await hitCounter(attemptKey, 60000);
    if (attempt.count > 10) {
        return res.status(429).json({ success: false, message: 'Too many authorization attempts. Try again in a minute.' });
    }

    try {
        // Refresh user store_id from DB to ensure accuracy
        const userCheck = await pool.query('SELECT store_id FROM users WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [req.user.id, tenantId]);
        const dbStoreId = userCheck.rows[0]?.store_id;
        const branchId = dbStoreId || req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));

        const inputCode = String(code || '').trim();

        // 1. Check User's Branch (tenant-scoped)
        const branchRes = await pool.query('SELECT id, credit_auth_code, credit_auth_code_expiry FROM system_settings WHERE branch_id = $1 AND COALESCE(tenant_id, 1) = $2', [branchId, tenantId]);

        // 2. Check Main Branch Fallback (tenant-scoped)
        const mainRes = await pool.query('SELECT id, credit_auth_code, credit_auth_code_expiry FROM system_settings WHERE branch_id = 1 AND COALESCE(tenant_id, 1) = $1', [tenantId]);

        const checkCode = (row) => {
            if (!row || !row.credit_auth_code) return false;
            const dbCode = String(row.credit_auth_code).trim();

            if (safeEqual(dbCode, inputCode)) {
                if (dbCode === FACTORY_AUTH_CODE) return 'default';
                if (row.credit_auth_code_expiry && new Date() > new Date(row.credit_auth_code_expiry)) {
                    return 'expired';
                }
                return 'valid';
            }
            return false;
        };

        let status = false;
        let matchedRow = null;
        if (branchRes.rows.length > 0) {
            status = checkCode(branchRes.rows[0]);
            if (status === 'valid') matchedRow = branchRes.rows[0];
        }
        if (status !== 'valid' && branchId !== 1 && mainRes.rows.length > 0) {
            const mainStatus = checkCode(mainRes.rows[0]);
            if (mainStatus === 'valid') {
                status = 'valid';
                matchedRow = mainRes.rows[0];
            }
            else if (mainStatus === 'default' && status !== 'valid') status = 'default';
            else if (mainStatus === 'expired' && status !== 'expired') status = 'expired';
        }

        if (status === 'valid' && matchedRow) {
            // Single-use: atomically consume the code so a manager must generate a new one for the next client
            const consumed = await pool.query(
                `UPDATE system_settings
                 SET credit_auth_code = NULL, credit_auth_code_expiry = NOW()
                 WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND credit_auth_code = $3
                 RETURNING id`,
                [matchedRow.id, tenantId, matchedRow.credit_auth_code]
            );
            if (consumed.rows.length === 0) {
                return res.status(401).json({ success: false, message: 'Authorization code has already been used. Please request a new code.' });
            }
            await clearHits(attemptKey);
            const authContext = context ? String(context).trim() : 'credit_authorization';
            let approval_token = null;
            try {
                approval_token = crypto.randomBytes(24).toString('hex');
                await pool.query(
                    `INSERT INTO pos_approval_tokens (tenant_id, token, approver_id, approver_name, approver_role, reason, max_discount, expires_at)
                     VALUES ($1, $2, NULL, 'Auth Code', 'manager', $3, NULL, NOW() + INTERVAL '10 minutes')`,
                    [tenantId, approval_token, authContext]
                );
            } catch (tokErr) {
                console.warn('POST /api/verify-auth-code token insert skipped:', tokErr.message);
                approval_token = null;
            }
            await logActivity(req, 'USE_AUTH_CODE', {
                branch_id: branchId,
                used_by: req.user.name || req.user.username || req.user.email || req.user.id,
                customer_id: customer_id || null,
                customer_name: customer_name ? String(customer_name).trim() : null,
                context: authContext
            });
            res.json({ success: true, approval_token });
        } else if (status === 'default') {
            await logActivity(req, 'AUTH_CODE_FAILED', { branch_id: branchId, reason: 'factory_default', customer_id: customer_id || null, customer_name: customer_name || null });
            res.status(401).json({ success: false, message: 'The authorization code is still the factory default (123456). A manager must set a new code in Credit Management before it can be used.' });
        } else if (status === 'expired') {
            await logActivity(req, 'AUTH_CODE_FAILED', { branch_id: branchId, reason: 'expired', customer_id: customer_id || null, customer_name: customer_name || null });
            res.status(401).json({ success: false, message: 'Authorization code has expired' });
        } else {
            await logActivity(req, 'AUTH_CODE_FAILED', { branch_id: branchId, reason: 'invalid_code', customer_id: customer_id || null, customer_name: customer_name || null });
            res.status(401).json({ success: false, message: 'Invalid authorization code' });
        }
    } catch (err) {
        console.error('[AUTH-VERIFY] Error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

app.get('/api/settings/auth-code', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const branchId = req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
    const tenantId = req.user.tenant_id || 1;
    try {
        const result = await pool.query('SELECT credit_auth_code, credit_auth_code_expiry FROM system_settings WHERE branch_id = $1 AND COALESCE(tenant_id, 1) = $2', [branchId, tenantId]);
        if (result.rows.length > 0) {
            res.json(result.rows[0]);
        } else {
            res.json({});
        }
    } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

app.post('/api/settings/auth-code', authenticateToken, requireRole(MANAGER_ROLES), requirePermission('settings', 'edit'), async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    const userCheck = await pool.query('SELECT store_id FROM users WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [req.user.id, tenantId]);
    const branchId = userCheck.rows[0]?.store_id || req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));

    // Generate 6-digit code and set 24h expiry
    const code = crypto.randomInt(100000, 1000000).toString();
    const expiry = new Date(Date.now() + 24 * 60 * 60 * 1000);

    try {
        const check = await pool.query('SELECT id FROM system_settings WHERE branch_id = $1 AND COALESCE(tenant_id, 1) = $2', [branchId, tenantId]);

        if (check.rows.length > 0) {
            await pool.query('UPDATE system_settings SET credit_auth_code = $1, credit_auth_code_expiry = $2 WHERE id = $3 AND COALESCE(tenant_id, 1) = $4', [code, expiry, check.rows[0].id, tenantId]);
        } else {
            await pool.query(`
                INSERT INTO system_settings (branch_id, tenant_id, credit_auth_code, credit_auth_code_expiry, store_name, currency_symbol, vat_rate)
                VALUES ($1, $2, $3, $4, 'OKWESIWA CO LTD', '₵ (GHS)', 0.00)
            `, [branchId, tenantId, code, expiry]);
        }

        await logActivity(req, 'GENERATE_AUTH_CODE');
        res.json({ success: true, code, expiry });
    } catch (err) {
        console.error('[AUTH-GEN] Error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// ============ CUSTOMER MANAGEMENT ENDPOINTS ============

let customerExtSchemaReady = false;
async function ensureCustomerExtendedSchema() {
    if (customerExtSchemaReady) return;
    const ddl = adminPool || pool;
    try {
        await ddl.query(`
            ALTER TABLE customers ADD COLUMN IF NOT EXISTS opening_balance NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE customers ADD COLUMN IF NOT EXISTS opening_balance_paid NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS tenant_id INTEGER DEFAULT 1;
            ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS payment_method VARCHAR(40) DEFAULT 'cash';
            ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS paid_on TIMESTAMPTZ DEFAULT NOW();
            ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS reference VARCHAR(120) DEFAULT '';
            ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT '';
            ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS document_name VARCHAR(255) DEFAULT '';
            ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS document_mime VARCHAR(120) DEFAULT '';
            ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS document_data TEXT DEFAULT '';
            CREATE TABLE IF NOT EXISTS customer_documents (
                id SERIAL PRIMARY KEY,
                tenant_id INTEGER NOT NULL DEFAULT 1,
                customer_id INTEGER NOT NULL,
                kind VARCHAR(20) DEFAULT 'document',
                title VARCHAR(255) DEFAULT '',
                note TEXT DEFAULT '',
                file_name VARCHAR(255) DEFAULT '',
                file_mime VARCHAR(120) DEFAULT '',
                file_data TEXT DEFAULT '',
                created_by INTEGER NULL,
                created_by_name VARCHAR(120) DEFAULT '',
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        customerExtSchemaReady = true;
    } catch (e) {
        console.warn('Customer extended schema notice:', e.message);
    }
}

app.get('/api/customers', authenticateToken, async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    try {
        await ensureCustomerExtendedSchema();
        const [result, bizProfile, txAgg, payAgg] = await Promise.all([
            pool.query('SELECT * FROM customers WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL ORDER BY name', [tenantId]),
            resolveTenantBusinessProfile(tenantId, req.user.store_id || null).catch(() => ({})),
            pool.query(
                `SELECT customer_id,
                        COUNT(*)::int AS sales_count,
                        COALESCE(SUM(total_amount), 0) AS total_sales,
                        COALESCE(SUM(CASE WHEN COALESCE(paid_amount, 0) <= 0 AND COALESCE(balance_due, 0) <= 0 AND status = 'completed' AND COALESCE(is_return, false) = false THEN total_amount ELSE COALESCE(paid_amount, 0) END), 0) AS total_paid_tx,
                        COALESCE(SUM(COALESCE(balance_due, 0)), 0) AS total_due_tx
                 FROM transactions
                 WHERE customer_id IS NOT NULL
                   AND COALESCE(tenant_id, 1) = $1
                   AND LOWER(COALESCE(status, '')) NOT IN ('deleted', 'voided', 'cancelled')
                 GROUP BY customer_id`,
                [tenantId]
            ).catch(() => ({ rows: [] })),
            pool.query(
                `SELECT customer_id, COALESCE(SUM(amount), 0) AS debt_paid
                 FROM customer_payments
                 WHERE customer_id IS NOT NULL AND COALESCE(tenant_id, 1) = $1
                 GROUP BY customer_id`,
                [tenantId]
            ).catch(() => ({ rows: [] }))
        ]);
        const businessName = (bizProfile && bizProfile.store_name) || 'OKWESIWA CO LTD';
        const txMap = new Map(txAgg.rows.map(r => [String(r.customer_id), r]));
        const payMap = new Map(payAgg.rows.map(r => [String(r.customer_id), Number(r.debt_paid || 0)]));
        const enriched = result.rows.map(c => {
            const tx = txMap.get(String(c.id)) || {};
            const extraPaid = payMap.get(String(c.id)) || 0;
            const totalSales = Number(Number(tx.total_sales || 0).toFixed(2));
            const totalPaid = Number((Number(tx.total_paid_tx || 0) + extraPaid).toFixed(2));
            const openingBal = Number(c.opening_balance || 0);
            const openingPaid = Number(c.opening_balance_paid || 0);
            const openingDue = Math.max(0, Number((openingBal - openingPaid).toFixed(2)));
            const currentBal = Math.max(0, Number(c.current_balance || 0));
            return {
                ...c,
                business_name: businessName,
                sales_count: Number(tx.sales_count || 0),
                total_sales: totalSales,
                total_paid: totalPaid,
                total_sale_due: currentBal,
                opening_balance: openingBal,
                opening_balance_paid: openingPaid,
                opening_balance_due: openingDue
            };
        });
        await logActivity(req, 'VIEW_CUSTOMER_LIST');
        res.json(enriched);
    } catch (err) {
        console.error('GET /api/customers error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

app.post('/api/customers', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const { name, phone, email, creditLimit, status } = req.body;
    const tenantId = req.user.tenant_id || 1;
    try {
        const userCheck = await pool.query('SELECT id FROM users WHERE id = $1', [req.user.id]);
        if (userCheck.rows.length === 0) return res.status(401).json({ message: 'User session invalid. Please logout and login again.' });

        if (!name) return res.status(400).json({ message: 'Customer name is required' });

        const limit = Math.max(0, parseFloat(creditLimit) || 0);

        // Restore if a soft-deleted customer with same phone exists in this tenant
        if (phone) {
            const deletedRes = await pool.query(
                'SELECT id, account_number FROM customers WHERE phone = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NOT NULL LIMIT 1',
                [phone, tenantId]
            );
            if (deletedRes.rows.length > 0) {
                await pool.query(
                    'UPDATE customers SET name=$1, email=$2, credit_limit=$3, status=$4, deleted_at=NULL WHERE id=$5 AND COALESCE(tenant_id, 1) = $6',
                    [name, email, limit, status || 'Active', deletedRes.rows[0].id, tenantId]
                );
                await logActivity(req, 'RESTORE_CUSTOMER', { name, accountNumber: deletedRes.rows[0].account_number });
                return res.json({ success: true, restored: true, accountNumber: deletedRes.rows[0].account_number });
            }
        }

        const accountNumber = String(Date.now()).slice(-7) + String(crypto.randomInt(100, 999));

        await pool.query(
            'INSERT INTO customers (tenant_id, name, phone, email, credit_limit, account_number, status, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
            [tenantId, name, phone, email, limit, accountNumber, status || 'Active', req.user.id]
        );
        await logActivity(req, 'CREATE_CUSTOMER', { name, accountNumber });
        res.json({ success: true, accountNumber });
    } catch (err) {
        console.error('Error creating customer:', err);
        res.status(500).json({ message: 'Error creating customer' });
    }
});

app.post('/api/customers/:id/payment', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    await ensureCustomerExtendedSchema();
    const { id } = req.params;
    const tenantId = req.user.tenant_id || 1;
    const paid = parseFloat(req.body.amount);
    if (!Number.isFinite(paid) || paid <= 0) {
        return res.status(400).json({ message: 'amount must be a positive number' });
    }
    const {
        payment_method = 'cash',
        paid_on = null,
        reference = '',
        notes = '',
        apply_to = '',
        document_name = '',
        document_mime = '',
        document_data = ''
    } = req.body || {};
    const cleanDocName = String(document_name || '').trim().slice(0, 255);
    const cleanDocMime = String(document_mime || '').trim().slice(0, 120);
    const cleanDocData = String(document_data || '');
    if (cleanDocName && !SUPPLIER_ALLOWED_DOC_EXT.test(cleanDocName)) {
        return res.status(400).json({ message: 'Unsupported file type. Allowed: .pdf, .csv, .zip, .doc, .docx, .jpeg, .jpg, .png' });
    }
    if (cleanDocData.length > SUPPLIER_MAX_DOC_DATA_LEN) {
        return res.status(400).json({ message: 'Attached document exceeds the 5MB limit' });
    }
    const resolvedPaidOn = (paid_on && !Number.isNaN(new Date(paid_on).getTime())) ? new Date(paid_on) : new Date();
    const userId = req.user.id;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const curRes = await client.query(
            'SELECT id, name, current_balance, COALESCE(opening_balance, 0) AS opening_balance, COALESCE(opening_balance_paid, 0) AS opening_balance_paid FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL FOR UPDATE',
            [id, tenantId]
        );
        if (curRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Customer not found' });
        }
        const cur = curRes.rows[0];
        let newBalance = Number(cur.current_balance || 0);

        if (apply_to === 'opening') {
            const openingDue = Math.max(0, Number(cur.opening_balance || 0) - Number(cur.opening_balance_paid || 0));
            if (paid > openingDue + 0.01) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: `Payment exceeds opening balance due (GH₵ ${openingDue.toFixed(2)})` });
            }
            await client.query(
                'UPDATE customers SET opening_balance_paid = COALESCE(opening_balance_paid, 0) + $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3',
                [paid, id, tenantId]
            );
        } else {
            if (paid > newBalance + 0.01) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: `Payment exceeds customer balance (owed: GH₵ ${newBalance.toFixed(2)})` });
            }
            const custRes = await client.query(
                'UPDATE customers SET current_balance = GREATEST(0, current_balance - $1) WHERE id = $2 AND COALESCE(tenant_id, 1) = $3 RETURNING current_balance',
                [paid, id, tenantId]
            );
            newBalance = custRes.rows[0].current_balance;
        }

        // Record Payment for Statement
        await client.query(
            `INSERT INTO customer_payments (tenant_id, customer_id, amount, recorded_by, payment_method, paid_on, reference, notes, document_name, document_mime, document_data)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [tenantId, id, paid, userId, String(payment_method || 'cash'), resolvedPaidOn, String(reference || '').trim(), String(notes || '').trim(), cleanDocName, cleanDocMime, cleanDocData]
        );

        // Add to Ledger (Part 2)
        await client.query(
            `INSERT INTO customer_ledger (customer_id, date, description, type, credit, balance) 
             VALUES ($1, $4, $5, 'PAYMENT', $2, $3)`,
            [id, paid, newBalance, resolvedPaidOn, notes ? `Payment Received — ${String(notes).slice(0, 120)}` : 'Payment Received']
        );

        // Mirror attached payment document into customer_documents
        if (cleanDocName && cleanDocData) {
            await client.query(
                `INSERT INTO customer_documents (tenant_id, customer_id, kind, title, note, file_name, file_mime, file_data, created_by, created_by_name)
                 VALUES ($1, $2, 'document', $3, $4, $5, $6, $7, $8, $9)`,
                [
                    tenantId,
                    id,
                    `Payment Receipt (${paid.toFixed(2)})`,
                    String(notes || `Attached to ${payment_method} payment on ${resolvedPaidOn.toISOString().slice(0, 10)}`).trim(),
                    cleanDocName,
                    cleanDocMime,
                    cleanDocData,
                    userId || null,
                    String(req.user.name || req.user.username || 'Staff')
                ]
            );
        }

        await client.query('COMMIT');
        await logActivity(req, 'CUSTOMER_DEBT_PAYMENT', { customerId: id, amount: paid, payment_method, apply_to: apply_to || 'balance', has_document: Boolean(cleanDocName) });
        res.json({ success: true, new_balance: newBalance });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('POST /api/customers/:id/payment error:', err);
        res.status(500).json({ message: 'Error processing payment' });
    } finally {
        client.release();
    }
});

// Customer Sales History
app.get('/api/customers/:id/sales', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    const customerId = parseInt(req.params.id, 10);
    if (!Number.isFinite(customerId) || customerId <= 0) return res.status(400).json({ message: 'Invalid customer ID' });
    const tenantId = req.user.tenant_id || 1;
    try {
        const custRes = await pool.query('SELECT id, name FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL', [customerId, tenantId]);
        if (!custRes.rows.length) return res.status(404).json({ message: 'Customer not found' });
        const txRes = await pool.query(
            `SELECT id, receipt_number, created_at, store_location, payment_method, status, is_return,
                    total_amount,
                    CASE WHEN COALESCE(paid_amount, 0) <= 0 AND COALESCE(balance_due, 0) <= 0 AND status = 'completed' AND COALESCE(is_return, false) = false
                         THEN COALESCE(total_amount, 0)
                         ELSE COALESCE(paid_amount, 0)
                    END AS paid_amount,
                    COALESCE(balance_due, 0) AS balance_due,
                    items
             FROM transactions
             WHERE customer_id = $1
               AND COALESCE(tenant_id, 1) = $2
               AND LOWER(COALESCE(status, '')) NOT IN ('deleted', 'voided', 'cancelled')
             ORDER BY created_at DESC, id DESC
             LIMIT 300`,
            [customerId, tenantId]
        );
        res.json({ customer: custRes.rows[0], sales: txRes.rows });
    } catch (err) {
        console.error('GET /api/customers/:id/sales error:', err);
        res.status(500).json({ message: 'Failed to load customer sales' });
    }
});

// Customer Documents & Notes
app.get('/api/customers/:id/documents', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    await ensureCustomerExtendedSchema();
    const customerId = parseInt(req.params.id, 10);
    if (!Number.isFinite(customerId) || customerId <= 0) return res.status(400).json({ message: 'Invalid customer ID' });
    const tenantId = req.user.tenant_id || 1;
    try {
        const docsRes = await pool.query(
            `SELECT id, kind, title, note, file_name, file_mime, (LENGTH(COALESCE(file_data, '')) > 0) AS has_file, created_by_name, created_at
             FROM customer_documents
             WHERE customer_id = $1 AND COALESCE(tenant_id, 1) = $2
             ORDER BY created_at DESC, id DESC`,
            [customerId, tenantId]
        );
        res.json({ documents: docsRes.rows });
    } catch (err) {
        res.status(500).json({ message: 'Failed to load customer documents' });
    }
});

app.get('/api/customers/:id/documents/:docId/download', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    await ensureCustomerExtendedSchema();
    const customerId = parseInt(req.params.id, 10);
    const docId = parseInt(req.params.docId, 10);
    if (!Number.isFinite(customerId) || !Number.isFinite(docId)) return res.status(400).json({ message: 'Invalid ID' });
    const tenantId = req.user.tenant_id || 1;
    try {
        const r = await pool.query(
            'SELECT file_name, file_mime, file_data FROM customer_documents WHERE id = $1 AND customer_id = $2 AND COALESCE(tenant_id, 1) = $3',
            [docId, customerId, tenantId]
        );
        if (!r.rows.length || !r.rows[0].file_data) return res.status(404).json({ message: 'Document not found' });
        res.json(r.rows[0]);
    } catch (err) {
        res.status(500).json({ message: 'Failed to download document' });
    }
});

app.post('/api/customers/:id/documents', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    await ensureCustomerExtendedSchema();
    const customerId = parseInt(req.params.id, 10);
    if (!Number.isFinite(customerId) || customerId <= 0) return res.status(400).json({ message: 'Invalid customer ID' });
    const tenantId = req.user.tenant_id || 1;
    const title = String(req.body?.title || '').trim().slice(0, 255);
    const note = String(req.body?.note || '').trim();
    const fileName = String(req.body?.file_name || '').trim().slice(0, 255);
    const fileMime = String(req.body?.file_mime || '').trim().slice(0, 120);
    const fileData = String(req.body?.file_data || '');
    if (!note && !fileData) return res.status(400).json({ message: 'Provide a note or attach a document' });
    if (fileName && !SUPPLIER_ALLOWED_DOC_EXT.test(fileName)) {
        return res.status(400).json({ message: 'Unsupported file type. Allowed: .pdf, .csv, .zip, .doc, .docx, .jpeg, .jpg, .png' });
    }
    if (fileData.length > SUPPLIER_MAX_DOC_DATA_LEN) {
        return res.status(400).json({ message: 'Document exceeds the 5MB limit' });
    }
    try {
        const custOk = await pool.query('SELECT id FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL', [customerId, tenantId]);
        if (!custOk.rows.length) return res.status(404).json({ message: 'Customer not found' });
        const kind = fileData ? 'document' : 'note';
        const ins = await pool.query(
            `INSERT INTO customer_documents (tenant_id, customer_id, kind, title, note, file_name, file_mime, file_data, created_by, created_by_name)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING id, kind, title, note, file_name, file_mime, (LENGTH(COALESCE(file_data, '')) > 0) AS has_file, created_by_name, created_at`,
            [tenantId, customerId, kind, title || (fileData ? fileName : 'Customer Note'), note, fileName, fileMime, fileData, req.user.id || null, String(req.user.name || req.user.username || 'Staff')]
        );
        await logActivity(req, 'ADD_CUSTOMER_DOCUMENT', { customer_id: customerId, kind, title: ins.rows[0].title, file_name: fileName });
        res.status(201).json({ success: true, document: ins.rows[0] });
    } catch (err) {
        res.status(500).json({ message: 'Failed to save document/note' });
    }
});

app.delete('/api/customers/:id/documents/:docId', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureCustomerExtendedSchema();
    const customerId = parseInt(req.params.id, 10);
    const docId = parseInt(req.params.docId, 10);
    if (!Number.isFinite(customerId) || !Number.isFinite(docId)) return res.status(400).json({ message: 'Invalid ID' });
    const tenantId = req.user.tenant_id || 1;
    try {
        const del = await pool.query(
            'DELETE FROM customer_documents WHERE id = $1 AND customer_id = $2 AND COALESCE(tenant_id, 1) = $3 RETURNING id',
            [docId, customerId, tenantId]
        );
        if (!del.rows.length) return res.status(404).json({ message: 'Document/note not found' });
        await logActivity(req, 'DELETE_CUSTOMER_DOCUMENT', { customer_id: customerId, doc_id: docId });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ message: 'Failed to delete document/note' });
    }
});

app.get('/api/customers/:id', authenticateToken, async (req, res) => {
    const tenantId = req.user.tenant_id || 1;
    try {
        const result = await pool.query('SELECT * FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL', [req.params.id, tenantId]);
        if (result.rows.length === 0) return res.status(404).json({ message: 'Customer not found' });
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

app.put('/api/customers/:id', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    await ensureCustomerExtendedSchema();
    const { id } = req.params;
    const tenantId = req.user.tenant_id || 1;
    const { name, phone, email, creditLimit, company_name, site_location, customer_type, status, opening_balance } = req.body;

    try {
        const currentRes = await pool.query('SELECT * FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL', [id, tenantId]);
        if (currentRes.rows.length === 0) return res.status(404).json({ message: 'Customer not found' });

        const current = currentRes.rows[0];
        const newName = name !== undefined && String(name).trim() ? String(name).trim() : current.name;
        const newPhone = phone !== undefined ? String(phone).trim() : current.phone;
        const newEmail = email !== undefined ? String(email).trim() : current.email;
        const newCompany = company_name !== undefined ? String(company_name).trim() : (current.company_name || '');
        const newSite = site_location !== undefined ? String(site_location).trim() : (current.site_location || '');
        const newType = customer_type !== undefined ? String(customer_type).trim() : (current.customer_type || 'Retail');
        const newStatus = status !== undefined ? (String(status).toLowerCase() === 'inactive' ? 'Inactive' : 'Active') : (current.status || 'Active');
        const newOpening = (opening_balance !== undefined && opening_balance !== null && opening_balance !== '') ? Math.max(0, Number(opening_balance) || 0) : Number(current.opening_balance || 0);

        let message = 'Customer updated successfully';
        let newLimit = current.credit_limit;

        // Handle Credit Limit Change
        if (creditLimit !== undefined && creditLimit !== '' && parseFloat(creditLimit) !== parseFloat(current.credit_limit)) {
            if (req.user.role === 'super_admin' || req.user.role === 'ceo' || req.user.role === 'admin') {
                newLimit = Math.max(0, parseFloat(creditLimit) || 0);
                await pool.query(
                    'UPDATE customers SET name = $1, phone = $2, email = $3, company_name = $4, site_location = $5, customer_type = $6, status = $7, opening_balance = $8, credit_limit = $9, pending_credit_limit = NULL WHERE id = $10 AND COALESCE(tenant_id, 1) = $11',
                    [newName, newPhone, newEmail, newCompany, newSite, newType, newStatus, newOpening, newLimit, id, tenantId]
                );
            } else {
                await pool.query(
                    'UPDATE customers SET name = $1, phone = $2, email = $3, company_name = $4, site_location = $5, customer_type = $6, status = $7, opening_balance = $8, pending_credit_limit = $9 WHERE id = $10 AND COALESCE(tenant_id, 1) = $11',
                    [newName, newPhone, newEmail, newCompany, newSite, newType, newStatus, newOpening, Math.max(0, parseFloat(creditLimit) || 0), id, tenantId]
                );
                message = 'Credit limit increase requested. Sent to CEO for approval.';
            }
        } else {
            await pool.query(
                'UPDATE customers SET name = $1, phone = $2, email = $3, company_name = $4, site_location = $5, customer_type = $6, status = $7, opening_balance = $8 WHERE id = $9 AND COALESCE(tenant_id, 1) = $10',
                [newName, newPhone, newEmail, newCompany, newSite, newType, newStatus, newOpening, id, tenantId]
            );
        }

        await logActivity(req, 'UPDATE_CUSTOMER', { id, creditLimit: newLimit, opening_balance: newOpening });
        res.json({ success: true, message });
    } catch (err) {
        console.error('PUT /api/customers/:id error:', err);
        res.status(500).json({ message: 'Error updating customer' });
    }
});

app.delete('/api/customers/:id', authenticateToken, requireRole(MANAGER_ROLES), async (req, res) => {
    const { id } = req.params;
    const tenantId = req.user.tenant_id || 1;
    const client = await pool.connect();
    try {
        const result = await client.query(
            'UPDATE customers SET deleted_at = NOW() WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL RETURNING id',
            [id, tenantId]
        );

        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Customer not found' });
        }

        await client.query('COMMIT');
        await logActivity(req, 'SOFT_DELETE_CUSTOMER', { id });
        res.json({ success: true, message: 'Customer hidden (payment history & records retained for compliance)' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error deleting customer:', err);
        res.status(500).json({ message: 'Error deleting customer: ' + err.message });
    } finally {
        client.release();
    }
});

// --- CUSTOMER STATEMENTS & REPORTING ---

async function getCustomerStatementData(customerId, month, year, tenantId = 1) {
    const now = new Date();
    const targetYear = year || now.getFullYear();
    const targetMonth = month || (now.getMonth() + 1); // 1-12

    const startDate = `${targetYear}-${targetMonth}-01`;
    // Calculate end date (last day of the month)
    const endDate = new Date(targetYear, targetMonth, 0).toISOString().split('T')[0];

    // Get Customer
    const custRes = await pool.query('SELECT * FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL', [customerId, tenantId]);
    if (custRes.rows.length === 0) throw new Error('Customer not found');
    const customer = custRes.rows[0];

    // Get Purchases (Credit Transactions)
    const purchasesRes = await pool.query(`
        SELECT id, receipt_number, total_amount, created_at, items 
        FROM transactions 
        WHERE customer_id = $1 AND payment_method = 'credit' 
        AND created_at >= $2::date AND created_at <= ($3::date + INTERVAL '1 day')
        ORDER BY created_at ASC
    `, [customerId, startDate, endDate]);

    // Get Payments
    const paymentsRes = await pool.query(`
        SELECT id, amount, payment_date 
        FROM customer_payments 
        WHERE customer_id = $1 
        AND payment_date >= $2::date AND payment_date <= ($3::date + INTERVAL '1 day')
        ORDER BY payment_date ASC
    `, [customerId, startDate, endDate]);

    return { customer, purchases: purchasesRes.rows, payments: paymentsRes.rows, period: { month: targetMonth, year: targetYear } };
}

app.get('/api/customers/:id/statement', authenticateToken, async (req, res) => {
    try {
        const data = await getCustomerStatementData(req.params.id, req.query.month, req.query.year, req.user.tenant_id || 1);
        res.json(data);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: err.message || 'Error generating statement' });
    }
});

// New endpoint for detailed statement data (with transaction-level debit/credit/balance)
app.get('/api/customers/:id/statement-data', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    try {
        const customerId = req.params.id;
        const month = req.query.month || new Date().getMonth() + 1;
        const year = req.query.year || new Date().getFullYear();

        const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
        const endDate = new Date(year, month, 0).toISOString().split('T')[0];

        // Get Customer
        const custRes = await pool.query('SELECT * FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL', [customerId, req.user.tenant_id || 1]);
        if (custRes.rows.length === 0) {
            return res.status(404).json({ message: 'Customer not found' });
        }
        const customer = custRes.rows[0];

        // Worked out from the sales, returns and payments themselves: the old ledger table left out till credit sales
        const tenantId = req.user.tenant_id || 1;
        const rowsOf = async (sql, params) => (await pool.query(sql, params)).rows;
        const account = await figures.customerAccount(rowsOf, Number(customerId), tenantId);
        const saleRows = await rowsOf(
            `SELECT id, created_at, receipt_number, COALESCE(is_return, false) AS is_return FROM transactions
             WHERE customer_id = $1 AND COALESCE(tenant_id, 1) = $2 AND LOWER(COALESCE(status, '')) IN (${figures.SALE_STATUS_SQL})`, [customerId, tenantId]);
        const moves = [
            ...(account.opening ? [{ date: account.opened, description: 'Balance brought forward', debit: Math.max(0, account.opening), credit: Math.max(0, -account.opening) }] : []),
            ...saleRows.map(t => t.is_return
                ? { date: t.created_at, description: `Credit Return - ${t.receipt_number}`, debit: 0, credit: account.cancelled.get(t.id) || 0 }
                : { date: t.created_at, description: `Credit Sale - ${t.receipt_number}`, debit: account.charged.get(t.id) || 0, credit: 0 }),
            ...account.payments.map(x => ({ date: x.date, description: x.notes ? `Payment Received — ${x.notes}` : 'Payment Received', debit: 0, credit: x.amount }))
        ].filter(m => m.debit || m.credit).sort((x, y) => new Date(x.date) - new Date(y.date));
        const periodStart = new Date(`${startDate}T00:00:00Z`);
        const periodEnd = new Date(`${endDate}T23:59:59.999Z`);
        const openingBalance = moves.filter(m => new Date(m.date) < periodStart).reduce((sum, m) => sum + m.debit - m.credit, 0);
        let runningBalance = openingBalance;
        const transactions = moves.filter(m => new Date(m.date) >= periodStart && new Date(m.date) <= periodEnd).map(m => {
            runningBalance += m.debit - m.credit;
            return { ...m, balance: Number(runningBalance.toFixed(2)) };
        });

        const closingBalance = runningBalance;

        res.json({
            customer: {
                id: customer.id,
                name: customer.name,
                phone: customer.phone,
                email: customer.email
            },
            openingBalance,
            transactions,
            closingBalance,
            period: { month: parseInt(month), year: parseInt(year) }
        });
    } catch (err) {
        console.error('Error fetching statement data:', err);
        res.status(500).json({ message: err.message || 'Error fetching statement data' });
    }
});

// Detailed bank/credit-card-style Customer Profile & Account Statement (all purchases, returns, invoices & payments)
app.get('/api/customers/:id/profile-statement', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    try {
        const customerId = parseInt(req.params.id, 10);
        if (!Number.isFinite(customerId) || customerId <= 0) {
            return res.status(400).json({ message: 'Invalid customer ID' });
        }
        const tenantId = req.user.tenant_id || 1;
        const custRes = await pool.query(
            `SELECT id, name, phone, email, account_number, credit_limit, current_balance, status,
                    COALESCE(customer_type, 'Retail') AS customer_type,
                    COALESCE(company_name, '') AS company_name,
                    COALESCE(site_location, '') AS site_location,
                    COALESCE(price_group, 'retail') AS price_group,
                    created_at
             FROM customers
             WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL`,
            [customerId, tenantId]
        );
        if (custRes.rows.length === 0) {
            return res.status(404).json({ message: 'Customer not found' });
        }
        const customer = custRes.rows[0];

        // Optional date window (YYYY-MM-DD); if omitted or from='all', return full history
        const dateRe = /^\d{4}-\d{2}-\d{2}$/;
        const fromDate = (req.query.from && dateRe.test(String(req.query.from))) ? String(req.query.from) : null;
        const toDate = (req.query.to && dateRe.test(String(req.query.to))) ? String(req.query.to) : null;

        // Fetch full OKWESIWA CO LTD store location, contact, email, TIN & payment details for statement masthead
        const preferredBranchId = req.user.store_id || null;
        const biz = await resolveTenantBusinessProfile(tenantId, preferredBranchId);
        const business = {
            name: biz.store_name || 'OKWESIWA CO LTD',
            address: biz.address || biz.location || '',
            phone: biz.phone || '',
            email: biz.email || '',
            tin: biz.tax_id || '',
            logo_url: biz.logo_url || '/okwesiwa-logo.svg',
            bank_name: biz.bank_name || '',
            bank_account_name: biz.bank_account_name || '',
            bank_account_number: biz.bank_account_number || '',
            bank_branch: biz.bank_branch || '',
            momo_number: biz.momo_number || '',
            momo_name: biz.momo_name || ''
        };

        // Fetch ALL linked POS/sales transactions for this customer (Cash, MoMo, Card, Credit, Split, Returns)
        const txRes = await pool.query(
            `SELECT id, receipt_number, total_amount, payment_method, store_location, items,
                    created_at, status, COALESCE(is_return, false) AS is_return
             FROM transactions
             WHERE customer_id = $1 AND COALESCE(tenant_id, 1) = $2
               AND LOWER(COALESCE(status, '')) IN (${figures.SALE_STATUS_SQL})
             ORDER BY created_at ASC, id ASC`,
            [customerId, tenantId]
        );
        const account = await figures.customerAccount(async (sql, params) => (await pool.query(sql, params)).rows, customerId, tenantId);

        const parseItems = (raw) => {
            if (!raw) return [];
            let arr = raw;
            if (typeof raw === 'string') {
                try { arr = JSON.parse(raw); } catch (_) { return []; }
            }
            if (!Array.isArray(arr)) return [];
            return arr.map((it) => {
                const qty = Number(it.qty ?? it.quantity ?? 1) || 1;
                const price = Number(it.price ?? it.unit_price ?? 0) || 0;
                const lineTotal = Number(it.total ?? (qty * price)) || 0;
                return {
                    name: String(it.name || it.product_name || 'Item'),
                    qty,
                    price,
                    total: Number(lineTotal.toFixed(2))
                };
            });
        };

        const fmtMethod = (m) => {
            const s = String(m || 'cash').toLowerCase();
            if (s === 'momo' || s === 'mobile_money') return 'Mobile Money';
            if (s === 'card') return 'Card';
            if (s === 'bank' || s === 'bank_transfer') return 'Bank Transfer';
            if (s === 'credit') return 'Credit';
            if (s === 'split') return 'Split Payment';
            return s.charAt(0).toUpperCase() + s.slice(1);
        };

        // Build unified chronological activity stream
        const events = [];
        let lifetimeSpend = 0;
        let lifetimeOrders = 0;

        for (const tx of txRes.rows) {
            const amt = Math.abs(Number(tx.total_amount || 0));
            const methodRaw = String(tx.payment_method || 'cash').toLowerCase();
            const isReturn = Boolean(tx.is_return) || Number(tx.total_amount || 0) < 0;
            // the part put on (or taken off) the customer's account; the rest was settled on the spot
            const onAccount = isReturn ? (account.cancelled.get(tx.id) || 0) : (account.charged.get(tx.id) || 0);
            const isCredit = onAccount > 0.009;
            const items = parseItems(tx.items);
            const itemCount = items.reduce((sum, it) => sum + (Number(it.qty) || 0), 0);

            if (!isReturn) {
                lifetimeSpend += amt;
                lifetimeOrders += 1;
            } else {
                lifetimeSpend = Math.max(0, lifetimeSpend - amt);
            }

            if (isReturn) {
                events.push({
                    date: tx.created_at,
                    ref: tx.receipt_number || `REF-${tx.id}`,
                    type: 'Return / Refund',
                    payment_method: fmtMethod(methodRaw),
                    branch: tx.store_location || '',
                    description: `Return / Refund (${itemCount || items.length || 1} item${(itemCount || items.length) === 1 ? '' : 's'})`,
                    items,
                    sale_amount: -amt,
                    debit: 0,
                    credit: amt,
                    balance_impact: -onAccount,
                    settled_immediately: !isCredit
                });
            } else {
                events.push({
                    date: tx.created_at,
                    ref: tx.receipt_number || `RCP-${tx.id}`,
                    type: isCredit ? 'Credit Purchase' : 'Purchase',
                    payment_method: fmtMethod(methodRaw),
                    branch: tx.store_location || '',
                    description: `${isCredit ? 'Credit Purchase' : 'Purchase'} (${itemCount || items.length || 1} item${(itemCount || items.length) === 1 ? '' : 's'})`,
                    items,
                    sale_amount: amt,
                    debit: amt,
                    credit: Number((amt - onAccount).toFixed(2)),
                    balance_impact: onAccount,
                    settled_immediately: !isCredit
                });
            }
        }

        if (account.opening) {
            events.push({
                date: account.opened, ref: 'OPENING', type: 'Opening Balance', payment_method: '', branch: '', description: 'Balance brought forward', items: [],
                sale_amount: 0, debit: Math.max(0, account.opening), credit: Math.max(0, -account.opening), balance_impact: account.opening, settled_immediately: false
            });
        }
        for (const pay of account.payments) {
            const amt = Math.abs(Number(pay.amount || 0));
            events.push({
                date: pay.date,
                ref: pay.reference || `PAY-${pay.id}`,
                type: 'Payment',
                payment_method: fmtMethod(pay.method || 'payment'),
                branch: '',
                description: pay.notes ? `Account Payment — ${pay.notes}` : 'Account Payment Received',
                items: [],
                sale_amount: 0,
                debit: 0,
                credit: amt,
                balance_impact: -amt,
                settled_immediately: false
            });
        }

        events.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

        const fromTs = fromDate ? new Date(`${fromDate}T00:00:00.000Z`).getTime() : null;
        const toTs = toDate ? new Date(`${toDate}T23:59:59.999Z`).getTime() : null;

        let openingBalance = 0;
        let runningBalance = 0;
        let totalPurchases = 0;
        let totalCharges = 0;
        let totalPayments = 0;
        let totalReturns = 0;
        let periodOrderCount = 0;
        const entries = [];

        for (const ev of events) {
            const ts = new Date(ev.date).getTime();
            if (fromTs !== null && ts < fromTs) {
                openingBalance += ev.balance_impact;
                runningBalance = openingBalance;
                continue;
            }
            if (toTs !== null && ts > toTs) {
                continue;
            }
            runningBalance += ev.balance_impact;
            if (ev.type === 'Purchase' || ev.type === 'Credit Purchase') {
                totalPurchases += ev.sale_amount;
                periodOrderCount += 1;
            }
            if (ev.type === 'Return / Refund') {
                totalReturns += Math.abs(ev.sale_amount);
            }
            totalCharges += ev.debit;
            totalPayments += ev.credit;
            entries.push({
                ...ev,
                running_balance: Number(runningBalance.toFixed(2))
            });
        }

        const creditLimit = Number(customer.credit_limit || 0);
        const currentBalance = Number(customer.current_balance || 0);
        const closingBalance = Number(runningBalance.toFixed(2));

        res.json({
            business,
            customer: {
                id: customer.id,
                name: customer.name,
                phone: customer.phone || '',
                email: customer.email || '',
                account_number: customer.account_number || `CUST-${String(customer.id).padStart(5, '0')}`,
                credit_limit: creditLimit,
                current_balance: currentBalance,
                available_credit: Math.max(0, Number((creditLimit - currentBalance).toFixed(2))),
                status: customer.status || 'Active',
                customer_type: customer.customer_type,
                company_name: customer.company_name,
                site_location: customer.site_location,
                price_group: customer.price_group,
                created_at: customer.created_at
            },
            period: {
                from: fromDate || (entries.length ? new Date(entries[0].date).toISOString().slice(0, 10) : null),
                to: toDate || new Date().toISOString().slice(0, 10)
            },
            summary: {
                opening_balance: Number(openingBalance.toFixed(2)),
                total_purchases: Number(totalPurchases.toFixed(2)),
                total_charges: Number(totalCharges.toFixed(2)),
                total_payments: Number(totalPayments.toFixed(2)),
                total_returns: Number(totalReturns.toFixed(2)),
                closing_balance: closingBalance,
                period_orders: periodOrderCount,
                lifetime_spend: Number(lifetimeSpend.toFixed(2)),
                lifetime_orders: lifetimeOrders
            },
            entries
        });
    } catch (err) {
        console.error('Error building customer profile statement:', err);
        res.status(500).json({ message: err.message || 'Failed to load customer statement' });
    }
});

app.post('/api/customers/:id/email-statement', authenticateToken, requireRole(PAGE_ROLES.STAFF_ALL), async (req, res) => {
    try {
        const customerId = req.params.id;
        let { month, year, pdfData: clientPdf } = req.body;

        // Validate and default month/year
        if (!month || !year) {
            const now = new Date();
            month = month || now.getMonth() + 1;
            year = year || now.getFullYear();
        }

        // Validate month and year ranges
        month = parseInt(month);
        year = parseInt(year);

        if (isNaN(month) || month < 1 || month > 12) {
            return res.status(400).json({ message: 'Invalid month. Please provide month between 1 and 12' });
        }

        if (isNaN(year) || year < 2020 || year > new Date().getFullYear() + 1) {
            return res.status(400).json({ message: 'Invalid year' });
        }


        // Calculate month name (needed for PDF and email)
        const monthName = new Date(year, month - 1).toLocaleString('default', { month: 'long' });

        // Get detailed statement data for PDF
        const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
        const endDate = new Date(year, month, 0).toISOString().split('T')[0];

        // Get Customer
        const custRes = await pool.query('SELECT * FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL', [customerId, req.user.tenant_id || 1]);
        if (custRes.rows.length === 0) {
            return res.status(404).json({ message: 'Customer not found' });
        }
        const customer = custRes.rows[0];
        const customerName = customer.name;

        if (!customer.email) return res.status(400).json({ message: 'Customer has no email address' });

        // Use current balance for "Amount Used" display (all-time debt)
        const amountUsed = parseFloat(customer.current_balance || 0);

        let pdfData;

        // Always use server-side PDF generation for accuracy
        {

            // The account is worked out from the sales, returns and payments themselves
            const tenantId = req.user.tenant_id || 1;
            const rowsOf = async (sql, params) => (await pool.query(sql, params)).rows;
            const account = await figures.customerAccount(rowsOf, Number(customerId), tenantId);
            const saleRows = await rowsOf(
                `SELECT id, created_at, receipt_number, total_amount, items, delivery_info, COALESCE(is_return, false) AS is_return FROM transactions
                 WHERE customer_id = $1 AND COALESCE(tenant_id, 1) = $2 AND LOWER(COALESCE(status, '')) IN (${figures.SALE_STATUS_SQL})`,
                [customerId, tenantId]
            );
            const moves = [];
            if (account.opening) moves.push({ date: account.opened, type: 'OPENING', amount: account.opening, label: 'Balance brought forward' });
            for (const t of saleRows) {
                const total = Math.abs(Number(t.total_amount || 0));
                const ref = t.receipt_number || `#${t.id}`;
                if (t.is_return) moves.push({ date: t.created_at, type: 'RETURN', amount: -(account.cancelled.get(t.id) || 0), label: `Goods returned (${ref})` });
                else moves.push({ date: t.created_at, type: 'SALE', amount: account.charged.get(t.id) || 0, total, sale: t, label: ref });
            }
            for (const x of account.payments) moves.push({ date: x.date, type: 'PAYMENT', amount: -x.amount, label: `Payment received${x.reference ? ` (${x.reference})` : ''}` });
            moves.sort((x, y) => new Date(x.date) - new Date(y.date));
            const periodStart = new Date(`${startDate}T00:00:00Z`);
            const periodEnd = new Date(`${endDate}T23:59:59.999Z`);
            const openingBalance = moves.filter(m => new Date(m.date) < periodStart).reduce((sum, m) => sum + m.amount, 0);
            const periodMoves = moves.filter(m => new Date(m.date) >= periodStart && new Date(m.date) <= periodEnd);

            // Generate PDF with password protection
            const pdfPromise = new Promise((resolve, reject) => {
                try {
                    const pdfBuffer = [];

                    const doc = new PDFDocument({
                        size: 'A4',
                        margin: 50,
                        permissions: {
                            printing: 'highResolution',
                            modifying: false,
                            copying: false
                        }
                    });

                    // Collect PDF output
                    doc.on('data', (chunk) => pdfBuffer.push(chunk));
                    doc.on('end', () => {
                        resolve(Buffer.concat(pdfBuffer));
                    });

                    doc.on('error', (err) => {
                        reject(err);
                    });

                    // ===== BUILD PDF =====

                    // Header
                    doc.fontSize(18).font('Helvetica-Bold').fillColor('#1a2a6c').text('CUSTOMER STATEMENT', { align: 'center' });
                    doc.fontSize(11).font('Helvetica').fillColor('#666').text(`${monthName} ${year}`, { align: 'center' });
                    doc.moveDown(0.5);

                    // Account Details Section
                    doc.fontSize(11).font('Helvetica-Bold').fillColor('#1a2a6c').text('ACCOUNT DETAILS', { underline: true });
                    doc.fontSize(9).font('Helvetica').fillColor('#000');

                    const creditAvailable = parseFloat(customer.credit_limit) - amountUsed;

                    const detailsBox = [
                        ['Customer Name:', customer.name],
                        ['Account Number:', customer.account_number || `#${customer.id}`],
                        ['Phone Number:', customer.phone || 'N/A'],
                        ['Statement Date:', new Date().toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })]
                    ];

                    detailsBox.forEach(([label, value]) => {
                        doc.text(`${label} ${value}`);
                    });
                    doc.moveDown(0.5);

                    // Summary Box with credit information
                    const summaryY = doc.y;
                    doc.rect(50, summaryY, 495, 85).stroke('#1a2a6c');

                    doc.fontSize(10).font('Helvetica-Bold').fillColor('#fff').rect(50, summaryY, 495, 20).fill('#1a2a6c');
                    doc.fillColor('#fff').text('ACCOUNT SUMMARY', 60, summaryY + 3);

                    doc.fontSize(9).font('Helvetica').fillColor('#000').text(`Credit Limit`, 60, summaryY + 25);
                    doc.fontSize(10).font('Helvetica-Bold').text(`GHS ${parseFloat(customer.credit_limit).toFixed(2)}`, 280, summaryY + 25);

                    doc.fontSize(9).font('Helvetica').text(`Amount Owed`, 60, summaryY + 40);
                    doc.fontSize(10).font('Helvetica-Bold').fillColor('#c62828').text(`GHS ${amountUsed.toFixed(2)}`, 280, summaryY + 40);

                    doc.fontSize(9).font('Helvetica').fillColor('#000').text(`Available Credit`, 60, summaryY + 55);
                    doc.fontSize(10).font('Helvetica-Bold').fillColor('#27ae60').text(`GHS ${creditAvailable.toFixed(2)}`, 280, summaryY + 55);

                    doc.fillColor('#000');
                    doc.y = summaryY + 90;
                    doc.moveDown(0.3);

                    // Item-based Table Header
                    const tableY = doc.y;
                    const tableX = 50;
                    const pageWidth = doc.page.width - 100;

                    // International Statement Title - aligned to the left
                    doc.fontSize(13).font('Helvetica-Bold').fillColor('#1a2a6c').text('STATEMENT OF PURCHASES', tableX, tableY, { width: pageWidth, align: 'left' });
                    doc.moveDown(0.4);

                    doc.rect(tableX, tableY, pageWidth, 18).fill('#1a2a6c');

                    // Table Headers - International style
                    doc.fontSize(9).font('Helvetica-Bold').fillColor('#fff');
                    doc.text('Date', tableX + 5, tableY + 2, { width: 60 });
                    doc.text('Item Description', tableX + 70, tableY + 2, { width: 210 });
                    doc.text('Qty', tableX + 290, tableY + 2, { width: 40, align: 'center' });
                    doc.text('Amount', tableX + 340, tableY + 2, { width: 80, align: 'right' });

                    doc.y = tableY + 20;

                    // Collect all items from all transactions for clean display
                    let allItems = [];
                    let totalAmount = 0;

                    // 1. Add Opening Balance Row if exists
                    if (Math.abs(openingBalance) > 0.01) {
                        allItems.push({
                            date: '',
                            name: 'Opening Balance (Previous Debt)',
                            qty: '-',
                            total: openingBalance,
                            isBold: true
                        });
                        totalAmount += openingBalance;
                    }

                    periodMoves.forEach((m) => {
                        const formattedDate = new Date(m.date).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
                        if (m.type === 'SALE') {
                            // what each line cost the customer, after the discount on the sale
                            const facts = figures.saleFacts(m.sale, new Map());
                            facts.lines.forEach((line) => {
                                allItems.push({ date: formattedDate, name: line.item.name || line.item.barcode || 'Item', qty: line.qty, total: line.revenue });
                                totalAmount += line.revenue;
                            });
                            const rest = m.total - facts.lines.reduce((sum, line) => sum + line.revenue, 0);
                            if (Math.abs(rest) > 0.009) { allItems.push({ date: formattedDate, name: facts.delivery ? 'Delivery' : `Sale ${m.label}`, qty: '-', total: rest }); totalAmount += rest; }
                            const paidThen = m.total - m.amount;
                            if (paidThen > 0.009) { allItems.push({ date: formattedDate, name: `Paid at sale (${m.label})`, qty: '-', total: -paidThen, isPayment: true }); totalAmount -= paidThen; }
                        } else if (Math.abs(m.amount) > 0.009) {
                            allItems.push({ date: formattedDate, name: m.label, qty: '-', total: m.amount, isPayment: m.amount < 0 });
                            totalAmount += m.amount;
                        }
                    });

                    // Display all items in clean international format
                    doc.fontSize(8).font('Helvetica').fillColor('#000');
                    let rowIdx = 0;

                    allItems.forEach((item) => {
                        if (doc.y > 700) {
                            doc.addPage();
                        }

                        const rowBg = rowIdx % 2 === 0 ? '#ffffff' : '#f8f8f8';
                        const itemY = doc.y;

                        doc.fillColor(rowBg).rect(tableX, itemY, pageWidth, 16).fill();
                        doc.rect(tableX, itemY, pageWidth, 16).stroke('#e8e8e8');

                        doc.fillColor(item.isPayment ? '#27ae60' : '#000').fontSize(8).font(item.isBold ? 'Helvetica-Bold' : 'Helvetica');
                        doc.text(item.date, tableX + 5, itemY + 3, { width: 60 });
                        doc.text(item.name.substring(0, 45), tableX + 70, itemY + 3, { width: 210 });
                        doc.text(item.qty.toString(), tableX + 290, itemY + 3, { width: 40, align: 'center' });

                        doc.fillColor('#1a2a6c').font('Helvetica-Bold');
                        if (item.isPayment) doc.fillColor('#27ae60'); // Green for payments
                        doc.text(`GHS ${Math.abs(item.total).toFixed(2)} ${item.isPayment ? '(CR)' : ''}`, tableX + 340, itemY + 3, { width: 80, align: 'right' });

                        doc.y = itemY + 17;
                        rowIdx++;
                    });

                    // Total Summary Row
                    if (doc.y > 680) {
                        doc.addPage();
                    }
                    const totalY = doc.y;
                    doc.fillColor('#1a2a6c').rect(tableX, totalY, pageWidth, 20).fill();
                    doc.fillColor('#fff').fontSize(9).font('Helvetica-Bold');
                    doc.text('CLOSING BALANCE', tableX + 5, totalY + 2, { width: 325 });
                    doc.fontSize(11).text(`GHS ${totalAmount.toFixed(2)}`, tableX + 340, totalY + 2, { width: 80, align: 'right' });

                    doc.y = totalY + 30;
                    doc.moveDown(0.5);

                    // Footer
                    doc.fontSize(9).font('Helvetica').fillColor('#1a2a6c').text('Thank you for your business.', { align: 'center' });
                    doc.fontSize(8).fillColor('#999').text('For account enquiries, please contact us at accounts@okwesiwa.com', { align: 'center' });

                    doc.end();
                } catch (err) {
                    reject(err);
                }
            });

            // Wait for PDF to be generated
            pdfData = await pdfPromise;
        }

        // Prepare email with PDF attachment
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: process.env.SMTP_PORT,
            secure: process.env.SMTP_SECURE === 'true',
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        });


        const emailHtml = `
            <div style="font-family: 'Arial', sans-serif; line-height: 1.6; color: #333; max-width: 600px;">
                <div style="background: linear-gradient(135deg, #1a2a6c, #b21f1f); padding: 30px; border-radius: 8px 8px 0 0; color: white; text-align: center;">
                    <h1 style="margin: 0; font-size: 28px;">OKWESIWA CO LTD</h1>
                    <p style="margin: 10px 0 0 0; font-size: 14px; opacity: 0.9;">Account Statement</p>
                </div>
                
                <div style="background: #f9f9f9; padding: 30px; border-radius: 0 0 8px 8px; border: 1px solid #e0e0e0;">
                    <p style="font-size: 14px; margin-bottom: 20px;">Dear <strong>${customer.name}</strong>,</p>
                    
                    <p style="font-size: 14px; margin-bottom: 20px;">
                        Please find attached your account statement for <strong style="color: #1a2a6c;">${monthName} ${year}</strong>.
                    </p>
                    
                    <div style="background: white; padding: 20px; border-left: 4px solid #b21f1f; margin: 20px 0; border-radius: 4px;">
                        <div style="display: flex; justify-content: space-between; margin-bottom: 15px;">
                            <span style="font-size: 13px; color: #666;">Credit Limit:</span>
                            <span style="font-size: 14px; font-weight: bold;">GHS ${parseFloat(customer.credit_limit).toFixed(2)}</span>
                        </div>
                            <div style="display: flex; justify-content: space-between; margin-bottom: 15px;">
                            <span style="font-size: 13px; color: #666;">Amount Used:</span>
                            <span style="font-size: 14px; font-weight: bold; color: #c62828;">GHS ${amountUsed.toFixed(2)}</span>
                        </div>
                        <div style="display: flex; justify-content: space-between; margin-bottom: 15px;">
                            <span style="font-size: 13px; color: #666;">Available Credit:</span>
                            <span style="font-size: 14px; font-weight: bold; color: #27ae60;">GHS ${(parseFloat(customer.credit_limit) - amountUsed).toFixed(2)}</span>
                        </div>
                    </div>
                    
                    <p style="font-size: 13px; color: #666; margin: 25px 0 15px 0;">
                        If you have any questions regarding your statement or account, please don't hesitate to contact us.
                    </p>
                    
                    <p style="font-size: 13px; color: #666; margin: 15px 0;">
                        <strong>Contact Us:</strong><br>
                        Phone: +233 (0) XXX XXX XXX<br>
                        Email: accounts@okwesiwa.com
                    </p>
                    
                    <p style="font-size: 12px; color: #999; margin-top: 30px; border-top: 1px solid #eee; padding-top: 20px;">
                        This is an automated message. Please do not reply to this email.<br>
                        ©️ 2026 Footprint. All rights reserved. Developed with ❤️ by <a href="https://www.whitsun.io" target="_blank">Whitsun Systems </a>
                    </p>
                </div>
            </div>
        `;

        const mailOptions = {
            from: `"OKWESIWA CO LTD Accounts" <${process.env.ADMIN_EMAIL}>`,
            to: customer.email,
            subject: `Account Statement - ${monthName} ${year}`,
            html: emailHtml,
            attachments: [{
                filename: `Statement_${monthName}_${year}_${customer.name.replace(/\s+/g, '_')}.pdf`,
                content: pdfData,
                contentType: 'application/pdf'
            }]
        };

        const info = await transporter.sendMail(mailOptions);

        await logActivity(req, 'EMAIL_STATEMENT', { customerId: req.params.id, month, year, messageId: info.messageId });
        res.json({
            success: true,
            message: 'Statement emailed successfully to ' + customer.email,
            details: {
                recipient: customer.email,
                month: monthName,
                year: year,
                messageId: info.messageId
            }
        });
    } catch (err) {
        console.error('❌ Email Statement Error:', err.message);
        console.error('Stack:', err.stack);

        // Provide specific error messages
        let errorMessage = 'Error sending statement: ' + err.message;
        let errorCode = 'STATEMENT_ERROR';

        if (err.message.includes('SMTP') || err.message.includes('connect')) {
            errorMessage = 'Email configuration error. Please check SMTP settings.';
            errorCode = 'SMTP_CONFIG_ERROR';
        } else if (err.message.includes('Authentication')) {
            errorMessage = 'Email authentication failed. Please check SMTP credentials.';
            errorCode = 'SMTP_AUTH_ERROR';
        } else if (err.message.includes('Customer not found')) {
            errorMessage = 'Customer not found';
            errorCode = 'CUSTOMER_NOT_FOUND';
        } else if (err.message.includes('no email')) {
            errorMessage = 'Customer does not have an email address on file';
            errorCode = 'NO_CUSTOMER_EMAIL';
        }

        res.status(500).json({
            success: false,
            message: errorMessage,
            code: errorCode,
            details: process.env.NODE_ENV === 'development' ? err.message : undefined
        });
    }
});

// Reset Password Route (after email confirmation)
app.post('/api/reset-password', authLimiter, async (req, res) => {
    const { token, newPassword } = req.body;

    try {
        // Hash the token from the user to compare with the stored hashed token
        const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

        // 1. Validate token and expiry
        const userRes = await pool.query(
            'SELECT id FROM users WHERE reset_token = $1 AND reset_token_expiry > NOW()',
            [hashedToken]
        );

        if (userRes.rows.length === 0) {
            return res.status(400).json({ message: 'Invalid or expired reset link. Please try again.' });
        }

        const userId = userRes.rows[0].id;

        // 2. Hash new password
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        // 3. Update password and clear reset token fields
        await pool.query(
            'UPDATE users SET password = $1, reset_token = NULL, reset_token_expiry = NULL WHERE id = $2',
            [hashedPassword, userId]
        );

        // Log activity
        await logActivity({ user: { id: userId } }, 'PASSWORD_RESET_CONFIRMED', { userId });

        res.json({ success: true, message: 'Password has been reset successfully.' });

    } catch (error) {
        console.error('Password reset confirmation error:', error);
        res.status(500).json({ message: 'Error resetting password. Please try again.' });
    }
});

// ============ MODULAR FOUNDATION ROUTES (Roles, Audit, Backups, POS) ============
const rolesRouter = require('./routes/roles');
const auditRouter = require('./routes/audit');
const { router: backupsRouter, startNightlyBackupScheduler } = require('./routes/backups');
const posRouter = require('./routes/pos');
const dailyCloseRouter = require('./routes/daily-close');
const coreReportsRouter = require('./routes/reports-core');
const catalogOpsRouter = require('./routes/catalog-ops');
const allReportsRouter = require('./routes/reports-all');
const ceoLiveRouter = require('./routes/ceo-live');
const extrasRouter = require('./routes/extras');
const businessConfigRouter = require('./routes/business-config');
const expensesRouter = require('./routes/expenses');
const accountingRouter = require('./routes/accounting');
const payrollRouter = require('./routes/payroll');
app.use(rolesRouter);
app.use(businessConfigRouter);
app.use(expensesRouter);
app.use(accountingRouter);
app.use(payrollRouter);
app.use(auditRouter);
app.use(backupsRouter);
app.use(posRouter);
app.use(dailyCloseRouter);
app.use(coreReportsRouter);
app.use(catalogOpsRouter);
app.use(allReportsRouter);
app.use(ceoLiveRouter);
app.use(extrasRouter);

// ============ TAX MANAGEMENT (CEO Portal) ============

// Get active tax rules (Public for POS - isolated per branch)
app.get('/api/taxes/active', authenticateToken, async (req, res) => {
    try {
        const branchId = req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
        const userType = req.user.type || 'staff';

        // 1. Fetch Additional Taxes (POS only gets 'pos' or 'both'; company portal gets 'company' or 'both')
        const tenantId = req.user.tenant_id || 1;
        const allowedScopes = userType === 'company' ? "('company', 'both')" : "('pos', 'both')";
        let query = `SELECT id, name, rate, COALESCE(tax_scope, 'both') AS tax_scope FROM tax_rules WHERE status = 'Active' AND branch_id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL AND COALESCE(tax_scope, 'both') IN ${allowedScopes} ORDER BY name ASC`;
        let params = [branchId, tenantId];

        // Refined Isolation: Global taxes (Branch 1) flow to ALL physical branches of the same company but NOT to Company Portals
        if (userType !== 'company') {
            query = `SELECT id, name, rate, COALESCE(tax_scope, 'both') AS tax_scope FROM tax_rules WHERE status = 'Active' AND (branch_id = $1 OR branch_id = 1) AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL AND COALESCE(tax_scope, 'both') IN ${allowedScopes} ORDER BY name ASC`;
        }

        const rulesRes = await pool.query(query, params);
        let rules = rulesRes.rows;

        // 2. Fetch System VAT (for consistency with POS expectations)
        let settingsRes = await pool.query("SELECT vat_rate FROM system_settings WHERE branch_id = $1 AND COALESCE(tenant_id, 1) = $2", [branchId, tenantId]);
        if (settingsRes.rows.length === 0) {
            settingsRes = await pool.query("SELECT vat_rate FROM system_settings WHERE COALESCE(tenant_id, 1) = $1 ORDER BY branch_id ASC LIMIT 1", [tenantId]);
        }

        const vatRate = settingsRes.rows.length > 0 ? parseFloat(settingsRes.rows[0].vat_rate) : 0;

        // 3. Combine (add VAT if it's not already explicitly in the list)
        if (vatRate > 0 && !rules.some(r => r.name.toUpperCase() === 'VAT')) {
            rules.unshift({ id: 'vat', name: 'VAT', rate: vatRate, status: 'Active' });
        }

        res.json(rules);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Get all tax rules for Management (isolated per portal)
app.get('/api/taxes', authenticateToken, async (req, res) => {
    // Allow admin, ceo, or company users
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.type !== 'company') {
        return res.status(403).json({ message: 'Unauthorized' });
    }

    try {
        const branchId = req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
        const userType = req.user.type || 'staff';

        let query = 'SELECT * FROM tax_rules WHERE branch_id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL ORDER BY created_at DESC';
        let params = [branchId, req.user.tenant_id || 1];

        // Management Isolation: CEO/Admin can see all of their own company's tax rules (never another company's)
        if (userType !== 'company' && (req.user.role === 'super_admin' || req.user.role === 'ceo' || req.user.role === 'admin')) {
            query = 'SELECT * FROM tax_rules WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL ORDER BY created_at DESC';
            params = [req.user.tenant_id || 1];
        }

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Add tax rule (auto-assign to current branch/portal)
app.post('/api/taxes', authenticateToken, async (req, res) => {
    // Allow admin, ceo, or company users
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo' && req.user.type !== 'company') {
        return res.status(403).json({ message: 'Unauthorized' });
    }

    const { name, rate, tax_scope = 'both' } = req.body;
    const scope = ['pos', 'company', 'both'].includes(String(tax_scope || '').toLowerCase())
        ? String(tax_scope).toLowerCase()
        : 'both';
    try {
        const branchId = req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
        const tenantId = req.user.tenant_id || 1;
        // Restore if soft-deleted tax rule with same name exists for this branch
        const deletedRes = await pool.query(
            'SELECT id FROM tax_rules WHERE name = $1 AND branch_id = $2 AND COALESCE(tenant_id, 1) = $3 AND deleted_at IS NOT NULL LIMIT 1',
            [name, branchId, tenantId]
        );
        if (deletedRes.rows.length > 0) {
            await pool.query(
                'UPDATE tax_rules SET rate = $1, deleted_at = NULL, status = $2, tax_scope = $3 WHERE id = $4',
                [rate, 'Active', scope, deletedRes.rows[0].id]
            );
            await logActivity(req, 'RESTORE_TAX_RULE', { name, rate, tax_scope: scope, branchId });
            return res.json({ success: true, restored: true });
        }
        const insTax = await pool.query('INSERT INTO tax_rules (name, rate, branch_id, tenant_id) VALUES ($1, $2, $3, $4) RETURNING id', [name, rate, branchId, tenantId]);
        if (insTax.rows[0] && scope !== 'both') {
            await pool.query('UPDATE tax_rules SET tax_scope = $1 WHERE id = $2', [scope, insTax.rows[0].id]);
        }
        await logActivity(req, 'CREATE_TAX_RULE', { name, rate, tax_scope: scope, branchId });
        res.json({ success: true });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ message: `Tax rule "${name}" already exists.` });
        console.error(err);
        res.status(500).json({ message: 'Error creating tax rule' });
    }
});

// Update tax rule
app.put('/api/taxes/:id', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    const { id } = req.params;
    const { name, rate, status } = req.body;
    try {
        const upd = await pool.query(
            'UPDATE tax_rules SET name = COALESCE($1, name), rate = COALESCE($2, rate), status = COALESCE($3, status) WHERE id = $4 AND COALESCE(tenant_id, 1) = $5',
            [name, rate, status, id, req.user.tenant_id || 1]
        );
        if (upd.rowCount === 0) return res.status(404).json({ message: 'Tax rule not found.' });
        await logActivity(req, 'UPDATE_TAX_RULE', { id, name, rate, status });
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error updating tax rule' });
    }
});

// Delete tax rule
app.delete('/api/taxes/:id', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });
    const { id } = req.params;
    try {
        // Soft delete: tax rule hidden but retained for historical transaction accuracy
        const del = await pool.query('UPDATE tax_rules SET deleted_at = NOW() WHERE id = $1 AND COALESCE(tenant_id, 1) = $2', [id, req.user.tenant_id || 1]);
        if (del.rowCount === 0) return res.status(404).json({ message: 'Tax rule not found.' });
        await logActivity(req, 'DELETE_TAX_RULE', { id });
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error deleting tax rule' });
    }
});

// Calculate Tax Liability Report
app.get('/api/ceo/tax-report', authenticateToken, async (req, res) => {
    if (req.user.role !== 'super_admin' && req.user.role !== 'admin' && req.user.role !== 'ceo') return res.status(403).json({ message: 'Unauthorized' });

    const { startDate, endDate, branch } = req.query;

    try {
        // 1. Get Active Tax Rules (for Columns) - only this company's rules
        const tenantId = req.user.tenant_id || 1;
        const branchId = req.user.store_id || (await mainBranchId(pool, req.user.tenant_id || 1));
        const rulesRes = await pool.query(
            "SELECT * FROM tax_rules WHERE status = 'Active' AND deleted_at IS NULL AND COALESCE(tenant_id, 1) = $2 AND (branch_id = $1 OR branch_id = 1) ORDER BY created_at DESC",
            [branchId, tenantId]
        );
        const activeRules = rulesRes.rows;

        // Fetch System VAT (Default to Branch 1)
        const settingsRes = await pool.query(
            "SELECT vat_rate FROM system_settings WHERE COALESCE(tenant_id, 1) = $1 ORDER BY branch_id ASC LIMIT 1",
            [tenantId]
        );
        const systemVat = settingsRes.rows.length > 0 ? parseFloat(settingsRes.rows[0].vat_rate) : 0.0;

        // Define Report Columns (VAT + Active Rules)
        // Using 'VAT' to match POS storage naming
        const reportRules = [{ name: 'VAT', rate: systemVat }, ...activeRules];

        // 2. Build Transaction Query
        let whereClause = `LOWER(status) IN (${figures.SALE_STATUS_SQL}) AND COALESCE(tenant_id, 1) = $1`;
        let params = [tenantId];

        if (startDate && endDate) {
            whereClause += ` AND created_at >= $${params.length + 1} AND created_at <= $${params.length + 2}::date + INTERVAL '1 day' - INTERVAL '1 second'`;
            params.push(startDate, endDate);
        }

        if (branch && branch !== 'All Branches') {
            whereClause += ` AND (LOWER(store_location) = LOWER($${params.length + 1}) OR store_location ILIKE '%' || $${params.length + 1} || '%')`;
            params.push(branch);
        }

        // 3. Aggregate Data from Transactions
        const txRes = await pool.query(`
            SELECT 
                COALESCE(store_location, 'Main Branch') as branch,
                total_amount, is_return, original_transaction_id,
                tax_breakdown
            FROM transactions
            WHERE ${whereClause}
        `, params);

        // Only tax that was recorded on the sale is counted. A return takes back the same share of tax as its sale carried.
        const origIds = [...new Set(txRes.rows.filter(t => t.is_return && t.original_transaction_id).map(t => t.original_transaction_id))];
        const originals = new Map(origIds.length
            ? (await pool.query('SELECT id, total_amount, tax_breakdown, delivery_info FROM transactions WHERE id = ANY($1::int[])', [origIds])).rows.map(o => [o.id, o])
            : []);
        const branchData = {};
        const initBranch = (b) => { if (!branchData[b]) branchData[b] = { gross: 0, taxes: {} }; };

        txRes.rows.forEach(row => {
            const b = row.branch;
            const gross = parseFloat(row.total_amount) || 0;
            initBranch(b);
            branchData[b].gross += gross;
            const orig = row.is_return ? originals.get(row.original_transaction_id) : null;
            const origBase = orig ? Number(orig.total_amount || 0) - figures.deliveryOf(orig.delivery_info) : 0;
            const parts = row.is_return
                ? (origBase > 0 ? figures.taxParts(orig.tax_breakdown).map(x => ({ name: x.name, amount: x.amount * gross / origBase })) : [])
                : figures.taxParts(row.tax_breakdown);
            for (const x of parts) branchData[b].taxes[x.name] = (branchData[b].taxes[x.name] || 0) + x.amount;
        });
        // A tax that was charged but has since been renamed or switched off still gets its own column
        for (const d of Object.values(branchData)) {
            for (const name of Object.keys(d.taxes)) if (!reportRules.some(x => x.name === name)) reportRules.push({ name, rate: null });
        }

        // 4. Format Output
        const report = Object.keys(branchData).map(bName => {
            const data = branchData[bName];
            const totalTax = Object.values(data.taxes).reduce((a, b) => a + b, 0);
            const netRevenue = data.gross - totalTax;

            // Map to columns defined in reportRules
            const breakdown = reportRules.map(rule => ({
                name: rule.name,
                rate: rule.rate,
                amount: data.taxes[rule.name] || 0
            }));

            return {
                branch: bName,
                grossRevenue: data.gross,
                netRevenue: netRevenue,
                totalTax: totalTax,
                breakdown: breakdown
            };
        });

        await logActivity(req, 'GENERATE_TAX_REPORT', { startDate, endDate, branch });

        res.json({
            period: { start: startDate || 'Month Start', end: endDate || 'Now' },
            rules: reportRules,
            report: report
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Error generating tax report' });
    }
});

// ============ COMPANY PORTAL ENDPOINTS ============

const COMPANY_PORTAL_ROLES = ['super_admin', 'ceo', 'admin', 'manager', 'store_manager', 'business_client', 'company'];

// Company Dashboard Data
app.get('/api/company/dashboard', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const companyId = req.user.id;
        const tenantId = req.user.tenant_id || 1;

        // Get dashboard statistics including credit metrics (scoped to tenant)
        const [proformaResult, salesResult, revenueResult, balanceResult, draftProformaResult, creditResult] = await Promise.all([
            pool.query('SELECT COUNT(*) as count FROM proforma_invoices WHERE created_by = $1', [companyId]),
            pool.query('SELECT COUNT(*) as count FROM sales_invoices WHERE created_by = $1', [companyId]),
            pool.query('SELECT COALESCE(SUM(total_amount), 0) as total FROM sales_invoices WHERE created_by = $1', [companyId]),
            pool.query('SELECT COALESCE(SUM(total_amount - paid_amount), 0) as total FROM sales_invoices WHERE created_by = $1 AND status != $2', [companyId, 'Paid']),
            pool.query("SELECT COUNT(*) as count FROM proforma_invoices WHERE created_by = $1 AND status ILIKE 'Draft'", [companyId]),
            pool.query(`
                SELECT 
                    COALESCE(SUM(current_balance), 0) as total_owed,
                    COALESCE(SUM(credit_limit), 0) as total_limit,
                    COUNT(*) FILTER (WHERE current_balance > 0) as active_debtors
                FROM customers
                WHERE COALESCE(tenant_id, 1) = $1 AND deleted_at IS NULL
            `, [tenantId])
        ]);

        // Get recent activity
        const recentQuery = `
            SELECT 'Proforma' as type, invoice_number, issue_date as date, total_amount as amount, status
            FROM proforma_invoices 
            WHERE created_by = $1
            UNION ALL
            SELECT 'Sales' as type, invoice_number, issue_date as date, total_amount as amount, status
            FROM sales_invoices 
            WHERE created_by = $1
            ORDER BY date DESC 
            LIMIT 10
        `;
        const recentResult = await pool.query(recentQuery, [companyId]);

        const totalOwed = parseFloat(creditResult.rows[0].total_owed);
        const totalLimit = parseFloat(creditResult.rows[0].total_limit);
        const usageRate = totalLimit > 0 ? (totalOwed / totalLimit) * 100 : 0;

        res.json({
            totalProforma: parseInt(proformaResult.rows[0].count),
            totalSales: parseInt(salesResult.rows[0].count),
            totalRevenue: parseFloat(revenueResult.rows[0].total),
            outstandingBalance: parseFloat(balanceResult.rows[0].total),
            pendingPayments: parseInt(draftProformaResult.rows[0].count),
            totalCreditOwed: totalOwed,
            creditUsageRate: usageRate.toFixed(1),
            activeDebtors: parseInt(creditResult.rows[0].active_debtors),
            recentActivity: recentResult.rows
        });

    } catch (error) {
        console.error('Company dashboard error:', error);
        res.status(500).json({ message: 'Error loading dashboard data' });
    }
});

// Get Proforma Invoices
app.get('/api/company/proforma-invoices', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const role = (req.user.role || '').toLowerCase();
        const isExec = ['super_admin', 'ceo', 'admin'].includes(role);
        const result = isExec
            ? await pool.query(
                'SELECT * FROM proforma_invoices WHERE COALESCE(tenant_id, 1) = $1 ORDER BY issue_date DESC, id DESC',
                [tenantId]
            )
            : await pool.query(
                'SELECT * FROM proforma_invoices WHERE created_by = $1 ORDER BY issue_date DESC, id DESC',
                [req.user.id]
            );

        res.json(result.rows);

    } catch (error) {
        console.error('Proforma invoices error:', error);
        res.status(500).json({ message: 'Error loading proforma invoices' });
    }
});

// Create Proforma Invoice
app.post('/api/company/proforma-invoices', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const {
            invoice_number, expiry_date, items, subtotal,
            markup_type = 'none', markup_value = 0, markup_amount = 0,
            discount_type = 'none', discount_value = 0, discount_amount = 0,
            tax_rate = 0, tax_amount = 0, tax_details = null,
            total_amount, notes = '',
            client_name = '', client_email = '', client_phone = '',
            company_snapshot = null, save_company_defaults = false
        } = req.body || {};

        const cleanItems = Array.isArray(items) ? items.filter(it => it && (it.product_name || it.description) && Number(it.quantity) > 0) : [];
        if (!cleanItems.length) {
            return res.status(400).json({ message: 'At least one invoice item is required' });
        }

        const invNo = (invoice_number && String(invoice_number).trim())
            ? String(invoice_number).trim()
            : `PRO-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;

        const client = await pool.connect();

        try {
            await client.query('BEGIN');

            // Get company ID scoped to tenant (or auto-create default company row if missing)
            let companyResult = await client.query(
                'SELECT id FROM companies WHERE COALESCE(tenant_id, 1) = $1 ORDER BY id LIMIT 1',
                [tenantId]
            );
            let companyId = req.user.company_id || (companyResult.rows[0] && companyResult.rows[0].id) || null;
            if (!companyId) {
                const snap = company_snapshot || {};
                const ins = await client.query(
                    `INSERT INTO companies (tenant_id, company_name, tin_number, phone, revenue_target, bank_name, account_name, account_number, bank_branch, momo_number, momo_name, name)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $2) RETURNING id`,
                    [
                        tenantId,
                        snap.company_name || 'OKWESIWA CO LTD',
                        snap.tin_number || '',
                        snap.phone || '',
                        Number(snap.revenue_target || 50000),
                        snap.bank_name || '',
                        snap.account_name || '',
                        snap.account_number || '',
                        snap.bank_branch || '',
                        snap.momo_number || '',
                        snap.momo_name || ''
                    ]
                );
                companyId = ins.rows[0].id;
            } else if (save_company_defaults && company_snapshot && typeof company_snapshot === 'object') {
                await client.query(
                    `UPDATE companies SET
                        company_name = COALESCE(NULLIF($1, ''), company_name),
                        tin_number = $2, phone = $3, revenue_target = COALESCE($4, revenue_target),
                        bank_name = $5, account_name = $6, account_number = $7, bank_branch = $8,
                        momo_number = $9, momo_name = $10
                     WHERE id = $11`,
                    [
                        company_snapshot.company_name || '',
                        company_snapshot.tin_number || '',
                        company_snapshot.phone || '',
                        company_snapshot.revenue_target != null && company_snapshot.revenue_target !== '' ? Number(company_snapshot.revenue_target) : null,
                        company_snapshot.bank_name || '',
                        company_snapshot.account_name || '',
                        company_snapshot.account_number || '',
                        company_snapshot.bank_branch || '',
                        company_snapshot.momo_number || '',
                        company_snapshot.momo_name || '',
                        companyId
                    ]
                ).catch(() => { });
            }

            // Create proforma invoice
            const proformaResult = await client.query(`
                INSERT INTO proforma_invoices (
                    tenant_id, company_id, invoice_number, issue_date, expiry_date,
                    subtotal, markup_type, markup_value, markup_amount,
                    discount_type, discount_value, discount_amount,
                    tax_rate, tax_amount, tax_details,
                    total_amount, notes, client_name, client_email, client_phone,
                    company_snapshot, created_by
                ) VALUES ($1, $2, $3, NOW(), $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
                RETURNING *
            `, [
                tenantId, companyId, invNo, expiry_date || null,
                Number(subtotal || 0),
                markup_type || 'none', Number(markup_value || 0), Number(markup_amount || 0),
                discount_type || 'none', Number(discount_value || 0), Number(discount_amount || 0),
                Number(tax_rate || 0), Number(tax_amount || 0),
                tax_details ? JSON.stringify(tax_details) : null,
                Number(total_amount || 0), String(notes || ''),
                String(client_name || ''), String(client_email || ''), String(client_phone || ''),
                company_snapshot ? JSON.stringify(company_snapshot) : null,
                req.user.id
            ]);

            const proformaId = proformaResult.rows[0].id;

            // Insert items
            for (const item of cleanItems) {
                const qty = Number(item.quantity || 1);
                const price = Number(item.unit_price || 0);
                const lineTotal = item.line_total != null ? Number(item.line_total) : Number((qty * price).toFixed(2));
                await client.query(`
                    INSERT INTO proforma_invoice_items (
                        tenant_id, proforma_id, product_name, quantity, unit_price, line_total, product_id, barcode
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                `, [tenantId, proformaId, String(item.product_name || item.description || 'Item').trim(), qty, price, lineTotal, item.product_id || null, item.barcode || null]);
            }

            await client.query('COMMIT');
            res.json({ success: true, id: proformaId, invoice_number: invNo, proforma: proformaResult.rows[0] });

        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }

    } catch (error) {
        console.error('Create proforma invoice error:', error);
        res.status(500).json({ message: 'Error creating proforma invoice' });
    }
});

// Get Sales Invoices
app.get('/api/company/sales-invoices', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const result = await pool.query(
            'SELECT * FROM sales_invoices WHERE created_by = $1 AND COALESCE(tenant_id, 1) = $2 ORDER BY issue_date DESC',
            [req.user.id, tenantId]
        );

        res.json(result.rows);

    } catch (error) {
        console.error('Sales invoices error:', error);
        res.status(500).json({ message: 'Error loading sales invoices' });
    }
});

// Create Sales Invoice
app.post('/api/company/sales-invoices', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const {
            invoice_number, due_date, items, subtotal,
            markup_type, markup_value, markup_amount,
            discount_type, discount_value, discount_amount,
            total_amount, notes
        } = req.body;

        const client = await pool.connect();

        try {
            await client.query('BEGIN');

            // Get company ID scoped to tenant
            const companyResult = await client.query(
                'SELECT id FROM companies WHERE COALESCE(tenant_id, 1) = $1 ORDER BY id LIMIT 1',
                [tenantId]
            );
            if (!companyResult.rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({ message: 'Company profile not found for this tenant' });
            }
            const companyId = req.user.company_id || companyResult.rows[0].id;

            // Create sales invoice
            const salesResult = await client.query(`
                INSERT INTO sales_invoices (
                    tenant_id, company_id, invoice_number, issue_date, due_date,
                    subtotal, markup_type, markup_value, markup_amount,
                    discount_type, discount_value, discount_amount,
                    total_amount, notes, created_by
                ) VALUES ($1, $2, $3, NOW(), $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
                RETURNING *
            `, [
                tenantId, companyId,
                // The company portal does not send a number, so make one the way proforma invoices do
                (invoice_number && String(invoice_number).trim())
                    ? String(invoice_number).trim()
                    : `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`,
                due_date || null, subtotal,
                markup_type, markup_value, markup_amount,
                discount_type, discount_value, discount_amount,
                total_amount, notes, req.user.id
            ]);

            const salesId = salesResult.rows[0].id;

            // Insert items
            for (const item of items) {
                await client.query(`
                    INSERT INTO sales_invoice_items (
                        tenant_id, invoice_id, product_name, quantity, unit_price, line_total, product_id, barcode
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                `, [tenantId, salesId, item.product_name || item.name || item.description || 'Item', item.quantity, item.unit_price, item.line_total, item.product_id || null, item.barcode || null]);
            }

            await client.query('COMMIT');
            res.json({ success: true, id: salesId });

        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }

    } catch (error) {
        console.error('Create sales invoice error:', error);
        res.status(500).json({ message: 'Error creating sales invoice' });
    }
});

// Get Transactions
app.get('/api/company/transactions', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const tenantId = req.user.tenant_id || 1;
        const query = `
            SELECT ct.*, si.invoice_number
            FROM company_transactions ct
            LEFT JOIN sales_invoices si ON ct.invoice_id = si.id AND COALESCE(si.tenant_id, 1) = $1
            WHERE COALESCE(ct.tenant_id, 1) = $1
              AND ct.company_id = COALESCE($2::int, (SELECT id FROM companies WHERE COALESCE(tenant_id, 1) = $1 ORDER BY id LIMIT 1))
            ORDER BY ct.created_at DESC
        `;

        const result = await pool.query(query, [tenantId, req.user.company_id || null]);
        res.json(result.rows);

    } catch (error) {
        console.error('Transactions error:', error);
        res.status(500).json({ message: 'Error loading transactions' });
    }
});

// Quick Sale Processing
app.post('/api/company/quick-sale', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    const client = await pool.connect();
    try {
        const tenantId = req.user.tenant_id || 1;
        const { items, discount, tax, tax_details, payment_method, customer_name, skip_stock, type, proforma_id, customer_id } = req.body;
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ message: 'At least one item is required' });
        }

        let newId;
        await client.query('BEGIN');

        // Resolve company_id scoped to tenant
        let companyResult;
        if (req.user.company_id && /^\d+$/.test(String(req.user.company_id))) {
            companyResult = await client.query(
                'SELECT id FROM companies WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 LIMIT 1',
                [parseInt(req.user.company_id, 10), tenantId]
            );
        }
        if (!companyResult || companyResult.rows.length === 0) {
            companyResult = await client.query(
                'SELECT id FROM companies WHERE COALESCE(tenant_id, 1) = $1 ORDER BY id LIMIT 1',
                [tenantId]
            );
        }
        if (companyResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Company record not found' });
        }
        const companyId = companyResult.rows[0].id;

        // Verify items in tenant catalog and compute server-authoritative amounts
        let authoritativeSubtotal = 0;
        const verifiedItems = [];
        for (const item of items) {
            const qty = Number(item.quantity);
            const pid = item.id || item.product_id;
            const barcode = (item.barcode && item.barcode !== 'N/A') ? String(item.barcode) : null;
            if ((!pid && !barcode) || !Number.isFinite(qty) || qty <= 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'Each item must specify a valid product and positive quantity' });
            }
            const prodRes = await client.query(
                `SELECT id, barcode, name, price, stock_levels FROM products WHERE ${pid ? 'id = $1' : 'barcode = $1'} AND COALESCE(tenant_id, 1) = $2 LIMIT 1 FOR UPDATE`,
                [pid || barcode, tenantId]
            );
            if (prodRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: `Product ${pid || barcode} not found` });
            }
            const prod = prodRes.rows[0];
            const unitPrice = Number(prod.price || 0);
            const lineTotal = Number((unitPrice * qty).toFixed(2));
            authoritativeSubtotal += lineTotal;
            verifiedItems.push({
                product_id: prod.id,
                barcode: prod.barcode,
                product_name: prod.name,
                quantity: qty,
                unit_price: unitPrice,
                line_total: lineTotal,
                stock_levels: prod.stock_levels
            });
        }
        authoritativeSubtotal = Number(authoritativeSubtotal.toFixed(2));

        const role = (req.user.role || '').toLowerCase();
        const capPct = (role === 'ceo' || role === 'admin') ? 100 : (MANAGER_ROLES.includes(role) ? 20 : 5);
        const maxDiscount = (authoritativeSubtotal * capPct) / 100;
        const safeDiscount = Number(Math.max(0, Math.min(Number(discount || 0), maxDiscount, authoritativeSubtotal)).toFixed(2));
        const safeTax = Number(Math.max(0, Number(tax || 0)).toFixed(2));
        const authoritativeTotal = Number((authoritativeSubtotal - safeDiscount + safeTax).toFixed(2));
        const payMethod = String(payment_method || 'cash').toLowerCase();

        const invoiceNumber = (type === 'proforma' ? 'PRO-Q-' : 'INV-Q-') + Date.now();

        if (type === 'proforma') {
            const proformaResult = await client.query(`
                INSERT INTO proforma_invoices (
                    tenant_id, company_id, invoice_number, issue_date, expiry_date,
                    subtotal, discount_amount, tax_amount, tax_details, total_amount, notes, created_by, client_name, payment_method, customer_id
                ) VALUES ($1, $2, $3, NOW(), NOW() + INTERVAL '30 days', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
                RETURNING id
            `, [tenantId, companyId, invoiceNumber, authoritativeSubtotal, safeDiscount, safeTax, JSON.stringify(tax_details || []), authoritativeTotal, `Quick Document for ${customer_name || ''}`, req.user.id, customer_name || null, payMethod, customer_id || null]);

            newId = proformaResult.rows[0].id;

            for (const item of verifiedItems) {
                await client.query(`
                    INSERT INTO proforma_invoice_items (
                        proforma_id, product_name, quantity, unit_price, line_total, product_id, barcode
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
                `, [newId, item.product_name, item.quantity, item.unit_price, item.line_total, item.product_id, item.barcode]);
            }
        } else {
            // Create sales invoice
            const status = payMethod === 'credit' ? 'Unpaid' : 'Paid';
            const salesResult = await client.query(`
                INSERT INTO sales_invoices (
                    tenant_id, company_id, invoice_number, issue_date, due_date,
                    subtotal, discount_amount, tax_amount, tax_details, total_amount, notes, created_by, client_name, payment_method, status, customer_id
                ) VALUES ($1, $2, $3, NOW(), NOW() + INTERVAL '30 days', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
                RETURNING id
            `, [tenantId, companyId, invoiceNumber, authoritativeSubtotal, safeDiscount, safeTax, JSON.stringify(tax_details || []), authoritativeTotal, `Quick Document for ${customer_name || ''}`, req.user.id, customer_name || null, payMethod, status, customer_id || null]);

            newId = salesResult.rows[0].id;

            // If credit payment, update customer balance (scoped to tenant)
            if (payMethod === 'credit' && customer_id) {
                const custRes = await client.query(
                    'SELECT credit_limit, current_balance FROM customers WHERE id = $1 AND COALESCE(tenant_id, 1) = $2 AND deleted_at IS NULL FOR UPDATE',
                    [customer_id, tenantId]
                );
                if (custRes.rows.length === 0) {
                    await client.query('ROLLBACK');
                    return res.status(404).json({ message: 'Customer not found' });
                }
                const cust = custRes.rows[0];
                // Credit limits are disabled: always proceed and update customer balance
                await client.query(
                    'UPDATE customers SET current_balance = COALESCE(current_balance, 0) + $1 WHERE id = $2 AND COALESCE(tenant_id, 1) = $3',
                    [authoritativeTotal, customer_id, tenantId]
                );
            }

            for (const item of verifiedItems) {
                await client.query(`
                    INSERT INTO sales_invoice_items (
                        invoice_id, product_name, quantity, unit_price, line_total, product_id, barcode
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
                `, [newId, item.product_name, item.quantity, item.unit_price, item.line_total, item.product_id, item.barcode]);
            }

            // Record in transaction history for Sales Invoices/Quick Sales
            await client.query(`
                INSERT INTO company_transactions (tenant_id, company_id, invoice_id, transaction_type, amount, created_by)
                VALUES ($1, $2, $3, 'Sale', $4, $5)
            `, [tenantId, companyId, newId, authoritativeTotal, req.user.id]);

            // If this sale came from a proforma, mark it as completed within tenant
            if (proforma_id) {
                await client.query(
                    `UPDATE proforma_invoices SET status = 'Completed' WHERE id = $1 AND COALESCE(tenant_id, 1) = $2`,
                    [proforma_id, tenantId]
                );
            }

            // --- INVENTORY DEDUCTION LOGIC (Company Portal Sales) ---
            if (!skip_stock) {
                const userStoreLocation = req.user.store_location || null;
                const branchLookupRes = await client.query(`
                    SELECT name FROM branches
                    WHERE COALESCE(tenant_id, 1) = $2
                    ORDER BY CASE WHEN ($1::text IS NOT NULL AND (name ILIKE $1 OR location ILIKE $1)) THEN 0 ELSE 1 END, is_main DESC NULLS LAST, id ASC
                    LIMIT 1
                `, [userStoreLocation, tenantId]);

                const targetBranch = branchLookupRes.rows.length > 0 ? branchLookupRes.rows[0].name : (userStoreLocation || DEFAULT_BRANCH_NAME);

                for (const item of verifiedItems) {
                    let actualKey = null;
                    const levels = item.stock_levels || {};
                    const match = Object.keys(levels).find(k => k.toUpperCase() === targetBranch.toUpperCase());
                    if (match) actualKey = match;

                    if (actualKey) {
                        await client.query(`
                            UPDATE products
                            SET
                                stock_levels = jsonb_set(
                                    COALESCE(stock_levels, '{}'::jsonb),
                                    ARRAY[$1],
                                    (COALESCE((stock_levels->>$1)::numeric, 0) - $2)::text::jsonb
                                ),
                                stock = COALESCE(stock, 0) - $2
                            WHERE id = $3 AND COALESCE(tenant_id, 1) = $4
                        `, [actualKey, item.quantity, item.product_id, tenantId]);
                    } else {
                        await client.query(`
                            UPDATE products
                            SET stock = COALESCE(stock, 0) - $1
                            WHERE id = $2 AND COALESCE(tenant_id, 1) = $3
                        `, [item.quantity, item.product_id, tenantId]);
                    }

                    await client.query(`
                        INSERT INTO inventory_audit_log (
                            tenant_id, action_type, product_barcode, quantity_before, quantity_after,
                            reference_id, reference_type, user_id, branch_id, notes
                        )
                        SELECT
                            $7::int, 'Stock Out', $1::text, (COALESCE((stock_levels->>$2::text)::numeric, 0) + $3::int),
                            (COALESCE((stock_levels->>$2::text)::numeric, 0)), $4::int, 'Quick Sale', $5::int,
                            (SELECT id FROM branches WHERE name = $2::text AND COALESCE(tenant_id, 1) = $7::int LIMIT 1), 'Company Portal Quick Sale (' || $2 || ')'
                        FROM products WHERE id = $6 AND COALESCE(tenant_id, 1) = $7::int
                    `, [item.barcode || '', actualKey || targetBranch, item.quantity, newId, req.user.id, item.product_id, tenantId]);
                }
            }
        }

        const activityType = skip_stock ? `COMPANY_${payMethod.toUpperCase()}_GENERATED` : 'COMPANY_QUICK_SALE';
        await logActivity(req, activityType, { invoiceNumber, total: authoritativeTotal, customer_name, items_count: verifiedItems.length });

        await client.query('COMMIT');
        res.json({ success: true, invoice_number: invoiceNumber, id: newId, total: authoritativeTotal, subtotal: authoritativeSubtotal });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Quick sale error:', error);
        res.status(500).json({ message: 'Error processing sale' });
    } finally {
        client.release();
    }
});

// Convert Proforma to Sales Invoice
app.post('/api/company/proforma-invoices/:id/convert', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();
    try {
        if (!(await companyDocAllowed(req, 'proforma_invoices', id, client))) {
            return res.status(404).json({ message: 'Proforma not found' });
        }
        await client.query('BEGIN');

        const proRes = await client.query('SELECT * FROM proforma_invoices WHERE id = $1', [id]);
        if (proRes.rows.length === 0) throw new Error('Proforma not found');
        const pro = proRes.rows[0];

        const itemsRes = await client.query('SELECT * FROM proforma_invoice_items WHERE proforma_id = $1', [id]);

        const invNum = 'INV-C-' + Date.now();
        const salesRes = await client.query(`
            INSERT INTO sales_invoices (
                company_id, invoice_number, proforma_id, issue_date, due_date,
                subtotal, discount_amount, tax_amount, tax_details, total_amount, notes, created_by, status, client_name
            ) VALUES ($1, $2, $3, NOW(), NOW() + INTERVAL '30 days', $4, $5, $6, $7, $8, $9, $10, 'Unpaid', $11)
            RETURNING id
        `, [pro.company_id, invNum, id, pro.subtotal, pro.discount_amount, pro.tax_amount, pro.tax_details, pro.total_amount, pro.notes, req.user.id, pro.client_name]);

        const salesId = salesRes.rows[0].id;

        for (const item of itemsRes.rows) {
            await client.query(`
                INSERT INTO sales_invoice_items (
                    invoice_id, product_name, quantity, unit_price, line_total, product_id, barcode
                ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            `, [salesId, item.product_name, item.quantity, item.unit_price, item.line_total, item.product_id, item.barcode]);
        }

        await client.query("UPDATE proforma_invoices SET status = 'Converted' WHERE id = $1", [id]);

        await logActivity(req, 'COMPANY_PROFORMA_CONVERTED', { proforma_id: id, invoice_number: invNum, total: pro.total_amount });

        await client.query('COMMIT');
        res.json({ success: true, invoice_number: invNum });
    } catch (error) {
        await client.query('ROLLBACK');
        res.status(500).json({ message: error.message });
    } finally { client.release(); }
});

// Update Proforma Status to Sent
app.post('/api/company/proforma-invoices/:id/send', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        if (!(await companyDocAllowed(req, 'proforma_invoices', req.params.id))) return res.status(404).json({ message: 'Proforma not found' });
        await pool.query("UPDATE proforma_invoices SET status = 'Sent' WHERE id = $1", [req.params.id]);
        await logActivity(req, 'COMPANY_PROFORMA_SENT', { proforma_id: req.params.id });
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ message: 'Error sending proforma' });
    }
});

// Record Payment for Sales Invoice
app.post('/api/company/sales-invoices/:id/payment', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    const { id } = req.params;
    const paid = parseFloat(req.body.amount);
    if (!Number.isFinite(paid) || paid <= 0) {
        return res.status(400).json({ message: 'amount must be a positive number' });
    }
    const client = await pool.connect();
    try {
        if (!(await companyDocAllowed(req, 'sales_invoices', id, client))) {
            return res.status(404).json({ message: 'Invoice not found' });
        }
        await client.query('BEGIN');
        // Locking the invoice makes concurrent payments additive rather than last-write-wins.
        const invRes = await client.query(
            'SELECT total_amount, paid_amount FROM sales_invoices WHERE id = $1 FOR UPDATE',
            [id]
        );
        if (invRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Invoice not found' });
        }
        const inv = invRes.rows[0];
        const outstanding = parseFloat(inv.total_amount || 0) - parseFloat(inv.paid_amount || 0);
        if (paid > outstanding) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: `Payment exceeds the outstanding balance of ${outstanding}` });
        }

        const updateRes = await client.query(`
            UPDATE sales_invoices
            SET paid_amount = COALESCE(paid_amount, 0) + $1,
                status = CASE WHEN COALESCE(paid_amount, 0) + $1 >= total_amount THEN 'Paid' ELSE 'Partially Paid' END
            WHERE id = $2
            RETURNING paid_amount, status
        `, [paid, id]);

        const newPaid = parseFloat(updateRes.rows[0].paid_amount);
        await logActivity(req, 'COMPANY_PAYMENT_RECORDED', { invoice_id: id, amount: paid, new_paid_total: newPaid, status: updateRes.rows[0].status });

        await client.query('COMMIT');
        res.json({ success: true, paid_amount: newPaid, status: updateRes.rows[0].status });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Company payment error:', error);
        res.status(500).json({ message: 'Error recording payment' });
    } finally { client.release(); }
});

// Get Single Proforma Detail
app.get('/api/company/proforma-invoices/:id', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const id = req.params.id;
        if (!(await companyDocAllowed(req, 'proforma_invoices', id))) return res.status(404).json({ message: 'Proforma not found' });
        const mainRes = await pool.query('SELECT * FROM proforma_invoices WHERE id = $1', [id]);
        if (mainRes.rows.length === 0) return res.status(404).json({ message: 'Proforma not found' });

        const itemsRes = await pool.query('SELECT * FROM proforma_invoice_items WHERE proforma_id = $1', [id]);
        const data = mainRes.rows[0];
        data.items = itemsRes.rows;
        res.json(data);
    } catch (e) {
        res.status(500).json({ message: 'Error fetching proforma detail' });
    }
});

// Get Single Sales Invoice Detail
app.get('/api/company/sales-invoices/:id', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const id = req.params.id;
        if (!(await companyDocAllowed(req, 'sales_invoices', id))) return res.status(404).json({ message: 'Invoice not found' });
        const mainRes = await pool.query('SELECT * FROM sales_invoices WHERE id = $1', [id]);
        if (mainRes.rows.length === 0) return res.status(404).json({ message: 'Invoice not found' });

        const itemsRes = await pool.query('SELECT * FROM sales_invoice_items WHERE invoice_id = $1', [id]);
        const data = mainRes.rows[0];
        data.items = itemsRes.rows;
        res.json(data);
    } catch (e) {
        res.status(500).json({ message: 'Error fetching invoice detail' });
    }
});

// Company Tax Management Endpoints
app.get('/api/company/taxes', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        // Strict isolation: Only return taxes belonging to THIS company account
        const companyBranchId = req.user.store_id;
        if (!companyBranchId) {
            return res.json([]); // No store context = no taxes
        }
        const result = await pool.query(
            'SELECT * FROM tax_rules WHERE branch_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC',
            [companyBranchId]
        );
        res.json(result.rows);
    } catch (error) {
        console.error('Company taxes error:', error);
        res.status(500).json({ message: 'Error loading tax rules' });
    }
});

app.post('/api/company/taxes', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const { name, rate } = req.body;

        if (!name || rate === undefined || rate === null) {
            return res.status(400).json({ message: 'Tax name and rate are required' });
        }

        // Assign this tax to the company's unique store_id
        const companyBranchId = req.user.store_id;
        if (!companyBranchId) {
            return res.status(400).json({ message: 'No company context found. Please log out and log back in.' });
        }

        const result = await pool.query(
            'INSERT INTO tax_rules (name, rate, branch_id, status, created_at) VALUES ($1, $2, $3, $4, NOW()) RETURNING *',
            [name, rate, companyBranchId, 'Active']
        );

        await logActivity(req, 'COMPANY_TAX_CREATED', { name, rate });

        res.json(result.rows[0]);
    } catch (error) {
        console.error('Add tax error:', error);
        res.status(500).json({ message: 'Error adding tax rule' });
    }
});

app.put('/api/company/taxes/:id/toggle', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const taxId = req.params.id;
        const companyBranchId = req.user.store_id;

        // Only allow toggling taxes that belong to THIS company
        const currentResult = await pool.query(
            'SELECT status FROM tax_rules WHERE id = $1 AND branch_id = $2 AND deleted_at IS NULL',
            [taxId, companyBranchId]
        );
        if (currentResult.rows.length === 0) {
            return res.status(404).json({ message: 'Tax rule not found' });
        }

        const currentStatus = currentResult.rows[0].status;
        const newStatus = currentStatus === 'Active' ? 'Inactive' : 'Active';

        const result = await pool.query(
            'UPDATE tax_rules SET status = $1 WHERE id = $2 AND branch_id = $3 RETURNING *',
            [newStatus, taxId, companyBranchId]
        );

        await logActivity(req, 'COMPANY_TAX_TOGGLED', { tax_id: taxId, new_status: newStatus });

        res.json(result.rows[0]);
    } catch (error) {
        console.error('Toggle tax error:', error);
        res.status(500).json({ message: 'Error updating tax rule' });
    }
});

app.delete('/api/company/taxes/:id', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const taxId = req.params.id;
        const companyBranchId = req.user.store_id;

        // Only allow deleting taxes that belong to THIS company
        const result = await pool.query(
            'UPDATE tax_rules SET deleted_at = NOW() WHERE id = $1 AND branch_id = $2 AND deleted_at IS NULL RETURNING *',
            [taxId, companyBranchId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Tax rule not found' });
        }

        res.json({ message: 'Tax rule deleted successfully' });
    } catch (error) {
        console.error('Delete tax error:', error);
        res.status(500).json({ message: 'Error deleting tax rule' });
    }
});

// Company Tax Report from Transactions
app.get('/api/company/tax-report', authenticateToken, requireRole(COMPANY_PORTAL_ROLES), async (req, res) => {
    try {
        const { startDate, endDate } = req.query;

        // A company user sees only their own company; staff see the companies of their own tenant.
        const role = String(req.user.role || '').toLowerCase();
        let whereClause, params;
        if (role === 'business_client' || role === 'company' || req.user.type === 'company') {
            let companyId = req.user.company_id;
            if (!companyId) {
                const cu = await pool.query('SELECT company_id FROM company_users WHERE id = $1', [req.user.id]);
                companyId = cu.rows[0] && cu.rows[0].company_id;
            }
            if (!companyId) return res.status(403).json({ message: 'No company is linked to this account' });
            whereClause = 'ct.company_id = $1';
            params = [companyId];
        } else {
            whereClause = 'COALESCE(ct.tenant_id, 1) = $1';
            params = [req.user.tenant_id || 1];
        }

        if (startDate && endDate) {
            whereClause += ` AND ct.created_at >= $${params.length + 1} AND ct.created_at <= $${params.length + 2}::date + INTERVAL '1 day' - INTERVAL '1 second'`;
            params.push(startDate, endDate);
        }

        const query = `
            SELECT 
                SUM(ct.amount) as gross_sales,
                SUM(COALESCE(si.tax_amount, 0)) as total_tax,
                SUM(ct.amount - COALESCE(si.tax_amount, 0)) as net_sales
            FROM company_transactions ct
            LEFT JOIN sales_invoices si ON ct.invoice_id = si.id
            WHERE ${whereClause}
        `;

        const result = await pool.query(query, params);
        const row = result.rows[0];

        if (!row || !row.gross_sales) {
            return res.json([{
                period: startDate && endDate ? `${startDate} to ${endDate}` : 'All Time',
                gross_sales: 0,
                net_sales: 0,
                total_tax: 0
            }]);
        }

        res.json([{
            period: startDate && endDate ? `${startDate} to ${endDate}` : 'All Time',
            gross_sales: parseFloat(row.gross_sales) || 0,
            net_sales: parseFloat(row.net_sales) || 0,
            total_tax: parseFloat(row.total_tax) || 0
        }]);

    } catch (error) {
        console.error('Company tax report error:', error);
        res.status(500).json({ message: 'Error generating report' });
    }
});

// Strict Static Asset Security Filter: Prevent access to database dumps, schemas, server code, and internal configs
app.use((req, res, next) => {
    const blockedExts = ['.sql', '.env', '.json', '.md', '.py', '.sh', '.yml', '.yaml', '.lock', '.log', '.xlsx', '.csv', '.txt', '.map', '.cjs', '.mjs', '.ds_store'];
    const lowerPath = req.path.toLowerCase();

    // Block dangerous extensions
    if (blockedExts.some(ext => lowerPath.endsWith(ext))) {
        return res.status(403).send('Access Denied');
    }

    // Block all server-side JS files from root (only whitelist allowed client scripts)
    // third-party libraries served from this site (pinned versions in vendor/), instead of a public CDN
    if (lowerPath.endsWith('.js') && !/^\/vendor\/[\w.\-]+\.js$/.test(lowerPath)) {
        const allowedClientScripts = [
            '/auth-guard.js',
            '/user-session.js',
            '/currency.js',
            '/sw.js',
            '/instant-nav.js',
            '/telemetry-guard.js',
            '/offline-queue.js',
            '/lazy-libs.js',
            '/okw-events.js',
            '/top-redirect.js',
            '/layout.js',
            '/ui-components.js',
            '/pos-upgrade.js'
        ];
        if (!allowedClientScripts.includes(lowerPath)) {
            return res.status(403).send('Access Denied');
        }
    }

    next();
});
app.use(express.static(path.join(__dirname), {
    extensions: ['html'],
    redirect: false,
    maxAge: 0,
    setHeaders: (res, filePath) => {
        // HTML and shared JS/CSS must revalidate so every page renders the same
        // layout.js/sidebar.css instead of a day-old cached copy.
        if (/[\\/]vendor[\\/]/.test(filePath)) {
            // version is in the file name, so these never change in place
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
        } else if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        } else if (filePath.endsWith('.png') || filePath.endsWith('.ico') || filePath.endsWith('.svg') || filePath.endsWith('.woff2')) {
            res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
        }
    }
}));

// Per-user UI preferences (theme + colour scheme) so a user's look follows them to every machine
let _prefsTableReady = false;
async function ensurePrefsTable() {
    if (_prefsTableReady) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS credit_sales (
            id SERIAL PRIMARY KEY,
            tenant_id INT NOT NULL DEFAULT 1,
            transaction_id INT REFERENCES transactions(id) ON DELETE CASCADE,
            receipt_number VARCHAR(64),
            customer_id INT REFERENCES customers(id) ON DELETE SET NULL,
            customer_name VARCHAR(255) NOT NULL DEFAULT 'Walk-in',
            customer_phone VARCHAR(64),
            store_location VARCHAR(255),
            total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
            paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
            balance_due NUMERIC(12,2) NOT NULL DEFAULT 0,
            due_date DATE,
            payment_status VARCHAR(24) NOT NULL DEFAULT 'Due',
            notes TEXT,
            created_by INT,
            created_at TIMESTAMP NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_credit_sales_tenant ON credit_sales(tenant_id, payment_status);
        CREATE INDEX IF NOT EXISTS idx_credit_sales_txn ON credit_sales(transaction_id);
        CREATE INDEX IF NOT EXISTS idx_credit_sales_cust ON credit_sales(customer_id);
        CREATE TABLE IF NOT EXISTS credit_sale_payments (
            id SERIAL PRIMARY KEY,
            tenant_id INT NOT NULL DEFAULT 1,
            credit_sale_id INT REFERENCES credit_sales(id) ON DELETE CASCADE,
            transaction_id INT REFERENCES transactions(id) ON DELETE CASCADE,
            amount NUMERIC(12,2) NOT NULL,
            payment_method VARCHAR(32) NOT NULL DEFAULT 'cash',
            reference VARCHAR(120),
            notes TEXT,
            received_by INT,
            paid_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_credit_sale_payments_cs ON credit_sale_payments(credit_sale_id);
        CREATE INDEX IF NOT EXISTS idx_credit_sale_payments_txn ON credit_sale_payments(transaction_id);
    `).catch(() => {});
    await pool.query(`CREATE TABLE IF NOT EXISTS user_preferences (
        account_type VARCHAR(10) NOT NULL,
        account_id INT NOT NULL,
        prefs JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (account_type, account_id)
    )`);
    _prefsTableReady = true;
}
const prefsAccount = (req) => ({
    type: (req.user && (req.user.type === 'company' || req.user.company_id)) ? 'company' : 'staff',
    id: parseInt(req.user && req.user.id, 10)
});
const PREF_THEMES = ['light', 'dark'];
const PREF_SCHEMES = ['navy', 'emerald', 'slate', 'plum', 'amber', 'pink', 'wine', 'purple'];
app.get('/api/me/preferences', authenticateToken, async (req, res) => {
    try {
        const acc = prefsAccount(req);
        if (!Number.isInteger(acc.id)) return res.json({ preferences: {} });
        await ensurePrefsTable();
        const r = await pool.query('SELECT prefs FROM user_preferences WHERE account_type = $1 AND account_id = $2', [acc.type, acc.id]);
        res.json({ preferences: r.rows[0] ? r.rows[0].prefs : {} });
    } catch (e) {
        console.error('GET /api/me/preferences failed:', e.message);
        res.status(500).json({ message: 'Could not load preferences' });
    }
});
app.put('/api/me/preferences', authenticateToken, async (req, res) => {
    try {
        const acc = prefsAccount(req);
        if (!Number.isInteger(acc.id)) return res.status(400).json({ message: 'Unknown account' });
        const patch = {};
        if (req.body && PREF_THEMES.includes(req.body.theme)) patch.theme = req.body.theme;
        if (req.body && PREF_SCHEMES.includes(req.body.colorScheme)) patch.colorScheme = req.body.colorScheme;
        if (!Object.keys(patch).length) return res.status(400).json({ message: 'Nothing to save' });
        await ensurePrefsTable();
        const r = await pool.query(
            `INSERT INTO user_preferences (account_type, account_id, prefs) VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (account_type, account_id)
             DO UPDATE SET prefs = user_preferences.prefs || EXCLUDED.prefs, updated_at = NOW()
             RETURNING prefs`,
            [acc.type, acc.id, JSON.stringify(patch)]
        );
        res.json({ preferences: r.rows[0].prefs });
    } catch (e) {
        console.error('PUT /api/me/preferences failed:', e.message);
        res.status(500).json({ message: 'Could not save preferences' });
    }
});

// Handle 404 for API routes (prevents HTML response for API errors)
app.use('/api', (req, res) => {
    res.status(404).json({ message: 'API endpoint not found' });
});

// Error handling middleware - Must be last
app.use((err, req, res, next) => {
    console.error(err.stack);

    // Handle other errors
    res.status(500).json({
        success: false,
        message: process.env.NODE_ENV === 'development' ? err.message : 'Something went wrong!'
    });
});

// Attach pool to app for external consumers
app.pool = pool;

// Start server if run directly (node server.js), otherwise export for Vercel/serverless
if (require.main === module && !process.env.VERCEL) {
    startNightlyBackupScheduler();
    const server = app.listen(port, '0.0.0.0', () => {
        console.log(`Server running on port ${port} (HTTP)`);
        console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
        console.log(`Server should stay running - press Ctrl+C to stop`);
    });

    // Keep the event loop alive with a heartbeat
    const heartbeat = setInterval(() => { }, 5000);

    server.on('close', () => {
        console.log('Server closed');
        clearInterval(heartbeat);
    });

    server.on('error', (err) => {
        console.error('Server error:', err);
    });
}

module.exports = app;