# rebp-4 (사업운영2부 분쟁조정지원팀 임대차 사이트)

주소: https://rebp-4.vercel.app

REBP 사업운영2부 분쟁조정지원팀 임대차 분쟁 안내 사이트예요.
주소를 넣으면 가까운 분쟁조정기관, 의사표시 기간, 최우선변제 금액, 전월세 전환 계산, 법령 질문(AI)을 보여 줘요.
Vercel에서 `main` 브랜치가 실제 사이트로 배포돼요.

## 폴더

| 위치 | 내용 |
|---|---|
| `index.html` | 화면 전체 (한 파일) |
| `api/ask.js` | 법령 질문창 서버 기능. 법제처 MCP에서 조문·대법원 판례를 받고 AI에 물어봐요 |
| `api/base-rate.js` | 한국은행 기준금리 (ECOS) |
| `api/reb-rate.js` | 지역별 전월세 전환율 (한국부동산원 R-ONE) |
| `lib/` | 질문창이 쓰는 검색(`lawSearch.js`), 올린 법령 PDF 읽기(`pdfLaws.js`), 법제처 MCP 연결(`lawMcp.js`) |
| `law-pdf/` | 질문창이 참고할 법령 PDF. 넣는 방법은 `law-pdf/README.md` |
| `scripts/build_pdf_laws.py` | `law-pdf`의 PDF에서 조문을 뽑아 `data/law/pdf_laws.json`을 만들어요 (PDF를 바꾸면 다시 돌려요) |
| `data/priority_repayment.csv` | 최우선변제 기준표 |
| `data/base_rate.json` | 기준금리 예비값 (ECOS 키가 없을 때) |
| `data/geo/` | 지도 경계 (시도·시군구·행정동) |
| `data/law/` | 질문창 근거 자료: `site_law.json`(사이트 법령 탭), `statutes.csv`(조문), `precedents.csv`(대법원 판례), `notes/`(직접 넣는 메모) |
| `docs/` | 화면 탭에 보이는 안내 PDF 3개 |
| `assets/` | 로고 이미지 |
| `scripts/build_site_law.js` | 사이트 법령 탭 내용을 `data/law/site_law.json`으로 다시 뽑는 도구 (필요할 때만) |
| `vercel.json` | 서버 기능 실행 시간 설정 |

## 판례 고르는 규칙

- 질문에 맞는 대법원 "다" 사건(예: 2023다12345)을 먼저 보여 줘요. 서로 다르면 최신 대법원 판례를 따라요.
- 맞는 대법원 판례가 없을 때만 고등법원·지방법원 민사 판결(가합·가단·가소·나)을 "하급심 참고"로 보여 줘요. 확정된 기준이 아니라 참고 사례예요.
- `data/law/precedents.csv`에 직접 넣을 때도 같아요. `court` 칸에 `대법원` 또는 `서울중앙지방법원`처럼 법원 이름을 적으면 그에 맞게 나뉘어요. 형사·행정 사건 등은 쓰지 않아요.

## Vercel 환경변수

키 값은 Vercel 설정에만 넣고, 이 저장소나 화면에는 절대 넣지 않아요.

| 이름 | 필요 | 내용 |
|---|---|---|
| `OPENAI_API_KEY` | 질문창(OpenAI) | OpenAI API 키. 사이트 법령 + 법제처에서 찾은 조문·판례를 질문과 함께 보내고, 1 현행 법령 → 2 예상되는 결과 → 3 AI 첨언 순서로 답해요 |
| `LLM_PROVIDER` | 선택 | `openai`, `google`, `openrouter`. 비우면 `OPENAI_API_KEY`가 있을 때 `openai`, 없으면 `google` |
| `OPENAI_MODEL` | 선택 | 기본 `gpt-6-luna`(가장 쌈). 답을 더 좋게 하려면 `gpt-6.1-terra` |
| `WEB_SEARCH` | 선택 | `on`이면 법령으로 모자랄 때 웹 검색도 해요 (기본은 안 함) |
| `WEB_SEARCH_DOMAINS` | 선택 | 웹 검색할 누리집(쉼표로 구분). 기본은 법제처·대법원·법률구조공단·부동산원·국토부 등 공공기관, `all`이면 제한 없음 |
| `LLM_API_KEY` | 질문창(Google) | Google AI Studio 키 |
| `LLM_MODEL`, `LLM_BASE_URL` | 선택 | 모델이나 서비스 주소를 바꿀 때만 |
| `REB_API_KEY` | 전환율 | 한국부동산원 R-ONE Open API 인증키 |
| `REB_STATBL_ID`, `REB_ITM_ID` | 선택 | 전환율 통계표를 직접 정할 때만 |
| `ECOS_API_KEY` | 선택 | 한국은행 ECOS 키 (없으면 `data/base_rate.json` 값) |
| `LAW_MCP` | 선택 | 비워 두면 늘 법제처도 찾아요. `fallback`이면 올린 PDF·사이트 법령에서 조문을 못 찾을 때만, `off`면 법제처를 쓰지 않아요 |

환경변수를 바꾼 뒤에는 다시 배포해야 반영돼요.

## 출처

지도 경계: 통계청 SGIS, vuski/admdongkor (CC BY 4.0). 법령·판례: 국가법령정보센터. 전환율: 한국부동산원 R-ONE. 기준금리: 한국은행 ECOS.
