// OpenAI Responses API 로 질문에 답해요 (사이트 자료 먼저, 부족하면 웹 검색).
// 키는 Vercel 환경변수(OPENAI_API_KEY)에만 있어요. 이 파일과 화면에는 키가 없어요.
//   OPENAI_MODEL       : (선택) 기본 gpt-6-luna (가장 싼 모델). 더 좋은 답이 필요하면 gpt-6.1-terra
//   WEB_SEARCH         : (선택) off 면 웹 검색을 안 해요 (사이트 자료로만 답)
//   WEB_SEARCH_DOMAINS : (선택) 웹 검색할 누리집 목록(쉼표로 구분). all 이면 제한 없이 검색
'use strict';

const API_URL = 'https://api.openai.com/v1/responses';
const DEFAULT_MODEL = 'gpt-6-luna';

function openaiConfig(env = process.env, defaultDomains = []) {
    const key = String(env.OPENAI_API_KEY || '').trim();
    const web = String(env.WEB_SEARCH || '').trim().toLowerCase() !== 'off';
    const raw = String(env.WEB_SEARCH_DOMAINS || '').trim();
    let domains = defaultDomains.slice();
    if (raw.toLowerCase() === 'all') domains = [];
    else if (raw) domains = raw.split(/[\s,]+/).map(d => d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase()).filter(Boolean).slice(0, 100);
    return { key, model: String(env.OPENAI_MODEL || DEFAULT_MODEL).trim(), web, domains };
}

// 웹 검색 출처 주소에서 추적용 꼬리(utm_source=openai)를 떼요
function cleanUrl(u) {
    try {
        const x = new URL(u);
        if (x.protocol !== 'https:') return '';
        ['utm_source', 'utm_medium', 'utm_campaign'].forEach(k => x.searchParams.delete(k));
        return x.toString();
    } catch (e) { return ''; }
}

// 답 글 속 웹 출처 표시(마크다운 링크)를 [웹1] 같은 번호로 바꾸고, 출처 목록을 따로 돌려줘요.
// 화면은 [웹N]을 누를 수 있는 링크로 보여 줘요 (OpenAI 안내: 웹 출처는 본문 안에 눌러 볼 수 있게 표시).
function citeText(text, annotations) {
    let out = String(text || '');
    const web = [];
    const numOf = (url, title) => {
        let i = web.findIndex(w => w.url === url);
        if (i < 0) { web.push({ url, title: String(title || '').slice(0, 120) || url }); i = web.length - 1; }
        return i + 1;
    };
    const anns = (annotations || []).filter(a => a && a.type === 'url_citation' && cleanUrl(a.url));
    // 앞에서부터 번호를 매기고, 뒤에서부터 글을 바꿔요 (위치가 밀리지 않게)
    const numbered = anns.slice().sort((a, b) => (a.start_index || 0) - (b.start_index || 0))
        .map(a => ({ a, n: numOf(cleanUrl(a.url), a.title) }));
    numbered.slice().sort((x, y) => (y.a.start_index || 0) - (x.a.start_index || 0)).forEach(({ a, n }) => {
        const s = a.start_index, e = a.end_index;
        if (Number.isInteger(s) && Number.isInteger(e) && e > s && e <= out.length) out = out.slice(0, s) + ` [웹${n}]` + out.slice(e);
    });
    // 남은 마크다운 링크·굵게 표시는 글만 남겨요
    out = out.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\(\s*(\[웹\d+\])\s*\)/g, '$1').replace(/[ \t]+(\[웹\d+\])/g, ' $1').replace(/[ \t]{2,}/g, ' ').trim();
    return { text: out, web };
}

function parseResponse(j) {
    const parts = [];
    let anns = [];
    let searches = 0;
    (j && j.output || []).forEach(item => {
        if (item.type === 'web_search_call') searches++;
        if (item.type === 'message') (item.content || []).forEach(c => {
            if (c.type === 'output_text') {
                const base = parts.join('\n\n').length + (parts.length ? 2 : 0);
                parts.push(c.text || '');
                anns = anns.concat((c.annotations || []).map(a => Object.assign({}, a, { start_index: (a.start_index || 0) + base, end_index: (a.end_index || 0) + base })));
            }
        });
    });
    const cited = citeText(parts.join('\n\n'), anns);
    return { answer: cited.text, web: cited.web, searches, usage: j && j.usage, status: j && j.status };
}

// instructions: 지시문, input: 자료+질문, cfg: openaiConfig() 결과
async function askOpenAI({ instructions, input, cfg, timeoutMs = 40000, maxToolCalls = 2, fetchFn }) {
    const doFetch = fetchFn || fetch;
    const tools = [];
    if (cfg.web) {
        const t = { type: 'web_search', search_context_size: 'low', user_location: { type: 'approximate', country: 'KR', timezone: 'Asia/Seoul' } };
        if (cfg.domains && cfg.domains.length) t.filters = { allowed_domains: cfg.domains };
        tools.push(t);
    }
    const body = {
        model: cfg.model,
        instructions,
        input,
        reasoning: { effort: 'low' },
        max_output_tokens: 2500,
        store: false
    };
    if (tools.length) { body.tools = tools; body.tool_choice = 'auto'; body.max_tool_calls = maxToolCalls; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const r = await doFetch(API_URL, {
            method: 'POST',
            signal: ctrl.signal,
            headers: { 'Authorization': 'Bearer ' + cfg.key, 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        if (!r.ok) {
            const t = await r.text().catch(() => '');
            const e = new Error('openai ' + r.status + ' ' + t.slice(0, 300)); e.status = r.status; e.body = t; throw e;
        }
        return parseResponse(await r.json());
    } finally { clearTimeout(timer); }
}

module.exports = { askOpenAI, openaiConfig, citeText, parseResponse, cleanUrl, DEFAULT_MODEL };
