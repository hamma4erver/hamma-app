/* GSAP motion: drifting wallpaper, feature slides, entrances, message pop, button press.
   If GSAP can't load, or "reduce motion" is on, the app works the same without movement. */
(function () {
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const bg = document.createElement('div'); bg.id = 'hm-bg'; bg.setAttribute('aria-hidden', 'true'); bg.innerHTML = '<i></i><i></i><i></i>';
  document.body.prepend(bg);

  function slides(g) {
    const card = document.querySelector('.login-card'), first = card && card.querySelector('input');
    if (!first) return;
    let anchor = first; while (anchor.parentElement !== card) anchor = anchor.parentElement;
    const data = [['Public chat', 'One room where everyone meets.'], ['Private messages', 'Just you and a friend.'], ['Voice and AI', 'Send a voice note or ask the assistant.']];
    const box = document.createElement('div'); box.className = 'hm-slides';
    box.innerHTML = '<div class="hm-track">' + data.map(d => `<div class="hm-slide"><b>${d[0]}</b><span>${d[1]}</span></div>`).join('') + '</div><div class="hm-dots"><i class="on"></i><i></i><i></i></div>';
    card.insertBefore(box, anchor);
    const track = box.firstChild, dots = box.querySelectorAll('.hm-dots i');
    let n = 0, x = null;
    const go = (k) => { n = (k + 3) % 3; dots.forEach((d, i) => d.classList.toggle('on', i === n));
      if (g) g.to(track, { xPercent: -100 * n, duration: .8, ease: 'expo.out' }); else track.style.transform = `translateX(${-100 * n}%)`; };
    if (!calm) setInterval(() => { if (!document.hidden && box.offsetParent) go(n + 1); }, 3200);
    box.addEventListener('pointerdown', e => { x = e.clientX; });
    box.addEventListener('pointerup', e => { if (x !== null) go(n + (e.clientX - x > 30 ? -1 : 1)); x = null; });
  }

  function motion(g) {
    slides(g);
    if (!g || calm) return;
    g.utils.toArray('#hm-bg i').forEach((el, i) => g.to(el, { x: (i % 2 ? -1 : 1) * innerWidth * .18, y: (i === 2 ? -1 : 1) * innerHeight * .12, scale: 1.18, duration: 9 + i * 3, ease: 'sine.inOut', yoyo: true, repeat: -1 }));
    const enter = (sel, from) => { const els = g.utils.toArray(sel).filter(e => e.offsetParent || e.getClientRects().length); if (els.length) g.from(els, { autoAlpha: 0, duration: .9, ease: 'expo.out', stagger: .07, clearProps: 'all', ...from }); };
    enter('.login-card', { y: 60, scale: .94 }); enter('.login-card > *', { y: 22, delay: .15 }); enter('#welcome-overlay .wl-hero-in > *', { y: 34 });
    const screen = document.getElementById('chat-screen'), chat = document.getElementById('chat-box');
    let seen = false;
    if (screen) new MutationObserver(() => { const on = getComputedStyle(screen).display !== 'none';
      if (on && !seen) { enter('#chat-screen .chat-header', { y: -40 }); enter('#chat-box, .media-actions-row, .input-area', { y: 40, delay: .1 }); enter('#hm-side', { x: 60, delay: .2 }); }
      seen = on; }).observe(screen, { attributes: true, attributeFilter: ['style', 'class'] });
    // only live messages pop; a whole history load stays still
    if (chat) new MutationObserver(m => { const added = m.flatMap(r => [...r.addedNodes]).filter(e => e.classList && e.classList.contains('msg'));
      if (added.length && added.length < 4) g.from(added, { y: 22, scale: .9, autoAlpha: 0, duration: .5, ease: 'back.out(1.8)', clearProps: 'all' }); }).observe(chat, { childList: true });
    document.addEventListener('pointerdown', e => { const b = e.target.closest('button'); if (b) g.fromTo(b, { scale: .92 }, { scale: 1, duration: .6, ease: 'elastic.out(1,.45)', clearProps: 'transform' }); }, { passive: true });
  }

  const s = document.createElement('script');
  s.src = 'https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js';
  s.onload = () => motion(window.gsap); s.onerror = () => motion(null);
  document.head.appendChild(s);
})();
