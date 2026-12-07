import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const result = await build({
  entryPoints: [new URL('./panel.mjs', import.meta.url).pathname],
  bundle: true, write: false, format: "esm", platform: 'browser', minify: true,
});
const template = await readFile(new URL('./panel.html', import.meta.url), 'utf8');
const folder = new URL('../plugins/channels/dist/', import.meta.url);
await mkdir(folder, { recursive: true });
await writeFile(new URL('channels.html', folder),
  template.replace('/* bundled script */', () => result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')));
await build({
  entryPoints: [new URL('./mcp.mjs', import.meta.url).pathname],
  outfile: new URL('mcp.mjs', folder).pathname,
  bundle: true, platform: 'node', format: 'esm', target: 'node24',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
