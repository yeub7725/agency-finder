// 한국부동산원 R-ONE 연결 점검용 (브라우저로 열면 결과가 보여요).
// 예) https://(사이트 주소)/api/rone-check
// 인증키 값은 절대 보여 주지 않아요. 키가 있는지, 길이, R-ONE이 돌려준 코드·글, 받은 줄 수만 보여 줘요.
'use strict';
const reb = require('./reb-rate');

const REASON_KO = {
    no_key: 'REB_API_KEY 환경변수가 이 배포에 없어요. Vercel에서 이 환경(Preview/Production)에 넣고 다시 배포해 주세요.',
    list_failed: 'R-ONE 통계표 목록을 받지 못했어요. rone.code·message를 확인해 주세요.',
    key_not_accepted: '키를 보냈는데 R-ONE이 샘플(5줄)로만 답했어요. 키가 아직 승인 전이거나 값이 틀렸을 수 있어요.',
    no_table: '목록에서 전월세전환율 표를 찾지 못했어요. REB_STATBL_ID로 표 번호를 직접 넣을 수 있어요.',
    data_failed: '표 자료를 받지 못했어요. rone.code·message를 확인해 주세요.',
    no_data: '표 자료는 왔지만 전국·시도 값을 읽지 못했어요. data.items·regions를 확인해 주세요.',
    error: '점검 중 오류가 났어요.'
};

module.exports = async function handler(req, res) {
    const t0 = Date.now();
    const env = process.env;
    const key = String(env.REB_API_KEY || '').trim();
    const others = ['R_ONE_API_KEY', 'RONE_API_KEY', 'REB_KEY', 'RONE_KEY', 'R_ONE_KEY', 'REB_API']
        .filter(n => String(env[n] || '').trim());
    const out = {
        ok: false,
        vercel_env: env.VERCEL_ENV || '',
        key: { present: !!key, length: key.length, has_space_or_quote: /[\s"']/.test(String(env.REB_API_KEY || '')) },
        other_key_names_found: others,
        overrides: { REB_STATBL_ID: String(env.REB_STATBL_ID || '').trim() || null, REB_ITM_ID: String(env.REB_ITM_ID || '').trim() || null }
    };
    const trace = {};
    try {
        const r = await reb.getConversion(env, Date.now(), fetch, trace);
        out.ok = !!r.ok;
        out.result = r;
        if (!r.ok) out.reason_ko = REASON_KO[r.reason] || '';
    } catch (e) {
        out.result = { ok: false, reason: 'error' };
        out.reason_ko = REASON_KO.error;
        out.error = String(e && e.message || e).split(key || '\u0000').join('***').slice(0, 200);
    }
    if (trace.list) out.list = trace.list;
    if (trace.data) out.data = trace.data;
    out.ms = Date.now() - t0;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 200;
    res.end(JSON.stringify(out, null, 2));
};
