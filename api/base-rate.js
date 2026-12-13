// 한국은행 기준금리를 받아 오는 서버 기능 (Vercel).
// Vercel 환경변수 ECOS_API_KEY 에 한국은행 ECOS Open API 인증키를 넣으면 자동으로 최신 값을 가져와요.
// 키가 없거나 한국은행 서버가 답하지 않으면 data/base_rate.json 값을 써요.
'use strict';
const fs = require('fs');
const path = require('path');

const TABLE = '722Y001';   // 한국은행 기준금리 및 여수신금리
const ITEM = '0101000';    // 한국은행 기준금리
const CACHE_MS = 6 * 3600e3;

let memo = null;

function fallback() {
    try {
        const j = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'base_rate.json'), 'utf8'));
        return { rate: Number(j.rate), date: j.decided, source: j.source || '한국은행', auto: false };
    } catch (e) {
        return { rate: 3.25, date: '2026-11-26', source: '한국은행 통화정책방향 (2026.11.26)', auto: false };
    }
}

const ymd = d => d.toISOString().slice(0, 10).replace(/-/g, '');
const dash = s => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

// ECOS 일별 자료에서 마지막 값과, 그 값이 시작된 날을 찾아요
function parseEcos(json) {
    const rows = (json && json.StatisticSearch && json.StatisticSearch.row) || [];
    const ok = rows
        .filter(r => /^\d{8}$/.test(String(r.TIME || '')) && r.DATA_VALUE !== '' && !isNaN(Number(r.DATA_VALUE)))
        .filter(r => !r.ITEM_NAME1 || /기준금리/.test(r.ITEM_NAME1))
        .sort((a, b) => String(a.TIME).localeCompare(String(b.TIME)));
    if (!ok.length) return null;
    const last = ok[ok.length - 1];
    const rate = Number(last.DATA_VALUE);
    let since = last.TIME;
    for (let i = ok.length - 1; i >= 0 && Number(ok[i].DATA_VALUE) === rate; i--) since = ok[i].TIME;
    return { rate, date: dash(last.TIME), since: dash(since) };
}

async function fromEcos(key, now = new Date(), fetchFn = fetch) {
    const start = new Date(now.getTime() - 400 * 86400e3);
    const url = `https://ecos.bok.or.kr/api/StatisticSearch/${encodeURIComponent(key)}/json/kr/1/1000/${TABLE}/D/${ymd(start)}/${ymd(now)}/${ITEM}`;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    try {
        const r = await fetchFn(url, { signal: ctl.signal });
        if (!r.ok) return null;
        const v = parseEcos(await r.json());
        if (!v || !(v.rate > 0 && v.rate < 20)) return null;
        return Object.assign(v, { source: '한국은행 ECOS', auto: true });
    } catch (e) {
        return null;
    } finally {
        clearTimeout(t);
    }
}

async function getRate(env = process.env, now = Date.now(), fetchFn = fetch) {
    if (memo && now - memo.at < CACHE_MS) return memo.value;
    const key = String(env.ECOS_API_KEY || '').trim();
    let value = key ? await fromEcos(key, new Date(now), fetchFn) : null;
    if (!value) value = fallback();
    if (value.auto) memo = { at: now, value };
    return value;
}

module.exports = async function handler(req, res) {
    const value = await getRate();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    // 브라우저와 Vercel이 몇 시간 동안 같은 답을 재사용해요
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=21600, stale-while-revalidate=86400');
    res.statusCode = 200;
    res.end(JSON.stringify(value));
};
module.exports._test = { parseEcos, fromEcos, getRate, fallback, reset: () => { memo = null; } };
