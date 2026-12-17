// 질문과 비슷한 근거를 사이트 자료(data/law)에서 찾는 간단한 검색.
// 한글 두 글자 조각(bigram)이 얼마나 겹치는지로 점수를 매겨요. 외부 서비스는 쓰지 않아요.
'use strict';

// 질문에 자주 나오는 말 → 자료에 쓰인 말
const SYNONYMS = [
    [/임대\s*사업자|등록\s*임대|민간\s*임대/g, ' 임대사업자 민간임대주택 '],
    [/월세|월차임/g, ' 차임 월세 '],
    [/전세금|보증금/g, ' 보증금 '],
    [/집주인|건물주|주인/g, ' 임대인 '],
    [/세입자|세들어|임차/g, ' 임차인 '],
    [/계약\s*연장|재계약|연장/g, ' 갱신 '],
    [/올려|인상|올리/g, ' 증액 증감 '],
    [/내려|인하|깎/g, ' 감액 증감 '],
    [/수리|고장|고쳐/g, ' 수선 '],
    [/원상회복|원상\s*복구|원래대로/g, ' 원상복구 '],
    [/복비|중개\s*수수료/g, ' 중개보수 '],
    [/이사|짐\s*빼|열쇠|비밀번호/g, ' 인도 퇴거 '],
    [/나가|중간에|중도\s*해지|해지/g, ' 해지 퇴거 '],
    [/못\s*받|안\s*돌려|반환/g, ' 반환 '],
    [/실거주|직접\s*살/g, ' 실거주 갱신거절 '],
];
const QC = require('./queryCheck');
const STOP = new Set(['있나요', '되나요', '하나요', '어떻게', '얼마', '까지', '경우', '수있', '있는', '하는', '하면', '해야', '나요', '인가', '은데', '는데', ...QC.ENDING_GRAMS]);

function expand(text) {
    let t = String(text || '');
    SYNONYMS.forEach(([re, add]) => { if (re.test(t)) t += add; re.lastIndex = 0; });
    return t;
}

function articles(text) {
    const out = new Set();
    const re = /제?\s*(\d+)\s*조(?:\s*의\s*(\d+))?/g;
    let m;
    while ((m = re.exec(text))) out.add('제' + m[1] + '조' + (m[2] ? '의' + m[2] : ''));
    return out;
}

function grams(text) {
    const g = new Set();
    const words = String(text || '').toLowerCase().match(/[가-힣a-z0-9]+/g) || [];
    words.forEach(w => {
        if (w.length >= 2 && !STOP.has(w)) g.add('w:' + w);
        for (let i = 0; i + 1 < w.length; i++) {
            const b = w.slice(i, i + 2);
            if (!STOP.has(b)) g.add(b);
        }
    });
    return g;
}

// docs: [{id, kind, title, text, ...}] → 검색기
function buildIndex(docs) {
    const items = docs.map(d => {
        const body = `${d.title || ''} ${d.topic || ''} ${d.related_law || ''} ${d.text || ''}`;
        return { doc: d, g: grams(expand(body)), arts: articles(`${d.title || ''} ${d.related_law || ''}`) };
    });
    const df = new Map();
    items.forEach(it => it.g.forEach(x => df.set(x, (df.get(x) || 0) + 1)));
    const N = items.length || 1;
    const idf = x => Math.log(1 + N / (1 + (df.get(x) || 0)));
    return {
        // min: 최소 점수, rel: 1등 점수의 몇 배 이상만 (덜 맞는 자료는 빼요)
        search(query, { limit = 4, min = 0.12, rel = 0.5, kinds = null } = {}) {
            const qtext = expand(QC.searchText(query));
            const qg = grams(qtext), wm = QC.gramWords(qtext, STOP);
            const qa = articles(query);
            // 자료에 없는 조각도 분모에 넣어서, 엉뚱한 질문이 우연히 한두 조각만 맞아 높은 점수를 받지 않게 해요
            let total = 0;
            qg.forEach(x => { total += idf(x); });
            if (!total && !qa.size) return [];
            return items
                .filter(it => !kinds || kinds.includes(it.doc.kind))
                .map(it => {
                    let hit = 0; const got = [];
                    qg.forEach(x => { if (it.g.has(x)) { hit += idf(x); got.push(x); } });
                    let score = (total && QC.enough(got, wm, hit / total)) ? hit / total : 0;
                    qa.forEach(a => { if (it.arts.has(a)) score += 0.6; });
                    return { doc: it.doc, score };
                })
                .filter(r => r.score >= min)
                .sort((a, b) => b.score - a.score)
                .filter((r, i, arr) => r.score >= arr[0].score * rel)
                .slice(0, limit);
        }
    };
}

// 판례 CSV (case_no,court,decided,topic,related_law,holding,source) 읽기. 따옴표 칸 지원.
function parseCsv(text) {
    const rows = [];
    let row = [], cell = '', q = false;
    const s = String(text || '').replace(/^﻿/, '');
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (q) {
            if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
            else if (c === '"') q = false;
            else cell += c;
        } else if (c === '"') q = true;
        else if (c === ',') { row.push(cell); cell = ''; }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && s[i + 1] === '\n') i++;
            row.push(cell); cell = '';
            if (row.some(v => v.trim() !== '')) rows.push(row);
            row = [];
        } else cell += c;
    }
    row.push(cell);
    if (row.some(v => v.trim() !== '')) rows.push(row);
    if (!rows.length) return [];
    const head = rows[0].map(h => h.trim());
    return rows.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()])));
}

// 판례는 두 단계예요.
// 1) 대법원 "다" 사건 (예: 2023다12345, 2010다카1234): 기준이 되는 판례 (level 'supreme')
// 2) 고등법원·지방법원 민사 사건 (가합·가단·가소·나): 대법원 판례가 없을 때만 '하급심 참고'로 보여요 (level 'lower')
const CASE_DA = /^\d{2,4}다[가-힣]?\d+$/;
const CASE_LOWER = /^\d{2,4}(가합|가단|가소|나)\d+$/;
const LOWER_COURT = /(고등법원|지방법원|지원)/;
function precedentLevel(court, caseNo) {
    const no = String(caseNo || '').replace(/\s/g, '');
    const c = String(court || '');
    if (/대법원/.test(c) && CASE_DA.test(no)) return 'supreme';
    if (LOWER_COURT.test(c) && CASE_LOWER.test(no)) return 'lower';
    return '';
}
function precedentDocs(csvRows, siteDocs) {
    const fromCsv = [];
    csvRows.forEach((r, i) => {
        const no = (r.case_no || '').replace(/\s/g, '');
        const level = precedentLevel(r.court, no);
        if (!level) return;
        const court = level === 'supreme' ? '대법원' : r.court.trim();
        fromCsv.push({ id: 'csv-' + (i + 1), kind: 'precedent', level, court, case_no: no, decided: r.decided, title: `${court} ${no}`, topic: r.topic, related_law: r.related_law, text: r.holding, url: r.source, from: 'csv' });
    });
    const have = new Set(fromCsv.map(d => d.case_no));
    const fromSite = (siteDocs || []).filter(d => d.kind === 'precedent' && CASE_DA.test(d.case_no || '') && !have.has(d.case_no)).map(d => Object.assign({ from: 'site', level: 'supreme', court: '대법원' }, d));
    return fromCsv.concat(fromSite);
}
// 대법원 판례가 하나라도 있으면 대법원만(최신순 3개), 없으면 하급심 참고(최신순 2개)
function choosePrecedents(list) {
    const seen = new Set();
    const lvl = p => p.level || precedentLevel(p.court || '대법원', p.case_no);
    const uniq = (list || []).filter(p => p && p.case_no && precedentLevel(p.court || '대법원', p.case_no) === lvl(p) && !seen.has(p.case_no) && seen.add(p.case_no));
    const supreme = uniq.filter(p => lvl(p) === 'supreme').sort(newestFirst).slice(0, 3);
    if (supreme.length) return supreme;
    return uniq.filter(p => lvl(p) === 'lower').sort(newestFirst).slice(0, 2);
}

// 최신순: 선고일이 있으면 그 날짜, 없으면 사건번호 앞 연도
function caseYearKey(d) {
    if (d.decided && /^\d{4}/.test(d.decided)) return d.decided;
    const m = String(d.case_no || '').match(/^(\d{2,4})/);
    if (!m) return '0000';
    let y = m[1];
    if (y.length === 2) y = (Number(y) > 40 ? '19' : '20') + y;
    return y + '-00-00';
}
const newestFirst = (a, b) => caseYearKey(b).localeCompare(caseYearKey(a));

// 직접 넣는 자료 1: data/law/notes/*.md (또는 .txt)
// "## 제목" 줄마다 한 덩어리로 나눠요. 제목이 없으면 파일 하나가 한 덩어리예요.
const NOTE_MAX = 1500;
function noteDocs(text, fileName) {
    const base = String(fileName || 'note').replace(/\.(md|txt)$/i, '');
    const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const parts = [];
    let cur = null;
    lines.forEach(l => {
        const h = l.match(/^#{1,3}\s+(.+?)\s*$/);
        if (h) { cur = { title: h[1], body: [] }; parts.push(cur); return; }
        if (!cur) { cur = { title: base, body: [] }; parts.push(cur); }
        cur.body.push(l);
    });
    return parts
        .map(p => ({ title: p.title.trim(), text: p.body.join('\n').replace(/\n{3,}/g, '\n\n').trim() }))
        .filter(p => p.text)
        .map((p, i) => {
            const src = p.text.match(/^출처\s*:\s*(https:\/\/\S+)\s*$/m);
            const text = p.text.replace(/^출처\s*:.*$/m, '').trim().slice(0, NOTE_MAX);
            return { id: `note-${base}-${i + 1}`, kind: 'note', title: p.title, text, url: src ? src[1] : '', from: 'user' };
        });
}

// 직접 넣는 자료 2: data/law/statutes.csv (조문)
// 열: law,article,title,text,source  예) 주택임대차보호법,제7조의2,월차임 전환 시 산정률의 제한,"보증금의 전부 또는 ...",https://www.law.go.kr/...
function statuteDocs(csvRows) {
    return (csvRows || [])
        .filter(r => (r.law || '').trim() && (r.text || '').trim())
        .map((r, i) => {
            const law = r.law.trim(), art = (r.article || '').trim(), t = (r.title || '').trim();
            return {
                id: 'statute-' + (i + 1), kind: 'law',
                title: `${law}${art ? ' ' + art : ''}${t ? ' (' + t + ')' : ''}`,
                text: r.text.trim().slice(0, NOTE_MAX),
                url: /^https:\/\//.test((r.source || '').trim()) ? r.source.trim() : '',
                from: 'user'
            };
        });
}

module.exports = { buildIndex, parseCsv, precedentDocs, choosePrecedents, precedentLevel, newestFirst, articles, expand, CASE_DA, CASE_LOWER, noteDocs, statuteDocs };
