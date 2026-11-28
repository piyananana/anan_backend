// controllers/mo/moBomController.js — ย้ายมาจาก controllers/im/imBomController.js (BOM ย้ายจาก IM ไปอยู่ใต้
// โมดูล MO/สั่งผลิต เพราะเป็น "สูตรการผลิต" ซึ่งเป็นแนวคิดของงานผลิตโดยตรง ไม่ใช่ของคลังสินค้า) ดูแผนการออกแบบ
// โมดูล MO เต็มใน plan file
'use strict';

const { ensureImItemTable } = require('../im/imItemController');
const { ensureImUomTable } = require('../im/imUomController');
const { ensureMoWorkCenterTable } = require('./moWorkCenterController');
const { resolveFactor } = require('../../utils/uom');

// หน่วยของสูตรการผลิต (ผลผลิตหลัก/ส่วนประกอบ/ผลพลอยได้) — ต้องเป็นหน่วยที่สินค้าอนุญาตให้ใช้ผลิต ไม่ระบุ = หน่วยหลัก
// จำนวนในสูตรเป็นอัตราส่วน (เช่น 0.5 ขวดต่อชิ้น) จึงไม่ตรวจทศนิยมของหน่วย — เก็บอัตราแปลง snapshot ไว้ต่อบรรทัด
// (หน่วยหลักต่อ 1 หน่วยของบรรทัด) ใช้คิดต้นทุนและจำนวนหน่วยหลักตอนเบิก/รับเข้า
const bomUom = async (client, itemId, uomId) => {
    const item = (await client.query(`SELECT base_uom_id FROM im_item WHERE id = $1`, [itemId])).rows[0];
    const baseId = item?.base_uom_id ? Number(item.base_uom_id) : null;
    const id = uomId ? Number(uomId) : baseId;
    if (!id || id === baseId) return { uom_id: id, factor: 1 };
    const r = await resolveFactor(client, itemId, id, { purpose: 'PRODUCTION' });
    return { uom_id: id, factor: r.factor };
};
const normalizeBomUoms = async (client, b) => {
    const h = await bomUom(client, b.parent_item_id, b.output_uom_id);
    b.output_uom_id = h.uom_id;
    b.output_conversion_factor = h.factor;
    for (const line of b.details || []) {
        if (!line.component_item_id) continue;
        const u = await bomUom(client, line.component_item_id, line.uom_id);
        line.uom_id = u.uom_id;
        line.conversion_factor = u.factor;
    }
    for (const out of b.outputs || []) {
        if (!out.output_item_id) continue;
        const u = await bomUom(client, out.output_item_id, out.uom_id);
        out.uom_id = u.uom_id;
        out.conversion_factor = u.factor;
    }
};

const ISSUE_METHODS = ['BACKFLUSH', 'EXPLICIT'];
const COSTING_METHODS = ['ACTUAL', 'STANDARD'];
const COSTING_MODES = ['OVERHEAD_PERCENT', 'ROUTING'];

const ensureMoBomTable = async (client) => {
    // mo_bom_header/detail reference im_item and im_uom, so they must exist first
    await ensureImItemTable(client);
    await ensureImUomTable(client);

    // ย้าย+เปลี่ยนชื่อตารางจาก im_bom_header/detail (ตอน BOM ยังอยู่ใต้ IM module) — เช็คว่าตารางเก่ายังอยู่จริง
    // ก่อน RENAME ทุกครั้ง (เหตุผลเดียวกับ migration อื่นๆในระบบนี้: ถ้าตารางเก่าไม่อยู่แล้วและยิง SQL error ไปตรงๆ
    // ภายใน transaction ของ addRow/updateRow ที่เรียก ensureMoBomTable นี้ transaction ทั้งก้อนจะ aborted แม้
    // promise ฝั่ง JS จะถูก catch กลืนไว้ก็ตาม — รันครั้งเดียวพอตอนตารางเก่ายังอยู่ หลังจากนั้นข้าม block นี้ไปตลอด)
    const oldTableExists = await client.query(`
        SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'im_bom_header'
    `);
    if (oldTableExists.rows.length > 0) {
        await client.query(`ALTER TABLE im_bom_header RENAME TO mo_bom_header`);
        await client.query(`ALTER TABLE im_bom_detail RENAME TO mo_bom_detail`);
        await client.query(`ALTER INDEX IF EXISTS idx_im_bom_header_parent RENAME TO idx_mo_bom_header_parent`);
        await client.query(`ALTER INDEX IF EXISTS idx_im_bom_detail_header RENAME TO idx_mo_bom_detail_header`);
    }

    await client.query(`
        CREATE TABLE IF NOT EXISTS mo_bom_header (
            id                SERIAL PRIMARY KEY,
            parent_item_id    INTEGER NOT NULL REFERENCES im_item(id),
            bom_version       VARCHAR(20)   NOT NULL DEFAULT '1',
            bom_qty           NUMERIC(20,6) NOT NULL DEFAULT 1,
            output_uom_id     INTEGER REFERENCES im_uom(id),
            is_active         BOOLEAN       NOT NULL DEFAULT true,
            effective_date    DATE,
            created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
            updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
            created_by        VARCHAR(100),
            updated_by        VARCHAR(100)
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mo_bom_header_parent ON mo_bom_header(parent_item_id)`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS mo_bom_detail (
            id                  SERIAL PRIMARY KEY,
            bom_header_id       INTEGER NOT NULL REFERENCES mo_bom_header(id) ON DELETE CASCADE,
            line_no             SMALLINT      NOT NULL,
            component_item_id   INTEGER NOT NULL REFERENCES im_item(id),
            quantity_per        NUMERIC(18,6) NOT NULL DEFAULT 0,
            uom_id              INTEGER REFERENCES im_uom(id),
            scrap_percent       NUMERIC(5,2)  NOT NULL DEFAULT 0
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mo_bom_detail_header ON mo_bom_detail(bom_header_id)`);

    // ขยายสำหรับโมดูล MO: วิธีเบิกวัตถุดิบ (BACKFLUSH/EXPLICIT), วิธีตีมูลค่าผลผลิต (ACTUAL/STANDARD), โหมดต้นทุน
    // แปรรูป (OVERHEAD_PERCENT/ROUTING) + เปอร์เซ็นต์ overhead เมื่อเลือกโหมด OVERHEAD_PERCENT — ทั้งหมดเป็นค่า
    // default ของสูตรนี้ ใบสั่งผลิต (mo_header) override ได้เป็นรายใบ (ดูแผนออกแบบโมดูล MO)
    await client.query(`ALTER TABLE mo_bom_header ADD COLUMN IF NOT EXISTS issue_method VARCHAR(10) NOT NULL DEFAULT 'EXPLICIT'`).catch(() => {});
    await client.query(`ALTER TABLE mo_bom_header ADD COLUMN IF NOT EXISTS costing_method VARCHAR(10) NOT NULL DEFAULT 'ACTUAL'`).catch(() => {});
    await client.query(`ALTER TABLE mo_bom_header ADD COLUMN IF NOT EXISTS costing_mode VARCHAR(20) NOT NULL DEFAULT 'OVERHEAD_PERCENT'`).catch(() => {});
    await client.query(`ALTER TABLE mo_bom_header ADD COLUMN IF NOT EXISTS overhead_percent NUMERIC(5,2) NOT NULL DEFAULT 0`).catch(() => {});

    // component_bom_header_id — ปักหมุดว่า component ตัวนี้ (ถ้าผลิตเองและมี BOM ของตัวเอง) ใช้ mo_bom_header
    // เวอร์ชันไหนตอน explode เป็น MO ย่อย (ดู process "สร้างใบสั่งผลิตย่อย") — NULL = เป็นสินค้าซื้อ/สต็อกปกติ (leaf)
    // ทำให้ไล่ต้นทุน/explode หลายชั้นได้ด้วย WITH RECURSIVE ตัวเดียวจาก mo_bom_header บนสุด
    await client.query(`ALTER TABLE mo_bom_detail ADD COLUMN IF NOT EXISTS component_bom_header_id INTEGER REFERENCES mo_bom_header(id)`).catch(() => {});

    // ผลิตภัณฑ์ร่วม (co-products) — ผลผลิตเพิ่มเติมนอกจาก parent_item_id/bom_qty/output_uom_id ที่เป็นผลผลิตหลัก
    // อยู่แล้วบน header (ไม่ย้ายมาตารางนี้ เพื่อไม่กระทบ BOM เดิมที่มีผลผลิตเดียวอยู่แล้วเลย)
    await client.query(`
        CREATE TABLE IF NOT EXISTS mo_bom_output_detail (
            id                SERIAL PRIMARY KEY,
            bom_header_id     INTEGER NOT NULL REFERENCES mo_bom_header(id) ON DELETE CASCADE,
            line_no           SMALLINT NOT NULL,
            output_item_id    INTEGER NOT NULL REFERENCES im_item(id),
            output_qty_per    NUMERIC(18,6) NOT NULL DEFAULT 0,
            uom_id            INTEGER REFERENCES im_uom(id)
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mo_bom_output_detail_header ON mo_bom_output_detail(bom_header_id)`);
    // อัตราแปลงหน่วย ณ ตอนบันทึก (หน่วยหลักต่อ 1 หน่วย) — 1 = หน่วยหลัก/สูตรเก่า
    await client.query(`ALTER TABLE mo_bom_header ADD COLUMN IF NOT EXISTS output_conversion_factor NUMERIC(18,6) NOT NULL DEFAULT 1`);
    await client.query(`ALTER TABLE mo_bom_detail ADD COLUMN IF NOT EXISTS conversion_factor NUMERIC(18,6) NOT NULL DEFAULT 1`);
    await client.query(`ALTER TABLE mo_bom_output_detail ADD COLUMN IF NOT EXISTS conversion_factor NUMERIC(18,6) NOT NULL DEFAULT 1`);

    // ขั้นตอนการผลิต (Routing) — ใช้จริงเมื่อ costing_mode='ROUTING' เท่านั้น (เก็บไว้ได้แม้ไม่ใช้โหมดนี้ ไม่บังคับ
    // ลบ ถ้าผู้ใช้สลับโหมดไปมา) ต้องมี mo_work_center อยู่ก่อนเสมอ
    await ensureMoWorkCenterTable(client);
    await client.query(`
        CREATE TABLE IF NOT EXISTS mo_bom_operation_detail (
            id                      SERIAL PRIMARY KEY,
            bom_header_id           INTEGER NOT NULL REFERENCES mo_bom_header(id) ON DELETE CASCADE,
            line_no                 SMALLINT NOT NULL,
            work_center_id          INTEGER NOT NULL REFERENCES mo_work_center(id),
            operation_name          VARCHAR(100),
            standard_labor_hours    NUMERIC(10,4) NOT NULL DEFAULT 0,
            standard_machine_hours  NUMERIC(10,4) NOT NULL DEFAULT 0,
            setup_hours             NUMERIC(10,4) NOT NULL DEFAULT 0
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mo_bom_operation_detail_header ON mo_bom_operation_detail(bom_header_id)`);
};

const HEADER_SELECT = `
    SELECT h.*,
           pi.item_code AS parent_item_code, pi.item_name_th AS parent_item_name_th, pi.item_name_en AS parent_item_name_en,
           u.uom_code AS output_uom_code, u.uom_name_th AS output_uom_name_th, u.uom_name_en AS output_uom_name_en,
           (SELECT COUNT(*) FROM mo_bom_detail d WHERE d.bom_header_id = h.id) AS component_count,
           (SELECT COUNT(*) FROM mo_bom_output_detail o WHERE o.bom_header_id = h.id) AS output_count,
           (SELECT COUNT(*) FROM mo_bom_operation_detail op WHERE op.bom_header_id = h.id) AS operation_count
    FROM mo_bom_header h
    LEFT JOIN im_item pi ON pi.id = h.parent_item_id
    LEFT JOIN im_uom u   ON u.id  = h.output_uom_id
`;

// component_active_bom_id — บอกฝั่ง UI ว่า component ตัวนี้มี BOM ของตัวเอง (ผลิตเองได้) อยู่หรือไม่ แม้บรรทัดนี้
// ยังไม่ได้ปักหมุด component_bom_header_id ไว้ก็ตาม — ใช้โชว์ตัวเลือก "สร้างใบสั่งผลิตย่อย" ให้ผู้ใช้เลือกเอง
const DETAIL_SELECT = `
    SELECT d.*,
           ci.item_code AS component_item_code, ci.item_name_th AS component_item_name_th, ci.item_name_en AS component_item_name_en,
           u.uom_code AS uom_code, u.uom_name_th AS uom_name_th, u.uom_name_en AS uom_name_en,
           cb.bom_version AS component_bom_version,
           (SELECT id FROM mo_bom_header b2 WHERE b2.parent_item_id = d.component_item_id AND b2.is_active = true LIMIT 1) AS component_active_bom_id
    FROM mo_bom_detail d
    LEFT JOIN im_item ci ON ci.id = d.component_item_id
    LEFT JOIN im_uom u   ON u.id  = d.uom_id
    LEFT JOIN mo_bom_header cb ON cb.id = d.component_bom_header_id
    WHERE d.bom_header_id = $1
    ORDER BY d.line_no
`;

const OUTPUT_SELECT = `
    SELECT o.*,
           oi.item_code AS output_item_code, oi.item_name_th AS output_item_name_th, oi.item_name_en AS output_item_name_en,
           u.uom_code AS uom_code, u.uom_name_th AS uom_name_th, u.uom_name_en AS uom_name_en
    FROM mo_bom_output_detail o
    LEFT JOIN im_item oi ON oi.id = o.output_item_id
    LEFT JOIN im_uom u   ON u.id  = o.uom_id
    WHERE o.bom_header_id = $1
    ORDER BY o.line_no
`;

const OPERATION_SELECT = `
    SELECT op.*,
           wc.work_center_code, wc.work_center_name_th, wc.work_center_name_en
    FROM mo_bom_operation_detail op
    LEFT JOIN mo_work_center wc ON wc.id = op.work_center_id
    WHERE op.bom_header_id = $1
    ORDER BY op.line_no
`;

// GET all (headers only, list view)
const fetchRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureMoBomTable(client);
        const { parent_item_id } = req.query;
        let where = 'WHERE 1=1';
        const params = [];
        if (parent_item_id) { where += ` AND h.parent_item_id = $1`; params.push(parent_item_id); }
        const result = await client.query(`${HEADER_SELECT} ${where} ORDER BY pi.item_code, h.bom_version`, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching mo_bom_header:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// GET one (header + component/output/operation lines)
const fetchRow = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    try {
        await ensureMoBomTable(client);
        const header = await client.query(`${HEADER_SELECT} WHERE h.id = $1`, [id]);
        if (header.rows.length === 0) return res.status(404).json({ message: 'ไม่พบสูตรการผลิต (BOM)' });
        const details = await client.query(DETAIL_SELECT, [id]);
        const outputs = await client.query(OUTPUT_SELECT, [id]);
        const operations = await client.query(OPERATION_SELECT, [id]);
        res.status(200).json({ ...header.rows[0], details: details.rows, outputs: outputs.rows, operations: operations.rows });
    } catch (error) {
        console.error('Error fetching mo_bom_header row:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const validateCostingFields = (b) => {
    if (b.issue_method && !ISSUE_METHODS.includes(b.issue_method)) return `issue_method ต้องเป็นหนึ่งใน ${ISSUE_METHODS.join(', ')}`;
    if (b.costing_method && !COSTING_METHODS.includes(b.costing_method)) return `costing_method ต้องเป็นหนึ่งใน ${COSTING_METHODS.join(', ')}`;
    if (b.costing_mode && !COSTING_MODES.includes(b.costing_mode)) return `costing_mode ต้องเป็นหนึ่งใน ${COSTING_MODES.join(', ')}`;
    return null;
};

// ตรวจสูตรอ้างอิงกันเป็นวงตอนบันทึก (user 2026-11-29) — เดิมพบตอนคิดต้นทุน/แตกใบสั่งผลิตย่อยเท่านั้น
// ใช้ตัวไล่ต้นทุนเดียวกับรายงาน (computeBomRolledUpCost) ซึ่งเลือกสูตรย่อยแบบเดียวกับการแตกใบสั่งผลิตย่อย
const assertNoBomCycle = async (client, headerId, parentItemId, details) => {
    if ((details || []).some((d) => Number(d.component_item_id) === Number(parentItemId))) {
        throw Object.assign(new Error('ส่วนประกอบเป็นสินค้าตัวเดียวกับสินค้าที่ผลิต ไม่สามารถใช้ตัวเองเป็นส่วนประกอบได้'), { code: 'CYCLE' });
    }
    try {
        await computeBomRolledUpCost(client, headerId);
    } catch (e) {
        if (!/circular/i.test(e.message)) return; // ข้อผิดพลาดอื่นของการคิดต้นทุนไม่ขวางการบันทึก
        const m = e.message.match(/bom_header_id=(\d+)/);
        let where = '';
        if (m) {
            const row = (await client.query(`SELECT i.item_code, h.bom_version FROM mo_bom_header h LEFT JOIN im_item i ON i.id = h.parent_item_id WHERE h.id = $1`, [m[1]])).rows[0];
            if (row) where = ` (วนกลับมาที่สูตร ${row.item_code} เวอร์ชัน ${row.bom_version})`;
        }
        throw Object.assign(new Error(`สูตรนี้ทำให้สูตรการผลิตอ้างอิงกันเป็นวง${where} — ตรวจส่วนประกอบที่มีสูตรย่อย หรือสูตรย่อยที่ปักหมุดไว้`), { code: 'CYCLE' });
    }
};

// ลบสูตรไม่ได้เมื่อใบสั่งผลิตใช้อยู่ หรือสูตรอื่นปักหมุดเป็นสูตรย่อย — คืนข้อความ (null = ลบได้)
const bomDeleteBlock = async (client, id) => {
    const parts = [];
    const mo = Number((await client.query(`SELECT COUNT(*) n FROM mo_header WHERE bom_header_id = $1`, [id]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n);
    if (mo) parts.push(`มีใบสั่งผลิต ${mo} ใบใช้สูตรนี้`);
    const pin = (await client.query(`
        SELECT DISTINCT i.item_code, h.bom_version FROM mo_bom_detail d JOIN mo_bom_header h ON h.id = d.bom_header_id
          LEFT JOIN im_item i ON i.id = h.parent_item_id
         WHERE d.component_bom_header_id = $1 AND d.bom_header_id <> $1 ORDER BY 1 LIMIT 5`, [id])).rows;
    if (pin.length) parts.push(`สูตร ${pin.map((p) => `${p.item_code} v${p.bom_version}`).join(', ')} ปักหมุดสูตรนี้เป็นสูตรย่อย`);
    return parts.length ? `ลบไม่ได้ เพราะ${parts.join(' และ')} ให้ปิดใช้งานแทน` : null;
};

const addRow = async (req, res) => {
    const client = await req.dbPool.connect();
    const b = req.body;
    const userName = req.headers.username || null;
    try {
        await client.query('BEGIN');
        await ensureMoBomTable(client);

        if (!b.parent_item_id) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'กรุณาระบุสินค้าที่ผลิต (Parent Item)' });
        }
        const parent = await client.query(`SELECT is_manufactured FROM im_item WHERE id = $1`, [b.parent_item_id]);
        if (parent.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'ไม่พบสินค้าที่ผลิต' });
        }
        if (!parent.rows[0].is_manufactured) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'สินค้าที่เลือกต้องตั้งค่า "ผลิตเอง (is_manufactured)" ก่อนจึงจะสร้างสูตรการผลิตได้' });
        }
        if (!Array.isArray(b.details) || b.details.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'กรุณาระบุส่วนประกอบอย่างน้อย 1 รายการ' });
        }
        const costingErr = validateCostingFields(b);
        if (costingErr) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: costingErr });
        }
        await normalizeBomUoms(client, b);

        const isActive = b.is_active ?? true;
        if (isActive) {
            await client.query(
                `UPDATE mo_bom_header SET is_active = false WHERE parent_item_id = $1 AND is_active = true`,
                [b.parent_item_id]
            );
        }

        const header = await client.query(
            `INSERT INTO mo_bom_header
                (parent_item_id, bom_version, bom_qty, output_uom_id, is_active, effective_date,
                 issue_method, costing_method, costing_mode, overhead_percent, created_by, updated_by, output_conversion_factor)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12)
             RETURNING id`,
            [
                b.parent_item_id, b.bom_version || '1', b.bom_qty ?? 1, b.output_uom_id || null, isActive, b.effective_date || null,
                b.issue_method || 'EXPLICIT', b.costing_method || 'ACTUAL', b.costing_mode || 'OVERHEAD_PERCENT', b.overhead_percent ?? 0,
                userName, b.output_conversion_factor ?? 1,
            ]
        );
        const headerId = header.rows[0].id;

        let lineNo = 1;
        for (const line of b.details) {
            if (!line.component_item_id) continue;
            await client.query(
                `INSERT INTO mo_bom_detail (bom_header_id, line_no, component_item_id, quantity_per, uom_id, scrap_percent, component_bom_header_id, conversion_factor)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [headerId, lineNo++, line.component_item_id, line.quantity_per ?? 0, line.uom_id || null, line.scrap_percent ?? 0, line.component_bom_header_id || null, line.conversion_factor ?? 1]
            );
        }

        let outLineNo = 1;
        for (const out of (b.outputs || [])) {
            if (!out.output_item_id) continue;
            await client.query(
                `INSERT INTO mo_bom_output_detail (bom_header_id, line_no, output_item_id, output_qty_per, uom_id, conversion_factor)
                 VALUES ($1,$2,$3,$4,$5,$6)`,
                [headerId, outLineNo++, out.output_item_id, out.output_qty_per ?? 0, out.uom_id || null, out.conversion_factor ?? 1]
            );
        }

        let opLineNo = 1;
        for (const op of (b.operations || [])) {
            if (!op.work_center_id) continue;
            await client.query(
                `INSERT INTO mo_bom_operation_detail
                    (bom_header_id, line_no, work_center_id, operation_name, standard_labor_hours, standard_machine_hours, setup_hours)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                [headerId, opLineNo++, op.work_center_id, op.operation_name || null, op.standard_labor_hours ?? 0, op.standard_machine_hours ?? 0, op.setup_hours ?? 0]
            );
        }

        await assertNoBomCycle(client, headerId, b.parent_item_id, b.details);
        await client.query('COMMIT');
        const newHeader = await client.query(`${HEADER_SELECT} WHERE h.id = $1`, [headerId]);
        const newDetails = await client.query(DETAIL_SELECT, [headerId]);
        const newOutputs = await client.query(OUTPUT_SELECT, [headerId]);
        const newOperations = await client.query(OPERATION_SELECT, [headerId]);
        res.status(201).json({ ...newHeader.rows[0], details: newDetails.rows, outputs: newOutputs.rows, operations: newOperations.rows });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error adding mo_bom_header:', error);
        if (error.code === 'UOM' || error.code === 'CYCLE') return res.status(400).json({ message: error.message });
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const updateRow = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    const b = req.body;
    const userName = req.headers.username || null;
    try {
        await client.query('BEGIN');
        await ensureMoBomTable(client);

        if (!Array.isArray(b.details) || b.details.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'กรุณาระบุส่วนประกอบอย่างน้อย 1 รายการ' });
        }
        const costingErr = validateCostingFields(b);
        if (costingErr) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: costingErr });
        }
        await normalizeBomUoms(client, b);

        const isActive = b.is_active ?? true;
        if (isActive) {
            await client.query(
                `UPDATE mo_bom_header SET is_active = false WHERE parent_item_id = $1 AND id != $2 AND is_active = true`,
                [b.parent_item_id, id]
            );
        }

        const result = await client.query(
            `UPDATE mo_bom_header SET
                bom_version       = $1,
                bom_qty           = $2,
                output_uom_id     = $3,
                is_active         = $4,
                effective_date    = $5,
                issue_method      = $6,
                costing_method    = $7,
                costing_mode      = $8,
                overhead_percent  = $9,
                updated_by        = $10,
                output_conversion_factor = $12,
                updated_at        = NOW()
             WHERE id = $11
             RETURNING id`,
            [
                b.bom_version || '1', b.bom_qty ?? 1, b.output_uom_id || null, isActive, b.effective_date || null,
                b.issue_method || 'EXPLICIT', b.costing_method || 'ACTUAL', b.costing_mode || 'OVERHEAD_PERCENT', b.overhead_percent ?? 0,
                userName, id, b.output_conversion_factor ?? 1,
            ]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'ไม่พบสูตรการผลิต (BOM)' });
        }

        await client.query(`DELETE FROM mo_bom_detail WHERE bom_header_id = $1`, [id]);
        let lineNo = 1;
        for (const line of b.details) {
            if (!line.component_item_id) continue;
            await client.query(
                `INSERT INTO mo_bom_detail (bom_header_id, line_no, component_item_id, quantity_per, uom_id, scrap_percent, component_bom_header_id, conversion_factor)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [id, lineNo++, line.component_item_id, line.quantity_per ?? 0, line.uom_id || null, line.scrap_percent ?? 0, line.component_bom_header_id || null, line.conversion_factor ?? 1]
            );
        }

        await client.query(`DELETE FROM mo_bom_output_detail WHERE bom_header_id = $1`, [id]);
        let outLineNo = 1;
        for (const out of (b.outputs || [])) {
            if (!out.output_item_id) continue;
            await client.query(
                `INSERT INTO mo_bom_output_detail (bom_header_id, line_no, output_item_id, output_qty_per, uom_id, conversion_factor)
                 VALUES ($1,$2,$3,$4,$5,$6)`,
                [id, outLineNo++, out.output_item_id, out.output_qty_per ?? 0, out.uom_id || null, out.conversion_factor ?? 1]
            );
        }

        await client.query(`DELETE FROM mo_bom_operation_detail WHERE bom_header_id = $1`, [id]);
        let opLineNo = 1;
        for (const op of (b.operations || [])) {
            if (!op.work_center_id) continue;
            await client.query(
                `INSERT INTO mo_bom_operation_detail
                    (bom_header_id, line_no, work_center_id, operation_name, standard_labor_hours, standard_machine_hours, setup_hours)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                [id, opLineNo++, op.work_center_id, op.operation_name || null, op.standard_labor_hours ?? 0, op.standard_machine_hours ?? 0, op.setup_hours ?? 0]
            );
        }

        const cur = (await client.query(`SELECT parent_item_id FROM mo_bom_header WHERE id = $1`, [id])).rows[0];
        await assertNoBomCycle(client, Number(id), cur?.parent_item_id, b.details);
        await client.query('COMMIT');
        const updatedHeader = await client.query(`${HEADER_SELECT} WHERE h.id = $1`, [id]);
        const updatedDetails = await client.query(DETAIL_SELECT, [id]);
        const updatedOutputs = await client.query(OUTPUT_SELECT, [id]);
        const updatedOperations = await client.query(OPERATION_SELECT, [id]);
        res.status(200).json({ ...updatedHeader.rows[0], details: updatedDetails.rows, outputs: updatedOutputs.rows, operations: updatedOperations.rows });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error updating mo_bom_header:', error);
        if (error.code === 'UOM' || error.code === 'CYCLE') return res.status(400).json({ message: error.message });
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const deleteRow = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    try {
        await ensureMoBomTable(client);
        const block = await bomDeleteBlock(client, id);
        if (block) return res.status(409).json({ message: block });
        const result = await client.query(`DELETE FROM mo_bom_header WHERE id = $1 RETURNING id`, [id]);
        if (result.rows.length === 0) return res.status(404).json({ message: 'ไม่พบสูตรการผลิต (BOM)' });
        res.status(204).send();
    } catch (error) {
        console.error('Error deleting mo_bom_header:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// --- ต้นทุนสูตรการผลิตแบบไล่ลึกหลายชั้น (BOM Cost Rollup) — เดินจาก BOM บนสุดลงไปตาม component_bom_header_id
// (ปักหมุดไว้แน่นอน) หรือ "มี BOM active อยู่พอดี 1 ตัว" (ไม่ปักหมุด) แบบเดียวกับที่ explodeSubAssembly ใน
// moHeaderController.js ใช้เลือก BOM ให้ — ต้นทุนที่ชั้นล่างสุด (leaf, ไม่มี sub-BOM) = im_item.standard_cost
// ต้นทุนแปรรูปต่อชั้นคำนวณแบบเดียวกับ computeMoReceiptUnitCost ทุกประการ แต่ใช้ชั่วโมง "มาตรฐาน" จากสูตร
// (standard_labor_hours/standard_machine_hours/setup_hours) แทนชั่วโมงจริงที่เกิดขึ้น เพราะเป็นการประมาณต้นทุน
// ก่อนผลิตจริง ไม่ใช่ต้นทุนที่เกิดขึ้นแล้ว — visiting (Set) ป้องกัน BOM อ้างอิงกันเป็นวง (circular reference)
const computeBomRolledUpCost = async (client, bomHeaderId, visiting = new Set()) => {
    if (visiting.has(bomHeaderId)) {
        throw new Error(`พบสูตรการผลิตอ้างอิงกันเป็นวง (circular BOM reference) ที่ bom_header_id=${bomHeaderId}`);
    }
    visiting.add(bomHeaderId);

    const bomRes = await client.query(`
        SELECT h.*, pi.item_code AS parent_item_code, pi.item_name_th AS parent_item_name_th, pi.item_name_en AS parent_item_name_en
        FROM mo_bom_header h LEFT JOIN im_item pi ON pi.id = h.parent_item_id
        WHERE h.id = $1
    `, [bomHeaderId]);
    if (bomRes.rows.length === 0) throw new Error(`ไม่พบสูตรการผลิต bom_header_id=${bomHeaderId}`);
    const bom = bomRes.rows[0];
    const bomQty = Number(bom.bom_qty) || 1;

    const detailsRes = await client.query(`
        SELECT d.*, ci.item_code AS component_item_code, ci.item_name_th AS component_item_name_th, ci.item_name_en AS component_item_name_en,
               ci.standard_cost AS component_standard_cost
        FROM mo_bom_detail d LEFT JOIN im_item ci ON ci.id = d.component_item_id
        WHERE d.bom_header_id = $1 ORDER BY d.line_no
    `, [bomHeaderId]);

    let materialCost = 0;
    const breakdown = [];
    for (const d of detailsRes.rows) {
        let subBomHeaderId = d.component_bom_header_id;
        if (!subBomHeaderId) {
            const activeRes = await client.query(`SELECT id FROM mo_bom_header WHERE parent_item_id = $1 AND is_active = true LIMIT 1`, [d.component_item_id]);
            if (activeRes.rows.length > 0) subBomHeaderId = activeRes.rows[0].id;
        }
        let unitCost;
        let isSubAssembly = false;
        if (subBomHeaderId) {
            const sub = await computeBomRolledUpCost(client, subBomHeaderId, visiting);
            unitCost = sub.baseUnitCost; // ต้นทุนต่อหน่วยหลักของสินค้าย่อย
            isSubAssembly = true;
        } else {
            unitCost = Number(d.component_standard_cost) || 0;
        }
        // ต้นทุนมาตรฐาน/ต้นทุนสินค้าย่อยเป็นต่อหน่วยหลัก — ต้นทุนต่อหน่วยของบรรทัด = × อัตราแปลงของบรรทัด
        unitCost *= Number(d.conversion_factor) || 1;
        const qtyNeeded = Number(d.quantity_per) * (1 + Number(d.scrap_percent) / 100);
        const lineTotal = qtyNeeded * unitCost;
        materialCost += lineTotal;
        breakdown.push({
            component_item_id: d.component_item_id, component_item_code: d.component_item_code,
            component_item_name_th: d.component_item_name_th, component_item_name_en: d.component_item_name_en,
            quantity_per: Number(d.quantity_per), scrap_percent: Number(d.scrap_percent),
            unit_cost: unitCost, line_total: lineTotal, is_sub_assembly: isSubAssembly,
        });
    }

    let conversionCost = 0;
    if (bom.costing_mode === 'ROUTING') {
        const opsRes = await client.query(`
            SELECT op.*, wc.labor_rate_per_hour, wc.machine_rate_per_hour, wc.overhead_rate_per_hour
            FROM mo_bom_operation_detail op JOIN mo_work_center wc ON wc.id = op.work_center_id
            WHERE op.bom_header_id = $1
        `, [bomHeaderId]);
        for (const op of opsRes.rows) {
            conversionCost += Number(op.standard_labor_hours) * Number(op.labor_rate_per_hour)
                + Number(op.standard_machine_hours) * (Number(op.machine_rate_per_hour) + Number(op.overhead_rate_per_hour))
                + Number(op.setup_hours) * Number(op.labor_rate_per_hour);
        }
    } else {
        conversionCost = materialCost * (Number(bom.overhead_percent) || 0) / 100;
    }

    const totalCost = materialCost + conversionCost;
    visiting.delete(bomHeaderId);
    return {
        bomHeaderId, bomVersion: bom.bom_version, bomQty,
        parentItemId: bom.parent_item_id, parentItemCode: bom.parent_item_code,
        parentItemNameTh: bom.parent_item_name_th, parentItemNameEn: bom.parent_item_name_en,
        costingMode: bom.costing_mode, overheadPercent: Number(bom.overhead_percent) || 0,
        outputUomId: bom.output_uom_id,
        // unitCost = ต่อหน่วยผลผลิตของสูตร (output_uom), baseUnitCost = ต่อหน่วยหลักของสินค้าที่ผลิต (ใช้กับสูตรแม่)
        materialCost, conversionCost, totalCost, unitCost: totalCost / bomQty,
        baseUnitCost: totalCost / (bomQty * (Number(bom.output_conversion_factor) || 1)),
        breakdown,
    };
};

const fetchCostRollupReport = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureMoBomTable(client);
        const { bom_header_id, search } = req.query;
        let query = `
            SELECT h.id FROM mo_bom_header h LEFT JOIN im_item pi ON pi.id = h.parent_item_id
            WHERE h.is_active = true`;
        const params = [];
        let pi2 = 1;
        if (bom_header_id) { params.push(bom_header_id); query += ` AND h.id = $${pi2++}`; }
        if (search) {
            params.push(`%${search.toUpperCase()}%`);
            query += ` AND UPPER(COALESCE(pi.item_code,'')) LIKE $${pi2++}`;
        }
        query += ` ORDER BY h.id`;
        const idsRes = await client.query(query, params);

        const rows = [];
        for (const row of idsRes.rows) {
            try {
                rows.push(await computeBomRolledUpCost(client, row.id, new Set()));
            } catch (err) {
                rows.push({ bomHeaderId: row.id, error: err.message });
            }
        }
        res.status(200).json(rows);
    } catch (error) {
        console.error('Error fetching BOM cost rollup report:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// --- Where-Used — หาว่าสินค้า (component) ชิ้นหนึ่งถูกใช้เป็นส่วนประกอบของ BOM ไหนบ้าง (เฉพาะชั้นตรง ไม่ไล่ลึก
// ขึ้นหลายชั้น — ถ้าต้องการไล่ว่า BOM นั้นเองถูกใช้เป็นส่วนประกอบของ BOM อื่นอีกต่อหนึ่ง ให้ค้นหา parent_item_id
// ของ BOM นั้นต่อด้วยตัวเองอีกครั้ง) ไม่ระบุ component_item_id = แสดงทุกคู่ component -> BOM ที่ใช้ในระบบ
const fetchWhereUsedReport = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureMoBomTable(client);
        const { component_item_id, search } = req.query;
        let query = `
            SELECT d.component_item_id, ci.item_code AS component_item_code,
                   ci.item_name_th AS component_item_name_th, ci.item_name_en AS component_item_name_en,
                   h.id AS bom_header_id, h.bom_version, h.is_active,
                   pi.item_code AS parent_item_code, pi.item_name_th AS parent_item_name_th, pi.item_name_en AS parent_item_name_en,
                   d.quantity_per, d.scrap_percent
            FROM mo_bom_detail d
            JOIN mo_bom_header h ON h.id = d.bom_header_id
            LEFT JOIN im_item ci ON ci.id = d.component_item_id
            LEFT JOIN im_item pi ON pi.id = h.parent_item_id
            WHERE 1=1`;
        const params = [];
        let pi2 = 1;
        if (component_item_id) { params.push(component_item_id); query += ` AND d.component_item_id = $${pi2++}`; }
        if (search) {
            params.push(`%${search.toUpperCase()}%`);
            query += ` AND (UPPER(COALESCE(ci.item_code,'')) LIKE $${pi2} OR UPPER(COALESCE(pi.item_code,'')) LIKE $${pi2})`;
            pi2++;
        }
        query += ` ORDER BY ci.item_code, pi.item_code`;
        const result = await client.query(query, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching BOM where-used report:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

module.exports = {
    ensureMoBomTable, fetchRows, fetchRow, addRow, updateRow, deleteRow, ISSUE_METHODS, COSTING_METHODS, COSTING_MODES,
    computeBomRolledUpCost, fetchCostRollupReport, fetchWhereUsedReport,
};
