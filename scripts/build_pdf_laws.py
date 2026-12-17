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
        if l and any(p.match(l) for p in NOISE):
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
            out[-1] += ' ' + l
        else:
            out.append(l)
    return '\n'.join(out).strip()[:MAX]


def law_name(lines, stem):
    for l in lines[:8]:
        m = LAWNAME.match(l)
        if m and '제' not in m.group(1)[:1]:
            return re.sub(r'\s+', ' ', m.group(1)).strip()
    return re.sub(r'[_\-]+', ' ', stem).strip()


def by_articles(lines, law, fname):
    items, cur = [], None
    for l in lines:
        if re.match(r'^부\s*칙', l):
            break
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
    return [it for it in items if it['text'] and not it['text'].startswith('삭제')]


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
        got = by_articles(lines, law, f)
        mode = '조문'
        if len(got) < 2:
            got, mode = by_pages(text, law, f), '쪽'
        print('%s → %s, %s %d개' % (f, law, mode, len(got)))
        files.append({'file': f, 'law': law, 'count': len(got), 'note': mode})
        items.extend(got)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8') as fp:
        json.dump({'built': datetime.date.today().isoformat(), 'files': files, 'items': items}, fp, ensure_ascii=False, indent=1)
    print('저장:', os.path.relpath(OUT, ROOT), '(%d개)' % len(items))


if __name__ == '__main__':
    main()
