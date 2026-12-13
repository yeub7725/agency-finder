// 법제처 MCP 연결 점검용 (브라우저로 열면 결과가 보여요). 키나 개인정보는 다루지 않아요.
// 예) https://(사이트 주소)/api/law-check
'use strict';
const lawMcp = require('../lib/lawMcp');

module.exports = async function handler(req, res) {
    const out = { ok: false, url: process.env.LAW_MCP_URL || lawMcp.URL_DEFAULT };
    const t0 = Date.now();
    try {
        lawMcp.reset();
        const c = await lawMcp.getClient({ url: process.env.LAW_MCP_URL || undefined, timeoutMs: 10000 });
        out.server = c.serverInfo || null;
        out.tools = c.toolList.map(t => ({ name: t.name, args: Object.keys((t.inputSchema && t.inputSchema.properties) || {}), required: (t.inputSchema && t.inputSchema.required) || [] }));
        const q = '집주인이 계약이 끝났는데 보증금을 돌려주지 않아요';
        const live = await lawMcp.liveSources(q, { url: process.env.LAW_MCP_URL || undefined, budgetMs: 15000 });
        out.sample = {
            question: q,
            law: live.grounds.map(g => ({ title: g.title, url: g.url, text: g.text.slice(0, 500) })),
            precedents: live.precedents.map(p => ({ case_no: p.case_no, decided: p.decided, url: p.url, text: p.text.slice(0, 300) }))
        };
        out.ok = true;
    } catch (e) {
        out.error = String(e && e.message || e).slice(0, 300);
    }
    out.ms = Date.now() - t0;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=600');
    res.statusCode = 200;
    res.end(JSON.stringify(out, null, 2));
};
