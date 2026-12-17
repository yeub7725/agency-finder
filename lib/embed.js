// 뜻으로 찾기 (임베딩, 사용자 요청 2026-12-17)
// - 올린 법령 조문(data/law/pdf_laws.json)과 질문을 OpenAI 임베딩으로 '뜻을 담은 숫자'로 바꿔, 뜻이 가까운 조문을 골라요.
//   "집주인이 보증금을 안 돌려줘요"처럼 법령과 낱말이 다른 질문도 보증금 반환 조문과 이어져요.
// - 조문 숫자는 -Admin의 '뜻으로 찾기' 칸에서 한 번 만들어 Upstash 저장소에 넣어요 (rebp-4의 OPENAI_API_KEY 사용).
//   두 사이트의 pdf_laws.json 이 같으면 한 번 만든 것을 두 사이트가 함께 써요. 조문 PDF를 바꾸면 다시 만들어요.
// - 아직 안 만들었거나, 결제 전이라 OpenAI가 거절하면 지금처럼 낱말로만 찾아요.
//
// Vercel 환경변수 (모두 선택)
//   EMBED       : off 면 뜻으로 찾기를 쓰지 않아요
//   EMBED_MODEL : 기본 text-embedding-3-small
//   EMBED_MIN   : 이 점수(0~1)보다 낮은 조문은 버려요. 기본 0.4. -Admin '질문 넣어 보기'에서 점수를 보고 맞춰요
'use strict';
const crypto = require('crypto');
const { storeConfig, redis } = require('./qlog');
const QC = require('./queryCheck');

const URL_EMB = 'https://api.openai.com/v1/embeddings';
const DIMS = 256;          // 숫자 길이 (짧게 줄여 저장소를 아껴요)
const BATCH = 100;         // 한 번에 보내는 조문 수
const CHARS = 1200;        // 조문마다 앞에서부터 이만큼만 바꿔요

function config(env = process.env) {
    const v = Number(env.EMBED_MIN);
    return {
        on: String(env.EMBED || '').trim().toLowerCase() !== 'off',
        key: String(env.OPENAI_API_KEY || '').trim(),
        model: String(env.EMBED_MODEL || 'text-embedding-3-small').trim(),
        min: v > 0 && v < 1 ? v : 0.4
    };
}
const docText = d => (d.title + '\n' + QC.indexText(d.text)).replace(/\s+/g, ' ').trim().slice(0, CHARS);
function setId(docs, model) {
    const h = crypto.createHash('sha1').update(model + '|' + DIMS);
    docs.forEach(d => h.update('\u0001' + docText(d)));
    return h.digest('hex').slice(0, 12);
}

async function embedTexts(texts, cfg, { timeoutMs = 25000, fetchFn = fetch } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const r = await fetchFn(URL_EMB, {
            method: 'POST', signal: ctrl.signal,
            headers: { 'Authorization': 'Bearer ' + cfg.key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: cfg.model, input: texts, dimensions: DIMS })
        });
        if (!r.ok) {
            const t = await r.text().catch(() => '');
            const e = new Error('embed ' + r.status + ' ' + t.slice(0, 300));
            e.status = r.status; e.quota = /insufficient_quota|billing/i.test(t);
            throw e;
        }
        const j = await r.json();
        const out = (j.data || []).sort((a, b) => a.index - b.index).map(x => x.embedding);
        return { vecs: out, tokens: (j.usage && j.usage.total_tokens) || 0 };
    } finally { clearTimeout(timer); }
}
function unit(v) {
    let s = 0; for (const x of v) s += x * x;
    s = Math.sqrt(s) || 1;
    return v.map(x => x / s);
}
// 저장할 때는 -127~127 정수로 줄여요 (조문 하나에 256바이트)
function pack(vecs) {
    const buf = Buffer.alloc(vecs.length * DIMS);
    vecs.forEach((v, i) => unit(v).forEach((x, k) => { buf.writeInt8(Math.max(-127, Math.min(127, Math.round(x * 127))), i * DIMS + k); }));
    return buf.toString('base64');
}

function create(docs, opts = {}) {
    const env = () => opts.env || process.env;
    const fetchFn = opts.fetchFn || fetch;
    const store = () => storeConfig(env());
    const call = (cmds, ms) => redis(cmds, store(), ms, fetchFn);
    const cfg = () => config(env());
    const id = setId(docs, cfg().model);
    const nb = Math.ceil(docs.length / BATCH);
    const K = { meta: 'emb:' + id, done: 'emb:' + id + ':done', part: b => 'emb:' + id + ':' + b };
    let mat = null;              // Int8Array (조문 수 × DIMS)
    let checkedAt = 0;           // 아직 안 만들어졌을 때 너무 자주 묻지 않게

    async function status() {
        const [done, tokens] = await call([['SCARD', K.done], ['HGET', K.meta, 'tokens']]);
        return { id, model: cfg().model, docs: docs.length, batches: nb, done: Number(done) || 0, tokens: Number(tokens) || 0, ready: Number(done) >= nb, min: cfg().min, on: cfg().on };
    }
    // 아직 안 만든 묶음을 이어서 만들어요 (한 번 부를 때 시간 안에서 여러 묶음)
    async function build({ budgetMs = 10000, restart = false } = {}) {
        const c = cfg();
        if (!c.key) throw Object.assign(new Error('OPENAI_API_KEY가 없어요.'), { code: 'no_key' });
        if (restart) await call([['DEL', K.done, K.meta]]);
        const start = Date.now();
        const [doneList] = await call([['SMEMBERS', K.done]]);
        const done = new Set((doneList || []).map(Number));
        let made = 0;
        for (let b = 0; b < nb; b++) {
            if (done.has(b)) continue;
            if (made && Date.now() - start > budgetMs) break;
            const part = docs.slice(b * BATCH, (b + 1) * BATCH);
            const { vecs, tokens } = await embedTexts(part.map(docText), c, { timeoutMs: 15000, fetchFn });
            if (vecs.length !== part.length) throw new Error('embed count mismatch');
            await call([['SET', K.part(b), pack(vecs)], ['SADD', K.done, b], ['HINCRBY', K.meta, 'tokens', tokens], ['HSET', K.meta, 'model', c.model, 'dims', DIMS, 'docs', docs.length]], 8000);
            made++;
        }
        mat = null; checkedAt = 0;
        return Object.assign(await status(), { made });
    }
    async function load() {
        if (mat) return mat;
        if (Date.now() - checkedAt < 5 * 60e3) return null;
        checkedAt = Date.now();
        const [done] = await call([['SCARD', K.done]]);
        if (Number(done) < nb) return null;
        const m = new Int8Array(docs.length * DIMS);
        for (let b = 0; b < nb; b += 10) {
            const keys = [];
            for (let k = b; k < Math.min(nb, b + 10); k++) keys.push(K.part(k));
            const [vals] = await call([['MGET'].concat(keys)], 8000);
            (vals || []).forEach((v, i) => {
                if (!v) throw new Error('embed part missing');
                const buf = Buffer.from(v, 'base64');
                m.set(new Int8Array(buf.buffer, buf.byteOffset, buf.length), (b + i) * BATCH * DIMS);
            });
        }
        mat = m;
        return mat;
    }
    // 질문과 뜻이 가까운 조문 (만들어져 있지 않거나 오류면 null → 낱말로만 찾아요)
    async function search(question, { limit = 3, min, rel = 0.08, all = false } = {}) {
        const c = cfg();
        if (!c.on || !c.key || !store()) return null;
        try {
            const m = await load();
            if (!m) return null;
            const { vecs } = await embedTexts([QC.searchText(question) || question], c, { timeoutMs: 5000, fetchFn });
            const q = unit(vecs[0]);
            const scores = [];
            for (let i = 0; i < docs.length; i++) {
                let s = 0; const o = i * DIMS;
                for (let k = 0; k < DIMS; k++) s += q[k] * m[o + k];
                scores.push({ doc: docs[i], score: Math.round(s / 127 * 1000) / 1000 });
            }
            scores.sort((a, b) => b.score - a.score);
            if (all) return scores.slice(0, limit);
            const floor = min == null ? c.min : min;
            const top = scores[0] ? scores[0].score : 0;
            return scores.filter(r => r.score >= floor && r.score >= top - rel).slice(0, limit);
        } catch (e) { console.error('embed search', e.message); return null; }
    }
    return { id, batches: nb, status, build, search, _reset: () => { mat = null; checkedAt = 0; } };
}

module.exports = { create, config, setId, pack, embedTexts, DIMS, BATCH, CHARS, docText };
