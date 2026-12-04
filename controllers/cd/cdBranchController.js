// controllers/cd/cdBranchController.js
// อย่าลืม แก้ไข module.exports ในไฟล์นี้เพื่อให้สามารถเข้าถึงฟังก์ชันได้

const xlsx = require('xlsx'); // Import xlsx
const { ensureVtSchema } = require('../../utils/vtSchema');

// GET all rows with lock info
const fetchRows = async (req, res) => {
    try {
        const result = await req.dbPool.query('SELECT * FROM cd_branch WHERE is_active = TRUE ORDER BY branch_code ASC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching all branch:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// สถานประกอบการตาม ภ.พ.20 (user 2026-12-04, project_vt_redesign) — tax_branch_no 5 หลัก (00000 = สำนักงานใหญ่) หรือ
// vat_branch_id = รายงานภาษีของสาขานี้ไปรวมที่สาขาอื่น (สาขาที่ไม่ได้จดเป็นสถานประกอบการ เช่น คลัง) — ใช้อย่างใดอย่างหนึ่ง
const checkTaxBranch = async (req, id) => {
    const c = await req.dbPool.connect();
    try { await ensureVtSchema(c); } finally { c.release(); }
    const no = String(req.body.tax_branch_no ?? '').trim();
    const taxNo = no === '' ? null : no.padStart(5, '0');
    if (taxNo && !/^[0-9]{5}$/.test(taxNo)) throw Object.assign(new Error('เลขที่สาขาตาม ภ.พ.20 ต้องเป็นตัวเลข 5 หลัก'), { status: 400 });
    let under = taxNo ? null : (Number(req.body.vat_branch_id) || null);
    if (id && under === Number(id)) under = null;
    if (under) {
        const t = (await req.dbPool.query(`SELECT tax_branch_no FROM cd_branch WHERE id = $1`, [under])).rows[0];
        if (!t || !t.tax_branch_no) throw Object.assign(new Error('สาขาที่ให้ภาษีไปรวมต้องมีเลขที่สาขาตาม ภ.พ.20'), { status: 400 });
    }
    if (taxNo) {
        const dup = (await req.dbPool.query(`SELECT branch_code FROM cd_branch WHERE tax_branch_no = $1 AND id <> $2`, [taxNo, Number(id) || 0])).rows[0];
        if (dup) throw Object.assign(new Error(`เลขที่สาขา ${taxNo} ใช้กับสาขา ${dup.branch_code} แล้ว`), { status: 400 });
    }
    return { taxNo, under };
};
const hasTaxFields = (req) => req.body.tax_branch_no !== undefined || req.body.vat_branch_id !== undefined;
const saveTaxBranch = async (req, row, checked) => {
    if (!checked) return row;
    return (await req.dbPool.query(`UPDATE cd_branch SET tax_branch_no = $1, vat_branch_id = $2 WHERE id = $3 RETURNING *`,
        [checked.taxNo, checked.under, row.id])).rows[0];
};

// POST new row
const addRow = async (req, res) => {
    const { branch_code, branch_name_thai, branch_name_eng, is_active, address_no, address_building_village,
        address_soi, address_road, address_sub_district, address_district, address_province, address_country, 
        address_zip_code, phone_number, fax_number, primary_contact_person
     } = req.body;
    const userId = req.headers.userid;
    try {
        const checked = hasTaxFields(req) ? await checkTaxBranch(req, null) : null;
        const result = await req.dbPool.query(
            `INSERT INTO cd_branch (branch_code, branch_name_thai, branch_name_eng, is_active, address_no, address_building_village, 
                address_soi, address_road, address_sub_district, address_district, address_province, address_country, 
                address_zip_code, phone_number, fax_number, primary_contact_person, created_at, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, CURRENT_TIMESTAMP, $17) RETURNING *`,
            [branch_code, branch_name_thai, branch_name_eng, is_active, address_no, address_building_village, 
                address_soi, address_road, address_sub_district, address_district, address_province, address_country, 
                address_zip_code, phone_number, fax_number, primary_contact_person, userId]
        );
        const newRow = result.rows[0];

        res.status(201).json(await saveTaxBranch(req, newRow, checked));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ message: err.message, error: err.message });
        console.error('Error creating:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// PUT update row
const updateRow = async (req, res) => {
    const { id } = req.params;
    const { branch_code, branch_name_thai, branch_name_eng, is_active, address_no, address_building_village, 
        address_soi, address_road, address_sub_district, address_district, address_province, address_country, 
        address_zip_code, phone_number, fax_number, primary_contact_person
    } = req.body;
    const userId = req.headers.userid;

    try {

        const checked = hasTaxFields(req) ? await checkTaxBranch(req, id) : null;
        const result = await req.dbPool.query(
            `UPDATE cd_branch SET
                branch_code = $1,
                branch_name_thai = $2,
                branch_name_eng = $3,
                is_active = $4,
                address_no = $5,
                address_building_village = $6,
                address_soi = $7,
                address_road = $8,
                address_sub_district = $9,
                address_district = $10,
                address_province = $11,
                address_country = $12,
                address_zip_code = $13,
                phone_number = $14,
                fax_number = $15,
                primary_contact_person = $16,
                updated_at = CURRENT_TIMESTAMP,
                updated_by = $17
             WHERE id = $18 RETURNING *`,
            [branch_code, branch_name_thai, branch_name_eng, is_active, address_no, address_building_village, 
                address_soi, address_road, address_sub_district, address_district, address_province, address_country, 
                address_zip_code, phone_number, fax_number, primary_contact_person, userId, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Not found.' });
        }

        res.json(await saveTaxBranch(req, result.rows[0], checked));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ message: err.message, error: err.message });
        console.error('Error updating:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// DELETE row
const deleteRow = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect(); // ใช้ transaction เพื่อความปลอดภัย
    try {
        // บอกเหตุผลเมื่อมีข้อมูลอื่นใช้สาขานี้ (user 2026-11-29)
        const block = await require('./cdMasterToolsController').branchDeleteBlock(client, id);
        if (block) return res.status(409).json({ message: block, error: block });
        await client.query('BEGIN');
        const result = await client.query('DELETE FROM cd_branch WHERE id = $1 RETURNING *', [id]);

        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Not found.' });
        }

        await client.query('COMMIT');
        res.status(204).send(); // No Content
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error deleting:', err);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
};

// DELETE all rows
const deleteRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await client.query('DELETE FROM cd_branch');
        await client.query('COMMIT');
        res.status(204).send();
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error deleting all:', err);
        res.status(500).json({ error: 'Internal server error' });
    } finally {
        client.release();
    }
};

// GET export to Excel
const exportDataExcel = async (req, res) => {
    try {
        // ดึงข้อมูลทั้งหมด
        const result = await req.dbPool.query('SELECT * FROM cd_branch ORDER BY branch_code ASC');

        const dataRows = result.rows;

        const dataForExcel = dataRows.map(row => {
            return {
                id: row.id,
                branchCode: row.branch_code,
                branchNameThai: row.branch_name_thai,
                branchNameEng: row.branch_name_eng,
                isActive: row.is_active,
                addressNo: row.address_no,
                addressBuildingVillage: row.address_building_village,
                addressSoi: row.address_soi,
                addressRoad: row.address_road,
                addressSubDistrict: row.address_sub_district,
                addressDistrict: row.address_district,
                addressProvince: row.address_province,
                addressCountry: row.address_country,
                addressZipCode: row.address_zip_code,
                phoneNumber: row.phone_number,
                faxNumber: row.fax_number,
                primaryContactPerson: row.primary_contact_person,
            };
        });

        const worksheet = xlsx.utils.json_to_sheet(dataForExcel);
        const workbook = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(workbook, worksheet, 'branch');

        // สร้าง Buffer จากไฟล์ Excel
        const excelBuffer = xlsx.write(workbook, { bookType: 'xlsx', type: 'buffer' });

        // ตั้งค่า Response Headers
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=branch_export.xlsx');
        res.send(excelBuffer);

    } catch (err) {
        console.error('Error exporting:', err);
        res.status(500).json({ error: 'Failed to export.', details: err.message });
    }
};

module.exports = {
    fetchRows,
    addRow,
    updateRow,
    deleteRow,
    deleteRows,
    exportDataExcel,
};