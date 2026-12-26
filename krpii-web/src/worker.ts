import { detect, initEngine, type EngineAssets } from './engine';
import type { DetectItem } from './core/types';

type Request = { id: number; init: EngineAssets } | { id: number; items: DetectItem[] };

self.onmessage = async (e: MessageEvent<Request>) => {
  if (e.origin !== '') return; // 워커를 만든 페이지가 보낸 메시지는 origin이 비어 있다
  const msg = e.data;
  try {
    const result = 'init' in msg ? await initEngine(msg.init) : await detect(msg.items);
    self.postMessage({ id: msg.id, result });
  } catch (err) {
    self.postMessage({ id: msg.id, error: String(err) });
  }
};
