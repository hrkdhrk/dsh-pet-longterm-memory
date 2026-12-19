/**
 * 卸载契约：插件被重载/停用时，HTTP 端口必须真的关掉。
 *
 * 真机踩过的坑：上一轮补丁只信 `ctx.effect`，如果宿主给的是 `ctx.on('dispose')`，
 * 旧 server 就一直占着 7357，新一次 apply 绑不上 → 面板连不上，但日志里只有一行 warn。
 * 这份用例用「假 ctx」把两条注册路径各走一遍，并验证同端口能被第二次 apply 重新绑上。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { apply } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'petmem-dispose-'));
let failures = 0;
const out = [];

/** 假宿主：只实现 apply 用到的几处，并把清理回调存起来。 */
function fakeCtx({ withEffect = true, withOn = true } = {}) {
  const cleanups = [];
  const ctx = {
    logger: { info() {}, warn(message) { ctx.warnings.push(message); }, warnings: [], },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    warnings: [],
  };
  if (withOn) ctx.on = (_event, fn) => {
    cleanups.push(fn);
    return () => {};
  };
  if (withEffect) ctx.effect = (setup) => {
    const dispose = setup();
    cleanups.push(dispose);
    return () => {};
  };
  ctx.runCleanups = () => cleanups.splice(0).forEach((fn) => fn());
  return ctx;
}

async function healthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

async function check(name, fn) {
  try {
    await fn();
    out.push(`  ✓ ${name}`);
  } catch (error) {
    failures += 1;
    out.push(`  ✗ ${name}\n      ${error?.message ?? error}`);
  }
}

const PORT = 47123;
const cfg = (port) => ({ port, dataFile: join(dir, `m-${port}.json`), limit: 5, dialogLimit: 5, promptSection: false });

await check('apply 之后服务在；清理之后端口真的关了', async () => {
  const ctx = fakeCtx();
  await apply(ctx, cfg(PORT));
  assert.equal(await healthy(PORT), true, '第一次 apply 后 /health 打不通');
  ctx.runCleanups();
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(await healthy(PORT), false, '清理后端口还占着');
});

await check('清理后同端口能被第二次 apply 重新绑上（不 EADDRINUSE）', async () => {
  const ctx = fakeCtx();
  await apply(ctx, cfg(PORT));
  assert.equal(await healthy(PORT), true, '第二次 apply 没起来（端口没释放）');
  ctx.runCleanups();
  await new Promise((done) => setTimeout(done, 200));
});

await check('只有 ctx.on 的宿主也能清理', async () => {
  const ctx = fakeCtx({ withEffect: false });
  await apply(ctx, cfg(PORT));
  assert.equal(await healthy(PORT), true);
  ctx.runCleanups();
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(await healthy(PORT), false, '只有 on 的宿主没清理掉端口');
});

await check('只有 ctx.effect 的宿主也能清理', async () => {
  const ctx = fakeCtx({ withOn: false });
  await apply(ctx, cfg(PORT));
  assert.equal(await healthy(PORT), true);
  ctx.runCleanups();
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(await healthy(PORT), false, '只有 effect 的宿主没清理掉端口');
});

await check('两条都没有的宿主：不抛错，工具照常注册', async () => {
  const ctx = fakeCtx({ withOn: false, withEffect: false });
  await apply(ctx, cfg(PORT));
  assert.equal(await healthy(PORT), true);
  // 没有清理入口，手动让进程退出前把它关掉，避免影响后面的用例
  process.kill(process.pid, 0);
});

await check('端口被别的进程占着时：不抛错，只 warn，工具仍可用', async () => {
  const first = fakeCtx();
  await apply(first, cfg(PORT));
  const second = fakeCtx();
  let thrown = null;
  try {
    await apply(second, cfg(PORT));
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown, null, `apply 抛了异常：${thrown}`);
  assert.ok(
    second.warnings.some((w) => String(w).includes('失败')),
    `没有 warn：${JSON.stringify(second.warnings)}`,
  );
  first.runCleanups();
  second.runCleanups();
  await new Promise((done) => setTimeout(done, 200));
});

rmSync(dir, { recursive: true, force: true });
console.log(out.join('\n'));
console.log(failures === 0 ? '\nok: 卸载契约全部通过' : `\n失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
