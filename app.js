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
    if (!latest) { $('heroTotal').textContent = '尚無資料'; return; }
    const previous = days[days.length - 2];
    const total = Number(latest['總資產']) || 0;
    $('heroTotal').textContent = masked ? MASK : `NT$ ${fmt(Math.round(total))}`;
    if (previous) {
        const diff = total - (Number(previous['總資產']) || 0);
        $('heroDelta').className = `delta ${deltaClass(diff)}`;
        $('heroDelta').innerHTML = `${masked ? '' : `${arrow(diff)}${signed(diff)}　`}<span class="muted">較 ${esc(previous['日期'])}</span>`;
    } else {
        $('heroDelta').textContent = '';
    }

    const parts = COMPONENTS.map(([key, label, color]) => ({ label, color, value: Number(latest[key]) || 0 })).filter((part) => part.value > 0);
    const partsTotal = parts.reduce((acc, part) => acc + part.value, 0) || 1;
    $('composition').innerHTML = `
        <div class="stack">${parts.map((part) => `<span data-tip="${esc(part.label)}　${(part.value / partsTotal * 100).toFixed(1)}%"
            style="flex:${part.value};background:var(--${part.color})"></span>`).join('')}</div>
        <div class="legend">${parts.map((part) => `
            <div class="legend-row">
                <span class="swatch" style="background:var(--${part.color})"></span>
                <span>${esc(part.label)}</span>
                <span class="num">${money(part.value)}</span>
                <span class="pct">${(part.value / partsTotal * 100).toFixed(1)}%</span>
            </div>`).join('')}</div>`;

    $('cardUsedTotal').textContent = money(sum(data['信用卡'], '已使用'));
};

const renderTrend = () => {
    const all = data['每日資產'];
    const cutoff = trendDays ? new Date(Date.now() - trendDays * 86400000).toISOString().slice(0, 10) : '';
    const rows = all.filter((row) => String(row['日期']) >= cutoff);
    drawLineChart($('trendChart'), rows.map((row) => ({ label: String(row['日期']), value: Number(row['總資產']) || 0 })));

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

/** 單一序列折線圖：2px 線、淡格線、十字準線＋提示框 */
const drawLineChart = (container, points) => {
    if (points.length < 2) { container.innerHTML = '<p class="muted">資料不足，至少要兩天的紀錄。</p>'; return; }
    const width = container.clientWidth || 600;
    const height = container.clientHeight || 260;
    const pad = { top: 10, right: 12, bottom: 24, left: masked ? 12 : 56 };
    const values = points.map((point) => point.value);
    let min = Math.min(...values);
    let max = Math.max(...values);
    const span = max - min || max * 0.01 || 1;
    min -= span * 0.1;
    max += span * 0.1;
    const x = (index) => pad.left + (index / (points.length - 1)) * (width - pad.left - pad.right);
    const y = (value) => pad.top + (1 - (value - min) / (max - min)) * (height - pad.top - pad.bottom);
    const ticks = [0, 1, 2, 3].map((step) => min + (max - min) * step / 3);
    const compact = (value) => (value >= 1e6 ? `${(value / 1e6).toFixed(value >= 1e7 ? 0 : 1)}M` : fmt(value));
    const labelIdx = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
    const path = points.map((point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`).join('');

    container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="總資產走勢折線圖">
        <g class="axis">${ticks.map((tick) => `
            <line class="gridline" x1="${pad.left}" x2="${width - pad.right}" y1="${y(tick)}" y2="${y(tick)}"></line>
            ${masked ? '' : `<text x="${pad.left - 6}" y="${y(tick) + 4}" text-anchor="end">${compact(tick)}</text>`}`).join('')}
            ${labelIdx.map((index) => `<text x="${x(index)}" y="${height - 6}"
                text-anchor="${index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle'}">${esc(points[index].label.slice(5))}</text>`).join('')}
        </g>
        <path d="${path}" fill="none" stroke="var(--s1)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>
        <line class="cross" x1="0" x2="0" y1="${pad.top}" y2="${height - pad.bottom}" stroke="var(--muted)" stroke-dasharray="3 3" visibility="hidden"></line>
        <circle class="dot" r="4.5" fill="var(--s1)" stroke="var(--surface)" stroke-width="2" visibility="hidden"></circle>
        <rect x="${pad.left}" y="0" width="${width - pad.left - pad.right}" height="${height}" fill="transparent"></rect>
    </svg>`;

    const svg = container.querySelector('svg');
    const cross = svg.querySelector('.cross');
    const dot = svg.querySelector('.dot');
    const hide = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); hideTip(); };
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('pointermove', (event) => {
        const rect = svg.getBoundingClientRect();
        const localX = (event.clientX - rect.left) * (width / rect.width);
        const ratio = (localX - pad.left) / (width - pad.left - pad.right);
        const index = Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1))));
        const point = points[index];
        cross.setAttribute('x1', x(index)); cross.setAttribute('x2', x(index)); cross.setAttribute('visibility', 'visible');
        dot.setAttribute('cx', x(index)); dot.setAttribute('cy', y(point.value)); dot.setAttribute('visibility', 'visible');
        const prior = points[index - 1];
        const diff = prior ? point.value - prior.value : 0;
        showTip(event, `<div class="muted">${esc(point.label)}</div><div><b>${money(point.value)}</b></div>
            ${prior && !masked ? `<div class="${deltaClass(diff)}">${arrow(diff)}${signed(diff)}</div>` : ''}`);
    });
};

const renderBanks = () => {
    const groups = new Map();
    data['銀行帳戶'].forEach((row) => {
        if (!groups.has(row['銀行'])) groups.set(row['銀行'], []);
        groups.get(row['銀行']).push(row);
    });
    if (!groups.size) { $('banksList').innerHTML = '<p class="muted">沒有銀行帳戶資料。</p>'; return; }
    const grandTotal = sum(data['銀行帳戶'], '台幣換算');
    $('banksList').innerHTML = `<div class="card"><div class="muted">銀行存款合計（台幣）</div><div class="big">${money(grandTotal)}</div></div>`
        + [...groups.entries()].map(([bank, rows]) => `
        <div class="card">
            <div class="card-head"><h2>${esc(bank)}<span class="card-sub">${esc(rows[0]['同步時間'] ? `同步 ${String(rows[0]['同步時間']).slice(0, 16).replace('T', ' ')}` : '')}</span></h2>
                <span class="num">${money(sum(rows, '台幣換算'))}</span></div>
            <div class="table-wrap"><table>
                <thead><tr><th>帳戶</th><th class="hide-sm">帳號</th><th>幣別</th><th class="num">餘額</th><th class="num hide-sm">台幣換算</th></tr></thead>
                <tbody>${rows.map((row) => `<tr>
                    <td>${esc(row['帳戶名稱'] || row['類型'])}</td><td class="hide-sm">${esc(row['帳號'])}</td><td>${esc(row['幣別'])}</td>
                    <td class="num">${masked ? MASK : fmt(row['餘額'], row['幣別'] === 'TWD' ? 0 : 2)}</td>
                    <td class="num hide-sm">${money(row['台幣換算'])}</td></tr>`).join('')}</tbody>
            </table></div>
        </div>`).join('');
};

const renderCards = () => {
    const rows = data['信用卡'];
    if (!rows.length) { $('cardsList').innerHTML = '<p class="muted">沒有信用卡資料。</p>'; return; }
    $('cardsList').innerHTML = `<div class="card"><div class="table-wrap"><table>
        <thead><tr><th>銀行</th><th>卡片</th><th class="num">已使用</th><th class="num hide-sm">未出帳</th><th class="num hide-sm">已出帳</th><th class="num hide-sm">額度</th></tr></thead>
        <tbody>${rows.map((row) => `<tr>
            <td>${esc(row['銀行'])}</td><td>${esc(row['卡片名稱'])} <span class="muted">${esc(row['卡號'])}</span></td>
            <td class="num">${money(row['已使用'])}</td><td class="num hide-sm">${money(row['未出帳'])}</td>
            <td class="num hide-sm">${money(row['已出帳'])}</td><td class="num hide-sm">${money(row['額度'])}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td colspan="2">合計</td><td class="num">${money(sum(rows, '已使用'))}</td>
            <td class="num hide-sm">${money(sum(rows, '未出帳'))}</td><td class="num hide-sm">${money(sum(rows, '已出帳'))}</td><td class="hide-sm"></td></tr></tfoot>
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
        <div class="card-head"><h2>剩餘貸款<span class="card-sub">${active.length} 筆　每月約繳 ${money(sum(active, '月付金'))}</span></h2></div>
        <div class="big">${money(sum(active, '剩餘本金'))}</div>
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
const showTip = (event, html) => {
    const tip = $('tooltip');
    tip.innerHTML = html;
    tip.hidden = false;
    const { offsetWidth: w, offsetHeight: h } = tip;
    const left = Math.min(event.clientX + 12, window.innerWidth - w - 8);
    const top = event.clientY - h - 12 < 8 ? event.clientY + 16 : event.clientY - h - 12;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${top}px`;
};
const hideTip = () => { $('tooltip').hidden = true; };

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
    if (button.dataset.tab === 'trend') renderTrend(); // 隱藏時量不到寬度，切過來再畫一次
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
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => data && renderTrend(), 150); });

// 這個分頁裡還有有效 token 就直接讀，不必重新登入
if (savedToken()) load(); else showSignIn();
