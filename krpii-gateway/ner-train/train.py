"""추가 학습: python train.py 원본.onnx 결과.onnx 3 2e-4  (중간에 멈추면 결과.onnx.ck에서 이어 간다)"""
import torch,random,time,math,sys
from model import *
path,out,ep,lr=sys.argv[1:3]+[float(x) for x in sys.argv[3:5]]
torch.manual_seed(0);rng=random.Random(0)
D=torch.load('train.pt');T=torch.load('teacher.pt');n=Net(path)
def target(i):
    ids,lab,src=D[i];q=T[i].float().exp();lab=torch.tensor(lab);q[:,0]+=q[:,1]+q[:,2];q[:,1:3]=0
    if src!='klue':
        z=lab!=-1;q[z,0]+=q[z,9]+q[z,10];q[z,9:11]=0
    g=lab>0;q[g]=F.one_hot(lab[g],27).float();return q
BS=32;steps=int(ep*len(D)/BS)
wd=[p for p in n.parameters() if p.dim()>1];nd=[p for p in n.parameters() if p.dim()<=1]
opt=torch.optim.AdamW([{'params':wd,'weight_decay':.01},{'params':nd,'weight_decay':0}],lr=lr)
sch=torch.optim.lr_scheduler.LambdaLR(opt,lambda s:min(1,(s+1)/200)*max(.02,.5*(1+math.cos(math.pi*s/steps))))
def batches():
    while 1:
        o=list(range(len(D)));rng.shuffle(o)
        B=[]
        for k in range(0,len(o),BS*50):
            c=sorted(o[k:k+BS*50],key=lambda i:len(D[i][0]));B+=[c[j:j+BS] for j in range(0,len(c),BS)]
        rng.shuffle(B);yield from B
import os
st=0;ck=out+'.ck'
if os.path.exists(ck):
    c=torch.load(ck);n.load_state_dict(c['n']);opt.load_state_dict(c['o']);sch.load_state_dict(c['s']);st=c['step']+1
n.train();t0=time.time();avg=0
for s,b in zip(range(steps),batches()):
    if s<st:continue
    m=max(len(D[i][0]) for i in b);x=torch.full((len(b),m),1);a=torch.zeros(len(b),m);y=torch.zeros(len(b),m,27)
    for j,i in enumerate(b):l=len(D[i][0]);x[j,:l]=torch.tensor(D[i][0]);a[j,:l]=1;y[j,:l]=target(i)
    lo=-(y*n(x,a,.1).log_softmax(-1)).sum()/a.sum();opt.zero_grad();lo.backward();torch.nn.utils.clip_grad_norm_(n.parameters(),1.);opt.step();sch.step();avg=.98*avg+.02*lo.item()
    if s%200==0:print(s,steps,round(avg,4),round(time.time()-t0),flush=True)
    if (s+1)%(steps//12)==0:n.export(out);torch.save({'n':n.state_dict(),'o':opt.state_dict(),'s':sch.state_dict(),'step':s},ck);print('saved',s,flush=True)
n.export(out);print('done',flush=True)
