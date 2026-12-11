/**
 * Code.gs — 2027 SCSE 大會手冊即時預覽前台 Google Apps Script 橋接後端
 * =============================================================================
 * 資安與穩定性規格（2026-12-11 定案）：
 *   1. 與展務系統共用同一張受限制（不公開）Google Sheet《2027 智慧城市展_大會手冊專用排版總表》
 *      與 Google Drive Logo 資料夾；前端完全無權存取全體名單。
 *   2. 寫入操作全面加鎖 LockService.getScriptLock().waitLock(20000)，防止併發互蓋。
 *   3. 載入與儲存比對 updated_at 樂觀鎖：若同公司兩位同事同時編輯，後送出者收到 CONFLICT 提示。
 *   4. 已存入 Drive 之 Logo 由 GAS 轉為 Base64 DataURL 回傳，徹底避開前端 Canvas CORS 阻擋。
 *   5. 後台解鎖（admin_unlock：SUBMITTED → DRAFT）須驗證 Script Properties 內之 ADMIN_UNLOCK_SECRET，
 *      該密鑰嚴禁出現在任何前端程式碼中。
 *
 * Script Properties 必填設定（Apps Script → 專案設定 → 指令碼屬性）：
 *   • SHEET_ID            : 《2027 智慧城市展_大會手冊專用排版總表》Google Sheet ID
 *   • SHEET_NAME          : 分頁名稱（預設：大會手冊排版總表）
 *   • LOGO_FOLDER_ID      : Google Drive 存放廠商 Logo 與備用向量原檔之資料夾 ID
 *   • ADMIN_UNLOCK_SECRET : 展務後台專屬管理密鑰（至少 24 碼隨機字串，同步填入 Streamlit Secrets）
 */

const REQUIRED_COLUMNS = [
  '登錄編號',
  '攤位編號',
  '領域',
  '公司中文全銜',
  '公司英文全銜',
  '聯絡電話',
  '官方網站',
  '影片連結',
  '中文公司介紹',
  '中文產品介紹',
  '英文公司介紹',
  '英文產品介紹',
  'Logo檔案ID',
  'Logo檔名',
  '填報狀態',
  'token',
  'updated_at',
  'submitted_at',
  '是否超框',
  '備用向量原檔連結',
];

function _props() {
  return PropertiesService.getScriptProperties();
}

function _jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function _nowStr() {
  return Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss');
}

function _getSheetAndHeaderMap() {
  const props = _props();
  const sheetId = props.getProperty('SHEET_ID');
  const sheetName = props.getProperty('SHEET_NAME') || '大會手冊排版總表';
  if (!sheetId) {
    throw new Error('尚未於指令碼屬性設定 SHEET_ID');
  }
  const ss = SpreadsheetApp.openById(sheetId);
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    sheet.appendRow(REQUIRED_COLUMNS);
  }
  const lastCol = Math.max(sheet.getLastColumn(), 1);
  let headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h || '').trim());
  if (headers.filter(Boolean).length === 0) {
    sheet.getRange(1, 1, 1, REQUIRED_COLUMNS.length).setValues([REQUIRED_COLUMNS]);
    headers = REQUIRED_COLUMNS.slice();
  } else {
    // 自動補齊尚未存在的擴充管理欄位（不破壞既有欄位順序）
    REQUIRED_COLUMNS.forEach(colName => {
      if (headers.indexOf(colName) === -1) {
        headers.push(colName);
        sheet.getRange(1, headers.length).setValue(colName);
      }
    });
  }
  const colIdx = {};
  headers.forEach((h, i) => {
    if (h) colIdx[h] = i + 1; // 1-based
  });
  return { sheet, headers, colIdx };
}

function _findVendorRow(sheet, colIdx, serialNo) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  const snCol = colIdx['登錄編號'];
  const vals = sheet.getRange(2, snCol, lastRow - 1, 1).getValues();
  const target = String(serialNo || '').trim();
  const targetTrim = target.replace(/^0+/, '') || target;
  for (let i = 0; i < vals.length; i++) {
    const cur = String(vals[i][0] || '').trim();
    const curTrim = cur.replace(/^0+/, '') || cur;
    if (cur && (cur === target || curTrim === targetTrim)) {
      return i + 2;
    }
  }
  return -1;
}

function _readDriveImageAsDataUrl(fileId) {
  if (!fileId) return '';
  try {
    const file = DriveApp.getFileById(String(fileId).trim());
    const blob = file.getBlob();
    const mime = blob.getContentType() || 'image/png';
    const b64 = Utilities.base64Encode(blob.getBytes());
    return 'data:' + mime + ';base64,' + b64;
  } catch (e) {
    return '';
  }
}

function _saveDataUrlToDrive(dataUrl, filename, prefix) {
  const folderId = _props().getProperty('LOGO_FOLDER_ID');
  if (!folderId || !dataUrl || dataUrl.indexOf('base64,') === -1) {
    return null;
  }
  const parts = dataUrl.split('base64,');
  const mimeMatch = parts[0].match(/data:([^;]+);/);
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  const bytes = Utilities.base64Decode(parts[1]);
  const safeName = (prefix + '_' + (filename || 'upload')).replace(/[\\/:*?"<>|]/g, '_');
  const blob = Utilities.newBlob(bytes, mime, safeName);
  const folder = DriveApp.getFolderById(folderId);
  const file = folder.createFile(blob);
  return { fileId: file.getId(), url: file.getUrl(), name: safeName };
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = String(params.action || 'get').trim();
    if (action === 'health') {
      return _jsonOut({ ok: true, service: 'SCSE2027_Guidebook_Portal', time: _nowStr() });
    }
    const id = String(params.id || '').trim();
    const token = String(params.token || '').trim();
    if (!id || !token) {
      return _jsonOut({ ok: false, error: '缺少登錄編號或專屬編修碼' });
    }

    const { sheet, colIdx } = _getSheetAndHeaderMap();
    const rowNum = _findVendorRow(sheet, colIdx, id);
    if (rowNum < 2) {
      return _jsonOut({ ok: false, error: '查無此登錄編號之參展商資料' });
    }

    const rowVals = sheet.getRange(rowNum, 1, 1, sheet.getLastColumn()).getValues()[0];
    const getV = (name) => String(rowVals[(colIdx[name] || 1) - 1] || '').trim();

    const expectedToken = getV('token');
    if (!expectedToken || expectedToken !== token) {
      return _jsonOut({ ok: false, error: '專屬編修碼驗證失敗，請確認信件連結是否完整' });
    }

    const logoFileId = getV('Logo檔案ID');
    const record = {
      serial_no: getV('登錄編號'),
      booth_no: getV('攤位編號') || '待定',
      domain: getV('領域') || '2027 SCSE / NZCE',
      company_name_zh: getV('公司中文全銜'),
      company_name_en: getV('公司英文全銜'),
      phone: getV('聯絡電話'),
      website: getV('官方網站'),
      video_url: getV('影片連結'),
      intro_zh: getV('中文公司介紹'),
      product_zh: getV('中文產品介紹'),
      intro_en: getV('英文公司介紹'),
      product_en: getV('英文產品介紹'),
      logo_filename: getV('Logo檔名'),
      logo_data_url: _readDriveImageAsDataUrl(logoFileId),
      portal_status: getV('填報狀態') || 'NOT_STARTED',
      updated_at: getV('updated_at'),
      submitted_at: getV('submitted_at'),
      is_overflow: getV('是否超框') === 'TRUE',
      vector_logo_url: getV('備用向量原檔連結'),
    };
    return _jsonOut({ ok: true, record: record });
  } catch (err) {
    return _jsonOut({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (lockErr) {
    return _jsonOut({ ok: false, error: '系統目前使用人數較多，請稍候 3 秒後再按一次儲存。' });
  }

  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(raw);
    const action = String(body.action || '').trim();
    const { sheet, colIdx } = _getSheetAndHeaderMap();

    // 1. 展務後台受保護解鎖：SUBMITTED → DRAFT
    if (action === 'admin_unlock') {
      const secret = _props().getProperty('ADMIN_UNLOCK_SECRET') || '';
      if (!secret || String(body.admin_secret || '') !== secret) {
        return _jsonOut({ ok: false, error: '後台管理密鑰驗證失敗' });
      }
      const rowNum = _findVendorRow(sheet, colIdx, body.id);
      if (rowNum < 2) {
        return _jsonOut({ ok: false, error: '查無此登錄編號' });
      }
      const now = _nowStr();
      sheet.getRange(rowNum, colIdx['填報狀態']).setValue('DRAFT');
      sheet.getRange(rowNum, colIdx['updated_at']).setValue(now);
      return _jsonOut({ ok: true, portal_status: 'DRAFT', updated_at: now });
    }

    // 2. 展務後台批次建立／補齊廠商專屬編修碼 Token
    if (action === 'admin_sync_tokens') {
      const secret = _props().getProperty('ADMIN_UNLOCK_SECRET') || '';
      if (!secret || String(body.admin_secret || '') !== secret) {
        return _jsonOut({ ok: false, error: '後台管理密鑰驗證失敗' });
      }
      const items = Array.isArray(body.items) ? body.items : [];
      let created = 0;
      let updated = 0;
      items.forEach(item => {
        const sn = String(item.serial_no || '').trim();
        if (!sn) return;
        let rowNum = _findVendorRow(sheet, colIdx, sn);
        if (rowNum < 2) {
          const newRow = new Array(sheet.getLastColumn()).fill('');
          newRow[colIdx['登錄編號'] - 1] = sn;
          newRow[colIdx['攤位編號'] - 1] = String(item.booth_no || '待定');
          newRow[colIdx['領域'] - 1] = String(item.domain || '');
          newRow[colIdx['公司中文全銜'] - 1] = String(item.company_name_zh || '');
          newRow[colIdx['公司英文全銜'] - 1] = String(item.company_name_en || '');
          newRow[colIdx['填報狀態'] - 1] = String(item.portal_status || 'NOT_STARTED');
          newRow[colIdx['token'] - 1] = String(item.token || '');
          sheet.appendRow(newRow);
          created++;
        } else {
          if (item.token) sheet.getRange(rowNum, colIdx['token']).setValue(String(item.token));
          if (item.booth_no) sheet.getRange(rowNum, colIdx['攤位編號']).setValue(String(item.booth_no));
          if (item.domain) sheet.getRange(rowNum, colIdx['領域']).setValue(String(item.domain));
          updated++;
        }
      });
      return _jsonOut({ ok: true, created: created, updated: updated });
    }

    // 3. 參展商前台暫存草稿 (save_draft) / 確認送出定稿 (submit_final)
    if (action !== 'save_draft' && action !== 'submit_final') {
      return _jsonOut({ ok: false, error: '不支援的操作類型：' + action });
    }

    const id = String(body.id || '').trim();
    const token = String(body.token || '').trim();
    const rowNum = _findVendorRow(sheet, colIdx, id);
    if (rowNum < 2) {
      return _jsonOut({ ok: false, error: '查無此登錄編號' });
    }

    const curToken = String(sheet.getRange(rowNum, colIdx['token']).getValue() || '').trim();
    if (!curToken || curToken !== token) {
      return _jsonOut({ ok: false, error: '專屬編修碼驗證失敗' });
    }

    const curStatus = String(sheet.getRange(rowNum, colIdx['填報狀態']).getValue() || '').trim().toUpperCase();
    if (curStatus === 'SUBMITTED') {
      return _jsonOut({ ok: false, error: '貴司資料已送出定稿並鎖定，如需異動請聯繫展務人員退回暫存。' });
    }

    // 樂觀鎖比對：避免同公司兩位同事互蓋
    const cloudUpdatedAt = String(sheet.getRange(rowNum, colIdx['updated_at']).getValue() || '').trim();
    const expectedUpdatedAt = String(body.expected_updated_at || '').trim();
    if (cloudUpdatedAt && expectedUpdatedAt && cloudUpdatedAt !== expectedUpdatedAt) {
      return _jsonOut({
        ok: false,
        code: 'CONFLICT',
        cloud_updated_at: cloudUpdatedAt,
        error: '雲端已有較新修改版本，請先重新載入確認。',
      });
    }

    if (action === 'submit_final' && body.is_overflow) {
      return _jsonOut({ ok: false, error: '內容仍超出排版框線，無法送出定稿。' });
    }

    const d = body.data || {};
    const now = _nowStr();
    const nextStatus = action === 'submit_final' ? 'SUBMITTED' : 'DRAFT';

    sheet.getRange(rowNum, colIdx['公司中文全銜']).setValue(String(d.company_name_zh || '').trim());
    sheet.getRange(rowNum, colIdx['公司英文全銜']).setValue(String(d.company_name_en || '').trim());
    sheet.getRange(rowNum, colIdx['聯絡電話']).setValue(String(d.phone || '').trim());
    sheet.getRange(rowNum, colIdx['官方網站']).setValue(String(d.website || '').trim());
    sheet.getRange(rowNum, colIdx['影片連結']).setValue(String(d.video_url || '').trim());
    sheet.getRange(rowNum, colIdx['中文公司介紹']).setValue(String(d.intro_zh || ''));
    sheet.getRange(rowNum, colIdx['中文產品介紹']).setValue(String(d.product_zh || ''));
    sheet.getRange(rowNum, colIdx['英文公司介紹']).setValue(String(d.intro_en || ''));
    sheet.getRange(rowNum, colIdx['英文產品介紹']).setValue(String(d.product_en || ''));
    sheet.getRange(rowNum, colIdx['填報狀態']).setValue(nextStatus);
    sheet.getRange(rowNum, colIdx['updated_at']).setValue(now);
    sheet.getRange(rowNum, colIdx['是否超框']).setValue(body.is_overflow ? 'TRUE' : 'FALSE');

    if (action === 'submit_final') {
      sheet.getRange(rowNum, colIdx['submitted_at']).setValue(now);
    }

    // 若有新上傳 Logo，存至受限制 Drive 資料夾
    if (d.logo_data_url) {
      const savedLogo = _saveDataUrlToDrive(d.logo_data_url, d.logo_filename || 'logo.png', id + '_logo');
      if (savedLogo) {
        sheet.getRange(rowNum, colIdx['Logo檔案ID']).setValue(savedLogo.fileId);
        sheet.getRange(rowNum, colIdx['Logo檔名']).setValue(savedLogo.name);
      }
    }

    // 若有上傳美編用向量原檔 (.ai/.eps/.pdf)，另存連結供美編取用
    if (d.vector_data_url) {
      const savedVec = _saveDataUrlToDrive(d.vector_data_url, d.vector_filename || 'vector.ai', id + '_vector');
      if (savedVec) {
        sheet.getRange(rowNum, colIdx['備用向量原檔連結']).setValue(savedVec.url);
      }
    }

    return _jsonOut({
      ok: true,
      portal_status: nextStatus,
      updated_at: now,
      submitted_at: action === 'submit_final' ? now : '',
    });
  } catch (err) {
    return _jsonOut({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}
