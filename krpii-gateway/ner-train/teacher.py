"""원래 모델의 예측을 저장한다 (이름·주소 밖의 판단을 유지하려고 학습 목표로 쓴다): python teacher.py 원본.onnx"""
import torch,sys
from model import *
path=sys.argv[1];D=torch.load('train.pt');n=Net(path).eval();o=sorted(range(len(D)),key=lambda i:len(D[i][0]));T=[None]*len(D)
with torch.inference_mode():
    for k in range(0,len(o),128):
        b=o[k:k+128];m=max(len(D[i][0]) for i in b);x=torch.full((len(b),m),1);a=torch.zeros(len(b),m)
        for j,i in enumerate(b):l=len(D[i][0]);x[j,:l]=torch.tensor(D[i][0]);a[j,:l]=1
        y=n(x,a).log_softmax(-1).half()
        for j,i in enumerate(b):T[i]=y[j,:len(D[i][0])].clone()
torch.save(T,'teacher.pt')
