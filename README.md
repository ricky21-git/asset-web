# 資產總覽網頁（asset-web）

純靜態網頁，用 Google 登入後直接讀取後端匯出的 Google 試算表，顯示總覽、趨勢、銀行、信用卡、投資。
家裡電腦關機時也看得到「最後一次匯出」的資料。

```
bank-scraper-api（每小時資產快照）──► Google 試算表「資產總覽」──► asset-web（瀏覽器內讀取）
```

## 一、Google Cloud 設定（只做一次）

1. 到 <https://console.cloud.google.com/> 建立新專案（例如 `asset-sync`）。
2. 「API 和服務 → 程式庫」啟用 **Google Sheets API**。
3. 「OAuth 同意畫面」：使用者類型選「外部」，填應用程式名稱與你的 Email。
   - **發布狀態要按「發布應用程式」改成「正式版」**。停在「測試」的話，後端的 refresh token 7 天就失效、匯出會中斷。
   - 只有你自己用，不需要送審；登入時看到「Google 尚未驗證這個應用程式」，按「進階 → 前往」即可。
4. 「憑證 → 建立憑證 → OAuth 用戶端 ID」，建立**兩個**：
   - **電腦版應用程式**：給後端用，把用戶端 ID / 密碼填進 `bank-scraper-api/.env` 的 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`。
   - **網頁應用程式**：給這個網頁用，「已授權的 JavaScript 來源」加上網頁網址（例如 `https://<你的帳號>.github.io`，本機測試加 `http://localhost:8080`）。

## 二、後端：授權並建立試算表

```bash
cd bank-scraper-api
node scripts/google-sheets-setup.js <APP 登入帳號>
```

瀏覽器會跳出 Google 授權（只要求「存取本程式建立的檔案」），完成後腳本會：
建立「資產總覽」試算表 → 把 refresh token 與試算表 ID 寫入 `.env` → 先匯出一次。
之後重啟後端，每小時資產快照完成後就會自動覆寫試算表。

## 三、網頁

1. 編輯 `config.js`，填入「網頁應用程式」的 `clientId` 與上一步印出的 `sheetId`。
2. 本機測試：在 `asset-web` 資料夾執行 `npx serve -l 8080`，開 <http://localhost:8080>。
3. 上線：建一個**只放這個資料夾**的 GitHub repo，開啟 GitHub Pages。
   不要用主專案 repo，避免把後端程式與歷史紀錄一起公開。

## 加入手機主畫面

- **Android（Chrome）**：開網頁 → 右上角 ⋮ →「加到主畫面」或「安裝應用程式」。
- **iPhone（Safari）**：開網頁 → 下方分享鍵 →「加入主畫面」。

之後從主畫面圖示開啟會以全螢幕顯示，跟 App 一樣。

## 安全說明

- 試算表保持「限制存取」，**不要**開「知道連結的人可檢視」或「發布到網路」。
- 網頁沒有後端，只在瀏覽器內用你的 Google 登入權杖讀取；權杖存在分頁的 sessionStorage，一小時失效，關掉分頁就清除。
- 匯出內容不含交易明細、登入帳密；帳號與卡號只保留末 4 碼。
- `clientId`、`sheetId` 不是密碼，但只有你的 Google 帳號讀得到該試算表。
