// 법제처 OPEN LAW MCP 서버(https://www.law.go.kr/lawmcp)를 서버에서 바로 불러요.
// 법제처 안내: 로그인·인증키 없이 쓰는 공개 서버. 도구 이름과 입력 칸은 서버에 물어봐서(tools/list) 맞춰요.
'use strict';

const URL_DEFAULT = 'https://www.law.go.kr/lawmcp';
const CASE_DA_RE = /\d{2,4}\s*다[가-힣]?\s*\d+/g;
const TEXT_MAX = 1500;

let toolMemo = null;   // { at, url, tools }

// 답이 JSON 이거나 SSE(data: 줄) 둘 다 읽어요
function parseRpc(text, id) {
    const t = String(text || '').trim();
    if (!t) return null;
    const pick = list => list.find(m => m && m.id === id) || list.find(m => m && (m.result || m.error)) || null;
    if (t[0] === '{' || t[0] === '[') {
        try { const j = JSON.parse(t); return Array.isArray(j) ? pick(j) : j; } catch (e) { /* SSE 로 다시 */ }
    }
    const msgs = [];
    let buf = [];
    t.split(/\r?\n/).forEach(line => {
        if (line.startsWith('data:')) buf.push(line.slice(5).trimStart());
        else if (!line.trim() && buf.length) { try { msgs.push(JSON.parse(buf.join('\n'))); } catch (e) {} buf = []; }
    });
    if (buf.length) { try { msgs.push(JSON.parse(buf.join('\n'))); } catch (e) {} }
    return pick(msgs);
}

class McpClient {
    constructor(url, fetchFn, timeoutMs) {
        this.url = url || URL_DEFAULT;
        this.fetch = fetchFn || fetch;
        this.timeoutMs = timeoutMs || 8000;
        this.session = null;
        this.nextId = 1;
    }
    async post(body, expectReply = true) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
        try {
            const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'User-Agent': 'agency-finder/1.0' };
            if (this.session) headers['Mcp-Session-Id'] = this.session;
            if (this.protocol) headers['MCP-Protocol-Version'] = this.protocol;
            const r = await this.fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctl.signal });
            const sid = r.headers && (typeof r.headers.get === 'function' ? r.headers.get('mcp-session-id') : r.headers['mcp-session-id']);
            if (sid) this.session = sid;
            if (!expectReply) return null;
            const text = await r.text();
            if (!r.ok) throw new Error('law mcp ' + r.status + ' ' + text.slice(0, 200));
            const msg = parseRpc(text, body.id);
            if (!msg) throw new Error('law mcp: 답을 읽지 못함');
            if (msg.error) throw new Error('law mcp error ' + JSON.stringify(msg.error).slice(0, 200));
            return msg.result;
        } finally { clearTimeout(timer); }
    }
    rpc(method, params) { return this.post({ jsonrpc: '2.0', id: this.nextId++, method, params: params || {} }); }
    async init() {
        const res = await this.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agency-finder', version: '1.0' } });
        this.protocol = (res && res.protocolVersion) || '2025-03-26';
        this.serverInfo = res && res.serverInfo;
        try { await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, false); } catch (e) { /* 없어도 돼요 */ }
        return res;
    }
    async tools() {
        const out = [];
        let cursor;
        for (let i = 0; i < 5; i++) {
            const r = await this.rpc('tools/list', cursor ? { cursor } : {});
            out.push(...((r && r.tools) || []));
            cursor = r && r.nextCursor;
            if (!cursor) break;
        }
        return out;
    }
    async call(name, args) {
        const r = await this.rpc('tools/call', { name, arguments: args });
        const text = ((r && r.content) || []).filter(c => c && c.type === 'text').map(c => c.text).join('\n');
        if (r && r.isError) throw new Error('law mcp tool error ' + text.slice(0, 200));
        return text || (r && r.structuredContent ? JSON.stringify(r.structuredContent) : '');
    }
}

// 도구의 입력 칸 중에서 질문을 넣을 칸을 골라요
function queryArgs(tool, query, extra) {
    const schema = (tool && tool.inputSchema) || {};
    const props = schema.properties || {};
    const names = Object.keys(props);
    const req = schema.required || [];
    const isStr = n => !props[n].type || props[n].type === 'string' || (Array.isArray(props[n].type) && props[n].type.includes('string'));
    const prefer = /^(query|q|situation|keyword|keywords|text|question|search|검색어|질문|상황)$/i;
    const key = names.find(n => prefer.test(n) && isStr(n)) || req.find(n => isStr(n)) || names.find(isStr);
    const args = {};
    if (key) args[key] = query;
    Object.entries(extra || {}).forEach(([re, val]) => {
        const n = names.find(x => new RegExp(re, 'i').test(x) && x !== key);
        if (n) args[n] = val;
    });
    return args;
}

async function getClient(opts = {}) {
    const url = opts.url || URL_DEFAULT;
    const c = new McpClient(url, opts.fetchFn, opts.timeoutMs);
    await c.init();
    const now = Date.now();
    if (toolMemo && toolMemo.url === url && now - toolMemo.at < 6 * 3600e3) c.toolList = toolMemo.tools;
    else { c.toolList = await c.tools(); toolMemo = { at: now, url, tools: c.toolList }; }
    c.tool = name => c.toolList.find(t => t.name === name);
    return c;
}

const firstLink = t => { const m = String(t).match(/https:\/\/www\.law\.go\.kr\/[^\s)"'\]<>]+/); return m ? m[0] : ''; };
const clip = t => String(t || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, TEXT_MAX);

// ---- 법제처 도구 답(JSON)을 사람이 읽는 조문·판례로 바꿔요. 날것 JSON은 화면에도 AI에도 넘기지 않아요. ----
function tryJson(text) {
    const t = String(text || '').trim();
    if (!t) return null;
    const first = t.search(/[\[{]/);
    if (first < 0) return null;
    const open = t[first], close = open === '{' ? '}' : ']';
    const last = t.lastIndexOf(close);
    if (last <= first) return null;
    try { return JSON.parse(t.slice(first, last + 1)); } catch (e) { return null; }
}
const looksJson = t => /^\s*[\[{]/.test(String(t || '')) || /"[^"]+"\s*:/.test(String(t || '').slice(0, 300));

// 결과 목록(배열)을 찾아요: '결과', results, items … 이름이 달라도 객체 배열이면 써요
function listOf(j) {
    if (!j) return [];
    if (Array.isArray(j)) return j.filter(x => x && typeof x === 'object');
    for (const k of ['결과', 'results', 'result', 'items', 'data', '목록', 'list', 'laws', 'precedents', '판례', '판례목록']) {
        if (Array.isArray(j[k])) return j[k].filter(x => x && typeof x === 'object');
        if (j[k] && typeof j[k] === 'object') { const inner = listOf(j[k]); if (inner.length) return inner; }
    }
    for (const v of Object.values(j)) if (Array.isArray(v) && v.length && typeof v[0] === 'object') return v;
    return [];
}
// 여러 이름 중 처음 값이 있는 칸 (안쪽 객체까지 찾아요)
function field(o, names, depth = 0) {
    if (!o || typeof o !== 'object' || depth > 3) return '';
    for (const n of names) if (o[n] != null && String(o[n]).trim() !== '') return String(o[n]).trim();
    for (const v of Object.values(o)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) { const f = field(v, names, depth + 1); if (f) return f; }
    }
    return '';
}
const plain = t => String(t || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
const ymd = t => { const d = String(t || '').replace(/\D/g, ''); return d.length >= 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : ''; };

// 임대차 질문에 맞는 조문인지: 주임법·상임법(시행령 포함), 민법 임대차(제618~654조)
function leaseScore(lawName, artNo) {
    const n = String(lawName || '').replace(/\s/g, '');
    if (/^주택임대차보호법/.test(n)) return /시행령|시행규칙/.test(n) ? 2 : 3;
    if (/^상가건물임대차보호법/.test(n)) return /시행령|시행규칙/.test(n) ? 2 : 3;
    if (/^민간임대주택에관한특별법/.test(n)) return 1;
    if (n === '민법') return artNo >= 618 && artNo <= 654 ? 3 : 0;
    return 0;
}

// search_situation 답 → 근거 조문 카드 (관련 있는 것만, 최대 3개)
function lawGrounds(text, max = 3, scoreFn = leaseScore) {
    const j = tryJson(text);
    if (!j) return null;   // JSON 이 아니면 null (부르는 쪽이 판단)
    const out = [];
    for (const it of listOf(j)) {
        const law = field(it, ['법령명', '법령명한글', 'law_name', 'lawName', '법령']);
        const art = field(it, ['조문', '조문번호표시', 'article']);
        const no = parseInt(field(it, ['조문번호', 'article_no', 'jo']) || (art.match(/\d+/) || [''])[0], 10) || 0;
        const branch = field(it, ['가지번호', 'branch']);
        const title = field(it, ['조문제목', 'title', '제목']);
        let body = plain(field(it, ['발췌', '조문내용', 'content', 'text', '내용']));
        if (!law || !body) continue;
        if (scoreFn(law, no) <= 0) continue;
        const artLabel = art || (no ? `제${no}조${branch ? '의' + branch : ''}` : '');
        body = body.replace(/^제\d+조(의\d+)?\s*(\([^)]*\))?\s*/, '');
        const key = law + artLabel;
        if (out.some(g => g._key === key)) continue;
        out.push({
            _key: key, id: 'mcp-' + key, kind: 'law',
            title: `${law} ${artLabel}${title ? '(' + title + ')' : ''}`.trim(),
            text: body.slice(0, 900),
            url: artLabel ? `https://www.law.go.kr/법령/${encodeURIComponent(law.replace(/\s/g, ''))}/${encodeURIComponent(artLabel)}` : '',
            from: 'law.go.kr'
        });
        if (out.length >= max) break;
    }
    return out.map(({ _key, ...g }) => g);
}

// search_precedent 답 → 사건번호. level 'supreme' 은 대법원 '다', 'lower' 는 고등·지방법원 민사(가합·가단·가소·나)
const CASE_DA_ONE = /^\d{2,4}다[가-힣]?\d+$/;
const CASE_LOWER_ONE = /^\d{2,4}(가합|가단|가소|나)\d+$/;
function precedentNumbers(text, max = 2, level = 'supreme') {
    const j = tryJson(text);
    const out = [];
    const add = (no, court) => {
        const n = String(no || '').replace(/\s/g, '');
        if (out.some(o => o.no === n)) return;
        if (level === 'supreme' && CASE_DA_ONE.test(n) && (!court || /대법원/.test(court))) out.push({ no: n, court: '대법원' });
        if (level === 'lower' && CASE_LOWER_ONE.test(n) && /(고등법원|지방법원|지원)/.test(court || '')) out.push({ no: n, court });
    };
    const list = listOf(j);
    if (list.length) {
        for (const it of list) add(field(it, ['사건번호', 'case_no', 'caseNo', '사건']), field(it, ['법원명', '법원', 'court', 'court_name']));
    } else if (level === 'supreme') {
        (String(text).match(CASE_DA_RE) || []).forEach(n => add(n, ''));
    }
    return out.slice(0, max);
}

// get_precedent 답 → 판례 카드 (판결요지 우선, 없으면 판시사항). level 'lower' 면 고등·지방법원 판결만 받아요
function precedentCard(body, no, level = 'supreme', courtHint = '') {
    const j = tryJson(body);
    let court = '', decided = '', text = '';
    if (j && typeof j === 'object') {
        court = field(j, ['법원명', '법원', 'court']);
        decided = ymd(field(j, ['선고일자', '선고일', 'decided', 'date']));
        text = plain(field(j, ['판결요지', '요지', 'holding', 'summary']) || field(j, ['판시사항']) || field(j, ['판례내용', '전문', 'content']));
    } else if (!looksJson(body)) {
        court = /대법원/.test(body) ? '대법원' : '';
        const d = String(body).match(/(\d{4})\s*[.\-년]\s*(\d{1,2})\s*[.\-월]\s*(\d{1,2})/);
        decided = d ? `${d[1]}-${d[2].padStart(2, '0')}-${d[3].padStart(2, '0')}` : '';
        text = plain(body);
    }
    if (!text) return null;
    if (level === 'lower') {
        court = court || courtHint;
        if (!/(고등법원|지방법원|지원)/.test(court) || /대법원/.test(court)) return null;
    } else {
        if ((court && !/대법원/.test(court)) || (!court && !/대법원/.test(String(body)))) return null;
        court = '대법원';
    }
    return {
        id: 'mcp-' + no, kind: 'precedent', level, court, case_no: no, decided,
        title: `${court} ${no}`, text: clip(text),
        url: firstLink(body) || `https://www.law.go.kr/판례/(${encodeURIComponent(no)})`,
        from: 'law.go.kr'
    };
}

// 질문 하나에 대해: 관련 조문(상황 검색) + 대법원 '다' 판례 2건까지
// opts.lawScore: 어떤 법령의 조문을 쓸지 고르는 함수(기본은 임대차), opts.skipPrecedents: 판례는 찾지 않음
async function liveSources(question, opts = {}) {
    const started = Date.now();
    const budget = opts.budgetMs || 12000;
    const left = () => budget - (Date.now() - started);
    const c = await getClient(opts);
    const grounds = [], precedents = [];

    const sit = c.tool('search_situation') || c.tool('search_law_text');
    if (sit && left() > 1500) {
        try {
            const text = await c.call(sit.name, queryArgs(sit, question));
            const parsed = lawGrounds(text, opts.maxLaws || 3, opts.lawScore || leaseScore);
            if (parsed) grounds.push(...parsed);
            else if (text && text.trim() && !looksJson(text)) grounds.push({ id: 'mcp-law', kind: 'law', title: '법제처 조문 검색 결과', text: clip(plain(text)), url: firstLink(text), from: 'law.go.kr' });
        } catch (e) { if (opts.log) opts.log(e.message); }
    }

    const ps = c.tool('search_precedent');
    const pg = c.tool('get_precedent');
    if (ps && !opts.skipPrecedents && left() > 1500) {
        try {
            const text = await c.call(ps.name, queryArgs(ps, question, { 'court|법원|curt|org': '대법원' }));
            for (const { no } of precedentNumbers(text, 2, 'supreme')) {
                if (!pg || left() < 1500) break;
                try {
                    const card = precedentCard(await c.call(pg.name, queryArgs(pg, no)), no, 'supreme');
                    if (card) precedents.push(card);
                } catch (e) { if (opts.log) opts.log(e.message); }
            }
        } catch (e) { if (opts.log) opts.log(e.message); }
        // 대법원 판례가 없을 때만 고등·지방법원 민사 판결을 '하급심 참고'로 찾아요
        if (!precedents.length && !opts.skipLower && left() > 3000) {
            try {
                const text = await c.call(ps.name, queryArgs(ps, question));
                for (const { no, court } of precedentNumbers(text, 2, 'lower')) {
                    if (!pg || left() < 1500) break;
                    try {
                        const card = precedentCard(await c.call(pg.name, queryArgs(pg, no)), no, 'lower', court);
                        if (card) precedents.push(card);
                    } catch (e) { if (opts.log) opts.log(e.message); }
                }
            } catch (e) { if (opts.log) opts.log(e.message); }
        }
    }
    return { grounds, precedents };
}

module.exports = { leaseScore, McpClient, parseRpc, queryArgs, getClient, liveSources, lawGrounds, precedentNumbers, precedentCard, URL_DEFAULT, reset: () => { toolMemo = null; } };
