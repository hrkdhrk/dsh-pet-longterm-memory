/**
 * 多桌宠隔离：每只桌宠一份独立记忆、独立上限；查看/写入/工具调用都不串台。
 *
 * 背景：用户发现「所有桌宠点开查看记忆都是一个地方」——数据里其实已有 scope，
 * 但生成上限、列表、面板、工具都没按 scope 走。这份用例锁住修好后的行为。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, createStore, startServer } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'pet-memory-scope-'));
const configFile = join(dir, 'main-config.jsonc');
writeFileSync(
  configFile,
  [
    '// 测试用的桌宠配置（带注释和尾逗号，验证 JSONC 解析）',
    '{',
    '  "pets": [',
    '    { "id": "main", "name": "大肥鱼" },',
    '    { "id": "pet-2", "name": "小肥鱼" }, // 第二只',
    '  ],',
    '}',
    '',
  ].join('\n'),
  'utf8',
);
process.env.DSH_PET_MAIN_CONFIG = configFile;

let failures = 0;
const out = [];
async function check(name, fn) {
  try {
    await fn();
    out.push(`  ✓ ${name}`);
  } catch (error) {
    failures += 1;
    out.push(`  ✗ ${name}\n      ${error?.stack ?? error}`);
  }
}

const pathFor = (tag) => join(dir, `${tag}.json`);
function newStore(limit = 3, dialogLimit = 2, path = pathFor('store')) {
  const store = createStore({ file: path, limit, dialogLimit, maxTextChars: 200 });
  store.load();
  return store;
}
const texts = (items) => items.map((item) => item.text).sort();

await check('事实池上限按桌宠各算各的：A 写满只淘汰 A 最早的，不碰 B', async () => {
  const s = newStore(2, 2, pathFor('fifo-facts'));
  const a1 = s.addFact({ text: 'main-1', scopeId: 'A' });
  s.addFact({ text: 'main-2', scopeId: 'A' });
  const b1 = s.addFact({ text: 'pet2-1', scopeId: 'B' });
  s.addFact({ text: 'pet2-2', scopeId: 'B' });
  const a3 = s.addFact({ text: 'main-3', scopeId: 'A' });
  assert.deepEqual(a3.evicted.map((x) => x.id), [a1.record.id], 'A 满了只删 A 最早的 a1');
  assert.deepEqual(s.counts(), { facts: 4, dialogs: 0 }, '全局计数是各桌宠之和');
  assert.deepEqual(s.counts('A'), { facts: 2, dialogs: 0 });
  assert.deepEqual(s.counts('B'), { facts: 2, dialogs: 0 });
  assert.deepEqual(texts(s.list({ scopeId: 'A', pool: 'facts' })), ['main-2', 'main-3']);
  assert.deepEqual(texts(s.list({ scopeId: 'B', pool: 'facts' })), ['pet2-1', 'pet2-2']);
  const b3 = s.addFact({ text: 'pet2-3', scopeId: 'B' });
  assert.deepEqual(b3.evicted.map((x) => x.id), [b1.record.id], 'B 满了只删 B 最早的 b1');
  assert.deepEqual(texts(s.list({ scopeId: 'A', pool: 'facts' })), ['main-2', 'main-3'], 'B 的淘汰不得影响 A');
  const ev = s.addFact({ text: 'main-4', scopeId: 'A' }).evicted;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].text, 'main-2', 'A 再满一次淘汰 A 的下一条 main-2');
  assert.deepEqual(texts(s.list({ scopeId: 'B', pool: 'facts' })), ['pet2-2', 'pet2-3']);
});

await check('对话池上限也按桌宠各算各的，且不挤占事实池', async () => {
  const s = newStore(5, 2, pathFor('fifo-dialogs'));
  const a1 = s.addDialog({ text: 'A 第一轮', scopeId: 'A', sourceId: 'a1' });
  s.addDialog({ text: 'A 第二轮', scopeId: 'A', sourceId: 'a2' });
  s.addDialog({ text: 'B 第一轮', scopeId: 'B', sourceId: 'b1' });
  s.addDialog({ text: 'B 第二轮', scopeId: 'B', sourceId: 'b2' });
  assert.equal(a1.record.scopeId, 'A');
  const a3 = s.addDialog({ text: 'A 第三轮', scopeId: 'A', sourceId: 'a3' });
  assert.deepEqual(a3.evicted.map((x) => x.id), [a1.record.id]);
  assert.deepEqual(texts(s.list({ scopeId: 'A', pool: 'dialogs' })), ['A 第三轮', 'A 第二轮']);
  assert.deepEqual(texts(s.list({ scopeId: 'B', pool: 'dialogs' })), ['B 第一轮', 'B 第二轮']);
  assert.deepEqual(s.counts('A').dialogs, 2);
  assert.equal(s.counts('A').facts, 0);
});

await check('同一句话可以分别记在两只桌宠名下；同一只内仍判重', async () => {
  const s = newStore(5, 5, pathFor('dedupe'));
  assert.ok(s.addFact({ text: '用户喜欢猫', scopeId: 'A', dedupe: true }));
  assert.ok(s.addFact({ text: '用户喜欢猫', scopeId: 'B', dedupe: true }), '不同桌宠同文本互不判重');
  assert.equal(s.addFact({ text: '用户喜欢猫', scopeId: 'A', dedupe: true }), undefined, '同一只桌宠里重复写应判重');
  assert.ok(s.addDialog({ text: '用户：你好\n宠物：在', scopeId: 'A', sourceId: 'turn-1' }));
  assert.ok(s.addDialog({ text: '用户：你好\n宠物：在', scopeId: 'B', sourceId: 'turn-1' }), '同一 sourceId 在不同桌宠各记各的');
  assert.equal(s.addDialog({ text: '用户：你好\n宠物：在', scopeId: 'A', sourceId: 'turn-1' }), undefined);
  assert.equal(s.counts('A').facts, 1);
  assert.equal(s.counts('B').facts, 1);
  assert.equal(s.counts('A').dialogs, 1);
  assert.equal(s.counts('B').dialogs, 1);
});

await check('调小上限：每只桌宠各自保留最新 N 条，落盘一致', async () => {
  const p = pathFor('limits');
  const s = newStore(3, 3, p);
  for (const scope of ['A', 'B']) for (let i = 1; i <= 3; i += 1) s.addFact({ text: `${scope}${i}`, scopeId: scope });
  const evicted = s.setLimits({ limit: 1 });
  assert.equal(evicted.length, 4, '两只桌宠各淘汰 2 条');
  assert.deepEqual(texts(s.list({ pool: 'facts' })), ['A3', 'B3']);
  const again = newStore(1, 3, p);
  assert.deepEqual(texts(again.list({ pool: 'facts' })), ['A3', 'B3']);
  assert.equal(JSON.parse(readFileSync(p, 'utf8')).facts.length, 2);
});

await check('scopeStats 返回每只桌宠的条目数', async () => {
  const s = newStore(5, 5, pathFor('stats'));
  const sa = s.ensureScope({ title: 'dsh-pet:main', summary: 'x' });
  const sb = s.ensureScope({ title: 'dsh-pet:pet-2', summary: 'y' });
  assert.equal(s.ensureScope({ title: 'dsh-pet:main', summary: 'x' }).scope_id, sa.scope_id, '同标题复用');
  s.addFact({ text: 'main 的事', scopeId: sa.scope_id });
  s.addFact({ text: 'pet2 的事', scopeId: sb.scope_id });
  s.addDialog({ text: 'pet2 的话', scopeId: sb.scope_id, sourceId: 'x' });
  s.addFact({ text: 'pet2 的事二', scopeId: sb.scope_id });
  const stats = Object.fromEntries(s.scopeStats().map((row) => [row.scope_id, row]));
  assert.equal(stats[sa.scope_id].facts, 1);
  assert.equal(stats[sa.scope_id].dialogs, 0);
  assert.equal(stats[sb.scope_id].facts, 2);
  assert.equal(stats[sb.scope_id].dialogs, 1);
});

await check('HTTP：按 pet 读写互不串、概览带每只名字与计数', async () => {
  const s = newStore(5, 5, pathFor('http'));
  const server = await startServer({
    store: s,
    host: '127.0.0.1',
    port: 0,
    token: '',
    captureDialogs: true,
    recallLimit: 5,
    logger: { info() {}, warn() {} },
  });
  const call = async (path, init = {}) => {
    const res = await fetch(server.url + path, { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : undefined };
  };
  const addMain = await call('/memories', { method: 'POST', body: JSON.stringify({ text: '大肥鱼记得：主人喜欢喝拿铁', pet: 'main' }) });
  assert.equal(addMain.status, 201);
  assert.ok(addMain.body.scope, '应落到 main 的 scope');
  const addPet2 = await call('/memories', { method: 'POST', body: JSON.stringify({ text: '小肥鱼记得：主人周三有羽毛球课', pet: '小肥鱼' }) });
  assert.equal(addPet2.status, 201);
  assert.ok(addPet2.body.scope);
  assert.notEqual(addMain.body.scope, addPet2.body.scope, '两只桌宠必须是不同的 scope');

  const mainList = await call('/memories?pool=facts&pet=main');
  assert.deepEqual(texts(mainList.body.items), ['大肥鱼记得：主人喜欢喝拿铁']);
  assert.deepEqual(mainList.body.counts, { facts: 1, dialogs: 0 });
  const p2List = await call('/memories?pool=facts&pet=pet-2');
  assert.deepEqual(texts(p2List.body.items), ['小肥鱼记得：主人周三有羽毛球课']);
  assert.equal(p2List.body.scope, addPet2.body.scope);
  assert.equal(p2List.body.pets.length, 2);
  const byId = Object.fromEntries(p2List.body.pets.map((p) => [p.id, p]));
  assert.equal(byId.main.name, '大肥鱼');
  assert.equal(byId['pet-2'].name, '小肥鱼');
  assert.equal(byId.main.facts, 1);
  assert.equal(byId['pet-2'].facts, 1);
  assert.equal(byId['pet-2'].dialogs, 0);
  assert.equal(byId.main.dialogs, 0);

  const all = await call('/memories?pool=facts');
  assert.equal(all.body.counts.facts, 2, '不带 pet 仍是全库视图');
  assert.equal(all.body.items.length, 2);
  const ghost = await call('/memories?pool=facts&pet=ghost');
  assert.deepEqual(ghost.body.items, []);
  assert.deepEqual(ghost.body.counts, { facts: 0, dialogs: 0 });

  // 桌宠自己的采集：pet-2 的 scope 写入 → 只影响 pet-2
  const cap = await call('/v1/sources/content', {
    method: 'POST',
    body: JSON.stringify({ scope_id: addPet2.body.scope, source_id: 'turn-9', content: '用户：记住，我养了一只叫团子的猫\n宠物：记下了' }),
  });
  assert.equal(cap.status, 202);
  assert.equal(cap.body.remembered.length, 1);
  const p2After = await call('/memories?pool=all&pet=pet-2');
  assert.deepEqual(p2After.body.counts, { facts: 2, dialogs: 1 });
  const mainAfter = await call('/memories?pool=all&pet=main');
  assert.deepEqual(mainAfter.body.counts, { facts: 1, dialogs: 0 }, 'pet-2 的对话不得出现在 main 里');

  // 召回也按 scope 隔离
  const recall = await call('/v1/atomic-memory/search', { method: 'POST', body: JSON.stringify({ scope_id: addMain.body.scope, query: '团子 猫', limit: 5 }) });
  assert.equal(recall.body.hits.some((h) => h.memory.text.includes('团子')), false, 'main 不能召回 pet-2 的事');
  const recallMain = await call('/v1/atomic-memory/search', { method: 'POST', body: JSON.stringify({ scope_id: addMain.body.scope, query: '拿铁', limit: 5 }) });
  assert.ok(recallMain.body.hits.some((h) => h.memory.text.includes('拿铁')));

  // 页面：有桌宠切换器、按 pet 请求
  const page = await (await fetch(server.url + '/')).text();
  assert.ok(page.includes('id="pets"'), '页面应有桌宠切换条');
  assert.ok(page.includes('pet: pet.id'), '页面写入应带所选桌宠');
  await server.close();
});

await check('工具层：pet_memory_add/list 带 pet 参数按桌宠隔离', async () => {
  const tools = new Map();
  const cleanups = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (def) => { tools.set(def.name, def); return () => {}; } },
    systemPrompt: { section: () => () => {} },
    on: (_e, fn) => { cleanups.push(fn); return () => {}; },
  };
  await apply(ctx, { port: 47451, dataFile: pathFor('tools'), limit: 5, dialogLimit: 5, promptSection: false });
  try {
    const add = tools.get('pet_memory_add');
    const list = tools.get('pet_memory_list');
    assert.ok(add && list);
    const r1 = await add.execute({ pet: 'main', text: '大肥鱼这边记的偏好：茶叶蛋' });
    assert.equal(r1.ok, true);
    assert.equal(r1.pet, 'main');
    const r2 = await add.execute({ pet: 'pet-2', text: '小肥鱼这边记的偏好：无糖可乐' });
    assert.equal(r2.ok, true);
    assert.equal(r2.pet, 'pet-2');
    assert.ok(r2.text.includes('小肥鱼'));
    const l1 = await list.execute({ pet: 'main' });
    assert.equal(l1.items.length, 1);
    assert.ok(l1.items[0].text.includes('茶叶蛋'));
    const l2 = await list.execute({ pet: '小肥鱼' });
    assert.equal(l2.items.length, 1);
    assert.ok(l2.text.includes('无糖可乐'));
    assert.ok(l2.text.includes('事实 1/5'), '工具返回的计数应是这只自己的');
    const l3 = await list.execute({});
    assert.equal(l3.pet, 'main', '默认省略 pet 不报错，落到第一只桌宠');
    assert.ok(l3.text.includes('大肥鱼'), '省略 pet 默认看第一只（main）');
  } finally {
    cleanups.splice(0).forEach((fn) => { try { fn(); } catch { /* ignore */ } });
  }
});

rmSync(dir, { recursive: true, force: true });
console.log(out.join('\n'));
console.log(failures === 0 ? '\nok: 多桌宠隔离全部通过' : `\n失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
