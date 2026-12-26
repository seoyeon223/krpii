"""학습 데이터 만들기 (받는 파일과 실행 순서는 README.md). 작업 폴더에서 실행한다."""
import json,os,random,re,torch,sys
os.makedirs("e",exist_ok=True)
import pyarrow.parquet as pq
from tokenizers import Tokenizer
from pathlib import Path;sys.path.insert(0,str(Path(__file__).parents[2]/'benchmark/klue'));import prepare as P
R=lambda f:[json.loads(l) for l in open(f)]
t=pq.read_table('train.parquet');tags=json.loads(t.schema.metadata[b"huggingface"])["info"]["features"]["ner_tags"]["feature"]["names"]
val={''.join(r['tokens']) for r in pq.read_table('validation.parquet').to_pylist()}
rows=[]
for r in t.to_pylist():
    sp=[];pos=0;cur=None
    for ch,g in zip(r['tokens'],(tags[x] for x in r['ner_tags'])):
        if g[0]=='B':cur=[pos,pos+len(ch),g[2:]];sp.append(cur)
        elif g[0]=='I' and cur:cur[1]=pos+len(ch)
        else:cur=None
        pos+=len(ch)
    x=''.join(r['tokens'])
    if x not in val: rows.append({'text':x,'persons':[s[:2] for s in sp if s[2]=='PS']})
rng=random.Random(11);rng.shuffle(rows);dev,tr=rows[:1500],rows[1500:]
K=R('k_train.jsonl');names=sorted({s['value'] for x in K for s in x['spans'] if s['label']=='PERSON_NAME' and re.fullmatch('[가-힣]{2,4}',s['value'])});print('names',len(names),names[:10])
n3=[n for n in names if len(n)==3]
def swap(d,pick):
    out='';last=0;ps=[];m={}
    for a,b in sorted(d['persons']):
        o=d['text'][a:b];out+=d['text'][last:a]
        n=m.setdefault(o,pick()) if P.NAME.match(o) else o
        ps.append([len(out),len(out)+len(n)]);out+=n;last=b
    return {'text':out+d['text'][last:],'persons':ps}
# dev는 test와 같은 방식(임의 조합 이름)으로 치환
pr=lambda:rng.choice(P.SUR)+rng.choice(P.FIRST)+rng.choice(P.SECOND)
dn=[swap(d,pr) for d in dev if d['persons'] and all(P.NAME.match(d['text'][a:b]) for a,b in d['persons'])]
for n,x in(('klue_dev',dev),('klue_names_dev',dn)):
    open(f'e/{n}.jsonl','w').write(''.join(json.dumps({'id':i,**r},ensure_ascii=False)+'\n' for i,r in enumerate(x)));print(n,len(x),sum(len(r['persons']) for r in x))
S=[(d,'klue') for d in tr]
sw=[d for d in tr if any(P.NAME.match(d['text'][a:b]) for a,b in d['persons'])]
S+=[(swap(d,lambda:rng.choice(n3)),'klue') for _ in range(2) for d in sw];print('klue',len(tr),'swapped',len(sw))
NUM={'RRN','FOREIGNER_REG_NUM','PASSPORT_NUM','DRIVER_LICENSE_NUM','PHONE_NUM','EMAIL','ACCOUNT_NUM','CARD_NUM','BIZ_REG_NUM'}
STREET=re.compile(r'(?<=\d) (?=\d+동 \d+호|\d+동|\d+호|\d+층)')
def comma(x):
    # 합성 문장의 주소 일부를 '도로명 12, 101동 202호' 꼴로 바꾼다
    t=x['text'];sp=[dict(s) for s in x['spans']]
    for s in sorted([s for s in sp if s['label']=='ADDRESS'],key=lambda s:-s['start']):
        m=STREET.search(t,s['start'],s['end'])
        if m and rng.random()<.5:
            p=m.start();t=t[:p]+','+t[p:]
            for q in sp:
                if q['start']>p:q['start']+=1
                if q['end']>p:q['end']+=1
    return {**x,'text':t,'spans':sp}
DETAIL=re.compile(r'\d|[가-힣](?:로|길|동|읍|면|리)(?:\s|$)')
def conv(x):
    if x['meta'].get('layer') in('L2','L3'):x=comma(x)
    c=list(x['text'])
    if rng.random()<.85:
        for s in x['spans']:
            if s['label'] in NUM:c[s['start']:s['end']]='#'*(s['end']-s['start'])
    return {'text':''.join(c),'persons':[[s['start'],s['end']] for s in x['spans'] if s['label']=='PERSON_NAME'],'addresses':[[s['start'],s['end']] for s in x['spans'] if s['label']=='ADDRESS' and DETAIL.search(x['text'][s['start']:s['end']])],'vague':[[s['start'],s['end']] for s in x['spans'] if s['label']=='ADDRESS' and not DETAIL.search(x['text'][s['start']:s['end']])]}
test={x['text'] for x in R('k_test_kdpii.jsonl')}
L={}
for x in K:
    if x['text'] not in test:L.setdefault(x['meta']['layer'],[]).append(x)
for k,n in(('L1',99999),('L1b',99999),('L2',4000),('L3',7000),('L4',4640)):
    v=L[k];rng.shuffle(v);S+=[(conv(x),k) for x in v[:n]]
S+=[(conv(x),'L5') for x in R('l5_train.jsonl')]
tk=Tokenizer.from_file('large/tokenizer.json');out=[]
for d,src in S:
    e=tk.encode(d['text']);ids=e.ids[:256];lab=[0]*len(ids)
    for kind,B in(('persons',1),('addresses',9)):
        for a,b in d.get(kind,[]):
            f=1
            for i,(s,z) in enumerate(e.offsets[:len(ids)]):
                if s<b and z>a and z>s: 
                    if d['text'][s:z].isspace():continue
                    lab[i]=B if f else B+1;f=0
    for a,b in d.get('vague',[]):
        for i,(q,z) in enumerate(e.offsets[:len(ids)]):
            if q<b and z>a and lab[i]==0:lab[i]=-1
    out.append((ids,lab,src if src!='klue' or re.search(r'\d+(?:번지|동|호)|[로길] ?\d',d['text']) else 'klue_noaddr'))
torch.save(out,'train.pt');print(len(out),sum(len(x[0]) for x in out)/len(out))
