// 사람이 적은 조문 이름("주택임대차보호법 제3조의2, 제8조")을 사이트가 가진 조문으로 바꿔요.
// 상황 사전과 기록의 '고친 근거' 칸에서 써요. 한 줄에 법 하나, 조는 쉼표로 여럿 적을 수 있어요.
// 법 이름을 빼고 "제5조"만 적으면 바로 윗줄의 법으로 봐요. 주임법·상임법·부동산거래신고법 줄임말도 알아들어요.
'use strict';
const { lawKey } = require('./pdfLaws');

const ART = /제\s*(\d+)\s*조(?:\s*의\s*(\d+))?/g;
function parseRefs(text) {
    const out = [], seen = new Set();
    let lastLaw = '';
    String(text || '').split(/[\n;]+/).forEach(line => {
        line = line.replace(/^[\s·•\-*]+/, '').trim();
        if (!line) return;
        const first = line.search(/제\s*\d+\s*조/);
        if (first < 0) { out.push({ key: '', label: line, bad: true }); return; }
        const law = line.slice(0, first).replace(/[,\s]+$/, '').trim() || lastLaw;
        lastLaw = law;
        let m; ART.lastIndex = 0;
        // 괄호 안(조문 제목) 속 "제N조"는 빼요
        const body = line.slice(first).replace(/\([^)]*\)/g, ' ');
        while ((m = ART.exec(body))) {
            const art = '제' + m[1] + '조' + (m[2] ? '의' + m[2] : '');
            const label = (law ? law + ' ' : '') + art;
            const key = law ? lawKey(law + art) : '';
            if (seen.has(label)) continue;
            seen.add(label);
            out.push({ key, label, bad: !law });
        }
    });
    return out;
}

// docLists: 조문 목록 여러 개 (앞 목록이 먼저)
function resolver(...docLists) {
    const map = new Map();
    docLists.forEach(list => (list || []).forEach(d => {
        const k = lawKey(d.title);
        if (k && !map.has(k)) map.set(k, d);
    }));
    return {
        size: map.size,
        // 찾은 조문과 못 찾은 이름
        resolve(text) {
            const docs = [], unknown = [];
            parseRefs(text).forEach(r => {
                const d = r.key && map.get(r.key);
                if (d) { if (!docs.includes(d)) docs.push(d); } else unknown.push(r.label);
            });
            return { docs, unknown };
        }
    };
}

module.exports = { parseRefs, resolver };
