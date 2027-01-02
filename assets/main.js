// Bayan — animations du site vitrine. Tout le texte est dans le HTML :
// sans ce script, la page reste entièrement lisible.
{
  const root = document.documentElement;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];

  // Apparitions au défilement
  const revealer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add('in');
      revealer.unobserve(e.target);
    }
  }, { rootMargin: '0px 0px -8% 0px', threshold: 0.12 });
  $$('[data-reveal]').forEach((el) => (still ? el.classList.add('in') : revealer.observe(el)));

  // Compteurs
  const fmt = new Intl.NumberFormat(root.lang === 'fr' ? 'fr-FR' : 'en-US');
  const counter = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      counter.unobserve(e.target);
      const end = +e.target.dataset.count;
      if (still) continue;
      const t0 = performance.now();
      const tick = (t) => {
        const k = Math.min(1, (t - t0) / 1600);
        e.target.textContent = fmt.format(Math.round(end * (1 - (1 - k) ** 3)));
        if (k < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }
  }, { threshold: 0.6 });
  $$('[data-count]').forEach((el) => counter.observe(el));

  // Fonctionnalités : le téléphone suit l'étape lue
  const steps = $$('.step');
  const shots = $$('#screens img');
  const stage = $('#stage');
  const rail = $('#rail');
  if (rail) rail.innerHTML = steps.map(() => '<i></i>').join('');
  const bars = rail ? $$('i', rail) : [];
  const show = (i) => {
    steps.forEach((s, j) => s.classList.toggle('on', j === i));
    shots.forEach((s, j) => s.classList.toggle('on', j === i));
    bars.forEach((s, j) => s.classList.toggle('on', j === i));
    if (stage) stage.dataset.premium = steps[i].dataset.premium || '0';
  };
  // L'étape active est celle dont le centre est le plus proche du centre de
  // l'écran : c'est le texte qui se trouve à côté du téléphone.
  let current = -1;
  const pickStep = () => {
    let best = 0, dist = Infinity;
    steps.forEach((s, i) => {
      const r = s.getBoundingClientRect();
      const d = Math.abs(r.top + r.height / 2 - innerHeight / 2);
      if (d < dist) { dist = d; best = i; }
    });
    if (best !== current) { current = best; show(best); }
  };

  // Effets liés à la position de défilement
  const nav = $('#nav');
  const hero = $('.hero');
  const fan = $('#fan');
  const tracks = $$('.track');
  const scholars = $('#savants');
  const progress = (el) => {
    const r = el.getBoundingClientRect();
    return Math.min(1, Math.max(0, (innerHeight - r.top) / (innerHeight + r.height)));
  };
  let queued = false;
  const frame = () => {
    queued = false;
    const y = scrollY;
    const max = root.scrollHeight - innerHeight;
    root.style.setProperty('--read', max > 0 ? (y / max).toFixed(4) : 0);
    if (steps.length) pickStep();
    if (nav) nav.classList.toggle('solid', y > (hero ? hero.offsetHeight - 80 : 40));
    if (still) return;
    if (hero && y < hero.offsetHeight * 1.2) hero.style.setProperty('--hy', (y * 0.35).toFixed(1));
    if (fan) {
      const p = progress(fan);
      fan.style.setProperty('--f', Math.min(1, Math.max(0, (p - 0.15) / 0.4)).toFixed(3));
    }
    if (scholars && tracks.length) {
      const p = progress(scholars);
      const span = Math.max(0, tracks[0].scrollWidth - innerWidth * 0.6);
      tracks.forEach((t) => t.style.setProperty('--s', (p * span).toFixed(1)));
    }
  };
  const onScroll = () => {
    if (!queued) {
      queued = true;
      requestAnimationFrame(frame);
    }
  };
  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('resize', onScroll);
  frame();

  // Sommaire de la page de confidentialité
  const links = $$('.toc a');
  if (links.length) {
    const tocWatcher = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        links.forEach((a) => a.classList.toggle('on', a.hash === '#' + e.target.id));
      }
    }, { rootMargin: '-20% 0px -70% 0px' });
    $$('article h2[id]').forEach((h) => tocWatcher.observe(h));
  }
}
