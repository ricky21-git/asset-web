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

// ── 分頁切換（供按鈕與首頁摘要卡共用） ──────────────
const switchTab = (tabName) => {
    document.querySelectorAll('.tabs button').forEach((other) => {
        other.setAttribute('aria-selected', String(other.dataset.tab === tabName));
    });
    document.querySelectorAll('[data-panel]').forEach((panel) => {
        panel.hidden = panel.dataset.panel !== tabName;
    });
    if (tabName === 'overview' && data) renderTrend(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
};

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
    $('status').textContent = exportedAt ? `更新於 ${info['最後匯出時間']}${stale ? '（超過 2 小時未同步）' : ''}` : '';
    $('status').classList.toggle('error', Boolean(stale));
    renderOverview();
    renderTrend();
    renderBanks();
    renderCards();
    renderInvest();
    renderLoans();
    renderSync(exportedAt, stale);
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
    if (!latest) {
        $('heroTotal').textContent = '尚無資料';
        $('heroKpis').innerHTML = '';
        $('composition').innerHTML = '';
        $('statStrip').innerHTML = '';
        return;
    }
    const previous = days[days.length - 2];
    const total = Number(latest['總資產']) || 0;
    $('heroTotal').innerHTML = `<span class="unit">NT$</span>${masked ? MASK : fmt(Math.round(total))}`;
    if (previous) {
        const before = Number(previous['總資產']) || 0;
        const diff = total - before;
        const rate = before ? `${diff >= 0 ? '+' : '−'}${Math.abs(diff / before * 100).toFixed(2)}%` : '';
        $('heroDelta').innerHTML = `${masked ? '' : `<span class="pill ${deltaClass(diff)}">${arrow(diff)}${signed(diff)}</span>`}
            <span class="${deltaClass(diff)}" style="font-weight:600">${rate}</span>
            <span class="muted">較 ${esc(previous['日期'])}</span>`;
    } else {
        $('heroDelta').innerHTML = '';
    }

    // 右側 2×2 核心資產快覽（現金存款、投資部位、扣除貸款後淨值、負債比／貸款）
    const deposits = (Number(latest['台幣存款']) || 0) + (Number(latest['外幣存款(台幣)']) || 0);
    const stocks = (Number(latest['台股市值']) || 0) + (Number(latest['美股市值(台幣)']) || 0);
    const brokerCash = (Number(latest['台股券商現金']) || 0) + (Number(latest['美股券商現金(台幣)']) || 0);
    const activeLoans = data['貸款'].filter((row) => row['狀態'] !== '已結清');
    const loanPrincipal = sum(activeLoans, '剩餘本金');
    const netWorth = total - loanPrincipal;
    const pctOf = (v) => (total > 0 ? `${(v / total * 100).toFixed(1)}%` : '0.0%');

    const kpis = [
        { label: '銀行存款合計', val: money(deposits), sub: `佔總資產 ${pctOf(deposits)}` },
        { label: '股票投資市值', val: money(stocks), sub: `佔總資產 ${pctOf(stocks)}` },
        { label: '券商現金部位', val: money(brokerCash), sub: `佔總資產 ${pctOf(brokerCash)}` },
        loanPrincipal > 0
            ? { label: '淨資產（扣貸款）', val: money(netWorth), sub: `負債比 ${pctOf(loanPrincipal)}` }
            : { label: '最新紀錄日期', val: esc(latest['日期']), sub: `累計 ${days.length} 天紀錄` },
    ];
    $('heroKpis').innerHTML = kpis.map((item) => `
        <div class="mini-kpi">
            <div class="mini-kpi-label">${item.label}</div>
            <div class="mini-kpi-val">${item.val}</div>
            <div class="mini-kpi-sub">${item.sub}</div>
        </div>`).join('');

    renderAllocation(latest);
    renderStrip();
};

/** 資產配置：環圈（區段間留細縫）＋清晰進度圖例；滑過區段或圖例時連動顯示該類別 */
const renderAllocation = (latest) => {
    const parts = COMPONENTS.map(([key, label, color]) => ({ label, color, value: Number(latest[key]) || 0 })).filter((part) => part.value > 0);
    if (!parts.length) { $('composition').innerHTML = '<p class="muted">沒有資產資料。</p>'; return; }
    const partsTotal = parts.reduce((acc, part) => acc + part.value, 0);
    const share = (part) => part.value / partsTotal * 100;
    const r = 72;
    const circumference = 2 * Math.PI * r;
    const gap = parts.length > 1 ? 4 : 0;
    let offset = 0;
    const arcs = parts.map((part, index) => {
        const length = part.value / partsTotal * circumference;
        const arc = `<circle class="seg-arc" cx="86" cy="86" r="${r}" stroke="var(--${part.color})"
            stroke-dasharray="${Math.max(length - gap, 0.5).toFixed(2)} ${circumference.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}"
            data-index="${index}" data-label="${esc(part.label)}" data-pct="${share(part).toFixed(1)}"></circle>`;
        offset += length;
        return arc;
    }).join('');
    const top = parts.reduce((a, b) => (b.value > a.value ? b : a));
    const center = (label, pct) => `<div class="value">${pct}<span class="muted">%</span></div><div class="muted">${esc(label)}</div>`;

    $('composition').innerHTML = `
        <div class="donut">
            <svg viewBox="0 0 172 172" role="img" aria-label="資產配置環圈圖">${arcs}</svg>
            <div class="donut-center">${center(top.label, share(top).toFixed(1))}</div>
        </div>
        <div class="legend">${parts.map((part, index) => `
            <div class="legend-row" data-index="${index}" data-label="${esc(part.label)}" data-pct="${share(part).toFixed(1)}">
                <span class="name"><span class="swatch" style="background:var(--${part.color})"></span>${esc(part.label)}</span>
                <span class="num amount">${money(part.value)}</span>
                <span class="pct">${share(part).toFixed(1)}%</span>
                <span class="bar"><span style="width:${share(part)}%;background:var(--${part.color})"></span></span>
            </div>`).join('')}</div>`;

    const centerEl = $('composition').querySelector('.donut-center');
    const svg = $('composition').querySelector('svg');
    const arcEls = [...svg.querySelectorAll('.seg-arc')];
    const focusPart = (idx, label, pct) => {
        arcEls.forEach((el, i) => el.classList.toggle('is-active', i === idx));
        centerEl.innerHTML = center(label, pct);
    };
    const resetPart = () => {
        arcEls.forEach((el) => el.classList.remove('is-active'));
        centerEl.innerHTML = center(top.label, share(top).toFixed(1));
    };
    svg.addEventListener('pointerover', (event) => {
        const arc = event.target.closest('.seg-arc');
        if (arc) focusPart(Number(arc.dataset.index), arc.dataset.label, arc.dataset.pct);
    });
    svg.addEventListener('pointerleave', resetPart);
    $('composition').querySelectorAll('.legend-row').forEach((row) => {
        row.addEventListener('pointerenter', () => focusPart(Number(row.dataset.index), row.dataset.label, row.dataset.pct));
        row.addEventListener('pointerleave', resetPart);
    });
};

/** 總覽下方的三欄重點指標卡：點擊可直接切到對應分頁 */
const renderStrip = () => {
    const pnl = sum(data['投資持股'], '損益(台幣)');
    const active = data['貸款'].filter((row) => row['狀態'] !== '已結清');
    const cardsUsed = sum(data['信用卡'], '已使用');
    const cardsLimit = sum(data['信用卡'], '額度');
    const items = [
        {
            tab: 'cards',
            label: '信用卡已消費',
            value: money(cardsUsed),
            sub: `${data['信用卡'].length} 張卡${cardsLimit > 0 ? ` · 額度使用 ${(cardsUsed / cardsLimit * 100).toFixed(1)}%` : ''}`,
        },
    ];
    if (data['投資持股'].length) {
        items.push({
            tab: 'invest',
            label: '投資未實現損益',
            value: masked ? MASK : signed(Math.round(pnl)),
            cls: masked ? '' : deltaClass(pnl),
            sub: `${data['投資持股'].length} 筆持股 · 市值 ${money(sum(data['投資持股'], '市值(台幣)'))}`,
        });
    }
    if (active.length) {
        items.push({
            tab: 'loans',
            label: '剩餘貸款本金',
            value: money(sum(active, '剩餘本金')),
            sub: `${active.length} 筆進行中 · 每月約繳 ${money(sum(active, '月付金'))}`,
        });
    }
    $('statStrip').innerHTML = items.map((item) => `
        <button type="button" class="kpi-card" data-goto="${item.tab}">
            <div class="kpi-card-top">
                <span class="kpi-card-label">${item.label}</span>
                <span class="kpi-card-go" aria-hidden="true">查看 →</span>
            </div>
            <div class="kpi-card-val ${item.cls || ''}">${item.value}</div>
            <div class="kpi-card-sub">${item.sub}</div>
        </button>`).join('');
    $('statStrip').querySelectorAll('[data-goto]').forEach((btn) => {
        btn.addEventListener('click', () => switchTab(btn.dataset.goto));
    });
};

const renderTrend = () => {
    const all = data['每日資產'];
    const cutoff = trendDays ? new Date(Date.now() - trendDays * 86400000).toISOString().slice(0, 10) : '';
    const rows = all.filter((row) => String(row['日期']) >= cutoff);
    const points = rows.map((row) => ({ label: String(row['日期']), value: Number(row['總資產']) || 0 }));
    drawLineChart($('trendChart'), points);

    // 走勢圖副標：即時顯示選定區間的漲跌金額與百分比
    if (points.length >= 2) {
        const first = points[0].value;
        const last = points[points.length - 1].value;
        const diff = last - first;
        const pct = first ? `${diff >= 0 ? '+' : '−'}${Math.abs(diff / first * 100).toFixed(2)}%` : '';
        const rangeLabel = trendDays ? `近 ${trendDays} 天` : '全部期間';
        $('trendSummary').innerHTML = masked
            ? `${rangeLabel} · 共 ${points.length} 筆紀錄`
            : `${rangeLabel} <span class="${deltaClass(diff)}" style="font-weight:600">${arrow(diff)}${signed(Math.round(diff))} (${pct})</span>`;
    } else {
        $('trendSummary').textContent = '';
    }

    // 每日明細分頁頂部統計
    if (points.length) {
        const vals = points.map((p) => p.value);
        const hi = Math.max(...vals);
        const lo = Math.min(...vals);
        const diff = points.length >= 2 ? points[points.length - 1].value - points[0].value : 0;
        $('trendKpis').innerHTML = `
            <div class="kpi-strip">
                <div class="kpi-card" style="cursor:default">
                    <div class="kpi-card-top"><span class="kpi-card-label">區間最高</span></div>
                    <div class="kpi-card-val">${money(hi)}</div>
                    <div class="kpi-card-sub">${esc(points.find((p) => p.value === hi)?.label || '')}</div>
                </div>
                <div class="kpi-card" style="cursor:default">
                    <div class="kpi-card-top"><span class="kpi-card-label">區間最低</span></div>
                    <div class="kpi-card-val">${money(lo)}</div>
                    <div class="kpi-card-sub">${esc(points.find((p) => p.value === lo)?.label || '')}</div>
                </div>
                <div class="kpi-card" style="cursor:default">
                    <div class="kpi-card-top"><span class="kpi-card-label">區間淨變化</span></div>
                    <div class="kpi-card-val ${masked ? '' : deltaClass(diff)}">${masked ? MASK : signed(Math.round(diff))}</div>
                    <div class="kpi-card-sub">共 ${points.length} 天紀錄</div>
                </div>
            </div>`;
        $('trendTableMeta').textContent = `共 ${rows.length} 筆（新到舊）`;
    } else {
        $('trendKpis').innerHTML = '';
        $('trendTableMeta').textContent = '';
    }

    const tableRows = [...rows].reverse();
    $('trendTable').innerHTML = `<table>
        <thead><tr><th>日期</th><th class="num">總資產</th><th class="num">日增減</th>
            <th class="num hide-sm">存款</th><th class="num hide-sm">股票</th><th class="num hide-sm">券商現金</th></tr></thead>
        <tbody>${tableRows.map((row, index) => {
            const prior = tableRows[index + 1];
            const diff = prior ? row['總資產'] - prior['總資產'] : 0;
            return `<tr><td>${esc(row['日期'])}</td><td class="num" style="font-weight:600">${money(row['總資產'])}</td>
                <td class="num ${deltaClass(diff)}">${prior && !masked ? signed(diff) : '—'}</td>
                <td class="num hide-sm">${money(row['台幣存款'] + row['外幣存款(台幣)'])}</td>
                <td class="num hide-sm">${money(row['台股市值'] + row['美股市值(台幣)'])}</td>
                <td class="num hide-sm">${money(row['台股券商現金'] + row['美股券商現金(台幣)'])}</td></tr>`;
        }).join('')}</tbody></table>`;
};

/** 單一序列折線圖：2px 清晰主線＋淡面積漸層、淡格線、十字準線＋提示框 */
const drawLineChart = (container, points) => {
    container.classList.remove('is-hover');
    if (points.length < 2) { container.innerHTML = '<p class="muted">資料不足，至少要兩天的紀錄。</p>'; return; }
    const width = container.clientWidth || 600;
    const height = container.clientHeight || 290;
    const pad = { top: 14, right: 12, bottom: 28, left: masked ? 10 : 54 };
    const values = points.map((point) => point.value);
    let min = Math.min(...values);
    let max = Math.max(...values);
    const span = max - min || max * 0.01 || 1;
    min -= span * 0.12;
    max += span * 0.12;
    const x = (index) => pad.left + (index / (points.length - 1)) * (width - pad.left - pad.right);
    const y = (value) => pad.top + (1 - (value - min) / (max - min)) * (height - pad.top - pad.bottom);
    const ticks = [0, 1, 2, 3].map((step) => min + (max - min) * step / 3);
    const compact = (value) => (value >= 1e6 ? `${(value / 1e6).toFixed(value >= 1e7 ? 1 : 2)}M` : fmt(value));
    const labelIdx = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
    const path = points.map((point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`).join('');
    const baseY = height - pad.bottom;
    const area = `${path}L${x(points.length - 1).toFixed(1)},${baseY}L${x(0).toFixed(1)},${baseY}Z`;

    container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="總資產走勢折線圖">
        <defs>
            <linearGradient id="trendFill" x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stop-color="var(--accent)" stop-opacity="0.18"></stop>
                <stop offset="1" stop-color="var(--accent)" stop-opacity="0"></stop>
            </linearGradient>
        </defs>
        <g class="axis">${ticks.map((tick) => `
            <line class="gridline" x1="${pad.left}" x2="${width - pad.right}" y1="${y(tick)}" y2="${y(tick)}"></line>
            ${masked ? '' : `<text x="${pad.left - 10}" y="${y(tick) + 4}" text-anchor="end">${compact(tick)}</text>`}`).join('')}
            ${labelIdx.map((index) => `<text x="${x(index)}" y="${height - 6}"
                text-anchor="${index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle'}">${esc(points[index].label.slice(5))}</text>`).join('')}
        </g>
        <path class="area" d="${area}" fill="url(#trendFill)"></path>
        <path class="line" d="${path}"></path>
        <line class="cross" x1="0" x2="0" y1="${pad.top}" y2="${baseY}"></line>
        <circle class="halo" r="11"></circle>
        <circle class="dot" r="4"></circle>
        <rect x="${pad.left}" y="0" width="${width - pad.left - pad.right}" height="${height}" fill="transparent"></rect>
    </svg>`;

    const svg = container.querySelector('svg');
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
        const anchor = { clientX: rect.left + x(index) * (rect.width / width), clientY: rect.top + y(point.value) * (rect.height / height) };
        const prior = points[index - 1];
        const diff = prior ? point.value - prior.value : 0;
        showTip(anchor, `<div class="tip-label">${esc(point.label)}</div><div class="tip-value">${masked ? MASK : `NT$ ${fmt(Math.round(point.value))}`}</div>
            ${prior && !masked ? `<div class="tip-delta ${deltaClass(diff)}">${arrow(diff)}${signed(diff)}</div>` : ''}`);
    });
};

const isTwdAccount = (row) => !row['幣別'] || row['幣別'] === 'TWD';
const twdAmount = (row) => Number(row['台幣換算']) || 0;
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
        <div class="panel summary-panel">
            <div class="summary-top">
                <div class="eyebrow" style="margin:0">銀行存款合計（台幣）</div>
                <span class="chip">${sortedBanks.length} 家銀行 · ${allRows.length} 個帳戶</span>
            </div>
            <div class="sub-hero"><span class="unit">NT$</span>${money(grandTotal)}</div>
            <div class="split-bar" aria-hidden="true">
                ${twdPct > 0 ? `<span class="seg-twd" style="width:${twdPct.toFixed(2)}%"></span>` : ''}
                ${fxPct > 0 ? `<span class="seg-fx" style="width:${fxPct.toFixed(2)}%"></span>` : ''}
            </div>
            <div class="summary-meta">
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
        <div class="panel bank-card">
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
    const unbilledTotal = sum(rows, '未出帳');
    const billedTotal = sum(rows, '已出帳');
    const limitTotal = sum(rows, '額度');
    const totalPct = limitTotal > 0 ? Math.min(usedTotal / limitTotal * 100, 100) : 0;
    const usageClass = (pct) => (pct >= 80 ? 'high' : pct >= 50 ? 'warn' : '');
    $('cardsList').innerHTML = `
        <div class="panel summary-panel">
            <div class="summary-top">
                <div class="eyebrow" style="margin:0">信用卡已消費合計</div>
                <span class="chip">${rows.length} 張卡${limitTotal > 0 ? ` · 額度使用 ${totalPct.toFixed(1)}%` : ''}</span>
            </div>
            <div class="sub-hero"><span class="unit">NT$</span>${money(usedTotal)}</div>
            ${limitTotal > 0 ? `<div class="progress"><span style="width:${totalPct.toFixed(1)}%;background:${totalPct >= 80 ? 'var(--down)' : totalPct >= 50 ? 'var(--warn)' : 'var(--accent)'}"></span></div>` : ''}
            <div class="summary-meta">
                <div class="summary-metric"><span class="name">未出帳金額</span><span class="val">${money(unbilledTotal)}</span></div>
                <div class="summary-metric"><span class="name">已出帳金額</span><span class="val">${money(billedTotal)}</span></div>
                ${limitTotal > 0 ? `<div class="summary-metric"><span class="name">總信用額度</span><span class="val">${money(limitTotal)}</span></div>` : ''}
            </div>
        </div>
        <div class="panel">
            <div class="panel-head"><h2 class="panel-title">各卡消費與額度明細</h2></div>
            <div class="table-wrap"><table>
                <thead><tr><th>銀行</th><th>卡片</th><th class="num">已使用</th><th class="num hide-sm">未出帳</th><th class="num hide-sm">已出帳</th><th class="num hide-sm">額度</th></tr></thead>
                <tbody>${rows.map((row) => {
                    const limit = Number(row['額度']) || 0;
                    const used = Number(row['已使用']) || 0;
                    const pct = limit > 0 ? Math.min(used / limit * 100, 100) : 0;
                    return `<tr>
                        <td style="font-weight:500">${esc(row['銀行'])}</td>
                        <td>
                            <div>${esc(row['卡片名稱'])} <span class="faint">${esc(row['卡號'])}</span></div>
                            ${limit > 0 ? `<div class="usage-track"><span class="${usageClass(pct)}" style="width:${pct.toFixed(1)}%"></span></div>` : ''}
                            <div class="mobile-sub">未出帳 ${money(row['未出帳'])} · 額度 ${money(limit)}</div>
                        </td>
                        <td class="num" style="font-weight:600">${money(used)}</td>
                        <td class="num hide-sm">${money(row['未出帳'])}</td>
                        <td class="num hide-sm">${money(row['已出帳'])}</td>
                        <td class="num hide-sm">${money(limit)}</td>
                    </tr>`;
                }).join('')}</tbody>
                <tfoot><tr><td colspan="2">合計</td><td class="num">${money(usedTotal)}</td>
                    <td class="num hide-sm">${money(unbilledTotal)}</td><td class="num hide-sm">${money(billedTotal)}</td><td class="num hide-sm">${money(limitTotal)}</td></tr></tfoot>
            </table></div>
        </div>`;
};

const renderInvest = () => {
    const positions = data['投資持股'];
    const cash = data['券商現金'];
    const twRows = positions.filter((row) => row['市場'] === 'TW');
    const usRows = positions.filter((row) => row['市場'] === 'US');
    const twTotal = sum(twRows, '市值(台幣)');
    const usTotal = sum(usRows, '市值(台幣)');
    const cashTotal = sum(cash, '台幣換算');
    const grandTotal = twTotal + usTotal + cashTotal;
    const totalPnl = sum(positions, '損益(台幣)');

    const summaryCard = grandTotal > 0 ? `
        <div class="panel summary-panel">
            <div class="summary-top">
                <div class="eyebrow" style="margin:0">投資部位總計（含券商現金）</div>
                <span class="chip">${new Set(positions.map((r) => r['代號'])).size} 檔持股${masked ? '' : ` · 未實現 ${signed(Math.round(totalPnl))}`}</span>
            </div>
            <div class="sub-hero"><span class="unit">NT$</span>${money(grandTotal)}</div>
            <div class="split-bar" aria-hidden="true">
                ${twTotal > 0 ? `<span class="seg-tw" style="width:${(twTotal / grandTotal * 100).toFixed(2)}%"></span>` : ''}
                ${usTotal > 0 ? `<span class="seg-us" style="width:${(usTotal / grandTotal * 100).toFixed(2)}%"></span>` : ''}
                ${cashTotal > 0 ? `<span class="seg-cash" style="width:${(cashTotal / grandTotal * 100).toFixed(2)}%"></span>` : ''}
            </div>
            <div class="summary-meta">
                <div class="summary-metric">
                    <span class="name"><span class="swatch" style="background:var(--s3)"></span>台股市值</span>
                    <span class="val">${money(twTotal)}<span class="pct">${(twTotal / grandTotal * 100).toFixed(1)}%</span></span>
                </div>
                <div class="summary-metric">
                    <span class="name"><span class="swatch" style="background:var(--s4)"></span>美股市值</span>
                    <span class="val">${money(usTotal)}<span class="pct">${(usTotal / grandTotal * 100).toFixed(1)}%</span></span>
                </div>
                <div class="summary-metric">
                    <span class="name"><span class="swatch" style="background:var(--s5)"></span>券商現金</span>
                    <span class="val">${money(cashTotal)}<span class="pct">${(cashTotal / grandTotal * 100).toFixed(1)}%</span></span>
                </div>
            </div>
        </div>` : '';

    const section = (market, title) => {
        const rows = positions.filter((row) => row['市場'] === market);
        if (!rows.length) return '';
        const digits = market === 'US' ? 2 : 0;
        const pnl = sum(rows, '損益(台幣)');
        const total = sum(rows, '市值(台幣)');
        const dayChange = (row) => (row['昨收'] ? (row['現價'] - row['昨收']) * row['股數'] * (row['市值'] ? row['市值(台幣)'] / row['市值'] : 1) : 0);
        const positionRow = (row, showBroker) => {
            const change = row['昨收'] ? row['現價'] - row['昨收'] : 0;
            const pct = row['昨收'] ? change / row['昨收'] * 100 : 0;
            return `<tr>
                <td><b>${esc(row['代號'])}</b><div class="muted name">${esc(row['名稱'])}${showBroker ? ` · ${esc(row['券商'] || '未填券商')}` : ''}</div></td>
                <td class="num hide-sm">${fmt(row['現價'], 2)}</td>
                <td class="num ${deltaClass(change)}">${row['昨收'] ? `${arrow(change)}${Math.abs(pct).toFixed(2)}%` : '—'}</td>
                <td class="num hide-sm">${masked ? MASK : fmt(row['股數'], digits)}</td>
                <td class="num" style="font-weight:600">${money(row['市值(台幣)'])}</td>
                <td class="num ${masked ? '' : deltaClass(row['損益(台幣)'])}">${masked ? MASK : signed(row['損益(台幣)'])}</td></tr>`;
        };
        let body;
        if (market === 'US') {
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
                    <span><b>${esc(group.broker)}</b> <span class="muted">· ${group.items.length} 檔 · 佔 ${total > 0 ? (group.value / total * 100).toFixed(1) : '0.0'}%</span></span>
                    <span class="num"><div style="font-weight:600">${money(group.value)}</div>${masked ? '' : `<div class="small"><span class="muted">較前一日</span> <span class="${deltaClass(group.change)}">${signed(Math.round(group.change))}</span></div>`}</span>
                </div></td></tr>${group.items.map((row) => positionRow(row, false)).join('')}`).join('');
        } else {
            body = rows.map((row) => positionRow(row, rows.some((other) => other !== row && other['代號'] === row['代號']))).join('');
        }
        return `<div class="panel">
            <div class="panel-head">
                <h2 class="panel-title">${title}<span class="panel-sub">${new Set(rows.map((row) => row['代號'])).size} 檔</span></h2>
                <span class="panel-total">${money(total)} <span class="${masked ? '' : deltaClass(pnl)}" style="margin-left:8px;font-size:14px">${masked ? '' : signed(pnl)}</span></span>
            </div>
            <div class="table-wrap"><table>
                <thead><tr><th>代號</th><th class="num hide-sm">現價</th><th class="num">漲跌</th><th class="num hide-sm">股數</th><th class="num">市值(台幣)</th><th class="num">損益</th></tr></thead>
                <tbody>${body}</tbody>
            </table></div>
        </div>`;
    };

    const cashCard = cash.length ? `<div class="panel">
        <div class="panel-head"><h2 class="panel-title">券商現金</h2><span class="panel-total">${money(cashTotal)}</span></div>
        <div class="table-wrap"><table>
            <thead><tr><th>券商</th><th>幣別</th><th class="num">現金</th><th class="num">台幣換算</th></tr></thead>
            <tbody>${cash.map((row) => `<tr><td>${esc(row['券商'])} <span class="muted">${esc(row['帳戶類型'])}</span></td>
                <td><span class="ccy-badge ${row['幣別'] === 'TWD' ? 'ccy-twd' : 'ccy-fx'}">${esc(row['幣別'])}</span></td>
                <td class="num">${masked ? MASK : fmt(row['現金'], row['幣別'] === 'USD' ? 2 : 0)}</td>
                <td class="num" style="font-weight:600">${money(row['台幣換算'])}</td></tr>`).join('')}</tbody>
        </table></div>
    </div>` : '';

    $('investList').innerHTML = (summaryCard + section('TW', '台股持股') + section('US', '美股持股') + cashCard) || '<p class="muted">沒有投資資料。</p>';
};

// ── 貸款 ───────────────────────────────────────────
const daysUntil = (value) => {
    const [y, m, d] = String(value).split('-').map(Number);
    if (!y) return null;
    const today = new Date();
    return Math.round((new Date(y, m - 1, d) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
};
const dueText = (value) => {
    const days = daysUntil(value);
    if (days === null) return '—';
    return `${esc(value)}（${days === 0 ? '今天' : days > 0 ? `${days} 天後` : `${-days} 天前`}）`;
};
const loanTitle = (row) => `${esc(row['銀行'])}${row['名稱'] ? ` <span class="panel-sub">${esc(row['名稱'])}</span>` : ''}`;

const renderLoans = () => {
    const loans = data['貸款'];
    const active = loans.filter((row) => row['狀態'] !== '已結清');
    const alerts = data['還款提醒'];

    $('repayAlerts').innerHTML = alerts.length ? `<div class="panel alert-panel">
        <div class="panel-head"><h2 class="panel-title">扣款帳戶餘額不足提醒</h2><span class="tag tag-err">${alerts.length} 筆待補款</span></div>
        ${alerts.map((row) => `<div class="loan-row">
            <span><b>${esc(row['銀行'])}</b> <span class="muted">${esc(row['扣款帳號'])}</span></span>
            <span class="num error" style="font-weight:600">差 ${money(row['不足金額'])}</span>
            <span class="muted">${dueText(row['扣款日'])} 扣款 · ${esc(row['貸款'])}</span>
            <span class="num muted">應扣 ${money(row['應扣金額'])} / 餘額 ${money(row['帳戶餘額'])}</span>
        </div>`).join('')}</div>` : '';

    $('loanOverview').innerHTML = active.length ? `<div class="panel">
        <div class="panel-head"><h2 class="panel-title">進行中貸款<span class="panel-sub">${active.length} 筆</span></h2></div>
        ${active.map((row) => `<div class="loan-row">
            <span>${loanTitle(row)}</span><span class="num" style="font-weight:600">${money(row['剩餘本金'])}</span>
            <span class="muted">下次扣款 ${dueText(row['下次扣款日'])}</span><span class="num muted">${money(row['月付金'])} / 月</span>
        </div>`).join('')}</div>` : '';

    if (!loans.length) { $('loansList').innerHTML = '<p class="muted">沒有貸款資料。</p>'; return; }
    const totalOrig = sum(active, '貸款金額');
    const totalPaid = sum(active, '已還本金');
    const totalProg = totalOrig > 0 ? Math.min(totalPaid / totalOrig * 100, 100) : 0;

    $('loansList').innerHTML = `
        <div class="panel summary-panel">
            <div class="summary-top">
                <div class="eyebrow" style="margin:0">剩餘貸款本金合計</div>
                <span class="chip">進行中 ${active.length} 筆 · 每月約繳 ${money(sum(active, '月付金'))}</span>
            </div>
            <div class="sub-hero"><span class="unit">NT$</span>${money(sum(active, '剩餘本金'))}</div>
            ${totalOrig > 0 ? `<div class="progress"><span style="width:${totalProg.toFixed(1)}%"></span></div>
                <div class="muted">整體已償還 ${totalProg.toFixed(1)}%（${money(totalPaid)} / ${money(totalOrig)}）</div>` : ''}
        </div>`
        + [...active, ...loans.filter((row) => row['狀態'] === '已結清')].map((row) => {
            const done = row['狀態'] === '已結清';
            const progress = Math.min(Math.max(Number(row['還款進度(%)']) || 0, 0), 100);
            return `<div class="panel">
                <div class="panel-head">
                    <h2 class="panel-title">${loanTitle(row)}${done ? '<span class="tag tag-ok" style="margin-left:8px">已結清</span>' : ''}</h2>
                    <span class="panel-total">${money(row['剩餘本金'])}</span>
                </div>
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
        <div class="panel summary-panel">
            <div class="summary-top">
                <div class="eyebrow" style="margin:0">最後同步到 Google 試算表</div>
                <span class="tag ${stale ? 'tag-err' : 'tag-ok'}">${stale ? '同步延遲' : '運作正常'}</span>
            </div>
            <div class="sub-hero" style="font-size:clamp(24px,3.2vw,32px)">${exportedAt ? esc(data['更新資訊'].find((row) => row['項目'] === '最後匯出時間')['值']) : '—'}</div>
            <div class="${stale ? 'error' : 'muted'}" style="margin-top:8px">${stale ? '已超過 2 小時未同步，請檢查家中後端是否開著' : '後端每小時自動同步一次'}</div>
        </div>
        <div class="panel">
            <div class="panel-head"><h2 class="panel-title">各來源最後同步時間</h2></div>
            <div class="table-wrap"><table>
                <thead><tr><th>來源</th><th class="num">最後同步</th></tr></thead>
                <tbody>${[...sources.entries()].map(([name, time]) => `<tr><td style="font-weight:500">${esc(name)}</td>
                    <td class="num">${time ? esc(time) : '<span class="muted">尚未同步</span>'}</td></tr>`).join('')}</tbody>
            </table></div>
        </div>
        <div class="panel">
            <div class="panel-head"><h2 class="panel-title">同步紀錄<span class="panel-sub">最近 ${log.length} 次${failures ? `，失敗 ${failures} 次` : ''}</span></h2></div>
            ${log.length ? `<div class="table-wrap"><table>
                <thead><tr><th>時間</th><th>結果</th><th class="hide-sm">說明</th></tr></thead>
                <tbody>${log.map((row) => {
                    const ok = row['結果'] === '成功';
                    return `<tr><td class="num" style="text-align:left">${esc(row['時間'])}</td>
                        <td style="white-space:normal">${ok ? '<span class="tag tag-ok">成功</span>' : `<span class="tag tag-err">失敗</span><div class="muted" style="margin-top:4px">${esc(row['說明'])}</div>`}</td>
                        <td class="hide-sm muted" style="white-space:normal">${ok ? esc(row['說明']) : ''}</td></tr>`;
                }).join('')}</tbody>
            </table></div>` : '<p class="muted">還沒有紀錄。</p>'}
        </div>`;
};

// ── 提示框 ─────────────────────────────────────────
const showTip = (event, html) => {
    const tip = $('tooltip');
    tip.innerHTML = html;
    const { offsetWidth: w, offsetHeight: h } = tip;
    const below = event.clientY - h - 14 < 8;
    const left = Math.max(8, Math.min(event.clientX + 14, window.innerWidth - w - 8));
    const top = below ? event.clientY + 16 : event.clientY - h - 14;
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
document.querySelectorAll('.tabs button').forEach((button) => button.addEventListener('click', () => switchTab(button.dataset.tab)));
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
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => data && renderTrend(), 150); });

// 這個分頁裡還有有效 token 就直接讀，不必重新登入
if (savedToken()) load(); else showSignIn();
