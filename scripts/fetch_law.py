# -*- coding: utf-8 -*-
"""
법제처 국가법령정보 Open API(open.law.go.kr)에서 조문과 대법원 판례를 받아
질문창(법령 질문 탭)이 쓰는 자료 파일 두 개를 만들어요.

  data/law/statutes.csv    (law,article,title,text,source)
  data/law/precedents.csv  (case_no,court,decided,topic,related_law,holding,source)  ※ 대법원 '다' 사건만

사용법 (윈도우): scripts\\fetch_law.bat 을 두 번 눌러 실행하고, OC 값을 물으면 입력해요.
OC 값은 파일에 저장하지 않아요. (환경변수 LAW_OC 가 있으면 그 값을 써요)
파이썬 기본 기능만 써서 따로 설치할 것은 파이썬뿐이에요.
"""
import csv, json, os, re, sys, time, getpass
import urllib.parse, urllib.request, urllib.error

BASE = "https://www.law.go.kr/DRF/"
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
OUT_DIR = os.path.join(ROOT, "data", "law")

# 받을 법령. 민법은 임대차 부분(제618조~제654조)만 받아요.
LAWS = [
    ("주택임대차보호법", None),
    ("주택임대차보호법 시행령", None),
    ("상가건물 임대차보호법", None),
    ("상가건물 임대차보호법 시행령", None),
    ("민법", (618, 654)),
]
# 판례를 찾을 낱말 (판례 본문에서 찾아요)
PREC_QUERIES = [
    "주택임대차보호법", "상가건물 임대차보호법", "계약갱신요구권", "묵시적 갱신",
    "임차보증금 반환", "최우선변제", "우선변제권 확정일자", "대항력 전입신고",
    "차임 증액", "월차임 전환", "권리금 회수기회", "임차권등기명령", "원상회복 임대차",
]
MAX_PER_QUERY = 200      # 낱말마다 최대 판례 수
MAX_TOTAL = 400          # 전체 최대 판례 수 (최신순)
TEXT_MAX = 1500          # 한 칸 최대 글자 수 (질문창이 1500자까지 써요)
CASE_DA = re.compile(r"^\d{2,4}다[가-힣]?\d+$")
PAUSE = 0.25             # 법제처 서버에 무리가 가지 않게 요청 사이 쉬는 시간(초)


class ApiError(Exception):
    pass


def call(service, params, oc):
    q = dict(params)
    q["OC"] = oc
    q["type"] = "JSON"
    url = BASE + service + "?" + urllib.parse.urlencode(q)
    req = urllib.request.Request(url, headers={"User-Agent": "agency-finder-law-fetch/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read().decode("utf-8", "replace")
    except urllib.error.URLError as e:
        raise ApiError("법제처 서버에 연결하지 못했어요: %s" % e)
    time.sleep(PAUSE)
    raw = raw.strip()
    if not raw.startswith("{") and not raw.startswith("["):
        if "검증" in raw or "IP" in raw or "도메인" in raw:
            raise ApiError(auth_help(raw))
        raise ApiError("법제처 답을 읽지 못했어요 (앞부분: %s)" % strip_tags(raw)[:150])
    data = json.loads(raw)
    msg = json.dumps(data, ensure_ascii=False)
    if "사용자 정보 검증" in msg or ("result" in data and "실패" in str(data.get("result"))):
        raise ApiError(auth_help(msg))
    return data


def auth_help(detail):
    return ("법제처가 이 컴퓨터의 요청을 막았어요. 보통 이 컴퓨터의 IP 주소가 등록되지 않아서예요.\n"
            "  1) open.law.go.kr 에 로그인 → 마이페이지 → 'IP 접속이력'에서 막힌 IP를 확인하고\n"
            "  2) 'API인증키관리'(또는 OPEN API 신청 내역)에서 그 IP를 서버 IP로 등록한 뒤 다시 실행해 주세요.\n"
            "  3) OC 값(아이디)이 맞는지도 확인해 주세요.\n"
            "  법제처 메시지: " + strip_tags(detail)[:200])


def strip_tags(s):
    s = re.sub(r"<br\s*/?>", "\n", str(s or ""), flags=re.I)
    s = re.sub(r"</?[a-zA-Z][^>]*>", "", s)                 # html 태그
    s = re.sub(r"<[^<>]*\d{4}\s*\.[^<>]*>", "", s)            # <개정 2020. 7. 31.> 같은 개정 표시
    s = s.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&").replace("&quot;", '"')
    return re.sub(r"[ \t]+", " ", s).strip()


def as_list(v):
    if v is None:
        return []
    return v if isinstance(v, list) else [v]


def find_list(data, key):
    """JSON 안 어디에 있든 key 이름의 목록을 찾아요."""
    if isinstance(data, dict):
        if key in data:
            return as_list(data[key])
        for v in data.values():
            got = find_list(v, key)
            if got:
                return got
    elif isinstance(data, list):
        for v in data:
            got = find_list(v, key)
            if got:
                return got
    return []


def find_dict(data, key):
    if isinstance(data, dict):
        if key in data and isinstance(data[key], dict):
            return data[key]
        for v in data.values():
            got = find_dict(v, key)
            if got:
                return got
    return {}


def flat_text(v):
    """항·호·목처럼 겹쳐진 글을 한 덩어리 글로 풀어요."""
    out = []
    def walk(x):
        if isinstance(x, str):
            t = strip_tags(x)
            if t:
                out.append(t)
        elif isinstance(x, list):
            for y in x:
                walk(y)
        elif isinstance(x, dict):
            for k in ("조문내용", "항내용", "호내용", "목내용"):
                if k in x:
                    walk(x[k])
            for k in ("항", "호", "목"):
                if k in x:
                    walk(x[k])
    walk(v)
    return "\n".join(out)


# ---------------- 법령 ----------------
def fetch_law(name, oc):
    res = call("lawSearch.do", {"target": "law", "query": name, "display": 50}, oc)
    items = find_list(res, "law")
    exact = [x for x in items if str(x.get("법령명한글", "")).replace(" ", "") == name.replace(" ", "")]
    if not exact:
        print("  ! '%s'을(를) 찾지 못했어요. 건너뛰어요." % name)
        return None, []
    pick = sorted(exact, key=lambda x: str(x.get("현행연혁코드", "")) != "현행")[0]
    mst = pick.get("법령일련번호") or pick.get("MST")
    body = call("lawService.do", {"target": "law", "MST": mst}, oc)
    info = find_dict(body, "기본정보")
    eff = str(info.get("시행일자") or pick.get("시행일자") or "")
    units = find_list(body, "조문단위")
    return eff, units


def article_label(u):
    no = str(u.get("조문번호", "")).strip()
    br = str(u.get("조문가지번호", "") or "").strip()
    if not no:
        return ""
    return "제%s조%s" % (no, ("의" + br) if br and br != "0" else "")


def law_rows(name, rng, eff, units):
    rows = []
    for u in units:
        if str(u.get("조문여부", "조문")) != "조문":   # 장·절 제목 줄은 빼요
            continue
        try:
            no = int(str(u.get("조문번호", "0")).strip() or 0)
        except ValueError:
            no = 0
        if rng and not (rng[0] <= no <= rng[1]):
            continue
        art = article_label(u)
        title = strip_tags(u.get("조문제목", ""))
        text = flat_text(u)
        if not text or re.fullmatch(r"제\d+조(의\d+)?\s*(\([^)]*\))?\s*삭제\.?", text.strip()):
            continue
        src = "https://www.law.go.kr/법령/" + urllib.parse.quote(name) + "/" + urllib.parse.quote(art)
        rows.append({"law": name, "article": art, "title": title,
                     "text": text[:TEXT_MAX], "source": src})
    return rows


# ---------------- 판례 ----------------
def search_prec(query, oc):
    found = []
    page = 1
    while len(found) < MAX_PER_QUERY:
        res = call("lawSearch.do", {"target": "prec", "query": query, "search": 2, "org": "400201",
                                    "sort": "ddes", "display": 100, "page": page}, oc)
        items = find_list(res, "prec")
        if not items:
            break
        found.extend(items)
        total = 0
        try:
            total = int(find_value(res, "totalCnt") or 0)
        except ValueError:
            total = 0
        if len(items) < 100 or (total and page * 100 >= total):
            break
        page += 1
    return found[:MAX_PER_QUERY]


def find_value(data, key):
    if isinstance(data, dict):
        if key in data and not isinstance(data[key], (dict, list)):
            return data[key]
        for v in data.values():
            got = find_value(v, key)
            if got is not None:
                return got
    elif isinstance(data, list):
        for v in data:
            got = find_value(v, key)
            if got is not None:
                return got
    return None


def norm_date(s):
    d = re.sub(r"\D", "", str(s or ""))
    return "%s-%s-%s" % (d[:4], d[4:6], d[6:8]) if len(d) >= 8 else str(s or "")


def prec_row(item, oc):
    case_no = re.sub(r"\s", "", str(item.get("사건번호", "")))
    court = str(item.get("법원명", ""))
    if "대법원" not in court or not CASE_DA.match(case_no.split(",")[0]):
        return None
    seq = item.get("판례일련번호")
    body = call("lawService.do", {"target": "prec", "ID": seq}, oc)
    b = find_dict(body, "PrecService") or body
    holding = strip_tags(b.get("판결요지") or "") or strip_tags(b.get("판시사항") or "")
    if not holding:
        return None
    return {
        "case_no": case_no.split(",")[0],
        "court": "대법원",
        "decided": norm_date(b.get("선고일자") or item.get("선고일자")),
        "topic": strip_tags(b.get("사건명") or item.get("사건명") or "")[:200],
        "related_law": strip_tags(b.get("참조조문") or "")[:500],
        "holding": holding[:TEXT_MAX],
        "source": "https://www.law.go.kr/LSW/precInfoP.do?precSeq=%s" % seq,
    }


# ---------------- 파일 ----------------
def read_csv(path):
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def write_csv(path, cols, rows):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        for r in rows:
            w.writerow({c: r.get(c, "") for c in cols})
    os.replace(tmp, path)


def main():
    print("법제처 국가법령정보 Open API로 질문창 자료를 만들어요.\n")
    oc = os.environ.get("LAW_OC", "").strip()
    if not oc:
        oc = getpass.getpass("OC 값(open.law.go.kr 에서 받은 값)을 입력하고 Enter (화면에 안 보여요): ").strip()
    if not oc:
        print("OC 값이 없어서 멈췄어요.")
        return 1
    os.makedirs(OUT_DIR, exist_ok=True)

    # 1) 조문
    s_cols = ["law", "article", "title", "text", "source"]
    s_path = os.path.join(OUT_DIR, "statutes.csv")
    names = [n for n, _ in LAWS]
    statutes = [r for r in read_csv(s_path) if r.get("law") not in names]   # 직접 넣은 다른 법은 그대로 둬요
    for name, rng in LAWS:
        print("· 조문 받는 중: %s" % name)
        eff, units = fetch_law(name, oc)
        rows = law_rows(name, rng, eff, units)
        print("  %d개 조문 (시행 %s)" % (len(rows), norm_date(eff) if eff else "?"))
        statutes.extend(rows)
    write_csv(s_path, s_cols, statutes)
    print("→ %s 저장 (%d줄)\n" % (os.path.relpath(s_path, ROOT), len(statutes)))

    # 2) 판례 (대법원 '다' 사건만, 최신순)
    p_cols = ["case_no", "court", "decided", "topic", "related_law", "holding", "source"]
    p_path = os.path.join(OUT_DIR, "precedents.csv")
    items = {}
    for q in PREC_QUERIES:
        print("· 판례 찾는 중: %s" % q)
        for it in search_prec(q, oc):
            no = re.sub(r"\s", "", str(it.get("사건번호", ""))).split(",")[0]
            if "대법원" in str(it.get("법원명", "")) and CASE_DA.match(no):
                items.setdefault(no, it)
    picked = sorted(items.values(), key=lambda x: re.sub(r"\D", "", str(x.get("선고일자", ""))), reverse=True)[:MAX_TOTAL]
    print("  대법원 '다' 사건 %d건 본문 받는 중..." % len(picked))
    got = {}
    for i, it in enumerate(picked, 1):
        row = prec_row(it, oc)
        if row:
            got[row["case_no"]] = row
        if i % 25 == 0:
            print("  %d / %d" % (i, len(picked)))
    old = [r for r in read_csv(p_path) if re.sub(r"\s", "", r.get("case_no", "")) not in got]   # 직접 넣은 판례는 그대로 둬요
    precs = sorted(list(got.values()) + old, key=lambda r: r.get("decided", ""), reverse=True)
    write_csv(p_path, p_cols, precs)
    print("→ %s 저장 (%d건)\n" % (os.path.relpath(p_path, ROOT), len(precs)))
    print("끝났어요. data\\law 폴더의 statutes.csv 와 precedents.csv 를 GitHub에 올려 주세요.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ApiError as e:
        print("\n멈췄어요: %s" % e)
        sys.exit(1)
    except KeyboardInterrupt:
        print("\n중간에 멈췄어요.")
        sys.exit(1)
