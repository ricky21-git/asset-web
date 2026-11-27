/**
 * 資產總覽網頁：用 Google 登入取得唯讀權限，直接從後端匯出的 Google 試算表讀資料顯示。
 * 不經過任何伺服器，access token 只存在這個分頁（sessionStorage），一小時後失效。
 */
const { clientId, sheetId } = window.ASSET_WEB_CONFIG || {};
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const TABS = ['更新資訊', '每日資產', '銀行帳戶', '信用卡', '投資持股', '券商現金', '貸款', '還款提醒', '同步紀錄'];
const TOKEN_KEY = 'assetWebToken';
const MASK_KEY = 'assetWebMask';

const $ = (id) => document.getElementById(id);
const storage = (store) => ({
    get: (key) => { try { return store.getItem(key); } catch { return null; } },
    set: (key, value) => { try { store.setItem(key, value); } catch { /* 私密模式等情況忽略 */ } },
    remove: (key) => { try { store.removeItem(key); } catch { /* 同上 */ } },
});
const session = storage(window.sessionStorage);
const local = storage(window.localStorage);

let data = null;
let masked = local.get(MASK_KEY) === '1';
let trendDays = 30;
let tokenClient = null;

// ── 格式化 ─────────────────────────────────────────
const MASK = '••••••';
const fmt = (value, digits = 0) => Number(value || 0).toLocaleString('zh-TW', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const money = (value) => (masked ? MASK : fmt(Math.round(value)));
const signed = (value) => (value > 0 ? '+' : value < 0 ? '−' : '') + fmt(Math.abs(value));
const deltaClass = (value) => (value > 0 ? 'up' : value < 0 ? 'down' : '');
const arrow = (value) => (value > 0 ? '▲ ' : value < 0 ? '▼ ' : '');
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sum = (rows, key) => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);

// ── 登入 ───────────────────────────────────────────
const savedToken = () => {
    const saved = JSON.parse(session.get(TOKEN_KEY) || 'null');
    return saved && saved.expiresAt > Date.now() + 60000 ? saved.value : null;
};

const initTokenClient = () => {
    if (tokenClient || !window.google?.accounts?.oauth2) return tokenClient;
    tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPE,
        callback: (response) => {
            if (response.error) { showSignIn(`登入失敗：${response.error}`); return; }
            session.set(TOKEN_KEY, JSON.stringify({ value: response.access_token, expiresAt: Date.now() + response.expires_in * 1000 }));
            load();
        },
        error_callback: (error) => showSignIn(`登入未完成：${error.message || error.type}`),
    });
    return tokenClient;
};

const signIn = () => {
    if (!clientId || !sheetId) { showSignIn('請先在 config.js 填入 clientId 與 sheetId'); return; }
    if (!initTokenClient()) { showSignIn('Google 登入元件還在載入，請稍後再按一次'); return; }
    tokenClient.requestAccessToken({ prompt: '' });
};

// 只清掉這個分頁的 token，不呼叫 Google revoke：網頁與後端在同一個 Cloud 專案，
// revoke 會連後端匯出用的授權一起撤銷，自動同步就會中斷
const signOut = () => {
    session.remove(TOKEN_KEY);
    data = null;
    showSignIn();
};

const showSignIn = (message) => {
    $('signIn').hidden = false;
    $('app').hidden = true;
    ['maskBtn', 'reloadBtn', 'signOutBtn'].forEach((id) => { $(id).hidden = true; });
    $('signInError').hidden = !message;
    $('signInError').textContent = message || '';
};

// ── 讀取試算表 ─────────────────────────────────────
const toObjects = (values = []) => {
    const [header = [], ...rows] = values;
    return rows.map((row) => Object.fromEntries(header.map((key, index) => [key, row[index] ?? ''])));
};

const load = async () => {
    const token = savedToken();
    if (!token) { signIn(); return; }
    $('status').textContent = '讀取中…';
    const get = async (path) => {
        const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}${path}`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (response.status === 401) return null;
        const body = await response.json();
        if (!response.ok) throw new Error(body.error?.message || response.status);
        return body;
    };
    try {
        // 只讀試算表裡已存在的分頁：後端還沒更新、少了新分頁時，其他頁照常顯示
        const meta = await get('?fields=sheets.properties.title');
        if (!meta) { session.remove(TOKEN_KEY); signIn(); return; }
        const titles = meta.sheets.map((sheet) => sheet.properties.title);
        const present = TABS.filter((tab) => titles.includes(tab));
        const params = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE' });
        present.forEach((tab) => params.append('ranges', `'${tab}'`));
        const body = await get(`/values:batchGet?${params}`);
        if (!body) { session.remove(TOKEN_KEY); signIn(); return; }
        data = Object.fromEntries(TABS.map((tab) => [tab, toObjects(body.valueRanges[present.indexOf(tab)]?.values)]));
        $('signIn').hidden = true;
        $('app').hidden = false;
        ['maskBtn', 'reloadBtn', 'signOutBtn'].forEach((id) => { $(id).hidden = false; });
        render();
    } catch (error) {
        showSignIn(`讀取試算表失敗：${error.message}`);
    }
};

// ── 畫面 ───────────────────────────────────────────
const render = () => {
    if (!data) return;
    $('maskBtn').textContent = masked ? '顯示金額' : '隱藏金額';
    const info = Object.fromEntries(data['更新資訊'].map((row) => [row['項目'], row['值']]));
    // 後端每小時匯出一次，超過 2 小時沒更新代表後端沒開或匯出失敗
    const exportedAt = info['最後匯出時間'] ? new Date(`${String(info['最後匯出時間']).replace(' ', 'T')}+08:00`) : null;
    const stale = exportedAt && Date.now() - exportedAt > 2 * 3600000;
    $('status').textContent = exportedAt ? `資料更新於 ${info['最後匯出時間']}${stale ? '（已超過 2 小時未同步，請檢查家中後端）' : ''}` : '';
    $('status').classList.toggle('error', Boolean(stale));
    renderOverview();
    renderTrend();
    renderBanks();
    renderCards();
    renderInvest();
    renderLoans();
    renderSync(exportedAt, stale);
    stagger();
};

/** 每個分頁裡的區塊依出現順序編號，CSS 以 --i 算 animation-delay 做交錯進場 */
const stagger = () => {
    document.querySelectorAll('[data-panel]').forEach((panel) => {
        const blocks = [...panel.querySelectorAll('.reveal, .card')].filter((el) => !el.parentElement.closest('.card'));
        blocks.forEach((el, index) => {
            el.classList.add('reveal');
            el.style.setProperty('--i', Math.min(index, 10));
        });
    });
};

const COMPONENTS = [
    ['台幣存款', '台幣存款', 's1'],
    ['外幣存款(台幣)', '外幣存款', 's2'],
    ['台股市值', '台股', 's3'],
    ['美股市值(台幣)', '美股', 's4'],
    ['台股券商現金', '台股券商現金', 's5'],
    ['美股券商現金(台幣)', '美股券商現金', 's6'],
];

const renderOverview = () => {
    const days = data['每日資產'];
    const latest = days[days.length - 1];
    if (!latest) { $('heroTotal').textContent = '尚無資料'; $('composition').innerHTML = ''; $('statStrip').innerHTML = ''; return; }
    const previous = days[days.length - 2];
    const total = Number(latest['總資產']) || 0;
    $('heroTotal').innerHTML = `<span class="unit">NT$</span>${masked ? MASK : fmt(Math.round(total))}`;
    if (previous) {
        const before = Number(previous['總資產']) || 0;
        const diff = total - before;
        const rate = before ? `${diff >= 0 ? '+' : '−'}${Math.abs(diff / before * 100).toFixed(2)}%` : '';
        $('heroDelta').innerHTML = `${masked ? '' : `<span class="pill ${deltaClass(diff)}">${arrow(diff)}${signed(diff)}</span>`}
            <span class="${deltaClass(diff)}">${rate}</span><span class="muted">較 ${esc(previous['日期'])}</span>`;
    } else {
        $('heroDelta').innerHTML = '';
    }
    renderAllocation(latest);
    renderStrip();
};

/** 資產配置：環圈（區段間留細縫）＋圖例細進度條；滑過區段時中心顯示該類別 */
const renderAllocation = (latest) => {
    const parts = COMPONENTS.map(([key, label, color]) => ({ label, color, value: Number(latest[key]) || 0 })).filter((part) => part.value > 0);
    if (!parts.length) { $('composition').innerHTML = '<p class="muted">沒有資產資料。</p>'; return; }
    const partsTotal = parts.reduce((acc, part) => acc + part.value, 0);
    const share = (part) => part.value / partsTotal * 100;
    const r = 74;
    const circumference = 2 * Math.PI * r;
    const gap = parts.length > 1 ? 4 : 0;
    let offset = 0;
    const arcs = parts.map((part, index) => {
        const length = part.value / partsTotal * circumference;
        const arc = `<circle class="seg-arc" cx="84" cy="84" r="${r}" stroke="var(--${part.color})"
            stroke-dasharray="${Math.max(length - gap, 0.5).toFixed(2)} ${circumference.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}"
            style="--i:${index}" data-label="${esc(part.label)}" data-pct="${share(part).toFixed(1)}"></circle>`;
        offset += length;
        return arc;
    }).join('');
    const top = parts.reduce((a, b) => (b.value > a.value ? b : a));
    const center = (label, pct) => `<div class="value">${pct}<span class="muted">%</span></div><div class="muted">${esc(label)}</div>`;

    $('composition').innerHTML = `
        <div class="donut">
            <svg viewBox="0 0 168 168" role="img" aria-label="資產配置環圈圖">${arcs}</svg>
            <div class="donut-center">${center(top.label, share(top).toFixed(1))}</div>
        </div>
        <div class="legend">${parts.map((part, index) => `
            <div class="legend-row">
                <span class="name"><span class="swatch" style="background:var(--${part.color})"></span>${esc(part.label)}</span>
                <span class="num amount">${money(part.value)}</span>
                <span class="pct">${share(part).toFixed(1)}%</span>
                <span class="bar"><span style="--i:${index};width:${share(part)}%;background:var(--${part.color})"></span></span>
            </div>`).join('')}</div>`;

    const centerEl = $('composition').querySelector('.donut-center');
    const svg = $('composition').querySelector('svg');
    svg.addEventListener('pointerover', (event) => {
        const arc = event.target.closest('.seg-arc');
        if (arc) centerEl.innerHTML = center(arc.dataset.label, arc.dataset.pct);
    });
    svg.addEventListener('pointerleave', () => { centerEl.innerHTML = center(top.label, share(top).toFixed(1)); });
};

/** 總覽下方的裸版數據列：信用卡、投資損益、貸款 */
const renderStrip = () => {
    const pnl = sum(data['投資持股'], '損益(台幣)');
    const active = data['貸款'].filter((row) => row['狀態'] !== '已結清');
    const items = [
        { label: '信用卡已消費', value: money(sum(data['信用卡'], '已使用')), sub: `${data['信用卡'].length} 張卡` },
    ];
    if (data['投資持股'].length) {
        items.push({ label: '投資未實現損益', value: masked ? MASK : signed(Math.round(pnl)), cls: masked ? '' : deltaClass(pnl), sub: `${data['投資持股'].length} 筆持股` });
    }
    if (active.length) {
        items.push({ label: '剩餘貸款', value: money(sum(active, '剩餘本金')), sub: `每月約繳 ${money(sum(active, '月付金'))}` });
    }
    $('statStrip').innerHTML = items.map((item) => `<div>
        <div class="label">${item.label}</div>
        <div class="value ${item.cls || ''}">${item.value}</div>
        <div class="sub">${item.sub}</div></div>`).join('');
};

const renderTrend = (animate = true) => {
    const all = data['每日資產'];
    const cutoff = trendDays ? new Date(Date.now() - trendDays * 86400000).toISOString().slice(0, 10) : '';
    const rows = all.filter((row) => String(row['日期']) >= cutoff);
    drawLineChart($('trendChart'), rows.map((row) => ({ label: String(row['日期']), value: Number(row['總資產']) || 0 })), animate);

    const tableRows = [...rows].reverse();
    $('trendTable').innerHTML = `<table>
        <thead><tr><th>日期</th><th class="num">總資產</th><th class="num">增減</th>
            <th class="num hide-sm">存款</th><th class="num hide-sm">股票</th><th class="num hide-sm">券商現金</th></tr></thead>
        <tbody>${tableRows.map((row, index) => {
            const prior = tableRows[index + 1];
            const diff = prior ? row['總資產'] - prior['總資產'] : 0;
            return `<tr><td>${esc(row['日期'])}</td><td class="num">${money(row['總資產'])}</td>
                <td class="num ${deltaClass(diff)}">${prior && !masked ? signed(diff) : ''}</td>
                <td class="num hide-sm">${money(row['台幣存款'] + row['外幣存款(台幣)'])}</td>
                <td class="num hide-sm">${money(row['台股市值'] + row['美股市值(台幣)'])}</td>
                <td class="num hide-sm">${money(row['台股券商現金'] + row['美股券商現金(台幣)'])}</td></tr>`;
        }).join('')}</tbody></table>`;
};

/** 單一序列折線圖：1.5px 細線＋極淡面積漸層、淡格線、十字準線＋玻璃提示框 */
const drawLineChart = (container, points, animate = true) => {
    container.classList.remove('is-hover');
    if (points.length < 2) { container.innerHTML = '<p class="muted">資料不足，至少要兩天的紀錄。</p>'; return; }
    const width = container.clientWidth || 600;
    const height = container.clientHeight || 300;
    const pad = { top: 12, right: 8, bottom: 26, left: masked ? 8 : 52 };
    const values = points.map((point) => point.value);
    let min = Math.min(...values);
    let max = Math.max(...values);
    const span = max - min || max * 0.01 || 1;
    min -= span * 0.12;
    max += span * 0.12;
    const x = (index) => pad.left + (index / (points.length - 1)) * (width - pad.left - pad.right);
    const y = (value) => pad.top + (1 - (value - min) / (max - min)) * (height - pad.top - pad.bottom);
    const ticks = [0, 1, 2, 3].map((step) => min + (max - min) * step / 3);
    const compact = (value) => (value >= 1e6 ? `${(value / 1e6).toFixed(value >= 1e7 ? 0 : 1)}M` : fmt(value));
    const labelIdx = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
    const path = points.map((point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`).join('');
    const baseY = height - pad.bottom;
    const area = `${path}L${x(points.length - 1).toFixed(1)},${baseY}L${x(0).toFixed(1)},${baseY}Z`;

    container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="總資產走勢折線圖">
        <defs>
            <linearGradient id="trendFill" x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stop-color="var(--accent)" stop-opacity="0.16"></stop>
                <stop offset="1" stop-color="var(--accent)" stop-opacity="0"></stop>
            </linearGradient>
        </defs>
        <g class="axis">${ticks.map((tick) => `
            <line class="gridline" x1="${pad.left}" x2="${width - pad.right}" y1="${y(tick)}" y2="${y(tick)}"></line>
            ${masked ? '' : `<text x="${pad.left - 10}" y="${y(tick) + 3.5}" text-anchor="end">${compact(tick)}</text>`}`).join('')}
            ${labelIdx.map((index) => `<text x="${x(index)}" y="${height - 6}"
                text-anchor="${index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle'}">${esc(points[index].label.slice(5))}</text>`).join('')}
        </g>
        <path class="area" d="${area}" fill="url(#trendFill)"></path>
        <path class="line" d="${path}" pathLength="1"></path>
        <line class="cross" x1="0" x2="0" y1="${pad.top}" y2="${baseY}"></line>
        <circle class="halo" r="11"></circle>
        <circle class="dot" r="4"></circle>
        <rect x="${pad.left}" y="0" width="${width - pad.left - pad.right}" height="${height}" fill="transparent"></rect>
    </svg>`;

    const svg = container.querySelector('svg');
    // 視窗縮放重畫時不重播描線動畫
    if (!animate) svg.querySelectorAll('.line, .area').forEach((el) => { el.style.animation = 'none'; el.style.strokeDashoffset = '0'; el.style.opacity = '1'; });
    const cross = svg.querySelector('.cross');
    const dot = svg.querySelector('.dot');
    const halo = svg.querySelector('.halo');
    let lastIndex = -1;
    svg.addEventListener('pointerleave', () => { container.classList.remove('is-hover'); lastIndex = -1; hideTip(); });
    svg.addEventListener('pointermove', (event) => {
        const rect = svg.getBoundingClientRect();
        const localX = (event.clientX - rect.left) * (width / rect.width);
        const ratio = (localX - pad.left) / (width - pad.left - pad.right);
        const index = Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1))));
        if (index === lastIndex) return;
        lastIndex = index;
        const point = points[index];
        container.classList.add('is-hover');
        cross.setAttribute('x1', x(index)); cross.setAttribute('x2', x(index));
        [dot, halo].forEach((circle) => { circle.setAttribute('cx', x(index)); circle.setAttribute('cy', y(point.value)); });
        // 提示框錨定在資料點上（不跟著滑鼠抖動），點與點之間平滑滑動
        const anchor = { clientX: rect.left + x(index) * (rect.width / width), clientY: rect.top + y(point.value) * (rect.height / height) };
        const prior = points[index - 1];
        const diff = prior ? point.value - prior.value : 0;
        showTip(anchor, `<div class="tip-label">${esc(point.label)}</div><div class="tip-value">${masked ? MASK : `NT$ ${fmt(Math.round(point.value))}`}</div>
            ${prior && !masked ? `<div class="tip-delta ${deltaClass(diff)}">${arrow(diff)}${signed(diff)}</div>` : ''}`);
    });
};

const isTwdAccount = (row) => !row['幣別'] || row['幣別'] === 'TWD';
const twdAmount = (row) => Number(row['台幣換算']) || 0;
// 銀行內帳戶排序：台幣優先於外幣，同組內依金額（台幣換算）由大到小
const compareBankAccounts = (a, b) => ((isTwdAccount(a) ? 0 : 1) - (isTwdAccount(b) ? 0 : 1))
    || (twdAmount(b) - twdAmount(a));

const renderBanks = () => {
    const allRows = data['銀行帳戶'];
    const groups = new Map();
    allRows.forEach((row) => {
        if (!groups.has(row['銀行'])) groups.set(row['銀行'], []);
        groups.get(row['銀行']).push(row);
    });
    if (!groups.size) { $('banksList').innerHTML = '<p class="muted">沒有銀行帳戶資料。</p>'; return; }
    // 銀行排序：有台幣存款優先，依台幣總額由大到小；無台幣時依銀行總存款（台幣換算）由大到小
    const sortedBanks = [...groups.entries()]
        .map(([bank, rows]) => {
            const sortedRows = [...rows].sort(compareBankAccounts);
            const twdTotal = sum(sortedRows.filter(isTwdAccount), '台幣換算');
            const total = sum(sortedRows, '台幣換算');
            const fxTotal = Math.max(0, total - twdTotal);
            return { bank, rows: sortedRows, twdTotal, fxTotal, total };
        })
        .sort((a, b) => ((b.twdTotal > 0 ? 1 : 0) - (a.twdTotal > 0 ? 1 : 0))
            || (b.twdTotal - a.twdTotal)
            || (b.total - a.total));
    const grandTotal = sum(allRows, '台幣換算');
    const grandTwd = sum(allRows.filter(isTwdAccount), '台幣換算');
    const grandFx = Math.max(0, grandTotal - grandTwd);
    const twdPct = grandTotal > 0 ? (grandTwd / grandTotal * 100) : 0;
    const fxPct = grandTotal > 0 ? (grandFx / grandTotal * 100) : 0;

    const summaryHtml = `
        <div class="card bank-summary">
            <div class="bank-summary-top">
                <div class="label">銀行存款合計（台幣）</div>
                <span class="chip">${sortedBanks.length} 家銀行 · ${allRows.length} 個帳戶</span>
            </div>
            <div class="sub-hero"><span class="unit">NT$</span>${money(grandTotal)}</div>
            <div class="split-bar" aria-hidden="true">
                ${twdPct > 0 ? `<span class="seg-twd" style="width:${twdPct.toFixed(2)}%"></span>` : ''}
                ${fxPct > 0 ? `<span class="seg-fx" style="width:${fxPct.toFixed(2)}%"></span>` : ''}
            </div>
            <div class="bank-summary-meta">
                <div class="summary-metric">
                    <span class="name"><span class="swatch" style="background:var(--s1)"></span>台幣存款</span>
                    <span class="val">${money(grandTwd)}<span class="pct">${twdPct.toFixed(1)}%</span></span>
                </div>
                <div class="summary-metric">
                    <span class="name"><span class="swatch" style="background:var(--s2)"></span>外幣存款</span>
                    <span class="val">${money(grandFx)}<span class="pct">${fxPct.toFixed(1)}%</span></span>
                </div>
            </div>
        </div>`;

    const cardsHtml = sortedBanks.map(({ bank, rows, twdTotal, fxTotal, total }) => {
        const syncTime = rows.find((row) => row['同步時間'])?.['同步時間'] || '';
        const share = grandTotal > 0 ? (total / grandTotal * 100) : 0;
        const twdBar = grandTotal > 0 ? Math.max(0, twdTotal / grandTotal * 100) : 0;
        const fxBar = grandTotal > 0 ? Math.max(0, fxTotal / grandTotal * 100) : 0;
        const hasBoth = twdTotal > 0 && fxTotal > 0;
        let seenTwd = false;
        let markedFxStart = false;
        const rowsHtml = rows.map((row) => {
            const twd = isTwdAccount(row);
            const ccy = row['幣別'] || 'TWD';
            const bal = Number(row['餘額']) || 0;
            const twdVal = twdAmount(row);
            const isZero = Math.round(twdVal) === 0 && Math.abs(bal) < 0.005;
            if (twd) seenTwd = true;
            const isFxStart = !twd && seenTwd && !markedFxStart;
            if (isFxStart) markedFxStart = true;
            const rowClass = [isFxStart ? 'fx-start' : '', isZero ? 'is-zero' : ''].filter(Boolean).join(' ');
            const acctLabel = row['帳戶名稱'] || row['類型'] || '存款帳戶';
            const acctNo = row['帳號'] ? `<div class="acct-no">${esc(row['帳號'])}</div>` : '';
            const balMain = masked ? MASK : fmt(bal, twd || ccy === 'JPY' ? 0 : 2);
            const balSub = !twd ? `<div class="bal-sub">≈ NT$ ${money(twdVal)}</div>` : '';
            return `<tr${rowClass ? ` class="${rowClass}"` : ''}>
                <td><div class="acct-name">${esc(acctLabel)}</div>${acctNo}</td>
                <td><span class="ccy-badge ${twd ? 'ccy-twd' : 'ccy-fx'}">${esc(ccy)}</span></td>
                <td class="num"><div class="bal-main">${balMain}</div>${balSub}</td>
            </tr>`;
        }).join('');
        return `
        <div class="card bank-card">
            <div class="bank-card-head">
                <div class="bank-id">
                    <div class="bank-title-row">
                        <h2 class="bank-title">${esc(bank)}</h2>
                        ${share >= 0.1 ? `<span class="share-pill">${share.toFixed(1)}%</span>` : ''}
                    </div>
                    ${syncTime ? `<div class="bank-sync">同步 ${esc(String(syncTime).slice(0, 16).replace('T', ' '))}</div>` : ''}
                </div>
                <div class="bank-total-wrap">
                    <div class="bank-total"><span class="unit">NT$</span>${money(total)}</div>
                    ${hasBoth ? `<div class="bank-split-note">台幣 ${money(twdTotal)} · 外幣 ${money(fxTotal)}</div>` : ''}
                </div>
            </div>
            <div class="bank-share-track" aria-hidden="true">
                ${twdBar > 0 ? `<span style="width:${Math.max(twdBar, 1.5).toFixed(2)}%;background:var(--s1)"></span>` : ''}
                ${fxBar > 0 ? `<span style="width:${Math.max(fxBar, 1.5).toFixed(2)}%;background:var(--s2)"></span>` : ''}
            </div>
            <div class="table-wrap"><table class="bank-table">
                <thead><tr><th>帳戶</th><th>幣別</th><th class="num">餘額</th></tr></thead>
                <tbody>${rowsHtml}</tbody>
            </table></div>
        </div>`;
    }).join('');

    $('banksList').innerHTML = `${summaryHtml}<div class="banks-grid">${cardsHtml}</div>`;
};

const renderCards = () => {
    const rows = data['信用卡'];
    if (!rows.length) { $('cardsList').innerHTML = '<p class="muted">沒有信用卡資料。</p>'; return; }
    const usedTotal = sum(rows, '已使用');
    const limitTotal = sum(rows, '額度');
    const totalPct = limitTotal > 0 ? Math.min(usedTotal / limitTotal * 100, 100) : 0;
    const usageClass = (pct) => (pct >= 80 ? 'high' : pct >= 50 ? 'warn' : '');
    $('cardsList').innerHTML = `
        <div class="card bank-summary">
            <div class="bank-summary-top">
                <div class="label">信用卡已消費合計</div>
                <span class="chip">${rows.length} 張卡${limitTotal > 0 ? ` · 額度使用 ${totalPct.toFixed(1)}%` : ''}</span>
            </div>
            <div class="sub-hero"><span class="unit">NT$</span>${money(usedTotal)}</div>
            ${limitTotal > 0 ? `<div class="progress"><span style="width:${totalPct.toFixed(1)}%;background:${totalPct >= 80 ? 'var(--down)' : totalPct >= 50 ? 'var(--s2)' : 'var(--accent)'}"></span></div>
                <div class="muted">總信用額度 NT$ ${money(limitTotal)}</div>` : ''}
        </div>
        <div class="card"><div class="table-wrap"><table>
            <thead><tr><th>銀行</th><th>卡片</th><th class="num">已使用</th><th class="num hide-sm">未出帳</th><th class="num hide-sm">已出帳</th><th class="num hide-sm">額度</th></tr></thead>
            <tbody>${rows.map((row) => {
                const limit = Number(row['額度']) || 0;
                const used = Number(row['已使用']) || 0;
                const pct = limit > 0 ? Math.min(used / limit * 100, 100) : 0;
                return `<tr>
                    <td>${esc(row['銀行'])}</td>
                    <td><div>${esc(row['卡片名稱'])} <span class="muted">${esc(row['卡號'])}</span></div>
                        ${limit > 0 ? `<div class="usage-track"><span class="${usageClass(pct)}" style="width:${pct.toFixed(1)}%"></span></div>` : ''}</td>
                    <td class="num">${money(used)}</td><td class="num hide-sm">${money(row['未出帳'])}</td>
                    <td class="num hide-sm">${money(row['已出帳'])}</td><td class="num hide-sm">${money(limit)}</td></tr>`;
            }).join('')}</tbody>
            <tfoot><tr><td colspan="2">合計</td><td class="num">${money(usedTotal)}</td>
                <td class="num hide-sm">${money(sum(rows, '未出帳'))}</td><td class="num hide-sm">${money(sum(rows, '已出帳'))}</td><td class="num hide-sm">${money(limitTotal)}</td></tr></tfoot>
        </table></div></div>`;
};

const renderInvest = () => {
    const positions = data['投資持股'];
    const cash = data['券商現金'];
    const section = (market, title) => {
        const rows = positions.filter((row) => row['市場'] === market);
        if (!rows.length) return '';
        const digits = market === 'US' ? 2 : 0;
        const pnl = sum(rows, '損益(台幣)');
        const total = sum(rows, '市值(台幣)');
        // 較前一日增減（台幣）：美股用市值(台幣)/市值 換回匯率
        const dayChange = (row) => (row['昨收'] ? (row['現價'] - row['昨收']) * row['股數'] * (row['市值'] ? row['市值(台幣)'] / row['市值'] : 1) : 0);
        const positionRow = (row, showBroker) => {
            const change = row['昨收'] ? row['現價'] - row['昨收'] : 0;
            const pct = row['昨收'] ? change / row['昨收'] * 100 : 0;
            return `<tr>
                <td><b>${esc(row['代號'])}</b><div class="muted name">${esc(row['名稱'])}${showBroker ? `　${esc(row['券商'] || '未填券商')}` : ''}</div></td>
                <td class="num hide-sm">${fmt(row['現價'], 2)}</td>
                <td class="num ${deltaClass(change)}">${row['昨收'] ? `${arrow(change)}${Math.abs(pct).toFixed(2)}%` : ''}</td>
                <td class="num hide-sm">${masked ? MASK : fmt(row['股數'], digits)}</td>
                <td class="num">${money(row['市值(台幣)'])}</td>
                <td class="num ${masked ? '' : deltaClass(row['損益(台幣)'])}">${masked ? MASK : signed(row['損益(台幣)'])}</td></tr>`;
        };
        let body;
        if (market === 'US') {
            // 美股依券商分組（與 App 相同），組別依小計市值由大到小
            const groups = new Map();
            rows.forEach((row) => {
                const broker = row['券商'] || '未填券商';
                if (!groups.has(broker)) groups.set(broker, []);
                groups.get(broker).push(row);
            });
            body = [...groups.entries()]
                .map(([broker, items]) => ({ broker, items, value: sum(items, '市值(台幣)'), change: items.reduce((acc, row) => acc + dayChange(row), 0) }))
                .sort((a, b) => b.value - a.value)
                .map((group) => `<tr class="group-row"><td colspan="6"><div class="group-head">
                    <span><b>${esc(group.broker)}</b>　<span class="muted">${group.items.length} 檔・佔 ${total > 0 ? (group.value / total * 100).toFixed(1) : '0.0'}%</span></span>
                    <span class="num"><div>${money(group.value)}</div>${masked ? '' : `<div class="small"><span class="muted">較前一日</span> <span class="${deltaClass(group.change)}">${signed(Math.round(group.change))}</span></div>`}</span>
                </div></td></tr>${group.items.map((row) => positionRow(row, false)).join('')}`).join('');
        } else {
            // 同代號分屬不同券商時標出券商名稱
            body = rows.map((row) => positionRow(row, rows.some((other) => other !== row && other['代號'] === row['代號']))).join('');
        }
        return `<div class="card">
            <div class="card-head"><h2>${title}<span class="card-sub">${new Set(rows.map((row) => row['代號'])).size} 檔</span></h2>
                <span class="num">${money(total)}　<span class="${masked ? '' : deltaClass(pnl)}">${masked ? '' : signed(pnl)}</span></span></div>
            <div class="table-wrap"><table>
                <thead><tr><th>代號</th><th class="num hide-sm">現價</th><th class="num">漲跌</th><th class="num hide-sm">股數</th><th class="num">市值(台幣)</th><th class="num">損益</th></tr></thead>
                <tbody>${body}</tbody>
            </table></div></div>`;
    };
    const cashCard = cash.length ? `<div class="card"><h2>券商現金</h2><div class="table-wrap"><table>
        <thead><tr><th>券商</th><th>幣別</th><th class="num">現金</th><th class="num">台幣換算</th></tr></thead>
        <tbody>${cash.map((row) => `<tr><td>${esc(row['券商'])} <span class="muted">${esc(row['帳戶類型'])}</span></td><td>${esc(row['幣別'])}</td>
            <td class="num">${masked ? MASK : fmt(row['現金'], row['幣別'] === 'USD' ? 2 : 0)}</td><td class="num">${money(row['台幣換算'])}</td></tr>`).join('')}</tbody>
    </table></div></div>` : '';
    $('investList').innerHTML = (section('TW', '台股') + section('US', '美股') + cashCard) || '<p class="muted">沒有投資資料。</p>';
};

// ── 貸款 ───────────────────────────────────────────
// 試算表裡的日期是 YYYY-MM-DD，以本地日期計算還有幾天
const daysUntil = (value) => {
    const [y, m, d] = String(value).split('-').map(Number);
    if (!y) return null;
    const today = new Date();
    return Math.round((new Date(y, m - 1, d) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
};
const dueText = (value) => {
    const days = daysUntil(value);
    if (days === null) return '—';
    return `${esc(value)}　${days === 0 ? '今天' : days > 0 ? `${days} 天後` : `${-days} 天前`}`;
};
const loanTitle = (row) => `${esc(row['銀行'])}${row['名稱'] ? `　<span class="muted">${esc(row['名稱'])}</span>` : ''}`;

const renderLoans = () => {
    const loans = data['貸款'];
    const active = loans.filter((row) => row['狀態'] !== '已結清');
    const alerts = data['還款提醒'];

    $('repayAlerts').innerHTML = alerts.length ? `<div class="card alert">
        <h2>⚠ 扣款帳戶餘額不足</h2>
        ${alerts.map((row) => `<div class="loan-row">
            <span>${esc(row['銀行'])} <span class="muted">${esc(row['扣款帳號'])}</span></span>
            <span class="num error">差 ${money(row['不足金額'])}</span>
            <span class="muted">${dueText(row['扣款日'])}扣款　${esc(row['貸款'])}</span>
            <span class="num muted">應扣 ${money(row['應扣金額'])} / 餘額 ${money(row['帳戶餘額'])}</span>
        </div>`).join('')}</div>` : '';

    $('loanOverview').innerHTML = active.length ? `<div class="card">
        <div class="card-head"><h2>貸款<span class="card-sub">${active.length} 筆進行中</span></h2></div>
        ${active.map((row) => `<div class="loan-row">
            <span>${loanTitle(row)}</span><span class="num">${money(row['剩餘本金'])}</span>
            <span class="muted">下次扣款 ${dueText(row['下次扣款日'])}</span><span class="num muted">${money(row['月付金'])}/月</span>
        </div>`).join('')}</div>` : '';

    if (!loans.length) { $('loansList').innerHTML = '<p class="muted">沒有貸款資料。</p>'; return; }
    $('loansList').innerHTML = `<div class="card">
            <div class="muted">剩餘本金合計</div>
            <div class="big">${money(sum(active, '剩餘本金'))}</div>
            <div class="muted">進行中 ${active.length} 筆　每月約繳 ${money(sum(active, '月付金'))}</div>
        </div>`
        + [...active, ...loans.filter((row) => row['狀態'] === '已結清')].map((row) => {
            const done = row['狀態'] === '已結清';
            const progress = Math.min(Math.max(Number(row['還款進度(%)']) || 0, 0), 100);
            return `<div class="card">
                <div class="card-head"><h2>${loanTitle(row)}${done ? '<span class="card-sub">已結清</span>' : ''}</h2>
                    <span class="num big">${money(row['剩餘本金'])}</span></div>
                <div class="progress" role="progressbar" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100"><span style="width:${progress}%"></span></div>
                <div class="muted">已還 ${progress.toFixed(1)}%（${money(row['已還本金'])} / ${money(row['貸款金額'])}，${esc(row['已還本金來源'])}）</div>
                <div class="facts">
                    <div><span>月付金</span><span>${money(row['月付金'])}</span></div>
                    <div><span>期數</span><span>${row['已繳期數']} / ${row['總期數']} 期（剩 ${row['剩餘期數']} 期）</span></div>
                    <div><span>下次扣款</span><span>${done ? '—' : dueText(row['下次扣款日'])}</span></div>
                    <div><span>到期日</span><span>${esc(row['到期日']) || '—'}</span></div>
                    <div><span>年利率</span><span>${Number(row['年利率(%)'] || 0).toFixed(2)}%</span></div>
                    <div><span>攤還方式</span><span>${esc(row['攤還方式'])}</span></div>
                    <div><span>預估剩餘利息</span><span>${money(row['剩餘利息'])}</span></div>
                </div>
            </div>`;
        }).join('');
};

/** 同步：最後一次寫入 Google 的時間、各銀行／券商最後同步時間、匯出紀錄 */
const renderSync = (exportedAt, stale) => {
    const sources = new Map();
    [...data['銀行帳戶'], ...data['信用卡']].forEach((row) => {
        const time = String(row['同步時間'] || '');
        if (!sources.has(row['銀行']) || time > sources.get(row['銀行'])) sources.set(row['銀行'], time);
    });
    data['券商現金'].forEach((row) => {
        const name = `${row['券商']}（${row['幣別']}）`;
        sources.set(name, String(row['更新時間'] || ''));
    });
    const log = data['同步紀錄'];
    const failures = log.filter((row) => row['結果'] !== '成功').length;
    $('syncList').innerHTML = `
        <div class="card">
            <div class="muted">最後同步到 Google</div>
            <div class="big">${exportedAt ? esc(data['更新資訊'].find((row) => row['項目'] === '最後匯出時間')['值']) : '—'}</div>
            <div class="${stale ? 'error' : 'muted'}">${stale ? '⚠ 已超過 2 小時未同步，請檢查家中後端是否開著' : '✓ 後端每小時自動同步一次'}</div>
        </div>
        <div class="card">
            <h2>各來源最後同步</h2>
            <div class="table-wrap"><table>
                <thead><tr><th>來源</th><th class="num">最後同步</th></tr></thead>
                <tbody>${[...sources.entries()].map(([name, time]) => `<tr><td>${esc(name)}</td>
                    <td class="num">${time ? esc(time) : '<span class="muted">尚未同步</span>'}</td></tr>`).join('')}</tbody>
            </table></div>
        </div>
        <div class="card">
            <h2>同步紀錄<span class="card-sub">最近 ${log.length} 次${failures ? `，失敗 ${failures} 次` : ''}</span></h2>
            ${log.length ? `<div class="table-wrap"><table>
                <thead><tr><th>時間</th><th>結果</th><th class="hide-sm">說明</th></tr></thead>
                <tbody>${log.map((row) => {
                    const ok = row['結果'] === '成功';
                    return `<tr><td class="num" style="text-align:left">${esc(row['時間'])}</td>
                        <td style="white-space:normal">${ok ? '✓ 成功' : `<span class="error">✕ 失敗</span><div class="muted">${esc(row['說明'])}</div>`}</td>
                        <td class="hide-sm muted" style="white-space:normal">${ok ? esc(row['說明']) : ''}</td></tr>`;
                }).join('')}</tbody>
            </table></div>` : '<p class="muted">還沒有紀錄。</p>'}
        </div>`;
};

// ── 提示框 ─────────────────────────────────────────
// 不用 hidden（display:none 會吃掉過場），改切 .is-visible：淡入＋由 0.94 放大到 1
const showTip = (event, html) => {
    const tip = $('tooltip');
    const wasVisible = tip.classList.contains('is-visible');
    tip.innerHTML = html;
    const { offsetWidth: w, offsetHeight: h } = tip;
    const below = event.clientY - h - 14 < 8;
    const left = Math.max(8, Math.min(event.clientX + 14, window.innerWidth - w - 8));
    const top = below ? event.clientY + 16 : event.clientY - h - 14;
    tip.style.setProperty('--origin', below ? 'top left' : 'bottom left');
    // 第一次出現直接定位，之後在點與點之間平滑滑動
    tip.style.transition = wasVisible ? 'opacity .22s ease, transform .32s var(--ease-out), left .28s var(--ease-out), top .28s var(--ease-out)' : '';
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    tip.classList.add('is-visible');
};
const hideTip = () => { $('tooltip').classList.remove('is-visible'); };

document.addEventListener('pointerover', (event) => {
    const target = event.target.closest('[data-tip]');
    if (target) showTip(event, esc(target.dataset.tip));
});
document.addEventListener('pointerout', (event) => {
    if (event.target.closest('[data-tip]')) hideTip();
});

// ── 事件 ───────────────────────────────────────────
document.querySelectorAll('.tabs button').forEach((button) => button.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((other) => other.setAttribute('aria-selected', String(other === button)));
    document.querySelectorAll('[data-panel]').forEach((panel) => { panel.hidden = panel.dataset.panel !== button.dataset.tab; });
    if (button.dataset.tab === 'overview') renderTrend(); // 隱藏時量不到寬度，切回總覽再畫一次
}));
$('rangeSeg').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    trendDays = Number(button.dataset.days);
    $('rangeSeg').querySelectorAll('button').forEach((other) => other.setAttribute('aria-pressed', String(other === button)));
    renderTrend();
});
$('maskBtn').addEventListener('click', () => {
    masked = !masked;
    local.set(MASK_KEY, masked ? '1' : '0');
    render();
});
$('reloadBtn').addEventListener('click', load);
$('signInBtn').addEventListener('click', signIn);
$('signOutBtn').addEventListener('click', signOut);
let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => data && renderTrend(false), 150); });

// 這個分頁裡還有有效 token 就直接讀，不必重新登入
if (savedToken()) load(); else showSignIn();
