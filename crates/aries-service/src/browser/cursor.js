// Aries agent cursor: a visible pointer that follows the agent's mouse events, and a ripple on each press.
// Drawn in the page (fixed, pointer-events: none), so it shows live and in any screencast.
(() => {
  if (window.__ariesCursor) return;
  window.__ariesCursor = true;
  const css = `#aries-cursor{position:fixed;left:0;top:0;width:24px;height:24px;margin:-2px 0 0 -3px;z-index:2147483647;pointer-events:none;opacity:0;transition:opacity .2s}
#aries-cursor svg{filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))}
.aries-ripple{position:fixed;width:36px;height:36px;margin:-18px 0 0 -18px;border-radius:50%;background:rgba(59,130,246,.30);border:2px solid rgba(59,130,246,.85);z-index:2147483646;pointer-events:none;animation:ariesRipple .55s ease-out forwards}
@keyframes ariesRipple{from{transform:scale(.3);opacity:1}to{transform:scale(1.7);opacity:0}}`;
  const boot = () => {
    if (!document.body || !document.head) return setTimeout(boot, 50);
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    // createElementNS, not innerHTML: pages with Trusted Types (Gmail) refuse innerHTML.
    const NS = 'http://www.w3.org/2000/svg';
    const cursor = document.createElement('div');
    cursor.id = 'aries-cursor';
    const svg = document.createElementNS(NS, 'svg');
    const path = document.createElementNS(NS, 'path');
    for (const [k, v] of [['width', 24], ['height', 24], ['viewBox', '0 0 24 24']]) svg.setAttribute(k, v);
    for (const [k, v] of [['d', 'M4 2l16 9.5-7 1.6-3.6 6.9z'], ['fill', '#111'], ['stroke', '#fff'], ['stroke-width', 1.6], ['stroke-linejoin', 'round']]) path.setAttribute(k, v);
    svg.appendChild(path);
    cursor.appendChild(svg);
    document.body.appendChild(cursor);
    addEventListener('mousemove', (e) => {
      cursor.style.opacity = '1';
      cursor.style.transform = `translate(${e.clientX}px,${e.clientY}px)`;
    }, true);
    addEventListener('mousedown', (e) => {
      const ripple = document.createElement('div');
      ripple.className = 'aries-ripple';
      ripple.style.left = e.clientX + 'px';
      ripple.style.top = e.clientY + 'px';
      document.body.appendChild(ripple);
      setTimeout(() => ripple.remove(), 600);
    }, true);
  };
  boot();
})();
