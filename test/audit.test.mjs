/**
 * 审计用例：专挑边界与「脏输入」往死里打。
 *
 * 与 store.test.mjs 的分工：那份测正常路径，这份测「用户真的会遇到的破事」——
 * 坏 JSON、超大 body、畸形 URL、带令牌的页面、抽句子的垃圾输入、上限压到 1、并发写。
 *
 * 断言写的是「应该怎样」，跑之前先看它红在哪，改完再看它绿。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { createStore, extractPetNotes, extractRememberFacts, startServer } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'petmem-audit-'));
/** 每个用例块一个独立数据文件：否则上一块的条目会把计数断言全带歪。 */
let fileSeq = 0;
const nextFile = () => join(dir, `memories-${(fileSeq += 1)}.json`);

let failures = 0;
const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push(`  ✓ ${name}`);
  } catch (error) {
    failures += 1;
    results.push(`  ✗ ${name}\n      ${error?.message ?? error}`);
  }
}

/** 起一套 store + server，返回请求助手。 */
async function boot({ limit = 5, dialogLimit = 5, maxTextChars = 200, token = '', captureDialogs = true, file = nextFile() } = {}) {
  const store = createStore({ file, limit, dialogLimit, maxTextChars });
  store.load();
  const server = await startServer({
    store,
    host: '127.0.0.1',
    port: 0,
    token,
    captureDialogs,
    recallLimit: 5,
    logger: { info() {}, warn() {} },
  });
  const base = server.url;
  const call = async (path, init = {}) => {
    const response = await fetch(base + path, init);
    const text = await response.text();
    let json;
    try {
      json = text === '' ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: response.status, json, text, headers: response.headers };
  };
  return { store, server, base, call };
}

const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/* ------------------------------------------------------------ A 坏输入 */
{
  const { server, call } = await boot();
  await check('坏 JSON → 400 而不是 500', async () => {
    const res = await call('/memories', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
    assert.equal(res.status, 400, `实际 ${res.status} ${res.text}`);
  });
  await check('超大 body → 413', async () => {
    const res = await call('/memories', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(300 * 1024) }),
    });
    assert.equal(res.status, 413, `实际 ${res.status}`);
  });
  await check('畸形百分号转义 → 400', async () => {
    const res = await call('/memories/%E0%A4%A', { method: 'DELETE' });
    assert.equal(res.status, 400, `实际 ${res.status}`);
  });
  await check('未知路径 → 404 JSON', async () => {
    const res = await call('/nope');
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'not-found');
  });
  await check('不支持的 method → 405 或 404（不能 200）', async () => {
    const res = await call('/memories', { method: 'PUT', body: '{}' });
    assert.ok(res.status === 404 || res.status === 405, `实际 ${res.status}`);
  });
  await server.close();
}

/* ------------------------------------------------------------ B 上限压到 1 */
{
  const { server, store, call } = await boot({ limit: 1, dialogLimit: 1 });
  await check('上限 1：写两条只留最新', async () => {
    await call('/memories', json({ text: '第一条' }));
    const res = await call('/memories', json({ text: '第二条' }));
    assert.equal(res.status, 201);
    assert.deepEqual(res.json.evicted.length, 1);
    assert.equal(store.counts().facts, 1);
    const list = await call('/memories?pool=facts');
    assert.equal(list.json.items[0].text, '第二条');
  });
  await check('上限 1：调成 1 再调回 5 不清空', async () => {
    await call('/memories/config', json({ limit: 1, dialogLimit: 1 }));
    const res = await call('/memories/config', json({ limit: 50, dialogLimit: 200 }));
    assert.equal(res.status, 200);
    assert.equal(store.counts().facts, 1);
  });
  await check('上限非法值（0 / -3 / 字符串）被夹住而不是崩', async () => {
    const res = await call('/memories/config', json({ limit: 0, dialogLimit: 'abc' }));
    assert.equal(res.status, 200);
    assert.ok(res.json.limits.facts >= 1, `facts 上限 ${res.json.limits.facts}`);
    assert.ok(res.json.limits.dialogs >= 1);
  });
  await server.close();
}

/* ------------------------------------------------------------ C 令牌 */
{
  const { server, call } = await boot({ token: 's3cret' });
  await check('带令牌：无凭证 API → 401', async () => {
    const res = await call('/memories');
    assert.equal(res.status, 401);
  });
  await check('带令牌：错误凭证 → 401', async () => {
    const res = await call('/memories', { headers: { authorization: 'Bearer nope' } });
    assert.equal(res.status, 401);
  });
  await check('带令牌：正确 Bearer → 200', async () => {
    const res = await call('/memories', { headers: { authorization: 'Bearer s3cret' } });
    assert.equal(res.status, 200);
  });
  await check('带令牌：网页面板仍能打开（GET / 不被 401 挡）', async () => {
    const res = await call('/');
    assert.equal(res.status, 200, `实际 ${res.status}`);
    assert.ok(res.text.includes('记忆'), '页面内容不对');
  });
  await check('带令牌：页面里带上了令牌，页面自己取的请求才发得出去', async () => {
    const res = await call('/');
    assert.ok(res.text.includes('s3cret'), '页面没拿到令牌，面板会 401');
  });
  await check('带令牌：query 里的 token 也认（兜底通道）', async () => {
    const res = await call('/memories?token=s3cret');
    assert.equal(res.status, 200);
  });
  await server.close();
}

/* ------------------------------------------------------------ D 抽取的脏输入 */
await check('「这句话请你记住」不产生事实', () => {
  assert.deepEqual(extractRememberFacts('用户：这句话请你记住'), []);
});
await check('「帮我记住」后面没东西 → 不产生事实', () => {
  assert.deepEqual(extractRememberFacts('用户：帮我记住'), []);
});
await check('「把钥匙放玄关，记住」（动词在尾）仍能抽到', () => {
  const facts = extractRememberFacts('用户：把钥匙放玄关，记住');
  assert.deepEqual(facts, ['把钥匙放玄关']);
});
await check('「你记得我叫什么吗」是提问，不写事实', () => {
  assert.deepEqual(extractRememberFacts('用户：你记得我叫什么吗'), []);
});
await check('「不用记住这个」是否定，不写事实', () => {
  assert.deepEqual(extractRememberFacts('用户：不用记住这个'), []);
});
await check('桌宠「记忆：」行里的空内容不写', () => {
  assert.deepEqual(extractPetNotes('宠物：好\n记忆：'), []);
  assert.deepEqual(extractPetNotes('宠物：好\n记忆：的了'), []);
});
await check('抽出来的事实最多 3 条', () => {
  const many = '用户：记住第一件事是交房租。记住第二件事是买猫粮。记住第三件事是修水管。记住第四件事是剪头发。';
  assert.equal(extractRememberFacts(many).length, 3);
});

/* ------------------------------------------------------------ E 落盘 / 重开 */
{
  const file = nextFile();
  const { server, store, call } = await boot({ limit: 5, dialogLimit: 5, file });
  await call('/memories', json({ text: '要被记住的一条' }));
  await server.close();
  await check('重开 store 数据还在，上限跟着配置走', () => {
    const again = createStore({ file, limit: 5, dialogLimit: 5, maxTextChars: 200 });
    again.load();
    assert.equal(again.counts().facts, 1);
    assert.equal(again.list()[0].text, '要被记住的一条');
  });
  await check('文件被写坏 → 坏文件改名留档，从空库启动，不覆盖原件', () => {
    const before = readFileSync(file, 'utf8');
    writeFileSync(file, '{ 坏掉的 json', 'utf8');
    const broken = createStore({ file, limit: 5, dialogLimit: 5, maxTextChars: 200 });
    broken.load();
    assert.deepEqual(broken.counts(), { facts: 0, dialogs: 0 });
    // 坏文件必须留在磁盘上（改名成 *.corrupt-<时间戳>），否则用户攒的记忆就彻底没了
    const kept = readdirSync(dirname(file)).filter((n) => n.includes('memories') && n.includes('.corrupt-'));
    assert.equal(kept.length, 1, `没有留档：${JSON.stringify(readdirSync(dirname(file)))}`);
    assert.equal(readFileSync(join(dirname(file), kept[0]), 'utf8'), '{ 坏掉的 json');
    assert.equal(existsSync(file), false, '原文件名不该被立刻重建成空库');
    writeFileSync(file, before, 'utf8');
  });
  void store;
}

/* ------------------------------------------------------------ F 同 id 不串池 */
{
  const { server, store } = await boot({ limit: 10, dialogLimit: 10 });
  await check('id 够长且跨池不重复', async () => {
    const a = store.addFact({ text: '事实一' });
    const b = store.addDialog({ text: '对话一', sourceId: 's1' });
    assert.ok(a.record.id.length >= 12, `id 太短：${a.record.id}`);
    assert.notEqual(a.record.id, b.record.id);
    assert.equal(store.forget(a.record.id).text, '事实一');
    assert.equal(store.counts().facts, 0);
    assert.equal(store.counts().dialogs, 1);
  });
  await server.close();
}

/* ------------------------------------------------------------ G 并发写不丢条目 */
{
  const { server, store, call } = await boot({ limit: 500, dialogLimit: 500 });
  await check('20 条并发 POST 一条不丢', async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => call('/memories', json({ text: `并发-${i}` }))),
    );
    assert.equal(store.counts().facts, 20, `实际 ${store.counts().facts}`);
  });
  await check('20 条并发 capture 同样一条不丢', async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        call('/v1/sources/content', json({ content: `用户：并发对话 ${i}\n宠物：嗯`, source_id: `c${i}` })),
      ),
    );
    assert.equal(store.counts().dialogs, 20, `实际 ${store.counts().dialogs}`);
  });
  await server.close();
}

rmSync(dir, { recursive: true, force: true });

console.log(results.join('\n'));
console.log(failures === 0 ? '\nok: 审计用例全部通过' : `\n失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
