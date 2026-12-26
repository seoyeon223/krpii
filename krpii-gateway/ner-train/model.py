"""newmean-ai/pii ONNX(q4/q4e)를 torch로 읽고, 4비트 양자화를 흉내 내며 학습한 뒤 같은 형식의 ONNX로 되돌린다.

임베딩은 고정한다. export한 파일은 onnxruntime과 newmean 내장 엔진에서 원본과 같은 방식으로 돈다.
"""
import onnx,numpy as np,torch,torch.nn as nn,torch.nn.functional as F
from onnx import numpy_helper as nh
class FQ(torch.autograd.Function):
    @staticmethod
    def forward(c,w): return deq(*quant(w),w.shape)
    @staticmethod
    def backward(c,g): return g
def quant(w):
    b=w.reshape(w.shape[0],-1,32);i=b.abs().argmax(-1,keepdim=True);s=b.gather(-1,i)/-8
    q=torch.where(s==0,torch.zeros_like(b),(b/torch.where(s==0,torch.ones_like(s),s)).round()).clamp(-8,7);return q,s
def deq(q,s,sh): return (q*s).reshape(sh)
class QL(nn.Module):
    def __init__(s,w,b): super().__init__();s.w=nn.Parameter(w);s.b=nn.Parameter(b) if b is not None else None
    def forward(s,x): return F.linear(x,FQ.apply(s.w),s.b)
class Net(nn.Module):
    def __init__(s,path):
        super().__init__();m=s.onnx=onnx.load(path);I=s.I={i.name:i for i in m.graph.initializer};A=lambda n:torch.tensor(nh.to_array(I[n]).astype('float32'));s.map={};s.ln={};L=nn.ModuleDict();N=nn.ModuleDict()
        nodes={n.name:n for n in m.graph.node};bias=lambda k:(k if k in I else None)
        for n in m.graph.node:
            if n.op_type=='MatMulNBits':
                k=n.name.removeprefix('/m/').removesuffix('/MatMul_Q4').removeprefix('roberta/').replace('/','.');at={a.name:a.i for a in n.attribute}
                raw=nh.to_array(I[n.input[1]]);q=np.stack([raw&15,raw>>4],-1).reshape(at['N'],-1,32).astype('float32')-8
                w=torch.tensor(q)*A(n.input[2]).reshape(at['N'],-1,1)
                bn=bias(('m.' if k=='classifier' else 'm.roberta.')+k+'.bias')
                key=k.replace('.','_');s.map[key]=(n.input[1],n.input[2],bn);L[key]=QL(w.reshape(at['N'],at['K']),A(bn) if bn else None)
            if n.op_type=='LayerNormalization':
                k=n.input[1].removeprefix('m.roberta.').removesuffix('.weight');ln=nn.LayerNorm(384,eps=1e-5);ln.weight.data=A(n.input[1]);ln.bias.data=A(n.input[2]);N[k.replace('.','_')]=ln;s.ln[k.replace('.','_')]=(n.input[1],n.input[2])
        s.L=L;s.N=N;s.nl=1+max(int(k.split('_')[2]) for k in L if k.startswith('encoder'))
        def emb(p):
            if p+'.weight_quantized' in I: return (A(p+'.weight_quantized')-A(p+'.weight_zero_point'))*A(p+'.weight_scale')
            q=A(p+'.weight_Q4');return (q.reshape(q.shape[0],-1,32)*A(p+'.weight_scales')[...,None]).reshape(q.shape)
        e='m.roberta.embeddings.';low=e+'word_embeddings.emb.weight_quantized' in I
        s.register_buffer('we',emb(e+'word_embeddings'+('.emb' if low else '')));s.register_buffer('pe',emb(e+'position_embeddings')+emb(e+'token_type_embeddings'));s.low=low
    def forward(s,ids,mask,drop=0.):
        D=lambda x:F.dropout(x,drop,s.training)
        x=F.embedding(ids,s.we)
        if s.low:x=s.L['embeddings_word_embeddings_proj'](x)
        x=D(s.N['embeddings_LayerNorm'](x+s.pe[2:2+ids.shape[1]]));B,T,_=x.shape;am=mask[:,None,None,:].bool()
        for i in range(s.nl):
            p=f'encoder_layer_{i}_';h=lambda k:s.L[p+'attention_self_'+k](x).view(B,T,H,384//H).transpose(1,2)
            a=F.scaled_dot_product_attention(h('query'),h('key'),h('value'),attn_mask=am).transpose(1,2).reshape(B,T,384)
            x=s.N[p+'attention_output_LayerNorm'](x+D(s.L[p+'attention_output_dense'](a)))
            x=s.N[p+'output_LayerNorm'](x+D(s.L[p+'output_dense'](F.gelu(s.L[p+'intermediate_dense'](x)))))
        return s.L['classifier'](x)
    def export(s,path):
        def put(n,a): I=s.I[n];t=nh.from_array(a,n);I.CopyFrom(t)
        with torch.no_grad():
            for k,(q,sc,b) in s.map.items():
                w=s.L[k].w;Q,S=quant(w);u=(Q+8).to(torch.uint8).numpy();u=(u[...,0::2]|(u[...,1::2]<<4)).astype('uint8')
                assert list(u.shape)==list(s.I[q].dims);sh=list(s.I[sc].dims);put(q,u);put(sc,S.numpy().reshape(sh).astype('float32'))
                if b:put(b,s.L[k].b.numpy().copy())
            for k,(a,b) in s.ln.items(): put(a,s.N[k].weight.numpy().copy());put(b,s.N[k].bias.numpy().copy())
        onnx.save(s.onnx,path)
H=12
