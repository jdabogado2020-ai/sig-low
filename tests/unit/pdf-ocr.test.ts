// OCR de páginas escaneadas (10-dic-2026). Solo datos ficticios. Con el motor real: tesseract.js-core 6.1.2 y el modelo `spa`
// best_int que sirve la app (public/ocr/), cargados en Node con el mismo código que el worker (src/workers/ocr-tesseract.ts).
// El PDF «escaneado» se arma aquí: texto dibujado en un lienzo y guardado como PDF de imágenes (sin capa de texto).
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { SiglowError } from '../../src/core/types';
import type { DocId, DocumentModel, IdSource } from '../../src/core/types';
import { IO_LIMITS_POR_DEFECTO } from '../../src/io/io-client';
import { INTENCION_OCR, escalaOcr, reconocerPagina, recuadrosOcr, textoDeOcr } from '../../src/io/pdf-ocr';
import type { MotorOcr, OcrPalabra } from '../../src/io/pdf-ocr';
import { crearReadPdf } from '../../src/io/pdf-read';
import { tacharPaginas } from '../../src/io/pdf-tachar';
import type { Contexto2D, Lienzo } from '../../src/io/pdf-tachar';
import { pdfDeImagenes } from '../../src/io/pdf-write';
import { iniciarTesseract } from '../../src/workers/ocr-tesseract';
import type { FabricaTesseract, Tesseract } from '../../src/workers/ocr-tesseract';
import { reemplazarTodo } from '../fixtures/salida';

const requerir = createRequire(import.meta.url);
const { createCanvas } = requerir('@napi-rs/canvas') as { createCanvas(w: number, h: number): { getContext(t: '2d'): unknown } };
function lienzoNode(ancho: number, alto: number): Lienzo {
  const canvas = createCanvas(ancho, alto);
  return { canvas, ctx: canvas.getContext('2d') as Contexto2D, ancho, alto, liberar: () => undefined };
}

const DOC = 'doc_00112233445566778899aabbccddeeff' as DocId;
function ids(): IdSource {
  let n = 0;
  return { next: (pre: string) => `${pre}_${(n++).toString(16).padStart(32, '0')}` };
}

const RENGLONES = [
  'JUZGADO PRIMERO CIVIL DEL CIRCUITO',
  'Demandante: Marta Ficticia Prueba',
  'Cédula de ciudadanía 1.000.000.001',
  'Bogotá, 3 de marzo de 2026',
];

/** Una página carta (612 × 792 pt) «escaneada» a 200 ppp: solo una imagen con el texto dibujado. */
function pdfEscaneado(renglones: readonly string[] = RENGLONES): Uint8Array {
  const [pw, ph] = [1700, 2200];
  const l = lienzoNode(pw, ph);
  l.ctx.fillStyle = '#ffffff';
  l.ctx.fillRect(0, 0, pw, ph);
  l.ctx.fillStyle = '#000000';
  l.ctx.font = '52px sans-serif';
  l.ctx.textAlign = 'left';
  l.ctx.textBaseline = 'alphabetic';
  renglones.forEach((r, i) => { l.ctx.fillText(r, 160, 300 + i * 110); });
  const rgba = l.ctx.getImageData(0, 0, pw, ph).data;
  const rgb = new Uint8Array(pw * ph * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) { rgb[j] = rgba[i] ?? 255; rgb[j + 1] = rgba[i + 1] ?? 255; rgb[j + 2] = rgba[i + 2] ?? 255; }
  return pdfDeImagenes([{ ancho: 612, alto: 792, pixAncho: pw, pixAlto: ph, rgb }]);
}

let tesseract: Tesseract;
let cerrados = 0;
const motorReal = (): MotorOcr => ({
  reconocer: (rgba, ancho, alto) => Promise.resolve(tesseract.reconocer(ancho, alto, new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength))),
  cerrar: () => { cerrados++; },
});

beforeAll(async () => {
  const fabrica = requerir('tesseract.js-core/tesseract-core-simd-lstm.js') as FabricaTesseract;
  const wasm = new Uint8Array(readFileSync(new URL('../../public/ocr/tesseract-core-simd-lstm.wasm', import.meta.url)));
  const gz = new Uint8Array(readFileSync(new URL('../../public/ocr/spa.traineddata.gz', import.meta.url)));
  tesseract = await iniciarTesseract(fabrica, wasm, gz);
}, 120_000);

const leer = (bytes: Uint8Array, crearMotorOcr: () => MotorOcr | null): Promise<DocumentModel> =>
  crearReadPdf({ crearWorker: () => null, ids: ids(), crearMotorOcr, crearLienzo: lienzoNode })(
    bytes.slice().buffer, { docId: DOC, label: 'Documento 1', limits: IO_LIMITS_POR_DEFECTO }, () => undefined, new AbortController().signal);

async function codigoDe(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof SiglowError ? e.code : 'OTRO'; }
  return 'NO_LANZA';
}

describe('OCR · texto y recuadros (funciones puras)', () => {
  const pal = (texto: string, linea: number, x0: number): OcrPalabra => ({ texto, linea, x0, y0: linea * 50, x1: x0 + 10 * texto.length, y1: linea * 50 + 20, confianza: 90 });

  it('renglones con «\\n», palabras con un espacio, NFC por palabra y sin palabras vacías; cada pieza apunta a su palabra', () => {
    const palabras = [pal('Señora', 0, 0), pal(' ', 0, 70), pal('Marta', 0, 80), pal('Cédula'.normalize('NFD'), 1, 0), pal('1.000.000.001', 1, 70)];
    const { texto, piezas } = textoDeOcr(palabras);
    expect(texto).toBe('Señora Marta\nCédula 1.000.000.001');
    expect(texto.normalize('NFC')).toBe(texto);
    expect(piezas.map((p) => [texto.slice(p.ini, p.fin), p.palabra])).toEqual([['Señora', 0], ['Marta', 2], ['Cédula', 3], ['1.000.000.001', 4]]);
  });

  it('un recuadro por renglón tocado (unión de cajas, palabra entera y margen), con la etiqueta solo en el primero', () => {
    const palabras = [pal('Marta', 0, 0), pal('Ficticia', 0, 60), pal('Prueba', 1, 0), pal('cédula', 1, 70)];
    const { texto, piezas } = textoDeOcr(palabras);
    const ini = texto.indexOf('Marta');
    const fin = texto.indexOf('Prueba') + 'Prueba'.length;
    const r = recuadrosOcr(palabras, piezas, [{ ini, fin, nuevo: '[PERSONA_1]', det: 'd1' }], 0.5);
    expect(r).toHaveLength(2);
    expect(r?.[0]).toMatchObject({ etiqueta: '[PERSONA_1]', det: 'd1', x: -2.5, y: -2.5, w: (140 + 10) * 0.5, h: (20 + 10) * 0.5 });
    expect(r?.[1]?.etiqueta).toBeNull();
    // Medio número reemplazado: se cubre la palabra entera.
    const medio = recuadrosOcr(palabras, piezas, [{ ini: texto.indexOf('cédula') + 2, fin: texto.indexOf('cédula') + 4, nuevo: 'X' }], 1);
    expect(medio?.[0]).toMatchObject({ x: 70 - 5, w: 60 + 10 });
    // Un reemplazo que solo toca un separador no pinta nada.
    expect(recuadrosOcr(palabras, piezas, [{ ini: texto.indexOf(' '), fin: texto.indexOf(' ') + 1, nuevo: '' }], 1)).toEqual([]);
  });

  it('la escala del OCR es 300 ppp y baja en una página enorme', () => {
    expect(escalaOcr(612, 792)).toBeCloseTo(300 / 72);
    expect(escalaOcr(5000, 5000) * 5000).toBeLessThanOrEqual(4001);
  });

  // Con la intención de pantalla, pdf.js espera requestAnimationFrame, que Chrome no da en una pestaña oculta: el OCR se pausaría y
  // la lectura vencería. La página del OCR se dibuja con 'print' (avanza con microtareas) y sin anotaciones.
  it('la página del OCR se dibuja con la intención «print» y sin anotaciones, para que siga con la pestaña oculta', async () => {
    const pedidos: Array<Record<string, unknown>> = [];
    const pagina = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 10 * scale, height: 10 * scale }),
      render: (p: Record<string, unknown>) => { pedidos.push(p); return { promise: Promise.resolve() }; },
    };
    const lienzo = (ancho: number, alto: number) => ({
      canvas: {}, ancho, alto, liberar: () => undefined,
      ctx: { fillStyle: '' as unknown, fillRect: () => undefined, getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }) },
    });
    const motor: MotorOcr = { reconocer: () => Promise.resolve([]), cerrar: () => undefined };
    await reconocerPagina(pagina, motor, { crearLienzo: lienzo, modoAnotaciones: 0 });
    expect(INTENCION_OCR).toBe('print');
    expect(pedidos).toHaveLength(1);
    expect(pedidos[0]).toMatchObject({ intent: 'print', annotationMode: 0 });
  });
});

describe('OCR · lector y tachado con Tesseract real', () => {
  it('una página escaneada se lee con OCR: parte con el texto, aviso TEXTO_OCR y el motor se cierra', async () => {
    const antes = cerrados;
    const d = await leer(pdfEscaneado(), motorReal);
    expect(d.parts).toHaveLength(1);
    const texto = d.parts[0]?.text ?? '';
    expect(texto).toContain('Marta Ficticia Prueba');
    expect(texto).toContain('1.000.000.001');
    expect(texto).toContain('JUZGADO PRIMERO CIVIL');
    expect(texto.split('\n')).toHaveLength(RENGLONES.length);
    expect(d.warnings).toEqual([{ code: 'TEXTO_OCR', partId: d.parts[0]?.id, page: 1, count: 1 }]);
    expect(cerrados).toBe(antes + 1);
  }, 120_000);

  it('sin OCR, o si el OCR falla, el PDF escaneado sigue rechazándose con PDF_SIN_CAPA_TEXTO', async () => {
    expect(await codigoDe(leer(pdfEscaneado(), () => null))).toBe('PDF_SIN_CAPA_TEXTO');
    let cerrado = false;
    const roto: MotorOcr = { reconocer: () => Promise.reject(new Error('Marta Ficticia Prueba')), cerrar: () => { cerrado = true; } };
    expect(await codigoDe(leer(pdfEscaneado(), () => roto))).toBe('PDF_SIN_CAPA_TEXTO');
    expect(cerrado).toBe(true);
    // Una página escaneada en blanco: el OCR no encuentra nada.
    expect(await codigoDe(leer(pdfEscaneado([]), motorReal))).toBe('PDF_SIN_CAPA_TEXTO');
  }, 120_000);

  it('el tachado pinta recuadros sobre las palabras reemplazadas y el resto de la página sale; el OCR de la salida ya no las lee', async () => {
    const original = pdfEscaneado();
    const doc = await leer(original, motorReal);
    const out = reemplazarTodo(doc, { 'Marta Ficticia Prueba': '[DEMANDANTE_1]', '1.000.000.001': '[CEDULA_1]' });
    let textoSalida = '';
    let zonas = 0;
    const r = await tacharPaginas(original, doc, out, async (p) => {
      zonas = p.zonas.length;
      const d = p.lienzo.ctx.getImageData(0, 0, p.lienzo.ancho, p.lienzo.alto).data;
      const copia = new Uint8ClampedArray(d);
      textoSalida = textoDeOcr(await motorReal().reconocer(copia, p.lienzo.ancho, p.lienzo.alto)).texto;
    }, { escala: 2, deps: { crearWorker: () => null, crearLienzo: lienzoNode, crearMotorOcr: motorReal } });
    expect(r.paginasCubiertas).toEqual([]);
    expect(zonas).toBe(2);
    // La página escaneada se analizó con OCR: no cuenta como imagen sin revisar (M-122); su aviso es M-1326.
    expect(r.imagenes).toBe(0);
    expect(r.paginasConImagenes).toEqual([]);
    expect(textoSalida).toContain('JUZGADO PRIMERO CIVIL');
    expect(textoSalida).toContain('Bogotá');
    for (const fuera of ['Marta', 'Ficticia', '000.001']) expect(textoSalida).not.toContain(fuera);
  }, 180_000);

  it('si el texto reconocido no es el analizado, o no hay OCR al tachar, la página sale cubierta entera (sin_mapa)', async () => {
    const original = pdfEscaneado();
    const doc = await leer(original, motorReal);
    const parte = doc.parts[0];
    if (parte === undefined) throw new Error('sin parte');
    const otro: DocumentModel = { ...doc, parts: [{ ...parte, text: `${parte.text} x` }] };
    const deps = { crearWorker: () => null, crearLienzo: lienzoNode, crearMotorOcr: motorReal };
    const r = await tacharPaginas(original, otro, reemplazarTodo(otro, {}), () => undefined, { escala: 1, deps });
    expect(r.paginasCubiertas).toEqual([{ page: 1, motivo: 'sin_mapa' }]);
    const r2 = await tacharPaginas(original, doc, reemplazarTodo(doc, {}), () => undefined, { escala: 1, deps: { ...deps, crearMotorOcr: () => null } });
    expect(r2.paginasCubiertas).toEqual([{ page: 1, motivo: 'sin_mapa' }]);
  }, 180_000);
});
