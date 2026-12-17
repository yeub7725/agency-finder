// Claude API(Anthropic)로 답을 써요 (사용자 결정 2026-12-17: 검사는 Haiku, 답은 Sonnet)
// 공식 SDK @anthropic-ai/sdk 를 써요. 키는 Vercel 환경변수 ANTHROPIC_API_KEY 에만 있어요.
//   ANTHROPIC_MODEL  : (선택) 답 쓰는 모델. 기본 claude-sonnet-5-5
//   ANTHROPIC_EFFORT : (선택) low | medium | high. 기본 medium (생각을 끄는 설정은 넣지 않아요)
// 웹 검색은 하지 않아요. 사이트 법령과 법제처에서 찾은 자료만 보고 답해요.
'use strict';

const ANSWER_MODEL = 'claude-sonnet-5-5';
// 안전 판단으로 거절되면 서버가 다른 모델로 이어 받게 하는 설정(fallbacks)을 받는 모델
const FALLBACK_OK = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-5']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

// Vercel에 키를 붙여 넣을 때 섞이기 쉬운 것(앞뒤 공백·줄바꿈·따옴표, 'ANTHROPIC_API_KEY=' 이름, 'Bearer ')을 걷어 내요
function cleanKey(v) {
    return String(v || '').replace(/[\u200B-\u200D\uFEFF\u00A0]/g, '').trim()
        .replace(/^ANTHROPIC_API_KEY\s*=\s*/i, '').replace(/^["'`\s]+|["'`\s]+$/g, '').replace(/^Bearer\s+/i, '').replace(/\s+/g, '');
}
// 키 값은 보이지 않고, 모양만 알려 줘요
function keyInfo(raw) {
    const r = String(raw == null ? '' : raw), k = cleanKey(r);
    return {
        present: !!k, length: k.length, rawLength: r.length,
        startsAnt: /^sk-ant-/.test(k),
        looksOther: !/^sk-ant-/.test(k) && /^sk-/.test(k),   // sk-proj- 같은 다른 서비스 키
        spaces: /^\s|\s$/.test(r), quotes: /["'`]/.test(r), newline: /[\r\n]/.test(r), name: /ANTHROPIC_API_KEY\s*=/i.test(r),
        cleaned: k !== r
    };
}
// Anthropic이 돌려준 오류의 종류와 글 (키는 들어 있지 않아요)
function errInfo(e) {
    const body = e && e.error && e.error.error ? e.error.error : {};
    return {
        status: (e && e.status) || null,
        type: body.type || (e && e.name) || 'error',
        message: String(body.message || (e && e.message) || '').replace(/sk-ant-[\w-]+/g, 'sk-ant-…').slice(0, 300),
        request: (e && (e.request_id || e.requestID)) || ''
    };
}
// 키·모델 점검: 모델 정보만 묻는 요청이라 비용이 들지 않아요
async function diagnose(env = process.env, model, { fetchFn = (...a) => fetch(...a) } = {}) {
    const info = keyInfo(env.ANTHROPIC_API_KEY);
    if (!info.present) return { key: info, ok: false, status: null, type: 'no_key', message: 'ANTHROPIC_API_KEY가 없어요' };
    try {
        const m = await client(cleanKey(env.ANTHROPIC_API_KEY), { fetchFn, timeoutMs: 10000, maxRetries: 0 }).models.retrieve(model);
        return { key: info, ok: true, model: m.id };
    } catch (e) { return Object.assign({ key: info, ok: false, model }, errInfo(e)); }
}

const clients = new Map();
function client(key, { fetchFn, timeoutMs = 40000, maxRetries = 1 } = {}) {
    const mod = require('@anthropic-ai/sdk');
    const Anthropic = mod.default || mod;
    if (fetchFn) return new Anthropic({ apiKey: key, fetch: fetchFn, maxRetries, timeout: timeoutMs });
    const id = key + '|' + timeoutMs + '|' + maxRetries;
    if (!clients.has(id)) clients.set(id, new Anthropic({ apiKey: key, maxRetries, timeout: timeoutMs }));
    return clients.get(id);
}

// 거절되면 받을 수 있는 모델만 서버 쪽 대신 모델을 붙여 보내요
function create(c, params) {
    return FALLBACK_OK.has(params.model)
        ? c.beta.messages.create(Object.assign({ betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, params))
        : c.messages.create(params);
}

function answerConfig(env = process.env) {
    const effort = String(env.ANTHROPIC_EFFORT || 'medium').trim().toLowerCase();
    return {
        provider: 'anthropic',
        key: cleanKey(env.ANTHROPIC_API_KEY),
        model: String(env.ANTHROPIC_MODEL || ANSWER_MODEL).trim(),
        effort: EFFORTS.has(effort) ? effort : 'medium',
        web: false,
        domains: []
    };
}

// instructions: 지시문, input: 자료+질문. 돌려주는 값은 askOpenAI 와 같은 모양 { answer, web }
async function askClaude({ instructions, input, cfg, timeoutMs = 40000, fetchFn }) {
    const res = await create(client(cfg.key, { fetchFn, timeoutMs }), {
        model: cfg.model,
        max_tokens: 8000,
        system: instructions,
        messages: [{ role: 'user', content: input }],
        output_config: { effort: cfg.effort || 'medium' }
    });
    if (res.stop_reason === 'refusal') { const e = new Error('anthropic refusal'); e.code = 'refusal'; throw e; }
    const answer = (res.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (res.stop_reason === 'max_tokens' && !answer) { const e = new Error('anthropic max_tokens'); e.code = 'max_tokens'; throw e; }
    return { answer, web: [], searches: 0, usage: res.usage, status: res.stop_reason, model: res.model };
}

module.exports = { askClaude, answerConfig, client, create, cleanKey, keyInfo, errInfo, diagnose, ANSWER_MODEL, FALLBACK_OK };
