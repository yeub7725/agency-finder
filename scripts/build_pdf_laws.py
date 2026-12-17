#!/usr/bin/env python3
"""law-pdf 폴더의 법령 PDF에서 글을 뽑아 data/law/pdf_laws.json 으로 만들어요.

쓰는 법 (저장소 맨 위 폴더에서):  python3 scripts/build_pdf_laws.py
필요한 것: pdftotext (poppler-utils). Vercel 배포 때는 돌지 않으니, PDF를 바꾸면 이 스크립트를 다시 돌려 JSON을 함께 올려요.

- 법제처(국가법령정보센터)에서 받은 법령 PDF는 "제N조(제목)" 단위로 나눠요. 부칙은 빼요.
- 조문 모양이 아닌 PDF(해설서 등)는 쪽 단위로 나눠요.
- 그림으로 된(스캔한) PDF는 글자를 못 뽑아서 건너뛰고 알려 줘요.
"""
import json, os, re, subprocess, sys, datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'law-pdf')
OUT = os.path.join(ROOT, 'data', 'law', 'pdf_laws.json')
MAX = 3000

ART = re.compile(r'^제\s*(\d+)\s*조(?:\s*의\s*(\d+))?\s*\(([^)]{1,60})\)\s*(.*)$')
ART_DEL = re.compile(r'^제\s*(\d+)\s*조(?:\s*의\s*(\d+))?\s+삭제')
ITEM = re.compile(r'^([①-⑳]|\d{1,2}\.|[가-하]\.)')
NOISE = [re.compile(p) for p in (
    r'^법제처\s*\d*\s*국가법령정보센터$', r'^국가법령정보센터$', r'^법제처$', r'^-?\s*\d+\s*-?$', r'^\d+\s*/\s*\d+$')]
CHAPTER = re.compile(r'^제\s*\d+\s*(장|절|관|편)(의\d+)?\s')
NOTE_LINE = re.compile(r'^\[(본조신설|제목개정|전문개정|본조제목개정|종전|조번호|제\d+조에서 이동|본조\s*삭제|한시법)[^\]]*\]$')
EFFECT = re.compile(r'^\[시행일\s*:?\s*(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?\s*\]\s*(.*)$')
TODAY = datetime.date.today().strftime('%Y%m%d')
LAWNAME = re.compile(r'^(.{2,60}?(?:법|법률|령|규칙|규정|고시|훈령|예규))\s*(?:\(|\[|$)')


def pdf_text(path):
    r = subprocess.run(['pdftotext', '-enc', 'UTF-8', path, '-'], capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode('utf-8', 'replace').strip() or 'pdftotext 실패')
    return r.stdout.decode('utf-8', 'replace')


def clean_lines(text):
    out = []
    for l in text.replace('\r', '').split('\n'):
        l = l.replace('\f', '').strip()
        if l and (any(p.match(l) for p in NOISE) or CHAPTER.match(l) or NOTE_LINE.match(l)):
            continue
        out.append(l)
    return out


def join_body(lines):
    # PDF는 문장 중간에서 줄이 끊겨요. ①·1.·가. 로 시작하는 줄만 새 줄로 두고 나머지는 이어 붙여요.
    out = []
    for l in lines:
        if not l:
            continue
        if out and not ITEM.match(l):
            # 한글 낱말 가운데서 줄이 끊긴 경우가 많아서, 한글끼리 이어질 때는 띄우지 않아요
            glue = '' if re.match(r'[가-힣]', l) and re.search(r'[가-힣]$', out[-1]) else ' '
            out[-1] += glue + l
        else:
            out.append(l)
    t = '\n'.join(out)
    t = re.sub(r'\s*<(개정|신설|본조신설)[^<>]{0,400}>', '', t)
    return t.strip()[:MAX]


def file_law_name(stem):
    # 법령정보센터 파일 이름: 법령명(법률)(제12345호)(20260101)  /  [별표 1] 제목(...관련)(법령명)
    if stem.startswith('[별표'):
        m = re.match(r'^(\[별표[^\]]*\])\s*(.*?)\(([^()]+)\)$', stem)
        return (m.group(3) + ' ' + m.group(1) + ' ' + re.sub(r'\([^()]*\)$', '', m.group(2)).strip()) if m else stem
    m = re.match(r'^(.+?)\((?:법률|대통령령|총리령|[^()]*부령|대법원규칙|[^()]*규칙|[^()]*훈령|[^()]*고시)\)', stem)
    return m.group(1).strip() if m else ''


def law_name(lines, stem):
    n = file_law_name(stem)
    if n:
        return n
    for l in lines[:8]:
        m = LAWNAME.match(l)
        if m and '제' not in m.group(1)[:1]:
            return re.sub(r'\s+', ' ', m.group(1)).strip()
    return re.sub(r'[_\-]+', ' ', stem).strip()


def by_articles(lines, law, fname):
    items, cur, future = [], None, []
    for l in lines:
        if re.match(r'^부\s*칙\s*(<|\(|$)', l):
            break
        e = EFFECT.match(l)
        if e:
            d = '%s%02d%02d' % (e.group(1), int(e.group(2)), int(e.group(3)))
            if d <= TODAY or cur is None:
                continue   # 이미 시행된 부분의 시행일 표시는 빼요
            when = '%s. %d. %d.' % (e.group(1), int(e.group(2)), int(e.group(3)))
            if e.group(4).strip() == cur['article']:
                cur['drop'] = when   # 조문 전체가 아직 시행 전이면 빼요
            else:
                cur['future'] = when
                cur['body'].append('[시행일: %s] %s' % (when, e.group(4)))
            future.append((cur['article'], when, 'drop' if cur.get('drop') else 'part'))
            continue
        if ART_DEL.match(l):
            cur = None
            continue
        m = ART.match(l)
        if m:
            no = '제%s조' % m.group(1) + ('의%s' % m.group(2) if m.group(2) else '')
            cur = {'law': law, 'article': no, 'title': m.group(3).strip(), 'body': [m.group(4)] if m.group(4) else [], 'file': fname, 'kind': 'law'}
            items.append(cur)
        elif cur is not None:
            cur['body'].append(l)
    for it in items:
        it['text'] = join_body(it.pop('body'))
        if it.get('future'):
            it['text'] = '※ 이 조문의 일부는 %s부터 시행돼요(아직 시행 전). 아래 [시행일] 표시를 확인하세요.\n' % it['future'] + it['text']
    by_articles.future = future
    return [it for it in items if it['text'] and not it['text'].startswith('삭제') and not it.get('drop')]


def by_pages(text, law, fname):
    items = []
    for i, page in enumerate(text.split('\f')):
        body = join_body(clean_lines(page))
        if len(body) >= 40:
            items.append({'law': law, 'article': '', 'title': '%d쪽' % (i + 1), 'text': body, 'file': fname, 'kind': 'text'})
    return items


def main():
    if not os.path.isdir(SRC):
        sys.exit('law-pdf 폴더가 없어요.')
    files, items = [], []
    for f in sorted(os.listdir(SRC)):
        if not f.lower().endswith('.pdf'):
            continue
        path = os.path.join(SRC, f)
        stem = os.path.splitext(f)[0]
        try:
            text = pdf_text(path)
        except Exception as e:
            print('건너뜀 (읽기 실패):', f, e); files.append({'file': f, 'law': stem, 'count': 0, 'note': '읽기 실패'}); continue
        if len(re.sub(r'\s', '', text)) < 50:
            print('건너뜀 (글자가 없음, 스캔 PDF로 보여요):', f); files.append({'file': f, 'law': stem, 'count': 0, 'note': '글자 없음'}); continue
        lines = clean_lines(text)
        law = law_name([l for l in lines if l], stem)
        head = re.search(r'\[시행\s*(\d{4}\.\s*\d{1,2}\.\s*\d{1,2}\.)\]', text)
        got = by_articles(lines, law, f)
        fut = getattr(by_articles, 'future', [])
        mode = '조문'
        if len(got) < 2:
            got, mode = by_pages(text, law, f), '쪽'
        print('%s → %s, %s %d개' % (f, law, mode, len(got)))
        for art, when, how in fut:
            print('  시행 전 부분: %s %s (%s)' % (art, when, '조문 뺌' if how == 'drop' else '표시 붙임'))
        files.append({'file': f, 'law': law, 'effective': head.group(1) if head else '', 'count': len(got), 'note': mode,
                      'not_yet': [{'article': a, 'from': w, 'handled': h} for a, w, h in fut]})
        items.extend(got)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8') as fp:
        json.dump({'built': datetime.date.today().isoformat(), 'files': files, 'items': items}, fp, ensure_ascii=False, indent=1)
    print('저장:', os.path.relpath(OUT, ROOT), '(%d개)' % len(items))


if __name__ == '__main__':
    main()
