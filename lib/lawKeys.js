// Claude로 조문 키워드 만들기 (사용자 요청 2026-12-17)
// - OpenAI 임베딩(뜻으로 찾기) 대신, 올린 법령 조문(data/law/pdf_laws.json) 하나하나에 대해
//   Claude Haiku가 '핵심 키워드·동의어'와 '사람들이 실제로 물어볼 만한 쉬운 상황 표현'을 한 번 만들어 Upstash에 저장해요.
// - 질문이 들어오면 이 키워드·상황 표현을 낱말로 맞춰 조문 후보를 더 골라요. 질문할 때마다 드는 AI 호출은 없어요.
// - -Admin '뜻으로 찾기 준비' 칸의 만들기 버튼으로 만들어요 (rebp-4의 ANTHROPIC_API_KEY 사용).
//   조문 글마다 따로 저장해서, 이미 만든 조문은 건너뛰고 새로 들어왔거나 바뀐 조문만 만들어요. 중간에 끊겨도 이어서 해요.
//   두 사이트의 pdf_laws.json 이 같으면 한 번 만든 것을 두 사이트가 함께 써요.
//
// Vercel 환경변수 (모두 선택)
//   KEYWORD_MODEL : 키워드 만들 모델. 기본 claude-haiku-5-5
'use strict';
const crypto = require('crypto');
const { storeConfig, redis } = require('./qlog');
const claude = require('./claudeAsk');

const VER = 'v1';             // 지시문을 바꾸면 올려요 (다시 만들어야 해요)
const PER_CALL = 12;          // Claude 한 번에 보내는 조문 수
const PARALLEL = 4;           // 동시에 보내는 수
const CHARS = 1200;           // 조문마다 앞에서부터 이만큼만 보내요
const DEFAULT_MODEL = 'claude-haiku-5-5';
// 어림값 계산용 (1백만 토큰당 달러, 2026-11 기준). 한글은 글자 하나를 토큰 하나로 넉넉히 잡아요
const PRICE = { 'claude-haiku-5-5': [0.10, 0.50], 'claude-haiku-4-5': [1, 5], 'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10] };
const KRW = 1450;             // 1달러 어림 환율
const OUT_PER_DOC = 150;      // 조문 하나에 나오는 토큰 어림

const SYSTEM = [
    '너는 한국 법령 조문 검색을 돕는 사람이야. 조문마다 두 가지를 만들어.',
    'k: 이 조문을 찾을 때 쓸 핵심 키워드와 동의어 5~10개. 법률 용어와 일상 말을 함께 넣어 (예: 임대인, 집주인, 보증금, 전세금).',
    's: 일반 사람이 이 조문과 관련해 실제로 물어볼 만한 쉬운 상황 표현 2~4개. 짧은 구어체 문장으로 (예: 집주인이 보증금을 안 돌려줘요).',
    '조문 글에 없는 내용을 지어내지 마. 정의·벌칙·절차만 있는 조문도 그 내용에 맞게 만들어. 번호(i)는 받은 그대로 돌려줘.'
].join('\n');
const SCHEMA = {
    type: 'object', additionalProperties: false, required: ['items'],
    properties: {
        items: {
            type: 'array',
            items: {
                type: 'object', additionalProperties: false, required: ['i', 'k', 's'],
                properties: { i: { type: 'integer' }, k: { type: 'array', items: { type: 'string' } }, s: { type: 'array', items: { type: 'string' } } }
            }
        }
    }
};

function config(env = process.env) {
    return { key: claude.cleanKey(env.ANTHROPIC_API_KEY), model: String(env.KEYWORD_MODEL || DEFAULT_MODEL).trim() };
}
const docText = d => (d.title + '\n' + String(d.text || '')).replace(/\s+/g, ' ').trim().slice(0, CHARS);
const hashOf = d => crypto.createHash('sha1').update(docText(d)).digest('hex').slice(0, 12);
function estimate(docs, model) {
    const p = PRICE[model];
    const chars = docs.reduce((n, d) => n + docText(d).length, 0);
    const calls = Math.ceil(docs.length / PER_CALL);
    const inTok = chars + calls * (SYSTEM.length + 400);
    const outTok = docs.length * OUT_PER_DOC;
    if (!p) return { docs: docs.length, inTok, outTok, usd: null, krw: null };
    const usd = (inTok * p[0] + outTok * p[1]) / 1e6;
    return { docs: docs.length, inTok, outTok, usd: Math.round(usd * 100) / 100, krw: Math.round(usd * KRW / 10) * 10 };
}
const costKrw = (model, inTok, outTok) => { const p = PRICE[model]; return p ? Math.round((inTok * p[0] + outTok * p[1]) / 1e6 * KRW) : null; };
const clean = (arr, max) => (Array.isArray(arr) ? arr : []).map(x => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 60)).filter(Boolean).slice(0, max);

// 조문 묶음 하나를 Claude에 보내고 { 번호: {k, s} } 를 돌려줘요
// 서버 시간 제한(60초) 안에 끝나게, 실패한 묶음은 다시 시도하지 않고 다음 누를 때 이어서 해요
async function askBatch(part, cfg, { fetchFn, timeoutMs = 25000 } = {}) {
    const input = part.map((d, i) => `[${i + 1}] ${docText(d)}`).join('\n\n');
    const res = await claude.create(claude.client(cfg.key, { fetchFn, timeoutMs, maxRetries: 0 }), {
        model: cfg.model,
        max_tokens: 400 * part.length + 500,
        system: SYSTEM,
        messages: [{ role: 'user', content: '아래 조문마다 k와 s를 만들어 줘.\n\n' + input }],
        thinking: { type: 'disabled' },
        output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } }
    });
    const usage = { in: (res.usage && res.usage.input_tokens) || 0, out: (res.usage && res.usage.output_tokens) || 0 };
    if (res.stop_reason === 'refusal') return { got: {}, usage, refused: true };
    const text = (res.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    let j = null;
    try { j = JSON.parse(text); } catch (e) { return { got: {}, usage, bad: true }; }
    const got = {};
    (j.items || []).forEach(x => {
        const n = Number(x.i);
        if (n >= 1 && n <= part.length) got[n - 1] = { k: clean(x.k, 12), s: clean(x.s, 5) };
    });
    return { got, usage };
}

// docs: 올린 조문, opts.index(items): 키워드 글로 낱말 색인을 만드는 함수 (사이트마다 우선 법령이 달라요)
function create(docs, opts = {}) {
    const env = () => opts.env || process.env;
    const fetchFn = (...a) => (opts.fetchFn || fetch)(...a);
    const store = () => storeConfig(env());
    const call = (cmds, ms) => redis(cmds, store(), ms, fetchFn);
    const cfg = () => config(env());
    const hashes = docs.map(hashOf);
    const K = () => { const m = cfg().model; return { data: 'lkw:' + VER + ':' + m, meta: 'lkw:' + VER + ':' + m + ':meta', lock: 'lkw:lock' }; };
    let idx = null, idxLen = -1, checkedAt = 0;

    async function doneSet() {
        const [keys] = await call([['HKEYS', K().data]], 8000);
        return new Set(keys || []);
    }
    async function status() {
        const c = cfg();
        const done = await doneSet();
        const [meta] = await call([['HGETALL', K().meta]]);
        const m = {};
        for (let i = 0; meta && i < meta.length; i += 2) m[meta[i]] = Number(meta[i + 1]) || 0;
        const left = docs.filter((d, i) => !done.has(hashes[i]));
        const have = hashes.filter(h => done.has(h)).length;
        return {
            mode: 'claude', model: c.model, key: !!c.key, docs: docs.length, done: have, left: left.length, ready: left.length === 0,
            estimate: estimate(left, c.model), all: estimate(docs, c.model),
            spent: { inTok: m.in || 0, outTok: m.out || 0, krw: costKrw(c.model, m.in || 0, m.out || 0), skipped: m.skipped || 0 }
        };
    }
    // 아직 안 만든 조문을 이어서 만들어요 (한 번 부를 때 budgetMs 안에서 새 묶음을 시작해요)
    async function build({ budgetMs = 20000, restart = false } = {}) {
        const c = cfg();
        if (!c.key) throw Object.assign(new Error('ANTHROPIC_API_KEY가 없어요.'), { code: 'no_key' });
        const k = K();
        const [got] = await call([['SET', k.lock, String(Date.now()), 'NX', 'EX', '70']]);
        if (!got) throw Object.assign(new Error('busy'), { code: 'busy' });
        let made = 0, skipped = 0, firstErr = null;
        try {
            if (restart) {
                // 지우기 전에 키·모델이 되는지 먼저 봐요 (안 되면 만든 것을 지우지 않아요)
                const d = await claude.diagnose(env(), c.model, { fetchFn });
                if (!d.ok) throw Object.assign(new Error(d.type + ' ' + d.message), { status: d.status, error: { error: { type: d.type, message: d.message } } });
                await call([['DEL', k.data, k.meta]]);
            }
            const start = Date.now();
            const done = await doneSet();
            const seen = new Set();
            const todo = [];
            docs.forEach((d, i) => { const h = hashes[i]; if (!done.has(h) && !seen.has(h)) { seen.add(h); todo.push(i); } });
            const parts = [];
            for (let p = 0; p < todo.length; p += PER_CALL) parts.push(todo.slice(p, p + PER_CALL));
            let next = 0;
            async function worker() {
                while (next < parts.length && Date.now() - start < budgetMs && !firstErr) {
                    const part = parts[next++];
                    try {
                        const r = await askBatch(part.map(i => docs[i]), c, { fetchFn });
                        const cmds = [['HINCRBY', k.meta, 'in', r.usage.in], ['HINCRBY', k.meta, 'out', r.usage.out]];
                        const fields = [];
                        part.forEach((di, j) => {
                            if (r.got[j]) fields.push(hashes[di], JSON.stringify(r.got[j]));
                            else if (r.refused) { fields.push(hashes[di], JSON.stringify({ k: [], s: [] })); skipped++; }
                        });
                        if (r.refused) cmds.push(['HINCRBY', k.meta, 'skipped', part.length]);
                        if (fields.length) cmds.unshift(['HSET', k.data].concat(fields));
                        await call(cmds, 8000);
                        made += fields.length / 2;
                    } catch (e) { firstErr = firstErr || e; }
                }
            }
            await Promise.all(Array.from({ length: PARALLEL }, worker));
        } finally {
            await call([['DEL', k.lock]]).catch(() => {});
        }
        idx = null; idxLen = -1; checkedAt = 0;
        if (firstErr && !made) throw firstErr;
        return Object.assign(await status(), { made, skipped, warn: firstErr ? firstErr.message : '' });
    }
    // 저장된 키워드를 읽어 낱말 색인을 만들어요 (5분마다 늘었는지만 봐요)
    async function load() {
        if (idx && Date.now() - checkedAt < 5 * 60e3) return idx;
        checkedAt = Date.now();
        const k = K();
        const [len] = await call([['HLEN', k.data]]);
        const n = Number(len) || 0;
        if (!n) { idx = null; idxLen = 0; return null; }
        if (idx && n === idxLen) return idx;
        const map = new Map();
        let cursor = '0';
        do {
            const [r] = await call([['HSCAN', k.data, cursor, 'COUNT', '1000']], 8000);
            cursor = String(r[0]);
            const kv = r[1] || [];
            for (let i = 0; i < kv.length; i += 2) map.set(kv[i], kv[i + 1]);
        } while (cursor !== '0');
        const items = [];
        docs.forEach((d, i) => {
            const v = map.get(hashes[i]);
            if (!v) return;
            let o; try { o = JSON.parse(v); } catch (e) { return; }
            const text = (o.k || []).concat(o.s || []).join(' ');
            if (text) items.push({ title: d.title, law: d.law, text, _doc: d });
        });
        idx = opts.index ? opts.index(items) : null;
        idxLen = n;
        return idx;
    }
    // 질문과 키워드·상황 표현이 맞는 조문 (아직 안 만들었거나 오류면 [] → 지금처럼 찾아요)
    async function search(question, { limit = 3, min = 0.15 } = {}) {
        if (!store()) return [];
        try {
            const i = await load();
            if (!i) return [];
            return i.search(question, { limit, min }).map(r => ({ doc: r.doc._doc, score: r.score }));
        } catch (e) { console.error('law keywords', e.message); return []; }
    }
    // 법령 이름 목록과 조문 수 (-Admin '만든 키워드 보기')
    function laws() {
        const m = new Map();
        docs.forEach(d => m.set(d.law || '', (m.get(d.law || '') || 0) + 1));
        return Array.from(m, ([name, n]) => ({ name, n })).filter(x => x.name);
    }
    // 한 법령의 조문마다 만든 키워드(k)와 이럴 때 묻는 말(s). 아직 안 만든 조문은 done:false
    async function view(law) {
        const pick = [];
        docs.forEach((d, i) => { if ((d.law || '') === law) pick.push(i); });
        if (!pick.length) return [];
        const [vals] = await call([['HMGET', K().data].concat(pick.map(i => hashes[i]))], 8000);
        return pick.map((i, j) => {
            let o = null; try { o = vals && vals[j] ? JSON.parse(vals[j]) : null; } catch (e) { o = null; }
            return { title: docs[i].title, done: !!o, k: (o && o.k) || [], s: (o && o.s) || [] };
        });
    }
    return { status, build, search, laws, view, _reset: () => { idx = null; idxLen = -1; checkedAt = 0; } };
}

module.exports = { create, config, estimate, docText, hashOf, askBatch, PER_CALL, VER, SYSTEM };
