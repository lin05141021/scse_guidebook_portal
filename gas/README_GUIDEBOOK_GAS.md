# 2027 SCSE 大會手冊即時預覽前台 — Google Apps Script 部署指南

## 為什麼這樣設計？
- **零預算、不休眠、免開本機電腦**：純靜態網頁部署在 GitHub Pages / Cloudflare Pages，所有資料透過 GAS 寫入**受限制（不公開）**的 Google Sheet 與 Google Drive。
- **絕不外洩他家廠商名單**：前端靜態檔案完全不含任何廠商名單或 Token，每次僅依 `?id=流水號&token=編修碼` 向 GAS 讀取該家單筆資料。
- **併發安全**：GAS 全面啟用 `LockService.getScriptLock()` 排隊鎖 ＋ `updated_at` 樂觀鎖。

---

## 部署步驟（5 分鐘完成）

1. 開啟 Google Drive 中的受限制試算表《2027 智慧城市展_大會手冊專用排版總表》，點選上方 **「擴充功能 ＞ Apps Script」**。
2. 清空預設 `Code.gs`，完整貼上本資料夾內的 `Code.gs` 並存檔。
3. 前往左側 **「專案設定（齒輪圖示）＞ 指令碼屬性」**，新增四筆屬性：
   - `SHEET_ID`：該 Google Sheet 網址 `/d/.../` 中間那串 ID
   - `SHEET_NAME`：分頁名稱（預設 `大會手冊排版總表`）
   - `LOGO_FOLDER_ID`：Google Drive 存放廠商 Logo 的受限制資料夾 ID
   - `ADMIN_UNLOCK_SECRET`：自訂 24 碼以上隨機密碼（同時填入 Streamlit Secrets 的 `[guidebook_portal].admin_unlock_secret`，**絕對不可放進 GitHub 前端程式碼**）
4. 點右上角 **「部署 ＞ 新增部署作業」**：
   - 類型選 **「網頁應用程式」**
   - 執行身分選 **「我」**
   - 誰可以存取選 **「所有人」**（因程式內已透過 `id + token` 與 `ADMIN_UNLOCK_SECRET` 雙重驗證）
5. 複製部署完成後的 `https://script.google.com/macros/s/.../exec` 網址：
   - 填入 `guidebook_portal/assets/app.js` 頂部的 `DEFAULT_GAS_WEB_APP_URL`
   - 同時填入 Streamlit Secrets 的 `[guidebook_portal].gas_web_app_url`
6. 將 `guidebook_portal/` 推送至獨立 GitHub Repo 並開啟 GitHub Pages 即可上線！
