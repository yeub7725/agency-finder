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

module.exports = { pdfDocs, lawKey, mergeLaws, lawMcpMode, lawLink };
