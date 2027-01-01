/**
 * @file assets.d.ts
 * @brief Asset loaders used by Home's embedded web panels.
 */
declare module '*.html' {
  const html: string;
  export default html;
}
declare module '*.svg?raw' {
  const svg: string;
  export default svg;
}
declare module '*.css';
