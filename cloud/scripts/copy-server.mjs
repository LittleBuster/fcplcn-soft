/** @file Package the canonical identity and reviewed SQL alongside the compiled cloud service. */
import { copyFile, cp, mkdir } from 'node:fs/promises';
const directory = process.argv[2] === 'dist-test' ? 'dist-test' : 'dist';
const output = new URL(`../${directory}/`, import.meta.url);
const destination = new URL('config/', output);
await mkdir(destination, { recursive: true });
await copyFile(
  new URL('../../config/product.json', import.meta.url),
  new URL('product.json', destination),
);
await cp(
  new URL('../server/migrations/', import.meta.url),
  new URL('cloud/server/migrations/', output),
  { recursive: true },
);
await cp(
  new URL('../../hub/server/assets/', import.meta.url),
  new URL('hub/server/assets/', output),
  { recursive: true },
);
if (directory === 'dist-test')
  await cp(
    new URL('../../hub/server/migrations/', import.meta.url),
    new URL('hub/server/migrations/', output),
    { recursive: true },
  );
