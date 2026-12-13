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

// R-ONE 처리 결과 코드(INFO-000 정상, ERROR-… 오류)를 찾아요. head 안이나 맨 위 RESULT 에 있어요.
function resultOf(json, name) {
    if (!json || typeof json !== 'object') return null;
    const pick = r => r && (r.CODE || r.MESSAGE) ? { code: String(r.CODE || ''), message: String(r.MESSAGE || '') } : null;
    if (json.RESULT) return pick(json.RESULT);
    const box = json[name];
    const head = Array.isArray(box) ? (box.find(p => p && p.head) || {}).head : box && box.head;
    const list = Array.isArray(head) ? head : [head || {}];
    for (const h of list) if (h && h.RESULT) return pick(h.RESULT);
    return null;
}

// 점검 글에 키가 섞여 나가지 않게 지워요
function scrub(text, key) {
    let t = String(text == null ? '' : text);
    if (key) t = t.split(key).join('***');
    return t.slice(0, 300);
}

// 답을 받아 { http, json, error } 로 돌려줘요. 실패해도 이유를 남겨요.
async function getJson(url, fetchFn, timeoutMs = 8000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const r = await fetchFn(url, { signal: ctl.signal });
        const http = r.status || (r.ok ? 200 : 0);
        let json = null, error = '';
        try { json = await r.json(); } catch (e) { error = 'not_json'; }
        if (!r.ok) error = 'http_' + http;
        return { http, json, error };
    } catch (e) {
        return { http: 0, json: null, error: e && e.name === 'AbortError' ? 'timeout' : 'network' };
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

async function findTable(key, fetchFn, trace = {}) {
    const all = [];
    const info = trace.list = { http: null, code: '', message: '', error: '', total: null, rows: 0, sample_mode: false, matches: [] };
    for (let p = 1; p <= 5; p++) {
        const g = await getJson(`${BASE}SttsApiTbl.do?KEY=${encodeURIComponent(key)}&Type=json&pIndex=${p}&pSize=1000`, fetchFn);
        const j = g.json;
        const res = resultOf(j, 'SttsApiTbl') || {};
        if (p === 1) {
            info.http = g.http; info.error = g.error;
            info.code = res.code || ''; info.message = scrub(res.message, key);
        }
        const rows = rowsOf(j, 'SttsApiTbl');
        all.push(...rows);
        const total = totalOf(j, 'SttsApiTbl');
        if (total != null) info.total = total;
        if (rows.length < 1000 || (total != null && all.length >= total)) break;
    }
    info.rows = all.length;
    // 키를 넣었는데도 5줄만 오면 R-ONE이 키를 받아 주지 않고 '샘플'로 답한 거예요 (승인 전이거나 키가 틀림)
    info.sample_mode = all.length > 0 && all.length <= 5 && info.total != null && info.total > 5;
    info.matches = all.filter(t => scoreTable(t) >= 0)
        .map(t => ({ id: t.STATBL_ID, name: t.STATBL_NM, cycle: t.DTACYCLE_CD, score: scoreTable(t) }))
        .sort((a, b) => b.score - a.score).slice(0, 12);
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

async function fetchData(key, statblId, now, fetchFn, itmId, trace = {}) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 14, 1));
    const rows = [];
    const info = trace.data = { statbl_id: statblId, start: yyyymm(start), end: yyyymm(now), http: null, code: '', message: '', error: '', total: null, rows: 0 };
    for (let p = 1; p <= 10; p++) {
        let url = `${BASE}SttsApiTblData.do?KEY=${encodeURIComponent(key)}&Type=json&STATBL_ID=${encodeURIComponent(statblId)}` +
            `&DTACYCLE_CD=MM&START_WRTTIME=${yyyymm(start)}&END_WRTTIME=${yyyymm(now)}&pIndex=${p}&pSize=1000`;
        if (itmId) url += `&ITM_ID=${encodeURIComponent(itmId)}`;
        const g = await getJson(url, fetchFn);
        const j = g.json;
        const res = resultOf(j, 'SttsApiTblData') || {};
        if (p === 1) {
            info.http = g.http; info.error = g.error;
            info.code = res.code || ''; info.message = scrub(res.message, key);
        }
        const got = rowsOf(j, 'SttsApiTblData');
        rows.push(...got);
        const total = totalOf(j, 'SttsApiTblData');
        if (total != null) info.total = total;
        if (got.length < 1000 || (total != null && rows.length >= total)) break;
    }
    info.rows = rows.length;
    info.items = [...new Set(rows.map(r => `${r.ITM_ID || ''} ${r.ITM_NM || ''}`.trim()))].slice(0, 10);
    info.regions = [...new Set(rows.map(r => String(r.CLS_NM || '').trim()))].slice(0, 30);
    info.months = [...new Set(rows.map(timeKey).filter(Boolean))].sort().slice(-3);
    return parseData(rows, itmId);
}

// 실패하면 reason 과 R-ONE이 돌려준 코드·글(rone)을 같이 알려 줘요
function failure(reason, part) {
    const out = { ok: false, reason };
    if (part && (part.code || part.message || part.error || part.http)) {
        out.rone = { http: part.http, code: part.code, message: part.message, error: part.error };
    }
    return out;
}

async function getConversion(env = process.env, now = Date.now(), fetchFn = fetch, trace = null) {
    const fresh = !!trace;
    trace = trace || {};
    if (!fresh && memo && now - memo.at < CACHE_MS) return memo.value;
    const key = String(env.REB_API_KEY || '').trim();
    if (!key) return failure('no_key');
    let statblId = String(env.REB_STATBL_ID || '').trim();
    let tableName = '';
    if (!statblId) {
        let tm = fresh ? null : tableMemo;
        if (!tm || now - tm.at > 7 * 86400e3) {
            const t = await findTable(key, fetchFn, trace);
            tm = t ? { at: now, id: t.STATBL_ID, name: t.STATBL_NM || '' } : null;
            if (tm) tableMemo = tm;
        }
        if (!tm) {
            const l = trace.list || {};
            if (l.error || l.http !== 200 || (l.code && !/^INFO-000/.test(l.code))) return failure('list_failed', l);
            if (l.sample_mode) return failure('key_not_accepted', l);
            return failure('no_table', l);
        }
        statblId = tm.id;
        tableName = tm.name;
    }
    const data = await fetchData(key, statblId, new Date(now), fetchFn, String(env.REB_ITM_ID || '').trim(), trace);
    if (!data) {
        const d = trace.data || {};
        if (d.error || d.http !== 200 || (d.code && !/^INFO-000/.test(d.code))) return failure('data_failed', d);
        return failure('no_data', d);
    }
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
module.exports.getConversion = getConversion;
module.exports._test = { rowsOf, resultOf, scrub, pickTable, scoreTable, parseData, fetchData, findTable, getConversion, reset: () => { memo = null; tableMemo = null; } };
