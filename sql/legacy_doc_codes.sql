-- รหัสประเภทเอกสารของระบบเก่า (tfgl_type_net.xlsx) สำหรับ IM / AR / AP (+ RGL ใน CM, ใบสำคัญ GL รอใช้)
-- ผู้ใช้ตัดสินใจ 2026-12-07/08 (memory project_legacy_gl_mapping, ตาราง https://claude.ai/artifact/GCvmKLMMiuu5fpoEws98rB):
--   * ใช้รหัสเก่าทั้งหมดของ IC/AR/AP ไม่ยุบรวมรหัส — ประเภท ANAN ที่มีรหัสเก่ามาแทน "เปลี่ยนรหัสในแถวเดิม" (ผลเหมือนลบแล้ว
--     สร้างใหม่ แต่ id เดิมคงอยู่ สิทธิ์ผู้ใช้ / เลขที่ต่อสาขา / เอกสารปลายทางที่อ้าง id จึงตามไปด้วย) รหัสเก่าที่เหลือในช่องเดียวกัน
--     สร้างใหม่โดยคัดลอกจากแถวแม่แบบ (สิทธิ์ผู้ใช้ ตั้งค่าบัญชี เมนู ผู้อนุมัติ)
--   * IM PCH (เปลี่ยนแปลงราคา) → PRC ให้ PCH เป็นจ่ายเงินสด AP, d/n → DNI, AR คง RDN
--   * รหัสเก่าที่เป็นตัวพิมพ์เล็กใช้ตัวพิมพ์ใหญ่ (bil blz pdn pcr dps → BIL BLZ PDN PCR DPS) — user 2026-12-08
--   * วิธีชำระหักกลบลบหนี้ (method_type OFFSET ไม่ผูกธนาคาร): OFFSET-AR รับชำระ Dr เจ้าหนี้การค้า 212100,
--     OFFSET-AP จ่ายชำระ Cr ลูกหนี้อื่น 119600 (PCO ระบบเก่า) — แก้บัญชีได้ที่หน้าวิธีชำระ
--   * ANN/CNN ปลายทาง AR ลดหนี้ส่วนลด RCD (413100), คง GRN, RGL เป็นรายรับ CM, ไม่เปลี่ยนรหัสกลุ่ม CM
--   * สร้างใบสำคัญ GL PD PD1 JD JR JVC JVS รอไว้ — ธุรกรรมจากโมดูลยังลงใบสำคัญ ARV / APV / IMV / CMV ตามแม่แบบ
--   * ผ่านเช็ค / ยกเลิกผ่านเช็ค ใช้ CMV (cm_transaction_gl_setup แถว CHECK_CLEAR)
-- รันซ้ำได้ (ข้ามสิ่งที่ทำแล้ว) ทั้งไฟล์เป็น DO block เดียว สำเร็จทั้งหมดหรือไม่เปลี่ยนเลย
DO $$
DECLARE
    r record;
    v_new int; v_tmpl int; v_cols text; v_cnt int;
    v_missing text := '';
    -- ตารางที่เก็บรหัสเอกสารเป็นข้อความ (ไม่ใช่ id) — เปลี่ยนตามเมื่อเปลี่ยนรหัส
    ref_cols text[][] := ARRAY[
        ['ar_gl_account_setup','doc_code'], ['ap_gl_account_setup','doc_code'], ['im_gl_account_setup','doc_code'],
        ['im_gl_account_setup','target_doc_code'], ['cm_transaction_gl_setup','doc_code'], ['mo_gl_account_setup','doc_code'],
        ['sa_menu_doc_type','doc_type'], ['sa_module_approver','doc_type'],
        ['im_transaction','doc_code'], ['im_price_change_header','doc_code'], ['mo_header','doc_code'],
        ['po_transaction','doc_code'], ['pr_transaction','doc_code'], ['quote_transaction','doc_code'], ['so_transaction','doc_code']];
    setup_tables text[] := ARRAY['ar_gl_account_setup','ap_gl_account_setup','im_gl_account_setup','cm_transaction_gl_setup','mo_gl_account_setup'];
    i int;
BEGIN
    ALTER TABLE im_gl_account_setup ADD COLUMN IF NOT EXISTS purchases_account_id INTEGER REFERENCES gl_account(id);

    -- 1) เปลี่ยนรหัสในแถวเดิม (ลำดับสำคัญ: PCH ของ IM ก่อน PPY → PCH และ PDN → PCR ก่อน PCN → PDN)
    FOR r IN SELECT * FROM (VALUES
        ( 1,'31','PCH','PRC','เปลี่ยนแปลงราคา','Price change'),
        ( 2,'31','DCS','CA','บิลขายสด','Cash sale'),
        ( 3,'31','DLB','CR','ขายเชื่อ','Credit sale'),
        ( 4,'31','RTC','AN','ลดหนี้รับคืนสินค้า (เงินสด)','Cash sales return'),
        ( 5,'31','CNC','ANN','ลดหนี้ส่วนลด (เงินสด)','Cash discount credit note'),
        ( 6,'31','DNC','DNN','เพิ่มหนี้ลูกหนี้','Sales debit note'),
        ( 7,'31','GRB','RCR','รับสินค้าเชื่อ','Credit goods receipt'),
        ( 8,'31','RTS','REJ','ส่งคืนสินค้า','Purchase return'),
        ( 9,'31','CNS','DNI','ส่วนลดรับเจ้าหนี้การค้า (ปรับปรุงลดยอดซื้อ)','Purchase discount adjustment'),
        (10,'11','RRC','RCH','รับชำระลูกหนี้เงินสด','Cash receipt'),
        (11,'11','RDP','DP1','รับเงินมัดจำ','Deposit received'),
        (12,'21','PPY','PCH','จ่ายชำระเจ้าหนี้ค่าสินค้า (เงินสด)','Cash payment'),
        (13,'21','PDN','PCR','ปรับปรุงเพิ่มหนี้ค่าสินค้า','Purchase debit note'),
        (14,'21','PCN','PDN','ส่วนลดรับเจ้าหนี้การค้า','Purchase discount credit note'),
        (15,'21','PDP','DPS','จ่ายเงินมัดจำ','Deposit paid')
    ) AS x(ord, m, old_code, new_code, th, en) ORDER BY ord LOOP
        IF EXISTS (SELECT 1 FROM sa_module_document WHERE doc_code = r.new_code AND sys_module = r.m) THEN CONTINUE; END IF;
        IF EXISTS (SELECT 1 FROM sa_module_document WHERE doc_code = r.new_code) THEN
            RAISE EXCEPTION 'รหัส % มีอยู่แล้วในโมดูลอื่น เปลี่ยน % ไม่ได้', r.new_code, r.old_code;
        END IF;
        UPDATE sa_module_document SET doc_code = r.new_code, doc_name_thai = r.th, doc_name_eng = r.en,
               format_prefix = CASE WHEN format_prefix = r.old_code THEN r.new_code ELSE format_prefix END, updated_at = NOW()
         WHERE doc_code = r.old_code AND sys_module = r.m AND is_doc_type;
        GET DIAGNOSTICS v_cnt = ROW_COUNT;
        IF v_cnt = 0 THEN RAISE NOTICE 'ไม่พบรหัส % (โมดูล %) ข้าม', r.old_code, r.m; CONTINUE; END IF;
        UPDATE sa_doc_number_branch SET format_prefix = r.new_code
         WHERE format_prefix = r.old_code AND doc_id = (SELECT id FROM sa_module_document WHERE doc_code = r.new_code);
        FOR i IN 1..array_length(ref_cols, 1) LOOP
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                        AND table_name = ref_cols[i][1] AND column_name = ref_cols[i][2]) THEN
                EXECUTE format('UPDATE %I SET %I = $1 WHERE %I = $2', ref_cols[i][1], ref_cols[i][2], ref_cols[i][2])
                  USING r.new_code, r.old_code;
            END IF;
        END LOOP;
        UPDATE sa_menu_doc_type SET doc_name_thai = r.th, doc_name_eng = r.en WHERE doc_type = r.new_code;
    END LOOP;

    -- 2) สร้างรหัสเก่าที่เหลือ โดยคัดลอกจากแม่แบบ (หลังเปลี่ยนรหัสแล้ว)
    FOR r IN SELECT * FROM (VALUES
        ( 1,'31','CA.','CA','บิลขายสด (.)','Cash sale (.)'),
        ( 2,'31','CAV','CA','บิลขายสด (แก้บัญชีได้)','Cash sale (GL editable)'),
        ( 3,'31','RA','CA','บันทึกการขายโดยใบกำกับภาษีอย่างย่อ','Abbreviated tax invoice sale'),
        ( 4,'31','RAA','CA','ขายโดยใบกำกับภาษีอย่างย่อ','Abbreviated tax invoice sale (A)'),
        ( 5,'31','CR.','CR','ขายเชื่อ (.)','Credit sale (.)'),
        ( 6,'31','CRV','CR','ขายเชื่อ (แก้บัญชีได้)','Credit sale (GL editable)'),
        ( 7,'31','CN','AN','ลดหนี้รับคืนสินค้า (เชื่อ)','Credit sales return'),
        ( 8,'31','CNN','ANN','ลดหนี้ส่วนลด (เชื่อ)','Credit discount credit note'),
        ( 9,'31','RCA','RCR','รับสินค้าเงินสด','Cash goods receipt'),
        (10,'31','FCR','GRN','รับสินค้าต่างประเทศ','Foreign goods receipt'),
        (11,'11','RCQ','RCH','รับชำระลูกหนี้การค้า (เช็ค)','Cheque receipt'),
        (12,'11','NCQ','RCH','รับเช็คล่วงหน้าค่าสินค้า','Post-dated cheque receipt'),
        (13,'11','RCD','RCN','ลดหนี้ส่วนลด','Discount credit note'),
        (14,'21','PCQ','PCH','จ่ายชำระค่าสินค้า (เช็ค)','Cheque payment'),
        (15,'21','PGL','PCH','จ่ายเช็คเจ้าหนี้อื่น','Other payables cheque payment'),
        (16,'21','PHZ','PCH','จ่ายเจ้าหนี้อื่น (เงินสด)','Other payables cash payment'),
        (17,'21','PQZ','PCH','จ่ายเจ้าหนี้อื่น (เช็ค)','Other payables cheque payment (Q)'),
        (18,'21','PCO','PCH','จ่ายโดยการหักหนี้','Payment by offset'),
        (19,'21','BIL','PBL','ตั้งค่าใช้จ่ายค้างจ่าย','Accrued expenses'),
        (20,'21','BLZ','PBL','ตั้งเจ้าหนี้อื่น','Other payables'),
        (21,'81','RGL','CRC','รับเงินจากบัญชีแยกประเภท','Receipt from general ledger'),
        (22,'01','PD','RV','ใบสำคัญรับชำระหนี้ (PD)','Receipt voucher (PD)'),
        (23,'01','PD1','RV','ใบสำคัญรับเช็คล่วงหน้า (PD1)','Post-dated cheque voucher (PD1)'),
        (24,'01','JD','JV','ใบสำคัญมัดจำ (JD)','Deposit voucher (JD)'),
        (25,'01','JR','JV','ใบสำคัญ JR','Journal voucher (JR)'),
        (26,'01','JVC','JV','ใบสำคัญยกเลิกผ่านเช็ค (JVC)','Cheque unclearing voucher (JVC)'),
        (27,'01','JVS','JV','ใบสำคัญขายใบกำกับอย่างย่อ (JVS)','Abbreviated invoice sales voucher (JVS)')
    ) AS x(ord, m, new_code, tmpl_code, th, en) ORDER BY ord LOOP
        IF EXISTS (SELECT 1 FROM sa_module_document WHERE doc_code = r.new_code) THEN CONTINUE; END IF;
        SELECT id INTO v_tmpl FROM sa_module_document WHERE doc_code = r.tmpl_code AND sys_module = r.m AND is_doc_type;
        IF v_tmpl IS NULL THEN RAISE EXCEPTION 'ไม่พบแม่แบบ % (โมดูล %) สำหรับ %', r.tmpl_code, r.m, r.new_code; END IF;
        INSERT INTO sa_module_document
            (doc_code, doc_name_thai, doc_name_eng, parent_id, sort_order, is_doc_type, is_auto_numbering,
             format_prefix, format_separator, format_suffix_date, next_running_number, running_length, is_active,
             sys_module, sys_doc_type, created_at, updated_at)
        SELECT r.new_code, r.th, r.en, parent_id, sort_order, is_doc_type, is_auto_numbering,
               r.new_code, format_separator, format_suffix_date, 1, running_length, is_active,
               sys_module, sys_doc_type, NOW(), NOW()
          FROM sa_module_document WHERE id = v_tmpl RETURNING id INTO v_new;
        INSERT INTO sa_user_document (user_id, doc_id, created_at, updated_at)
        SELECT user_id, v_new, NOW(), NOW() FROM sa_user_document WHERE doc_id = v_tmpl;
        INSERT INTO sa_doc_number_branch (doc_id, branch_id, format_prefix, format_separator, format_suffix_date, running_length, next_running_number)
        SELECT v_new, branch_id, r.new_code, format_separator, format_suffix_date, running_length, 1
          FROM sa_doc_number_branch WHERE doc_id = v_tmpl;
        -- ตั้งค่าบัญชีของแม่แบบ (ทุกคอลัมน์ยกเว้น id / doc_code / เวลา)
        FOR i IN 1..array_length(setup_tables, 1) LOOP
            CONTINUE WHEN to_regclass('public.' || setup_tables[i]) IS NULL;
            SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO v_cols
              FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = setup_tables[i]
               AND column_name NOT IN ('id', 'doc_code', 'created_at', 'updated_at');
            EXECUTE format('INSERT INTO %I (doc_code, %s) SELECT $1, %s FROM %I WHERE doc_code = $2',
                           setup_tables[i], v_cols, v_cols, setup_tables[i]) USING r.new_code, r.tmpl_code;
        END LOOP;
        INSERT INTO sa_menu_doc_type (menu_id, doc_type, doc_name_thai, doc_name_eng, sys_module, sort_order, created_at)
        SELECT menu_id, r.new_code, r.th, r.en, sys_module, sort_order, NOW() FROM sa_menu_doc_type WHERE doc_type = r.tmpl_code;
        SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO v_cols
          FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'sa_module_approver' AND column_name NOT IN ('id', 'doc_type');
        EXECUTE format('INSERT INTO sa_module_approver (doc_type, %s) SELECT $1, %s FROM sa_module_approver WHERE doc_type = $2', v_cols, v_cols)
          USING r.new_code, r.tmpl_code;
    END LOOP;

    -- 3) บัญชีตามระบบเก่าที่ต่างจากแม่แบบ (บัญชีที่ไม่มีในผังบัญชีของฐานข้อมูลนี้: ข้ามและแจ้ง)
    FOR r IN SELECT * FROM (VALUES
        ('im_gl_account_setup','RCR','purchases_account_id','531100'),
        ('im_gl_account_setup','RCA','purchases_account_id','531200'),
        ('im_gl_account_setup','FCR','purchases_account_id','541100'),
        ('im_gl_account_setup','FCR','grir_account_id','118700'),
        ('im_gl_account_setup','REJ','purchases_account_id','532100'),
        ('im_gl_account_setup','DNI','purchases_account_id','533100'),
        ('im_gl_account_setup','ISS','purchases_account_id','531100'),
        ('ar_gl_account_setup','DP1','vat_output_account_id','217501'),
        ('ar_gl_account_setup','RCQ','vat_pending_output_account_id','214199'),
        ('ar_gl_account_setup','NCQ','vat_pending_output_account_id','214199'),
        ('ar_gl_account_setup','RCD','revenue_account_id','413100'),
        ('ap_gl_account_setup','PGL','ap_account_id','214000'),
        ('ap_gl_account_setup','PHZ','ap_account_id','214000'),
        ('ap_gl_account_setup','PQZ','ap_account_id','214000'),
        ('ap_gl_account_setup','PCO','ap_account_id','214000'),
        ('ap_gl_account_setup','PHZ','vat_input_account_id','119101'),
        ('ap_gl_account_setup','PQZ','vat_input_account_id','119101'),
        ('ap_gl_account_setup','PCO','vat_input_account_id','119101'),
        ('ap_gl_account_setup','BIL','ap_account_id','214199'),
        ('ap_gl_account_setup','BIL','expense_account_id','631100'),
        ('ap_gl_account_setup','BIL','vat_input_account_id','119101'),
        ('ap_gl_account_setup','BLZ','ap_account_id','214000'),
        ('ap_gl_account_setup','BLZ','expense_account_id','613100'),
        ('ap_gl_account_setup','BLZ','vat_input_account_id','119103'),
        ('ap_gl_account_setup','DPS','advance_account_id','191100')
    ) AS x(tbl, code, col, acct) LOOP
        SELECT id INTO v_new FROM gl_account WHERE account_code = r.acct;
        IF v_new IS NULL THEN v_missing := v_missing || format(' %s.%s=%s', r.code, r.col, r.acct); CONTINUE; END IF;
        EXECUTE format('UPDATE %I SET %I = $1 WHERE doc_code = $2', r.tbl, r.col) USING v_new, r.code;
    END LOOP;

    -- 4) เอกสารปลายทางที่ต่างจากแม่แบบ (ที่เหลือตามแม่แบบ หรือตาม id ที่เปลี่ยนรหัสแล้ว)
    UPDATE im_gl_account_setup s SET target_doc_id = d.id, target_doc_code = NULL
      FROM sa_module_document d WHERE d.doc_code = 'RCD' AND s.doc_code IN ('ANN', 'CNN');
    UPDATE im_gl_account_setup s SET target_doc_id = d.id, target_doc_code = NULL
      FROM sa_module_document d WHERE d.doc_code = 'PCS' AND s.doc_code = 'RCA';

    -- 5) วิธีชำระหักกลบลบหนี้ (ไม่ทับรายการที่มีอยู่แล้ว)
    INSERT INTO cm_payment_method (method_code, method_name_th, method_name_en, method_type, gl_account_id, is_active, remark)
    SELECT x.code, x.th, x.en, 'OFFSET', (SELECT id FROM gl_account WHERE account_code = x.acct), TRUE, x.rm
      FROM (VALUES
        ('OFFSET-AR', 'หักกลบลบหนี้ (รับชำระ)', 'Offset (receipt)', '212100', 'รับชำระโดยหักกับยอดที่ต้องจ่ายให้ลูกค้ารายนี้ (Dr เจ้าหนี้)'),
        ('OFFSET-AP', 'หักกลบลบหนี้ (จ่ายชำระ)', 'Offset (payment)', '119600', 'จ่ายชำระโดยหักกับยอดที่ผู้ขายต้องจ่ายเรา (Cr ลูกหนี้อื่น)')
      ) AS x(code, th, en, acct, rm)
     WHERE NOT EXISTS (SELECT 1 FROM cm_payment_method m WHERE m.method_code = x.code);

    -- 6) ผ่านเช็ค / ยกเลิกผ่านเช็ค ลงใบสำคัญ CMV (ไม่ทับค่าที่ตั้งไว้แล้ว)
    INSERT INTO cm_transaction_gl_setup (doc_code, gl_doc_id)
    SELECT 'CHECK_CLEAR', id FROM sa_module_document WHERE doc_code = 'CMV' AND sys_module = '01'
    ON CONFLICT (doc_code) DO UPDATE SET gl_doc_id = EXCLUDED.gl_doc_id WHERE cm_transaction_gl_setup.gl_doc_id IS NULL;

    IF v_missing <> '' THEN RAISE NOTICE 'ไม่พบบัญชีในผังบัญชี ข้าม:%', v_missing; END IF;
END $$;
