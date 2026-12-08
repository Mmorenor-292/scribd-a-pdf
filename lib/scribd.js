'use strict';

/**
 * Núcleo del descargador de Scribd.
 *
 * Scribd sirve cada documento dentro de un visor "embed" en
 * https://www.scribd.com/embeds/<id>/content
 * Ese HTML trae, para cada página, su contenido (texto posicionado o imágenes)
 * y el número total de páginas. Con un navegador headless reconstruimos cada
 * página en HTML y la imprimimos a PDF (texto seleccionable + imágenes); luego
 * unimos todas las páginas en un único PDF. Si una página no se puede
 * reconstruir, se captura como imagen de respaldo.
 *
 * Cloudflare deja pasar las peticiones cuyo User-Agent es de una herramienta
 * (curl / python-requests), así que usamos ese UA tanto para el HTML como para
 * el navegador.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { chromium } = require('playwright');
const { PDFDocument: PDFLibDocument } = require('pdf-lib');

const USER_AGENT = 'python-requests/2.31';
const DEVICE_SCALE = 2; // 2x para que el PDF tenga buena resolución
// 0 = sin límite. Por defecto descargamos el documento entero.
const MAX_PAGES = Number(process.env.MAX_PAGES || 0);
const VIEWPORT = { width: 1400, height: 1000 };

class DownloadError extends Error {
  constructor(message, code = 'download_failed') {
    super(message);
    this.name = 'DownloadError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

// Chromium del contenedor necesita varias librerías que están en vendor/.
function ensureChromiumLibs() {
  const root = path.join(__dirname, '..');
  const dirs = [
    path.join(root, 'vendor', 'libs', 'usr', 'lib', 'x86_64-linux-gnu'),
    path.join(root, 'vendor', 'libs', 'lib', 'x86_64-linux-gnu'),
  ].filter((d) => fs.existsSync(d));
  if (!dirs.length) return;
  const current = process.env.LD_LIBRARY_PATH || '';
  process.env.LD_LIBRARY_PATH = [...dirs, current].filter(Boolean).join(':');
}
ensureChromiumLibs();

function parseScribdUrl(raw) {
  let input = String(raw || '').trim();
  if (!input) throw new DownloadError('Pega el enlace de un documento de Scribd.', 'bad_url');

  if (/^\d{5,}$/.test(input)) {
    return { id: input, url: `https://www.scribd.com/document/${input}` };
  }

  if (!/^https?:\/\//i.test(input)) {
    if (/(^|\.)scribd\.com/i.test(input)) input = 'https://' + input;
    else throw new DownloadError('Ese enlace no parece ser de Scribd.', 'bad_url');
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new DownloadError('El enlace no es válido.', 'bad_url');
  }

  if (!/(^|\.)(scribd|everand)\.com$/i.test(parsed.hostname)) {
    throw new DownloadError('Solo se admiten enlaces de scribd.com.', 'bad_url');
  }

  const match = parsed.pathname.match(
    /\/(document|doc|read|embeds|presentation|slideshow|book|audiobook)\/(\d+)/i,
  );
  if (!match) {
    throw new DownloadError(
      'No encuentro el ID del documento. El enlace debe ser del tipo https://www.scribd.com/document/123456789/titulo',
      'bad_url',
    );
  }

  const type = /book|audiobook/i.test(match[1]) ? 'book' : 'document';
  return { id: match[2], type, url: parsed.href };
}

function slugify(text) {
  return String(text || 'documento')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 80)
    .replace(/^-|-$/g, '') || 'documento';
}

function compactNumber(bytes) {
  if (!Number.isFinite(bytes)) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/* ------------------------------------------------------------------ */
/* Navegador                                                           */
/* ------------------------------------------------------------------ */

let browserPromise = null;

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium
      .launch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--font-render-hinting=none',
        ],
      })
      .then((browser) => {
        browser.on('disconnected', () => {
          browserPromise = null;
        });
        return browser;
      });
  }
  return browserPromise;
}

async function closeBrowser() {
  if (!browserPromise) return;
  const browser = await browserPromise.catch(() => null);
  browserPromise = null;
  if (browser) await browser.close().catch(() => {});
}

async function openReaderPage(browser) {
  const context = await browser.newContext({
    userAgent: USER_AGENT,
    viewport: VIEWPORT,
    deviceScaleFactor: DEVICE_SCALE,
    locale: 'es-ES',
    javaScriptEnabled: true,
  });
  const page = await context.newPage();
  // La página de Scribd intenta abrir popups/anuncios; los ignoramos.
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  return { context, page };
}

async function loadEmbed(page, id) {
  const embedUrl = `https://www.scribd.com/embeds/${id}/content?start_page=1&view_mode=scroll`;
  const response = await page.goto(embedUrl, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
    referer: 'https://www.scribd.com/',
  });

  if (response && response.status() >= 400) {
    throw new DownloadError(
      `Scribd respondió con un error ${response.status()}. Inténtalo de nuevo en unos segundos.`,
      'http_error',
    );
  }

  const challenge = await page.evaluate(() => {
    const t = (document.title || '').toLowerCase();
    return t.includes('client challenge') || t.includes('just a moment') || t.includes('attention required');
  });
  if (challenge) throw new DownloadError('Scribd pidió una verificación. Reintentando…', 'challenge');

  // El visor está listo cuando aparecen las páginas… o cuando Scribd muestra
  // el aviso de documento eliminado (que también hay que tratar).
  await page.waitForFunction(
    () => {
      if (document.querySelector('.auto__embeds_unavailable, .embeds_error')) return true;
      return !!window.docManager && document.querySelectorAll('.outer_page').length > 0;
    },
    null,
    { timeout: 30000 },
  );
}

async function readDocumentInfo(page) {
  return page.evaluate(() => {
    const html = document.documentElement.innerHTML;
    const removed = !!document.querySelector('.auto__embeds_unavailable, .embeds_error');
    const errorText = (document.body?.innerText || '').slice(0, 4000);

    const docMatch = html.match(/"document":\{"id":(\d+),"page_count":(\d+),"title":("(?:[^"\\]|\\.)*")/);
    let title = 'Documento de Scribd';
    if (docMatch) {
      try {
        title = JSON.parse(docMatch[3]);
      } catch {
        title = docMatch[3].replace(/^"|"$/g, '');
      }
    }
    const preview = /"is_embed_preview":true/.test(html);
    const thumb = html.match(/"thumbnail_url":"(https:\\?\/\\?\/[^"]+)"/);
    const pageCount = docMatch
      ? Number(docMatch[2])
      : window.docManager
        ? window.docManager.pageCount()
        : 0;

    return {
      id: docMatch ? docMatch[1] : null,
      pages: pageCount,
      title,
      removed:
        removed ||
        /removed due to copyright|can't display this document|documento eliminado|ya no está disponible/i.test(
          errorText,
        ),
      preview,
      thumbnailUrl: thumb ? thumb[1].replace(/\\\//g, '/') : null,
    };
  });
}

async function reloadReader(page, id) {
  const context = page.context();
  const fresh = await context.newPage();
  await page.close().catch(() => {});
  await loadEmbed(fresh, id);
  return fresh;
}

/* ------------------------------------------------------------------ */
/* Render de páginas                                                   */
/* ------------------------------------------------------------------ */

async function preparePage(page, n, timeoutMs = 25000) {
  const result = await page.evaluate(
    async ({ n, timeoutMs }) => {
      const dm = window.docManager;
      if (!dm) return 'sin-visor';
      if (!dm.pages || !dm.pages[n]) return 'pagina-no-disponible';
      try {
        dm.gotoPage(n, { animate: false });
      } catch {
        /* seguimos: a veces ya está en la página */
      }

      const start = Date.now();
      let last = null;
      while (Date.now() - start < timeoutMs) {
        const el = document.getElementById('page' + n);
        if (el) {
          const hasText = !!el.querySelector('.text_layer');
          const imgs = [...el.querySelectorAll('img')];
          // Forzamos las imágenes perezosas: Scribd las deja con "orig" y las
          // carga cuando el visor decide que son visibles.
          for (const img of imgs) {
            if (!img.getAttribute('src') && img.getAttribute('orig')) {
              img.src = img
                .getAttribute('orig')
                .replace(/^http:\/\/html\.scribd\.com\//, 'https://html.scribdassets.com/');
            }
          }
          const pending = imgs.filter((img) => {
            const src = img.getAttribute('src') || img.getAttribute('orig');
            return src && !img.complete;
          });
          const hasAny = hasText || imgs.length > 0;
          if (hasAny && pending.length === 0) return 'ok';
          last = { text: hasText, imgs: imgs.length, pending: pending.length };
        }
        if (Date.now() - start >= timeoutMs) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      // Si ya hay texto, seguimos aunque alguna imagen decorativa no cargue.
      if (last && last.text) return 'ok';
      return 'timeout:' + JSON.stringify(last);
    },
    { n, timeoutMs },
  );

  if (result !== 'ok') {
    return { ok: false, reason: result };
  }

  // Esperar a que las fuentes del documento terminen de cargar.
  await page
    .evaluate(() => Promise.race([document.fonts.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 4000))]))
    .catch(() => {});
  await page.waitForTimeout(140);
  return { ok: true };
}

/**
 * Scribd muestra los documentos "premium" con capas de desenfoque
 * (filter: blur / text-shadow / color transparente) y overlays de paywall.
 * Los quitamos antes de capturar para quedarnos con la página real.
 */
async function revealPage(page, n) {
  await page.evaluate((n) => {
    const el = document.getElementById('page' + n);
    if (!el) return;

    el.classList.remove('blurred_page', 'blurred', 'blur');
    el.querySelectorAll('.blurred_page, .blurred, .blur').forEach((node) =>
      node.classList.remove('blurred_page', 'blurred', 'blur'),
    );

    for (const node of [el, ...el.querySelectorAll('*')]) {
      if (!(node instanceof HTMLElement)) continue;
      const style = getComputedStyle(node);
      if (style.filter && style.filter !== 'none') node.style.setProperty('filter', 'none', 'important');
      if (style.getPropertyValue('-webkit-filter') && style.getPropertyValue('-webkit-filter') !== 'none') {
        node.style.setProperty('-webkit-filter', 'none', 'important');
      }
      if (style.textShadow && style.textShadow !== 'none') {
        node.style.setProperty('text-shadow', 'none', 'important');
      }
    }

    // Overlays típicos de bloqueo dentro de la página.
    el.querySelectorAll(`
      .page_gate, .paywall, .page_paywall, .blur_overlay, .blurred_overlay,
      .page_blur, .page-gate, .gate_overlay, .premium_overlay, .subscribe_overlay
    `).forEach((node) => node.remove());

    // Texto oculto mediante color transparente (técnica de la vista previa).
    el.querySelectorAll('.text_layer span').forEach((span) => {
      const style = getComputedStyle(span);
      if (style.color === 'rgba(0, 0, 0, 0)' || style.color === 'transparent') {
        span.style.setProperty('color', '#111', 'important');
      }
    });

    // Las imágenes perezosas a veces siguen con opacidad 0.
    el.querySelectorAll('.image_layer').forEach((layer) => {
      layer.style.setProperty('display', 'block', 'important');
    });
    el.querySelectorAll('img.absimg').forEach((img) => {
      img.style.setProperty('display', 'block', 'important');
      img.style.setProperty('opacity', '1', 'important');
      img.style.setProperty('visibility', 'visible', 'important');
    });
  }, n);
  await page.waitForTimeout(80);
}

async function capturePage(page, n, dir) {
  const selector = '#outer_page_' + n;
  const el = await page.$(selector);
  if (!el) throw new DownloadError(`No se encontró la página ${n} en el visor.`);

  const buf = await el.screenshot({
    type: 'jpeg',
    quality: 90,
    animations: 'disabled',
    caret: 'hide',
  });
  const file = path.join(dir, `${n}.jpg`);
  await fsp.writeFile(file, buf);
  return file;
}

/* ------------------------------------------------------------------ */
/* PDF: reconstrucción e unión                                         */
/* ------------------------------------------------------------------ */

// CSS y fuentes del visor que necesitamos replicar en la página de impresión.
async function collectPageAssets(page) {
  return page.evaluate(() => {
    const styles = [...document.querySelectorAll('style')]
      .map((node) => node.innerHTML)
      .join('\n');
    const links = [...document.querySelectorAll('link[rel="stylesheet"]')]
      .map((node) => node.href)
      .filter((href) => /scribdassets\.com|scribd\.com/.test(href));
    return { styles, links };
  });
}

async function extractPage(page, n) {
  return page.evaluate((n) => {
    const el = document.getElementById('outer_page_' + n);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const clone = el.cloneNode(true);
    clone.querySelectorAll('script, noscript').forEach((node) => node.remove());
    clone.querySelectorAll('img').forEach((img) => {
      const src = img.getAttribute('src') || img.getAttribute('orig');
      if (src) {
        img.setAttribute(
          'src',
          src.replace(/^http:\/\/html\.scribd\.com\//, 'https://html.scribdassets.com/'),
        );
      }
      img.removeAttribute('loading');
      img.style.setProperty('display', 'block', 'important');
      img.style.setProperty('opacity', '1', 'important');
      img.style.setProperty('visibility', 'visible', 'important');
    });
    return { html: clone.outerHTML, width: rect.width, height: rect.height };
  }, n);
}

async function renderPagePdf(renderPage, assets, data) {
  const width = Math.max(1, Math.ceil(data.width));
  const height = Math.max(1, Math.ceil(data.height));
  const stylesheetLinks = assets.links.map((href) => `<link rel="stylesheet" href="${href}">`).join('');
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><base href="https://www.scribd.com/">
${stylesheetLinks}
<style>${assets.styles}</style>
<style>
  html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
  .sd-page-wrap { position: relative; overflow: hidden; width: ${width}px; height: ${height}px; }
  .sd-page-wrap .outer_page { position: absolute !important; left: 0 !important; top: 0 !important; margin: 0 !important; }
  .sd-page-wrap img { max-width: none !important; }
</style></head>
<body><div class="sd-page-wrap" style="width:${width}px;height:${height}px">${data.html}</div></body></html>`;

  await renderPage.setContent(html, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await renderPage
    .evaluate(() =>
      Promise.race([document.fonts.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]),
    )
    .catch(() => {});
  await renderPage
    .waitForFunction(() => [...document.images].every((img) => img.complete), null, { timeout: 12000 })
    .catch(() => {});
  await renderPage.waitForTimeout(120);

  const buffer = await renderPage.pdf({
    width: `${width}px`,
    height: `${height}px`,
    printBackground: true,
    pageRanges: '1',
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
  });

  const check = await PDFLibDocument.load(buffer, { ignoreEncryption: true });
  if (check.getPageCount() !== 1) throw new Error('La página no se pudo imprimir');
  return buffer;
}

async function jpegPagePdf(jpegPath) {
  const doc = await PDFLibDocument.create();
  const image = await doc.embedJpg(await fsp.readFile(jpegPath));
  const width = (image.width / DEVICE_SCALE) * 0.75; // px CSS -> puntos PDF
  const height = (image.height / DEVICE_SCALE) * 0.75;
  const page = doc.addPage([width, height]);
  page.drawImage(image, { x: 0, y: 0, width, height });
  return Buffer.from(await doc.save());
}

async function mergePagePdfs(files, outPath, info) {
  const merged = await PDFLibDocument.create();
  merged.setTitle(info.title || 'Documento de Scribd');
  merged.setAuthor('Scribd');
  merged.setSubject('Documento descargado de Scribd');
  merged.setCreator('Scribd Downloader');
  merged.setProducer('Scribd Downloader');
  merged.setCreationDate(new Date());

  for (const file of files) {
    const source = await PDFLibDocument.load(await fsp.readFile(file), { ignoreEncryption: true });
    const pages = await merged.copyPages(source, source.getPageIndices());
    for (const page of pages) merged.addPage(page);
    // Cedemos el event loop para que la API siga respondiendo.
    await new Promise((resolve) => setImmediate(resolve));
  }

  await fsp.writeFile(outPath, await merged.save());
  return outPath;
}

/* ------------------------------------------------------------------ */
/* Proceso principal                                                   */
/* ------------------------------------------------------------------ */

/**
 * Descarga un documento de Scribd y devuelve la ruta del PDF.
 *
 * @param {object} options
 * @param {string} options.input  URL (o ID) del documento
 * @param {string} options.outDir carpeta temporal de trabajo
 * @param {(info:object)=>void} [options.onMeta]
 * @param {(page:number, total:number, file:string)=>void} [options.onPage]
 * @param {(phase:string)=>void} [options.onStatus]
 */
async function downloadDocument({ input, outDir, onMeta, onPage, onStatus }) {
  const { id, type } = parseScribdUrl(input);
  if (type === 'book') {
    throw new DownloadError(
      'Ese enlace es un libro de Everand (/book/…). Sin una suscripción, Everand solo muestra una vista previa, así que no se puede generar el libro completo. Pega el enlace de un documento de Scribd (/document/…).',
      'book',
    );
  }
  await fsp.mkdir(outDir, { recursive: true });

  const browser = await getBrowser();
  let { context, page } = await openReaderPage(browser);

  try {
    onStatus && onStatus('loading');

    let info;
    for (let attempt = 0; ; attempt++) {
      try {
        await loadEmbed(page, id);
        info = await readDocumentInfo(page);
        break;
      } catch (error) {
        if (attempt >= 2) {
          if (error.code === 'challenge') {
            throw new DownloadError(
              'Scribd pidió una verificación anti-bots. Espera unos segundos y vuelve a intentarlo.',
              'challenge',
            );
          }
          if (error instanceof DownloadError) throw error;
          throw new DownloadError(
            'No se pudo abrir el documento en Scribd. Inténtalo de nuevo en unos segundos.',
            'load_failed',
          );
        }
        await new Promise((r) => setTimeout(r, 2500));
        page = await reloadReader(page, id);
      }
    }

    if (info.removed) {
      throw new DownloadError(
        'Ese documento ya no está disponible en Scribd (eliminado por derechos de autor o por el autor).',
        'removed',
      );
    }
    if (!info.pages || info.pages < 1) {
      throw new DownloadError('No se pudo determinar el número de páginas del documento.', 'no_pages');
    }

    const total = MAX_PAGES > 0 ? Math.min(info.pages, MAX_PAGES) : info.pages;
    const warnings = [];
    if (info.pages > total) {
      warnings.push(`El documento tiene ${info.pages} páginas; se descargaron las primeras ${total}.`);
    }
    if (info.preview) {
      warnings.push('Scribd solo ofrece una vista previa de este documento.');
    }

    onMeta &&
      onMeta({
        id: info.id || id,
        title: info.title,
        pages: total,
        totalPages: info.pages,
        preview: info.preview,
        thumbnailUrl: info.thumbnailUrl,
        warnings,
      });

    // Portada provisional (miniatura oficial de Scribd).
    if (info.thumbnailUrl) {
      try {
        const r = await fetch(info.thumbnailUrl, { headers: { 'user-agent': USER_AGENT } });
        if (r.ok) {
          await fsp.writeFile(path.join(outDir, 'cover.jpg'), Buffer.from(await r.arrayBuffer()));
        }
      } catch {
        /* la portada real llegará con la página 1 */
      }
    }

    onStatus && onStatus('rendering');
    const pagesDir = path.join(outDir, 'pages');
    await fsp.mkdir(pagesDir, { recursive: true });

    const assets = await collectPageAssets(page);
    const renderPage = await context.newPage();
    const pagePdfs = [];
    let fallbackPages = 0;

    try {
      for (let n = 1; n <= total; n++) {
        let done = false;
        let lastReason = '';

        for (let attempt = 1; attempt <= 3 && !done; attempt++) {
          try {
            const ready = await preparePage(page, n);
            if (!ready.ok) throw new Error(ready.reason);
            await revealPage(page, n);

            const data = await extractPage(page, n);
            if (!data || !data.html || data.width < 1 || data.height < 1) {
              throw new Error('La página está vacía');
            }

            let pdfBuffer;
            try {
              pdfBuffer = await renderPagePdf(renderPage, assets, data);
            } catch {
              // Respaldo: capturamos la página como imagen (sigue siendo completa).
              const jpg = await capturePage(page, n, outDir);
              pdfBuffer = await jpegPagePdf(jpg);
              fallbackPages += 1;
              if (n > 6) await fsp.unlink(jpg).catch(() => {});
            }

            const pagePdf = path.join(pagesDir, `${n}.pdf`);
            await fsp.writeFile(pagePdf, pdfBuffer);
            pagePdfs.push(pagePdf);

            // Las primeras páginas se conservan como JPEG para portada/miniaturas.
            if (n <= 6) {
              const jpg = await capturePage(page, n, outDir);
              if (n === 1) {
                await fsp
                  .writeFile(path.join(outDir, 'cover.jpg'), await fsp.readFile(jpg))
                  .catch(() => {});
              }
            }

            onPage && onPage(n, total, n <= 6 ? path.join(outDir, `${n}.jpg`) : pagePdf);
            done = true;
          } catch (error) {
            lastReason = error.message;
            if (attempt < 3) {
              await new Promise((r) => setTimeout(r, 1200));
              try {
                page = await reloadReader(page, id);
              } catch {
                /* se reintenta en la siguiente vuelta */
              }
            }
          }
        }

        if (!done) {
          throw new DownloadError(
            `No se pudo cargar la página ${n} de ${total} (${lastReason}). Vuelve a intentarlo.`,
            'page_failed',
          );
        }
      }
    } finally {
      await renderPage.close().catch(() => {});
    }

    if (fallbackPages > 0) {
      warnings.push(
        `Se capturaron ${fallbackPages} ${fallbackPages === 1 ? 'página' : 'páginas'} como imagen porque no se pudieron reconstruir con texto.`,
      );
    }

    onStatus && onStatus('building');
    const pdfPath = path.join(outDir, 'documento.pdf');
    await mergePagePdfs(pagePdfs, pdfPath, { title: info.title });

    // Borramos los PDFs individuales; los JPEG 1-6 quedan para la interfaz.
    await fsp.rm(pagesDir, { recursive: true, force: true }).catch(() => {});

    const stat = await fsp.stat(pdfPath);
    onStatus && onStatus('done');

    return {
      id: info.id || id,
      title: info.title,
      pages: total,
      totalPages: info.pages,
      preview: info.preview,
      warnings,
      pdfPath,
      fileName: `${slugify(info.title)}-${id}.pdf`,
      fileSize: stat.size,
      coverPath: path.join(outDir, 'cover.jpg'),
    };
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = {
  downloadDocument,
  parseScribdUrl,
  slugify,
  compactNumber,
  closeBrowser,
  DownloadError,
  MAX_PAGES,
};
