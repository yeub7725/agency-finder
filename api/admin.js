// -Admin (질문 기록 관리 페이지 admin.html)의 서버 기능 (Vercel). rebp-4에만 있고, rebp-3·rebp-4 기록을 함께 다뤄요.
// 두 사이트가 같은 Upstash 저장소를 쓰고, 기록은 앞글자(r3, r4)로 나뉘어 있어요.
// 비밀번호는 rebp-4 프로젝트의 Vercel 환경변수 ADMIN_PASSWORD 에만 있어요 (8자 이상). 저장소 연결은 lib/qlog.js 위쪽 설명.
'use strict';
const crypto = require('crypto');
const qlog = require('../lib/qlog');
const QC = require('../lib/queryCheck');
const CHECK = require('../lib/check');
// 조문 이름 확인·뜻으로 찾기는 질문창(api/ask.js)과 같은 자료를 써요
const askData = () => require('./ask')._test.loadData();
const LOGS = {
    r4: require('../lib/qlogSite'),
    r3: qlog.create({ prefix: 'r3', label: 'R3', site: 'rebp-3' })
};

// rebp-3 상담 스크립트 29줄 (scripts/make_r3_script_groups.js 로 만든 파일)
let SCRIPT = null;
function scriptGroups() {
    if (!SCRIPT) { try { SCRIPT = require('../data/law/r3-script-groups.json').groups || []; } catch (e) { console.error('script groups', e.message); SCRIPT = []; } }
    return SCRIPT;
}

// 뜻으로 찾기 준비를 무엇으로 할지: OpenAI 임베딩은 질문창·검사를 OpenAI로 하고 EMBED가 켜져 있을 때만, 나머지는 Claude 키워드
function meaningMode(env = process.env) {
    const ec = require('../lib/embed').config(env);
    const llm = String(env.LLM_PROVIDER || (env.OPENAI_API_KEY ? 'openai' : '')).trim().toLowerCase();
    const openai = llm === 'openai' || CHECK.config(env).provider === 'openai';
    return ec.on && ec.key && openai ? 'embed' : 'claude';
}

// Claude 오류를 알아듣기 쉬운 말로 (Anthropic이 돌려준 종류·글은 화면에 따로 보여 줘요)
function claudeErrText(x) {
    const m = String(x.message || '');
    if (x.status === 401 || x.type === 'authentication_error') return { code: 'bad_key', message: 'Anthropic이 키를 받지 않았어요(인증 오류). 키가 지워졌거나, 복사가 덜 됐거나, 다른 키일 수 있어요. 아래 키 점검을 봐 주세요.' };
    if (x.status === 403 || x.type === 'permission_error') return { code: 'permission', message: '키는 맞지만 이 모델을 쓸 권한이 없어요(권한 오류). Claude Console에서 키의 워크스페이스·조직 설정을 봐 주세요.' };
    if (/credit balance|billing|purchase credits/i.test(m)) return { code: 'credit', message: 'Claude 크레딧이 부족해요. Claude Console의 Billing에서 잔액을 확인해 주세요. 이미 만든 조문은 남아 있어요.' };
    if (x.status === 404 || x.type === 'not_found_error') return { code: 'model', message: '모델 이름을 Anthropic이 모른대요. KEYWORD_MODEL·CHECK_MODEL 환경변수를 확인해 주세요.' };
    if (x.status === 429 || x.type === 'rate_limit_error') return { code: 'quota', message: '잠시 너무 많이 보냈어요(요청 한도). 1분쯤 뒤에 다시 누르면 이어서 해요.' };
    if (x.status === 529 || x.type === 'overloaded_error' || x.status >= 500) return { code: 'busy_api', message: 'Claude 쪽이 지금 바빠요. 잠시 뒤에 다시 누르면 이어서 해요.' };
    return { code: 'embed_error', message: '키워드를 만드는 중에 멈췄어요. 다시 누르면 만든 곳 다음부터 이어서 해요.' };
}
async function claudeCheck() {
    const model = require('../lib/lawKeys').config().model;
    try { return await require('../lib/claudeAsk').diagnose(process.env, model); }
    catch (e) { return { ok: false, type: 'check_error', message: String(e.message || '').slice(0, 200) }; }
}

function same(a, b) {
    const x = crypto.createHash('sha256').update(String(a)).digest();
    const y = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(x, y);
}

async function handler(req, res) {
    const send = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Robots-Tag', 'noindex'); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST') return send(405, { ok: false, message: 'POST로만 쓸 수 있어요.' });
    const origin = req.headers.origin || '';
    const host = req.headers['x-forwarded-host'] || req.headers.host || '';
    if (origin && host && origin.replace(/^https?:\/\//, '') !== host) return send(403, { ok: false, message: '이 사이트에서만 쓸 수 있어요.' });

    const pw = process.env.ADMIN_PASSWORD || '';
    if (pw.length < 8) return send(503, { ok: false, code: 'no_password', message: '관리 비밀번호가 아직 없어요. rebp-4 프로젝트의 Vercel 환경변수 ADMIN_PASSWORD(8자 이상)를 넣고 다시 배포해 주세요.' });
    if (!LOGS.r4.configured()) return send(503, { ok: false, code: 'no_store', message: '기록 저장소가 아직 연결되지 않았어요. Vercel Storage에서 Upstash for Redis를 rebp-3, rebp-4 두 프로젝트에 연결하고 다시 배포해 주세요.' });

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
    body = body || {};
    const LOG = LOGS[body.site] || LOGS.r4;
    try {
        if (await LOGS.r4.failCount(false) >= 20) return send(429, { ok: false, message: '비밀번호가 여러 번 틀려서 잠시 잠겼어요. 1시간 뒤에 다시 해 주세요.' });
        if (!same(req.headers['x-admin-password'] || '', pw)) {
            await LOGS.r4.failCount(true);
            return send(401, { ok: false, code: 'bad_password', message: '비밀번호가 맞지 않아요.' });
        }
        const action = String(body.action || '');
        if (action === 'stats') return send(200, Object.assign({ ok: true, check: CHECK.config().provider }, await LOG.stats()));
        if (action === 'list') {
            const rows = await LOG.list(body.offset, body.limit);
            // 기록마다 어느 묶음에 들어갔는지 (묶음을 만든 뒤에만)
            try { const m = await LOG.groupOfRecords(rows.map(r => r.id)); rows.forEach(r => { const g = m.get(r.id); if (g) r.group = g; }); } catch (e) { console.error('group of records', e.message); }
            return send(200, { ok: true, rows });
        }
        const check = t => askData().ref.resolve(t).unknown;
        const cardsFor = site => laws => {
            const docs = laws ? askData().ref.resolve(laws).docs.filter(d => site !== 'r3' || d.from === 'pdf') : [];
            const cards = docs.map(d => ({ title: d.title, text: d.text, url: d.url || '', from: d.from === 'pdf' ? 'pdf' : 'law', how: '직접 등록' }));
            return site === 'r3' ? { laws: cards, sources: [], web: [] } : { grounds: cards, precedents: [], web: [] };
        };
        if (action === 'update' || action === 'dict_save') {
            if (!Array.isArray(body.rows)) return send(400, { ok: false, message: '고칠 줄이 없어요.' });
            if (body.rows.length > 500) return send(400, { ok: false, message: '한 번에 500줄까지 보낼 수 있어요.' });
            const r = action === 'update' ? await LOG.update(body.rows, check, cardsFor(body.site)) : await LOG.dictSave(body.rows, check);
            return send(200, Object.assign({ ok: true }, r));
        }
        // 질문·답 직접 등록: 근거 조문은 사이트 법령에서 찾아 카드로 붙여요 (rebp-3은 laws, rebp-4는 grounds)
        if (action === 'add') {
            if (!Array.isArray(body.rows) || !body.rows.length) return send(400, { ok: false, message: '등록할 줄이 없어요.' });
            if (body.rows.length > 500) return send(400, { ok: false, message: '한 번에 500줄까지 보낼 수 있어요.' });
            return send(200, Object.assign({ ok: true }, await LOG.add(body.rows, check, cardsFor(body.site))));
        }
        // 질문 기록 지우기: 먼저 remove_preview 로 개수를 보고, remove 에 그 개수(expect)를 함께 보내야 지워요
        if (action === 'remove_preview' || action === 'remove') {
            const target = { from: body.from, to: body.to, ids: body.ids };
            if (action === 'remove_preview') {
                const r = await LOG.remove(target, true);
                return r.error ? send(400, { ok: false, message: r.error }) : send(200, Object.assign({ ok: true }, r));
            }
            const pre = await LOG.remove(target, true);
            if (pre.error) return send(400, { ok: false, message: pre.error });
            if (Number(body.expect) !== pre.count) return send(409, { ok: false, message: '확인한 뒤 기록 수가 바뀌었어요 (' + body.expect + '개 → ' + pre.count + '개). 지울 개수 보기를 다시 눌러 주세요.' });
            const r = await LOG.remove(target, false);
            return send(200, Object.assign({ ok: true }, r));
        }
        if (action === 'dict_list') return send(200, { ok: true, rows: await LOG.dictList() });
        // ---------- 질문 묶음 (lib/qlog.js '질문 묶음' 설명) ----------
        const docsOf = laws => askData().ref.resolve(laws).docs.filter(d => body.site !== 'r3' || d.from === 'pdf');
        const lawSig = laws => crypto.createHash('sha1').update(docsOf(laws).map(d => d.title + '\n' + d.text).join('\u0001')).digest('hex').slice(0, 12);
        const lawKeys = laws => docsOf(laws).map(d => d.title);
        // 상담 스크립트는 rebp-3 질문 DB에만 넣어요 (사용자 2026-12-17: rebp-4에는 안 넣음)
        const script = body.site === 'r3' ? scriptGroups() : [];
        if (action === 'group_build') return send(200, Object.assign({ ok: true }, await LOG.groupBuild({ cursor: Number(body.cursor) || 0, script, cards: cardsFor(body.site) })));
        if (action === 'script_sync') {
            if (body.site !== 'r3') return send(400, { ok: false, message: '상담 스크립트는 rebp-3에만 넣어요.' });
            return send(200, Object.assign({ ok: true }, await LOG.scriptSync(script, cardsFor('r3'))));
        }
        if (action === 'group_list') return send(200, Object.assign({ ok: true }, await LOG.groupList({ offset: Number(body.offset) || 0, limit: Number(body.limit) || 30, filter: String(body.filter || ''), lawSig })));
        if (action === 'group_save') {
            if (!Array.isArray(body.rows)) return send(400, { ok: false, message: '고칠 묶음이 없어요.' });
            const bad = [];
            body.rows.forEach(x => { const u = x.laws ? check(x.laws) : []; if (u.length) bad.push({ id: x.id || '새 묶음', why: '사이트에 없는 조문: ' + u.join(', ') }); });
            if (bad.length) return send(200, { ok: false, bad, message: '근거 조문 이름을 확인해 주세요.' });
            return send(200, Object.assign({ ok: true }, await LOG.groupSave(body.rows, { cards: cardsFor(body.site), lawKeys, lawSig })));
        }
        if (action === 'group_choose') return send(200, Object.assign({ ok: true }, await LOG.groupChoose(body.id, body.from, cardsFor(body.site))));
        if (action === 'group_check') return send(200, Object.assign({ ok: true }, await LOG.groupCheck(body.id)));
        if (action === 'group_merge') return send(200, Object.assign({ ok: true }, await LOG.groupMerge(body.from, body.into)));
        if (action === 'group_split') return send(200, Object.assign({ ok: true }, await LOG.groupSplit(body.id, body.alt)));
        if (action === 'cand_list') return send(200, { ok: true, rows: await LOG.candList(Number(body.limit) || 100) });
        if (action === 'cand_decide') return send(200, Object.assign({ ok: true }, await LOG.candDecide(body.rid, !!body.accept, cardsFor(body.site))));
        if (action === 'group_tidy') return send(200, Object.assign({ ok: true }, await LOG.groupTidy()));
        // 질문 넣어 보기: 이 질문이면 어떤 조문이 왜 골라지는지 (기록은 남기지 않아요)
        if (action === 'try') {
            const q = qlog.mask(String(body.question || '').slice(0, 300));
            const d = askData();
            const titles = t => d.ref.resolve(t).docs.map(x => x.title);
            const h = await LOG.peek(q);
            const meaning = await d.emb.search(q, { limit: 6, all: true });
            const keywords = (await d.kw.search(q, { limit: 5, min: 0.1 })).map(r => ({ t: r.doc.title, s: Math.round(r.score * 100) / 100 }));
            const words = d.pdfIdx.search(q, { limit: 5, min: 0.12 }).map(r => ({ t: r.doc.title, s: Math.round(r.score * 100) / 100 }));
            return send(200, {
                ok: true, question: q, meaningful: QC.meaningful(q),
                dict: h.dict.map(x => ({ no: x.no, laws: titles(x.laws) })),
                hint: h.hint ? { no: h.hint.no, score: h.hint.score, laws: titles(h.hint.laws) } : null,
                meaning: meaning ? meaning.map(r => ({ t: r.doc.title, s: r.score })) : null,
                min: require('../lib/embed').config().min, words, keywords, mode: meaningMode()
            });
        }
        // 뜻으로 찾기 준비: OpenAI 임베딩(LLM_PROVIDER·CHECK가 openai이고 EMBED가 켜져 있을 때) 또는 Claude 조문 키워드
        if (action === 'embed_status') return send(200, Object.assign({ ok: true }, meaningMode() === 'embed' ? await askData().emb.status() : await askData().kw.status()));
        // Claude 키·모델 점검 (모델 정보만 묻는 요청이라 비용 없음). 키 값은 보이지 않고 모양만 알려 줘요
        // 만든 조문 키워드 보기: law 없으면 법령 이름 목록, 있으면 그 법령 조문마다 키워드·이럴 때 묻는 말
        if (action === 'kw_view') {
            const kw = askData().kw, law = String(body.law || '').trim();
            if (!law) return send(200, { ok: true, laws: kw.laws() });
            return send(200, { ok: true, law, items: await kw.view(law) });
        }
        if (action === 'claude_check') return send(200, Object.assign({ ok: true }, await claudeCheck()));
        if (action === 'embed_build' && meaningMode() === 'claude') {
            try {
                return send(200, Object.assign({ ok: true }, await askData().kw.build({ restart: !!body.restart })));
            } catch (e) {
                console.error('keyword build', e.status || '', e.message);
                if (e.code === 'no_key') return send(200, { ok: false, code: 'no_key', message: 'rebp-4 프로젝트에 ANTHROPIC_API_KEY가 없어요. 넣은 뒤 다시 배포(Redeploy)해야 적용돼요.', check: await claudeCheck() });
                if (e.code === 'busy') return send(200, { ok: false, code: 'busy', message: '다른 창에서 만들고 있어요. 잠시 뒤에 다시 눌러 주세요.' });
                const info = require('../lib/claudeAsk').errInfo(e);
                return send(200, Object.assign({ ok: false, error: info, check: await claudeCheck() }, claudeErrText(info)));
            }
        }
        if (action === 'embed_build') {
            try {
                return send(200, Object.assign({ ok: true }, await askData().emb.build({ restart: !!body.restart })));
            } catch (e) {
                console.error('embed build', e.message);
                if (e.code === 'no_key') return send(200, { ok: false, code: 'no_key', message: 'rebp-4 프로젝트에 OPENAI_API_KEY가 없어요.' });
                if (e.quota || e.status === 429) return send(200, { ok: false, code: 'quota', message: 'OpenAI가 요청을 거절했어요. 결제(크레딧)가 등록돼 있는지 확인한 뒤 다시 눌러 주세요. 이미 만든 부분은 남아 있어요.' });
                if (e.status === 401) return send(200, { ok: false, code: 'bad_key', message: 'OpenAI 키가 맞지 않아요. rebp-4의 OPENAI_API_KEY를 확인해 주세요.' });
                return send(200, { ok: false, code: 'embed_error', message: '조문을 바꾸는 중에 멈췄어요. 다시 누르면 이어서 해요.' });
            }
        }
        return send(400, { ok: false, message: '알 수 없는 요청이에요.' });
    } catch (e) {
        console.error('admin', e.message);
        return send(500, { ok: false, message: '기록 저장소에 연결하지 못했어요. 잠시 뒤에 다시 해 주세요.' });
    }
}
module.exports = handler;
