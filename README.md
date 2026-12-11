# 2027 SCSE 大會手冊參展商即時預覽與校稿前台 (`guidebook_portal`)

獨立靜態網頁專案，專供部署於 **GitHub Pages** 或 **Cloudflare Pages**（零預算、免開本機、千人開啟不卡頓）。

## 核心特性
1. **CSS 嚴格隔離與固定版心**：預覽卡片獨立放於 `preview-card.html` (`<iframe>`)，鎖死印刷像素 `794 × 1123 px`，外層使用 `ResizeObserver` 等比例縮放，確保手機、筆電與正式印刷折行 100% 一致。
2. **雙向溢位檢測鎖定送出**：`.copy-zone` 禁用捲軸，於輸入、換 Logo、載入草稿、`document.fonts.ready` 四大時機重算溢位；超出時顯示紅色警戒線並鎖定「確認送出定稿」按鈕。
3. **雙層暫存與併發防護**：打字即時備份 `localStorage`，按下「暫存草稿」或「確認送出定稿」才透過 `gas/Code.gs`（`LockService` ＋ `updated_at` 樂觀鎖）寫入受限制 Google Sheet。
4. **資安底線**：本 Repo 嚴禁放置全體參展商名單、電話、Token 或後台解鎖密鑰。

## 本機快速體驗
啟動靜態伺服器後開啟 `http://127.0.0.1:8098/?demo=1` 即可於離線展示模式測試即時排版、超框紅線鎖定、Logo 300 DPI 檢核與高清 PNG 下載。
