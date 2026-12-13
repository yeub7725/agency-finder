// 한국부동산원 R-ONE 지역별 전월세 전환율을 받아 오는 서버 기능 (Vercel).
// Vercel 환경변수 REB_API_KEY 에 R-ONE Open API 인증키를 넣으면 작동해요.
// 통계표 번호는 R-ONE 통계표 목록에서 이름('전월세전환율', '지역별')으로 자동으로 찾아요.
// 자동으로 고른 표가 원하는 표가 아니면 REB_STATBL_ID(통계표 ID), REB_ITM_ID(항목 ID)로 직접 정할 수 있어요.
// 키가 없거나 R-ONE이 답하지 않으면 { ok:false } 를 돌려주고, 화면은 이 칸을 숨겨요.
'use strict';

const BASE = 'https://www.reb.or.kr/r-one/openapi/';
const CACHE_MS = 12 * 3600e3;
const SIDO = ['서울','부산','대구','인천','광주','대전','울산','세종','경기','강원','충북','충남','전북','전남','경북','경남','제주'];
const SIDO_FULL = {
    '서울특별시':'서울','부산광역시':'부산','대구광역시':'대구','인천광역시':'인천','광주광역시':'광주',
    '대전광역시':'대전','울산광역시':'울산','세종특별자치시':'세종','경기도':'경기','강원도':'강원',
    '강원특별자치도':'강원','충청북도':'충북','충청남도':'충남','전라북도':'전북','전북특별자치도':'전북',
    '전라남도':'전남','경상북도':'경북','경상남도':'경남','제주특별자치도':'제주','제주도':'제주'
};

let memo = null;
let tableMemo = null;

// R-ONE 답은 { 이름: [ {head:[...]}, {row:[...]} ] } 모양이에요. 다른 모양이어도 row 를 찾아요.
function rowsOf(json, name) {
    const box = json && json[name];
    if (Array.isArray(box)) {
        for (const part of box) if (part && Array.isArray(part.row)) return part.row;
        return [];
    }
    if (box && Array.isArray(box.row)) return box.row;
    if (box && box.row) return [box.row];
    return [];
}
function totalOf(json, name) {
    const box = json && json[name];
    const head = Array.isArray(box) ? (box.find(p => p && p.head) || {}).head : box && box.head;
    const list = Array.isArray(head) ? head : [head || {}];
    for (const h of list) if (h && h.list_total_count != null) return Number(h.list_total_count);
    return null;
}

async function getJson(url, fetchFn) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    try {
        const r = await fetchFn(url, { signal: ctl.signal });
        if (!r.ok) return null;
        return await r.json();
    } catch (e) {
        return null;
    } finally {
        clearTimeout(t);
    }
}

// 통계표 목록에서 '지역별 전월세전환율(종합)' 월간 표를 골라요
function scoreTable(t) {
    const nm = String(t.STATBL_NM || '').replace(/\s/g, '');
    if (!/전월세전환율/.test(nm)) return -1;
    let s = 0;
    if (/지역별/.test(nm)) s += 4;
    if (/규모별|연령별/.test(nm)) s -= 4;
    if (/종합/.test(nm)) s += 3;
    else if (/아파트|연립|다세대|단독/.test(nm)) s -= 3;
    if (/MM/.test(String(t.DTACYCLE_CD || ''))) s += 2;
    if (/\(월\)/.test(nm)) s += 1;
    return s;
}
function pickTable(rows) {
    let best = null, bestScore = -1;
    for (const t of rows) {
        const s = scoreTable(t);
        if (s > bestScore) { best = t; bestScore = s; }
    }
    return bestScore >= 0 ? best : null;
}

async function findTable(key, fetchFn) {
    const all = [];
    for (let p = 1; p <= 5; p++) {
        const j = await getJson(`${BASE}SttsApiTbl.do?KEY=${encodeURIComponent(key)}&Type=json&pIndex=${p}&pSize=1000`, fetchFn);
        const rows = rowsOf(j, 'SttsApiTbl');
        all.push(...rows);
        const total = totalOf(j, 'SttsApiTbl');
        if (rows.length < 1000 || (total != null && all.length >= total)) break;
    }
    return pickTable(all);
}

const yyyymm = d => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
function timeKey(r) {
    const id = String(r.WRTTIME_IDTFR_ID || '').replace(/\D/g, '');
    if (id.length >= 6) return id.slice(0, 6);
    const desc = String(r.WRTTIME_DESC || '').replace(/\D/g, '');
    return desc.length >= 6 ? desc.slice(0, 6) : '';
}
function sidoOf(name) {
    const n = String(name || '').trim();
    if (SIDO.includes(n)) return n;
    if (SIDO_FULL[n]) return SIDO_FULL[n];
    return '';
}

// 자료 줄들에서 가장 최근 달의 전국·시도 값을 뽑아요
function parseData(rows, itmId) {
    let ok = rows.filter(r => r && r.DTA_VAL !== '' && r.DTA_VAL != null && !isNaN(Number(r.DTA_VAL)) && timeKey(r));
    if (!ok.length) return null;
    if (itmId) ok = ok.filter(r => String(r.ITM_ID) === String(itmId));
    const items = [...new Set(ok.map(r => r.ITM_NM || ''))];
    if (items.length > 1) {
        const want = items.find(i => /종합/.test(i)) || items.find(i => /전환율/.test(i)) || items[0];
        ok = ok.filter(r => (r.ITM_NM || '') === want);
    }
    if (!ok.length) return null;
    const latest = ok.map(timeKey).sort().pop();
    const now = ok.filter(r => timeKey(r) === latest);
    const sido = {};
    let nation = null;
    for (const r of now) {
        const name = String(r.CLS_NM || '').trim();
        const v = Math.round(Number(r.DTA_VAL) * 100) / 100;
        if (name === '전국' && nation === null) { nation = v; continue; }
        const sd = sidoOf(name);
        if (sd && sido[sd] === undefined) sido[sd] = v;
    }
    if (nation === null && !Object.keys(sido).length) return null;
    const first = now[0] || {};
    return {
        ok: true,
        month: `${latest.slice(0, 4)}-${latest.slice(4, 6)}`,
        nation,
        sido,
        unit: first.UI_NM || '%',
        item: first.ITM_NM || ''
    };
}

async function fetchData(key, statblId, now, fetchFn, itmId) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 14, 1));
    const rows = [];
    for (let p = 1; p <= 10; p++) {
        let url = `${BASE}SttsApiTblData.do?KEY=${encodeURIComponent(key)}&Type=json&STATBL_ID=${encodeURIComponent(statblId)}` +
            `&DTACYCLE_CD=MM&START_WRTTIME=${yyyymm(start)}&END_WRTTIME=${yyyymm(now)}&pIndex=${p}&pSize=1000`;
        if (itmId) url += `&ITM_ID=${encodeURIComponent(itmId)}`;
        const j = await getJson(url, fetchFn);
        const got = rowsOf(j, 'SttsApiTblData');
        rows.push(...got);
        const total = totalOf(j, 'SttsApiTblData');
        if (got.length < 1000 || (total != null && rows.length >= total)) break;
    }
    return parseData(rows, itmId);
}

async function getConversion(env = process.env, now = Date.now(), fetchFn = fetch) {
    if (memo && now - memo.at < CACHE_MS) return memo.value;
    const key = String(env.REB_API_KEY || '').trim();
    if (!key) return { ok: false, reason: 'no_key' };
    let statblId = String(env.REB_STATBL_ID || '').trim();
    let tableName = '';
    if (!statblId) {
        if (!tableMemo || now - tableMemo.at > 7 * 86400e3) {
            const t = await findTable(key, fetchFn);
            if (t) tableMemo = { at: now, id: t.STATBL_ID, name: t.STATBL_NM || '' };
        }
        if (!tableMemo) return { ok: false, reason: 'no_table' };
        statblId = tableMemo.id;
        tableName = tableMemo.name;
    }
    const data = await fetchData(key, statblId, new Date(now), fetchFn, String(env.REB_ITM_ID || '').trim());
    if (!data) return { ok: false, reason: 'no_data' };
    const value = Object.assign(data, { table: tableName || statblId, source: '한국부동산원 R-ONE' });
    memo = { at: now, value };
    return value;
}

module.exports = async function handler(req, res) {
    let value;
    try { value = await getConversion(); } catch (e) { value = { ok: false, reason: 'error' }; }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    // 한 달에 한 번 나오는 통계라서 반나절 동안 같은 답을 재사용해요
    res.setHeader('Cache-Control', value.ok
        ? 'public, max-age=3600, s-maxage=43200, stale-while-revalidate=86400'
        : 'public, max-age=600, s-maxage=600');
    res.statusCode = 200;
    res.end(JSON.stringify(value));
};
module.exports._test = { rowsOf, pickTable, scoreTable, parseData, fetchData, findTable, getConversion, reset: () => { memo = null; tableMemo = null; } };
