// law-pdf 폴더에 올린 법령 PDF에서 뽑은 글(data/law/pdf_laws.json)을 질문창 근거로 바꿔요.
// JSON은 scripts/build_pdf_laws.py 로 만들어요 (배포 때 자동으로 만들지 않아요).
let data = null;
try { data = require('../data/law/pdf_laws.json'); } catch (e) { data = null; }

const MAX = 3000;
const lawLink = (law, art) => art
    ? `https://www.law.go.kr/법령/${encodeURIComponent(String(law).replace(/\s/g, ''))}/${encodeURIComponent(art)}`
    : '';

function pdfDocs(json = data) {
    const items = (json && Array.isArray(json.items)) ? json.items : [];
    return items
        .filter(it => it && it.law && it.text)
        .map((it, i) => ({
            id: 'pdf-' + (i + 1),
            kind: 'law',
            title: it.article ? `${it.law} ${it.article}${it.title ? '(' + it.title + ')' : ''}` : `${it.law} (${it.title || it.file})`,
            text: String(it.text).slice(0, MAX),
            url: it.kind === 'law' ? lawLink(it.law, it.article) : '',
            file: it.file || '',
            law: it.law,
            from: 'pdf'
        }));
}

// 같은 조문이 PDF와 법제처에서 두 번 나오지 않게, "법령명제N조(의M)"로 비교해요
const SHORT = [[/^주임법/, '주택임대차보호법'], [/^상임법/, '상가건물임대차보호법'], [/^부동산거래신고법/, '부동산거래신고등에관한법률']];
function lawKey(title) {
    let t = String(title || '').replace(/\s/g, '');
    SHORT.forEach(([re, full]) => { t = t.replace(re, full); });
    const m = t.match(/^(.+?)(제\d+조(?:의\d+)?)/);
    return m ? m[1] + m[2] : t;
}
function mergeLaws(first, second, max) {
    const seen = new Set(), out = [];
    first.concat(second).forEach(g => {
        const k = lawKey(g.title);
        if (seen.has(k)) return;
        seen.add(k); out.push(g);
    });
    return out.slice(0, max);
}

// LAW_MCP: (비워 두면) 늘 법제처도 찾음 / fallback = 올린 PDF·사이트 법령에서 못 찾을 때만 / off = 안 찾음
function lawMcpMode(env = process.env) {
    const v = String(env.LAW_MCP || '').trim().toLowerCase();
    if (v === 'off') return 'off';
    if (v === 'fallback') return 'fallback';
    return 'on';
}

// ---- 올린 법령 전용 검색 ----
// 법령 글은 말투가 딱딱해서 질문과 낱말이 잘 안 맞아요. 그래서
//  1) 조문 제목에 맞는 낱말이 있으면 점수를 더 주고
//  2) 사이트마다 중요한 법(priority 0~3)에 점수를 더 줘요.
const QC = require('./queryCheck');
const STOP = new Set(['있나요', '되나요', '하나요', '어떻게', '얼마', '까지', '경우', '수있', '있는', '하는', '하면', '해야', '나요', '인가', '은데', '는데', '합니다', '습니다', '니다', ...QC.ENDING_GRAMS]);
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
const artNo = a => { const m = String(a || '').match(/제(\d+)조/); return m ? Number(m[1]) : 0; };
function buildPdfIndex(docs, { expand = t => t, priority = () => 0 } = {}) {
    const items = docs.map(d => {
        const m = String(d.title).match(/^(.*?)\s*(제\d+조(?:의\d+)?)?\(([^)]*)\)$/) || [];
        const law = d.law || m[1] || d.title, artTitle = m[3] || '';
        // 긴 조문은 낱말이 많아 아무 질문에나 걸리기 쉬워서 조금 깎아요
        const longPenalty = 1 / (1 + 0.2 * Math.max(0, Math.log2(String(d.text).length / 600)));
        return { doc: d, g: grams(expand(`${d.title} ${QC.indexText(d.text)}`)), tg: grams(expand(artTitle)), prio: priority(law, artNo(d.title)), longPenalty };
    });
    const df = new Map();
    items.forEach(it => it.g.forEach(x => df.set(x, (df.get(x) || 0) + 1)));
    const N = items.length || 1;
    const idf = x => Math.log(1 + N / (1 + (df.get(x) || 0)));
    return {
        size: items.length,
        search(query, { limit = 3, min = 0.12, rel = 0.5 } = {}) {
            const qtext = expand(QC.searchText(query));
            const qg = grams(qtext), wm = QC.gramWords(qtext, STOP);
            let total = 0;
            qg.forEach(x => { total += idf(x); });
            if (!total) return [];
            return items.map(it => {
                let hit = 0, th = 0; const got = [];
                qg.forEach(x => {
                    if (it.g.has(x)) { hit += idf(x); got.push(x); }
                    if (it.tg.has(x)) th += idf(x);
                });
                const base = QC.enough(got, wm, hit / total) ? hit / total + 0.6 * th / total : 0;
                return { doc: it.doc, score: base * (1 + 0.25 * it.prio) * it.longPenalty };
            })
                .filter(r => r.score >= min)
                .sort((a, b) => b.score - a.score)
                .filter((r, i, arr) => r.score >= arr[0].score * rel)
                .slice(0, limit);
        }
    };
}

module.exports = { buildPdfIndex, grams, pdfDocs, lawKey, mergeLaws, lawMcpMode, lawLink };
