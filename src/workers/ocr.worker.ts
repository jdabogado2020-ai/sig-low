/// <reference lib="webworker" />
// Worker `ocr`: reconocimiento de texto de las páginas escaneadas de un PDF con Tesseract (tesseract.js-core 6.1.2, Apache-2.0)
// y el modelo de español `spa` best_int de tessdata 4.0.0 (Apache-2.0). Todo corre aquí: nada sale del equipo.
// Worker de módulo del mismo origen (F-09): el cargador de Emscripten va empaquetado en este archivo, sin `importScripts` ni `blob:`,
// así que no toca la CSP ni Trusted Types. Los dos binarios salen de `/ocr/` del mismo origen (precache del SW; check-dist fija su
// SHA-256) y entran a Emscripten como bytes (`wasmBinary`, FS en memoria): Emscripten no pide nada por su cuenta.
// Protocolo: { id, ancho, alto, rgba } → { id, palabras } | { id, error }. Errores solo con ErrorCode, nunca con texto (INV-W01).
import '../guard'; // Primer import: la guardia de 5.2.1; su fetch acotado admite /ocr/.
import TesseractCore from 'tesseract.js-core/tesseract-core-simd-lstm.js';
import type { PedidoOcr, RespuestaOcr } from '../io/ocr-protocolo';
import { iniciarTesseract } from './ocr-tesseract';
import type { Tesseract } from './ocr-tesseract';

const RUTA_WASM = '/ocr/tesseract-core-simd-lstm.wasm';
const RUTA_DATOS = '/ocr/spa.traineddata.gz';

async function bytesDe(ruta: string): Promise<Uint8Array> {
  const r = await fetch(ruta, { credentials: 'same-origin', redirect: 'error' });
  if (!r.ok) throw new TypeError('OCR_NO_DISPONIBLE');
  return new Uint8Array(await r.arrayBuffer());
}

let motor: Promise<Tesseract> | null = null;
function iniciar(): Promise<Tesseract> {
  motor ??= Promise.all([bytesDe(RUTA_WASM), bytesDe(RUTA_DATOS)]).then(([wasm, gz]) => iniciarTesseract(TesseractCore, wasm, gz));
  return motor;
}

self.addEventListener('message', (e: MessageEvent<PedidoOcr>) => {
  const { id, ancho, alto, rgba } = e.data;
  const responder = (r: RespuestaOcr): void => { self.postMessage(r); };
  iniciar()
    .then((t) => { responder({ id, palabras: t.reconocer(ancho, alto, new Uint8Array(rgba)) }); })
    .catch(() => { new Uint8Array(rgba).fill(0); responder({ id, error: 'OCR_NO_DISPONIBLE' }); });
});
