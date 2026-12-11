/* ============================================================================
   app.js — 2027 SCSE 大會手冊參展商即時預覽前台主控腳本
   ----------------------------------------------------------------------------
   ★ 資安與架構規範（2026-12-11 定案）：
     • 嚴禁在前端靜態檔案打包全體參展商名單或任何他家廠商 Token。
     • 每次僅依網址 `?id=流水號&token=隨機碼` 向 Google Apps Script 取得單家資料。
     • 打字過程僅寫入 localStorage 備份（絕不每打一字就打 GAS）；僅於按下「暫存草稿」或
       「確認送出定稿」時呼叫 GAS，並附帶 updated_at 樂觀鎖與 3 次自動重試。
     • 預覽卡片嚴格隔離於 <iframe src="preview-card.html">，外層以 ResizeObserver 等比縮放，
       並在 iframe 內執行未縮放雙向溢位檢測；超框時自動鎖住「確認送出定稿」按鈕。
   ============================================================================ */

(function () {
  'use strict';

  // 部署至正式環境時，請將此處填入 GAS Web App 的 /exec 網址（亦可透過網址參數 ?gas=... 覆寫）
  // 留空時，開啟 ?demo=1 可直接進入離線預覽展示模式測試排版、超框鎖定與 PNG 下載。
  const DEFAULT_GAS_WEB_APP_URL = '';

  const CARD_BASE_W = 794;
  const CARD_BASE_H = 1123;
  const MAX_LOGO_BYTES = 2 * 1024 * 1024;   // 2 MB
  const MAX_VECTOR_BYTES = 8 * 1024 * 1024; // 8 MB

  // Emoji 與 Word 隱形控制字元偵測（避免正式送印 PDF 出現豆腐方塊 □）
  const BAD_CHARS_RE = /[\u200B-\u200F\u2028\u2029\uFEFF\u00AD]|\p{Extended_Pictographic}/gu;

  const state = {
    gasUrl: DEFAULT_GAS_WEB_APP_URL,
    demoMode: false,
    serial_no: '',
    token: '',
    booth_no: '待定',
    domain: '2027 SCSE / NZCE',
    portal_status: 'NOT_STARTED', // NOT_STARTED | DRAFT | SUBMITTED
    updated_at: '',
    submitted_at: '',
    logo_data_url: '',
    logo_filename: '',
    logo_dirty: false,
    vector_filename: '',
    vector_data_url: '',
    vector_url: '',
    vector_dirty: false,
    isOverflow: false,
    vOverflow: 0,
    hOverflow: 0,
    approxLines: 0,
    expandedHeight: CARD_BASE_H,
    iframeReady: false,
    saving: false,
  };

  // DOM 參考
  const el = {
    modeBadge: document.getElementById('modeBadge'),
    headerActions: document.getElementById('headerActions'),
    statusPill: document.getElementById('statusPill'),
    statusLabel: document.getElementById('statusLabel'),
    btnSaveDraft: document.getElementById('btnSaveDraft'),
    btnSubmitFinal: document.getElementById('btnSubmitFinal'),
    btnDownloadPng: document.getElementById('btnDownloadPng'),
    btnDownloadPdf: document.getElementById('btnDownloadPdf'),
    globalBanner: document.getElementById('globalBanner'),
    globalBannerText: document.getElementById('globalBannerText'),
    btnBannerAction: document.getElementById('btnBannerAction'),
    accessGate: document.getElementById('accessGate'),
    gateSerial: document.getElementById('gateSerial'),
    gateToken: document.getElementById('gateToken'),
    btnGateOpen: document.getElementById('btnGateOpen'),
    btnGateDemo: document.getElementById('btnGateDemo'),
    workspaceGrid: document.getElementById('workspaceGrid'),
    metaSerial: document.getElementById('metaSerial'),
    metaBooth: document.getElementById('metaBooth'),
    metaDomain: document.getElementById('metaDomain'),
    localBackupState: document.getElementById('localBackupState'),
    sanitizerBanner: document.getElementById('sanitizerBanner'),
    sanitizerText: document.getElementById('sanitizerText'),
    btnCleanChars: document.getElementById('btnCleanChars'),
    fCompanyZh: document.getElementById('fCompanyZh'),
    fCompanyEn: document.getElementById('fCompanyEn'),
    fPhone: document.getElementById('fPhone'),
    fWebsite: document.getElementById('fWebsite'),
    fVideoUrl: document.getElementById('fVideoUrl'),
    fLogoFile: document.getElementById('fLogoFile'),
    btnClearLogo: document.getElementById('btnClearLogo'),
    logoFeedback: document.getElementById('logoFeedback'),
    fVectorFile: document.getElementById('fVectorFile'),
    vectorFeedback: document.getElementById('vectorFeedback'),
    fIntroZh: document.getElementById('fIntroZh'),
    fProductZh: document.getElementById('fProductZh'),
    fIntroEn: document.getElementById('fIntroEn'),
    fProductEn: document.getElementById('fProductEn'),
    cntIntroZh: document.getElementById('cntIntroZh'),
    cntProductZh: document.getElementById('cntProductZh'),
    cntIntroEn: document.getElementById('cntIntroEn'),
    cntProductEn: document.getElementById('cntProductEn'),
    chkExpandOverflow: document.getElementById('chkExpandOverflow'),
    overflowStatusBar: document.getElementById('overflowStatusBar'),
    overflowStatusText: document.getElementById('overflowStatusText'),
    overflowPxDetail: document.getElementById('overflowPxDetail'),
    previewStage: document.getElementById('previewStage'),
    previewScaleShell: document.getElementById('previewScaleShell'),
    previewIframe: document.getElementById('previewIframe'),
    lastSavedLabel: document.getElementById('lastSavedLabel'),
  };

  function showBanner(type, text, actionLabel, onAction) {
    el.globalBanner.className = `alert-banner is-visible alert-banner--${type}`;
    el.globalBannerText.textContent = text;
    if (actionLabel && typeof onAction === 'function') {
      el.btnBannerAction.style.display = 'inline-flex';
      el.btnBannerAction.textContent = actionLabel;
      el.btnBannerAction.onclick = onAction;
    } else {
      el.btnBannerAction.style.display = 'none';
      el.btnBannerAction.onclick = null;
    }
  }

  function hideBanner() {
    el.globalBanner.className = 'alert-banner';
  }

  function localKey() {
    return `scse2027_gb_draft_${state.serial_no || 'demo'}`;
  }

  function collectFormPayload() {
    return {
      serial_no: state.serial_no,
      booth_no: state.booth_no,
      domain: state.domain,
      company_name_zh: el.fCompanyZh.value.trim(),
      company_name_en: el.fCompanyEn.value.trim(),
      phone: el.fPhone.value.trim(),
      website: el.fWebsite.value.trim(),
      video_url: el.fVideoUrl.value.trim(),
      intro_zh: el.fIntroZh.value,
      product_zh: el.fProductZh.value,
      intro_en: el.fIntroEn.value,
      product_en: el.fProductEn.value,
      logo_data_url: state.logo_data_url,
      logo_filename: state.logo_filename,
    };
  }

  function countZhChars(str) {
    return String(str || '').replace(/\s+/g, '').length;
  }

  function countEnWords(str) {
    const cleaned = String(str || '').trim();
    if (!cleaned) return 0;
    return cleaned.split(/\s+/).filter(Boolean).length;
  }

  function updateCountersAndSanitizer() {
    el.cntIntroZh.textContent = `${countZhChars(el.fIntroZh.value)} 字（建議約 120~250 字，以右側不超框為準）`;
    el.cntProductZh.textContent = `${countZhChars(el.fProductZh.value)} 字（建議約 120~250 字）`;
    el.cntIntroEn.textContent = `${countEnWords(el.fIntroEn.value)} words（建議約 60~120 words）`;
    el.cntProductEn.textContent = `${countEnWords(el.fProductEn.value)} words（建議約 60~120 words）`;

    const allText = [
      el.fCompanyZh.value,
      el.fCompanyEn.value,
      el.fIntroZh.value,
      el.fProductZh.value,
      el.fIntroEn.value,
      el.fProductEn.value,
    ].join('\n');
    const matches = allText.match(BAD_CHARS_RE);
    if (matches && matches.length > 0) {
      el.sanitizerBanner.classList.add('is-visible');
      el.sanitizerText.textContent = `偵測到 ${matches.length} 個 Emoji 或 Word 隱形控制字元，正式送印 PDF 可能變為方塊 □，建議先清除。`;
    } else {
      el.sanitizerBanner.classList.remove('is-visible');
    }
  }

  function cleanAllBadChars() {
    [el.fCompanyZh, el.fCompanyEn, el.fIntroZh, el.fProductZh, el.fIntroEn, el.fProductEn].forEach((node) => {
      node.value = node.value.replace(BAD_CHARS_RE, '');
    });
    handleFormInput();
  }

  function saveLocalBackup() {
    if (state.portal_status === 'SUBMITTED') return;
    try {
      const snap = {
        ...collectFormPayload(),
        saved_at: new Date().toISOString(),
        cloud_updated_at: state.updated_at,
      };
      localStorage.setItem(localKey(), JSON.stringify(snap));
      const hhmm = new Date().toTimeString().slice(0, 5);
      el.localBackupState.textContent = `本機草稿已備份（${hhmm}）`;
    } catch (_err) {
      el.localBackupState.textContent = '本機備份空間不足（請直接按上方暫存草稿）';
    }
  }

  function pushToIframe() {
    if (!state.iframeReady || !el.previewIframe.contentWindow) return;
    el.previewIframe.contentWindow.postMessage({
      type: 'RENDER_DATA',
      payload: collectFormPayload(),
    }, '*');
  }

  function updateStageScale() {
    const availW = Math.max(260, el.previewStage.clientWidth - 24);
    const scale = Math.min(1, availW / CARD_BASE_W);
    const cardH = el.chkExpandOverflow.checked ? Math.max(CARD_BASE_H, state.expandedHeight) : CARD_BASE_H;
    el.previewIframe.style.height = `${cardH}px`;
    el.previewIframe.style.transform = `scale(${scale})`;
    el.previewScaleShell.style.width = `${Math.round(CARD_BASE_W * scale)}px`;
    el.previewScaleShell.style.height = `${Math.round(cardH * scale)}px`;
  }

  function updateReadOnlyAndButtons() {
    const isSubmitted = state.portal_status === 'SUBMITTED';
    const inputs = [
      el.fCompanyZh, el.fCompanyEn, el.fPhone, el.fWebsite, el.fVideoUrl,
      el.fIntroZh, el.fProductZh, el.fIntroEn, el.fProductEn,
      el.fLogoFile, el.fVectorFile,
    ];
    inputs.forEach((n) => { n.disabled = isSubmitted; });
    el.btnClearLogo.style.display = (!isSubmitted && state.logo_data_url) ? 'inline-flex' : 'none';

    if (isSubmitted) {
      el.statusPill.className = 'status-pill is-submitted';
      el.statusLabel.textContent = '已送出定稿（鎖定）';
      el.btnSaveDraft.disabled = true;
      el.btnSubmitFinal.disabled = true;
    } else if (state.portal_status === 'DRAFT') {
      el.statusPill.className = 'status-pill is-draft';
      el.statusLabel.textContent = '暫存草稿中';
      el.btnSaveDraft.disabled = state.saving;
      el.btnSubmitFinal.disabled = state.saving || state.isOverflow;
    } else {
      el.statusPill.className = 'status-pill';
      el.statusLabel.textContent = '編輯中（尚未暫存）';
      el.btnSaveDraft.disabled = state.saving;
      el.btnSubmitFinal.disabled = state.saving || state.isOverflow;
    }

    if (state.updated_at) {
      el.lastSavedLabel.textContent = `雲端更新：${state.updated_at}`;
    }
  }

  function handleFormInput() {
    updateCountersAndSanitizer();
    saveLocalBackup();
    pushToIframe();
  }

  // Logo 上傳檢核（<= 2MB、解析度 >= 1200px 提醒、長寬比異常警示）
  function handleLogoUpload(file) {
    if (!file) return;
    if (file.size > MAX_LOGO_BYTES) {
      el.logoFeedback.className = 'upload-warn';
      el.logoFeedback.textContent = `檔案過大（${(file.size / 1024 / 1024).toFixed(2)} MB），請壓縮至 2 MB 以內後重新上傳。`;
      el.fLogoFile.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const probe = new Image();
      probe.onload = () => {
        const w = probe.naturalWidth || 0;
        const h = probe.naturalHeight || 0;
        const ratio = h > 0 ? w / h : 1;
        const warns = [];
        if (!file.name.toLowerCase().endsWith('.svg') && w > 0 && w < 1200) {
          warns.push(`目前寬度 ${w} px（建議 ≥ 1200 px 以符合 300 DPI 實體印刷品質）`);
        }
        if (ratio > 6 || ratio < 0.2) {
          warns.push(`長寬比偏極端（${w}×${h}），印刷呈現可能偏細小`);
        }
        state.logo_data_url = dataUrl;
        state.logo_filename = file.name;
        state.logo_dirty = true;
        el.btnClearLogo.style.display = 'inline-flex';
        if (warns.length > 0) {
          el.logoFeedback.className = 'upload-warn';
          el.logoFeedback.textContent = `已載入 ${file.name}（${w}×${h}）｜提醒：${warns.join('；')}`;
        } else {
          el.logoFeedback.className = 'upload-ok';
          el.logoFeedback.textContent = `已載入高解析 Logo：${file.name}（${w}×${h} px）`;
        }
        handleFormInput();
      };
      probe.onerror = () => {
        el.logoFeedback.className = 'upload-warn';
        el.logoFeedback.textContent = '無法解析圖片內容，請改上傳標準 PNG / JPG / SVG 檔案。';
      };
      probe.src = dataUrl;
    };
    reader.readAsDataURL(file);
  }

  function handleVectorUpload(file) {
    if (!file) return;
    if (file.size > MAX_VECTOR_BYTES) {
      el.vectorFeedback.className = 'upload-warn';
      el.vectorFeedback.textContent = `向量原檔超過 8 MB 上限，請縮小或改由 Email 提供美編。`;
      el.fVectorFile.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.vector_filename = file.name;
      state.vector_data_url = String(reader.result || '');
      state.vector_dirty = true;
      el.vectorFeedback.className = 'upload-ok';
      el.vectorFeedback.textContent = `已選取向量原檔：${file.name}（將於按下暫存或送出時同步上傳雲端）`;
    };
    reader.readAsDataURL(file);
  }

  // 帶 3 次指數退避重試之 GAS 呼叫器（防免費 GAS 30 併發瞬時忙碌）
  async function callGasWithRetry(url, fetchOpts, maxAttempts = 3) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const resp = await fetch(url, fetchOpts);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = await resp.json();
        return json;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 700 * attempt));
        }
      }
    }
    throw lastErr || new Error('連線雲端服務失敗');
  }

  function applyRecordToForm(rec) {
    state.serial_no = String(rec.serial_no || state.serial_no || '');
    state.booth_no = String(rec.booth_no || '待定');
    state.domain = String(rec.domain || '2027 SCSE / NZCE');
    state.portal_status = String(rec.portal_status || 'NOT_STARTED').toUpperCase();
    state.updated_at = String(rec.updated_at || '');
    state.submitted_at = String(rec.submitted_at || '');
    state.logo_data_url = String(rec.logo_data_url || '');
    state.logo_filename = String(rec.logo_filename || '');
    state.vector_url = String(rec.vector_logo_url || '');

    el.metaSerial.textContent = state.serial_no || '—';
    el.metaBooth.textContent = state.booth_no || '待定';
    el.metaDomain.textContent = state.domain || '—';

    el.fCompanyZh.value = String(rec.company_name_zh || '');
    el.fCompanyEn.value = String(rec.company_name_en || '');
    el.fPhone.value = String(rec.phone || '');
    el.fWebsite.value = String(rec.website || '');
    el.fVideoUrl.value = String(rec.video_url || '');
    el.fIntroZh.value = String(rec.intro_zh || '');
    el.fProductZh.value = String(rec.product_zh || '');
    el.fIntroEn.value = String(rec.intro_en || '');
    el.fProductEn.value = String(rec.product_en || '');

    if (state.vector_url) {
      el.vectorFeedback.className = 'upload-ok';
      el.vectorFeedback.textContent = '雲端已存有美編用向量原檔（如需更換可重新選檔）。';
    }

    // 檢查是否有較新的本機斷網暫存草稿（僅於未定稿時提示還原）
    if (state.portal_status !== 'SUBMITTED') {
      try {
        const rawLocal = localStorage.getItem(localKey());
        if (rawLocal) {
          const parsed = JSON.parse(rawLocal);
          if (parsed && parsed.saved_at && (!state.updated_at || parsed.saved_at > state.updated_at)) {
            showBanner(
              'info',
              `偵測到本機於 ${parsed.saved_at.slice(0, 16).replace('T', ' ')} 有尚未上傳雲端的暫存草稿，是否還原？`,
              '還原本機草稿',
              () => {
                el.fCompanyZh.value = parsed.company_name_zh || el.fCompanyZh.value;
                el.fCompanyEn.value = parsed.company_name_en || el.fCompanyEn.value;
                el.fPhone.value = parsed.phone || el.fPhone.value;
                el.fWebsite.value = parsed.website || el.fWebsite.value;
                el.fVideoUrl.value = parsed.video_url || el.fVideoUrl.value;
                el.fIntroZh.value = parsed.intro_zh || el.fIntroZh.value;
                el.fProductZh.value = parsed.product_zh || el.fProductZh.value;
                el.fIntroEn.value = parsed.intro_en || el.fIntroEn.value;
                el.fProductEn.value = parsed.product_en || el.fProductEn.value;
                if (parsed.logo_data_url) {
                  state.logo_data_url = parsed.logo_data_url;
                  state.logo_dirty = true;
                }
                hideBanner();
                handleFormInput();
              }
            );
          }
        }
      } catch (_e) {}
    } else {
      showBanner(
        'ok',
        `貴司手冊資料已於 ${state.submitted_at || state.updated_at} 送出定稿並鎖定。您仍可隨時下載高畫質 PNG 或 PDF 留存；如需異動請聯繫展務窗口開啟重編。`
      );
    }

    el.accessGate.style.display = 'none';
    el.headerActions.style.display = 'flex';
    el.workspaceGrid.style.display = 'grid';

    updateCountersAndSanitizer();
    updateReadOnlyAndButtons();
    pushToIframe();
    updateStageScale();
  }

  async function saveToCloud(mode) {
    if (state.saving) return;
    const isFinal = mode === 'submit_final';

    if (isFinal) {
      if (state.isOverflow) {
        showBanner('danger', '內容超出印刷排版框線，請精簡中英文介紹至綠色「排版檢核通過」後再送出定稿。');
        return;
      }
      const requiredMissing = [];
      if (!el.fCompanyZh.value.trim()) requiredMissing.push('公司中文全銜');
      if (!el.fCompanyEn.value.trim()) requiredMissing.push('公司英文全銜');
      if (!el.fIntroZh.value.trim()) requiredMissing.push('中文公司介紹');
      if (!el.fProductZh.value.trim()) requiredMissing.push('中文產品介紹');
      if (!el.fIntroEn.value.trim()) requiredMissing.push('英文公司介紹');
      if (!el.fProductEn.value.trim()) requiredMissing.push('英文產品介紹');
      if (requiredMissing.length > 0) {
        showBanner('warn', `送出定稿前請先填寫必填欄位：${requiredMissing.join('、')}`);
        return;
      }
      const okConfirm = window.confirm(
        '確認送出定稿？\n\n送出後頁面將轉為唯讀鎖定以利展務送印；若後續需修改，請聯繫展務人員於後台「退回暫存」。'
      );
      if (!okConfirm) return;
    }

    if (state.demoMode || !state.gasUrl) {
      const nowIso = new Date().toISOString().slice(0, 19).replace('T', ' ');
      state.updated_at = nowIso;
      if (isFinal) {
        state.portal_status = 'SUBMITTED';
        state.submitted_at = nowIso;
        showBanner('ok', '【展示模式】已模擬送出定稿並鎖定唯讀（正式部署串接 GAS 後即同步寫入 Google Sheet）。', '解除展示鎖定', () => {
          state.portal_status = 'DRAFT';
          hideBanner();
          updateReadOnlyAndButtons();
        });
      } else {
        state.portal_status = 'DRAFT';
        showBanner('ok', `【展示模式】草稿已暫存於瀏覽器（${nowIso}）。`);
      }
      saveLocalBackup();
      updateReadOnlyAndButtons();
      return;
    }

    state.saving = true;
    updateReadOnlyAndButtons();
    showBanner('info', isFinal ? '正在送出定稿並寫入雲端總表，請稍候...' : '正在暫存草稿至雲端總表，請稍候...');

    try {
      const bodyPayload = {
        action: isFinal ? 'submit_final' : 'save_draft',
        id: state.serial_no,
        token: state.token,
        expected_updated_at: state.updated_at,
        is_overflow: state.isOverflow,
        data: {
          ...collectFormPayload(),
          logo_data_url: state.logo_dirty ? state.logo_data_url : '',
          logo_filename: state.logo_dirty ? state.logo_filename : '',
          vector_data_url: state.vector_dirty ? state.vector_data_url : '',
          vector_filename: state.vector_dirty ? state.vector_filename : '',
        },
      };

      const res = await callGasWithRetry(state.gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // 避開 GAS CORS preflight
        body: JSON.stringify(bodyPayload),
      }, 3);

      if (!res || !res.ok) {
        if (res && res.code === 'CONFLICT') {
          showBanner(
            'danger',
            `偵測到貴司另一位同事已於 ${res.cloud_updated_at || '稍早'} 更新雲端資料！為避免覆蓋對方修改，請先重新載入最新雲端版本確認。`,
            '重新載入最新雲端資料',
            () => window.location.reload()
          );
        } else {
          showBanner('danger', `儲存失敗：${(res && res.error) || '請稍後再試（多人同時送出時系統會自動排隊）'}`);
        }
        return;
      }

      state.portal_status = res.portal_status || (isFinal ? 'SUBMITTED' : 'DRAFT');
      state.updated_at = res.updated_at || new Date().toISOString().slice(0, 19).replace('T', ' ');
      if (isFinal) state.submitted_at = res.submitted_at || state.updated_at;
      state.logo_dirty = false;
      state.vector_dirty = false;
      try { localStorage.removeItem(localKey()); } catch (_e) {}

      if (isFinal) {
        showBanner('ok', `定稿已成功送出（${state.submitted_at}）！本頁已鎖定，您仍可隨時下載校稿 PNG 或 PDF 留存。`);
      } else {
        showBanner('ok', `草稿已成功暫存至雲端（${state.updated_at}），換台電腦或轉寄本專屬連結給同事皆可接續編輯。`);
      }
    } catch (err) {
      showBanner('danger', `連線雲端失敗（已自動重試 3 次）：${err.message}。您的內容已安全保存在本機瀏覽器，請稍候數秒再按一次。`);
    } finally {
      state.saving = false;
      updateReadOnlyAndButtons();
    }
  }

  // 下載高畫質校稿 PNG（於未縮放之原始 794×1123 節點執行 pixelRatio: 3 渲染）
  async function downloadHighResPng() {
    const iframeDoc = el.previewIframe.contentDocument;
    if (!iframeDoc) return;
    const pageEl = iframeDoc.getElementById('guidebookPage');
    if (!pageEl) return;

    const prevExpand = el.chkExpandOverflow.checked;
    if (prevExpand) {
      el.chkExpandOverflow.checked = false;
      el.previewIframe.contentWindow.postMessage({ type: 'SET_EXPANDED', payload: false }, '*');
    }

    el.btnDownloadPng.disabled = true;
    el.btnDownloadPng.textContent = '產生高清 PNG 中...';
    try {
      if (window.htmlToImage && typeof window.htmlToImage.toPng === 'function') {
        const dataUrl = await window.htmlToImage.toPng(pageEl, {
          width: CARD_BASE_W,
          height: CARD_BASE_H,
          pixelRatio: 3,
          cacheBust: true,
          backgroundColor: '#FFFFFF',
          style: { transform: 'none', margin: '0' },
        });
        const a = document.createElement('a');
        const safeName = (el.fCompanyZh.value.trim() || state.serial_no || 'guidebook').replace(/[\\/:*?"<>|]/g, '_');
        a.download = `2027_SCSE_大會手冊校稿_${state.booth_no}_${safeName}.png`;
        a.href = dataUrl;
        a.click();
      } else {
        showBanner('warn', '高解析轉圖套件尚未載入完成，請稍候兩秒再點一次，或改用「列印 / 存成 PDF」。');
      }
    } catch (err) {
      showBanner('warn', `產生 PNG 時發生問題（${err.message}），請改點「列印 / 存成 PDF」存檔留存。`);
    } finally {
      el.btnDownloadPng.disabled = false;
      el.btnDownloadPng.textContent = '下載校稿 PNG';
      if (prevExpand) {
        el.chkExpandOverflow.checked = true;
        el.previewIframe.contentWindow.postMessage({ type: 'SET_EXPANDED', payload: true }, '*');
      }
    }
  }

  function loadDemoVendor() {
    state.demoMode = true;
    el.modeBadge.textContent = '離線展示模式';
    applyRecordToForm({
      serial_no: '0001',
      booth_no: 'P303',
      domain: '智慧治理 / AI 應用',
      portal_status: 'DRAFT',
      updated_at: '2026-12-11 15:00',
      company_name_zh: '中華電信股份有限公司',
      company_name_en: 'Chunghwa Telecom Co., Ltd.',
      phone: '0800-080-123',
      website: 'www.cht.com.tw',
      video_url: 'https://www.youtube.com/watch?v=example',
      intro_zh: '中華電信為台灣具代表性之綜合電信與智慧資通訊服務業者，以 5G、全光網路與 AI 算力為核心，攜手各縣市政府與產業夥伴推動智慧交通、智慧醫療、智慧安防及淨零永續轉型。',
      product_zh: '本次展出「AI 城市治理中樞平台」、「智慧交通號誌即時調控系統」與「企業碳盤查暨能源管理雲」，整合高速低延遲專網與邊緣運算，協助公私部門落實數位與淨零雙軸轉型。',
      intro_en: 'Chunghwa Telecom is Taiwan’s leading integrated telecom and ICT service provider, empowering smart governance, smart mobility, healthcare, and net-zero initiatives through 5G, optical networks, and sovereign AI infrastructure.',
      product_en: 'Featuring our AI Urban Governance Hub, Real-Time Smart Traffic Control System, and Enterprise Carbon & Energy Management Cloud designed to accelerate dual digital and green transformation.',
    });
    showBanner('info', '目前為離線展示模式：可直接修改左側文字、測試超框紅線與定稿鎖定，或上傳 Logo 體驗即時預覽。');
  }

  async function init() {
    const params = new URLSearchParams(window.location.search);
    const id = (params.get('id') || '').trim();
    const token = (params.get('token') || '').trim();
    const gasOverride = (params.get('gas') || '').trim();
    const isDemo = params.get('demo') === '1';

    if (gasOverride) {
      state.gasUrl = gasOverride;
    }

    // 監聽來自隔離 iframe 的高度與雙向溢位回報
    window.addEventListener('message', (ev) => {
      const msg = ev.data || {};
      if (msg.type === 'PREVIEW_READY') {
        state.iframeReady = true;
        pushToIframe();
      } else if (msg.type === 'PREVIEW_METRICS') {
        const m = msg.payload || {};
        state.isOverflow = Boolean(m.isOverflow);
        state.vOverflow = Number(m.vOverflow || 0);
        state.hOverflow = Number(m.hOverflow || 0);
        state.approxLines = Number(m.approxLines || 0);
        state.expandedHeight = Number(m.expandedHeight || CARD_BASE_H);

        if (state.isOverflow) {
          el.overflowStatusBar.className = 'overflow-status-bar is-overflow';
          el.overflowStatusText.textContent = state.vOverflow > 0
            ? `已超出排版框 ${state.vOverflow} px（約 ${state.approxLines} 行），超出部分不會印出，已暫時鎖定送出定稿。`
            : `偵測到水平超框 ${state.hOverflow} px，請檢查長網址或長單字。`;
          el.overflowPxDetail.textContent = `框內 ${m.scrollH} / 可容納 ${Math.max(0, (m.clientH || 0) - 12)} px`;
        } else {
          el.overflowStatusBar.className = 'overflow-status-bar is-ok';
          el.overflowStatusText.textContent = '排版檢核通過：所有文字皆安全落於印刷版心內（預留 12 px 安全緩衝）。';
          const remain = Math.max(0, (m.clientH || 0) - 12 - (m.scrollH || 0));
          el.overflowPxDetail.textContent = `剩餘安全空間約 ${remain} px`;
        }
        updateReadOnlyAndButtons();
        updateStageScale();
      }
    });

    // ResizeObserver 維持外層舞台與鎖死 794×1123 內層等比例縮放
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => updateStageScale());
      ro.observe(el.previewStage);
    } else {
      window.addEventListener('resize', updateStageScale);
    }

    // 表單事件綁定（輸入僅更新本地預覽與 localStorage，絕不逐字呼叫 GAS）
    [
      el.fCompanyZh, el.fCompanyEn, el.fPhone, el.fWebsite, el.fVideoUrl,
      el.fIntroZh, el.fProductZh, el.fIntroEn, el.fProductEn,
    ].forEach((node) => {
      node.addEventListener('input', handleFormInput);
      node.addEventListener('paste', () => setTimeout(handleFormInput, 30));
    });

    el.fLogoFile.addEventListener('change', (e) => handleLogoUpload(e.target.files && e.target.files[0]));
    el.btnClearLogo.addEventListener('click', () => {
      state.logo_data_url = '';
      state.logo_filename = '';
      state.logo_dirty = true;
      el.fLogoFile.value = '';
      el.logoFeedback.textContent = '';
      el.btnClearLogo.style.display = 'none';
      handleFormInput();
    });
    el.fVectorFile.addEventListener('change', (e) => handleVectorUpload(e.target.files && e.target.files[0]));
    el.btnCleanChars.addEventListener('click', cleanAllBadChars);

    el.chkExpandOverflow.addEventListener('change', () => {
      if (el.previewIframe.contentWindow) {
        el.previewIframe.contentWindow.postMessage({
          type: 'SET_EXPANDED',
          payload: el.chkExpandOverflow.checked,
        }, '*');
      }
      setTimeout(updateStageScale, 40);
    });

    el.btnSaveDraft.addEventListener('click', () => saveToCloud('save_draft'));
    el.btnSubmitFinal.addEventListener('click', () => saveToCloud('submit_final'));
    el.btnDownloadPng.addEventListener('click', downloadHighResPng);
    el.btnDownloadPdf.addEventListener('click', () => {
      if (el.previewIframe.contentWindow) {
        el.previewIframe.contentWindow.postMessage({ type: 'TRIGGER_PRINT' }, '*');
      }
    });

    el.btnGateOpen.addEventListener('click', () => {
      const sid = el.gateSerial.value.trim();
      const tok = el.gateToken.value.trim();
      if (!sid || !tok) {
        showBanner('warn', '請輸入登錄編號與專屬編修碼。');
        return;
      }
      const next = new URL(window.location.href);
      next.searchParams.set('id', sid);
      next.searchParams.set('token', tok);
      next.searchParams.delete('demo');
      window.location.href = next.toString();
    });
    el.btnGateDemo.addEventListener('click', () => {
      hideBanner();
      loadDemoVendor();
    });

    if (isDemo) {
      loadDemoVendor();
      return;
    }

    if (!id || !token) {
      el.accessGate.style.display = 'block';
      return;
    }

    if (!state.gasUrl) {
      showBanner('warn', '尚未設定雲端 GAS 橋接網址，已自動切換為離線展示模式（請依 gas/README_GUIDEBOOK_GAS.md 完成部署）。');
      state.serial_no = id;
      state.token = token;
      loadDemoVendor();
      return;
    }

    // 向 GAS 載入該家單筆資料（絕不載入他家名單）
    state.serial_no = id;
    state.token = token;
    showBanner('info', '正在安全驗證專屬連結並載入貴司大會手冊資料...');
    try {
      const getUrl = `${state.gasUrl}?action=get&id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`;
      const res = await callGasWithRetry(getUrl, { method: 'GET' }, 3);
      if (!res || !res.ok || !res.record) {
        el.accessGate.style.display = 'block';
        el.gateSerial.value = id;
        showBanner('danger', `驗證失敗：${(res && res.error) || '登錄編號或專屬編修碼不正確，請確認信件連結。'}`);
        return;
      }
      hideBanner();
      applyRecordToForm(res.record);
    } catch (err) {
      el.accessGate.style.display = 'block';
      showBanner('danger', `無法連線雲端服務（${err.message}），請稍後重新整理頁面。`);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
