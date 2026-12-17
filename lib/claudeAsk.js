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
        key: String(env.ANTHROPIC_API_KEY || '').trim(),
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

module.exports = { askClaude, answerConfig, client, create, ANSWER_MODEL, FALLBACK_OK };
