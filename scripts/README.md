# 법령·판례 자료 받기 (fetch_law)

법제처 국가법령정보 Open API(open.law.go.kr)에서 조문과 대법원 판례를 받아
`data/law/statutes.csv`, `data/law/precedents.csv`를 만들어요. 법령 질문 탭이 이 두 파일을 근거로 써요.

1. 파이썬 설치: python.org → Downloads → Windows 설치 파일. 설치 첫 화면에서 **Add python.exe to PATH**에 체크.
2. open.law.go.kr 마이페이지에서 이 컴퓨터의 IP가 등록돼 있어야 해요 (막히면 'IP 접속이력'에서 확인 후 등록).
3. `scripts\fetch_law.bat`을 두 번 눌러 실행 → OC 값을 입력(화면에 안 보임) → 몇 분 기다림.
4. 만들어진 `data\law\statutes.csv`, `data\law\precedents.csv`를 저장소에 올려요.

- OC 값은 어디에도 저장하지 않아요. 환경변수 `LAW_OC`가 있으면 그 값을 써요.
- 받는 법령: 주택임대차보호법·시행령, 상가건물 임대차보호법·시행령, 민법 제618~654조(임대차).
- 판례: 판례 본문에서 임대차 낱말로 찾은 **대법원 '다' 사건**만, 최신순 최대 400건.
- 파일에 직접 넣어 둔 다른 법 조문과 판례 줄은 지우지 않고 그대로 둬요.
