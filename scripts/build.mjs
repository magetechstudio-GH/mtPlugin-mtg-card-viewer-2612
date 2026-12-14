import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPython } from '../plugins/mtg-card-viewer/core/vault_client.mjs';
import { ALLOWED_PLUGIN_FILES, loadExtraBlocklist, validateMarketplaceDir, validatePluginDir } from './validate.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PLUGIN_NAME = 'mtg-card-viewer';
const SRC_PLUGIN = join(ROOT, 'plugins', PLUGIN_NAME);
const SRC_MARKETPLACE_MANIFEST = join(ROOT, '.codebuddy-plugin', 'marketplace.json');
const DIST = join(ROOT, 'dist');
const EXCLUDED = new Set(['tests', '__pycache__', '.pytest_cache', '.DS_Store', '.git', 'node_modules']);

const filterCopy = target => {
  const leaf = target.slice(dirname(target).length + 1);
  return !EXCLUDED.has(leaf) && !/\.(pyc|pyo|tmp)$/.test(leaf) && !leaf.startsWith('._');
};

function createDeterministicZip(python, sourceDir, outZip) {
  const pyCode = `
import os, pathlib, sys, zipfile
src = pathlib.Path(sys.argv[1]).resolve()
out = pathlib.Path(sys.argv[2]).resolve()
FIXED_TIME = (2026, 1, 1, 0, 0, 0)
files = sorted(p for p in src.rglob("*") if p.is_file())
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for p in files:
        rel = p.relative_to(src).as_posix()
        info = zipfile.ZipInfo(rel, date_time=FIXED_TIME)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 3
        is_exec = bool(os.stat(p).st_mode & 0o111) and rel.endswith((".sh", ".py"))
        mode = 0o755 if is_exec else 0o644
        info.external_attr = ((0o100000 | mode) & 0xFFFF) << 16
        zf.writestr(info, p.read_bytes())
`;
  execFileSync(python.cmd, [...python.prefixArgs, '-c', pyCode, sourceDir, outZip]);
}

function verifyExtractedZip(python, zipPath, privateRules = []) {
  const extractDir = mkdtempSync(join(DIST, '.zip-verify-'));
  try {
    const pyCode = `
import pathlib, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    for info in zf.infolist():
        perm = (info.external_attr >> 16) & 0o777
        assert perm in (0o644, 0o755), f"Unexpected mode {oct(perm)} for {info.filename}"
        assert info.compress_type == zipfile.ZIP_DEFLATED, f"Uncompressed entry {info.filename}"
        assert not info.filename.startswith("__MACOSX"), f"Forbidden macOS metadata {info.filename}"
    zf.extractall(sys.argv[2])
`;
    execFileSync(python.cmd, [...python.prefixArgs, '-c', pyCode, zipPath, extractDir]);
    return validateMarketplaceDir(extractDir, { privateRules });
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

mkdirSync(DIST, { recursive: true });
if (lstatSync(DIST).isSymbolicLink()) throw new Error('dist 指向符号链接');
const staging = mkdtempSync(join(DIST, '.build-'));

try {
  const marketStage = join(staging, 'marketplace');
  const pluginStage = join(marketStage, 'plugins', PLUGIN_NAME);
  mkdirSync(join(marketStage, '.codebuddy-plugin'), { recursive: true });
  cpSync(SRC_MARKETPLACE_MANIFEST, join(marketStage, '.codebuddy-plugin', 'marketplace.json'), { verbatimSymlinks: true });
  let extraBlocklist = '';
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--extra-blocklist') extraBlocklist = process.argv[++i] || '';
  }
  const privateRules = loadExtraBlocklist(extraBlocklist);
  for (const rel of ALLOWED_PLUGIN_FILES) {
    const srcFile = join(SRC_PLUGIN, rel);
    const dstFile = join(pluginStage, rel);
    mkdirSync(dirname(dstFile), { recursive: true });
    cpSync(srcFile, dstFile, { verbatimSymlinks: true });
  }

  const { files, manifest } = validatePluginDir(pluginStage, { privateRules });
  validateMarketplaceDir(marketStage, { privateRules });

  for (const entry of ['mcp_server', 'manual_viewer']) {
    execFileSync(process.execPath, ['--check', join(pluginStage, 'server', entry + '.mjs')]);
  }
  const python = await detectPython();
  if (!python) throw new Error('构建语法检查与确定性打包需要 Python 3.10+');
  execFileSync(python.cmd, [
    ...python.prefixArgs, '-c',
    'import pathlib,sys; p=pathlib.Path(sys.argv[1]); compile(p.read_bytes(), p.name, "exec")',
    join(pluginStage, 'engine/mtg_cards.py'),
  ]);

  const zipName = `${PLUGIN_NAME}-marketplace-v${manifest.version}.zip`;
  const zipStage = join(staging, zipName);
  createDeterministicZip(python, marketStage, zipStage);
  verifyExtractedZip(python, zipStage, privateRules);

  const sha256 = createHash('sha256').update(readFileSync(zipStage)).digest('hex');

  const destMarket = join(DIST, 'marketplace');
  const destPlugin = join(DIST, PLUGIN_NAME);
  const destZip = join(DIST, zipName);
  const destSums = join(DIST, 'SHA256SUMS.txt');

  rmSync(destMarket, { recursive: true, force: true });
  rmSync(destPlugin, { recursive: true, force: true });
  renameSync(marketStage, destMarket);
  cpSync(join(destMarket, 'plugins', PLUGIN_NAME), destPlugin, { recursive: true, verbatimSymlinks: true });
  if (existsSync(destZip)) rmSync(destZip, { force: true });
  renameSync(zipStage, destZip);
  writeFileSync(destSums, `${sha256}  ${zipName}\n`, 'utf8');

  console.log(`构建通过：dist/marketplace & dist/${zipName}（${files} 个插件文件，SHA-256 ${sha256}）`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
