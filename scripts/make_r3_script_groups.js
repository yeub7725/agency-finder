// rebp-3 사이트의 상담 스크립트(assets/js/content.js SCRIPT_ROWS)를 -Admin 질문 묶음용 파일로 바꿔요.
// 실행: node scripts/make_r3_script_groups.js ../rebp-3/assets/js/content.js
// 결과: data/law/r3-script-groups.json (검토된 묶음으로 rebp-3 질문 DB에만 들어가요. rebp-4에는 안 넣어요)
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const file = process.argv[2];
if (!file) { console.error('content.js 경로를 적어 주세요'); process.exit(1); }
const s = fs.readFileSync(file, 'utf8');
const i = s.indexOf('var SCRIPT_ROWS = [');
const j = s.indexOf('\n  ];', i);
const rows = Function('return ' + s.slice(i + 'var SCRIPT_ROWS = '.length, j + 4))();
const CORP_OK = { '매도인도 자료를 제출해야 하나요?': 1 };
const TAB = { '공통': [], '매도인': ['매도인'], '매수인': ['매수인'], '중개사': ['중개사'], '법인(매수)': ['법인(매수)'], '법인(매도)': ['법인(매도)'] };

// 답·출처에 적힌 「거래신고법」 제N조를 사이트 PDF 조문 이름으로 바꿔요 (없는 법은 메모에만 남아요)
function lawsOf(text) {
    const out = [];
    const re = /「?(?:부동산\s*)?거래신고법」?\s*(?:시행령\s*)?제\s*(\d+)\s*조(?:\s*의\s*(\d+))?/g;
    let m;
    while ((m = re.exec(text))) {
        const isDecree = /시행령/.test(m[0]);
        const name = '부동산 거래신고 등에 관한 법률' + (isDecree ? ' 시행령' : '') + ' 제' + m[1] + '조' + (m[2] ? '의' + m[2] : '');
        if (!out.includes(name)) out.push(name);
    }
    return out;
}

const byQ = new Map();
rows.forEach(r => {
    const q = String(r.q).trim(), a = String(r.a).trim();
    let tabs = (TAB[r.tab] || [r.tab]).slice();
    if (r.tab === '매도인' && CORP_OK[q]) tabs.push('법인(매도)');
    const same = byQ.get(q);
    // 같은 질문·같은 답이 여러 탭에 있으면 묶음 하나로 (탭만 더해요)
    if (same && same.a === a && same.tabs.length && tabs.length) { tabs.forEach(t => { if (!same.tabs.includes(t)) same.tabs.push(t); }); if (r.src && !same.srcs.includes(r.src)) same.srcs.push(r.src); return; }
    const key = 's' + crypto.createHash('sha1').update(q + (same ? '|' + r.tab : '')).digest('hex').slice(0, 10);
    const it = { key, q, a, tabs, srcs: r.src ? [r.src] : [] };
    if (!same) byQ.set(q, it); else byQ.set(q + '|' + r.tab, it);
});
const out = Array.from(byQ.values()).map(x => ({
    key: x.key, q: x.q, a: x.a, tabs: x.tabs,
    laws: lawsOf(x.a + '\n' + x.srcs.join('\n')).join('\n'),
    memo: x.srcs.length ? '출처: ' + x.srcs.join(' / ') : ''
}));
const dest = path.join(__dirname, '..', 'data', 'law', 'r3-script-groups.json');
fs.writeFileSync(dest, JSON.stringify({ from: 'rebp-3 상담 스크립트', rows: rows.length, groups: out }, null, 1) + '\n');
console.log(rows.length + '줄 → 묶음 ' + out.length + '개', dest);
