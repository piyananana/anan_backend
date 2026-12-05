// utils/moIssueAlloc.js — จัดสรรสต็อกสำหรับเบิกวัตถุดิบเข้าผลิต ('90') (user 2026-12-04, MO ส่วนที่ 2)
//
// ยอดคงเหลือแยกตาม ตำแหน่ง + ล็อต (im_stock_balance) — เบิกบรรทัดเดียวอาจต้องตัดจากหลายล็อต/ตำแหน่ง
//   - stockSources: แหล่งที่เบิกได้ของสินค้าในคลัง (ล็อต/ตำแหน่ง/Serial) เรียงตามที่จะตัดก่อน
//   - allocateIssue: แบ่งจำนวนหน่วยหลักลงแหล่ง — ระบุแหล่ง (source) = ตัดจากแหล่งนั้นเท่านั้น, ไม่ระบุ = ตัดตามลำดับ
//     (ตำแหน่งของบรรทัดส่วนประกอบก่อน → ล็อตที่เข้าคลังก่อน) คืน parts + จำนวนที่ขาด
//   - buildIssueLines: บรรทัด IM '90' ของส่วนประกอบหนึ่งบรรทัด (ใช้ทั้งหน้าเบิกและเบิกอัตโนมัติตามสูตรตอนรับ)
'use strict';

const { resolveOrderLineUom } = require('./imLineUom');

const EPS = 0.000001;
const r6 = (n) => Math.round(n * 1e6) / 1e6;

/** key ของแหล่ง: "<location_id|0>|<lot_no>" หรือ "S|<serial_no>" */
const sourceKey = (s) => (s.serial_no ? `S|${s.serial_no}` : `${s.location_id || 0}|${s.lot_no || ''}`);

/**
 * แหล่งที่เบิกได้ของสินค้าในคลัง — [{key, location_id, location_code, lot_no, serial_no, qty, avg_unit_cost, first_date}]
 * preferLocationId = ตำแหน่งของบรรทัดส่วนประกอบ (ตัดก่อน)
 */
const stockSources = async (client, itemId, warehouseId, preferLocationId = null) => {
    await require('./imLot').ensureLotSchema(client);
    const item = (await client.query(`SELECT costing_method FROM im_item WHERE id = $1`, [itemId])).rows[0];
    let rows;
    if (item?.costing_method === 'SPECIFIC') {
        rows = (await client.query(`
            SELECT l.location_id, lc.location_code, l.lot_no, l.serial_no, l.remaining_qty AS qty, l.unit_cost AS avg_unit_cost,
                   l.layer_date::text AS first_date
              FROM im_stock_layer l LEFT JOIN im_location lc ON lc.id = l.location_id
             WHERE l.item_id = $1 AND l.warehouse_id = $2 AND l.remaining_qty > 0 AND l.serial_no IS NOT NULL
             ORDER BY (l.location_id IS NOT DISTINCT FROM $3::int) DESC, l.layer_date, l.id`, [itemId, warehouseId, preferLocationId])).rows;
    } else {
        rows = (await client.query(`
            SELECT b.location_id, lc.location_code, b.lot_no, NULL::text AS serial_no, b.qty_on_hand AS qty, b.avg_unit_cost,
                   (SELECT MIN(l.layer_date)::text FROM im_stock_layer l
                     WHERE l.item_id = b.item_id AND l.warehouse_id = b.warehouse_id AND l.remaining_qty > 0
                       AND COALESCE(l.location_id, 0) = COALESCE(b.location_id, 0) AND COALESCE(l.lot_no, '') = COALESCE(b.lot_no, '')) AS first_date
              FROM im_stock_balance b LEFT JOIN im_location lc ON lc.id = b.location_id
              LEFT JOIN im_lot lt ON lt.item_id = b.item_id AND lt.lot_no = b.lot_no
             WHERE b.item_id = $1 AND b.warehouse_id = $2 AND b.qty_on_hand > 0
               -- ล็อตกักกัน/ระงับ/หมดอายุ เบิกเข้าผลิตไม่ได้ (lot/serial ขั้นที่ 1) — ล็อตที่ใกล้หมดอายุตัดก่อน (FEFO)
               AND COALESCE(lt.status, 'NORMAL') = 'NORMAL' AND (lt.expiry_date IS NULL OR lt.expiry_date >= CURRENT_DATE)
             ORDER BY (b.location_id IS NOT DISTINCT FROM $3::int) DESC, lt.expiry_date NULLS LAST, first_date NULLS LAST, b.lot_no NULLS FIRST, b.location_id NULLS FIRST`,
        [itemId, warehouseId, preferLocationId])).rows;
    }
    return rows.map((r) => ({ ...r, qty: Number(r.qty), avg_unit_cost: Number(r.avg_unit_cost) || 0, key: sourceKey(r) }));
};

/**
 * แบ่ง baseQty ลงแหล่ง — source = key ของแหล่งที่เลือก (null/'' = อัตโนมัติ)
 * คืน { parts: [{location_id, lot_no, serial_no, base_qty, system_qty, unit_cost}], short }
 */
const allocateIssue = async (client, { itemId, warehouseId, baseQty, source = null, preferLocationId = null }) => {
    let sources = await stockSources(client, itemId, warehouseId, preferLocationId);
    if (source) sources = sources.filter((s) => s.key === source);
    const parts = [];
    let left = r6(Number(baseQty) || 0);
    for (const s of sources) {
        if (left <= EPS) break;
        const take = s.serial_no ? 1 : Math.min(left, s.qty);
        if (take <= EPS) continue;
        if (s.serial_no && left < 1 - EPS) break; // Serial ตัดทีละ 1 หน่วยเต็ม
        parts.push({ location_id: s.location_id, lot_no: s.lot_no, serial_no: s.serial_no, base_qty: r6(take), system_qty: s.qty, unit_cost: s.avg_unit_cost });
        left = r6(left - take);
    }
    return { parts, short: left > EPS ? left : 0 };
};

/**
 * บรรทัด IM '90' ของส่วนประกอบ MO หนึ่งบรรทัด
 * comp = แถว mo_component_detail, qty = จำนวนตามหน่วยของบรรทัดส่วนประกอบ
 * แหล่งเดียว = บรรทัดเดียวตามหน่วยของส่วนประกอบ, หลายแหล่ง = แยกบรรทัดเป็นหน่วยหลัก
 * สต็อกไม่พอ → throw (code SHORT)
 */
const buildIssueLines = async (client, { warehouseId, comp, qty, source = null, overReason = null, description = null }) => {
    const u = await resolveOrderLineUom(client, comp.component_item_id, comp.uom_id, Number(qty) || 0, 'PRODUCTION');
    const baseQty = r6(u.base_qty);
    if (baseQty <= EPS) return [];
    const { parts, short } = await allocateIssue(client, {
        itemId: comp.component_item_id, warehouseId, baseQty, source, preferLocationId: comp.location_id || null,
    });
    if (short > EPS) {
        const e = new Error(`วัตถุดิบ ${comp.item_code} ในคลังไม่พอ (ขาด ${r6(short)} หน่วยหลัก)`);
        e.code = 'SHORT'; e.status = 400; e.item_code = comp.item_code; e.short_base_qty = short;
        throw e;
    }
    const base = {
        item_id: comp.component_item_id, item_code: comp.item_code, item_name: comp.item_name,
        ref_mo_component_detail_id: comp.id, mo_over_reason: overReason || null, description: description || null,
    };
    if (parts.length === 1 && !parts[0].serial_no) {
        const p = parts[0];
        return [{ ...base, location_id: p.location_id, lot_no: p.lot_no, uom_id: u.uom_id, uom_qty: u.qty,
            system_qty: p.system_qty, counted_qty: r6(p.system_qty - p.base_qty) }];
    }
    const baseUomId = (await client.query(`SELECT base_uom_id FROM im_item WHERE id = $1`, [comp.component_item_id])).rows[0]?.base_uom_id || null;
    return parts.map((p) => (p.serial_no
        ? { ...base, location_id: p.location_id, lot_no: p.lot_no, serial_no: p.serial_no, uom_id: baseUomId, system_qty: 1, counted_qty: 0 }
        : { ...base, location_id: p.location_id, lot_no: p.lot_no, uom_id: baseUomId, system_qty: p.system_qty, counted_qty: r6(p.system_qty - p.base_qty) }));
};

module.exports = { stockSources, allocateIssue, buildIssueLines, sourceKey };
