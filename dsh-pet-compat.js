/**
 * dsh-pet 兼容层：随插件分发已适配版本的 UI/宿主补丁，安装后自动、幂等地应用。
 * 只适配实测版本 0.4.14；其他版本明确拒绝，修改前由两个子补丁保留 .bak。
 */
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve, basename } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const SUPPORTED_DSH_PET_VERSION = '0.4.14';
const here = dirname(fileURLToPath(import.meta.url));
const cache = new Map();

function isPetDir(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === 'dsh-pet'; } catch { return false; }
}

/** 优先找与拓展插件同一个 profile 的 dsh-pet，再回落到环境变量和默认 profiles。 */
export function findDshPetDir(explicit = '') {
  if (explicit) return resolve(String(explicit));
  if (process.env.DSH_PET_DIR) return resolve(process.env.DSH_PET_DIR);
  let at = resolve(here);
  for (;;) {
    for (const candidate of [join(at, 'dsh-pet'), join(at, 'node_modules', 'dsh-pet')]) {
      if (isPetDir(candidate)) return candidate;
    }
    const parent = dirname(at);
    if (parent === at) break;
    at = parent;
  }
  const profiles = join(homedir(), '.dsh', 'profiles');
  if (existsSync(profiles)) {
    for (const name of readdirSync(profiles)) {
      const candidate = join(profiles, name, 'node_modules', 'dsh-pet');
      if (isPetDir(candidate)) return candidate;
    }
  }
  return null;
}

function runNode(script, args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(), error: result.error?.message ?? '' };
}

/**
 * 确保已安装的 dsh-pet 应用本项目功能补丁。返回稳定报告；永不抛出到宿主。
 * 首次应用后若宿主当前会话已加载旧的 dsh-pet 模块，需重启 DSH 一次让宿主侧补丁生效。
 */
export function ensureDshPetCompat({ petDir = '', logger = console, force = false } = {}) {
  const dir = findDshPetDir(petDir);
  if (!dir || !isPetDir(dir)) return { ok: false, status: 'pet-not-found', message: '未找到 dsh-pet 安装目录；请在配置中设置 petDir 或环境变量 DSH_PET_DIR。' };
  let canonical = dir;
  try { canonical = realpathSync(dir); } catch { /* 保留原路径 */ }
  if (!force && cache.has(canonical)) return cache.get(canonical);
  let report;
  try {
    const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    if (version !== SUPPORTED_DSH_PET_VERSION) {
      report = { ok: false, status: 'unsupported-version', version, petDir: dir, message: `本插件只适配 dsh-pet ${SUPPORTED_DSH_PET_VERSION}，当前是 ${version}；未改动任何文件。` };
    } else {
      const steps = [];
      const memory = runNode(join(here, 'dsh-pet-0.4.14', 'patch-memory.mjs'), ['--pet', dir]);
      steps.push({ name: 'memory-and-menus', status: memory.status, output: memory.output, error: memory.error });
      let broadcast = { status: 0, output: '', error: '' };
      if (memory.status === 0) broadcast = runNode(join(here, 'dsh-pet-0.4.14', 'patch-broadcast.mjs'), ['--pet', dir]);
      steps.push({ name: 'broadcast-ui', status: broadcast.status, output: broadcast.output, error: broadcast.error });
      const ok = memory.status === 0 && broadcast.status === 0;
      report = { ok, status: ok ? 'patched' : 'patch-failed', version, petDir: dir, steps, message: ok ? 'dsh-pet 兼容补丁已就绪。' : 'dsh-pet 补丁锚点不匹配，已停止；请查看日志与版本兼容说明。' };
    }
  } catch (error) {
    report = { ok: false, status: 'error', petDir: dir, message: String(error?.message ?? error) };
  }
  cache.set(canonical, report);
  if (logger?.warn && !report.ok) logger.warn(`[pet-longterm-memory] ${report.message}`);
  return report;
}
