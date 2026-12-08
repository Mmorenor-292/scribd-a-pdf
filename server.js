'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const { execFile } = require('child_process');

const {
  downloadDocument,
  parseScribdUrl,
  compactNumber,
  closeBrowser,
  DownloadError,
} = require('./lib/scribd');

const PORT = Number(process.env.PORT || 4120);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const DOWNLOADS = path.join(ROOT, 'downloads');
const WORK = path.join(ROOT, 'tmp');
const JOB_TTL_MS = 3 * 60 * 60 * 1000;
const MAX_QUEUE = 40;
const MAX_JOBS = 300;

fs.mkdirSync(DOWNLOADS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

/** @type {Map<string, any>} */
const jobs = new Map();
/** @type {string[]} */
const queue = [];
let running = 0;

function schedule() {
  if (running > 0 || queue.length === 0) return;
  const id = queue.shift();
  const job = jobs.get(id);
  if (!job || job.status !== 'queued') {
    schedule();
    return;
  }
  running += 1;
  runJob(job).finally(() => {
    running -= 1;
    schedule();
  });
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    phase: job.phase,
    title: job.title,
    pages: job.pages,
    page: job.page,
    totalPages: job.totalPages,
    preview: job.preview,
    warnings: job.warnings || [],
    error: job.error || null,
    fileName: job.fileName || null,
    fileSize: job.fileSize || 0,
    fileSizeLabel: job.fileSize ? compactNumber(job.fileSize) : null,
    position: job.status === 'queued' ? queue.indexOf(job.id) + 1 : 0,
    downloadUrl: job.status === 'done' ? `/api/jobs/${job.id}/file` : null,
    coverUrl: job.title ? `/api/jobs/${job.id}/cover` : null,
    thumbCount: job.status === 'done' ? Math.min(job.pages || 0, 6) : Math.min(job.page || 0, 6),
    createdAt: job.createdAt,
    finishedAt: job.finishedAt || null,
  };
}

async function runJob(job) {
  job.status = 'working';
  job.phase = 'loading';
  job.updatedAt = Date.now();

  const outDir = path.join(WORK, job.id);

  try {
    const result = await downloadDocument({
      input: job.url,
      outDir,
      onMeta: (meta) => {
        job.title = meta.title;
        job.docId = meta.id;
        job.pages = meta.pages;
        job.totalPages = meta.totalPages;
        job.preview = meta.preview;
        job.warnings = meta.warnings || [];
        job.updatedAt = Date.now();
      },
      onPage: (page, total) => {
        job.page = page;
        job.pages = total;
        job.updatedAt = Date.now();
      },
      onStatus: (phase) => {
        job.phase = phase;
        job.updatedAt = Date.now();
      },
    });

    // Pasamos el PDF a downloads/ para que sobreviva a la limpieza del tmp.
    const pdfName = `${job.id}.pdf`;
    const pdfPath = path.join(DOWNLOADS, pdfName);
    // En este contenedor copyFile puede fallar con EPERM; leer/escribir es seguro.
    await fsp.writeFile(pdfPath, await fsp.readFile(result.pdfPath));

    job.status = 'done';
    job.phase = 'done';
    job.pdfPath = pdfPath;
    job.fileName = result.fileName;
    job.fileSize = result.fileSize;
    job.title = result.title;
    job.pages = result.pages;
    job.page = result.pages;
    job.preview = result.preview;
    job.warnings = result.warnings || [];
    job.finishedAt = Date.now();
    job.updatedAt = Date.now();
  } catch (error) {
    job.status = 'error';
    job.phase = 'error';
    job.error =
      error instanceof DownloadError
        ? error.message
        : 'Ocurrió un error inesperado al generar el PDF. Inténtalo de nuevo.';
    job.finishedAt = Date.now();
    job.updatedAt = Date.now();
    if (!(error instanceof DownloadError)) console.error('[job %s]', job.id, error);
  }
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

app.post('/api/jobs', (req, res) => {
  const input = req.body && req.body.url;
  let parsed;
  try {
    parsed = parseScribdUrl(input);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  if (parsed.type === 'book') {
    return res.status(400).json({
      error:
        'Ese enlace es un libro de Everand (/book/…). Sin suscripción solo muestra una vista previa, así que no se puede generar el libro completo. Pega el enlace de un documento de Scribd (/document/…).',
    });
  }

  if (queue.length >= MAX_QUEUE) {
    return res.status(429).json({ error: 'Hay demasiadas descargas en cola. Espera un momento.' });
  }

  // Reutilizamos un trabajo reciente del mismo documento si ya está hecho.
  for (const existing of jobs.values()) {
    if (
      existing.docId === parsed.id &&
      existing.status === 'done' &&
      Date.now() - existing.finishedAt < 30 * 60 * 1000
    ) {
      return res.json({ job: publicJob(existing), reused: true });
    }
  }

  const id = crypto.randomBytes(8).toString('hex');
  const job = {
    id,
    url: parsed.url,
    docId: parsed.id,
    status: 'queued',
    phase: 'queued',
    title: null,
    pages: null,
    page: 0,
    preview: false,
    warnings: [],
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  jobs.set(id, job);
  queue.push(id);

  if (jobs.size > MAX_JOBS) {
    for (const [oldId, oldJob] of jobs) {
      if (jobs.size <= MAX_JOBS) break;
      if (oldJob.status === 'done' || oldJob.status === 'error') {
        jobs.delete(oldId);
        cleanupJobDir(oldId);
      }
    }
  }

  schedule();
  res.status(202).json({ job: publicJob(job) });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'La descarga ya no existe o el servidor se reinició.' });
  res.json({ job: publicJob(job) });
});

app.get('/api/jobs/:id/cover', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();
  const cover = path.join(WORK, job.id, 'cover.jpg');
  const first = path.join(WORK, job.id, '1.jpg');
  const file = fs.existsSync(cover) ? cover : fs.existsSync(first) ? first : null;
  if (!file) return res.status(404).end();
  res.set('Cache-Control', 'no-store');
  res.sendFile(file);
});

app.get('/api/jobs/:id/thumb/:n', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();
  const n = Number(req.params.n);
  if (!Number.isInteger(n) || n < 1 || n > 6) return res.status(404).end();
  const src = path.join(WORK, job.id, `${n}.jpg`);
  if (!fs.existsSync(src)) return res.status(404).end();
  const thumb = path.join(WORK, job.id, `thumb-${n}.jpg`);
  if (!fs.existsSync(thumb)) {
    const ok = await new Promise((resolve) => {
      execFile('convert', [src, '-resize', '280x', '-quality', '78', thumb], (error) =>
        resolve(!error),
      );
    });
    if (!ok) return res.sendFile(src);
  }
  res.set('Cache-Control', 'public, max-age=600');
  res.sendFile(thumb);
});

app.get('/api/jobs/:id/file', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done' || !job.pdfPath || !fs.existsSync(job.pdfPath)) {
    return res.status(404).json({ error: 'El PDF todavía no está listo o ya caducó.' });
  }
  res.download(job.pdfPath, job.fileName || `${job.id}.pdf`);
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, jobs: jobs.size, queue: queue.length, running });
});

app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'No encontrado' });
  res.sendFile(path.join(ROOT, 'public', 'index.html'));
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ error: 'Error interno del servidor.' });
});

/* ------------------------------------------------------------------ */
/* Limpieza                                                            */
/* ------------------------------------------------------------------ */

function cleanupJobDir(id) {
  fsp.rm(path.join(WORK, id), { recursive: true, force: true }).catch(() => {});
}

function cleanupOld() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    const age = now - (job.finishedAt || job.createdAt);
    if (age > JOB_TTL_MS && (job.status === 'done' || job.status === 'error')) {
      jobs.delete(id);
      cleanupJobDir(id);
      fsp.rm(path.join(DOWNLOADS, `${id}.pdf`), { force: true }).catch(() => {});
    }
  }
}
setInterval(cleanupOld, 10 * 60 * 1000).unref();

const server = app.listen(PORT, HOST, () => {
  console.log(`Scribd Downloader listo en http://${HOST}:${PORT}`);
});

async function shutdown() {
  console.log('\nCerrando…');
  server.close();
  await closeBrowser();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
