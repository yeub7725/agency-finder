// 법령 질문창 서버 기능 (Vercel).
// AI 서비스는 Vercel 환경변수로만 정해요. 키는 페이지와 저장소에 넣지 않아요.
//   LLM_PROVIDER   : openai | anthropic | google | openrouter
//                    (비워 두면 OPENAI_API_KEY 가 있을 때 openai, 없고 ANTHROPIC_API_KEY 가 있으면 anthropic, 둘 다 없으면 google)
//   ANTHROPIC_API_KEY : anthropic 을 쓸 때 Claude API 키. 같은 자료와 같은 두 부분 형식으로 Claude가 답해요
//                    (모델·effort 설정은 lib/claudeAsk.js 위쪽 설명, 기본 claude-sonnet-5-5)
//   OPENAI_API_KEY : openai 를 쓸 때 키. 사이트 법령 + 법제처에서 찾은 조문·판례를 질문과 함께 보내고,
//                    참고한 조문 → AI 내용 안내 두 부분으로 짧게 답해요 (웹 검색은 WEB_SEARCH=on 일 때만)
//                    (모델·웹 검색 설정은 lib/openaiAsk.js 위쪽 설명)
//   LLM_API_KEY    : google·openrouter 를 쓸 때 그 서비스에서 만든 키
//   LLM_MODEL      : (선택) google·openrouter 모델 이름을 바꿀 때만
//   LLM_BASE_URL   : (선택) 위 목록에 없는 OpenAI 호환 서비스를 쓸 때만
// 서비스를 바꾸려면 Vercel에서 이 값만 바꾸고 다시 배포하면 돼요.
'use strict';
const fs = require('fs');
const path = require('path');
const { buildIndex, parseCsv, precedentDocs, choosePrecedents, CASE_DA, noteDocs, statuteDocs } = require('../lib/lawSearch');
const { pdfDocs, mergeLaws, lawMcpMode, buildPdfIndex } = require('../lib/pdfLaws');
const QC = require('../lib/queryCheck');
const lawRef = require('../lib/lawRef');
const embed = require('../lib/embed');
const lawKeys = require('../lib/lawKeys');   // Claude로 만든 조문 키워드 (-Admin에서 만들어요)
const claude = require('../lib/claudeAsk');
const { expand } = require('../lib/lawSearch');

// 올린 법령 중 이 사이트(임대차)에 중요한 법일수록 점수를 더 줘요 (0~3)
function leasePriority(law, artNo) {
    const l = String(law || '').replace(/\s/g, '');
    if (/^(주택임대차보호법|상가건물임대차보호법)/.test(l)) return 3;
    if (/^(주택임대차계약증서|상가건물임대차계약서|민간임대주택에관한특별법)/.test(l)) return 2;
    if (l === '민법') return artNo >= 618 && artNo <= 654 ? 3 : 0.5;
    if (/^공인중개사법/.test(l)) return 1;
    return 0;
}
const lawMcp = require('../lib/lawMcp');
const qlog = require('../lib/qlog');
const LOG = require('../lib/qlogSite');   // 질문 기록과 검토된 답 다시 쓰기 (lib/qlog.js 위쪽 설명)
// 질문 묶음을 뜻으로도 찾게 할 때만 (GROUP_EMBED=on, OpenAI 결제 뒤). 뜻으로 찾은 묶음은 후보로만 올라가요
// 질문 묶음을 아직 안 만들었으면 첫 질문 때 만들어요 (rebp-4에는 상담 스크립트를 넣지 않아요)
LOG.setGroupSource(() => ({
    script: [],
    cards: laws => {
        const docs = laws ? loadData().ref.resolve(laws).docs : [];
        return { grounds: docs.map(d => ({ title: d.title, text: d.text, url: d.url || '', from: d.from === 'pdf' ? 'pdf' : 'law', how: '직접 등록' })), precedents: [], web: [] };
    }
}));
(() => { const ec = embed.config(); if (String(process.env.GROUP_EMBED || '').toLowerCase() === 'on' && ec.on && ec.key) LOG.setEmbed(text => embed.embedTexts([text], ec, { timeoutMs: 5000 }).then(r => r.vecs[0])); })();
// AI 검사 후보를 뜻으로도 찾아요 (OpenAI 키가 있고 EMBED=off 가 아닐 때). 실패하면 낱말로만 찾아요
const CHECK = require('../lib/check');
(() => { const ec = embed.config(); if (ec.on && ec.key) LOG.setCandEmbed(texts => embed.embedTexts(texts, ec, { timeoutMs: 8000 }).then(r => r.vecs)); })();
const SCREEN = '법령 질문';
const { landlordOrder, landlordRules, askOpenAI, openaiConfig, splitParts, FORMAT_RULES } = require('../lib/openaiAsk');

const MAX_LEN = 300;          // 질문 최대 글자 수
const PER_MIN = 5;            // 한 사람(IP)당 1분에 5번
const PER_DAY = 40;           // 한 사람(IP)당 하루 40번
const PROVIDERS = {
    google: { base: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemma-4-31b-it' },
    openrouter: { base: 'https://openrouter.ai/api/v1', model: 'google/gemma-4-31b-it:free' }
};
// 웹 검색은 이 공공기관 누리집 안에서만 해요 (WEB_SEARCH_DOMAINS 로 바꿀 수 있어요)
const WEB_DOMAINS = ['law.go.kr', 'easylaw.go.kr', 'scourt.go.kr', 'klac.or.kr', 'reb.or.kr', 'molit.go.kr', 'khug.or.kr', 'lh.or.kr', 'gov.kr', 'korea.kr', 'moj.go.kr', 'moleg.go.kr', 'iros.go.kr', 'seoul.go.kr'];
function llmConfig(env = process.env) {
    const name = String(env.LLM_PROVIDER || (env.OPENAI_API_KEY ? 'openai' : env.ANTHROPIC_API_KEY ? 'anthropic' : 'google')).trim().toLowerCase();
    if (name === 'anthropic') return Object.assign(claude.answerConfig(env), { base: 'https://api.anthropic.com' });
    if (name === 'openai') {
        const o = openaiConfig(Object.assign({}, env, { OPENAI_API_KEY: env.OPENAI_API_KEY || env.LLM_API_KEY || '' }), WEB_DOMAINS);
        return Object.assign({ provider: 'openai', base: 'https://api.openai.com/v1' }, o);
    }
    const p = PROVIDERS[name] || {};
    return {
        provider: name,
        key: env.LLM_API_KEY || '',
        base: String(env.LLM_BASE_URL || p.base || '').replace(/\/+$/, ''),
        model: env.LLM_MODEL || p.model || ''
    };
}
const NOTICE = '이 답은 사이트에 정리된 법령과 판례만 보고 만든 참고용 안내예요. 법률 자문이 아니니, 실제 사건은 대한법률구조공단(132)이나 변호사와 상담해 주세요.';
const NOTICE_AI = '이 답은 사이트에 정리된 법령과 법제처에서 찾은 조문·판례를 보고 만든 참고용 안내예요. AI 내용 안내는 조문을 읽고 정리한 설명이에요. 법률 자문이 아니니, 실제 사건은 대한법률구조공단(132)이나 변호사와 상담해 주세요.';
const NOTICE_WEB = '이 답은 사이트에 정리된 법령과 판례를 먼저 보고, 부족한 부분은 공공기관 누리집을 검색해 보충한 참고용 안내예요. [웹] 표시는 검색한 누리집에서 가져온 내용이에요. 법률 자문이 아니니, 실제 사건은 대한법률구조공단(132)이나 변호사와 상담해 주세요.';

let cache = null;
function loadData() {
    if (cache) return cache;
    const dir = path.join(__dirname, '..', 'data', 'law');
    const site = JSON.parse(fs.readFileSync(path.join(dir, 'site_law.json'), 'utf8'));
    let csvRows = [];
    try { csvRows = parseCsv(fs.readFileSync(path.join(dir, 'precedents.csv'), 'utf8')); } catch (e) { csvRows = []; }
    // 직접 넣은 조문(statutes.csv)과 메모(notes 폴더)도 근거로 써요
    let statutes = [];
    try { statutes = statuteDocs(parseCsv(fs.readFileSync(path.join(dir, 'statutes.csv'), 'utf8'))); } catch (e) { statutes = []; }
    let notes = [];
    try {
        fs.readdirSync(path.join(dir, 'notes')).filter(f => /\.(md|txt)$/i.test(f) && !/^readme/i.test(f)).sort().forEach(f => {
            notes = notes.concat(noteDocs(fs.readFileSync(path.join(dir, 'notes', f), 'utf8'), f));
        });
    } catch (e) { notes = []; }
    const grounds = statutes.concat(site.filter(d => d.kind === 'law' || d.kind === 'note'), notes);
    // law-pdf 폴더에 올린 법령 PDF(data/law/pdf_laws.json)는 따로 찾아서 맨 앞에 둬요
    const pdfs = pdfDocs();
    const precs = precedentDocs(csvRows, site);
    cache = {
        groundIdx: buildIndex(grounds), pdfIdx: buildPdfIndex(pdfs, { expand, priority: leasePriority }), precIdx: buildIndex(precs),
        // 상황 사전·고친 근거에 적힌 조문 이름 → 조문 (올린 PDF 먼저, 다음 사이트 법령)
        ref: lawRef.resolver(pdfs, grounds),
        // 뜻으로 찾기 (조문 숫자를 -Admin에서 만든 뒤에만 켜져요)
        emb: embed.create(pdfs),
        // Claude로 만든 조문 키워드·상황 표현 (질문할 때 AI 호출 없이 낱말로 맞춰요)
        kw: lawKeys.create(pdfs, { index: items => buildPdfIndex(items, { expand, priority: leasePriority }) }),
        counts: { grounds: grounds.length, pdf: pdfs.length, precedents: precs.length }
    };
    return cache;
}

// 간단한 요청 제한 (서버가 새로 뜨면 초기화돼요)
const hits = new Map();
function limited(ip, now = Date.now()) {
    const day = new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
    let h = hits.get(ip);
    if (!h || h.day !== day) h = { day, dayCount: 0, recent: [] };
    h.recent = h.recent.filter(t => now - t < 60e3);
    if (h.recent.length >= PER_MIN) { hits.set(ip, h); return '1분에 ' + PER_MIN + '번까지 물어볼 수 있어요. 잠시 뒤에 다시 해 주세요.'; }
    if (h.dayCount >= PER_DAY) { hits.set(ip, h); return '오늘 질문 횟수(' + PER_DAY + '번)를 다 썼어요. 내일 다시 해 주세요.'; }
    h.recent.push(now); h.dayCount++;
    hits.set(ip, h);
    if (hits.size > 5000) hits.clear();
    return null;
}

// 근거를 고르는 순서 (같은 조문은 한 번만, 모두 5개까지):
//   1 상황 사전에 맞는 상황의 조문 → 2 비슷한 기록에 담당자가 적은 '고친 근거' → 3 뜻으로 찾기 → 4 Claude 키워드 → 5 낱말로 찾기
// how 에 왜 골랐는지 남겨요 (-Admin 근거 칸에 보여요)
const tag = (d, how) => Object.assign({}, d, { how });
async function retrieveAll(question, pre = {}) {
    const { groundIdx, pdfIdx, precIdx, ref, emb, kw } = loadData();
    const first = [];
    (pre.dict || []).forEach(x => ref.resolve(x.laws).docs.forEach(d => first.push(tag(d, '상황 사전 ' + x.no))));
    if (pre.hint) ref.resolve(pre.hint.laws).docs.forEach(d => first.push(tag(d, '고친 근거 ' + pre.hint.no)));
    const sem = ((await emb.search(question, { limit: 3 })) || []).map(r => tag(r.doc, '뜻 ' + r.score.toFixed(2)));
    const kwd = (await kw.search(question, { limit: 3 })).map(r => tag(r.doc, '키워드 ' + r.score.toFixed(2)));
    const lex = pdfIdx.search(question, { limit: 3, min: 0.12 }).map(r => tag(r.doc, '낱말 ' + r.score.toFixed(2)));
    const site = groundIdx.search(question, { limit: 4, min: 0.12 }).map(r => tag(r.doc, '낱말 ' + r.score.toFixed(2)));
    const grounds = mergeLaws(first.concat(sem, kwd, lex), site, 5);
    const precedents = choosePrecedents(precIdx.search(question, { limit: 6, min: 0.15 }).map(r => r.doc));
    return { grounds, precedents };
}

// 낱말로만 찾기 (시험용)
function retrieve(question) {
    const { groundIdx, pdfIdx, precIdx } = loadData();
    const fromPdf = pdfIdx.search(question, { limit: 3, min: 0.12 }).map(r => r.doc);
    const grounds = mergeLaws(fromPdf, groundIdx.search(question, { limit: 4, min: 0.12 }).map(r => r.doc), 5);
    const precedents = choosePrecedents(precIdx.search(question, { limit: 6, min: 0.15 }).map(r => r.doc));
    return { grounds, precedents };
}

// 법제처 MCP(로그인·키 없는 공개 서버)에서 질문에 맞는 조문·판례를 바로 받아 사이트 자료와 합쳐요.
// 법제처가 늦거나 안 되면 사이트 자료만 써요. LAW_MCP=off 면 끄고, fallback 이면 올린 PDF·사이트 법령에서 못 찾을 때만 불러요.
async function withLive(question, local, env = process.env, opts = {}) {
    const mode = lawMcpMode(env);
    if (mode === 'off' || (mode === 'fallback' && local.grounds.length)) return Object.assign({ live: false }, local);
    let live = { grounds: [], precedents: [] };
    try {
        live = await lawMcp.liveSources(question, Object.assign({ url: env.LAW_MCP_URL || undefined, budgetMs: 12000, log: m => console.error(m) }, opts));
    } catch (e) {
        console.error('law mcp', e.message);
        return Object.assign({ live: false }, local);
    }
    // 올린 PDF·사이트 법령을 먼저, 법제처는 그 뒤에 (같은 조문은 한 번만)
    const grounds = mergeLaws(local.grounds, live.grounds, 5);
    // 대법원 판례가 하나라도 있으면 대법원만, 없으면 하급심 참고
    const precedents = choosePrecedents(live.precedents.concat(local.precedents));
    return { grounds, precedents, live: live.grounds.length + live.precedents.length > 0 };
}

function buildMessages(question, grounds, precedents) {
    const src = [];
    grounds.forEach((g, i) => src.push(`[근거${i + 1}] ${g.title}\n${g.text}`));
    precedents.forEach((p, i) => src.push(p.level === 'lower'
        ? `[하급심참고${i + 1}] ${p.court} ${p.case_no}${p.decided ? ' (' + p.decided + ' 선고)' : ''} (하급심 판결, 참고용)\n${p.text}`
        : `[판례${i + 1}] 대법원 ${p.case_no}${p.decided ? ' (' + p.decided + ' 선고)' : ''}\n${p.text}`));
    const system = [
        '너는 한국 주택·상가 임대차 법률 정보를 쉽게 풀어 주는 도우미야.',
        '반드시 아래 [근거]와 [판례] 자료에 적힌 내용만 써. 자료에 없는 조문, 판례 번호, 숫자, 기간은 절대 지어내지 마.',
        '자료로 질문에 답할 수 없으면 다른 말 없이 "근거 없음"이라고만 써.',
        '근거끼리 내용이 부딪치면 가장 최근 대법원 판례([판례] 중 가장 최신)를 따르고 그렇게 했다고 밝혀.',
        '[하급심참고]는 고등법원·지방법원 판결이라 확정된 기준이 아니야. 참고 사례로만 쓰고, 쓸 때는 "하급심 판결로 참고 사례"라고 밝혀. 대법원 판례나 조문과 부딪치면 대법원 판례와 조문을 따라.',
        '문장마다 어떤 자료에서 나왔는지 [근거1], [판례1], [하급심참고1]처럼 붙여.',
        '쉬운 한국어로, 6문장 이내로, 결론을 먼저 써. 머리말·인사·면책 문구는 쓰지 마(사이트가 따로 붙여).'
    ].join('\n');
    const user = `자료:\n${src.join('\n\n')}\n\n질문: ${question}`;
    return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

// OpenAI 용: 사이트 법령 + 법제처에서 찾은 조문·판례를 질문과 함께 주고, 두 부분(참고한 조문 → AI 내용 안내)으로 짧게 답하게 해요
function buildOpenAIRequest(question, grounds, precedents, web, refer) {
    const src = [];
    grounds.forEach((g, i) => src.push(`[근거${i + 1}] ${g.title}\n${g.text}`));
    precedents.forEach((p, i) => src.push(p.level === 'lower'
        ? `[하급심참고${i + 1}] ${p.court} ${p.case_no}${p.decided ? ' (' + p.decided + ' 선고)' : ''} (하급심 판결, 참고용)\n${p.text}`
        : `[판례${i + 1}] 대법원 ${p.case_no}${p.decided ? ' (' + p.decided + ' 선고)' : ''}\n${p.text}`));
    const rules = [
        '너는 한국 주택·상가 임대차 법률 정보를 쉽게 풀어 주는 도우미야.',
        '아래 [근거]·[판례]는 사이트에 정리된 법령과 법제처에서 질문에 맞춰 찾은 조문·판례야. 이 자료를 바탕으로 답해. 자료에서 가져온 문장마다 [근거1], [판례1], [하급심참고1]처럼 붙여.',
        web ? '자료만으로 모자랄 때만 웹 검색으로 보충하고, 웹에서 가져온 문장에는 출처 링크를 달아.' : '자료에 없는 내용은 쓰지 말고, 자료로 확인되지 않는 부분은 찾지 못했다고 밝혀.',
        '판례 번호는 [판례]·[하급심참고] 자료에 있는 것만 써. 조문 번호·숫자·기간은 자료에 적힌 것만 쓰고 절대 지어내지 마.',
        '근거끼리 내용이 부딪치면 가장 최근 대법원 판례를 따르고 그렇게 했다고 밝혀. [하급심참고]는 확정된 기준이 아니니 "하급심 판결로 참고 사례"라고 밝혀.',
        landlordRules(question, grounds),
        '자료로 질문에 답할 근거를 찾지 못하면 다른 말 없이 "근거 없음"이라고만 써.',
        FORMAT_RULES
    ].filter(Boolean).join('\n');
    const ref = referText(refer);
    const input = `자료:\n${src.length ? src.join('\n\n') : '(관련 법령을 찾지 못했어요)'}${ref}\n\n질문: ${question}`;
    return { instructions: rules + (ref ? '\n' + REFER_RULE : ''), input };
}
// 담당자가 검토한 비슷한 질문의 대표 답을 참고 자료로 붙여요 (질문 묶음, lib/qlog.js)
const REFER_RULE = '[검토된 비슷한 질문]은 담당자가 확인한 답이야. 새 질문과 뜻이 같으면 그 답을 바탕으로, 다른 점만 고쳐서 위에 정한 두 부분 형식으로 답해. 그 답과 자료에 없는 내용은 덧붙이지 마.';
function referText(refer) {
    if (!refer || !String(refer.answer || '').trim()) return '';
    return `\n\n[검토된 비슷한 질문] (${refer.no})\n질문: ${refer.q}\n답: ${refer.answer}`;
}
const NOTICE_REFER = no => '담당자가 검토한 비슷한 질문(' + no + ')의 답을 참고해 다듬은 답이에요.';

// 시스템 지시를 못 받는 모델이 있어서, 그럴 땐 지시를 질문 앞에 붙여 한 번 더 보내요
const mergeSystem = messages => [{ role: 'user', content: messages.map(m => m.content).join('\n\n') }];
// 생각 과정(<think>…</think>)을 답에 섞어 보내는 모델이 있어서 지워요
const stripThinking = t => String(t || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();

async function callLLM(messages, cfg) {
    const once = async msgs => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 25000);
        try {
            const headers = { 'Authorization': 'Bearer ' + cfg.key, 'Content-Type': 'application/json' };
            if (cfg.provider === 'openrouter') headers['X-Title'] = 'agency-finder';
            const r = await fetch(cfg.base + '/chat/completions', {
                method: 'POST',
                signal: ctrl.signal,
                headers,
                body: JSON.stringify({ model: cfg.model, messages: msgs, temperature: 0.2, max_tokens: 1200 })
            });
            if (!r.ok) { const t = await r.text().catch(() => ''); const e = new Error(cfg.provider + ' ' + r.status + ' ' + t.slice(0, 300)); e.status = r.status; e.body = t; throw e; }
            const j = await r.json();
            return stripThinking(j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content);
        } finally { clearTimeout(timer); }
    };
    try { return await once(messages); }
    catch (e) {
        if (e.status === 400 && /system|instruction|developer/i.test(e.body || '')) return once(mergeSystem(messages));
        throw e;
    }
}

// 답에 자료에 없는 판례 번호가 섞였는지 확인
const CASE_RE = /\d{2,4}\s*(?:다카|다|나|가합|가단|가소|구합|구단|두|누|도|노|므|르|스|마|카|고합|고단|헌마|헌바|헌가)\s*\d{2,}/g;
function unknownCases(answer, precedents, grounds) {
    const known = new Set(precedents.map(p => p.case_no));
    (grounds || []).forEach(g => (`${g.title} ${g.text}`.match(CASE_RE) || []).forEach(c => known.add(c.replace(/\s/g, ''))));
    // 사건 종류 글자(다, 나, 가합, 두 …)가 붙은 번호만 판례 번호로 봐요. '2023년 12월' 같은 날짜는 해당 안 돼요
    const found = String(answer).match(CASE_RE) || [];
    return found.map(s => s.replace(/\s/g, '')).filter(c => !known.has(c));
}

const pub = d => ({ title: d.title, url: d.url || '', text: d.text, tab: d.tab || '', case_no: d.case_no || '', decided: d.decided || '', court: d.court || '', level: d.level || '', from: d.from || '', how: d.how || '' });

// OpenAI·Claude: 사이트 자료(조문·판례)를 먼저 주고 답해요 (OpenAI는 WEB_SEARCH=on 이면 웹 검색까지). 지시문·형식은 둘이 같아요
async function answerOpenAI(send, question, grounds, precedents, cfg, refer) {
    grounds = landlordOrder(question, grounds);
    const base = { grounds: grounds.map(pub), precedents: precedents.map(pub), web: [] };
    // 맞는 조문·판례가 하나도 없으면 AI를 부르지 않아요 (비용도 아끼고, 엉뚱한 답도 막아요). 검토된 비슷한 답이 있으면 그걸로 다듬어요
    if (!grounds.length && !precedents.length && !refer) {
        return send(200, Object.assign(base, { status: 'no_ground', answer: '근거 없음', notice: QC.NOT_FOUND }));
    }
    if (!cfg.key) return send(200, Object.assign(base, { status: 'no_key', answer: '', notice: '아직 AI 키가 설정되지 않아 해석은 빼고 찾은 근거만 보여 드려요.' }));
    let r;
    try {
        const req = buildOpenAIRequest(question, grounds, precedents, cfg.web, refer);
        // 남은 시간 안에서만 기다려요 (넘기면 사이트가 아무 답도 못 보내요)
        const timeoutMs = cfg.deadline ? Math.max(8000, cfg.deadline - Date.now()) : 40000;
        r = await (cfg.provider === 'anthropic' ? claude.askClaude : askOpenAI)(Object.assign(req, { cfg, timeoutMs }));
    } catch (e) {
        console.error(e.message);
        const busy = e.status === 429, label = claude.errLabel(e);
        const notice = e.code === 'refusal' ? 'AI가 이 질문에는 답하지 않았어요. 찾은 근거만 보여 드려요.' : busy ? 'AI 사용 한도에 닿았어요. 찾은 근거만 보여 드려요.' : `AI 답을 받지 못했어요(${label}). 찾은 근거만 보여 드려요.`;
        return send(200, Object.assign(base, { status: 'ai_error', answer: '', notice, error: Object.assign(claude.errInfo(e), { label }) }));
    }
    const answer = r.answer;
    const web = r.web.slice(0, 8);
    if (!answer || /^근거\s*없음/.test(answer)) {
        return send(200, Object.assign(base, { status: 'no_ground', answer: '근거 없음', notice: '사이트 법령과 법제처에서 찾은 자료' + (cfg.web ? ', 공공기관 누리집 검색' : '') + '으로는 이 질문에 답할 근거가 부족해요.' }));
    }
    const bad = unknownCases(answer, precedents, grounds);
    if (bad.length) {
        return send(200, Object.assign(base, { status: 'blocked', answer: '', notice: '해석에 자료에 없는 판례 번호가 섞여 있어서 보여 드리지 않아요. 아래 근거를 직접 확인해 주세요.' }));
    }
    const notice = web.length ? NOTICE_WEB : NOTICE_AI;
    const out = { status: 'ok', answer, parts: splitParts(answer), web, notice: refer ? NOTICE_REFER(refer.no) + ' ' + notice : notice };
    if (r.usage) out.ai = { model: r.model || cfg.model, ms: r.ms || 0, in: r.usage.input_tokens || 0, out: r.usage.output_tokens || 0 };
    if (refer) out.referred = { no: refer.no, score: refer.score };
    return send(200, Object.assign(base, out));
}

async function handler(req, res) {
    const T0 = Date.now();   // 사이트 함수는 60초 안에 끝나야 해요 (vercel.json maxDuration)
    let send = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST') return send(405, { status: 'error', message: 'POST로만 물어볼 수 있어요.' });

    // 다른 사이트에서 이 기능을 끌어다 쓰지 못하게, 같은 주소에서 온 요청만 받아요
    const origin = req.headers.origin || '';
    const host = req.headers['x-forwarded-host'] || req.headers.host || '';
    if (origin && host && origin.replace(/^https?:\/\//, '') !== host) return send(403, { status: 'error', message: '이 사이트에서만 쓸 수 있어요.' });

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
    const raw = String((body && body.question) || '').replace(/\s+/g, ' ').trim();
    if (raw.length < 4) return send(400, { status: 'error', message: '질문을 조금 더 자세히 적어 주세요.' });
    if (raw.length > MAX_LEN) return send(400, { status: 'error', message: `질문은 ${MAX_LEN}자까지 쓸 수 있어요.` });

    const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'unknown').split(',')[0].trim();
    const lim = limited(ip);
    if (lim) return send(429, { status: 'error', message: lim });

    // 전화번호·주민번호 같은 번호는 찾기·AI·기록 모두에서 가려요
    const question = qlog.mask(raw);
    // 질문 번호를 받고, 담당자가 검토한 아주 비슷한 질문이 있으면 그 답을 바로 보여 줘요
    const pre = await LOG.begin(question, SCREEN);
    const cfg = Object.assign({}, llmConfig(), { deadline: T0 + 55000 });
    // 검토된 답 중 비슷한 질문 후보를 AI가 검사해요 (lib/check.js). 같은 뜻이면 그 답을 그대로, 아니면 평소처럼 찾아 답해요
    if (!pre.reused) {
        const ck = CHECK.config();
        if (ck.provider !== 'off') {
            const cands = await LOG.candidates(question, SCREEN).catch(e => { console.error('cands', e.message); return []; });
            const r = cands.length ? await CHECK.judge(question, cands, ck) : null;
            if (r) {
                const c = r.pick ? cands[r.pick - 1] : null;
                const rec = await LOG.usePick(pre, c, { by: r.by, pick: c ? c.no : '', cands: cands.map(x => x.no), reason: r.reason });
                if (rec) { pre.reused = rec; pre.score = c.score; pre.aiChecked = true; }
                else pre.refer = null;   // 맞는 후보가 없다고 했으니 비슷하기만 한 답을 참고로 붙이지 않아요
            }
        }
    }
    // 비슷하지만 똑같지는 않은 묶음: AI 키가 없으면 검토된 대표 답을 그대로, 있으면 그 답을 참고로 다듬어요
    const smart = (cfg.provider === 'openai' || cfg.provider === 'anthropic') && cfg.key;
    if (!pre.reused && pre.refer && !smart) { pre.reused = pre.refer.rec; pre.score = pre.refer.score; }
    if (pre.reused) {
        const payload = LOG.reusePayload(pre.reused, splitParts);
        payload.log_no = pre.no;
        if (pre.aiChecked) { payload.checked = true; payload.notice += ' AI가 같은 질문인지 확인했어요.'; }
        await LOG.save(pre, { question, screen: SCREEN, payload, reusedFrom: pre.reused.no });
        return send(200, payload);
    }
    // 이 아래에서 보내는 답은 모두 기록해요 (기록이 안 돼도 답은 그대로 나가요)
    const sendRaw = send;
    send = async (code, obj) => {
        if (pre.id && code === 200) { obj.log_no = pre.no; await LOG.save(pre, { question, screen: SCREEN, payload: obj }); }
        return sendRaw(code, obj);
    };

    // 인사말·너무 짧은 질문은 법령을 찾지도, AI에 묻지도 않아요 (기록에는 근거 없음으로 남아요)
    if (!QC.meaningful(question)) return send(200, { status: 'no_ground', grounds: [], precedents: [], web: [], answer: '근거 없음', notice: QC.NOT_FOUND });

    let found;
    try { found = await retrieveAll(question, pre); } catch (e) { console.error(e); return send(500, { status: 'error', message: '법령 자료를 읽지 못했어요.' }); }
    found = await withLive(question, found);
    const { grounds, precedents } = found;
    if (cfg.provider === 'openai' || cfg.provider === 'anthropic') return answerOpenAI(send, question, grounds, precedents, cfg, pre.refer);
    if (!grounds.length && !precedents.length) {
        return send(200, { status: 'no_ground', grounds: [], precedents: [], web: [], answer: '근거 없음', notice: QC.NOT_FOUND });
    }

    if (!cfg.key || !cfg.base || !cfg.model) return send(200, { status: 'no_key', grounds: grounds.map(pub), precedents: precedents.map(pub), answer: '', notice: '아직 AI 키가 설정되지 않아 해석은 빼고 찾은 근거만 보여 드려요.' });

    let answer = '';
    try { answer = await callLLM(buildMessages(question, grounds, precedents), cfg); }
    catch (e) {
        console.error(e.message);
        const busy = e.status === 429;
        return send(200, { status: 'ai_error', grounds: grounds.map(pub), precedents: precedents.map(pub), answer: '', notice: busy ? 'AI 무료 사용량이 잠시 꽉 찼어요. 찾은 근거만 보여 드려요.' : 'AI 답을 받지 못했어요. 찾은 근거만 보여 드려요.' });
    }

    if (!answer || /^근거\s*없음/.test(answer)) {
        return send(200, { status: 'no_ground', grounds: grounds.map(pub), precedents: precedents.map(pub), answer: '근거 없음', notice: '찾은 자료로는 이 질문에 답할 근거가 부족해요.' });
    }
    const bad = unknownCases(answer, precedents, grounds);
    if (bad.length) {
        return send(200, { status: 'blocked', grounds: grounds.map(pub), precedents: precedents.map(pub), answer: '', notice: '해석에 자료에 없는 판례 번호가 섞여 있어서 보여 드리지 않아요. 아래 근거를 직접 확인해 주세요.' });
    }
    return send(200, { status: 'ok', grounds: grounds.map(pub), precedents: precedents.map(pub), answer, notice: NOTICE });
}

module.exports = handler;
module.exports._test = { LOG, SCREEN, retrieveAll, buildOpenAIRequest, answerOpenAI, WEB_DOMAINS, withLive, retrieve, buildMessages, unknownCases, limited, loadData, hits, CASE_DA, llmConfig, stripThinking, PROVIDERS };
