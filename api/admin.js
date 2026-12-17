// -Admin (질문 기록 관리 페이지 admin.html)의 서버 기능 (Vercel). rebp-4에만 있고, rebp-3·rebp-4 기록을 함께 다뤄요.
// 두 사이트가 같은 Upstash 저장소를 쓰고, 기록은 앞글자(r3, r4)로 나뉘어 있어요.
// 비밀번호는 rebp-4 프로젝트의 Vercel 환경변수 ADMIN_PASSWORD 에만 있어요 (8자 이상). 저장소 연결은 lib/qlog.js 위쪽 설명.
'use strict';
const crypto = require('crypto');
const qlog = require('../lib/qlog');
const LOGS = {
    r4: require('../lib/qlogSite'),
    r3: qlog.create({ prefix: 'r3', label: 'R3', site: 'rebp-3' })
};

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
        if (action === 'stats') return send(200, Object.assign({ ok: true }, await LOG.stats()));
        if (action === 'list') return send(200, { ok: true, rows: await LOG.list(body.offset, body.limit) });
        if (action === 'update') {
            if (!Array.isArray(body.rows)) return send(400, { ok: false, message: '고칠 줄이 없어요.' });
            if (body.rows.length > 500) return send(400, { ok: false, message: '한 번에 500줄까지 보낼 수 있어요.' });
            return send(200, Object.assign({ ok: true }, await LOG.update(body.rows)));
        }
        return send(400, { ok: false, message: '알 수 없는 요청이에요.' });
    } catch (e) {
        console.error('admin', e.message);
        return send(500, { ok: false, message: '기록 저장소에 연결하지 못했어요. 잠시 뒤에 다시 해 주세요.' });
    }
}
module.exports = handler;
