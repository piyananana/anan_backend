// controllers/po/poReplenishmentController.js — ใบแนะนำสั่งซื้อเพื่อเติมสต็อก (Purchase Replenishment Suggestion)
// อ่านอย่างเดียว ไม่เขียนอะไรเลย — คำนวณต่อ (สินค้า, คลัง) เสมอ ไม่รวมยอดข้ามคลัง (นโยบายจุดสั่งซื้อเป็นเรื่องต่อคลัง)
//
// ปรับใหม่ 2026-12-04 (project_po_redesign, คำตอบผู้ใช้ข้อ 1-5):
//   - คงเหลือ ณ วันที่ที่เลือก (utils/imReportFilter IM_STOCK_MOVES) ไม่ใช่ยอดปัจจุบัน
//   - กำลังเข้า = ใบสั่งซื้อที่อนุมัติแล้ว ลงวันที่ไม่เกินวันที่เลือก หักที่รับแล้วถึงวันที่เลือก
//   - สั่งแล้วยังไม่ยืนยัน (หักออกจากจำนวนแนะนำ เลือกปิดทีละประเภทได้ deduct=po_draft,pr_open):
//       po_draft = ใบสั่งซื้อร่าง/รออนุมัติ · pr_open = ใบขอซื้ออนุมัติแล้วที่ยังไม่ออกใบสั่งซื้อครบ (ส่วนที่เหลือ)
//   - ความต้องการ (demand=sales,returns,issue,mo): ขาย 30-33 − รับคืนจากลูกค้า 35 + เบิกใช้ 60 + เบิกผลิต 90
//     จากเอกสารที่มีผล (รวมรายการกลับของการยกเลิก) ในช่วงย้อนหลัง
//   - หมวดสินค้ารวมหมวดย่อย + ช่วงรหัสสินค้า (imItemFilters)
//   - ปัดจำนวนแนะนำขึ้นเป็นหน่วยซื้อเริ่มต้นของสินค้า (im_uom_conversion.is_purchase_default) ตามทศนิยมของหน่วย
//   - ผู้ขาย/ราคาล่าสุดจากใบสั่งซื้อที่อนุมัติแล้วเท่านั้น พร้อมสกุลเงิน ราคาแปลงเป็นต่อหน่วยซื้อ
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensurePoPriceColumns, netUnitPriceSql } = require('../../utils/vatCalc');
const { imItemFilters, IM_STOCK_MOVES, ensureOpeningTables, strs } = require('../../utils/imReportFilter');
const { IM_EFFECTIVE_TX } = require('../im/imEffectiveTxSql');

const DEMAND = { sales: ['30', '31', '32', '33'], returns: ['35'], issue: ['60'], mo: ['90'] };

// จำนวนที่รับแล้วของบรรทัดใบสั่งซื้อเป็นหน่วยหลัก ถึงวันที่ (ใบรับ Posted/Received — บรรทัด IM เก็บหน่วยหลัก)
const receivedBaseAsOfSql = (pod, dateParam) => `COALESCE((
    SELECT SUM(ABS(imd.qty)) FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
     WHERE imd.ref_po_detail_id = ${pod}.id AND imt.status IN ('Posted', 'Received') AND imt.doc_date <= ${dateParam}::date
), 0)`;

const ceilTo = (n, dp) => {
    const p = 10 ** Math.min(Math.max(Number(dp) || 0, 0), 6);
    return Math.ceil(n * p - 1e-9) / p;
};

const fetchSuggestions = async (req, res) => {
    const q = req.query;
    const warehouseIds = String(q.warehouse_ids || '').split(',').map(s => parseInt(s, 10)).filter(n => !isNaN(n));
    if (warehouseIds.length === 0) return res.status(400).json({ message: 'กรุณาระบุคลังสินค้าอย่างน้อย 1 คลัง' });

    const asOf = q.as_of || today();
    const lookbackDays = Math.max(parseInt(q.lookback_days, 10) || 90, 1);
    const coverageDays = Math.max(parseInt(q.coverage_days, 10) || 30, 1);
    const demandSrc = q.demand === undefined ? Object.keys(DEMAND) : strs(q.demand).filter(k => DEMAND[k]);
    const demandTypes = demandSrc.flatMap(k => DEMAND[k]);
    const deduct = q.deduct === undefined ? ['po_draft', 'pr_open'] : strs(q.deduct);
    const vendorFilter = String(q.vendor_ids || '').split(',').map(s => parseInt(s, 10)).filter(n => !isNaN(n));

    await ensurePoPriceColumns(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await ensureOpeningTables(client);
        const params = [warehouseIds, asOf, lookbackDays, demandTypes.length ? demandTypes : ['__none__']];
        const itemWhere = imItemFilters(q, params, 'i');

        const result = await client.query(`
            WITH sel_warehouses AS (SELECT unnest($1::int[]) AS warehouse_id),
            items AS (
                SELECT i.id AS item_id, i.reorder_point AS item_reorder_point, i.max_stock_qty AS item_max_stock_qty
                  FROM im_item i
                 WHERE i.is_active = true AND i.is_purchase_item = true ${itemWhere.length ? 'AND ' + itemWhere.join(' AND ') : ''}
            ),
            -- นโยบายต่อ (สินค้า, คลัง): ค่าของคลัง (im_item_warehouse) ก่อน ไม่มีใช้ค่าของสินค้า
            item_wh AS (
                SELECT it.item_id, sw.warehouse_id,
                       COALESCE(iw.reorder_point, it.item_reorder_point) AS reorder_point,
                       COALESCE(iw.max_stock_qty, it.item_max_stock_qty) AS max_stock_qty
                  FROM items it CROSS JOIN sel_warehouses sw
                  LEFT JOIN im_item_warehouse iw ON iw.item_id = it.item_id AND iw.warehouse_id = sw.warehouse_id
            ),
            on_hand AS (
                SELECT m.item_id, m.warehouse_id, SUM(m.qty) AS qty
                  FROM ${IM_STOCK_MOVES('$2')} m
                 WHERE m.warehouse_id = ANY($1::int[]) AND m.item_id IN (SELECT item_id FROM items)
                 GROUP BY m.item_id, m.warehouse_id
            ),
            incoming AS (
                SELECT pod.item_id, po.warehouse_id,
                       SUM(GREATEST(pod.qty_ordered * pod.conversion_factor - ${receivedBaseAsOfSql('pod', '$2')}, 0)) AS qty
                  FROM po_transaction_detail pod JOIN po_transaction po ON po.id = pod.header_id
                 WHERE po.status IN ('Approved', 'PartiallyReceived')
                   AND po.warehouse_id = ANY($1::int[]) AND po.doc_date <= $2::date
                 GROUP BY pod.item_id, po.warehouse_id
            ),
            po_draft AS (
                SELECT pod.item_id, po.warehouse_id, SUM(pod.qty_ordered * pod.conversion_factor) AS qty,
                       string_agg(DISTINCT po.doc_no, ', ') AS docs
                  FROM po_transaction_detail pod JOIN po_transaction po ON po.id = pod.header_id
                 WHERE po.status IN ('Draft', 'Submitted') AND po.warehouse_id = ANY($1::int[]) AND po.doc_date <= $2::date
                 GROUP BY pod.item_id, po.warehouse_id
            ),
            pr_open AS (
                SELECT x.item_id, x.warehouse_id, SUM(x.rem) AS qty, string_agg(DISTINCT x.doc_no, ', ') AS docs
                  FROM (
                    SELECT prd.item_id, pr.warehouse_id, pr.doc_no,
                           prd.qty_requested * COALESCE(prd.conversion_factor, 1) - COALESCE((
                               SELECT SUM(pod.qty_ordered * pod.conversion_factor)
                                 FROM po_transaction_detail pod JOIN po_transaction po ON po.id = pod.header_id
                                WHERE pod.ref_pr_detail_id = prd.id AND po.status NOT IN ('Void', 'Deleted')), 0) AS rem
                      FROM pr_transaction_detail prd JOIN pr_transaction pr ON pr.id = prd.header_id
                     WHERE pr.status IN ('Approved', 'PartiallyConverted')
                       AND pr.warehouse_id = ANY($1::int[]) AND pr.doc_date <= $2::date
                  ) x
                 WHERE x.rem > 0.0000001
                 GROUP BY x.item_id, x.warehouse_id
            ),
            -- ความต้องการ: จำนวนออก (ติดลบในบรรทัด) เป็นบวก, รับคืนจากลูกค้า (บวก) หักออก
            demand AS (
                SELECT dt.item_id, t.warehouse_id,
                       SUM(CASE WHEN d.sys_doc_type IN ('30','31','32','33') THEN -dt.qty * t.sign ELSE 0 END) AS sold,
                       SUM(CASE WHEN d.sys_doc_type = '35' THEN dt.qty * t.sign ELSE 0 END) AS returned,
                       SUM(CASE WHEN d.sys_doc_type = '60' THEN -dt.qty * t.sign ELSE 0 END) AS issued,
                       SUM(CASE WHEN d.sys_doc_type = '90' THEN -dt.qty * t.sign ELSE 0 END) AS mo_issued
                  FROM ${IM_EFFECTIVE_TX} t
                  JOIN sa_module_document d ON d.id = t.doc_id
                  JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
                 WHERE d.sys_doc_type = ANY($4::text[])
                   AND t.warehouse_id = ANY($1::int[])
                   AND t.eff_date > ($2::date - $3::integer) AND t.eff_date <= $2::date
                 GROUP BY dt.item_id, t.warehouse_id
            )
            SELECT iw2.item_id, i2.item_code, i2.item_name_th, i2.item_name_en, i2.base_uom_id, u.uom_code, u.uom_name_th, u.uom_name_en,
                   COALESCE(u.decimal_places, 0) AS base_decimals,
                   cat.category_code, cat.category_name_th, cat.category_name_en,
                   iw2.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                   iw2.reorder_point, iw2.max_stock_qty,
                   COALESCE(oh.qty, 0) AS on_hand,
                   COALESCE(inc.qty, 0) AS incoming,
                   COALESCE(pd.qty, 0) AS po_draft_qty, pd.docs AS po_draft_docs,
                   COALESCE(pr.qty, 0) AS pr_open_qty, pr.docs AS pr_open_docs,
                   COALESCE(dm.sold, 0) AS sold, COALESCE(dm.returned, 0) AS returned,
                   COALESCE(dm.issued, 0) AS issued, COALESCE(dm.mo_issued, 0) AS mo_issued,
                   pc.uom_id AS purchase_uom_id, pu.uom_code AS purchase_uom_code, pu.uom_name_th AS purchase_uom_name_th, pu.uom_name_en AS purchase_uom_name_en, pc.conversion_factor AS purchase_factor,
                   COALESCE(pu.decimal_places, 0) AS purchase_decimals
              FROM item_wh iw2
              JOIN im_item i2 ON i2.id = iw2.item_id
              JOIN im_warehouse w ON w.id = iw2.warehouse_id
              LEFT JOIN im_item_category cat ON cat.id = i2.category_id
              LEFT JOIN im_uom u ON u.id = i2.base_uom_id
              LEFT JOIN LATERAL (
                  SELECT c.uom_id, c.conversion_factor FROM im_uom_conversion c
                   WHERE c.item_id = i2.id AND c.is_purchase_default AND c.is_active AND c.allow_purchase
                     AND c.uom_id IS DISTINCT FROM i2.base_uom_id AND c.conversion_factor > 0
                   ORDER BY c.id LIMIT 1) pc ON TRUE
              LEFT JOIN im_uom pu ON pu.id = pc.uom_id
              LEFT JOIN on_hand  oh  ON oh.item_id  = iw2.item_id AND oh.warehouse_id  = iw2.warehouse_id
              LEFT JOIN incoming inc ON inc.item_id = iw2.item_id AND inc.warehouse_id = iw2.warehouse_id
              LEFT JOIN po_draft pd  ON pd.item_id  = iw2.item_id AND pd.warehouse_id  = iw2.warehouse_id
              LEFT JOIN pr_open  pr  ON pr.item_id  = iw2.item_id AND pr.warehouse_id  = iw2.warehouse_id
              LEFT JOIN demand   dm  ON dm.item_id  = iw2.item_id AND dm.warehouse_id  = iw2.warehouse_id
        `, params);

        // สูตร: เป้าหมาย = max(สต็อกสูงสุด, จุดสั่งซื้อ + ความต้องการช่วงที่ต้องให้พอ) (ไม่ตั้งสต็อกสูงสุด = จุดสั่งซื้อ + ความต้องการ)
        //       มีอยู่ = คงเหลือ + กำลังเข้า + สั่งแล้วยังไม่ยืนยัน (ตามที่เลือกหัก)
        //       ต้องสั่งเมื่อ มีอยู่ <= จุดสั่งซื้อ หรือ มีอยู่ < ความต้องการ — แนะนำ = เป้าหมาย − มีอยู่ ปัดขึ้นเป็นหน่วยซื้อ
        const suggestions = [];
        let coveredByUnconfirmed = 0;
        for (const r of result.rows) {
            const reorderPoint = Number(r.reorder_point) || 0;
            const maxStockQty = Number(r.max_stock_qty) || 0;
            const onHand = Number(r.on_hand) || 0;
            const incoming = Number(r.incoming) || 0;
            const poDraft = deduct.includes('po_draft') ? Number(r.po_draft_qty) || 0 : 0;
            const prOpen = deduct.includes('pr_open') ? Number(r.pr_open_qty) || 0 : 0;
            const unconfirmed = poDraft + prOpen;
            const sold = Number(r.sold) || 0, returned = Number(r.returned) || 0;
            const issued = Number(r.issued) || 0, moIssued = Number(r.mo_issued) || 0;
            const totalDemand = Math.max(sold - returned + issued + moIssued, 0);
            const avgDaily = totalDemand / lookbackDays;
            const projectedDemand = avgDaily * coverageDays;
            const target = maxStockQty > 0 ? Math.max(maxStockQty, reorderPoint + projectedDemand) : reorderPoint + projectedDemand;
            const need = (avail) => (avail <= reorderPoint || avail < projectedDemand) && target - avail > 0.0001;
            const before = onHand + incoming;
            const available = before + unconfirmed;
            if (!need(available)) {
                if (unconfirmed > 0 && need(before)) coveredByUnconfirmed++;
                continue;
            }
            const suggestedBase = target - available;
            const factor = Number(r.purchase_factor) || 0;
            const hasPu = !!r.purchase_uom_id && factor > 0;
            const orderQty = hasPu ? ceilTo(suggestedBase / factor, r.purchase_decimals) : ceilTo(suggestedBase, r.base_decimals);
            suggestions.push({
                item_id: r.item_id, item_code: r.item_code, item_name_th: r.item_name_th, item_name_en: r.item_name_en,
                category_code: r.category_code, category_name_th: r.category_name_th, category_name_en: r.category_name_en,
                uom_id: r.base_uom_id, uom_code: r.uom_code, uom_name_th: r.uom_name_th, uom_name_en: r.uom_name_en,
                warehouse_id: r.warehouse_id, warehouse_code: r.warehouse_code,
                warehouse_name_th: r.warehouse_name_th, warehouse_name_en: r.warehouse_name_en,
                on_hand: onHand, incoming,
                po_draft_qty: poDraft, po_draft_docs: poDraft > 0 ? r.po_draft_docs : null,
                pr_open_qty: prOpen, pr_open_docs: prOpen > 0 ? r.pr_open_docs : null,
                unconfirmed,
                sold, returned, issued, mo_issued: moIssued, total_demand: totalDemand,
                avg_daily_sales: avgDaily, projected_demand: projectedDemand,
                reorder_point: reorderPoint, max_stock_qty: maxStockQty,
                below_reorder: before <= reorderPoint,
                suggested_base_qty: suggestedBase,
                order_uom_id: hasPu ? r.purchase_uom_id : r.base_uom_id,
                order_uom_code: hasPu ? r.purchase_uom_code : r.uom_code,
                order_uom_name_th: hasPu ? r.purchase_uom_name_th : r.uom_name_th,
                order_uom_name_en: hasPu ? r.purchase_uom_name_en : r.uom_name_en,
                order_factor: hasPu ? factor : 1,
                order_decimals: hasPu ? Number(r.purchase_decimals) : Number(r.base_decimals),
                order_qty: orderQty,
                is_purchase_uom: hasPu,
                vendor_id: null, vendor_code: null, vendor_name_th: null, vendor_name_en: null,
                last_price: null, last_price_uom_code: null, last_price_uom_name_th: null, last_price_uom_name_en: null, order_unit_price: null,
                currency_id: null, currency_code: null, exchange_rate: null, last_po_doc_no: null, last_purchase_date: null,
            });
        }

        // ผู้ขาย + ราคาล่าสุดจากใบสั่งซื้อที่อนุมัติแล้ว (รวมที่รับแล้ว/ปิดแล้ว) — ไม่รวมร่าง/รออนุมัติ/ยกเลิก
        if (suggestions.length > 0) {
            const itemIds = [...new Set(suggestions.map(s => s.item_id))];
            const vendorRes = await client.query(`
                SELECT DISTINCT ON (pod.item_id)
                       pod.item_id, po.vendor_id, po.vendor_code, po.vendor_name_th, v.vendor_name_en,
                       ${netUnitPriceSql('pod.unit_price_fc', 'pod', 'po')} AS unit_price_fc, pod.conversion_factor,
                       u.uom_code, u.uom_name_th, u.uom_name_en, po.currency_id, po.currency_code, po.exchange_rate, po.doc_no, po.doc_date
                  FROM po_transaction_detail pod
                  JOIN po_transaction po ON po.id = pod.header_id
                  LEFT JOIN ap_vendor v ON v.id = po.vendor_id
                  LEFT JOIN im_uom u ON u.id = pod.uom_id
                 WHERE pod.item_id = ANY($1::int[]) AND po.doc_date <= $2::date
                   AND po.status IN ('Approved', 'PartiallyReceived', 'FullyReceived', 'Closed')
                 ORDER BY pod.item_id, po.doc_date DESC, po.id DESC
            `, [itemIds, asOf]);
            const byItem = new Map(vendorRes.rows.map(v => [v.item_id, v]));
            for (const s of suggestions) {
                const v = byItem.get(s.item_id);
                if (!v) continue;
                const perBase = (Number(v.unit_price_fc) || 0) / (Number(v.conversion_factor) || 1);
                Object.assign(s, {
                    vendor_id: v.vendor_id, vendor_code: v.vendor_code, vendor_name_th: v.vendor_name_th, vendor_name_en: v.vendor_name_en,
                    last_price: Number(v.unit_price_fc) || 0, last_price_uom_code: v.uom_code, last_price_uom_name_th: v.uom_name_th, last_price_uom_name_en: v.uom_name_en,
                    order_unit_price: Math.round(perBase * s.order_factor * 10000) / 10000,
                    currency_id: v.currency_id, currency_code: v.currency_code, exchange_rate: Number(v.exchange_rate) || 1,
                    last_po_doc_no: v.doc_no, last_purchase_date: v.doc_date,
                });
            }
        }

        const rows = vendorFilter.length ? suggestions.filter(s => vendorFilter.includes(s.vendor_id)) : suggestions;
        rows.sort((a, b) => a.warehouse_code.localeCompare(b.warehouse_code) || a.item_code.localeCompare(b.item_code));
        res.status(200).json({ rows, covered_by_unconfirmed: coveredByUnconfirmed, as_of: asOf, demand: demandSrc, deduct });
    } catch (error) {
        console.error('Error fetching po_replenishment suggestions:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

module.exports = { fetchSuggestions };
