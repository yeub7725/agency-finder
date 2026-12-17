// Claude API(Anthropic)로 답을 써요 (사용자 결정 2026-12-17: 검사는 Haiku, 답은 Sonnet)
// 공식 SDK @anthropic-ai/sdk 를 써요. 키는 Vercel 환경변수 ANTHROPIC_API_KEY 에만 있어요.
//   ANTHROPIC_MODEL  : (선택) 답 쓰는 모델. 기본 claude-sonnet-5-5
//   ANTHROPIC_EFFORT : (선택) low | medium | high. 기본 medium
//   ANTHROPIC_THINKING: (선택) on 이면 생각을 켜요. 기본은 꺼서 빨리 답해요(사이트 60초 제한)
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
        thinking: String(env.ANTHROPIC_THINKING || '').trim().toLowerCase(),
        web: false,
        domains: []
    };
}

// 오류를 사람이 읽을 짧은 말로 (화면·기록용, 키는 들어 있지 않아요)
function errLabel(e) {
    const i = errInfo(e), m = i.message.toLowerCase();
    if ((e && e.code) === 'refusal') return 'AI가 답하지 않음';
    if ((e && e.code) === 'max_tokens') return '답이 너무 길어 끊김';
    if (/timeout|timed out|abort/i.test((e && e.name) + ' ' + m)) return '시간 초과';
    if (/credit balance/.test(m)) return '크레딧 부족';
    if (i.status === 401) return '키 오류';
    if (i.status === 403) return '권한 없음';
    if (i.status === 404) return '모델 이름 오류';
    if (i.status === 429) return '사용 한도';
    if (i.status === 400) return '요청 형식 오류';
    if (i.status >= 500) return 'Anthropic 서버 혼잡';
    return '연결 오류';
}

// instructions: 지시문, input: 자료+질문. 돌려주는 값은 askOpenAI 와 같은 모양 { answer, web }
// 사이트 함수는 60초 안에 끝나야 해서, 받은 timeoutMs 안에서 한 번만 물어요(다시 묻기 없음).
// 자료를 정리해 쓰는 일이라 생각(thinking)은 꺼서 빨리 답하게 해요(ANTHROPIC_THINKING=on 이면 켬).
async function askClaude({ instructions, input, cfg, timeoutMs = 40000, fetchFn }) {
    const start = Date.now();
    const think = String(cfg.thinking || '').toLowerCase() === 'on';
    const base = {
        model: cfg.model,
        max_tokens: think ? 8000 : 4000,
        system: instructions,
        messages: [{ role: 'user', content: input }],
        output_config: { effort: think ? (cfg.effort || 'medium') : (['xhigh', 'max'].includes(cfg.effort) ? 'high' : (cfg.effort || 'medium')) }
    };
    let res;
    if (think) res = await create(client(cfg.key, { fetchFn, timeoutMs, maxRetries: 0 }), base);
    else {
        try {
            // between_tools: 생각 끄기 (Sonnet 5.5는 disabled 대신 이것만 받아요)
            res = await client(cfg.key, { fetchFn, timeoutMs, maxRetries: 0 }).messages.create(Object.assign({ thinking: { type: 'between_tools' } }, base));
        } catch (e) {
            // 모델이 이 설정을 안 받으면 생각 설정 없이 한 번 더 (남은 시간이 있을 때만)
            const left = timeoutMs - (Date.now() - start);
            if (!(e && e.status === 400 && /thinking|between_tools/i.test(errInfo(e).message)) || left < 8000) throw e;
            res = await client(cfg.key, { fetchFn, timeoutMs: left, maxRetries: 0 }).messages.create(base);
        }
    }
    if (res.stop_reason === 'refusal') { const e = new Error('anthropic refusal'); e.code = 'refusal'; throw e; }
    const answer = (res.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (res.stop_reason === 'max_tokens' && !answer) { const e = new Error('anthropic max_tokens'); e.code = 'max_tokens'; throw e; }
    return { answer, web: [], searches: 0, usage: res.usage, status: res.stop_reason, model: res.model, ms: Date.now() - start };
}

module.exports = { askClaude, errLabel, answerConfig, client, create, cleanKey, keyInfo, errInfo, diagnose, ANSWER_MODEL, FALLBACK_OK };
