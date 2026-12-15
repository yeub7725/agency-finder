// 지도 안내 '적용되는 보호' 칸에 마우스를 올리면 보여 줄 조문 전문을 법제처에서 받아 와요 (Vercel).
// 법제처 OPEN LAW MCP(https://www.law.go.kr/lawmcp, 키 없음)를 써요. 조문 글은 사이트에 따로 저장하지 않고
// 그때그때 현행 조문을 받아 오고, 하루 동안만 기억해요.
//   /api/law-article?law=주택임대차보호법&a=3,3-2,8   (3-2 는 제3조의2)
//   /api/law-article?tools=1   법제처 도구 목록(이름·입력 칸 이름)만 보여 줘요 (점검용)
'use strict';
const lawMcp = require('../lib/lawMcp');

const LAWS = ['주택임대차보호법', '상가건물임대차보호법'];
const MAX_ARTICLES = 12;
const DAY = 24 * 3600e3;
const memo = new Map();   // key → { at, data }

const plain = t => String(t || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
const ymd = t => { const d = String(t || '').replace(/\D/g, ''); return d.length >= 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : ''; };

function tryJson(text) {
    const t = String(text || '').trim();
    const first = t.search(/[\[{]/);
    if (first < 0) return null;
    const open = t[first], close = open === '{' ? '}' : ']';
    const last = t.lastIndexOf(close);
    if (last <= first) return null;
    try { return JSON.parse(t.slice(first, last + 1)); } catch (e) { return null; }
}
function field(o, names, depth = 0) {
    if (!o || typeof o !== 'object' || depth > 4) return '';
    for (const n of names) if (o[n] != null && typeof o[n] !== 'object' && String(o[n]).trim() !== '') return String(o[n]).trim();
    for (const v of Object.values(o)) {
        if (v && typeof v === 'object') { const f = field(v, names, depth + 1); if (f) return f; }
    }
    return '';
}
// 객체 안의 모든 조문 비슷한 묶음을 모아요
function articleNodes(j, out = [], depth = 0) {
    if (!j || typeof j !== 'object' || depth > 6) return out;
    if (Array.isArray(j)) { j.forEach(x => articleNodes(x, out, depth + 1)); return out; }
    const keys = Object.keys(j);
    if (keys.some(k => /^(조문내용|조문번호|article_no|articleNo|jo)$/i.test(k))) out.push(j);
    Object.values(j).forEach(v => { if (v && typeof v === 'object') articleNodes(v, out, depth + 1); });
    return out;
}

// "3-2" → { no: 3, br: 2, label: '제3조의2' }
function parseArticle(s) {
    const m = String(s || '').trim().match(/^(\d{1,3})(?:-(\d{1,2}))?$/);
    if (!m) return null;
    const no = +m[1], br = m[2] ? +m[2] : 0;
    return { no, br, label: `제${no}조${br ? '의' + br : ''}`, key: `${no}-${br}` };
}

// 조문 묶음 하나를 화면에 보일 글로 (항·호·목까지 이어 붙여요)
function nodeText(n) {
    const parts = [];
    const head = plain(field(n, ['조문내용', 'content', 'text']));
    if (head) parts.push(head);
    const walk = (x, depth = 0) => {
        if (!x || typeof x !== 'object' || depth > 6) return;
        if (Array.isArray(x)) { x.forEach(y => walk(y, depth + 1)); return; }
        for (const [k, v] of Object.entries(x)) {
            if (/^(항내용|호내용|목내용)$/.test(k) && typeof v === 'string') parts.push(plain(v));
            else if (v && typeof v === 'object' && /^(항|호|목)$/.test(k)) walk(v, depth + 1);
        }
    };
    walk(n);
    return parts.filter(Boolean).join('\n');
}

function schemaProps(tool) { return Object.keys(((tool && tool.inputSchema) || {}).properties || {}); }

async function fetchArticles(law, arts, opts = {}) {
    const c = await lawMcp.getClient(Object.assign({ timeoutMs: 8000 }, opts));
    const tools = c.toolList || [];
    const byName = re => tools.find(t => re.test(t.name));
    const lawTool = byName(/^(get_law|get_law_text|get_law_detail|law_detail|get_law_article|get_article)$/i) || byName(/get.*law|law.*(detail|text|body)/i);
    const result = {};
    if (!lawTool) throw new Error('조문 도구를 찾지 못함');
    const props = schemaProps(lawTool);
    const lawKey = props.find(p => /law.?name|법령명|name|query|law$/i.test(p)) || props[0];
    const artKey = props.find(p => /article|jo|조문|조$/i.test(p) && p !== lawKey);
    let meta = {};
    const takeNodes = (text) => {
        const j = tryJson(text);
        if (!j) return [];
        meta = {
            enforced: ymd(field(j, ['시행일자', 'enforcement_date', 'effective_date'])) || meta.enforced || '',
            promulgated: ymd(field(j, ['공포일자', 'promulgation_date'])) || meta.promulgated || '',
            number: field(j, ['공포번호', 'promulgation_no']) || meta.number || ''
        };
        return articleNodes(j);
    };
    const keep = (n) => {
        const no = parseInt(field(n, ['조문번호', 'article_no', 'articleNo', 'jo']), 10);
        const br = parseInt(field(n, ['조문가지번호', '가지번호', 'branch']) || '0', 10) || 0;
        const isArt = !field(n, ['조문여부']) || field(n, ['조문여부']) === '조문';
        const a = arts.find(x => x.no === no && x.br === br);
        if (!a || !isArt || result[a.key]) return;
        const text = nodeText(n);
        if (text) result[a.key] = { label: a.label, title: field(n, ['조문제목', 'title']), text: text.slice(0, 6000) };
    };
    if (artKey) {
        for (const a of arts) {
            const args = { [lawKey]: law, [artKey]: artKey && /jo|번호|no/i.test(artKey) ? (a.br ? `${a.no}의${a.br}` : String(a.no)) : a.label };
            try { takeNodes(await c.call(lawTool.name, args)).forEach(keep); } catch (e) { if (opts.log) opts.log(e.message); }
        }
    } else {
        takeNodes(await c.call(lawTool.name, { [lawKey]: law })).forEach(keep);
    }
    return { tool: lawTool.name, meta, articles: result };
}

async function handler(req, res) {
    const q = req.query || {};
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
        if (q.tools) {
            const c = await lawMcp.getClient({ timeoutMs: 8000 });
            const list = (c.toolList || []).map(t => ({ name: t.name, props: schemaProps(t), required: ((t.inputSchema || {}).required) || [], about: String(t.description || '').slice(0, 160) }));
            res.status(200).send(JSON.stringify({ ok: true, server: c.serverInfo || null, tools: list }));
            return;
        }
        const law = String(q.law || '');
        if (!LAWS.includes(law)) { res.status(400).send(JSON.stringify({ ok: false, reason: 'law' })); return; }
        const arts = String(q.a || '').split(',').map(parseArticle).filter(Boolean).slice(0, MAX_ARTICLES);
        if (!arts.length) { res.status(400).send(JSON.stringify({ ok: false, reason: 'a' })); return; }
        const key = law + '|' + arts.map(a => a.key).join(',');
        const hit = memo.get(key);
        let data = hit && Date.now() - hit.at < DAY ? hit.data : null;
        if (!data) {
            data = await fetchArticles(law, arts, { log: m => console.error(m) });
            if (Object.keys(data.articles).length) memo.set(key, { at: Date.now(), data });
        }
        const found = Object.keys(data.articles).length;
        res.setHeader('Cache-Control', found ? 'public, s-maxage=86400, stale-while-revalidate=604800' : 'no-store');
        res.status(200).send(JSON.stringify({ ok: found > 0, law, source: '법제처 국가법령정보센터', ...data }));
    } catch (e) {
        console.error('law-article', e.message);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(JSON.stringify({ ok: false, reason: 'fetch' }));
    }
}

module.exports = handler;
module.exports.parseArticle = parseArticle;
module.exports.nodeText = nodeText;
module.exports.articleNodes = articleNodes;
