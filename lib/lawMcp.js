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

// 질문 하나에 대해: 관련 조문(상황 검색) + 대법원 '다' 판례 2건까지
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
            if (text && text.trim()) grounds.push({ id: 'mcp-law', kind: 'law', title: '법제처 조문 검색 결과', text: clip(text), url: firstLink(text), from: 'law.go.kr' });
        } catch (e) { if (opts.log) opts.log(e.message); }
    }

    const ps = c.tool('search_precedent');
    const pg = c.tool('get_precedent');
    if (ps && left() > 1500) {
        try {
            const text = await c.call(ps.name, queryArgs(ps, question, { 'court|법원|curt|org': '대법원' }));
            const nos = [...new Set((String(text).match(CASE_DA_RE) || []).map(s => s.replace(/\s/g, '')))].slice(0, 2);
            for (const no of nos) {
                if (!pg || left() < 1500) break;
                try {
                    const body = await c.call(pg.name, queryArgs(pg, no));
                    if (!/대법원/.test(body)) continue;
                    const d = String(body).match(/(\d{4})\s*[.\-년]\s*(\d{1,2})\s*[.\-월]\s*(\d{1,2})/);
                    precedents.push({
                        id: 'mcp-' + no, kind: 'precedent', court: '대법원', case_no: no,
                        decided: d ? `${d[1]}-${d[2].padStart(2, '0')}-${d[3].padStart(2, '0')}` : '',
                        title: '대법원 ' + no, text: clip(body), url: firstLink(body), from: 'law.go.kr'
                    });
                } catch (e) { if (opts.log) opts.log(e.message); }
            }
        } catch (e) { if (opts.log) opts.log(e.message); }
    }
    return { grounds, precedents };
}

module.exports = { McpClient, parseRpc, queryArgs, getClient, liveSources, URL_DEFAULT, reset: () => { toolMemo = null; } };
