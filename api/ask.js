// 법령 질문창 서버 기능 (Vercel).
// AI 서비스는 Vercel 환경변수로만 정해요. 키는 페이지와 저장소에 넣지 않아요.
//   LLM_PROVIDER : google(기본) | openrouter | groq | mistral
//   LLM_API_KEY  : 그 서비스에서 만든 키
//   LLM_MODEL    : (선택) 모델 이름을 바꿀 때만
//   LLM_BASE_URL : (선택) 위 목록에 없는 OpenAI 호환 서비스를 쓸 때만
// 서비스를 바꾸려면 Vercel에서 이 값만 바꾸고 다시 배포하면 돼요.
'use strict';
const fs = require('fs');
const path = require('path');
const { buildIndex, parseCsv, precedentDocs, newestFirst, CASE_DA, noteDocs, statuteDocs } = require('../lib/lawSearch');
const lawMcp = require('../lib/lawMcp');

const MAX_LEN = 300;          // 질문 최대 글자 수
const PER_MIN = 5;            // 한 사람(IP)당 1분에 5번
const PER_DAY = 40;           // 한 사람(IP)당 하루 40번
const PROVIDERS = {
    google: { base: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemma-4-31b-it' },
    openrouter: { base: 'https://openrouter.ai/api/v1', model: 'google/gemma-4-31b-it:free' },
    groq: { base: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' },
    mistral: { base: 'https://api.mistral.ai/v1', model: 'mistral-small-latest' }
};
function llmConfig(env = process.env) {
    const name = String(env.LLM_PROVIDER || (env.GROQ_API_KEY && !env.LLM_API_KEY ? 'groq' : 'google')).trim().toLowerCase();
    const p = PROVIDERS[name] || {};
    return {
        provider: name,
        key: env.LLM_API_KEY || (name === 'groq' ? env.GROQ_API_KEY : '') || '',
        base: String(env.LLM_BASE_URL || p.base || '').replace(/\/+$/, ''),
        model: env.LLM_MODEL || p.model || ''
    };
}
const NOTICE = '이 답은 사이트에 정리된 법령과 판례만 보고 만든 참고용 안내예요. 법률 자문이 아니니, 실제 사건은 대한법률구조공단(132)이나 변호사와 상담해 주세요.';

let cache = null;
function loadData() {
    if (cache) return cache;
    const dir = path.join(__dirname, '..', 'data', 'law');
    const site = JSON.parse(fs.readFileSync(path.join(dir, 'site_law.json'), 'utf8'));
    let csvRows = [];
    try { csvRows = parseCsv(fs.readFileSync(path.join(dir, 'precedents.csv'), 'utf8')); } catch (e) { csvRows = []; }
    // 직접 넣은 조문(statutes.csv)과 메모(notes 폴더)도 근거로 써요
    let statutes = [];
    try { statutes = statuteDocs(parseCsv(fs.readFileSync(path.join(dir, 'statutes.csv'), 'utf8'))); } catch (e) { statutes = []; }
    let notes = [];
    try {
        fs.readdirSync(path.join(dir, 'notes')).filter(f => /\.(md|txt)$/i.test(f) && !/^readme/i.test(f)).sort().forEach(f => {
            notes = notes.concat(noteDocs(fs.readFileSync(path.join(dir, 'notes', f), 'utf8'), f));
        });
    } catch (e) { notes = []; }
    const grounds = statutes.concat(site.filter(d => d.kind === 'law' || d.kind === 'note'), notes);
    const precs = precedentDocs(csvRows, site);
    cache = { groundIdx: buildIndex(grounds), precIdx: buildIndex(precs), counts: { grounds: grounds.length, precedents: precs.length } };
    return cache;
}

// 간단한 요청 제한 (서버가 새로 뜨면 초기화돼요)
const hits = new Map();
function limited(ip, now = Date.now()) {
    const day = new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
    let h = hits.get(ip);
    if (!h || h.day !== day) h = { day, dayCount: 0, recent: [] };
    h.recent = h.recent.filter(t => now - t < 60e3);
    if (h.recent.length >= PER_MIN) { hits.set(ip, h); return '1분에 ' + PER_MIN + '번까지 물어볼 수 있어요. 잠시 뒤에 다시 해 주세요.'; }
    if (h.dayCount >= PER_DAY) { hits.set(ip, h); return '오늘 질문 횟수(' + PER_DAY + '번)를 다 썼어요. 내일 다시 해 주세요.'; }
    h.recent.push(now); h.dayCount++;
    hits.set(ip, h);
    if (hits.size > 5000) hits.clear();
    return null;
}

function retrieve(question) {
    const { groundIdx, precIdx } = loadData();
    const grounds = groundIdx.search(question, { limit: 4, min: 0.12 }).map(r => r.doc);
    const precedents = precIdx.search(question, { limit: 3, min: 0.15 }).map(r => r.doc).sort(newestFirst);
    return { grounds, precedents };
}

// 법제처 MCP(로그인·키 없는 공개 서버)에서 질문에 맞는 조문·판례를 바로 받아 사이트 자료와 합쳐요.
// 법제처가 늦거나 안 되면 사이트 자료만 써요. 환경변수 LAW_MCP=off 로 끌 수 있어요.
async function withLive(question, local, env = process.env, opts = {}) {
    if (String(env.LAW_MCP || '').toLowerCase() === 'off') return Object.assign({ live: false }, local);
    let live = { grounds: [], precedents: [] };
    try {
        live = await lawMcp.liveSources(question, Object.assign({ url: env.LAW_MCP_URL || undefined, budgetMs: 12000, log: m => console.error(m) }, opts));
    } catch (e) {
        console.error('law mcp', e.message);
        return Object.assign({ live: false }, local);
    }
    const grounds = live.grounds.concat(local.grounds).slice(0, 5);
    const seen = new Set();
    const precedents = live.precedents.concat(local.precedents)
        .filter(p => CASE_DA.test(p.case_no || '') && !seen.has(p.case_no) && seen.add(p.case_no))
        .sort(newestFirst).slice(0, 3);
    return { grounds, precedents, live: live.grounds.length + live.precedents.length > 0 };
}

function buildMessages(question, grounds, precedents) {
    const src = [];
    grounds.forEach((g, i) => src.push(`[근거${i + 1}] ${g.title}\n${g.text}`));
    precedents.forEach((p, i) => src.push(`[판례${i + 1}] 대법원 ${p.case_no}${p.decided ? ' (' + p.decided + ' 선고)' : ''}\n${p.text}`));
    const system = [
        '너는 한국 주택·상가 임대차 법률 정보를 쉽게 풀어 주는 도우미야.',
        '반드시 아래 [근거]와 [판례] 자료에 적힌 내용만 써. 자료에 없는 조문, 판례 번호, 숫자, 기간은 절대 지어내지 마.',
        '자료로 질문에 답할 수 없으면 다른 말 없이 "근거 없음"이라고만 써.',
        '근거끼리 내용이 부딪치면 가장 최근 대법원 판례([판례] 중 가장 최신)를 따르고 그렇게 했다고 밝혀.',
        '문장마다 어떤 자료에서 나왔는지 [근거1], [판례1]처럼 붙여.',
        '쉬운 한국어로, 6문장 이내로, 결론을 먼저 써. 머리말·인사·면책 문구는 쓰지 마(사이트가 따로 붙여).'
    ].join('\n');
    const user = `자료:\n${src.join('\n\n')}\n\n질문: ${question}`;
    return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

// 시스템 지시를 못 받는 모델이 있어서, 그럴 땐 지시를 질문 앞에 붙여 한 번 더 보내요
const mergeSystem = messages => [{ role: 'user', content: messages.map(m => m.content).join('\n\n') }];
// 생각 과정(<think>…</think>)을 답에 섞어 보내는 모델이 있어서 지워요
const stripThinking = t => String(t || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();

async function callLLM(messages, cfg) {
    const once = async msgs => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 25000);
        try {
            const headers = { 'Authorization': 'Bearer ' + cfg.key, 'Content-Type': 'application/json' };
            if (cfg.provider === 'openrouter') headers['X-Title'] = 'agency-finder';
            const r = await fetch(cfg.base + '/chat/completions', {
                method: 'POST',
                signal: ctrl.signal,
                headers,
                body: JSON.stringify({ model: cfg.model, messages: msgs, temperature: 0.2, max_tokens: 1200 })
            });
            if (!r.ok) { const t = await r.text().catch(() => ''); const e = new Error(cfg.provider + ' ' + r.status + ' ' + t.slice(0, 300)); e.status = r.status; e.body = t; throw e; }
            const j = await r.json();
            return stripThinking(j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content);
        } finally { clearTimeout(timer); }
    };
    try { return await once(messages); }
    catch (e) {
        if (e.status === 400 && /system|instruction|developer/i.test(e.body || '')) return once(mergeSystem(messages));
        throw e;
    }
}

// 답에 자료에 없는 판례 번호가 섞였는지 확인
const CASE_RE = /\d{2,4}\s*(?:다카|다|나|가합|가단|가소|구합|구단|두|누|도|노|므|르|스|마|카|고합|고단|헌마|헌바|헌가)\s*\d{2,}/g;
function unknownCases(answer, precedents, grounds) {
    const known = new Set(precedents.map(p => p.case_no));
    (grounds || []).forEach(g => (`${g.title} ${g.text}`.match(CASE_RE) || []).forEach(c => known.add(c.replace(/\s/g, ''))));
    // 사건 종류 글자(다, 나, 가합, 두 …)가 붙은 번호만 판례 번호로 봐요. '2023년 12월' 같은 날짜는 해당 안 돼요
    const found = String(answer).match(CASE_RE) || [];
    return found.map(s => s.replace(/\s/g, '')).filter(c => !known.has(c));
}

const pub = d => ({ title: d.title, url: d.url || '', text: d.text, tab: d.tab || '', case_no: d.case_no || '', decided: d.decided || '', from: d.from || '' });

async function handler(req, res) {
    const send = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST') return send(405, { status: 'error', message: 'POST로만 물어볼 수 있어요.' });

    // 다른 사이트에서 이 기능을 끌어다 쓰지 못하게, 같은 주소에서 온 요청만 받아요
    const origin = req.headers.origin || '';
    const host = req.headers['x-forwarded-host'] || req.headers.host || '';
    if (origin && host && origin.replace(/^https?:\/\//, '') !== host) return send(403, { status: 'error', message: '이 사이트에서만 쓸 수 있어요.' });

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
    const question = String((body && body.question) || '').replace(/\s+/g, ' ').trim();
    if (question.length < 4) return send(400, { status: 'error', message: '질문을 조금 더 자세히 적어 주세요.' });
    if (question.length > MAX_LEN) return send(400, { status: 'error', message: `질문은 ${MAX_LEN}자까지 쓸 수 있어요.` });

    const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'unknown').split(',')[0].trim();
    const lim = limited(ip);
    if (lim) return send(429, { status: 'error', message: lim });

    let found;
    try { found = retrieve(question); } catch (e) { console.error(e); return send(500, { status: 'error', message: '법령 자료를 읽지 못했어요.' }); }
    found = await withLive(question, found);
    const { grounds, precedents } = found;
    if (!grounds.length && !precedents.length) {
        return send(200, { status: 'no_ground', grounds: [], precedents: [], answer: '근거 없음', notice: '사이트에 정리된 법령과 판례에서 이 질문의 근거를 찾지 못했어요. 지어내지 않으려고 답하지 않았어요.' });
    }

    const cfg = llmConfig();
    if (!cfg.key || !cfg.base || !cfg.model) return send(200, { status: 'no_key', grounds: grounds.map(pub), precedents: precedents.map(pub), answer: '', notice: '아직 AI 키가 설정되지 않아 해석은 빼고 찾은 근거만 보여 드려요.' });

    let answer = '';
    try { answer = await callLLM(buildMessages(question, grounds, precedents), cfg); }
    catch (e) {
        console.error(e.message);
        const busy = e.status === 429;
        return send(200, { status: 'ai_error', grounds: grounds.map(pub), precedents: precedents.map(pub), answer: '', notice: busy ? 'AI 무료 사용량이 잠시 꽉 찼어요. 찾은 근거만 보여 드려요.' : 'AI 답을 받지 못했어요. 찾은 근거만 보여 드려요.' });
    }

    if (!answer || /^근거\s*없음/.test(answer)) {
        return send(200, { status: 'no_ground', grounds: grounds.map(pub), precedents: precedents.map(pub), answer: '근거 없음', notice: '찾은 자료로는 이 질문에 답할 근거가 부족해요.' });
    }
    const bad = unknownCases(answer, precedents, grounds);
    if (bad.length) {
        return send(200, { status: 'blocked', grounds: grounds.map(pub), precedents: precedents.map(pub), answer: '', notice: '해석에 자료에 없는 판례 번호가 섞여 있어서 보여 드리지 않아요. 아래 근거를 직접 확인해 주세요.' });
    }
    return send(200, { status: 'ok', grounds: grounds.map(pub), precedents: precedents.map(pub), answer, notice: NOTICE });
}

module.exports = handler;
module.exports._test = { withLive, retrieve, buildMessages, unknownCases, limited, loadData, hits, CASE_DA, llmConfig, stripThinking, PROVIDERS };
