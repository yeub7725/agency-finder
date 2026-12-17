// 질문 기록과 검토된 답 다시 쓰기 (사용자 요청 2026-12-17)
// - 질문마다 번호를 붙여 Vercel 저장소(Upstash Redis)에 남겨요: 시간(초), 화면, 질문, 찾은 근거, 보여 준 답.
// - 관리 페이지(admin.html)에서 수정여부(그대로 / 수정 / 쓰지 않음)·고친 답·메모를 적으면,
//   다음에 아주 비슷한 질문이 오면 법령을 다시 찾거나 AI에 묻지 않고 검토된 답을 바로 보여 줘요.
// - 질문은 저장하기 전, AI에 보내기 전에 전화번호·주민번호·이메일·카드번호·계좌번호 같은 숫자를 가려요. IP는 남기지 않아요.
//
// Vercel 환경변수 (저장소를 연결하면 앞의 두 값은 Vercel이 넣어 줘요)
//   KV_REST_API_URL, KV_REST_API_TOKEN  (또는 UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN, 앞에 붙은 말이 있어도 찾아요)
//   ADMIN_PASSWORD : 관리 페이지 비밀번호 (8자 이상)
//   LOG            : (선택) off 면 기록하지 않아요
//   REUSE          : (선택) off 면 검토된 답을 다시 쓰지 않아요
//   REUSE_MIN      : (선택) 얼마나 비슷해야 다시 쓸지 0.70~0.99 (기본 0.8, 높을수록 엄격). 뜻을 가진 글자·숫자·부정어가 다르면 이 값과 상관없이 다른 질문으로 봐요
//   LOG_MAX        : (선택) 이 수를 넘으면 검토하지 않은 오래된 기록부터 지워요 (기본 10000, 0 이면 안 지움)
//   HINT_MIN       : (선택) '고친 근거'를 적은 기록과 얼마나 비슷해야 그 조문을 먼저 붙일지 0.5~0.99 (기본 0.6)
//
// 상황 사전 (사용자 요청 2026-12-17): "집주인/임대인, 보증금, 안 돌려/반환"처럼 상황 낱말과 조문을 잇는 표.
//   쉼표로 나눈 묶음이 모두 질문에 들어 있으면(묶음 안 '/'는 '또는') 그 조문을 근거 맨 앞에 붙여요.
'use strict';

// ---------- 저장소 연결 ----------
function storeConfig(env = process.env) {
    const keys = Object.keys(env);
    const pick = (urlRe, tokRe) => {
        const u = keys.find(k => urlRe.test(k) && env[k]);
        if (!u) return null;
        const pre = u.replace(urlRe, '');
        const t = keys.find(k => k.startsWith(pre) && tokRe.test(k.slice(pre.length)) && env[k]);
        return t ? { url: String(env[u]).replace(/\/+$/, ''), token: env[t] } : null;
    };
    return pick(/KV_REST_API_URL$/, /^KV_REST_API_TOKEN$/) || pick(/UPSTASH_REDIS_REST_URL$/, /^UPSTASH_REDIS_REST_TOKEN$/);
}

// 여러 명령을 한 번에 보내요. 결과는 [{result}|{error}] 순서대로
async function redis(cmds, cfg, timeoutMs = 2500, fetchFn = fetch) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const r = await fetchFn(cfg.url + '/pipeline', {
            method: 'POST', signal: ctrl.signal,
            headers: { 'Authorization': 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
            body: JSON.stringify(cmds.map(c => c.map(String)))
        });
        if (!r.ok) throw new Error('store ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 200));
        const j = await r.json();
        return j.map(x => { if (x && x.error) throw new Error('store ' + x.error); return x ? x.result : null; });
    } finally { clearTimeout(timer); }
}

// ---------- 개인정보 가리기 ----------
const MASKS = [
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[이메일]'],
    [/(?<![\d-])\d{6}\s?-\s?[1-8]\d{6}(?![\d-])/g, '[주민번호]'],
    [/(?<!\d)\d{6}[1-8]\d{6}(?!\d)/g, '[주민번호]'],
    [/(?<![\d-])\d{4}[-\s]\d{4}[-\s]\d{4}[-\s]\d{4}(?![\d-])/g, '[카드번호]'],
    [/(?<![\d-])(?:\+82[-\s]?)?0?1[016789][-.\s]?\d{3,4}[-.\s]?\d{4}(?![\d-])/g, '[전화번호]'],
    [/(?<![\d-])0(?:2|[3-6][1-5]|70)[-.)\s]\s?\d{3,4}[-.\s]\d{4}(?![\d-])/g, '[전화번호]'],
    [/(?<![\d-])0(?:2|[3-6][1-5]|70)\d{7,8}(?!\d)/g, '[전화번호]']
];
function mask(text) {
    let t = String(text || '');
    MASKS.forEach(([re, to]) => { t = t.replace(re, to); });
    // 하이픈으로 이은 숫자 묶음(계좌번호 등)은 숫자가 10개 이상이면 가려요. 날짜(2026-12-17)는 8개라 그대로예요
    t = t.replace(/(?<![\d-])\d{2,6}(?:-\d{1,8}){1,4}(?![\d-])/g, m => m.replace(/\D/g, '').length >= 10 ? '[번호]' : m);
    // 쉼표 없이 11자리 넘게 이어진 숫자도 가려요 (금액은 보통 쉼표나 '억·만'을 써요)
    t = t.replace(/(?<![\d,.])\d{11,}(?![\d,.])/g, '[번호]');
    return t;
}

// ---------- 시간·번호 ----------
function kst(d = new Date()) {
    const k = new Date(d.getTime() + 9 * 3600e3).toISOString();
    return k.slice(0, 10) + ' ' + k.slice(11, 19);
}
const pad = n => String(n).padStart(6, '0');

// ---------- 비슷한 질문 찾기 (엄격하게) ----------
// 띄어쓰기·문장부호를 빼고 두 글자씩 나눠 겹치는 정도(0~1)를 봐요.
// 숫자(금액·기간·비율)가 다르거나, 부정어(안·못·없·아니…)가 다르면 비슷해도 다른 질문으로 봐요.
const ENDING = /(?:하나요|되나요|인가요|한가요|나요|까요|가요|어요|아요|해요|세요|습니까|니까|지요|죠|요)$/;
const norm = s => String(s || '').toLowerCase().replace(/\[[^\]]*\]/g, '#').replace(/[^0-9a-z가-힣#]/g, '').replace(ENDING, '');
function grams(s) {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); }
    if (s.length === 1) m.set(s, 1);
    return m;
}
function dice(a, b) {
    let inter = 0, na = 0, nb = 0;
    a.forEach(v => { na += v; });
    b.forEach(v => { nb += v; });
    a.forEach((v, k) => { if (b.has(k)) inter += Math.min(v, b.get(k)); });
    return na + nb ? (2 * inter) / (na + nb) : 0;
}
// 두 질문에서 서로 다른 글자가 조사·어미에 흔한 글자뿐인지 봐요.
// 임대인/임차인, 부모님/형제처럼 뜻을 가진 글자가 다르면 아무리 비슷해도 다른 질문으로 봐요.
const LIGHT = new Set('은는이가을를에의도로와과께한테서게요나까어아야해되하있수지죠니습다며면고것건거데는데요인가'.split(''));
function onlyLightDiff(a, b) {
    const cnt = new Map();
    for (const ch of a) cnt.set(ch, (cnt.get(ch) || 0) + 1);
    for (const ch of b) cnt.set(ch, (cnt.get(ch) || 0) - 1);
    for (const [ch, v] of cnt) if (v !== 0 && !LIGHT.has(ch)) return false;
    return true;
}
const numsOf = s => (String(s || '').replace(/(\d),(\d)/g, '$1$2').match(/\d+(?:\.\d+)?/g) || []).sort().join(',');
const NEG = [/않/, /못/, /없/, /아니/, /(^|[^가-힣])안\s/, /안\s?(?:되|돼|해|하|내|줘|주|받|갚|나가|나와)/, /말아|말고|말라/, /금지/, /불가/];
const negOf = s => NEG.map(re => re.test(String(s || '')) ? 1 : 0).join('');
function features(q) {
    const n = norm(q);
    return { n, g: grams(n), nums: numsOf(q), neg: negOf(q) };
}
function similarity(fa, fb) {
    if (fa.nums !== fb.nums || fa.neg !== fb.neg) return 0;
    if (fa.n === fb.n) return 1;
    if (!onlyLightDiff(fa.n, fb.n)) return 0;
    return dice(fa.g, fb.g);
}

// '고친 근거'를 빌려 쓸 때는 조금 느슨하게 봐요 (답이 아니라 근거 조문만 빌리니까요)
function hintSimilarity(fa, fb) {
    if (fa.n === fb.n) return 1;
    return dice(fa.g, fb.g);
}

// ---------- 상황 사전 ----------
// words: "집주인/임대인, 보증금, 안 돌려/반환" → [['집주인','임대인'],['보증금'],['안돌려','반환']]
function dictGroups(words) {
    return String(words || '').split(/[,，\n]+/)
        .map(g => g.split('/').map(a => a.toLowerCase().replace(/\s/g, '')).filter(a => a.length >= 2))
        .filter(g => g.length);
}
function dictMatch(words, question) {
    const groups = dictGroups(words);
    if (!groups.length) return false;
    const q = String(question || '').toLowerCase().replace(/\s/g, '');
    return groups.every(g => g.some(a => q.includes(a)));
}

// ---------- 수정여부 ----------
const STATUSES = ['그대로', '수정', '쓰지 않음'];
function normStatus(v) {
    const s = String(v == null ? '' : v).replace(/\s/g, '');
    if (!s) return '';
    if (/^(그대로|유지|ok|o|좋음)$/i.test(s)) return '그대로';
    if (/^(수정|고침|수정함)$/.test(s)) return '수정';
    if (/^(쓰지않음|사용안함|안씀|x|삭제)$/i.test(s)) return '쓰지 않음';
    return null; // 알 수 없는 값
}
// 다시 쓸 수 있는 기록: 그대로, 또는 수정인데 고친 답이 있는 것
// 그대로는 AI 답이 있을 때만, 수정은 고친 답이 있을 때만 다시 써요 (AI 키가 없던 때의 기록은 수정 + 고친 답으로)
// 고친 답이 있으면 수정여부가 비었거나 '그대로'여도 고친 답을 써요 ('쓰지 않음'만 빼고)
function shownAnswer(r) {
    if (!r || r.status === '쓰지 않음') return '';
    const fx = String(r.fixed || '').trim();
    if (fx) return fx;
    return r.status === '그대로' ? String(r.answer || '').trim() : '';
}
const reusable = r => !!shownAnswer(r);

// ---------- 저장할 모양 ----------
const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; };
// 화면에 보여 준 답을 저장소에 맞게 줄여요 (근거 글은 300자까지)
function slimPayload(obj) {
    const o = Object.assign({}, obj);
    ['grounds', 'precedents', 'laws', 'sources'].forEach(k => {
        if (Array.isArray(o[k])) o[k] = o[k].map(x => Object.assign({}, x, { text: clip(x.text, 300) }));
    });
    delete o.log_no; delete o.reviewed;
    return o;
}
// 엑셀·관리 페이지에 보일 근거 목록 (제목 위주)
function groundsList(obj) {
    const out = [];
    const from = g => g.from === 'pdf' ? '올린 PDF' : g.from === 'law' ? '법제처' : '';
    (obj.laws || []).forEach(g => out.push({ t: g.title, u: g.url || '', f: from(g) || '법령', h: g.how || '' }));
    (obj.grounds || []).forEach(g => out.push({ t: g.title, u: g.url || '', f: from(g) || '조문', h: g.how || '' }));
    (obj.precedents || []).forEach(p => out.push({ t: `${p.court || '대법원'} ${p.case_no}${p.decided ? ' (' + p.decided + ')' : ''}`, u: p.url || '', f: p.level === 'lower' ? '하급심' : '판례' }));
    (obj.sources || []).forEach(s => out.push({ t: s.title, u: '', f: '사이트 ' + (s.kind || '자료') }));
    (obj.web || []).forEach(w => out.push({ t: w.title, u: w.url || '', f: '웹' }));
    return out;
}

// ---------- 사이트별 기록기 ----------
// opts: { prefix: 'r4', label: 'R4', site: 'rebp-4', env, fetchFn }
function create(opts) {
    const P = opts.prefix;
    const K = { seq: P + ':seq', ver: P + ':rev_ver', ids: P + ':ids', open: P + ':open', rev: P + ':rev', hint: P + ':hint', dict: P + ':dict', dseq: P + ':dseq', rec: id => P + ':q:' + id, fail: h => P + ':afail:' + h };
    const env = () => opts.env || process.env;
    const cfg = () => storeConfig(env());
    const call = (cmds, ms) => redis(cmds, cfg(), ms, opts.fetchFn || fetch);
    const no = id => opts.label + '-' + pad(id);
    const dno = id => 'D' + opts.label.replace(/\D/g, '') + '-' + String(id).padStart(3, '0');
    const hintMin = () => { const v = Number(env().HINT_MIN); return v >= 0.5 && v <= 0.99 ? v : 0.6; };
    const minSim = () => { const v = Number(env().REUSE_MIN); return v >= 0.7 && v <= 0.99 ? v : 0.8; };
    const logMax = () => { const v = env().LOG_MAX; if (v === '0') return 0; const n = Number(v); return n >= 100 ? Math.floor(n) : 10000; };
    let revCache = { ver: null, items: [], hints: [], dict: [] };

    async function mgetRecords(ids) {
        const out = [];
        for (let i = 0; i < ids.length; i += 100) {
            const part = ids.slice(i, i + 100);
            if (!part.length) continue;
            const [vals] = await call([['MGET'].concat(part.map(K.rec))], 8000);
            (vals || []).forEach(v => { if (v) { try { out.push(JSON.parse(v)); } catch (e) { /* 깨진 기록은 건너뛰어요 */ } } });
        }
        return out;
    }
    async function loadReviewed(ver) {
        const [ids, hids, dict] = await call([['SMEMBERS', K.rev], ['SMEMBERS', K.hint], ['HGETALL', K.dict]], 4000);
        const all = Array.from(new Set((ids || []).concat(hids || []).map(Number))).sort((a, b) => a - b);
        const recs = await mgetRecords(all);
        revCache = {
            ver,
            items: recs.filter(reusable).map(r => ({ r, f: features(r.question), screen: r.screen || '' })),
            hints: recs.filter(r => String(r.laws_fixed || '').trim()).map(r => ({ r, f: features(r.question) })),
            dict: parseDict(dict).filter(d => d.on)
        };
    }
    function parseDict(flat) {
        const out = [];
        for (let i = 0; flat && i + 1 < flat.length; i += 2) { try { out.push(JSON.parse(flat[i + 1])); } catch (e) { /* 건너뛰어요 */ } }
        return out.sort((a, b) => a.id - b.id);
    }
    // 사전·고친 근거로 먼저 붙일 조문을 골라요 (저장소만 읽어요)
    function lawHints(question) {
        const f = features(question);
        const dict = revCache.dict.filter(d => dictMatch(d.words, question)).map(d => ({ no: d.no, laws: d.laws }));
        let hint = null;
        const hm = hintMin();
        revCache.hints.forEach(it => {
            const s = hintSimilarity(f, it.f);
            if (s >= hm && (!hint || s > hint.s)) hint = { s, no: it.r.no, laws: it.r.laws_fixed };
        });
        return { dict, hint: hint ? { no: hint.no, laws: hint.laws, score: Math.round(hint.s * 100) / 100 } : null };
    }
    // 관리 페이지 '질문 넣어 보기': 번호를 받지 않고 사전·고친 근거만 봐요
    async function peek(question) {
        const [ver] = await call([['GET', K.ver]]);
        if (revCache.ver !== (ver || '0')) await loadReviewed(ver || '0');
        return lawHints(question);
    }

    // 질문을 받자마자: 번호를 하나 받고, 검토된 답 중 아주 비슷한 것이 있으면 돌려줘요
    async function begin(question, screen) {
        const e = env();
        if (String(e.LOG || '').toLowerCase() === 'off' || !cfg()) return { id: null };
        try {
            const [ver, id] = await call([['GET', K.ver], ['INCR', K.seq]]);
            const out = { id: Number(id), no: no(Number(id)) };
            if (revCache.ver !== (ver || '0')) await loadReviewed(ver || '0');
            Object.assign(out, lawHints(question));
            if (String(e.REUSE || '').toLowerCase() === 'off') return out;
            const f = features(question), min = minSim();
            let best = null;
            revCache.items.forEach(it => {
                // '*' = 직접 등록한 모든 화면 답, '' = 탭을 고르지 않고 물은 기록이라 어느 화면에서나 써요
                if (it.screen !== '*' && it.screen !== '' && it.screen !== (screen || '')) return;
                const s = similarity(f, it.f);
                if (s >= min && (!best || s > best.s || (s === best.s && String(it.r.reviewed_at) > String(best.r.reviewed_at)))) best = { s, r: it.r };
            });
            if (best) { out.reused = best.r; out.score = Math.round(best.s * 100) / 100; }
            return out;
        } catch (err) { console.error('qlog begin', err.message); return { id: null }; }
    }

    // 검토된 기록으로 화면에 보낼 답을 만들어요
    function reusePayload(rec, splitParts) {
        const answer = shownAnswer(rec);
        const p = Object.assign({}, rec.resp || {});
        p.status = 'ok';
        p.answer = answer;
        p.parts = splitParts ? splitParts(answer) : null;
        p.reviewed = { no: rec.no, at: String(rec.reviewed_at || '').slice(0, 10), fixed: rec.status === '수정' };
        // 키가 없던 때나 근거를 못 찾은 때의 안내는 이 답과 맞지 않아서 빼요
        const was = (rec.resp && rec.resp.status) || '';
        p.notice = '담당자가 검토한 이전 답(' + rec.no + ')을 보여 드려요.' + (was === 'ok' && p.notice ? ' ' + p.notice : '');
        return p;
    }

    // 답을 보낸 뒤 기록을 남겨요 (실패해도 답은 그대로 나가요)
    async function save(pre, { question, screen, payload, reusedFrom }) {
        if (!pre || !pre.id) return;
        const rec = {
            id: pre.id, no: pre.no, at: kst(), site: opts.site, screen: screen || '',
            question: mask(question), result: reusedFrom ? 'reused' : payload.status,
            grounds: groundsList(payload), answer: mask(payload.answer || ''), notice: payload.notice || '',
            reused_from: reusedFrom || '', status: '', fixed: '', laws_fixed: '', memo: '', reviewed_at: '',
            resp: slimPayload(payload)
        };
        try {
            await call([['SET', K.rec(pre.id), JSON.stringify(rec)], ['ZADD', K.ids, pre.id, pre.id], ['ZADD', K.open, pre.id, pre.id]]);
            if (pre.id % 25 === 0) await trim();
        } catch (err) { console.error('qlog save', err.message); }
    }

    // 기록이 LOG_MAX 를 넘으면 검토하지 않은 오래된 기록부터 지워요 (검토한 기록은 안 지워요)
    async function trim() {
        const max = logMax();
        if (!max) return 0;
        const [total] = await call([['ZCARD', K.ids]]);
        const over = Number(total) - max;
        if (over <= 0) return 0;
        const [ids] = await call([['ZRANGE', K.open, 0, Math.min(over, 200) - 1]]);
        if (!ids || !ids.length) return 0;
        await call([['DEL'].concat(ids.map(K.rec)), ['ZREM', K.ids].concat(ids), ['ZREM', K.open].concat(ids)]);
        return ids.length;
    }

    // ---------- 기록 지우기 ----------
    // target: { from, to } 번호 범위(양 끝 포함) 또는 { ids: ['R3-000002', 5, ...] }. 번호는 이 사이트 것만 받아요
    // dry 면 지울 기록 수만 세요. 지운 번호는 다시 쓰지 않고, 새 질문은 마지막 번호 다음부터 이어져요
    function parseNo(v) {
        const t = String(v == null ? '' : v).trim();
        if (!t) return null;
        const pre = /^([A-Za-z]+\d*)-/.exec(t);
        if (pre && pre[1].toUpperCase() !== opts.label.toUpperCase()) return NaN; // 다른 사이트 번호
        const n = Number(t.replace(/^[A-Za-z]+\d*-/, '').replace(/\D/g, ''));
        return n > 0 ? n : NaN;
    }
    async function removeTargets(target) {
        target = target || {};
        const bad = [];
        let ids = [];
        if (Array.isArray(target.ids) && target.ids.length) {
            target.ids.slice(0, 2000).forEach(v => { const n = parseNo(v); if (n === null) return; if (Number.isNaN(n)) bad.push(String(v).slice(0, 20)); else ids.push(n); });
            ids = Array.from(new Set(ids));
            if (ids.length) {
                const ex = await call(ids.map(id => ['ZSCORE', K.ids, String(id)]));
                const miss = ids.filter((id, i) => ex[i] === null || ex[i] === undefined);
                miss.forEach(id => bad.push(no(id)));
                ids = ids.filter((id, i) => !(ex[i] === null || ex[i] === undefined));
            }
        } else {
            const a = parseNo(target.from), b = parseNo(target.to);
            if (!a || !b || Number.isNaN(a) || Number.isNaN(b)) return { error: '번호 범위를 이 사이트 번호로 적어 주세요. 예: ' + no(1) + ' ~ ' + no(100) };
            const lo = Math.min(a, b), hi = Math.max(a, b);
            const [got] = await call([['ZRANGEBYSCORE', K.ids, String(lo), String(hi)]], 8000);
            ids = (got || []).map(Number);
        }
        return { ids, bad };
    }
    async function remove(target, dry) {
        const t = await removeTargets(target);
        if (t.error) return t;
        const ids = t.ids.sort((x, y) => x - y);
        const [revIds, hintIds] = await call([['SMEMBERS', K.rev], ['SMEMBERS', K.hint]], 8000);
        const kept = new Set((revIds || []).concat(hintIds || []).map(Number));
        const reviewed = ids.filter(id => kept.has(id)).length;
        const out = { count: ids.length, reviewed, first: ids.length ? no(ids[0]) : '', last: ids.length ? no(ids[ids.length - 1]) : '', notFound: t.bad };
        if (dry || !ids.length) return out;
        const cmds = [];
        for (let i = 0; i < ids.length; i += 200) {
            const part = ids.slice(i, i + 200).map(String);
            cmds.push(['DEL'].concat(part.map(K.rec)), ['ZREM', K.ids].concat(part), ['ZREM', K.open].concat(part), ['SREM', K.rev].concat(part), ['SREM', K.hint].concat(part));
        }
        cmds.push(['INCR', K.ver]);
        for (let i = 0; i < cmds.length; i += 300) await call(cmds.slice(i, i + 300), 10000);
        revCache.ver = null;
        out.removed = ids.length;
        return out;
    }

    // ---------- 관리 페이지용 ----------
    async function stats() {
        const [total, open, rev, seq, hints, dict] = await call([['ZCARD', K.ids], ['ZCARD', K.open], ['SCARD', K.rev], ['GET', K.seq], ['SCARD', K.hint], ['HLEN', K.dict]]);
        return { total: Number(total) || 0, open: Number(open) || 0, reusable: Number(rev) || 0, last: Number(seq) || 0, hints: Number(hints) || 0, dict: Number(dict) || 0, max: logMax(), min: minSim(), hintMin: hintMin() };
    }
    // 최신순으로 offset 부터 limit 개
    async function list(offset = 0, limit = 50) {
        limit = Math.max(1, Math.min(100, Number(limit) || 50));
        offset = Math.max(0, Number(offset) || 0);
        const [ids] = await call([['ZREVRANGE', K.ids, offset, offset + limit - 1]]);
        const recs = await mgetRecords((ids || []).map(Number));
        recs.sort((a, b) => b.id - a.id);
        return recs.map(r => { const c = Object.assign({}, r); delete c.resp; return c; });
    }
    // rows: [{id, status, fixed, memo, laws}] → 수정여부·고친 답·메모·고친 근거만 바꿔요. 나머지 칸은 건드리지 않아요
    // laws 를 안 보내면(옛 엑셀) 고친 근거는 그대로 둬요. check(text) 가 있으면 못 찾은 조문 이름을 알려 줘요
    async function update(rows, check, cards) {
        const res = { changed: [], same: [], missing: [], bad: [], noFixed: [], unknown: [], autoFixed: [] };
        const want = new Map();
        (rows || []).slice(0, 500).forEach(x => {
            // 다른 사이트 번호(예: R4 탭에 R3-000012)는 같은 숫자라도 이 사이트 기록이 아니라서 못 찾은 것으로 둬요
            const pre = /^\s*([A-Za-z]+\d*)-/.exec(String(x.id || ''));
            if (pre && pre[1].toUpperCase() !== opts.label.toUpperCase()) { res.missing.push(String(x.id).trim()); return; }
            const id = Number(String(x.id || '').replace(/^[A-Za-z]+\d*-/, '').replace(/\D/g, ''));
            if (!id) return;
            let st = normStatus(x.status);
            if (st === null) { res.bad.push({ id: no(id), value: String(x.status).slice(0, 20) }); return; }
            // 고친 답을 적었는데 수정여부가 비었거나 '그대로'면 '수정'으로 저장해요 (고친 답을 적은 건 그 답을 쓰겠다는 뜻이라서)
            const fx0 = String(x.fixed == null ? '' : x.fixed).trim();
            if ((st === '' || st === '그대로') && fx0) { st = '수정'; res.autoFixed.push(no(id)); }
            want.set(id, { status: st, fixed: String(x.fixed == null ? '' : x.fixed).trim().slice(0, 8000), memo: String(x.memo == null ? '' : x.memo).trim().slice(0, 2000), laws: x.laws === undefined ? undefined : String(x.laws == null ? '' : x.laws).trim().slice(0, 3000) });
        });
        const ids = Array.from(want.keys());
        const recs = await mgetRecords(ids);
        const byId = new Map(recs.map(r => [r.id, r]));
        const cmds = [];
        let revChanged = false;
        ids.forEach(id => {
            const r = byId.get(id), w = want.get(id);
            if (!r) { res.missing.push(no(id)); return; }
            const laws = w.laws === undefined ? (r.laws_fixed || '') : w.laws;
            if (r.status === w.status && (r.fixed || '') === w.fixed && (r.memo || '') === w.memo && (r.laws_fixed || '') === laws) { res.same.push(id); return; }
            const wasReusable = !!reusable(r);
            if ((r.laws_fixed || '') !== laws) revChanged = true;
            r.status = w.status; r.fixed = w.fixed; r.memo = w.memo; r.laws_fixed = laws; r.reviewed_at = kst();
            if (r.result === 'manual' && cards && (r.laws_fixed || '') !== String(r.resp_laws || '')) { r.resp = slimPayload(Object.assign({ status: 'ok' }, cards(laws))); r.resp_laws = laws; }
            const nowReusable = !!reusable(r);
            if (wasReusable !== nowReusable || (nowReusable && wasReusable)) revChanged = true;
            cmds.push(laws ? ['SADD', K.hint, id] : ['SREM', K.hint, id]);
            if (laws && check) { const u = check(laws); if (u.length) res.unknown.push({ id: no(id), refs: u }); }
            cmds.push(['SET', K.rec(id), JSON.stringify(r)]);
            cmds.push(nowReusable ? ['SADD', K.rev, id] : ['SREM', K.rev, id]);
            // 수정여부나 고친 근거가 있으면 검토한 기록이라 오래돼도 안 지워요
            cmds.push(r.status || laws ? ['ZREM', K.open, id] : ['ZADD', K.open, id, id]);
            if ((r.status === '수정' && !w.fixed) || (r.status === '그대로' && !String(r.answer || '').trim())) res.noFixed.push(no(id));
            res.changed.push(id);
        });
        if (revChanged) cmds.push(['INCR', K.ver]);
        for (let i = 0; i < cmds.length; i += 300) await call(cmds.slice(i, i + 300), 8000);
        return res;
    }
    // ---------- 질문·답 직접 등록 (관리 페이지용) ----------
    // rows: [{screen, question, answer, laws, memo}] screen 이 비었거나 '*' 이면 모든 화면에서 다시 써요
    // 등록한 줄은 수정여부 '수정' + 고친 답으로 저장돼서, 비슷한 질문이 오면 AI 없이 바로 이 답이 나가요
    async function add(rows, check, cards) {
        const res = { added: [], bad: [], unknown: [] };
        const good = [];
        (rows || []).forEach((w, i) => {
            const q = mask(String((w && w.question) || '').replace(/\s+/g, ' ').trim()).slice(0, 300);
            const a = String((w && w.answer) || '').trim();
            if (q.length < 4) return res.bad.push({ row: w && w.row || i + 1, why: '질문이 너무 짧아요' });
            if (!a) return res.bad.push({ row: w && w.row || i + 1, why: '답이 비어 있어요' });
            const scr = String((w && w.screen) || '').trim();
            good.push({ q, a: a.slice(0, 4000), screen: !scr || scr === '*' || scr === '모든 화면' ? '*' : scr, laws: String((w && w.laws) || '').trim(), memo: String((w && w.memo) || '').trim(), row: w && w.row || i + 1 });
        });
        if (!good.length) return res;
        const [last] = await call([['INCRBY', K.seq, good.length]], 4000);
        let id = Number(last) - good.length;
        const cmds = [];
        good.forEach(g => {
            id += 1;
            const at = kst();
            const rec = {
                id, no: no(id), at, site: opts.site, screen: g.screen, question: g.q, result: 'manual',
                grounds: [], answer: '', notice: '', reused_from: '', status: '수정', fixed: g.a, laws_fixed: g.laws, memo: g.memo, reviewed_at: at,
                resp: slimPayload(Object.assign({ status: 'ok' }, cards ? cards(g.laws) : {})), resp_laws: g.laws
            };
            rec.grounds = groundsList(rec.resp);
            if (g.laws && check) { const u = check(g.laws); if (u.length) res.unknown.push({ id: rec.no, refs: u }); }
            cmds.push(['SET', K.rec(id), JSON.stringify(rec)], ['ZADD', K.ids, id, id], ['SADD', K.rev, id]);
            if (g.laws) cmds.push(['SADD', K.hint, id]);
            res.added.push(rec.no);
        });
        cmds.push(['INCR', K.ver]);
        for (let i = 0; i < cmds.length; i += 300) await call(cmds.slice(i, i + 300), 8000);
        return res;
    }
    // ---------- 상황 사전 (관리 페이지용) ----------
    async function dictList() {
        const [flat] = await call([['HGETALL', K.dict]], 4000);
        return parseDict(flat);
    }
    // rows: [{id?, words, laws, memo, on, del}] 번호가 없으면 새로 넣고, del 이면 지워요
    async function dictSave(rows, check) {
        const res = { added: [], changed: [], same: [], removed: [], missing: [], empty: [], unknown: [] };
        const cur = new Map((await dictList()).map(d => [d.id, d]));
        const cmds = [];
        const onOf = v => !/^(꺼짐|끄기|off|x|아니오|안씀|사용안함|false|0)$/i.test(String(v == null ? '' : v).replace(/\s/g, ''));
        for (const x of (rows || []).slice(0, 500)) {
            const pre = /^\s*([A-Za-z]+\d*)-/.exec(String(x.id || ''));
            const want = 'D' + opts.label.replace(/\D/g, '');
            if (pre && pre[1].toUpperCase() !== want) { res.missing.push(String(x.id).trim()); continue; }
            let id = Number(String(x.id || '').replace(/^[A-Za-z]+\d*-/, '').replace(/\D/g, '')) || 0;
            if (x.del) {
                if (id && cur.has(id)) { cmds.push(['HDEL', K.dict, id]); res.removed.push(dno(id)); } else if (id) res.missing.push(dno(id));
                continue;
            }
            const d = { words: String(x.words || '').trim().slice(0, 500), laws: String(x.laws || '').trim().slice(0, 3000), memo: String(x.memo || '').trim().slice(0, 1000), on: onOf(x.on) };
            if (!dictGroups(d.words).length || !d.laws) { res.empty.push(id ? dno(id) : '새 줄 ' + (String(d.words || d.laws).slice(0, 20) || '(빈 줄)')); continue; }
            if (id && !cur.has(id)) { res.missing.push(dno(id)); continue; }
            const old = id ? cur.get(id) : null;
            if (old && old.words === d.words && old.laws === d.laws && (old.memo || '') === d.memo && !!old.on === d.on) { res.same.push(dno(id)); continue; }
            if (!id) { const [n] = await call([['INCR', K.dseq]]); id = Number(n); }
            const rec = Object.assign({ id, no: dno(id), at: old ? old.at : kst() }, d, { updated: kst() });
            cmds.push(['HSET', K.dict, id, JSON.stringify(rec)]);
            (old ? res.changed : res.added).push(rec.no);
            if (check) { const u = check(d.laws); if (u.length) res.unknown.push({ id: rec.no, refs: u }); }
        }
        if (cmds.length) { cmds.push(['INCR', K.ver]); await call(cmds, 8000); }
        return res;
    }

    // 비밀번호 틀린 횟수 (1시간에 20번 넘으면 잠가요)
    async function failCount(add) {
        const h = kst().slice(0, 13).replace(/\D/g, '');
        if (!add) { const [n] = await call([['GET', K.fail(h)]]); return Number(n) || 0; }
        const [n] = await call([['INCR', K.fail(h)], ['EXPIRE', K.fail(h), 3700]]);
        return Number(n) || 0;
    }

    return { begin, peek, save, reusePayload, trim, stats, list, update, add, remove, dictList, dictSave, failCount, no, keys: K, configured: () => !!cfg(), _cache: () => revCache };
}

module.exports = { create, mask, kst, features, similarity, hintSimilarity, dictMatch, dictGroups, normStatus, reusable, shownAnswer, storeConfig, redis, groundsList, slimPayload, STATUSES };
