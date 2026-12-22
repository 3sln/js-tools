// A #name is private to the package containing the importing module. Use the
// served directory (including the node_modules symlink) as the browser scope.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { init, parse } from 'es-module-lexer';
import * as esbuild from 'esbuild';

// Import maps have no pattern substitution. For patterns, collect the concrete
// names used by the package, including re-exports and literal dynamic imports.
function collectNames(dir, names) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git') collectNames(path, names);
    } else if (entry.isFile() && /\.m?js$/.test(entry.name)) {
      const source = readFileSync(path, 'utf8');
      if (!source.includes('#')) continue;
      for (const { n } of parse(source, path)[0]) {
        if (n?.startsWith('#')) names.add(n);
      }
    }
  }
}

async function resolveScope(build, dir, table, urlFor) {
  const keys = Object.keys(table).filter((key) => key.startsWith('#'));
  const names = new Set(keys.filter((key) => !key.includes('*')));
  if (names.size !== keys.length) {
    await init;
    collectNames(dir, names);
  }

  const scope = {};
  for (const name of names) {
    const { path, errors } = await build.resolve(name, {
      resolveDir: dir, kind: 'import-statement',
    });
    // A blocked name or an inactive condition must stay unmapped.
    if (errors.length) continue;
    const url = urlFor(path);
    if (url) scope[name] = url;
  }
  return scope;
}

export async function packageScopes(packages, entries, imports, urlUnderRoot) {
  // A private import can also name another dependency. Reuse its public URL,
  // particularly when it needs conversion to ESM.
  const urls = new Map(entries.filter((e) => e.file).map((e) => [e.file, imports[e.specifier]]));
  const urlFor = (path) => urls.get(path) ?? urlUnderRoot(path);
  const scopes = {};

  // Ask the production resolver about conditions, pattern precedence and
  // exclusions without emitting code. Keep esbuild's implicit module condition
  // when adding development, and keep linked paths inside the served tree.
  await esbuild.build({
    stdin: { contents: '' },
    write: false,
    platform: 'browser',
    conditions: ['development', 'module'],
    preserveSymlinks: true,
    plugins: [{
      name: '3sln-package-imports',
      setup(build) {
        build.onStart(async () => {
          for (const [dir, table] of packages) {
            scopes[`${urlUnderRoot(dir)}/`] = await resolveScope(build, dir, table, urlFor);
          }
        });
      },
    }],
  });
  return scopes;
}
