import sys,json,re
sys.path.insert(0,'scripts')
from fetch_wiki_prefroads import fetch_many,page_titles,parse,PREFS
pref=PREFS[12]
lists=fetch_many(page_titles(pref)); title,text=next(lists[t] for t in page_titles(pref) if t in lists)
wiki=parse(pref,text)
have=set(json.load(open('gsi/prefroads/13.json'))['routes'])
miss={r:v for r,v in wiki.items() if f"13-{r}" not in have}
arts=fetch_many(sorted({v['title'] for v in miss.values() if 'title' in v}))
out={}
for r,v in sorted(miss.items(),key=lambda t:int(t[0])):
    a=arts.get(v.get('title',''))
    info=[]
    if a:
        for line in a[1].splitlines():
            if re.match(r"\s*\|\s*(起点|終点|総延長|実延長|陸上延長|主な経由|重複|起点座標|終点座標|座標)",line) or 'Coord' in line[:30]:
                info.append(line.strip()[:160])
    out[r]={'name':v['name'],'title':v.get('title'),'art':bool(a),'len':len(a[1]) if a else 0,'info':info[:12],'head':(a[1][:0] if a else '')}
json.dump(out,open('gsi/missing13.json','w'),ensure_ascii=False,indent=1)
print(len(out))
