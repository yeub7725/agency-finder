// index.html의 기존 법령 탭(차임/보증금 증감 ~ 손해배상) 내용을 질문창 검색용 자료로 뽑아요.
// 실행: npm i jsdom 후  node scripts/build_site_law.js  → data/law/site_law.json
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '..');
const d = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8')).window.document;
const ids = ['charges/deposits increase/decrease', 'lease period', 'deposit return', 'crepair obligations', 'contract/ Analysis', 'termination of contract', 'compensation for damages'];
const tabName = {};
d.querySelectorAll('.category-box .category-btn, .law-chip').forEach(b => {
    const m = (b.getAttribute('onclick') || '').match(/'([^']+)'/);
    if (m && !tabName[m[1]]) tabName[m[1]] = b.textContent.trim();
});
const norm = s => s.replace(/\s+/g, ' ').trim();
const out = [];
for (const id of ids) {
    const p = d.getElementById(id);
    if (!p) continue;
    const tab = tabName[id] || id;
    p.querySelectorAll('.law-item').forEach(it => {
        const t = it.querySelector('.law-title');
        const a = t && t.querySelector('a');
        const title = norm(t ? t.textContent : tab);
        const text = norm((it.querySelector('.law-content') || it).textContent);
        const cm = title.match(/(대법원)\s*(\d{2,4}다\d+)/) || (a && decodeURIComponent(a.href || '').match(/(대법원)\s*(\d{2,4}다\d+)/));
        const lm = title.match(/^(주임법|상임법|민법)\s*(제\d+조(?:의\d+)?)/);
        const e = { id: 'site-' + (out.length + 1), tab, title, url: a ? decodeURI(a.getAttribute('href')) : '', text };
        if (cm) Object.assign(e, { kind: 'precedent', court: '대법원', case_no: cm[2] });
        else if (lm) Object.assign(e, { kind: 'law' });
        else Object.assign(e, { kind: 'note' });
        out.push(e);
    });
    const c = p.cloneNode(true);
    c.querySelectorAll('.law-item').forEach(x => x.remove());
    const rest = norm(c.textContent);
    if (rest && !/여기에 .* 내용이 출력됩니다/.test(rest)) out.push({ id: 'site-' + (out.length + 1), kind: 'note', tab, title: tab + ' 정리', url: '', text: rest });
}
// 다른 항목 글과 앞부분이 같은 항목(제목만 다른 중복)은 뺌. 예: '주임법 제6조의3' 제목 아래 제7조 글이 들어 있는 경우
const dup = e => out.some(o => o !== e && o.text.length > e.text.length && o.text.startsWith(e.text.slice(0, 60)));
const skipped = out.filter(dup);
skipped.forEach(e => console.log('중복이라 뺌:', e.tab, e.title));
const kept = out.filter(e => !dup(e));
fs.writeFileSync(path.join(root, 'data/law/site_law.json'), JSON.stringify(kept, null, 1) + '\n');
console.log(kept.map(e => `${e.kind}\t${e.tab}\t${e.title}\t${e.case_no || ''}`).join('\n'));
