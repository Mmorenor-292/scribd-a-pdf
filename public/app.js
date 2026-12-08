(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);

  const form = $('#form');
  const input = $('#url');
  const submit = $('#submit');
  const paste = $('#paste');
  const hint = $('.hint');

  const panel = $('#panel');
  const cover = $('#cover');
  const coverPlaceholder = $('#coverPlaceholder');
  const docTitle = $('#docTitle');
  const docBadge = $('#docBadge');
  const docMeta = $('#docMeta');
  const progress = $('#progress');
  const barFill = $('#barFill');
  const status = $('#status');
  const pct = $('#pct');
  const thumbs = $('#thumbs');
  const warnings = $('#warnings');
  const result = $('#result');
  const download = $('#download');
  const again = $('#again');
  const errorBox = $('#errorBox');
  const errorText = $('#errorText');

  let jobId = null;
  let timer = null;
  let shownThumbs = 0;
  let coverLoadedFor = null;
  let lastPercent = 0;
  let finished = false;

  const DEFAULT_HINT = hint.innerHTML;

  function setLoading(on) {
    submit.disabled = on;
    submit.classList.toggle('is-loading', on);
  }

  function reset() {
    if (timer) clearTimeout(timer);
    timer = null;
    jobId = null;
    finished = false;
    shownThumbs = 0;
    coverLoadedFor = null;
    lastPercent = 0;
    thumbs.innerHTML = '';
    warnings.innerHTML = '';
    errorBox.classList.add('is-hidden');
    result.classList.add('is-hidden');
    cover.classList.add('is-hidden');
    cover.removeAttribute('src');
    coverPlaceholder.classList.remove('is-hidden');
    docBadge.classList.add('is-hidden');
    docTitle.textContent = 'Preparando documento…';
    docMeta.textContent = 'Conectando con Scribd…';
    status.textContent = 'Iniciando…';
    pct.textContent = '0%';
    barFill.style.width = '0%';
    progress.setAttribute('aria-valuenow', '0');
    panel.classList.add('is-hidden');
    setLoading(false);
    hint.innerHTML = DEFAULT_HINT;
  }

  function showError(message) {
    finished = true;
    if (timer) clearTimeout(timer);
    timer = null;
    errorText.textContent = message;
    errorBox.classList.remove('is-hidden');
    result.classList.add('is-hidden');
    status.textContent = 'Error';
    setLoading(false);
    panel.classList.remove('is-hidden');
  }

  function humanDuration(ms) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds} s`;
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    if (minutes < 60) return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    return `${hours} h ${minutes % 60} min`;
  }

  function percentFor(job) {
    if (job.status === 'done') return 100;
    if (job.status === 'error') return lastPercent;
    if (job.status === 'queued') return 2;
    const phase = job.phase || 'loading';
    if (phase === 'loading') return job.pages ? 7 : 4;
    if (phase === 'rendering') {
      const ratio = job.pages ? Math.min(1, (job.page || 0) / job.pages) : 0;
      return Math.max(9, Math.round(9 + ratio * 84));
    }
    if (phase === 'building') return 95;
    return 5;
  }

  function statusTextFor(job) {
    if (job.status === 'queued') {
      return job.position > 0 ? `En cola (posición ${job.position})…` : 'En cola…';
    }
    if (job.status === 'error') return 'No se pudo completar la descarga';
    if (job.status === 'done') {
      const size = job.fileSizeLabel ? ` · ${job.fileSizeLabel}` : '';
      return `¡Listo! ${job.pages} ${job.pages === 1 ? 'página' : 'páginas'}${size}`;
    }
    const phase = job.phase || 'loading';
    if (phase === 'loading') return 'Leyendo el documento de Scribd…';
    if (phase === 'building') return 'Uniendo las páginas en un PDF…';
    if (phase === 'rendering') {
      if (!job.pages) return 'Preparando las páginas…';
      let text = `Descargando página ${job.page || 1} de ${job.pages}…`;
      if (job.page > 2) {
        const elapsed = Date.now() - new Date(job.createdAt).getTime();
        const perPage = elapsed / job.page;
        const remaining = perPage * (job.pages - job.page);
        if (remaining > 3000) text += ` · quedan ~${humanDuration(remaining)}`;
      }
      return text;
    }
    return 'Trabajando…';
  }

  function updateCover(job) {
    if (!job.coverUrl) return;
    if (coverLoadedFor === job.id) return;
    coverLoadedFor = job.id;
    cover.onload = () => {
      cover.classList.remove('is-hidden');
      coverPlaceholder.classList.add('is-hidden');
    };
    cover.onerror = () => {
      cover.classList.add('is-hidden');
      coverPlaceholder.classList.remove('is-hidden');
      coverLoadedFor = null;
    };
    cover.src = `${job.coverUrl}?t=${Date.now()}`;
  }

  function updateThumbs(job) {
    const count = Math.min(job.thumbCount || 0, 6);
    for (let n = shownThumbs + 1; n <= count; n++) {
      const box = document.createElement('div');
      box.className = 'thumb';
      const img = document.createElement('img');
      img.alt = `Página ${n}`;
      img.loading = 'lazy';
      img.src = `/api/jobs/${encodeURIComponent(job.id)}/thumb/${n}`;
      img.addEventListener('error', () => box.remove());
      const label = document.createElement('span');
      label.textContent = String(n);
      box.append(img, label);
      thumbs.append(box);
    }
    shownThumbs = Math.max(shownThumbs, count);
  }

  function render(job) {
    if (job.status === 'error') {
      showError(job.error || 'Ocurrió un error inesperado.');
      return;
    }

    panel.classList.remove('is-hidden');
    errorBox.classList.add('is-hidden');

    if (job.title) {
      docTitle.textContent = job.title;
      document.title = `${job.title} — Scribd a PDF`;
    }
    if (job.pages) {
      docBadge.classList.remove('is-hidden');
      const bits = [`${job.pages} ${job.pages === 1 ? 'página' : 'páginas'}`];
      if (job.preview) bits.push('vista previa de Scribd');
      if (job.status === 'done' && job.fileSizeLabel) bits.push(job.fileSizeLabel);
      docMeta.textContent = bits.join(' · ');
    }

    const percent = percentFor(job);
    lastPercent = percent;
    barFill.style.width = `${percent}%`;
    pct.textContent = `${percent}%`;
    progress.setAttribute('aria-valuenow', String(percent));
    status.textContent = statusTextFor(job);

    warnings.innerHTML = '';
    for (const warning of job.warnings || []) {
      const li = document.createElement('li');
      li.textContent = warning;
      warnings.append(li);
    }

    updateCover(job);
    updateThumbs(job);

    if (job.status === 'done') {
      finished = true;
      if (timer) clearTimeout(timer);
      timer = null;
      setLoading(false);
      download.href = job.downloadUrl;
      download.setAttribute('download', job.fileName || 'documento.pdf');
      result.classList.remove('is-hidden');
      status.textContent = statusTextFor(job);
    }
  }

  async function startJob(rawUrl) {
    reset();
    panel.classList.remove('is-hidden');
    setLoading(true);
    docTitle.textContent = 'Preparando documento…';
    docMeta.textContent = 'Conectando con Scribd…';
    status.textContent = 'Enviando la petición…';
    barFill.style.width = '4%';
    pct.textContent = '4%';

    try {
      const response = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: rawUrl }),
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        showError(data.error || 'No se pudo iniciar la descarga.');
        return;
      }

      jobId = data.job.id;
      render(data.job);
      poll();
    } catch {
      showError('No hay conexión con el servidor. Comprueba que siga en marcha e inténtalo otra vez.');
    }
  }

  function poll() {
    if (!jobId || finished) return;
    const id = jobId;

    fetch(`/api/jobs/${encodeURIComponent(id)}`)
      .then((response) => {
        if (response.status === 404) {
          throw new Error('La descarga ya no existe. El servidor pudo reiniciarse.');
        }
        if (!response.ok) throw new Error('No se pudo consultar el estado de la descarga.');
        return response.json();
      })
      .then((data) => {
        if (jobId !== id) return;
        render(data.job);
      })
      .catch((error) => {
        if (jobId === id) showError(error.message);
      })
      .finally(() => {
        if (jobId === id && !finished) {
          timer = setTimeout(poll, 900);
        }
      });
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!value) {
      hint.textContent = 'Pega primero el enlace de un documento de Scribd.';
      hint.style.color = '#fda4af';
      input.focus();
      return;
    }
    hint.innerHTML = DEFAULT_HINT;
    hint.style.color = '';
    startJob(value);
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  paste.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        input.value = text.trim();
        input.focus();
      }
    } catch {
      input.focus();
      input.select();
      hint.textContent = 'Tu navegador no dio permiso de portapapeles. Pega con Ctrl+V (⌘+V en Mac).';
      hint.style.color = '#fcd34d';
    }
  });

  again.addEventListener('click', () => {
    reset();
    input.value = '';
    input.focus();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // Enlace compartido: /?url=https://www.scribd.com/document/...
  const params = new URLSearchParams(window.location.search);
  const shared = params.get('url');
  if (shared) {
    input.value = shared;
    startJob(shared);
  }
})();
