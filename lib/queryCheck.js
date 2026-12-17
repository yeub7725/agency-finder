// 질문 다듬기 (사용자 요청 2026-12-17: "안녕하세요2"에 법인세법 조문이 붙던 문제)
// - 인사말·테스트 같은 말과 '하세요·해요·나요' 같은 말끝은 법령 찾기에 쓰지 않아요.
//   (법령 글에는 '하세요'가 거의 없어서, 한 번 나오면 그 조문이 높은 점수를 받았어요)
// - 그렇게 빼고 남은 뜻 있는 글자가 3자보다 적으면 법령을 찾지도, AI에 묻지도 않아요.
'use strict';
const GREET = /(안녕\s*하\s*세\s*요|안녕\s*하\s*십\s*니\s*까|안녕|반갑\s*습\s*니\s*다|반가워요|감사\s*합\s*니\s*다|감사해요|고맙\s*습\s*니\s*다|고마워요|수고\s*하\s*세\s*요|수고\s*많\s*으\s*십\s*니\s*다|실례\s*합\s*니\s*다|테스트|시험\s*삼아|hello|hi|hey|test)/gi;
const ENDING = /(하세요|하십니까|합니다|습니다|입니다|해요|해줘|해주세요|주세요|알려\s*줘|알려\s*주세요|인가요|일까요|할까요|나요|까요|에요|예요|네요|군요|지요|어요|아요|죠|요)(?=$|[\s?.!,~])/g;
function searchText(q) {
    return String(q || '')
        .replace(GREET, ' ')
        .replace(/[ㄱ-ㅎㅏ-ㅣ]+/g, ' ')
        .replace(ENDING, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
// 숫자·문장부호를 빼고 남은 한글·영문 글자 수
const contentLen = q => (searchText(q).match(/[가-힣a-zA-Z]/g) || []).length;
const meaningful = q => contentLen(q) >= 3;
const NOT_FOUND = '질문에 맞는 법령을 찾지 못했어요. 어떤 상황인지 조금 더 구체적으로 물어봐 주세요.';
module.exports = { searchText, meaningful, contentLen, NOT_FOUND };
// 법령 찾기에서 빼는 말끝 두 글자 (질문 말투일 뿐 뜻이 없어요)
const ENDING_GRAMS = ['세요', '하세', '해요', '어요', '아요', '나요', '까요', '니까', '습니', '니다', '합니', '에요', '예요', '네요', '지요', '주세', '드려', '드립', '립니', '줘요', '봐요', '데요', '할까', '을까', '은데', '는데'];
// 숫자가 섞인 두 글자('요2', '12')는 겹쳐도 '진짜로 맞았다'고 세지 않아요
const strongGram = g => !/\d/.test(g);
// 시행 전 안내 문구는 찾기에서 빼요 (이 문구의 '확인하세요'가 인사말과 겹쳤어요)
const indexText = t => String(t || '').replace(/※ 이 조문의 일부는[^\n]*\n?/g, ' ');
module.exports.ENDING_GRAMS = ENDING_GRAMS;
module.exports.strongGram = strongGram;
module.exports.indexText = indexText;
// 조각마다 질문의 어느 낱말에서 나왔는지 (낱말 순번)
function gramWords(text, stop) {
    const m = new Map();
    (String(text || '').toLowerCase().match(/[가-힣a-z0-9]+/g) || []).forEach((w, i) => {
        if (w.length >= 2 && !stop.has(w) && !m.has('w:' + w)) m.set('w:' + w, i);
        for (let k = 0; k + 1 < w.length; k++) { const b = w.slice(k, k + 2); if (!stop.has(b) && !m.has(b)) m.set(b, i); }
    });
    return m;
}
// 고를 만한가: 뜻 있는 조각이 2개 이상 맞고, 그 조각이 질문의 서로 다른 낱말 두 개 이상에서 왔거나
// 질문 전체의 절반 이상이 맞아야 해요. ('추천해' 한 낱말만 겹친 조문 같은 건 안 골라요)
function enough(matched, wm, cover) {
    const strong = matched.filter(strongGram);
    if (strong.length < 2) return false;
    const words = new Set(strong.map(g => wm.get(g)));
    return words.size >= 2 || cover >= 0.5;
}
module.exports.gramWords = gramWords;
module.exports.enough = enough;
