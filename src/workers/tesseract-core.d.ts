// tesseract.js-core no trae tipos: su cargador de Emscripten exporta (CommonJS) una fábrica que resuelve el módulo.
declare module 'tesseract.js-core/tesseract-core-simd-lstm.js' {
  const TesseractCore: (opciones: Record<string, unknown>) => Promise<unknown>;
  export default TesseractCore;
}
