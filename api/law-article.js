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

// "3-2" → { no: 3, br: 2, label: '제3조의2' }
function parseArticle(s) {
    const m = String(s || '').trim().match(/^(\d{1,3})(?:-(\d{1,2}))?$/);
    if (!m) return null;
    const no = +m[1], br = m[2] ? +m[2] : 0;
    return { no, br, label: `제${no}조${br ? '의' + br : ''}`, key: br ? `${no}-${br}` : String(no) };
}

// 법제처 get_article 답(JSON: 제목·본문·항[항번호·내용·호[호번호·내용·목[목번호·내용]]])을 화면에 보일 글로
function nodeText(n) {
    const lines = [];
    const add = (num, txt, indent) => {
        let t = plain(txt);
        if (!t) return;
        const no = plain(num);
        if (no && !t.startsWith(no)) t = no + ' ' + t;
        lines.push(indent + t);
    };
    let head = plain(n['본문'] || n['조문내용'] || '');
    head = head.replace(/^제\s*\d+\s*조(의\s*\d+)?\s*(\([^)]*\))?\s*/, '');
    if (head) lines.push(head);
    const arr = v => Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : []);
    arr(n['항']).forEach(h => {
        add(h['항번호'], h['내용'] || h['항내용'], '');
        arr(h['호']).forEach(ho => {
            add(ho['호번호'], ho['내용'] || ho['호내용'], '  ');
            arr(ho['목']).forEach(m => add(m['목번호'], m['내용'] || m['목내용'], '    '));
        });
    });
    return lines.join('\n');
}

function schemaProps(tool) { return Object.keys(((tool && tool.inputSchema) || {}).properties || {}); }

async function fetchArticles(law, arts, opts = {}) {
    const c = await lawMcp.getClient(Object.assign({ timeoutMs: 8000 }, opts));
    const tool = c.tool('get_article');
    if (!tool) throw new Error('get_article 도구 없음');
    const result = {};
    let meta = {};
    const raws = [];
    for (const a of arts) {
        const args = { law_name: law, no: a.no };
        if (a.br) args.branch = a.br;
        let text = '';
        try { text = await c.call(tool.name, args); } catch (e) { if (opts.log) opts.log(e.message); continue; }
        if (opts.raw) raws.push(text.slice(0, 600));
        const j = tryJson(text);
        let body = '', title = '';
        if (j && typeof j === 'object') {
            meta = {
                enforced: ymd(field(j, ['법령_시행일자', '시행일자', 'enforcement_date', 'ef_yd'])) || meta.enforced || '',
                promulgated: ymd(field(j, ['법령_공포일자', '공포일자'])) || meta.promulgated || '',
                number: field(j, ['법령_공포번호', '공포번호']) || meta.number || ''
            };
            title = plain(field(j, ['제목', '조문제목', 'title']));
            body = nodeText(j);
        } else {
            body = plain(text);
            const m = body.match(/시행\s*(\d{4})\s*[.\-]\s*(\d{1,2})\s*[.\-]\s*(\d{1,2})/);
            if (m && !meta.enforced) meta.enforced = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
        }
        if (body) result[a.key] = { label: a.label, title, text: body.slice(0, 6000) };
    }
    return opts.raw ? { tool: tool.name, meta, articles: result, raw: raws } : { tool: tool.name, meta, articles: result };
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
        let data = !q.raw && hit && Date.now() - hit.at < DAY ? hit.data : null;
        if (!data) {
            data = await fetchArticles(law, arts, { log: m => console.error(m), raw: !!q.raw });
            if (Object.keys(data.articles).length && !q.raw) memo.set(key, { at: Date.now(), data });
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
