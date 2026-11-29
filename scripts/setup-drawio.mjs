#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const targetRoot = process.env.QBOTDRAW_DRAWIO_TARGET
  ? path.resolve(process.env.QBOTDRAW_DRAWIO_TARGET)
  : path.join(os.homedir(), '.qbotdraw', 'drawio-webapp');
const webRoot = path.join(targetRoot, 'src', 'main', 'webapp');

if (fs.existsSync(path.join(webRoot, 'index.html'))) {
  process.stdout.write(`Draw.io webapp already installed at ${webRoot}\n`);
  process.exit(0);
}

fs.mkdirSync(path.dirname(targetRoot), { recursive: true });
if (fs.existsSync(targetRoot)) {
  fs.rmSync(targetRoot, { recursive: true, force: true });
}

process.stdout.write(`Cloning official jgraph/drawio webapp (sparse) into ${targetRoot}...\n`);
execFileSync(
  'git',
  [
    'clone',
    '--depth',
    '1',
    '--filter=blob:none',
    '--sparse',
    'https://github.com/jgraph/drawio.git',
    targetRoot,
  ],
  { stdio: 'inherit' },
);
execFileSync('git', ['-C', targetRoot, 'sparse-checkout', 'set', 'src/main/webapp'], {
  stdio: 'inherit',
});

if (!fs.existsSync(path.join(webRoot, 'index.html'))) {
  throw new Error(`Expected ${path.join(webRoot, 'index.html')} after sparse checkout`);
}

process.stdout.write(`Draw.io webapp ready at ${webRoot}\n`);
