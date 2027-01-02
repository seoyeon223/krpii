'use strict';
const message = () => document.getElementById('message');
const show = (text) => {
  const p = document.createElement('p');
  p.className = 'notice bad';
  p.textContent = text;
  message()?.replaceChildren(p);
};
document.addEventListener('htmx:beforeRequest', () => message()?.replaceChildren());
document.addEventListener('htmx:sendError', () => show('서버에 연결할 수 없습니다'));
document.addEventListener('htmx:responseError', () => message()?.scrollIntoView({ block: 'nearest' }));
document.addEventListener('click', async (e) => {
  const button = e.target.closest('[data-copy]');
  if (!button) return;
  const source = document.getElementById(button.dataset.copy);
  try {
    await navigator.clipboard.writeText(source.textContent);
    button.textContent = '복사됨';
  } catch {
    // HTTPS도 localhost도 아니면 브라우저가 복사를 막는다. 직접 복사할 수 있게 선택해 둔다
    getSelection().selectAllChildren(source);
    button.textContent = '선택됨: 직접 복사하세요';
  }
});
