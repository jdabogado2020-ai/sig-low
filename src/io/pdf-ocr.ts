// OCR de las páginas escaneadas de un PDF (hilo principal). La página se dibuja con pdf.js a 300 ppp en un lienzo fuera del DOM,
// sus píxeles van al worker `ocr` (Tesseract en wasm, src/workers/ocr.worker.ts) y vuelven palabras con su caja.
//   · El lector (pdf-read.ts) arma con ellas el texto canónico de la página y avisa `TEXTO_OCR`.
//   · El tachado (pdf-tachar.ts) vuelve a reconocer la misma página (mismo dibujo, mismo resultado), comprueba que el texto es el
//     analizado y pinta los recuadros sobre las cajas de las palabras reemplazadas. Si el texto no coincide, la página sale cubierta.
// Nada se guarda entre la lectura y el tachado: ni el texto ni las cajas quedan en memoria fuera del documento.
import { canonico } from './txt-read';
import type { OcrPalabra, RespuestaOcr } from './ocr-protocolo';

export type { OcrPalabra } from './ocr-protocolo';

/** Píxeles por punto para el OCR: 300 ppp, la resolución con la que Tesseract rinde mejor en documentos. */
export const ESCALA_OCR = 300 / 72;
/** Tope de píxeles de la imagen que va al OCR (≈ 16 MP, como el tachado): una página enorme baja de escala. */
const MAX_PIXELES_OCR = 16_000_000;
/** Margen del recuadro alrededor de las cajas del OCR, en múltiplos de la altura de la caja: las cajas ciñen la tinta. */
const MARGEN_OCR = 0.25;

export function escalaOcr(anchoPt: number, altoPt: number): number {
  return Math.min(ESCALA_OCR, Math.sqrt(MAX_PIXELES_OCR / Math.max(1, anchoPt * altoPt)));
}

/** Motor de OCR inyectable (las pruebas usan uno falso). `reconocer` toma la propiedad del búfer y lo pone en cero. */
export interface MotorOcr {
  reconocer(rgba: Uint8ClampedArray, ancho: number, alto: number): Promise<OcrPalabra[]>;
  cerrar(): void;
}

const esObjeto = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const esNumero = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Valida lo que devuelve el worker: un mensaje con otra forma se toma como falla del OCR. */
function palabrasValidas(x: unknown): OcrPalabra[] | null {
  if (!Array.isArray(x)) return null;
  const out: OcrPalabra[] = [];
  for (const p of x) {
    if (!esObjeto(p) || typeof p.texto !== 'string' || !Number.isInteger(p.linea)) return null;
    if (![p.x0, p.y0, p.x1, p.y1, p.confianza].every(esNumero)) return null;
    out.push({ texto: p.texto, linea: p.linea as number, x0: p.x0 as number, y0: p.y0 as number, x1: p.x1 as number, y1: p.y1 as number, confianza: p.confianza as number });
  }
  return out;
}

/** Motor del navegador: un worker `ocr` por lectura; `cerrar` lo termina y con él toda la memoria del wasm. null fuera del navegador. */
export function crearMotorOcrNavegador(): MotorOcr | null {
  if (typeof Worker === 'undefined' || typeof document === 'undefined') return null;
  let worker: Worker | null = new Worker(new URL('../workers/ocr.worker.ts', import.meta.url), { type: 'module' });
  let siguiente = 0;
  const pendientes = new Map<number, { ok: (p: OcrPalabra[]) => void; mal: () => void }>();
  const fallarTodo = (): void => {
    for (const p of pendientes.values()) p.mal();
    pendientes.clear();
  };
  worker.addEventListener('message', (e: MessageEvent<RespuestaOcr>) => {
    const r: unknown = e.data;
    if (!esObjeto(r) || typeof r.id !== 'number') return;
    const p = pendientes.get(r.id);
    if (p === undefined) return;
    pendientes.delete(r.id);
    const palabras = 'palabras' in r ? palabrasValidas(r.palabras) : null;
    if (palabras === null) p.mal(); else p.ok(palabras);
  });
  worker.addEventListener('error', fallarTodo);
  worker.addEventListener('messageerror', fallarTodo);
  return {
    reconocer(rgba, ancho, alto) {
      return new Promise<OcrPalabra[]>((ok, mal) => {
        if (worker === null) { mal(); return; }
        const id = ++siguiente;
        pendientes.set(id, { ok, mal });
        const buf = rgba.buffer as ArrayBuffer;
        worker.postMessage({ id, ancho, alto, rgba: buf }, [buf]);
      });
    },
    cerrar() {
      worker?.terminate();
      worker = null;
      fallarTodo();
    },
  };
}

// ---------- Dibujo de la página para el OCR ----------
export interface LienzoOcr {
  canvas: unknown;
  ctx: { fillStyle: unknown; fillRect(x: number, y: number, w: number, h: number): void; getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray | Uint8Array } };
  ancho: number; alto: number;
  liberar(): void;
}
export type CrearLienzoOcr = (ancho: number, alto: number) => LienzoOcr;
export interface PaginaDibujable {
  getViewport(o: { scale: number }): { width: number; height: number };
  render(p: Record<string, unknown>): { promise: Promise<unknown> };
}

function crearLienzoOcrNavegador(ancho: number, alto: number): LienzoOcr {
  const c = document.createElement('canvas');
  c.width = ancho;
  c.height = alto;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (ctx === null) throw new TypeError('SIN_LIENZO');
  return { canvas: c, ctx: ctx as unknown as LienzoOcr['ctx'], ancho, alto, liberar: () => { c.width = 0; c.height = 0; } };
}

/**
 * Intención de dibujo de las páginas que van al OCR. Con 'display' (la de pantalla), pdf.js avanza el dibujo con
 * requestAnimationFrame, que Chrome no da en una pestaña oculta: si quien usa Sig-Low cambia de pestaña mientras se lee un PDF
 * escaneado, el dibujo y el OCR se pausan, y tras 2 minutos en una página la lectura vence (TIEMPO_AGOTADO). Con 'print', pdf.js
 * avanza con microtareas y el dibujo sigue con la pestaña oculta. Las anotaciones van apagadas (modoAnotaciones), así que la
 * intención no cambia lo que se dibuja de ellas. La lectura (pdf-read) y el tachado (pdf-tachar) usan esta misma función: las
 * dos ven el mismo dibujo y el texto reconocido coincide.
 */
export const INTENCION_OCR = 'print';

/**
 * Dibuja la página a la escala del OCR (fondo blanco, sin anotaciones) y la reconoce. Devuelve las palabras y la escala usada:
 * las cajas están en píxeles de esa escala.
 */
export async function reconocerPagina(pagina: PaginaDibujable, motor: MotorOcr, opciones: { crearLienzo?: CrearLienzoOcr; modoAnotaciones?: number } = {}):
  Promise<{ palabras: OcrPalabra[]; escala: number }> {
  const base = pagina.getViewport({ scale: 1 });
  const escala = escalaOcr(base.width, base.height);
  const vista = pagina.getViewport({ scale: escala });
  const l = (opciones.crearLienzo ?? crearLienzoOcrNavegador)(Math.max(1, Math.ceil(vista.width)), Math.max(1, Math.ceil(vista.height)));
  let rgba: Uint8ClampedArray;
  try {
    l.ctx.fillStyle = '#ffffff';
    l.ctx.fillRect(0, 0, l.ancho, l.alto);
    await pagina.render({ canvasContext: l.ctx, canvas: l.canvas, viewport: vista, intent: INTENCION_OCR, annotationMode: opciones.modoAnotaciones ?? 0 }).promise;
    const d = l.ctx.getImageData(0, 0, l.ancho, l.alto).data;
    rgba = d instanceof Uint8ClampedArray ? d : new Uint8ClampedArray(d.buffer, d.byteOffset, d.byteLength);
  } finally {
    l.liberar();
  }
  return { palabras: await motor.reconocer(rgba, l.ancho, l.alto), escala };
}

// ---------- Texto y posiciones ----------
/** Tramo [ini, fin) del texto de la página que viene de la palabra `palabra`. */
export interface PiezaOcr { ini: number; fin: number; palabra: number }

/**
 * Texto canónico de una página reconocida: palabras del mismo renglón separadas por un espacio y renglones por '\n' (6.1.1:
 * NFC y sin saltos finales). Cada palabra se normaliza por separado, así las piezas cuadran con el texto final.
 */
export function textoDeOcr(palabras: readonly OcrPalabra[]): { texto: string; piezas: PiezaOcr[] } {
  let texto = '';
  const piezas: PiezaOcr[] = [];
  let linea: number | null = null;
  palabras.forEach((p, i) => {
    const t = canonico(p.texto).replace(/\s+/gu, '');
    if (t === '') return;
    if (linea !== null) texto += p.linea === linea ? ' ' : '\n';
    linea = p.linea;
    piezas.push({ ini: texto.length, fin: texto.length + t.length, palabra: i });
    texto += t;
  });
  return { texto, piezas };
}

/** Recuadro en píxeles del lienzo de salida, con la etiqueta en el primero de cada reemplazo. */
export interface RecuadroOcr<D = string> { x: number; y: number; w: number; h: number; etiqueta: string | null; det?: D }

/**
 * Recuadros de los reemplazos de una página leída por OCR: uno por renglón que toca cada reemplazo, con la unión de las cajas de
 * sus palabras (enteras: una palabra tocada a medias se cubre toda) y un margen. `factor` lleva de los píxeles del OCR a los del
 * lienzo de salida. null si una palabra tocada no existe (el mapa no cuadra): la página se cubre entera.
 */
export function recuadrosOcr<D>(palabras: readonly OcrPalabra[], piezas: readonly PiezaOcr[],
  cambios: ReadonlyArray<{ ini: number; fin: number; nuevo: string; det?: D }>, factor: number): RecuadroOcr<D>[] | null {
  const out: RecuadroOcr<D>[] = [];
  for (const c of cambios) {
    // Fuera de las piezas solo hay separadores (espacios y saltos): un reemplazo que no toca ninguna no tiene tinta que tapar.
    const tocadas = piezas.filter((p) => p.ini < c.fin && p.fin > c.ini);
    const porLinea = new Map<number, { x0: number; y0: number; x1: number; y1: number }>();
    for (const t of tocadas) {
      const p = palabras[t.palabra];
      if (p === undefined) return null;
      const u = porLinea.get(p.linea);
      porLinea.set(p.linea, u === undefined ? { x0: p.x0, y0: p.y0, x1: p.x1, y1: p.y1 }
        : { x0: Math.min(u.x0, p.x0), y0: Math.min(u.y0, p.y0), x1: Math.max(u.x1, p.x1), y1: Math.max(u.y1, p.y1) });
    }
    let etiqueta: string | null = c.nuevo;
    for (const u of porLinea.values()) {
      const m = MARGEN_OCR * Math.max(1, u.y1 - u.y0);
      const r: RecuadroOcr<D> = { x: (u.x0 - m) * factor, y: (u.y0 - m) * factor, w: (u.x1 - u.x0 + 2 * m) * factor, h: (u.y1 - u.y0 + 2 * m) * factor, etiqueta };
      if (c.det !== undefined) r.det = c.det;
      out.push(r);
      etiqueta = null;
    }
  }
  return out;
}
