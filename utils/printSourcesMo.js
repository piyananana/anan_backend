// แหล่งข้อมูลพิมพ์ของเอกสาร MO (2026-12-28)
//   MO_WORK_ORDER  ใบสั่งผลิต  MO 10 — key "MO:id" (ตาราง mo_header) ฟอร์มอยู่ในโมดูล MO ใช้ภายใน (หน้างาน / คลัง)
//                  ปล่อยงานแล้วขึ้นไป (Released / InProgress / Completed / Closed) ร่าง/รออนุมัติพิมพ์ลายน้ำ "ร่าง" ไม่นับครั้ง
//                  ตารางรายการ = วัตถุดิบที่ต้องเบิก (แผน / เบิกแล้ว / คงเหลือ) — user 2026-12-28
//                  สินค้าที่ผลิตอยู่หัวเอกสาร (ผลผลิตหลัก) ผลผลิตทั้งหมดและขั้นตอนการผลิตเป็นข้อความหลายบรรทัด
// รายการเอกสาร: ยอดเงิน = มูลค่างานระหว่างผลิต (WIP สกุลเงินหลัก)
// helper ร่วมส่งมาจาก utils/printDataSources.js (หลีกเลี่ยง require วนกัน)

module.exports = (h) => {
  const {
    f, COMPANY_FIELDS, PRINT_FIELDS, ymdSql, num, s,
    loadBranches, companyTaxFields, userDisplayName, docCond, limitSql, withCurrency, loadApprovers, approverFields,
  } = h;

  const PRINT_STATUSES = ['Released', 'InProgress', 'Completed', 'Closed'];
  const DRAFT_STATUSES = ['Draft', 'Submitted'];
  const STATUS_TH = { Draft: 'ร่าง', Submitted: 'รออนุมัติ', Released: 'ปล่อยงานแล้ว', InProgress: 'กำลังผลิต', Completed: 'ผลิตเสร็จ', Closed: 'ปิดแล้ว' };
  const STATUS_EN = { Draft: 'Draft', Submitted: 'Pending approval', Released: 'Released', InProgress: 'In progress', Completed: 'Completed', Closed: 'Closed' };
  const ISSUE_TH = { EXPLICIT: 'เบิกตามใบเบิก', BACKFLUSH: 'ตัดอัตโนมัติเมื่อรับผลผลิต (Backflush)' };
  const ISSUE_EN = { EXPLICIT: 'Manual issue', BACKFLUSH: 'Backflush on receipt' };
  const r4 = (n) => Math.round(num(n) * 10000) / 10000;
  const qtyText = (q) => Number(q).toLocaleString('en-US', { maximumFractionDigits: 4 });
  const hrs = (n) => Number(num(n)).toLocaleString('en-US', { maximumFractionDigits: 2 });

  const MO_WORK_ORDER = {
    key: 'MO_WORK_ORDER',
    name_th: 'ใบสั่งผลิต',
    name_en: 'Production Order',
    party: 'warehouse',
    menu: 'MoPrintWorkOrderScreen',
    allowDraft: true,
    docTypes: [{ module: 'MO', sys_module: '61', sys_doc_types: ['10'] }],
    fields: [
      ...COMPANY_FIELDS,
      f('doc_no', 'เลขที่ใบสั่งผลิต', 'Production order no.', 'document'),
      f('doc_date', 'วันที่ใบสั่งผลิต', 'Production order date', 'document', 'date'),
      f('due_date', 'กำหนดเสร็จ', 'Due date', 'document', 'date'),
      f('doc_type_code', 'รหัสประเภทเอกสาร', 'Doc type code', 'document'),
      f('doc_type_name', 'ชื่อประเภทเอกสาร', 'Doc type name', 'document'),
      f('doc_type_name_en', 'ชื่อประเภทเอกสาร (อังกฤษ)', 'Doc type name (EN)', 'document'),
      f('status_label', 'สถานะเอกสาร', 'Document status', 'document'),
      f('status_label_en', 'สถานะเอกสาร (อังกฤษ)', 'Document status (EN)', 'document'),
      f('description', 'หมายเหตุ (คำอธิบายเอกสาร)', 'Remark (document description)', 'document'),
      f('warehouse_code', 'รหัสคลังผลิต', 'Production warehouse code', 'document'),
      f('warehouse_name', 'คลังผลิต', 'Production warehouse', 'document'),
      f('warehouse_name_en', 'คลังผลิต (อังกฤษ)', 'Production warehouse (EN)', 'document'),
      f('product_code', 'รหัสสินค้าที่ผลิต (ผลผลิตหลัก)', 'Product code (primary output)', 'document'),
      f('product_name', 'สินค้าที่ผลิต', 'Product', 'document'),
      f('product_name_en', 'สินค้าที่ผลิต (อังกฤษ)', 'Product (EN)', 'document'),
      f('order_qty', 'จำนวนสั่งผลิต', 'Order quantity', 'document', 'qty'),
      f('order_unit', 'หน่วยที่ผลิต', 'Output unit', 'document'),
      f('order_unit_en', 'หน่วยที่ผลิต (อังกฤษ)', 'Output unit (EN)', 'document'),
      f('order_qty_unit', 'จำนวนสั่งผลิต + หน่วย', 'Order quantity + unit', 'document'),
      f('order_qty_unit_en', 'จำนวนสั่งผลิต + หน่วย (อังกฤษ)', 'Order quantity + unit (EN)', 'document'),
      f('received_qty', 'รับผลผลิตหลักแล้ว', 'Primary output received', 'document', 'qty'),
      f('bom_version', 'สูตรการผลิต (BOM) เวอร์ชัน', 'BOM version', 'document'),
      f('issue_method_label', 'วิธีเบิกวัตถุดิบ', 'Material issue method', 'document'),
      f('issue_method_label_en', 'วิธีเบิกวัตถุดิบ (อังกฤษ)', 'Material issue method (EN)', 'document'),
      f('outputs_text', 'ผลผลิตทั้งหมด (หลายบรรทัด)', 'All outputs (multi-line)', 'document'),
      f('outputs_text_en', 'ผลผลิตทั้งหมด (อังกฤษ)', 'All outputs (EN)', 'document'),
      f('operations_text', 'ขั้นตอนการผลิต (หลายบรรทัด)', 'Operations (multi-line)', 'document'),
      f('operations_text_en', 'ขั้นตอนการผลิต (อังกฤษ)', 'Operations (EN)', 'document'),
      f('parent_mo_doc_no', 'ใบสั่งผลิตแม่ (งานย่อย)', 'Parent production order', 'document'),
      f('prepared_by', 'ผู้จัดทำ (ผู้บันทึกเอกสาร)', 'Prepared by (document creator)', 'document'),
      f('released_by', 'ผู้ปล่อยงาน', 'Released by', 'document'),
      f('released_date', 'วันที่ปล่อยงาน', 'Release date', 'document', 'date'),
      f('approver_code', 'รหัสผู้อนุมัติ', 'Approver code', 'document'),
      f('approver_name', 'ชื่อผู้อนุมัติ', 'Approver name', 'document'),
      f('approve_date', 'วันที่อนุมัติ', 'Approval date', 'document', 'date'),
      f('line_count', 'จำนวนรายการวัตถุดิบ', 'Material line count', 'total', 'number'),
      f('total_planned_hours', 'ชั่วโมงแรงงานตามแผนรวม', 'Total planned labor hours', 'total', 'number'),
      ...PRINT_FIELDS,
      f('draft_label', 'ร่าง (ว่างเมื่อปล่อยงานแล้ว)', 'Draft label (blank when released)', 'print'),
      // รายการ = วัตถุดิบ
      f('line_no', 'ลำดับ', 'No.', 'line', 'number', 'L'),
      f('item_code', 'รหัสวัตถุดิบ', 'Material code', 'line', 'text', 'L'),
      f('item_name', 'ชื่อวัตถุดิบ', 'Material name', 'line', 'text', 'L'),
      f('item_name_en', 'ชื่อวัตถุดิบ (อังกฤษ)', 'Material name (EN)', 'line', 'text', 'L'),
      f('item_desc', 'รหัส + ชื่อวัตถุดิบ', 'Material code + name', 'line', 'text', 'L'),
      f('unit', 'หน่วย', 'Unit', 'line', 'text', 'L'),
      f('unit_en', 'หน่วย (อังกฤษ)', 'Unit (EN)', 'line', 'text', 'L'),
      f('planned_qty', 'จำนวนตามแผน', 'Planned qty', 'line', 'qty', 'L'),
      f('planned_qty_unit', 'จำนวนตามแผน + หน่วย', 'Planned qty + unit', 'line', 'text', 'L'),
      f('issued_qty', 'เบิกแล้ว', 'Issued qty', 'line', 'qty', 'L'),
      f('remaining_qty', 'ค้างเบิก', 'Remaining to issue', 'line', 'qty', 'L'),
      f('location_code', 'รหัสตำแหน่งเก็บ', 'Location code', 'line', 'text', 'L'),
      f('location_name', 'ตำแหน่งเก็บ', 'Location', 'line', 'text', 'L'),
      f('remark', 'หมายเหตุรายการ', 'Line remark', 'line', 'text', 'L'),
    ],

    listDocs: async (db, opts) => {
      const st = [...PRINT_STATUSES, ...(opts.includeDraft ? DRAFT_STATUSES : [])];
      const p = [opts.docIds, st];
      const rows = (await db.query(`
          SELECT 'MO:' || t.id AS key, 'MO' AS module, t.id, d.doc_code, d.sys_doc_type, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status,
                 w.warehouse_code AS customer_code, w.warehouse_name_th AS customer_name,
                 COALESCE(NULLIF(w.warehouse_name_en, ''), w.warehouse_name_th) AS customer_name_en,
                 COALESCE(t.wip_balance_lc, 0)::float AS total_amount, NULL AS currency_code
            FROM mo_header t JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
           WHERE t.doc_id = ANY($1::int[]) AND t.status = ANY($2::text[]) ${docCond(p, 't', 'MO', opts)}
           ORDER BY t.doc_date, t.doc_no${limitSql(opts.keys, opts.limit)}`, p)).rows;
      return (await withCurrency(db, rows)).map(r => ({ ...r, is_draft: DRAFT_STATUSES.includes(r.status) }));
    },

    loadDocs: async (db, keys) => {
      const ids = keys.filter(k => k.startsWith('MO:')).map(k => Number(k.split(':')[1])).filter(Boolean);
      const out = new Map();
      if (!ids.length) return out;
      const heads = (await db.query(`
          SELECT t.id, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, ${ymdSql('t.due_date')} AS due_date, t.status, t.description,
                 t.branch_id, t.created_by, t.released_by, ${ymdSql('t.released_at')} AS released_date, t.issue_method,
                 COALESCE(t.order_qty, 0)::float AS order_qty,
                 w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                 u.uom_code, u.uom_name_th, u.uom_name_en, b.bom_version, pm.doc_no AS parent_mo_doc_no,
                 d.doc_code, d.doc_name_thai, d.doc_name_eng
            FROM mo_header t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
            LEFT JOIN im_uom u ON u.id = t.uom_id
            LEFT JOIN mo_bom_header b ON b.id = t.bom_header_id
            LEFT JOIN mo_header pm ON pm.id = t.parent_mo_id
           WHERE t.id = ANY($1::int[])`, [ids])).rows;
      const comps = (await db.query(`
          SELECT c.header_id, c.line_no, COALESCE(NULLIF(c.item_code, ''), it.item_code) AS item_code,
                 COALESCE(NULLIF(c.item_name, ''), it.item_name_th) AS item_name, it.item_name_en,
                 COALESCE(c.planned_qty, 0)::float AS planned_qty, COALESCE(c.issued_qty, 0)::float AS issued_qty, c.remark,
                 u.uom_code, u.uom_name_th, u.uom_name_en, loc.location_code, loc.location_name
            FROM mo_component_detail c
            LEFT JOIN im_item it ON it.id = c.component_item_id
            LEFT JOIN im_uom u ON u.id = c.uom_id
            LEFT JOIN im_location loc ON loc.id = c.location_id
           WHERE c.header_id = ANY($1::int[]) ORDER BY c.header_id, c.line_no, c.id`, [ids])).rows;
      const outs = (await db.query(`
          SELECT o.header_id, COALESCE(NULLIF(o.item_code, ''), it.item_code) AS item_code,
                 COALESCE(NULLIF(o.item_name, ''), it.item_name_th) AS item_name, it.item_name_en,
                 COALESCE(o.planned_qty, 0)::float AS planned_qty, COALESCE(o.received_qty, 0)::float AS received_qty,
                 COALESCE(o.is_primary_output, FALSE) AS is_primary, u.uom_code, u.uom_name_th, u.uom_name_en
            FROM mo_output_detail o
            LEFT JOIN im_item it ON it.id = o.output_item_id
            LEFT JOIN im_uom u ON u.id = o.uom_id
           WHERE o.header_id = ANY($1::int[]) ORDER BY o.header_id, o.is_primary_output DESC NULLS LAST, o.line_no, o.id`, [ids])).rows;
      const ops = (await db.query(`
          SELECT o.header_id, o.line_no, o.operation_name, COALESCE(o.planned_labor_hours, 0)::float AS labor,
                 COALESCE(o.planned_machine_hours, 0)::float AS machine,
                 wc.work_center_code, wc.work_center_name_th, wc.work_center_name_en
            FROM mo_operation_detail o LEFT JOIN mo_work_center wc ON wc.id = o.work_center_id
           WHERE o.header_id = ANY($1::int[]) ORDER BY o.header_id, o.line_no, o.id`, [ids])).rows;
      const branches = await loadBranches(db, heads.map(x => x.branch_id));
      const taxId = s((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);
      const approvers = await loadApprovers(db, 'MO', heads.map(x => x.id));
      const names = [...new Set(heads.flatMap(x => [s(x.created_by), s(x.released_by)]).filter(Boolean))];
      const users = new Map(names.length ? (await db.query(`SELECT user_name, first_name, last_name FROM sa_user WHERE user_name = ANY($1::text[])`, [names]))
        .rows.map(u => [u.user_name, userDisplayName(u)]) : []);
      const unitTh = (r) => s(r.uom_name_th) || s(r.uom_code);
      const unitEn = (r) => s(r.uom_name_en) || unitTh(r);

      for (const x of heads) {
        const ls = comps.filter(c => c.header_id === x.id).map((c, i) => {
          const name = s(c.item_name), code = s(c.item_code);
          return {
            line_no: i + 1, item_code: code, item_name: name, item_name_en: s(c.item_name_en) || name,
            item_desc: [code, name].filter(Boolean).join(' '),
            unit: unitTh(c), unit_en: unitEn(c),
            planned_qty: r4(c.planned_qty), planned_qty_unit: `${qtyText(r4(c.planned_qty))} ${unitTh(c)}`.trim(),
            issued_qty: r4(c.issued_qty), remaining_qty: Math.max(r4(c.planned_qty - c.issued_qty), 0),
            location_code: s(c.location_code), location_name: s(c.location_name) || s(c.location_code), remark: s(c.remark),
          };
        });
        const os = outs.filter(o => o.header_id === x.id);
        const prim = os.find(o => o.is_primary) || os[0] || null;
        const outLine = (o, en) => `${s(o.item_code)} ${en ? (s(o.item_name_en) || s(o.item_name)) : s(o.item_name)} `
          + `${qtyText(r4(o.planned_qty))} ${en ? unitEn(o) : unitTh(o)}${o.is_primary ? (en ? ' (primary)' : ' (หลัก)') : ''}`;
        const opsOf = ops.filter(o => o.header_id === x.id);
        const opLine = (o, i, en) => {
          const wc = en ? (s(o.work_center_name_en) || s(o.work_center_name_th)) : s(o.work_center_name_th);
          const t = [o.labor ? `${en ? 'labor' : 'แรงงาน'} ${hrs(o.labor)} ${en ? 'h' : 'ชม.'}` : '',
            o.machine ? `${en ? 'machine' : 'เครื่องจักร'} ${hrs(o.machine)} ${en ? 'h' : 'ชม.'}` : ''].filter(Boolean).join(', ');
          return `${i + 1}. ${s(o.operation_name)}${wc ? ` - ${wc}` : ''}${t ? ` (${t})` : ''}`;
        };
        const unitMain = s(x.uom_name_th) || s(x.uom_code) || (prim ? unitTh(prim) : '');
        const unitMainEn = s(x.uom_name_en) || unitMain;
        const br = branches.get(x.branch_id) || branches.get(0);
        out.set(`MO:${x.id}`, {
          header: {
            ...br, ...companyTaxFields(taxId, br),
            doc_no: s(x.doc_no), doc_date: x.doc_date, due_date: x.due_date || '',
            doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
            status_label: STATUS_TH[x.status] || s(x.status), status_label_en: STATUS_EN[x.status] || s(x.status),
            description: s(x.description),
            warehouse_code: s(x.warehouse_code), warehouse_name: s(x.warehouse_name_th), warehouse_name_en: s(x.warehouse_name_en) || s(x.warehouse_name_th),
            product_code: prim ? s(prim.item_code) : '', product_name: prim ? s(prim.item_name) : '',
            product_name_en: prim ? (s(prim.item_name_en) || s(prim.item_name)) : '',
            order_qty: r4(x.order_qty), order_unit: unitMain, order_unit_en: unitMainEn,
            order_qty_unit: `${qtyText(r4(x.order_qty))} ${unitMain}`.trim(), order_qty_unit_en: `${qtyText(r4(x.order_qty))} ${unitMainEn}`.trim(),
            received_qty: prim ? r4(prim.received_qty) : 0,
            bom_version: s(x.bom_version),
            issue_method_label: ISSUE_TH[x.issue_method] || s(x.issue_method), issue_method_label_en: ISSUE_EN[x.issue_method] || s(x.issue_method),
            outputs_text: os.map(o => outLine(o, false)).join('\n'), outputs_text_en: os.map(o => outLine(o, true)).join('\n'),
            operations_text: opsOf.map((o, i) => opLine(o, i, false)).join('\n'), operations_text_en: opsOf.map((o, i) => opLine(o, i, true)).join('\n'),
            parent_mo_doc_no: s(x.parent_mo_doc_no),
            prepared_by: users.get(s(x.created_by)) || s(x.created_by),
            released_by: users.get(s(x.released_by)) || s(x.released_by), released_date: x.released_date || '',
            ...approverFields(approvers.get(x.id) || null, ''),
            draft_label: DRAFT_STATUSES.includes(x.status) ? 'ร่าง' : '',
            line_count: ls.length,
            total_planned_hours: Math.round(opsOf.reduce((t, o) => t + o.labor, 0) * 100) / 100,
          },
          lines: ls,
        });
      }
      return out;
    },
  };

  return { MO_WORK_ORDER };
};
