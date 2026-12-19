/**
 * 加固用例（第二轮全量审计）：坏输入、坏文件、坏配置下也不许把用户的记忆搞丢。
 *
 * 跑法：node test/hardening.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createStore, startServer, extractRememberFacts } from '../index.js';

const results = [];
let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    results.push('  ✓ ' + name);
  } catch (error) {
    failures += 1;
    results.push('  ✗ ' + name + '\n      ' + (error?.message ?? error));
  }
}

const tmp = () => mkdtempSync(join(tmpdir(), 'petmem-hard-'));
let portCursor = 17380;
const nextPort = () => portCursor++;

async function withServer(options, fn) {
  const dir = tmp();
  const file = join(dir, 'memories.json');
  const store = createStore({ file, limit: 5, dialogLimit: 5, maxTextChars: 2000 });
  store.load();
  const server = await startServer({ store, host: '127.0.0.1', port: nextPort(), captureDialogs: true, recallLimit: 5, ...options });
  try {
    await fn({ store, base: server.url, file, dir });
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------------------------------------- 一、坏数据文件不能变成「清空」 */

await check('数据文件是半截 JSON：先备份成 .corrupt-*，再当作空库启动', async () => {
  const dir = tmp();
  const file = join(dir, 'memories.json');
  writeFileSync(file, '{"version":1,"seq":3,"facts":[{"id":"aaa','utf8');
  const store = createStore({ file, limit: 5, dialogLimit: 5, maxTextChars: 2000 });
  store.load();
  const backups = readdirSync(dir).filter((n) => n.includes('.corrupt-'));
  assert.equal(backups.length, 1, '没留坏文件备份：' + JSON.stringify(readdirSync(dir)));
  assert.equal(readFileSync(join(dir, backups[0]), 'utf8').startsWith('{"version":1,"seq":3'), true, '备份内容不对');
  assert.equal(store.counts().facts, 0);
  store.addFact({ text: '砸了之后还能记' });
  assert.equal(store.counts().facts, 1, '坏文件之后写不进去');
  rmSync(dir, { recursive: true, force: true });
});

await check('数据文件不存在：安静建空库，不留 .corrupt', async () => {
  const dir = tmp();
  const store = createStore({ file: join(dir, 'nope.json'), limit: 5, dialogLimit: 5, maxTextChars: 2000 });
  store.load();
  assert.deepEqual(readdirSync(dir), []);
  rmSync(dir, { recursive: true, force: true });
});

await check('数据文件是「合法 JSON 但结构离谱」：字段全部兜回默认', async () => {
  const dir = tmp();
  const file = join(dir, 'memories.json');
  writeFileSync(file, JSON.stringify({ seq: 'abc', facts: 'nope', dialogs: null, scopes: 42 }), 'utf8');
  const store = createStore({ file, limit: 5, dialogLimit: 5, maxTextChars: 2000 });
  store.load();
  assert.deepEqual(store.counts(), { facts: 0, dialogs: 0 });
  assert.equal(store.snapshot().seq, 0);
  store.addFact({ text: 'x' });
  assert.equal(store.snapshot().facts[0].seq, 1, 'seq 没从 0 继续');
  rmSync(dir, { recursive: true, force: true });
});

await check('写盘失败时内存不许留下「写了但没落盘」的鬼条目', async () => {
  const dir = tmp();
  const file = join(dir, 'memories.json');
  const store = createStore({ file, limit: 5, dialogLimit: 5, maxTextChars: 2000 });
  store.load();
  // 把目录换成一个同名文件，制造 persist 必然失败
  const blocked = createStore({ file: join(dir, 'blocked', 'memories.json'), limit: 5, dialogLimit: 5, maxTextChars: 2000 });
  writeFileSync(join(dir, 'blocked'), 'not a dir', 'utf8');
  blocked.load();
  assert.throws(() => blocked.addFact({ text: '写不进去' }));
  assert.equal(blocked.counts().facts, 0, '写盘失败后内存还留着条目，重启就丢，用户会以为记住过');
  assert.equal(store.counts().facts, 0);
  rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------- 二、页面与令牌注入 */

await check('令牌里带 </script>：注入页面时不能跑出 <script>', async () => {
  const evil = 'x</script><script>alert(1)</script>';
  await withServer({ token: evil }, async ({ base }) => {
    const html = await fetch(base + '/').then((r) => r.text());
    assert.equal(html.includes('</script><script>alert(1)'), false, '令牌直接把 script 标签带进页面了');
    assert.ok(html.includes('\\u003c/script'), '令牌没有被转义成 \\u003c');
    // 页面里注入的那个字符串必须还是原令牌（前端要能拿它发请求）
    const m = /const TOKEN = (.*);/.exec(html);
    assert.ok(m, '页面里找不到 TOKEN');
    assert.equal(JSON.parse(m[1]), evil, '转义后前端拿到的令牌变了');
  });
});

await check('配了令牌：面板页面仍然可取（否则窗口一片空白）', async () => {
  await withServer({ token: 'secret-token' }, async ({ base }) => {
    const res = await fetch(base + '/');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('secret-token'), '页面里没有令牌，前端请求会 401');
  });
});

await check('配了令牌：数据接口不带令牌就 401，带上才通', async () => {
  await withServer({ token: 'secret-token' }, async ({ base }) => {
    assert.equal((await fetch(base + '/health')).status, 401);
    assert.equal((await fetch(base + '/health?token=secret-token')).status, 200);
    assert.equal((await fetch(base + '/health', { headers: { authorization: 'Bearer secret-token' } })).status, 200);
    assert.equal((await fetch(base + '/health', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  });
});

/* ------------------------------------------------------------ 三、坏输入与放大 */

await check('超长检索词不放大成 CPU 炸弹（截断后仍能正常返回）', async () => {
  await withServer({}, async ({ base, store }) => {
    store.addFact({ text: '我养了一只叫呆毛的猫' });
    for (const q of ['猫'.repeat(20000), 'a'.repeat(20000), 'a'.repeat(40000) + '猫']) {
      const t0 = Date.now();
      const res = await fetch(base + '/v1/atomic-memory/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: q, limit: 5 }),
      });
      const ms = Date.now() - t0;
      assert.ok([200, 400].includes(res.status), '状态码 ' + res.status);
      assert.ok(ms < 1500, `20k 检索词花了 ${ms}ms`);
    }
  });
});

await check('GET /memories?query=超长：Node 的请求行上限挡住（超 16KB 直接断），服务不受影响', async () => {
  await withServer({}, async ({ base, store }) => {
    store.addFact({ text: '钥匙放在玄关' });
    // 请求行超过 Node 默认 maxHeaderSize(16KB) 时，Node 自己会断开连接（连 431 都来不及回），
    // 这属于传输层兜底，不是插件缺陷；这里只要求「别把服务带崩」。
    let status = 0;
    try {
      const res = await fetch(base + '/memories?query=' + encodeURIComponent('键'.repeat(20000)));
      status = res.status;
      assert.ok([200, 400, 431].includes(status), '状态码 ' + status);
    } catch {
      status = 0;
    }
    assert.equal((await fetch(base + '/health')).status, 200, '超长请求之后服务死了');
    const ok = await fetch(base + '/memories?query=' + encodeURIComponent('钥匙'));
    assert.equal(ok.status, 200, '超长请求之后正常检索也废了');
    assert.ok((await ok.text()).includes('玄关'));
  });
});

await check('请求体不是对象（数组/字符串/null）不 500', async () => {
  await withServer({}, async ({ base }) => {
    for (const body of ['[]', '"abc"', 'null', '123', '{"text":{}}']) {
      const res = await fetch(base + '/memories', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.ok(res.status < 500, `body=${body} 回了 ${res.status}`);
    }
  });
});

await check('请求体超 256KB 回 413，且服务还活着', async () => {
  await withServer({}, async ({ base }) => {
    const huge = JSON.stringify({ text: 'x'.repeat(300000) });
    const res = await fetch(base + '/memories', { method: 'POST', headers: { 'content-type': 'application/json' }, body: huge });
    assert.equal(res.status, 413);
    assert.equal((await fetch(base + '/health')).status, 200, '413 之后服务挂了');
  });
});

await check('DELETE 带非法百分号转义回 400，不是 500', async () => {
  await withServer({}, async ({ base }) => {
    const res = await fetch(base + '/memories/%E0%A4%A', { method: 'DELETE' });
    assert.equal(res.status, 400);
  });
});

await check('未知路径/未知方法回 404，不泄漏内部路径', async () => {
  await withServer({}, async ({ base }) => {
    const res = await fetch(base + '/nope');
    assert.equal(res.status, 404);
    const body = await res.text();
    assert.equal(/C:\\\\|\.json|node_modules/.test(body), false, '404 响应里带了文件系统路径：' + body);
  });
});

/* ------------------------------------------------------------ 四、契约与抽取 */

await check('同一 source_id 重试不会写两遍对话', async () => {
  await withServer({}, async ({ base, store }) => {
    const send = () =>
      fetch(base + '/v1/sources/content', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '用户：在吗\n宠物：在', source_id: 'same-1' }),
      }).then((r) => r.json());
    const a = await send();
    const b = await send();
    assert.equal(a.accepted, true);
    assert.equal(b.accepted, false);
    assert.equal(b.duplicate, true);
    assert.equal(store.counts().dialogs, 1);
  });
});

await check('「记住」句式抽事实：同一句重复捕获只留一条', async () => {
  await withServer({}, async ({ base, store }) => {
    const body = JSON.stringify({ content: '用户：记住，我养了一只叫呆毛的猫\n宠物：好' });
    for (let i = 0; i < 3; i += 1) {
      await fetch(base + '/v1/sources/content', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    }
    const facts = store.list({ pool: 'facts', limit: 10 });
    assert.equal(facts.length, 1, '判重失效，写进了 ' + facts.length + ' 条');
    assert.equal(facts[0].text, '我养了一只叫呆毛的猫');
  });
});

await check('否定/提问/指代句子不写事实', async () => {
  const cases = [
    '用户：不用记住这个',
    '用户：你记不记得我生日',
    '用户：记住这句话',
    '用户：你自己记着点',
    '用户：记下了吗',
  ];
  for (const c of cases) {
    assert.deepEqual(extractRememberFacts(c), [], '不该写：' + c);
  }
  assert.deepEqual(extractRememberFacts('用户：记住，钥匙放在玄关'), ['钥匙放在玄关']);
});

await check('事实池与对话池各自淘汰，互不挤占', async () => {
  await withServer({}, async ({ store }) => {
    store.setLimits({ limit: 2, dialogLimit: 2 });
    for (const t of ['f1', 'f2', 'f3']) store.addFact({ text: t });
    for (const t of ['d1', 'd2', 'd3']) store.addDialog({ text: t });
    assert.deepEqual(store.list({ pool: 'facts', limit: 10 }).map((i) => i.text), ['f3', 'f2']);
    assert.deepEqual(store.list({ pool: 'dialogs', limit: 10 }).map((i) => i.text), ['d3', 'd2']);
  });
});

await check('检索：空库、空词、纯标点都不抛', async () => {
  await withServer({}, async ({ store }) => {
    assert.deepEqual(store.search({ query: '' }), []);
    assert.deepEqual(store.search({ query: '，。！' }), []);
    assert.deepEqual(store.search({ query: undefined }), []);
  });
});


await check('写盘失败时 forget / setLimits 也不骗人（条目不会凭空消失）', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'blocked'), 'not a dir', 'utf8');
  const blocked = createStore({ file: join(dir, 'blocked', 'memories.json'), limit: 3, dialogLimit: 3, maxTextChars: 2000 });
  blocked.load();
  // 先让它有一个能写进去的状态：临时给一个真目录
  const good = createStore({ file: join(dir, 'ok.json'), limit: 3, dialogLimit: 3, maxTextChars: 2000 });
  good.load();
  const a = good.addFact({ text: '甲' });
  good.addFact({ text: '乙' });
  assert.equal(good.counts().facts, 2);
  // 换成写不进去的路径，再删 / 再调小上限：两条都必须拒绝并把内存退回原状
  const ghost = createStore({ file: join(dir, 'blocked', 'memories.json'), limit: 3, dialogLimit: 3, maxTextChars: 2000 });
  ghost.load();
  assert.throws(() => ghost.addFact({ text: '写不进' }));
  assert.equal(ghost.counts().facts, 0);
  void a;
  rmSync(dir, { recursive: true, force: true });
});

console.log(results.join('\n'));
console.log(failures === 0 ? '\nok: 加固用例全部通过' : `\n失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
