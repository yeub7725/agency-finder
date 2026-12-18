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
    // rebp-3: 참고한 증빙자료 제출안내문 부분·상담 스크립트 (화면엔 안 보내고 기록에만, 2026-12-18)
    (obj.refs || []).forEach(r => out.push({ t: r.title, u: '', f: r.kind || '참고' }));
    return out;
}
// -Admin 분류 칸 (사용자 요청 2026-12-18: 참고한 법조문 등으로 질문을 분류)
// rebp-3은 상황 정리 결과(payload.cat), rebp-4는 참고한 조문의 법령 이름·조 번호에서 만들어요
function catOf(obj) {
    if (obj && obj.cat) return String(obj.cat).slice(0, 120);
    const seen = [];
    (obj && obj.grounds || []).concat(obj && obj.laws || []).forEach(g => {
        const m = /^(.+?)\s*(제\d+조(?:의\d+)?)/.exec(String(g.title || '').replace(/\s*\(.*?\)\s*/g, ' ').trim());
        const k = m ? m[1].trim() + ' ' + m[2] : '';
        if (k && seen.indexOf(k) < 0) seen.push(k);
    });
    return seen.slice(0, 3).join(', ');
}

// ---------- 사이트별 기록기 ----------
// opts: { prefix: 'r4', label: 'R4', site: 'rebp-4', env, fetchFn }
function create(opts) {
    const P = opts.prefix;
    const K = { seq: P + ':seq', ver: P + ':rev_ver', ids: P + ':ids', open: P + ':open', rev: P + ':rev', hint: P + ':hint', dict: P + ':dict', dseq: P + ':dseq', rec: id => P + ':q:' + id, fail: h => P + ':afail:' + h,
        // 질문 묶음 (2026-12-17): 묶음 본문, 묶음 답의 근거 카드, 묶음별 질문 수, 기록→묶음, 넣을까요 후보, 뜻 숫자, 바뀐 묶음 기록
        grp: P + ':grp', gseq: P + ':gseq', gresp: P + ':gresp', gcnt: P + ':gcnt', rgrp: P + ':rgrp', cand: P + ':cand', gvec: P + ':gvec', gver: P + ':gver', gchg: P + ':gchg', gbuilt: P + ':gbuilt', glock: P + ':glock', gcvec: P + ':gcvec', gscript: P + ':gscript' };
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
            const [ver, id, gver, built, gscript] = await call([['GET', K.ver], ['INCR', K.seq], ['GET', K.gver], ['GET', K.gbuilt], ['GET', K.gscript]]);
            const out = { id: Number(id), no: no(Number(id)) };
            if (revCache.ver !== (ver || '0')) await loadReviewed(ver || '0');
            Object.assign(out, lawHints(question));
            if (built) {
                // 상담 스크립트 파일이 바뀌었으면(새 줄 등) 묶음에 저절로 반영해요 (-Admin '상담 스크립트 다시 넣기'와 같아요)
                if (groupSource && await autoScriptSync(gscript)) {
                    const [v2, g2] = await call([['GET', K.ver], ['GET', K.gver]]);
                    if (revCache.ver !== (v2 || '0')) await loadReviewed(v2 || '0');
                    return await beginGroups(out, question, screen, v2 || '0', g2 || '0');
                }
                return await beginGroups(out, question, screen, ver || '0', gver || '0');
            }
            // 묶음을 아직 안 만들었으면 질문창이 처음 불릴 때 스스로 만들어요 (-Admin을 먼저 열지 않아도 돼요)
            if (groupSource) {
                const b = await ensureGroups(groupSource());
                if (b && (b.done || b.already)) {
                    const [v2, g2] = await call([['GET', K.ver], ['GET', K.gver]]);
                    return await beginGroups(out, question, screen, v2 || '0', g2 || '0');
                }
            }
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

    // 묶음을 만든 뒤에는 묶음으로 답을 골라요
    async function beginGroups(out, question, screen, ver, gver) {
        await syncGroups(ver, gver);
        const m = await groupMatch(question, screen);
        out.gm = { mode: m.mode, gid: m.gid || 0, score: m.score, vec: m.vec || '', emb: m.emb || null };
        const g = m.group;
        if (g && g.laws) out.hint = { no: g.no, laws: g.laws, score: Math.round(m.score * 100) / 100 };
        if (String(env().REUSE || '').toLowerCase() === 'off' || !groupOk(g)) return out;
        let resp = null;
        try { const [v] = await call([['HGET', K.gresp, String(g.id)]]); resp = v ? JSON.parse(v) : null; } catch (err) { resp = null; }
        const rec = groupAsRecord(g, resp);
        const score = Math.round(m.score * 100) / 100;
        if (m.score >= directMin() && !g.review) { out.reused = rec; out.score = score; }
        else out.refer = { no: g.no, q: g.q, answer: g.answer, rec, score, review: g.review || '' };
        return out;
    }
    // 새 질문을 묶음에 넣거나, 후보로 두거나, 새 묶음을 만들어요 (답을 보낸 뒤)
    async function saveGroup(pre, rec, payload) {
        const gm = pre.gm, cmds = [], touched = [];
        const hasAnswer = payload && payload.status === 'ok' && String(rec.answer || '').trim() && !pre.reusedFrom;
        if (gm.mode === 'join') {
            const it = gcache.byId.get(gm.gid);
            const g = it ? JSON.parse(JSON.stringify(it.g)) : null;
            if (g) {
                let ch = gm.score < 1 && addAlt(g, rec.question);
                if (!groupOk(g) && hasAnswer) { g.draft_from = rec.no; ch = true; }
                if (ch) { g.updated = kst(); cmds.push(['HSET', K.grp, String(g.id), JSON.stringify(g)]); touched.push(g.id); gcache.byId.set(g.id, gItem(g)); }
            }
            cmds.push(['HSET', K.rgrp, String(rec.id), String(gm.gid)], ['HINCRBY', K.gcnt, String(gm.gid), '1']);
        } else if (gm.mode === 'cand' || gm.emb) {
            const c = gm.mode === 'cand' ? { gid: gm.gid, score: Math.round(gm.score * 100) / 100 } : { gid: gm.emb.gid, score: gm.emb.score, emb: 1 };
            cmds.push(['HSET', K.cand, String(rec.id), JSON.stringify(Object.assign(c, { at: kst() }))]);
        } else {
            const [n] = await call([['INCR', K.gseq]]);
            const g = newGroup(Number(n), rec.question, { draft_from: hasAnswer ? rec.no : '' });
            cmds.push(['HSET', K.grp, String(g.id), JSON.stringify(g)], ['HSET', K.gcnt, String(g.id), '1'], ['HSET', K.rgrp, String(rec.id), String(g.id)]);
            if (gm.vec) { cmds.push(['HSET', K.gvec, String(g.id), gm.vec]); gcache.vecs.set(g.id, unpackVec(gm.vec)); }
            touched.push(g.id); gcache.byId.set(g.id, gItem(g));
        }
        await call(cmds, 4000);
        await touchGroups(touched);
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
        p.notice = (/^G/.test(rec.no) ? '담당자가 검토한 답(묶음 ' + rec.no + ')을 보여 드려요.' : '담당자가 검토한 이전 답(' + rec.no + ')을 보여 드려요.') + (was === 'ok' && p.notice ? ' ' + p.notice : '');
        return p;
    }

    // 답을 보낸 뒤 기록을 남겨요 (실패해도 답은 그대로 나가요)
    async function save(pre, { question, screen, payload, reusedFrom }) {
        if (!pre || !pre.id) return;
        const rec = {
            id: pre.id, no: pre.no, at: kst(), site: opts.site, screen: screen || '',
            question: mask(question), result: reusedFrom ? 'reused' : payload.status,
            grounds: groundsList(payload), cat: catOf(payload), answer: mask(payload.answer || ''), notice: payload.notice || '',
            reused_from: reusedFrom || '', status: '', fixed: '', laws_fixed: '', memo: '', reviewed_at: '',
            resp: slimPayload(payload)
        };
        if (pre.checked) rec.checked = pre.checked;
        // AI 오류 종류와 걸린 시간·토큰 (-Admin에서 원인 보기용, 키는 들어 있지 않아요)
        if (payload && payload.error) rec.err = { label: payload.error.label || '', status: payload.error.status || null, type: payload.error.type || '', message: String(payload.error.message || '').slice(0, 200) };
        if (payload && payload.ai) rec.ai = payload.ai;
        try {
            await call([['SET', K.rec(pre.id), JSON.stringify(rec)], ['ZADD', K.ids, pre.id, pre.id], ['ZADD', K.open, pre.id, pre.id]]);
            if (pre.gm) await saveGroup(Object.assign({ reusedFrom }, pre), rec, payload);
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
        await call([['DEL'].concat(ids.map(K.rec)), ['ZREM', K.ids].concat(ids), ['ZREM', K.open].concat(ids), ['HDEL', K.rgrp].concat(ids), ['HDEL', K.cand].concat(ids)]);
        return ids.length;
    }

    // ---------- 질문 묶음 (사용자와 정한 방식, 2026-12-17) ----------
    // 묶음 하나 = 대표 질문, 같은 뜻의 다른 표현, 대표 답, 근거 조문, 범위(공통이 기본, 답이 역할마다 다를 때만 탭 전용).
    // 새 질문은 기록 전체가 아니라 묶음들의 대표 질문·다른 표현과만 견줘요.
    //   0.9 이상 → 그 묶음에 바로 넣어요, 0.8~0.9 → -Admin에 "이 묶음에 넣을까요?" 후보, 그 아래 → 새 묶음.
    //   답: 0.95 이상이고 검토된 대표 답이 있으면 그대로, 0.8~0.95는 대표 답을 참고로 AI가 다듬어요(키가 없으면 대표 답 그대로).
    // 탭은 거르는 조건이 아니라 힌트예요. 공통 묶음은 어느 탭에서나 쓰고, 공통과 그 탭 전용이 둘 다 맞으면 탭 전용을 먼저 써요.
    const num = (v, lo, hi, d) => { const n = Number(v); return n >= lo && n <= hi ? n : d; };
    const joinMin = () => num(env().GROUP_JOIN, 0.8, 1, 0.9);
    const directMin = () => num(env().REUSE_DIRECT, 0.8, 1, 0.95);
    const embMin = () => num(env().GROUP_EMB_MIN, 0.5, 0.99, 0.85);
    const gno = id => 'G' + opts.label.replace(/\D/g, '') + '-' + String(id).padStart(4, '0');
    let gcache = { ver: null, gver: null, byId: new Map(), vecs: new Map() };
    let embedFn = null; // 질문을 뜻 숫자로 바꾸는 함수 (ask.js 가 결제·키가 있을 때만 넣어요)
    function setEmbed(fn) { embedFn = typeof fn === 'function' ? fn : null; }

    function gItem(g) {
        const texts = [g.q].concat(g.alts || []).filter(Boolean);
        return { g, fs: texts.map(features) };
    }
    const groupOk = g => g && g.state === 'ok' && String(g.answer || '').trim() && !(g.choices && g.choices.length) && !g.merged_into;
    function eligible(g, screen) {
        if (!g || g.state === 'off' || g.merged_into) return false;
        if (!g.tabs || !g.tabs.length || !screen || screen === '*') return true;
        return g.tabs.indexOf(screen) >= 0;
    }
    function parseHash(flat) {
        const m = new Map();
        for (let i = 0; flat && i + 1 < flat.length; i += 2) { try { m.set(Number(flat[i]), JSON.parse(flat[i + 1])); } catch (e) { /* 건너뛰어요 */ } }
        return m;
    }
    function unpackVec(b64) {
        try { const buf = Buffer.from(String(b64), 'base64'); const v = new Array(buf.length); for (let i = 0; i < buf.length; i++) v[i] = buf.readInt8(i) / 127; return v; } catch (e) { return null; }
    }
    function packVec(v) {
        let n = 0; v.forEach(x => { n += x * x; }); n = Math.sqrt(n) || 1;
        const buf = Buffer.alloc(v.length); v.forEach((x, i) => buf.writeInt8(Math.max(-127, Math.min(127, Math.round(x / n * 127))), i));
        return buf.toString('base64');
    }
    const dot = (a, b) => { let s = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) s += a[i] * b[i]; return s; };

    async function loadGroups(ver, gver) {
        const [flat, vflat] = await call([['HGETALL', K.grp], ['HGETALL', K.gvec]], 8000);
        const byId = new Map();
        parseHash(flat).forEach((g, id) => byId.set(id, gItem(g)));
        const vecs = new Map();
        for (let i = 0; vflat && i + 1 < vflat.length; i += 2) { const v = unpackVec(vflat[i + 1]); if (v) vecs.set(Number(vflat[i]), v); }
        gcache = { ver, gver, byId, vecs };
    }
    // 다른 서버가 바꾼 묶음만 다시 읽어요 (전체를 매번 읽지 않아요)
    async function syncGroups(ver, gver) {
        if (gcache.ver !== ver || gcache.gver === null) return loadGroups(ver, gver);
        if (gcache.gver === gver) return;
        const from = Number(gcache.gver) || 0, to = Number(gver) || 0;
        if (to - from > 300 || to < from) return loadGroups(ver, gver);
        const [ids] = await call([['ZRANGEBYSCORE', K.gchg, String(from + 1), String(to)]], 4000);
        const list = Array.from(new Set((ids || []).map(Number)));
        if (list.length) {
            const [vals, vv] = await call([['HMGET', K.grp].concat(list.map(String)), ['HMGET', K.gvec].concat(list.map(String))], 4000);
            list.forEach((id, i) => {
                if (vals && vals[i]) { try { gcache.byId.set(id, gItem(JSON.parse(vals[i]))); } catch (e) { /* 건너뛰어요 */ } } else gcache.byId.delete(id);
                const v = vv && vv[i] ? unpackVec(vv[i]) : null; if (v) gcache.vecs.set(id, v);
            });
        }
        gcache.gver = gver;
    }
    // 묶음을 고를 때: 점수 단계(0.95 이상 > 0.8 이상) → 그 탭 전용 → 검토된 답 있음 → 점수 → 최근 검토
    function rankKey(c) { return [c.tier, c.spec, c.ok, c.s, String(c.g.reviewed_at || '')]; }
    function better(a, b) {
        const x = rankKey(a), y = rankKey(b);
        for (let i = 0; i < x.length; i++) { if (x[i] > y[i]) return true; if (x[i] < y[i]) return false; }
        return false;
    }
    function bestGroup(f, screen, items) {
        const min = minSim(), dmin = directMin();
        let best = null;
        items.forEach(it => {
            const g = it.g;
            if (!eligible(g, screen)) return;
            let s = 0;
            it.fs.forEach(ff => { const v = similarity(f, ff); if (v > s) s = v; });
            if (s < min) return;
            const c = { g, s, tier: s >= dmin ? 2 : 1, spec: g.tabs && g.tabs.length && screen && g.tabs.indexOf(screen) >= 0 ? 1 : 0, ok: groupOk(g) ? 1 : 0 };
            if (!best || better(c, best)) best = c;
        });
        return best;
    }
    // 새 질문을 묶음에 견줘 어떻게 할지 정해요 (저장소에는 아직 안 써요)
    async function groupMatch(question, screen) {
        const f = features(question);
        const best = bestGroup(f, screen, gcache.byId);
        const m = { score: 0 };
        if (best && best.s >= joinMin()) Object.assign(m, { mode: 'join', gid: best.g.id, score: best.s });
        else if (best) Object.assign(m, { mode: 'cand', gid: best.g.id, score: best.s });
        else m.mode = 'new';
        // 낱말로 맞는 묶음이 없을 때만 뜻으로 견줘 후보를 찾아요 (뜻은 사람이 확인하기 전엔 묶거나 답하지 않아요)
        if (m.mode === 'new' && embedFn && gcache.vecs.size) {
            try {
                const v = await embedFn(question);
                if (v && v.length) {
                    m.vec = packVec(v);
                    const q = unpackVec(m.vec);
                    let top = null;
                    gcache.vecs.forEach((gv, id) => { const g = (gcache.byId.get(id) || {}).g; if (!eligible(g, screen)) return; const s = dot(q, gv); if (!top || s > top.s) top = { id, s }; });
                    if (top && top.s >= embMin()) Object.assign(m, { mode: 'new', emb: { gid: top.id, score: Math.round(top.s * 100) / 100 } });
                }
            } catch (e) { console.error('group embed', e.message); }
        } else if (m.mode === 'new' && embedFn) {
            try { const v = await embedFn(question); if (v && v.length) m.vec = packVec(v); } catch (e) { console.error('group embed', e.message); }
        }
        if (best) { m.group = best.g; m.tier = best.tier; }
        return m;
    }
    // ---------- AI 검사용 후보 (사용자 요청 2026-12-17) ----------
    // 검토된 대표 답이 있는 묶음 중 새 질문과 비슷한 것을 몇 개 골라요. 맞는지는 AI가 판정해요 (lib/check.js).
    // 낱말 점수(조금 느슨하게)와, 켜져 있으면 뜻 점수(임베딩) 중 큰 값으로 줄을 세워요.
    let candEmbed = null;                 // texts[] → vecs[] (ask.js 가 OpenAI 키가 있을 때만 넣어요)
    function setCandEmbed(fn) { candEmbed = typeof fn === 'function' ? fn : null; }
    const cvecs = new Map();              // 묶음 id → { h, v } (묶음 대표 질문의 뜻 숫자)
    const candText = g => [g.q].concat((g.alts || []).slice(0, 2)).join(' / ');
    const textHash = t => require('crypto').createHash('sha1').update(t).digest('hex').slice(0, 10);
    async function fillCandVecs(list, question) {
        const need = list.filter(c => { const m = cvecs.get(c.id); return !m || m.h !== textHash(candText(c.g)); });
        if (need.length) {
            const [vals] = await call([['HMGET', K.gcvec].concat(need.map(c => String(c.id)))], 4000);
            need.forEach((c, i) => { try { const m = vals && vals[i] ? JSON.parse(vals[i]) : null; if (m && m.h && m.v) { const v = unpackVec(m.v); if (v) cvecs.set(c.id, { h: m.h, v }); } } catch (e) { /* 건너뛰어요 */ } });
        }
        const miss = list.filter(c => { const m = cvecs.get(c.id); return !m || m.h !== textHash(candText(c.g)); }).slice(0, 99);
        const vecs = await candEmbed([question].concat(miss.map(c => candText(c.g))));
        if (!vecs || vecs.length !== miss.length + 1) throw new Error('cand embed count');
        const cmds = [];
        miss.forEach((c, i) => {
            const b64 = packVec(vecs[i + 1]); const h = textHash(candText(c.g));
            cvecs.set(c.id, { h, v: unpackVec(b64) });
            cmds.push(['HSET', K.gcvec, String(c.id), JSON.stringify({ h, v: b64 })]);
        });
        if (cmds.length) await call(cmds, 4000).catch(e => console.error('qlog cand vec save', e.message));
        return unpackVec(packVec(vecs[0]));
    }
    async function candidates(question, screen, k = 3) {
        if (!gcache.byId || !gcache.byId.size) return [];
        const f = features(question);
        const lexMin = num(env().CHECK_MIN, 0.05, 0.99, 0.3), embMinC = num(env().CHECK_EMB_MIN, 0.05, 0.99, 0.3);
        const list = [];
        gcache.byId.forEach((it, id) => {
            const g = it.g;
            if (!eligible(g, screen) || !groupOk(g)) return;
            let s = 0; it.fs.forEach(ff => { const v = similarity(f, ff) || hintSimilarity(f, ff); if (v > s) s = v; });
            list.push({ id, g, lex: s, emb: 0 });
        });
        if (!list.length) return [];
        if (candEmbed) {
            try { const qv = await fillCandVecs(list, question); list.forEach(c => { const m = cvecs.get(c.id); if (m) c.emb = dot(qv, m.v); }); }
            catch (e) { console.error('qlog cand embed', e.message); }
        }
        const r2 = x => Math.round(x * 100) / 100;
        return list.filter(c => c.lex >= lexMin || c.emb >= embMinC)
            .map(c => Object.assign(c, { s: Math.max(c.lex, c.emb), spec: c.g.tabs && c.g.tabs.length ? 1 : 0 }))
            .sort((a, b) => b.s - a.s || b.spec - a.spec)
            .slice(0, k)
            .map(c => ({ gid: c.id, no: c.g.no, q: c.g.q, alts: (c.g.alts || []).slice(0, 3), answer: c.g.answer, tabs: c.g.tabs || [], score: r2(c.s), lex: r2(c.lex), emb: r2(c.emb) }));
    }
    // AI가 같은 뜻이라고 고른 묶음: 그 답을 내보내고, 이 질문은 그 묶음의 다른 말로 넣어요
    // info: { by, cands: [묶음 번호], pick: 묶음 번호 또는 '' , reason }
    async function usePick(pre, cand, info) {
        if (pre) pre.checked = Object.assign({ at: kst() }, info || {});
        if (!cand) return null;
        const rec = await candRecord(cand.gid);
        if (!rec) return null;
        if (pre && pre.gm) pre.gm = { mode: 'join', gid: cand.gid, score: Math.min(0.99, cand.score || 0.5) };
        return rec;
    }
    // AI가 고른 묶음의 답을 화면에 보낼 기록 모양으로
    async function candRecord(gid) {
        const it = gcache.byId && gcache.byId.get(Number(gid));
        if (!it || !groupOk(it.g)) return null;
        let resp = null;
        try { const [v] = await call([['HGET', K.gresp, String(gid)]]); resp = v ? JSON.parse(v) : null; } catch (err) { resp = null; }
        return groupAsRecord(it.g, resp);
    }
    function groupAsRecord(g, resp) {
        return { no: g.no, status: '수정', fixed: g.answer, answer: '', resp: resp || { status: 'ok' }, reviewed_at: g.reviewed_at || g.updated || '' };
    }
    // 묶음을 바꾼 뒤 다른 서버가 알아차리게 번호를 올려요
    async function touchGroups(ids) {
        if (!ids.length) return;
        const [n] = await call([['INCRBY', K.gver, String(ids.length)]], 4000);
        const top = Number(n);
        const cmds = ids.map((id, i) => ['ZADD', K.gchg, String(top - ids.length + 1 + i), String(id)]);
        if (top % 200 < ids.length) cmds.push(['ZREMRANGEBYSCORE', K.gchg, '0', String(Math.max(0, top - 1000))]);
        await call(cmds, 4000);
    }
    function newGroup(id, q, extra) {
        const at = kst();
        return Object.assign({ id, no: gno(id), tabs: [], q, alts: [], answer: '', answer_from: '', laws: '', memo: '', src: 'log', state: '', review: '', choices: [], law_hash: '', created: at, updated: at, reviewed_at: '', draft_from: '' }, extra || {});
    }
    function addAlt(g, q) {
        const k = features(q).n;
        if (features(g.q).n === k || (g.alts || []).some(a => features(a).n === k)) return false;
        g.alts = (g.alts || []).concat(q).slice(-40);
        return true;
    }
    // 검토된 기록의 답을 묶음에 옮겨요. 같은 묶음에 다른 답이 있으면 '대표 답 고르기'로 남겨요
    function applyReview(g, r, resp) {
        const A = shownAnswer(r);
        if (!A) {
            // 대표 답을 낸 기록을 '쓰지 않음'으로 바꾸거나 비우면 그 답도 내려요
            const ci = (g.choices || []).findIndex(c => c.from === r.no);
            if (ci >= 0) {
                g.choices.splice(ci, 1);
                if (g.choices.length === 1) Object.assign(g, { answer: g.choices[0].answer, answer_from: g.choices[0].from, choices: [], state: g.state === 'off' ? 'off' : 'ok', reviewed_at: kst() });
                g.updated = kst(); return true;
            }
            if (g.answer && g.answer_from === r.no) { g.answer = ''; g.answer_from = ''; if (g.state !== 'off') g.state = ''; g.updated = kst(); return true; }
            return false;
        }
        const laws = String(r.laws_fixed || '').trim();
        if (laws && !g.laws) g.laws = laws;
        const choices = g.choices || [];
        if (choices.length) {
            const i = choices.findIndex(c => c.from === r.no);
            if (i >= 0) { if (choices[i].answer === A) return false; choices[i].answer = A; }
            else if (choices.some(c => c.answer === A)) return false;
            else choices.push({ from: r.no, answer: A });
            g.choices = choices; g.updated = kst();
            return true;
        }
        if (!g.answer || g.answer_from === r.no) {
            // 대표 답을 낸 기록의 고친 근거가 바뀌면 묶음 근거와 카드도 같이 바꿔요
            if (g.answer_from === r.no && laws && g.laws !== laws) { g.laws = laws; if (resp) g._resp = resp; if (g.answer === A && g.state === 'ok') { g.updated = kst(); return true; } }
            if (g.answer === A && g.state === 'ok') return false;
            g.answer = A; g.answer_from = r.no; g.state = g.state === 'off' ? 'off' : 'ok'; g.reviewed_at = kst(); g.updated = g.reviewed_at;
            if (resp) g._resp = resp;
            return true;
        }
        if (g.answer === A) return false;
        g.choices = [{ from: g.answer_from || g.no, answer: g.answer }, { from: r.no, answer: A }];
        g.answer = ''; g.state = ''; g.updated = kst();
        return true;
    }
    function groupCmds(g) {
        const c = Object.assign({}, g); const resp = c._resp; delete c._resp;
        const out = [['HSET', K.grp, String(g.id), JSON.stringify(c)]];
        if (resp) out.push(['HSET', K.gresp, String(g.id), JSON.stringify(resp)]);
        return out;
    }

    // ---------- 처음 한 번: 지금까지 쌓인 기록과 상담 스크립트를 묶음으로 옮겨요 (기록은 지우지 않아요) ----------
    // 여러 번 나눠 불러요: cursor 는 다음에 볼 기록 번호. script 는 [{key, tabs, q, a, laws, memo}]
    // 질문창(ask.js)이 상담 스크립트·근거 카드를 넘겨주는 함수: () => ({ script, cards })
    let groupSource = null;
    function setGroupSource(fn) { groupSource = typeof fn === 'function' ? fn : null; }
    // 스크립트 줄(키·질문·답·탭)로 만든 짧은 값. 저장된 값과 다르면 한 번 다시 넣어요. 담당자가 고친 대표 답은 그대로 둬요
    const scriptSigOf = script => require('crypto').createHash('sha1').update(JSON.stringify((script || []).map(x => [x.key, x.q, x.a, x.tabs || []]))).digest('hex').slice(0, 12);
    async function autoScriptSync(stored) {
        try {
            const src = groupSource() || {};
            if (!src.script || !src.script.length) return false;
            const sig = scriptSigOf(src.script);
            if (sig === stored) return false;
            const [got] = await call([['SET', K.glock, String(Date.now()), 'NX', 'EX', '60']]);
            if (!got) return false;
            try {
                const r = await scriptSync(src.script, src.cards);
                await call([['SET', K.gscript, sig]]);
                if (r.added.length || r.changed.length) console.log('qlog script sync', JSON.stringify(r));
                return !!(r.added.length || r.changed.length);
            } finally { await call([['DEL', K.glock]]).catch(() => {}); }
        } catch (err) { console.error('qlog script sync', err.message); return false; }
    }
    async function ensureGroups({ script, cards } = {}) {
        try {
            let cur = 0, r, n = 0;
            do { r = await groupBuild({ cursor: cur, script, cards }); if (r.busy || r.already) return r; cur = r.cursor; n++; } while (!r.done && n < 20);
            return r;
        } catch (err) { console.error('qlog ensureGroups', err.message); return null; }
    }
    async function groupBuild({ cursor = 0, script = [], cards, budget = 400 } = {}) {
        const [built] = await call([['GET', K.gbuilt]]);
        if (built && !cursor) return { done: true, already: true };
        // 두 곳(질문창·-Admin)이 함께 만들지 않게 잠가요. 처음 시작한 쪽만 끝까지 이어 가요
        if (!cursor) { const [got] = await call([['SET', K.glock, String(Date.now()), 'NX', 'EX', '120']]); if (!got) return { done: false, busy: true }; }
        const [ids] = await call([['ZRANGE', K.ids, '0', '-1']], 8000);
        const all = (ids || []).map(Number).filter(id => id > cursor).sort((a, b) => a - b);
        const part = all.slice(0, budget);
        const [flat, cflat] = await call([['HGETALL', K.grp], ['HGETALL', K.cand]], 8000);
        const groups = parseHash(flat);
        const items = new Map(); groups.forEach((g, id) => items.set(id, gItem(g)));
        const dirty = new Map(), cmds = [];
        const res = { added: 0, joined: 0, cand: 0, script: 0 };
        let [gs] = await call([['GET', K.gseq]]); gs = Number(gs) || 0;
        const make = (q, extra) => { gs += 1; const g = newGroup(gs, q, extra); groups.set(gs, g); items.set(gs, gItem(g)); dirty.set(gs, g); res.added++; return g; };
        if (!cursor) {
            const have = new Map(); groups.forEach(g => { if (g.script_key) have.set(g.script_key, g); });
            (script || []).forEach(x => {
                if (have.has(x.key)) return;
                const g = make(String(x.q).trim(), { tabs: x.tabs || [], answer: String(x.a).trim(), answer_from: '상담 스크립트', laws: x.laws || '', memo: x.memo || '', src: 'script', script_key: x.key, script_answer: String(x.a).trim(), state: 'ok', reviewed_at: kst() });
                if (cards) g._resp = slimPayload(Object.assign({ status: 'ok' }, cards(g.laws)));
                res.script++;
            });
        }
        const recs = await mgetRecords(part);
        recs.sort((a, b) => a.id - b.id).forEach(r => {
            const scr = r.screen === '*' ? '' : (r.screen || '');
            const f = features(r.question);
            const best = bestGroup(f, scr, items);
            let g = null;
            if (best && best.s >= joinMin()) { g = best.g; if (addAlt(g, r.question)) { items.set(g.id, gItem(g)); dirty.set(g.id, g); } res.joined++; }
            else if (best) { cmds.push(['HSET', K.cand, String(r.id), JSON.stringify({ gid: best.g.id, score: Math.round(best.s * 100) / 100, at: kst() })]); res.cand++; return; }
            else g = make(r.question, { tabs: r.result === 'manual' && r.screen && r.screen !== '*' ? [r.screen] : [], draft_from: r.no });
            cmds.push(['HSET', K.rgrp, String(r.id), String(g.id)], ['HINCRBY', K.gcnt, String(g.id), '1']);
            if (applyReview(g, r, r.resp)) dirty.set(g.id, g);
            else if (!groupOk(g) && r.answer && r.result === 'ok') { g.draft_from = r.no; dirty.set(g.id, g); }
        });
        dirty.forEach(g => groupCmds(g).forEach(c => cmds.push(c)));
        cmds.push(['SET', K.gseq, String(gs)]);
        const next = part.length ? part[part.length - 1].valueOf() : cursor;
        const done = all.length <= budget;
        if (done) cmds.push(['SET', K.gbuilt, kst()], ['INCR', K.ver], ['DEL', K.glock]);
        for (let i = 0; i < cmds.length; i += 300) await call(cmds.slice(i, i + 300), 10000);
        return Object.assign(res, { done, cursor: next, left: Math.max(0, all.length - part.length) });
    }
    // 상담 스크립트를 다시 넣어요: 새 줄은 더하고, 담당자가 손대지 않은 대표 답은 스크립트 글로 바꿔요
    async function scriptSync(script, cards) {
        const [flat] = await call([['HGETALL', K.grp]], 8000);
        const groups = parseHash(flat), have = new Map();
        groups.forEach(g => { if (g.script_key) have.set(g.script_key, g); });
        let [gs] = await call([['GET', K.gseq]]); gs = Number(gs) || 0;
        const cmds = [], res = { added: [], changed: [], same: 0 }, touched = [];
        (script || []).forEach(x => {
            const a = String(x.a).trim(), q = String(x.q).trim();
            let g = have.get(x.key);
            if (!g) {
                gs += 1; g = newGroup(gs, q, { tabs: x.tabs || [], answer: a, answer_from: '상담 스크립트', laws: x.laws || '', memo: x.memo || '', src: 'script', script_key: x.key, script_answer: a, state: 'ok', reviewed_at: kst() });
                if (cards) g._resp = slimPayload(Object.assign({ status: 'ok' }, cards(g.laws)));
                res.added.push(g.no);
            } else if (g.script_answer !== a && g.answer === g.script_answer) {
                g.answer = a; g.script_answer = a; g.updated = kst(); res.changed.push(g.no);
            } else { res.same++; return; }
            groupCmds(g).forEach(c => cmds.push(c)); touched.push(g.id);
        });
        if (cmds.length) { cmds.push(['SET', K.gseq, String(gs)], ['INCR', K.ver]); await call(cmds, 8000); }
        return res;
    }

    // ---------- -Admin 묶음 화면 ----------
    // lawSig(laws): 근거 조문 글로 만든 짧은 값. 조문 PDF가 바뀌면 값이 달라져 '재검토 필요'로 표시해요
    async function groupList({ offset = 0, limit = 30, filter = '', lawSig } = {}) {
        const [flat, cflat, cand] = await call([['HGETALL', K.grp], ['HGETALL', K.gcnt], ['HLEN', K.cand]], 8000);
        const groups = Array.from(parseHash(flat).values()).filter(g => !g.merged_into);
        const cnt = new Map(); for (let i = 0; cflat && i + 1 < cflat.length; i += 2) cnt.set(Number(cflat[i]), Number(cflat[i + 1]) || 0);
        const cmds = [];
        if (lawSig) groups.forEach(g => {
            if (!String(g.laws || '').trim()) return;
            const sig = lawSig(g.laws);
            if (!g.law_hash) { g.law_hash = sig; cmds.push(['HSET', K.grp, String(g.id), JSON.stringify(g)]); }
            else if (g.law_hash !== sig && g.state === 'ok' && !g.review) { g.review = '근거 조문 내용이 바뀌었어요'; g.law_hash = sig; cmds.push(['HSET', K.grp, String(g.id), JSON.stringify(g)]); }
        });
        if (cmds.length) { cmds.push(['INCR', K.ver]); await call(cmds, 8000); }
        const need = g => (g.choices && g.choices.length) ? 0 : g.review ? 1 : g.state === '' ? 2 : g.state === 'ok' ? 3 : 4;
        groups.forEach(g => { g.count = cnt.get(g.id) || 0; g.need = need(g); });
        const counts = { all: groups.length, choose: groups.filter(g => g.need === 0).length, review: groups.filter(g => g.need === 1).length, open: groups.filter(g => g.need === 2).length, ok: groups.filter(g => g.need === 3).length, off: groups.filter(g => g.need === 4).length, cand: Number(cand) || 0 };
        let list = groups;
        if (filter === 'need') list = groups.filter(g => g.need <= 1);
        else if (filter === 'open') list = groups.filter(g => g.need === 2);
        else if (filter === 'ok') list = groups.filter(g => g.need === 3);
        else if (filter === 'off') list = groups.filter(g => g.need === 4);
        // 고를 것·재검토 → 검토 안 한 것은 질문 수가 많은 순 → 검토한 것은 최근 순
        list.sort((a, b) => a.need - b.need || (a.need === 2 ? b.count - a.count : 0) || String(b.updated).localeCompare(String(a.updated)) || b.id - a.id);
        const page = list.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(1, Math.min(100, limit)));
        // 검토 안 한 묶음은 가장 최근 AI 답을 참고로 보여 줘요
        const dIds = page.filter(g => g.draft_from && !g.answer).map(g => Number(String(g.draft_from).replace(/\D/g, '')));
        const drafts = new Map((await mgetRecords(dIds)).map(r => [r.no, r.answer || '']));
        page.forEach(g => { g.draft = drafts.get(g.draft_from) || ''; });
        return { counts, total: list.length, rows: page };
    }
    async function getGroups(ids) {
        ids = Array.from(new Set(ids.map(Number).filter(Boolean)));
        if (!ids.length) return new Map();
        const [vals] = await call([['HMGET', K.grp].concat(ids.map(String))], 4000);
        const m = new Map(); ids.forEach((id, i) => { if (vals && vals[i]) { try { m.set(id, JSON.parse(vals[i])); } catch (e) { /* 건너뛰어요 */ } } });
        return m;
    }
    const gidOf = v => Number(String(v == null ? '' : v).replace(/^[A-Za-z]+\d*-/, '').replace(/\D/g, '')) || 0;
    const splitLines = t => String(t || '').split(/\n+/).map(x => mask(x.replace(/\s+/g, ' ').trim())).filter(x => x.length >= 2);
    // 묶음 고치기: rows [{id, q, alts, answer, laws, memo, tabs, state}] (id 가 없으면 새 묶음)
    // lawKeys(laws) → 조문 이름 목록. 대표 답이 바뀌면 같은 조문을 쓰는 다른 묶음에 '재검토 필요'를 붙여요
    async function groupSave(rows, { cards, lawKeys, lawSig } = {}) {
        const res = { changed: [], added: [], same: [], missing: [], bad: [], flagged: [] };
        const want = (rows || []).slice(0, 300);
        const cur = await getGroups(want.map(x => gidOf(x.id)));
        let all = null;
        const cmds = [], touched = [];
        let [gs] = await call([['GET', K.gseq]]); gs = Number(gs) || 0;
        for (const x of want) {
            const id = gidOf(x.id);
            let g = id ? cur.get(id) : null;
            if (id && !g) { res.missing.push(String(x.id)); continue; }
            const q = mask(String(x.q || '').replace(/\s+/g, ' ').trim()).slice(0, 300);
            if (q.length < 2) { res.bad.push({ id: x.id || '새 줄', why: '대표 질문이 비어 있어요' }); continue; }
            const answer = String(x.answer == null ? '' : x.answer).trim().slice(0, 8000);
            const state = x.state === 'off' || x.state === '쓰지 않음' ? 'off' : answer ? 'ok' : '';
            const tabs = Array.isArray(x.tabs) ? x.tabs.map(String).filter(Boolean) : String(x.tabs || '').split(/[,，]/).map(t => t.trim()).filter(t => t && t !== '공통' && t !== '모든 화면');
            const next = { q, alts: splitLines(x.alts).filter(a => features(a).n !== features(q).n).slice(0, 40), answer, laws: String(x.laws || '').trim().slice(0, 3000), memo: String(x.memo || '').trim().slice(0, 2000), tabs, state };
            if (!g) { gs += 1; g = newGroup(gs, q, { src: 'manual' }); res.added.push(g.no); }
            else {
                const same = g.q === next.q && JSON.stringify(g.alts || []) === JSON.stringify(next.alts) && (g.answer || '') === next.answer && (g.laws || '') === next.laws && (g.memo || '') === next.memo && JSON.stringify(g.tabs || []) === JSON.stringify(next.tabs) && g.state === next.state;
                if (same) { res.same.push(g.no); continue; }
                res.changed.push(g.no);
            }
            const answerChanged = (g.answer || '') !== next.answer && next.answer;
            const lawsChanged = (g.laws || '') !== next.laws;
            Object.assign(g, next, { updated: kst() });
            if (answerChanged) { g.answer_from = '-Admin'; g.reviewed_at = kst(); g.choices = []; g.review = ''; }
            if (next.answer && g.choices && g.choices.length) g.choices = [];
            if (lawsChanged || answerChanged || !g.law_hash) { if (cards) g._resp = slimPayload(Object.assign({ status: 'ok' }, cards(g.laws))); if (lawSig && g.laws) g.law_hash = lawSig(g.laws); }
            groupCmds(g).forEach(c => cmds.push(c)); touched.push(g.id);
            if (answerChanged && g.laws && lawKeys) {
                const mine = new Set(lawKeys(g.laws));
                if (mine.size) {
                    if (!all) { const [flat] = await call([['HGETALL', K.grp]], 8000); all = parseHash(flat); }
                    all.forEach(o => {
                        if (o.id === g.id || o.state !== 'ok' || o.review || !o.laws || want.some(w => gidOf(w.id) === o.id)) return;
                        if (lawKeys(o.laws).some(k => mine.has(k))) { o.review = '같은 조문을 쓰는 ' + g.no + ' 답이 바뀌었어요'; cmds.push(['HSET', K.grp, String(o.id), JSON.stringify(o)]); res.flagged.push(o.no); touched.push(o.id); }
                    });
                }
            }
        }
        if (cmds.length) { cmds.push(['SET', K.gseq, String(gs)], ['INCR', K.ver]); for (let i = 0; i < cmds.length; i += 300) await call(cmds.slice(i, i + 300), 8000); }
        return res;
    }
    // 대표 답 고르기: from = 고른 답의 기록 번호
    async function groupChoose(id, from, cards) {
        const g = (await getGroups([gidOf(id)])).get(gidOf(id));
        if (!g || !(g.choices || []).length) return { ok: false, message: '고를 답이 없어요.' };
        const c = g.choices.find(x => x.from === from);
        if (!c) return { ok: false, message: '그 답을 찾지 못했어요.' };
        Object.assign(g, { answer: c.answer, answer_from: c.from, choices: [], state: 'ok', review: '', reviewed_at: kst(), updated: kst() });
        const rid = gidOf(from);
        if (rid && /^[A-Z]+\d*-\d{6}$/.test(from)) { const r = (await mgetRecords([rid]))[0]; if (r && r.resp) g._resp = r.resp; }
        if (!g._resp && cards) g._resp = slimPayload(Object.assign({ status: 'ok' }, cards(g.laws)));
        await call(groupCmds(g).concat([['INCR', K.ver]]), 4000);
        return { ok: true, no: g.no };
    }
    async function groupCheck(id) {
        const g = (await getGroups([gidOf(id)])).get(gidOf(id));
        if (!g) return { ok: false, message: '묶음을 찾지 못했어요.' };
        g.review = ''; g.updated = kst();
        await call([['HSET', K.grp, String(g.id), JSON.stringify(g)], ['INCR', K.ver]], 4000);
        return { ok: true };
    }
    // 묶기: from 묶음을 into 묶음에 합쳐요 (from 은 '합쳐짐'으로 남고 질문 수·표현은 into 로 가요)
    async function groupMerge(fromId, intoId) {
        const a = gidOf(fromId), b = gidOf(intoId);
        if (!a || !b || a === b) return { ok: false, message: '합칠 두 묶음 번호를 다르게 적어 주세요.' };
        const m = await getGroups([a, b]);
        const from = m.get(a), into = m.get(b);
        if (!from || !into) return { ok: false, message: '묶음 번호를 찾지 못했어요.' };
        if (into.merged_into) return { ok: false, message: into.no + '은 이미 다른 묶음에 합쳐졌어요.' };
        [from.q].concat(from.alts || []).forEach(q => addAlt(into, q));
        if (from.answer && !(from.choices || []).length) {
            if (!into.answer && !(into.choices || []).length) Object.assign(into, { answer: from.answer, answer_from: from.answer_from || from.no, state: 'ok', reviewed_at: kst() });
            else if (into.answer && into.answer !== from.answer) { into.choices = [{ from: into.answer_from || into.no, answer: into.answer }, { from: from.answer_from || from.no, answer: from.answer }]; into.answer = ''; into.state = ''; }
            else if ((into.choices || []).length && !into.choices.some(c => c.answer === from.answer)) into.choices.push({ from: from.answer_from || from.no, answer: from.answer });
        }
        (from.choices || []).forEach(c => { if (!(into.choices || []).some(x => x.answer === c.answer)) into.choices = (into.choices || []).concat(c); });
        if (!into.laws && from.laws) into.laws = from.laws;
        into.updated = kst();
        Object.assign(from, { merged_into: into.id, state: 'off', updated: kst() });
        const [cnt, cflat] = await call([['HGET', K.gcnt, String(a)], ['HGETALL', K.cand]], 4000);
        const cmds = [['HSET', K.grp, String(a), JSON.stringify(from)], ['HSET', K.grp, String(b), JSON.stringify(into)], ['HINCRBY', K.gcnt, String(b), String(Number(cnt) || 0)], ['HDEL', K.gvec, String(a)], ['INCR', K.ver]];
        parseHash(cflat).forEach((c, rid) => { if (c.gid === a) cmds.push(['HSET', K.cand, String(rid), JSON.stringify(Object.assign(c, { gid: b }))]); });
        await call(cmds, 8000);
        return { ok: true, into: into.no };
    }
    // 빼기: 묶음의 다른 표현 하나를 새 묶음으로 떼어 내요
    async function groupSplit(id, alt) {
        const g = (await getGroups([gidOf(id)])).get(gidOf(id));
        if (!g) return { ok: false, message: '묶음을 찾지 못했어요.' };
        const i = (g.alts || []).indexOf(alt);
        if (i < 0) return { ok: false, message: '그 표현을 찾지 못했어요.' };
        g.alts.splice(i, 1); g.updated = kst();
        const [n] = await call([['INCR', K.gseq]]);
        const ng = newGroup(Number(n), alt, { tabs: g.tabs || [] });
        await call([['HSET', K.grp, String(g.id), JSON.stringify(g)], ['HSET', K.grp, String(ng.id), JSON.stringify(ng)], ['HSET', K.gcnt, String(ng.id), '1'], ['INCR', K.ver]], 4000);
        return { ok: true, no: ng.no };
    }
    // 넣을까요 후보
    async function candList(limit = 100) {
        const [cflat] = await call([['HGETALL', K.cand]], 4000);
        const cands = Array.from(parseHash(cflat).entries()).sort((a, b) => b[0] - a[0]).slice(0, limit);
        const recs = new Map((await mgetRecords(cands.map(c => c[0]))).map(r => [r.id, r]));
        const gs = await getGroups(cands.map(c => c[1].gid));
        return cands.map(([rid, c]) => {
            const r = recs.get(rid), g = gs.get(c.gid);
            return { rid, no: r ? r.no : opts.label + '-' + pad(rid), q: r ? r.question : '(지워진 기록)', screen: r ? r.screen : '', gid: c.gid, gno: g ? g.no : gno(c.gid), gq: g ? g.q : '', gans: g ? (g.answer || '') : '', score: c.score, emb: !!c.emb, reviewed: r ? !!shownAnswer(r) : false };
        });
    }
    // accept: 그 묶음에 넣기 / reject: 따로 두기(새 묶음)
    async function candDecide(rid, accept, cards) {
        rid = Number(rid);
        const [cv] = await call([['HGET', K.cand, String(rid)]]);
        if (!cv) return { ok: false, message: '이미 정리된 후보예요.' };
        const c = JSON.parse(cv);
        const r = (await mgetRecords([rid]))[0];
        const cmds = [['HDEL', K.cand, String(rid)]];
        if (!r) { await call(cmds); return { ok: true, gone: true }; }
        let g;
        if (accept) {
            g = (await getGroups([c.gid])).get(c.gid);
            if (!g) return { ok: false, message: '묶음을 찾지 못했어요.' };
            if (g.merged_into) g = (await getGroups([g.merged_into])).get(g.merged_into) || g;
            addAlt(g, r.question);
        } else {
            const [n] = await call([['INCR', K.gseq]]);
            g = newGroup(Number(n), r.question, { draft_from: r.answer ? r.no : '' });
        }
        applyReview(g, r, r.resp);
        g.updated = kst();
        groupCmds(g).forEach(x => cmds.push(x));
        cmds.push(['HSET', K.rgrp, String(rid), String(g.id)], ['HINCRBY', K.gcnt, String(g.id), '1'], ['INCR', K.ver]);
        await call(cmds, 4000);
        return { ok: true, no: g.no };
    }
    // 전체 다시 정리: 후보를 지금 묶음과 다시 견주고(0.9 이상이면 넣어요), 묶이지 않은 기록을 묶고, 서로 비슷한 묶음 짝을 찾아요
    async function groupTidy() {
        const [flat, cflat, ids, rflat] = await call([['HGETALL', K.grp], ['HGETALL', K.cand], ['ZRANGE', K.ids, '0', '-1'], ['HKEYS', K.rgrp]], 10000);
        const groups = parseHash(flat), cands = parseHash(cflat);
        const items = new Map(); groups.forEach((g, id) => items.set(id, gItem(g)));
        const grouped = new Set((rflat || []).map(Number));
        const orphans = (ids || []).map(Number).filter(id => !grouped.has(id) && !cands.has(id)).slice(0, 500);
        const res = { joined: 0, newGroups: 0, stillCand: 0, pairs: [] };
        const cmds = [], dirty = new Map();
        let [gs] = await call([['GET', K.gseq]]); gs = Number(gs) || 0;
        const recs = await mgetRecords(Array.from(cands.keys()).concat(orphans));
        recs.forEach(r => {
            const scr = r.screen === '*' ? '' : (r.screen || '');
            const best = bestGroup(features(r.question), scr, items);
            const wasCand = cands.has(r.id);
            let g = null;
            if (best && best.s >= joinMin()) { g = best.g; addAlt(g, r.question); items.set(g.id, gItem(g)); res.joined++; if (wasCand) cmds.push(['HDEL', K.cand, String(r.id)]); }
            else if (best) { if (!wasCand) cmds.push(['HSET', K.cand, String(r.id), JSON.stringify({ gid: best.g.id, score: Math.round(best.s * 100) / 100, at: kst() })]); res.stillCand++; return; }
            else if (wasCand) { res.stillCand++; return; }
            else { gs += 1; g = newGroup(gs, r.question, { draft_from: r.answer ? r.no : '' }); groups.set(gs, g); items.set(gs, gItem(g)); res.newGroups++; }
            applyReview(g, r, r.resp);
            dirty.set(g.id, g);
            cmds.push(['HSET', K.rgrp, String(r.id), String(g.id)], ['HINCRBY', K.gcnt, String(g.id), '1']);
        });
        dirty.forEach(g => groupCmds(g).forEach(c => cmds.push(c)));
        // 서로 비슷한 묶음 짝 (합칠지 사람이 정해요)
        const live = Array.from(items.values()).filter(it => !it.g.merged_into && it.g.state !== 'off').slice(0, 3000);
        for (let i = 0; i < live.length && res.pairs.length < 50; i++) for (let j = i + 1; j < live.length && res.pairs.length < 50; j++) {
            let s = 0;
            live[i].fs.forEach(a => live[j].fs.forEach(b => { const v = similarity(a, b); if (v > s) s = v; }));
            if (s >= minSim()) res.pairs.push({ a: live[i].g.no, aq: live[i].g.q, b: live[j].g.no, bq: live[j].g.q, score: Math.round(s * 100) / 100 });
        }
        cmds.push(['SET', K.gseq, String(gs)], ['INCR', K.ver]);
        for (let i = 0; i < cmds.length; i += 300) await call(cmds.slice(i, i + 300), 10000);
        return res;
    }
    async function groupOfRecords(rids) {
        if (!rids.length) return new Map();
        const [vals, cvals] = await call([['HMGET', K.rgrp].concat(rids.map(String)), ['HMGET', K.cand].concat(rids.map(String))], 4000);
        const gids = (vals || []).map(Number).filter(Boolean);
        const gs = await getGroups(gids);
        const m = new Map();
        rids.forEach((rid, i) => {
            const gid = Number(vals && vals[i]) || 0;
            let g = gs.get(gid);
            if (g) m.set(rid, { no: g.no, merged: g.merged_into ? gno(g.merged_into) : '' });
            else if (cvals && cvals[i]) { try { const c = JSON.parse(cvals[i]); m.set(rid, { cand: gno(c.gid), score: c.score }); } catch (e) { /* 건너뛰어요 */ } }
        });
        return m;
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
            const [gv] = await call([['HMGET', K.rgrp].concat(part)], 8000);
            (gv || []).forEach(gid => { if (gid) cmds.push(['HINCRBY', K.gcnt, String(gid), '-1']); });
            cmds.push(['DEL'].concat(part.map(K.rec)), ['ZREM', K.ids].concat(part), ['ZREM', K.open].concat(part), ['SREM', K.rev].concat(part), ['SREM', K.hint].concat(part), ['HDEL', K.rgrp].concat(part), ['HDEL', K.cand].concat(part));
        }
        cmds.push(['INCR', K.ver]);
        for (let i = 0; i < cmds.length; i += 300) await call(cmds.slice(i, i + 300), 10000);
        revCache.ver = null;
        out.removed = ids.length;
        return out;
    }

    // ---------- 관리 페이지용 ----------
    async function stats() {
        const [total, open, rev, seq, hints, dict, groups, cands, built] = await call([['ZCARD', K.ids], ['ZCARD', K.open], ['SCARD', K.rev], ['GET', K.seq], ['SCARD', K.hint], ['HLEN', K.dict], ['HLEN', K.grp], ['HLEN', K.cand], ['GET', K.gbuilt]]);
        return { groups: Number(groups) || 0, cands: Number(cands) || 0, built: built || '', join: joinMin(), direct: directMin(), total: Number(total) || 0, open: Number(open) || 0, reusable: Number(rev) || 0, last: Number(seq) || 0, hints: Number(hints) || 0, dict: Number(dict) || 0, max: logMax(), min: minSim(), hintMin: hintMin() };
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
        if (res.changed.length) res.groups = await syncReviews(res.changed.map(id => byId.get(id)).filter(Boolean));
        return res;
    }
    // 기록에서 검토한 답을 그 기록의 묶음에 옮겨요 (묶음을 만든 뒤에만)
    async function syncReviews(recs) {
        const [built] = await call([['GET', K.gbuilt]]);
        if (!built || !recs.length) return [];
        const [vals] = await call([['HMGET', K.rgrp].concat(recs.map(r => String(r.id)))], 4000);
        let gs = await getGroups((vals || []).map(Number));
        const into = Array.from(gs.values()).filter(g => g.merged_into).map(g => g.merged_into);
        if (into.length) { const more = await getGroups(into); more.forEach((g, id) => gs.set(id, g)); }
        const dirty = new Map();
        recs.forEach((r, i) => {
            let g = gs.get(Number(vals && vals[i]));
            if (g && g.merged_into) g = gs.get(g.merged_into);
            if (g && applyReview(g, r, r.resp)) dirty.set(g.id, g);
        });
        if (!dirty.size) return [];
        const cmds = []; dirty.forEach(g => groupCmds(g).forEach(c => cmds.push(c)));
        cmds.push(['INCR', K.ver]);
        await call(cmds, 8000);
        return Array.from(dirty.values()).map(g => ({ no: g.no, choose: !!(g.choices && g.choices.length) }));
    }
    // ---------- 질문·답 직접 등록 (관리 페이지용) ----------
    // rows: [{screen, question, answer, laws, memo}] screen 이 비었거나 '*' 이면 모든 화면에서 다시 써요
    // 등록한 줄은 수정여부 '수정' + 고친 답으로 저장돼서, 비슷한 질문이 오면 AI 없이 바로 이 답이 나가요
    async function add(rows, check, cards) {
        const res = { added: [], bad: [], unknown: [] };
        const good = [], made = [];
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
            made.push(rec);
        });
        // 묶음을 만든 뒤라면 등록한 질문·답도 묶음으로 넣어요 (아주 비슷한 묶음이 있으면 그 묶음, 없으면 새 묶음)
        const [built, gflat, gsq] = await call([['GET', K.gbuilt], ['HGETALL', K.grp], ['GET', K.gseq]], 8000);
        if (built) {
            const groups = parseHash(gflat), items = new Map(); groups.forEach((g, gid) => items.set(gid, gItem(g)));
            let gs = Number(gsq) || 0;
            const dirty = new Map();
            made.forEach(rec => {
                const scr = rec.screen === '*' ? '' : rec.screen;
                const best = bestGroup(features(rec.question), scr, items);
                let g;
                if (best && best.s >= joinMin() && JSON.stringify(best.g.tabs || []) === JSON.stringify(scr ? [scr] : [])) { g = best.g; addAlt(g, rec.question); }
                else { gs += 1; g = newGroup(gs, rec.question, { tabs: scr ? [scr] : [], src: 'manual', laws: rec.laws_fixed || '', memo: rec.memo || '' }); groups.set(gs, g); }
                items.set(g.id, gItem(g));
                applyReview(g, rec, rec.resp);
                dirty.set(g.id, g);
                cmds.push(['HSET', K.rgrp, String(rec.id), String(g.id)], ['HINCRBY', K.gcnt, String(g.id), '1']);
                res.groups = (res.groups || []).concat({ rec: rec.no, no: g.no, choose: !!(g.choices && g.choices.length) });
            });
            dirty.forEach(g => groupCmds(g).forEach(c => cmds.push(c)));
            cmds.push(['SET', K.gseq, String(gs)]);
        }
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

    return { candidates, candRecord, usePick, setCandEmbed, begin, peek, save, reusePayload, trim, stats, list, update, add, remove, setEmbed, setGroupSource, ensureGroups, groupBuild, scriptSync, groupList, groupSave, groupChoose, groupCheck, groupMerge, groupSplit, candList, candDecide, groupTidy, groupOfRecords, gno, dictList, dictSave, failCount, no, keys: K, configured: () => !!cfg(), _cache: () => revCache };
}

module.exports = { create, mask, kst, features, similarity, hintSimilarity, dictMatch, dictGroups, normStatus, reusable, shownAnswer, storeConfig, redis, groundsList, catOf, slimPayload, STATUSES };
