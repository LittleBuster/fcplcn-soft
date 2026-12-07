/** @file Rasterize hub charts with the bundled Cyrillic font. */
import { readFile } from 'node:fs/promises';
import { initWasm, Resvg } from '@resvg/resvg-wasm';

export const chartFontFamily = 'FCPLCn Chart Sans';
let rendererFont: Promise<Uint8Array> | undefined;

async function prepareRenderer(): Promise<Uint8Array> {
  const [wasm, font] = await Promise.all([
    readFile(new URL(import.meta.resolve('@resvg/resvg-wasm/index_bg.wasm'))),
    readFile(new URL('./assets/fcplcn-chart-sans.ttf', import.meta.url)),
  ]);
  await initWasm(wasm);
  return font;
}

export async function renderChartImage(svg: string): Promise<Buffer> {
  const font = await (rendererFont ??= prepareRenderer());
  const renderer = new Resvg(svg, {
    font: { fontBuffers: [font], defaultFontFamily: chartFontFamily },
  });
  try {
    const chart = renderer.render();
    try {
      return Buffer.from(chart.asPng());
    } finally {
      chart.free();
    }
  } finally {
    renderer.free();
  }
}
