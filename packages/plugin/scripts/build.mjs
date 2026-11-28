import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, '..');
const distDir = path.join(pkgRoot, 'dist');
const workbenchDistDir = path.join(distDir, 'workbench');

async function build() {
  await rm(distDir, { recursive: true, force: true });
  await mkdir(workbenchDistDir, { recursive: true });

  // 1. Bundle Local Embed Workbench browser app -> dist/workbench/app.js
  await esbuild.build({
    entryPoints: [path.join(pkgRoot, 'src/workbench/app.ts')],
    outfile: path.join(workbenchDistDir, 'app.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    sourcemap: true,
    minify: false,
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  // 2. Copy static workbench HTML & CSS
  await copyFile(
    path.join(pkgRoot, 'src/workbench/index.html'),
    path.join(workbenchDistDir, 'index.html'),
  );
  await copyFile(
    path.join(pkgRoot, 'src/workbench/styles.css'),
    path.join(workbenchDistDir, 'styles.css'),
  );

  // 3. Bundle Self-Hosted Draw.io native plugin -> dist/qbotdraw-plugin.js
  await esbuild.build({
    entryPoints: [path.join(pkgRoot, 'src/drawio-plugin/index.ts')],
    outfile: path.join(distDir, 'qbotdraw-plugin.js'),
    bundle: true,
    format: 'iife',
    globalName: 'QbotDrawPlugin',
    platform: 'browser',
    target: ['es2020'],
    sourcemap: true,
    minify: false,
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  console.log('[qbotdraw/plugin] Built dist/workbench/{index.html,app.js,styles.css} and dist/qbotdraw-plugin.js');
}

build().catch((err) => {
  console.error('[qbotdraw/plugin] Build failed:', err);
  process.exit(1);
});
