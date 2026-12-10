// Mensajes entre el hilo principal (pdf-ocr.ts) y el worker `ocr` (src/workers/ocr.worker.ts). Sin texto libre en los errores.

/** Una palabra reconocida, con su caja en píxeles de la imagen que recibió el worker (origen arriba a la izquierda). */
export interface OcrPalabra {
  texto: string;
  /** Número de renglón en el orden de lectura de Tesseract (0, 1, 2…): las palabras del mismo renglón van unidas por un espacio. */
  linea: number;
  x0: number; y0: number; x1: number; y1: number;
  /** 0 a 100, según Tesseract. */
  confianza: number;
}

/** Pedido: la página dibujada en RGBA (el búfer se transfiere y el worker lo pone en cero). */
export interface PedidoOcr { id: number; ancho: number; alto: number; rgba: ArrayBuffer }

export type RespuestaOcr = { id: number; palabras: OcrPalabra[] } | { id: number; error: 'OCR_NO_DISPONIBLE' };
