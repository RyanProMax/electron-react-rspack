import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';

interface TarModule {
  create(
    options: {
      file: string;
      portable?: boolean;
      gzip?: boolean;
      cwd?: string;
      prefix?: string;
    },
    fileList: string[]
  ): Promise<void>;
  extract(options: {
    file?: string;
    input?: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
    cwd?: string;
    strip?: number;
    filter?: (entryPath: string) => boolean;
    onwarn?: (code: string, message: string) => void;
  }): Promise<void>;
}

function loadTarDeps() {
  const rootRequire = createRequire(require.resolve('../package.json'));
  const builderRequire = createRequire(rootRequire.resolve('electron-builder'));
  const appBuilderLibRequire = createRequire(builderRequire.resolve('app-builder-lib'));
  const rebuildRequire = createRequire(appBuilderLibRequire.resolve('@electron/rebuild'));
  const nodeGypEntry = rebuildRequire.resolve('node-gyp');
  const nodeGypRequire = createRequire(nodeGypEntry);

  const appBuilderTarPkg = appBuilderLibRequire('tar/package.json') as { version: string };
  const nodeGypTarPkg = nodeGypRequire('tar/package.json') as { version: string };
  const nodeGypPkg = nodeGypRequire('node-gyp/package.json') as { version: string };

  return {
    appBuilderTarPath: appBuilderLibRequire.resolve('tar'),
    appBuilderTar: appBuilderLibRequire('tar') as TarModule,
    appBuilderTarVersion: appBuilderTarPkg.version,
    nodeGypTarPath: nodeGypRequire.resolve('tar'),
    nodeGypTar: nodeGypRequire('tar') as TarModule,
    nodeGypTarVersion: nodeGypTarPkg.version,
    nodeGypVersion: nodeGypPkg.version,
    nodeGypInstallPath: path.join(path.dirname(nodeGypEntry), 'install.js'),
  };
}

test('app-builder-lib and node-gyp resolve tar 8.x and node-gyp uses the streamless input patch', () => {
  const {
    appBuilderTarPath,
    appBuilderTarVersion,
    nodeGypTarPath,
    nodeGypTarVersion,
    nodeGypVersion,
    nodeGypInstallPath,
  } = loadTarDeps();

  assert.equal(appBuilderTarVersion, '8.1.3');
  assert.equal(nodeGypTarVersion, '8.1.3');
  assert.equal(nodeGypTarPath, appBuilderTarPath);
  assert.ok(Number(appBuilderTarVersion.split('.')[0]) >= 8);

  // Review and retire patches/node-gyp@12.4.0.patch once upstream releases nodejs/node-gyp#3396.
  assert.equal(nodeGypVersion, '12.4.0');
  const installSource = fs.readFileSync(nodeGypInstallPath, 'utf8');
  assert.match(installSource, /\(source\)\s*=>\s*tar\.extract\(\{/);
  assert.match(installSource, /input:\s*source,/);
});

test('tar 8 supports app-builder-lib archive creation and file extraction calls', async () => {
  const { appBuilderTar } = loadTarDeps();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-compat-app-builder-'));

  try {
    const sourceDir = path.join(tmpDir, 'src');
    const extractDir = path.join(tmpDir, 'out');
    const archivePath = path.join(tmpDir, 'fixture.tar');

    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'hello.txt'), 'app-builder-lib tar v8 fixture\n');

    await appBuilderTar.create(
      {
        file: archivePath,
        portable: true,
        cwd: sourceDir,
        prefix: 'fixture',
      },
      ['.']
    );

    await appBuilderTar.extract({
      file: archivePath,
      cwd: extractDir,
      strip: 1,
    });

    assert.equal(
      fs.readFileSync(path.join(extractDir, 'hello.txt'), 'utf8'),
      'app-builder-lib tar v8 fixture\n'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tar 8 supports node-gyp patched streaming pipeline extraction via input option', async () => {
  const { nodeGypTar } = loadTarDeps();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-compat-node-gyp-'));

  try {
    const sourceDir = path.join(tmpDir, 'src');
    const extractDir = path.join(tmpDir, 'out');
    const archivePath = path.join(tmpDir, 'headers.tar.gz');

    fs.mkdirSync(path.join(sourceDir, 'include'), { recursive: true });
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'include', 'node.h'), '#define NODE_TEST 1\n');
    fs.writeFileSync(path.join(sourceDir, 'ignored.txt'), 'should be filtered out\n');

    await nodeGypTar.create(
      {
        file: archivePath,
        gzip: true,
        portable: true,
        cwd: sourceDir,
        prefix: 'node-v24.0.0',
      },
      ['.']
    );

    const warnings: Array<{ code: string; message: string }> = [];
    await pipeline(
      fs.createReadStream(archivePath),
      new PassThrough(),
      async (source: AsyncIterable<Uint8Array>) =>
        nodeGypTar.extract({
          input: source,
          strip: 1,
          cwd: extractDir,
          filter: (entryPath) => entryPath.endsWith('.h') || entryPath.endsWith('/'),
          onwarn: (code, message) => {
            warnings.push({ code, message });
          },
        })
    );

    assert.deepEqual(warnings, []);
    assert.equal(
      fs.readFileSync(path.join(extractDir, 'include', 'node.h'), 'utf8'),
      '#define NODE_TEST 1\n'
    );
    assert.equal(fs.existsSync(path.join(extractDir, 'ignored.txt')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
