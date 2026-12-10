// Reconocimiento con Tesseract (tesseract.js-core 6.1.2) sobre una imagen RGBA, sin red ni archivos: el wasm y los datos de español
// entran como bytes. Lo usa el worker `ocr` (src/workers/ocr.worker.ts) y, en Node, las pruebas (tests/unit/pdf-ocr.test.ts) con el
// mismo cargador de Emscripten: así se prueba el motor real y no uno falso.
import { gunzipSync } from 'fflate';
import type { OcrPalabra } from '../io/ocr-protocolo';

/** Lo que se usa del módulo de Emscripten (enlaces WebIDL de tesseract.js-core). */
interface Iterador {
  Empty(nivel: number): boolean;
  Next(nivel: number): boolean;
  IsAtBeginningOf(nivel: number): boolean;
  GetUTF8Text(nivel: number): string;
  getBoundingBox(nivel: number): { x0: number; y0: number; x1: number; y1: number };
  Confidence(nivel: number): number;
}
interface Api {
  Init(datos: string | null, idioma: string, oem: number): number;
  SetPageSegMode(m: number): void;
  SetVariable(nombre: string, valor: string): boolean;
  SetImage(ptr: number, ancho: number, alto: number, bytesPorPixel: number, bytesPorLinea: number): void;
  Recognize(monitor: null): number;
  GetIterator(): Iterador;
  Clear(): void;
}
interface Modulo {
  TessBaseAPI: new () => Api;
  FS: { writeFile(ruta: string, datos: Uint8Array): void };
  HEAPU8: Uint8Array;
  _malloc(n: number): number;
  _free(p: number): void;
  getPointer(o: unknown): number;
  destroy(o: unknown): void;
  OEM_LSTM_ONLY: number; PSM_AUTO: number;
  RIL_BLOCK: number; RIL_PARA: number; RIL_TEXTLINE: number; RIL_WORD: number;
}
export type FabricaTesseract = (opciones: Record<string, unknown>) => Promise<unknown>;

export interface Tesseract { reconocer(ancho: number, alto: number, rgba: Uint8Array): OcrPalabra[] }

/** Inicia Tesseract con el wasm y el `spa.traineddata` comprimido (gzip). Rechaza si el modelo no carga. */
export async function iniciarTesseract(fabrica: FabricaTesseract, wasm: Uint8Array, datosGz: Uint8Array): Promise<Tesseract> {
  const m = (await fabrica({
    wasmBinary: wasm,
    // Sin salida a consola y sin rutas: el wasm ya está en memoria.
    print: () => undefined, printErr: () => undefined, locateFile: (s: string) => s,
  })) as Modulo;
  m.FS.writeFile('./spa.traineddata', gunzipSync(datosGz));
  const api = new m.TessBaseAPI();
  if (api.Init(null, 'spa', m.OEM_LSTM_ONLY) !== 0) throw new TypeError('OCR_NO_DISPONIBLE');
  api.SetPageSegMode(m.PSM_AUTO);
  // Las páginas llegan dibujadas a 300 ppp (pdf-ocr.ts): se le dice para que no lo estime.
  api.SetVariable('user_defined_dpi', '300');

  return {
    /** Palabras de la página en orden de lectura, con su caja en píxeles de la imagen. Pone `rgba` en cero al terminar. */
    reconocer(ancho, alto, rgba) {
      const ptr = m._malloc(rgba.byteLength);
      try {
        m.HEAPU8.set(rgba, ptr);
        api.SetImage(ptr, ancho, alto, 4, ancho * 4);
        if (api.Recognize(null) !== 0) throw new TypeError('OCR_FALLO');
        const palabras: OcrPalabra[] = [];
        const it = api.GetIterator();
        if (m.getPointer(it) === 0) return palabras;
        let linea = -1;
        try {
          do {
            if (it.Empty(m.RIL_WORD)) continue;
            // El comienzo de un bloque o de un párrafo también es comienzo de renglón.
            const nueva = it.IsAtBeginningOf(m.RIL_TEXTLINE) || it.IsAtBeginningOf(m.RIL_PARA) || it.IsAtBeginningOf(m.RIL_BLOCK);
            if (nueva || linea < 0) linea++;
            const c = it.getBoundingBox(m.RIL_WORD);
            palabras.push({ texto: it.GetUTF8Text(m.RIL_WORD), linea, x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, confianza: it.Confidence(m.RIL_WORD) });
          } while (it.Next(m.RIL_WORD));
        } finally {
          m.destroy(it);
        }
        return palabras;
      } finally {
        // La imagen de la página no queda en la memoria del wasm.
        m.HEAPU8.fill(0, ptr, ptr + rgba.byteLength);
        m._free(ptr);
        api.Clear();
        rgba.fill(0);
      }
    },
  };
}
