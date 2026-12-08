-- ใช้รหัสสินค้าเดิมของระบบเก่า (old_item_code) เป็นรหัสสินค้า แทนรหัสที่ระบบสร้างอัตโนมัติ (user 2026-12-08)
-- * เปลี่ยนเฉพาะสินค้าที่มีรหัสเก่า และรหัสเก่าไม่ซ้ำกันเอง / ไม่ชนกับรหัสของสินค้าตัวอื่น (ถ้าพบ: ยกเลิกทั้งหมดและแจ้งรายการ)
-- * is_code_auto_generated = false — เปลี่ยนหมวดสินค้าภายหลังจะไม่สร้างรหัสใหม่ทับ
-- * ปิดการสร้างรหัสอัตโนมัติทั้งระดับหมวดสินค้าและค่าตั้งต้น (im_item_running)
-- * เอกสารที่บันทึกรหัสสินค้าไว้เป็นข้อความ (บรรทัด IM/AR/AP/PO/SO/MO ฯลฯ) อัปเดตตาม item_id ด้วย
-- รันซ้ำได้ (สินค้าที่ใช้รหัสเก่าแล้วจะไม่เปลี่ยนอีก)
DO $$
DECLARE
    v_bad text; v_cnt int; r record;
BEGIN
    SELECT string_agg(code, ', ') INTO v_bad FROM (
        SELECT UPPER(TRIM(old_item_code)) code FROM im_item WHERE NULLIF(TRIM(old_item_code), '') IS NOT NULL
         GROUP BY 1 HAVING COUNT(*) > 1) x;
    IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'รหัสเก่าซ้ำกัน: %', v_bad; END IF;
    SELECT string_agg(i.old_item_code || ' (ชนกับ ' || j.item_name_th || ')', ', ') INTO v_bad
      FROM im_item i JOIN im_item j ON UPPER(j.item_code) = UPPER(TRIM(i.old_item_code)) AND j.id <> i.id;
    IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'รหัสเก่าชนกับรหัสสินค้าตัวอื่น: %', v_bad; END IF;

    DROP TABLE IF EXISTS _item_code_map;
    CREATE TEMP TABLE _item_code_map ON COMMIT DROP AS
    SELECT id, item_code AS from_code, TRIM(old_item_code) AS to_code FROM im_item
     WHERE NULLIF(TRIM(old_item_code), '') IS NOT NULL AND item_code <> TRIM(old_item_code);

    UPDATE im_item i SET item_code = m.to_code, is_code_auto_generated = FALSE, updated_at = NOW(), updated_by = 'legacy-code'
      FROM _item_code_map m WHERE i.id = m.id;
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    UPDATE im_item SET is_code_auto_generated = FALSE WHERE is_code_auto_generated;

    -- รหัสสินค้าที่เก็บเป็นข้อความในบรรทัดเอกสาร
    FOR r IN SELECT c.table_name FROM information_schema.columns c
               JOIN information_schema.columns k ON k.table_schema = 'public' AND k.table_name = c.table_name AND k.column_name = 'item_id'
              WHERE c.table_schema = 'public' AND c.column_name = 'item_code' AND c.table_name <> 'im_item' LOOP
        EXECUTE format('UPDATE %I t SET item_code = m.to_code FROM _item_code_map m WHERE t.item_id = m.id AND t.item_code = m.from_code', r.table_name);
    END LOOP;

    UPDATE im_item_category SET is_auto_number = FALSE WHERE is_auto_number;
    UPDATE im_item_running SET is_auto_numbering = FALSE WHERE is_auto_numbering;
    RAISE NOTICE 'เปลี่ยนรหัสสินค้า % รายการ', v_cnt;
END $$;
