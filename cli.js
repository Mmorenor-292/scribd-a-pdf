#!/usr/bin/env node
'use strict';

/**
 * Uso:
 *   node cli.js <url-o-id> [-o salida.pdf]
 *
 * Ejemplo:
 *   node cli.js https://www.scribd.com/document/792849504/The-Research-Paper-2024-2025-1
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { downloadDocument, slugify, closeBrowser } = require('./lib/scribd');

function parseArgs(argv) {
  const args = [...argv];
  let url = null;
  let output = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-o' || arg === '--output') {
      output = args[++i] || null;
    } else if (arg === '-h' || arg === '--help') {
      console.log('Uso: node cli.js <url-o-id> [-o salida.pdf]');
      process.exit(0);
    } else if (!url) {
      url = arg;
    }
  }
  return { url, output };
}

(async () => {
  const { url, output } = parseArgs(process.argv.slice(2));
  if (!url) {
    console.error('Uso: node cli.js <url-o-id> [-o salida.pdf]');
    process.exit(1);
  }

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribd-cli-'));
  let lastLine = '';

  try {
    const result = await downloadDocument({
      input: url,
      outDir,
      onMeta: (meta) => {
        const line = `📄 ${meta.title} — ${meta.pages} páginas`;
        console.error(line);
      },
      onPage: (page, total) => {
        const line = `   página ${page}/${total}`;
        process.stderr.write('\r' + line.padEnd(lastLine.length));
        lastLine = line;
      },
      onStatus: (phase) => {
        if (phase === 'building') process.stderr.write('\r   creando el PDF…'.padEnd(lastLine.length + 2) + '\n');
      },
    });

    const target = output
      ? path.resolve(output)
      : path.resolve(process.cwd(), `${slugify(result.title)}.pdf`);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, fs.readFileSync(result.pdfPath));

    if (lastLine) process.stderr.write('\n');
    console.log(`✅ PDF guardado en ${target} (${result.pages} páginas)`);
    for (const warning of result.warnings || []) console.log(`⚠️  ${warning}`);
  } catch (error) {
    if (lastLine) process.stderr.write('\n');
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    await closeBrowser();
  }
})();
