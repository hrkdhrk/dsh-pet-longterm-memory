import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDshPetCompat, SUPPORTED_DSH_PET_VERSION } from '../dsh-pet-compat.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const quiet = { warn() {} };
let passed = 0;
function ok(name, fn) { fn(); passed++; console.log('  ✓ ' + name); }

ok('随包携带 dsh-pet 0.4.14 补丁器与界面素材', () => {
  for (const rel of ['dsh-pet-0.4.14/patch-memory.mjs', 'dsh-pet-0.4.14/patch-broadcast.mjs', 'dsh-pet-0.4.14/_broadcast_ui.js', 'dsh-pet-compat.js', 'dsh-pet-compat-cli.js', 'page.js', '使用说明.md']) {
    assert.equal(existsSync(join(root, rel)), true, rel);
  }
  assert.equal(SUPPORTED_DSH_PET_VERSION, '0.4.14');
});

ok('package.json 的 files 白名单包含运行所需文件', () => {
  const p = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(p.version, '1.1.0');
  for (const entry of ['index.js', 'page.js', 'dsh-pet-compat.js', 'dsh-pet-0.4.14/**', '使用说明.md', 'LICENSE']) assert.ok(p.files.includes(entry), entry);
});

ok('找不到桌宠目录时返回 pet-not-found 而不抛错', () => {
  const r = ensureDshPetCompat({ petDir: join(tmpdir(), 'definitely-no-such-dsh-pet-xyz'), logger: quiet, force: true });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'pet-not-found');
});

ok('dsh-pet 版本不匹配时拒绝修改且目标文件字节不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pet-compat-unsupported-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-pet', version: '9.9.9' }));
    mkdirSync(join(dir, 'lib'));
    writeFileSync(join(dir, 'lib', 'index.js'), 'ORIGINAL_SENTINEL');
    const r = ensureDshPetCompat({ petDir: dir, logger: quiet, force: true });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'unsupported-version');
    assert.equal(r.version, '9.9.9');
    assert.equal(readFileSync(join(dir, 'lib', 'index.js'), 'utf8'), 'ORIGINAL_SENTINEL');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

console.log(`ok: 可移植兼容层 ${passed} 组断言全部通过`);
