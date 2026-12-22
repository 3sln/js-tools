import { cpSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { build } from '../src/build.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { startDevServer } from '@web/dev-server';
import { devServerConfig } from '../src/dev/server.js';
import { baseConfig, makeFixture } from './fixture.js';

let fixture = null;
let server = null;

afterEach(async () => {
  await server?.stop();
  server = null;
  fixture?.cleanup();
  fixture = null;
});

// A real server on a real port. The dev half is mostly about what a browser
// receives, and the only honest way to check that is to ask for it.
async function serve(files, over) {
  fixture = makeFixture(files);
  const config = devServerConfig(baseConfig(fixture.root, over), { port: 0 });
  server = await startDevServer({
    config,
    readCliArgs: false,
    readFileConfig: false,
    logStartMessage: false,
    autoExitProcess: false,
  });
  const { port } = server.server.address();
  const get = (path) => fetch(`http://127.0.0.1:${port}${path}`);
  // The wire-up embeds the map as a JS object literal it stringifies at
  // runtime, so this is how a test gets at it without a browser.
  const importMap = async () => {
    const src = await (await get('/@wireup/app.js')).text();
    return JSON.parse(src.match(/JSON\.stringify\((\{[\s\S]*?\})\);/)[1]);
  };
  return { root: fixture.root, get, importMap };
}

describe('dev server', () => {
  it('answers the same wire-up URL the built page carries', async () => {
    const { get } = await serve();
    const res = await get('/@wireup/app.js');
    expect(res.status).toBe(200);

    const src = await res.text();
    expect(src).toContain('importmap');
    // Unhashed, and pointing at the source tree -- which is what makes hot
    // replacement possible: the file the browser runs is the file on disk.
    expect(src).toContain('/src/app/main.js');
    expect(src).toContain('/src/app/app.css');
  });

  it('serves an ES module dependency straight out of node_modules', async () => {
    const { get, importMap } = await serve();
    const map = await importMap();

    expect(map.imports['esm-dep']).toBe('/node_modules/esm-dep/index.js');
    const res = await get(map.imports['esm-dep']);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('esm-dep');
  });

  it('converts a CommonJS dependency with esbuild and serves the result', async () => {
    const { get, importMap } = await serve();
    const map = await importMap();

    expect(map.imports['cjs-dep']).toStartWith('/@vendor/');
    const res = await get(map.imports['cjs-dep']);
    expect(res.status).toBe(200);
    // Wrapped, not rewritten: the CommonJS body survives inside an esbuild
    // shim and the file the browser gets is an ES module with a default export.
    const body = await res.text();
    expect(body).toContain('export default');
    expect(body).toContain('sourceMappingURL');
  });

  it('maps a wildcard subpath to a directory prefix', async () => {
    const { get, importMap } = await serve();
    const map = await importMap();

    expect(map.imports['multi-dep/src/']).toBe('/node_modules/multi-dep/src/');
    expect((await get('/node_modules/multi-dep/src/deep.js')).status).toBe(200);
  });

  it('serves project modules as they are, with their imports intact', async () => {
    const { get } = await serve();
    const res = await get('/src/app/main.js');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('"esm-dep"');
    expect(body).toContain('"../shared/util.js"');
  });
});

describe('private package imports', () => {
  it('keeps aliases local, respects condition order and reuses converted dependencies', async () => {
    const { importMap } = await serve({
      'node_modules/esm-dep/package.json': JSON.stringify({
        type: 'module',
        imports: {
          '#dev': { browser: { default: './index.js', development: './other.js' } },
          '#legacy': 'cjs-dep',
        },
      }),
      'node_modules/esm-dep/other.js': 'export default 1;',
      'node_modules/other/package.json': JSON.stringify({
        type: 'module', imports: { '#dev': './other.js' },
      }),
      'node_modules/other/index.js': "export { default } from '#dev';",
      'node_modules/other/other.js': 'export default 2;',
    }, { dependencies: ['esm-dep', 'other', 'cjs-dep'] });
    const { imports, scopes } = await importMap();
    expect(scopes['/node_modules/esm-dep/']['#dev']).toBe(imports['esm-dep']);
    expect(scopes['/node_modules/other/']['#dev']).toBe('/node_modules/other/other.js');
    expect(scopes['/node_modules/esm-dep/']['#legacy']).toBe(imports['cjs-dep']);
  });

  for (const linked of [false, true]) {
    it(`serves development source and bundles the default for a ${linked ? 'linked' : 'regular'} install`, async () => {
      const dep = makeFixture({
        'package.json': JSON.stringify({
          name: 'probe', type: 'module',
          imports: {
            '#dev': { development: './on.js', default: './off.js' },
            '#lib/*': { browser: './lib/*.js' },
            '#lib/private': null,
          },
        }),
        'index.js': "export { DEV } from '#dev'; export { util } from '#lib/util';",
        'on.js': "export const DEV = 'development-only';",
        'off.js': "export const DEV = 'production-only';",
        'lib/util.js': 'export const util = 1;',
      });
      try {
        const { root, get, importMap } = await serve({
          'src/app/main.js': "import { DEV } from 'probe'; console.log(DEV);",
        }, { dependencies: ['probe'] });
        const dest = join(root, 'node_modules/probe');
        if (linked) symlinkSync(dep.root, dest, 'dir');
        else cpSync(dep.root, dest, { recursive: true });

        const result = await build(baseConfig(root, { dependencies: ['probe'] }));
        expect(result.imports.probe).toMatch(/^\/assets\/vendor\/probe-\w+\.js$/);
        const bundle = readFileSync(join(root, 'dist', result.imports.probe), 'utf8');
        expect(bundle).toContain('production-only');
        expect(bundle).not.toContain('development-only');

        const { imports, scopes } = await importMap();
        expect(imports['#dev']).toBeUndefined();
        expect(await (await get(imports.probe)).text()).toContain("'#dev'");
        const scope = scopes['/node_modules/probe/'];
        expect(scope['#dev']).toBe('/node_modules/probe/on.js');
        expect(await (await get(scope['#dev'])).text()).toContain('development-only');
        expect(scope['#lib/util']).toBe('/node_modules/probe/lib/util.js');
        expect(scope['#lib/private']).toBeUndefined();
      } finally {
        dep.cleanup();
      }
    });
  }
});
