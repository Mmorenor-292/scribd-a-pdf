# Scribd a PDF

Descargador de documentos de Scribd con interfaz web y línea de comandos. Pega el
enlace de un documento y obtén un PDF completo con todas sus páginas.

![Interfaz de Scribd a PDF](docs/screenshot.jpg)

- Interfaz en español, sin cuentas ni captchas.
- Descarga el documento completo, también los marcados como premium o restringidos.
- Reconstruye cada página con su texto real (seleccionable y buscable) y sus imágenes.
- Quita el desenfoque y los overlays de paywall cuando Scribd los aplica.
- Cola de descargas, progreso en vivo, portada y miniaturas.
- CLI para automatizar descargas.
- Se ejecuta dentro del contenedor del taller (Node + Chromium de Playwright).

## Instalación

Necesitas Node.js 20 o superior y Chromium para Playwright.

```bash
git clone <url-del-repositorio>
cd scribd-a-pdf
npm install
npx playwright install chromium      # añade --with-deps en Linux si faltan librerías
npm start
```

Abre **http://127.0.0.1:4120** en el navegador.

En el contenedor del taller todo está listo: ejecuta `bash start.sh` y usa las
librerías de `vendor/libs` que hay junto al proyecto. El servidor escucha en
`0.0.0.0:4120` (configurable con `PORT`).

## Usar la CLI

```bash
node cli.js "https://www.scribd.com/document/792849504/The-Research-Paper-2024-2025-1"
node cli.js 792849504 -o research.pdf
```

El PDF se guarda en el directorio actual (o en la ruta indicada con `-o`).

## Cómo funciona

1. Se extrae el ID numérico del enlace (`/document/<id>/...`, `/doc/<id>`,
   `/read/<id>`, `/embeds/<id>` o directamente el ID).
2. Se abre en Chromium el visor público:
   `https://www.scribd.com/embeds/<id>/content?start_page=1&view_mode=scroll`.
   El `User-Agent` es `python-requests/2.31`, que Cloudflare deja pasar sin el
   reto JavaScript que muestra a los navegadores "normales".
3. Del HTML del visor se leen el título, el número de páginas y las URLs de
   contenido de cada página. Scribd sirve el texto posicionado con sus fuentes
   o las imágenes escaneadas de cada página.
4. Para cada página se hace scroll hasta ella, se espera a que carguen texto,
   fuentes e imágenes y se quitan las capas de desenfoque/paywall.
5. El HTML de la página se reconstruye en una hoja limpia y Chromium lo imprime
   a PDF: el texto queda seleccionable y las imágenes se incrustan a su
   resolución original. Si una página no se puede reconstruir, se usa una
   captura JPEG como respaldo.
6. Las páginas individuales se unen con `pdf-lib`, conservando el tamaño
   proporcional de cada una. El PDF queda en `downloads/` y se sirve desde
   `/api/jobs/<id>/file`.

## API

| Método | Ruta | Descripción |
| --- | --- | --- |
| `POST` | `/api/jobs` | Crea un trabajo. Cuerpo: `{"url":"..."}`. |
| `GET` | `/api/jobs/:id` | Estado y progreso del trabajo. |
| `GET` | `/api/jobs/:id/cover` | Portada del documento. |
| `GET` | `/api/jobs/:id/thumb/:n` | Miniatura de la página `n` (1-6). |
| `GET` | `/api/jobs/:id/file` | Descarga el PDF terminado. |
| `GET` | `/api/health` | Estado del servidor. |

Los trabajos se procesan de uno en uno. Los archivos se borran del servidor
3 horas después de terminar.

## Estructura

```
lib/scribd.js     núcleo: parseo, navegador, render de páginas y PDF
server.js         API HTTP, cola de trabajos y estáticos
cli.js            descarga desde la terminal
public/           interfaz web (HTML, CSS y JS sin dependencias)
docs/             captura de pantalla para el README
start.sh          arranque en el contenedor (usa vendor/libs si existe)
downloads/        PDFs generados (se crean al vuelo)
tmp/              páginas temporales por trabajo
```

`vendor/` no se versiona: son librerías del sistema del contenedor del taller.
Fuera de él, Playwright usa las librerías instaladas en el sistema.

## Límites y detalles

- Descarga todas las páginas que Scribd sirve en su visor, incluidos los
  documentos premium (`view_restricted`). Los libros de Everand con candado de
  suscripción (`/book/`) solo exponen una vista previa; no se pueden bajar
  completos sin una cuenta de Everand.
- `MAX_PAGES` (por defecto `0`, sin límite) permite recortar el número de
  páginas si se quiere.
- El PDF conserva el texto seleccionable y buscable de las páginas de texto.
  En documentos escaneados solo hay imágenes, igual que el original.
- Scribd puede cambiar su visor o aplicar límites temporalmente. El servidor
  reintenta la carga de una página hasta 3 veces y recarga el visor si hace
  falta.

## Aviso legal

Herramienta para uso personal y educativo. Respeta los derechos de autor y las
condiciones de Scribd. No está afiliada a Scribd.
