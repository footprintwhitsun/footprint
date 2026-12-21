// One-off: applies the system_settings and stock_adjustments fixes to a database.
// Usage: DB_URL="postgres://user:pass@host:port/db" node scripts/apply-db-fixes.js
const { Client } = require('pg');
const url = process.env.DB_URL;
if (!url) { console.error('Set DB_URL first.'); process.exit(1); }

const steps = [
    `DO $$ BEGIN
        IF (SELECT column_default FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'system_settings' AND column_name = 'id') IS NULL THEN
            CREATE SEQUENCE IF NOT EXISTS system_settings_id_seq OWNED BY system_settings.id;
            PERFORM setval('system_settings_id_seq', COALESCE((SELECT MAX(id) FROM system_settings), 0) + 1, false);
            ALTER TABLE system_settings ALTER COLUMN id SET DEFAULT nextval('system_settings_id_seq');
        END IF;
    END $$`,
    `ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS reference_no VARCHAR(80)`,
    `ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS adjustment_date TIMESTAMP`,
    `ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS unit_price NUMERIC(12,2) DEFAULT 0`,
    `ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS total_amount NUMERIC(12,2) DEFAULT 0`,
    `ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS total_amount_recovered NUMERIC(12,2) DEFAULT 0`
];

(async () => {
    const c = new Client({ connectionString: url, connectionTimeoutMillis: 20000 });
    await c.connect();
    console.log('Connected.');
    for (const sql of steps) { await c.query(sql); console.log('OK:', sql.replace(/\s+/g, ' ').slice(0, 70)); }
    const r = await c.query(`SELECT column_default FROM information_schema.columns WHERE table_name='system_settings' AND column_name='id'`);
    console.log('system_settings.id default is now:', r.rows[0] && r.rows[0].column_default);
    await c.end();
    console.log('All fixes applied. You can add locations now.');
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
