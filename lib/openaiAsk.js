// OpenAI Responses API 로 질문에 답해요 (사이트 자료 먼저, 부족하면 웹 검색).
// 키는 Vercel 환경변수(OPENAI_API_KEY)에만 있어요. 이 파일과 화면에는 키가 없어요.
//   OPENAI_MODEL       : (선택) 기본 gpt-6-luna (가장 싼 모델). 더 좋은 답이 필요하면 gpt-6.1-terra
//   WEB_SEARCH         : (선택) on 이면 법령으로 모자랄 때 웹 검색도 해요 (기본은 안 함: 법령만 보고 답)
//   WEB_SEARCH_DOMAINS : (선택) 웹 검색할 누리집 목록(쉼표로 구분). all 이면 제한 없이 검색
'use strict';

const API_URL = 'https://api.openai.com/v1/responses';
const DEFAULT_MODEL = 'gpt-6-luna';

function openaiConfig(env = process.env, defaultDomains = []) {
    const key = String(env.OPENAI_API_KEY || '').trim();
    const web = /^(on|true|1|yes)$/i.test(String(env.WEB_SEARCH || '').trim());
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


// 답의 두 부분 (사용자 결정 2026-12-18: 가볍게): 1 참고한 조문 → 2 AI 내용 안내
// 예전 세 부분(현행 법령 → 예상 결과 → AI 첨언)으로 검토된 답도 그대로 나눠 보여요 (OLD_PARTS)
const PARTS = [
    { key: 'law', mark: '[참고한 조문]', label: '참고한 조문' },
    { key: 'info', mark: '[AI 내용 안내]', label: 'AI 내용 안내' }
];
const OLD_PARTS = [
    { key: 'law', mark: '[현행 법령]', label: '1. 현행 법령' },
    { key: 'outcome', mark: '[예상 결과]', label: '2. 예상되는 결과' },
    { key: 'extra', mark: '[AI 첨언]', label: '3. AI 첨언' }
];
const FORMAT_RULES = [
    '답은 꼭 아래 두 부분을 이 순서로, 각 표시를 줄 맨 앞에 그대로 써서 나눠. 전체를 짧게 써.',
    '[참고한 조문] 답에 쓴 조문·판례만 한 줄에 하나씩 "- 법령 이름 제n조: 핵심 내용 한 문장 [근거1]"처럼 써. 많아도 3줄.',
    '[AI 내용 안내] 그 조문·판례가 질문한 상황에 어떻게 닿는지 2~4문장으로 쉽게 풀어. 질문한 내용 중 자료(조문·판례)에서 찾지 못한 부분이 있으면 "~에 관한 조문이나 판례는 찾지 못했습니다."처럼 분명히 밝혀. 자료 밖의 실무 의견이나 예상은 쓰지 마.',
    '말투는 "~습니다"체로, 쉬운 한국어로 써. 인사·머리말·면책 문구는 쓰지 마(사이트가 따로 붙여).'
].join('\n');

// 답 글을 부분으로 나눠요. 새 두 부분 → 예전 세 부분 순서로 맞춰 보고, 표시를 못 찾으면 null (화면은 글 전체를 보여 줘요)
function splitBy(text, parts) {
    const t = String(text || '');
    const pos = parts.map(p => {
        const re = new RegExp('(^|\\n)\\s*(?:#+\\s*)?(?:\\d\\.\\s*)?' + p.mark.replace(/[\[\]]/g, '\\$&'), 'm');
        const m = re.exec(t);
        return m ? { p, at: m.index + m[1].length, after: m.index + m[0].length } : null;
    });
    if (pos.some(x => !x)) return null;
    for (let i = 1; i < pos.length; i++) if (pos[i].at < pos[i - 1].at) return null;
    const out = {};
    pos.forEach((x, i) => { out[x.p.key] = t.slice(x.after, i + 1 < pos.length ? pos[i + 1].at : t.length).replace(/^[\s:：]+/, '').trim(); });
    return out;
}
function splitParts(text) { return splitBy(text, OLD_PARTS) || splitBy(text, PARTS); }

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

// 임대사업자 규칙 (사용자 요청 2026-12-17)
// - 질문에 임대사업자·등록임대가 나오면: 민간임대주택에 관한 특별법을 먼저 적용하고 주택임대차보호법과 다른 점을 짚어요.
// - 그 말이 없으면: 평소처럼 주택임대차보호법으로 답하고, 찾은 근거에 민간임대주택에 관한 특별법이 있을 때만 [AI 내용 안내]에 한 줄을 붙여요.
const LANDLORD_RE = /임대\s*사업자|등록\s*임대|임대\s*등록|등록된\s*임대|민간\s*임대|장기\s*일반|공공\s*지원\s*민간/;
const PRIVATE_LAW_RE = /민간\s*임대\s*주택/;
const LANDLORD_NOTE = '임대인이 등록 임대사업자라면 결과가 달라질 수 있습니다.';
const isRegisteredLandlord = q => LANDLORD_RE.test(String(q || ''));
const isPrivateLaw = g => PRIVATE_LAW_RE.test(String((g && g.title) || ''));
// 임대사업자 질문이면 민간임대주택법 근거를 맨 앞으로 (번호와 화면 카드 순서도 같이 바뀌어요)
function landlordOrder(question, list) {
    if (!isRegisteredLandlord(question)) return list;
    return list.filter(isPrivateLaw).concat(list.filter(g => !isPrivateLaw(g)));
}
function landlordRules(question, list) {
    const hasPrivate = (list || []).some(isPrivateLaw);
    if (isRegisteredLandlord(question)) {
        return '질문에 임대사업자·등록임대가 나와. 민간임대주택에 관한 특별법을 주택임대차보호법보다 먼저 적용하고, 두 법이 다르게 정한 부분이 있으면 [AI 내용 안내]에서 그 차이를 짚어.' +
            (hasPrivate ? '' : ' 다만 찾은 법령에 민간임대주택에 관한 특별법 조문이 없으니, [AI 내용 안내]에 "민간임대주택에 관한 특별법 조문은 찾지 못했다"고 밝혀.');
    }
    if (hasPrivate) {
        return '질문에 임대사업자 이야기가 없으니 민간임대주택에 관한 특별법이 아니라 주택임대차보호법을 기준으로 써. 그리고 [AI 내용 안내] 마지막에 "' + LANDLORD_NOTE + '"라는 문장을 그대로 한 줄 붙여.';
    }
    return '';
}

module.exports = { isRegisteredLandlord, landlordOrder, landlordRules, LANDLORD_NOTE, PARTS, OLD_PARTS, FORMAT_RULES, splitParts, splitBy, askOpenAI, openaiConfig, citeText, parseResponse, cleanUrl, DEFAULT_MODEL };
