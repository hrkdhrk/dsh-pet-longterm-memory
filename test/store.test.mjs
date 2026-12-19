import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, startServer } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'pet-memory-test-'));
const file = join(dir, 'memories.json');

function newStore(limit = 3, dialogLimit = 2, path = file) {
  const store = createStore({ file: path, limit, dialogLimit, maxTextChars: 200 });
  store.load();
  return store;
}

/** 每组用例一个独立数据文件，避免前一组残留的条目影响计数断言。 */
const pathFor = (tag) => join(dir, `${tag}.json`);

// 1. 事实池 FIFO：写满后删最早的一条
{
  const store = newStore(3);
  const a = store.addFact({ text: '用户喜欢吃辣' });
  store.addFact({ text: '用户养了一只叫团子的猫' });
  store.addFact({ text: '用户周一三五晚上健身' });
  assert.equal(store.counts().facts, 3);
  const d = store.addFact({ text: '用户的生日是 3 月 14 日' });
  assert.deepEqual(d.evicted.map((x) => x.id), [a.record.id], '应该淘汰最早那条');
  assert.equal(store.counts().facts, 3);
  const texts = store.list({ pool: 'facts' }).map((x) => x.text);
  assert.ok(!texts.includes('用户喜欢吃辣'), '被淘汰的那条不能再出现');
  assert.ok(texts.includes('用户的生日是 3 月 14 日'));
}

// 2. 落盘 + 重新载入后顺序不变
{
  const store = newStore(5);
  store.load();
  const before = store.list({ pool: 'facts' }).map((x) => x.text);
  const again = newStore(5);
  const after = again.list({ pool: 'facts' }).map((x) => x.text);
  assert.deepEqual(after, before);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(raw.version, 1);
}

// 3. 对话池独立计数，不挤占事实
{
  const store = newStore(2, 1, pathFor('t3'));
  store.addFact({ text: '事实 A' });
  store.addFact({ text: '事实 B' });
  const d1 = store.addDialog({ text: '第一轮对话', sourceId: 's1' });
  assert.ok(d1, '第一条对话应写入');
  const d2 = store.addDialog({ text: '第二轮对话', sourceId: 's2' });
  assert.equal(d2.evicted.length, 1, '对话池上限 1，应淘汰旧的');
  assert.equal(store.counts().facts, 2, '对话写入不得影响事实池');
  assert.equal(store.counts().dialogs, 1);
  assert.equal(d1.record.id, d2.evicted[0].id);
}

// 4. sourceId 去重：桌宠重试不会写两遍
{
  const store = newStore(5, 5, pathFor('t4'));
  assert.ok(store.addDialog({ text: '同样的内容', sourceId: 'dup' }));
  assert.equal(store.addDialog({ text: '同样的内容', sourceId: 'dup' }), undefined);
  assert.equal(store.counts().dialogs, 1);
}

// 5. 检索：中文二元组命中 + 相关度排序
{
  const store = newStore(10, 10, pathFor('t5'));
  store.addFact({ text: '用户住在杭州，喜欢喝手冲咖啡' });
  store.addFact({ text: '用户的猫叫团子，三岁' });
  store.addFact({ text: '无关的一条：周五交报告' });
  const hits = store.search({ query: '团子', limit: 3 });
  assert.ok(hits.length >= 1);
  assert.ok(hits[0].item.text.includes('团子'), '最相关的一条应排第一');
  assert.equal(store.search({ query: '咖啡', limit: 3 })[0].item.text.includes('咖啡'), true);
  assert.equal(store.search({ query: '完全不存在的词', limit: 3 }).length, 0);
}

// 6. 删一条 / 调小上限时按 FIFO 淘汰
{
  const store = newStore(2, 2, pathFor('t6'));
  const a = store.addFact({ text: '一' });
  store.addFact({ text: '二' });
  assert.ok(store.forget(a.record.id));
  assert.equal(store.counts().facts, 1);
  store.addFact({ text: '三' });
  store.addFact({ text: '四' });
  const evicted = store.setLimits({ limit: 1 });
  assert.equal(store.counts().facts, 1);
  assert.ok(evicted.length >= 1, '调小上限要删掉超出的条目');
}

// 7. HTTP：PowerContext 契约 + 管理端点
{
  const store = newStore(5, 5, pathFor('t7'));
  const server = await startServer({
    store,
    host: '127.0.0.1',
    port: 0,
    token: 'secret',
    captureDialogs: true,
    recallLimit: 5,
    logger: { info() {}, warn() {} },
  });
  const base = server.url;
  const call = async (path, init = {}) => {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret', ...(init.headers ?? {}) },
    });
    return { status: res.status, body: await res.json() };
  };

  assert.equal((await fetch(`${base}/health`)).status, 401, '带 token 时无授权应 401');
  const health = await call('/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.ok(health.body.evidenceHeader);

  const scope = await call('/v1/scopes', { method: 'POST', body: JSON.stringify({ title: 'dsh-pet' }) });
  assert.equal(scope.status, 200);
  assert.ok(scope.body.scope_id);
  const againScope = await call('/v1/scopes', { method: 'POST', body: JSON.stringify({ title: 'dsh-pet' }) });
  assert.equal(againScope.body.scope_id, scope.body.scope_id, '同一标题应复用 scope');
  const scopes = await call('/v1/scopes?query=dsh-pet&query_field=title');
  assert.equal(scopes.body.items.length, 1);

  const add = await call('/memories', {
    method: 'POST',
    body: JSON.stringify({ text: '用户更喜欢被叫小 Y', kind: 'preference', tags: ['称呼'] }),
  });
  assert.equal(add.status, 201);
  assert.ok(add.body.id);

  const recall = await call('/v1/atomic-memory/search', {
    method: 'POST',
    body: JSON.stringify({ scope_id: scope.body.scope_id, query: '小 Y 称呼', limit: 5 }),
  });
  assert.equal(recall.status, 200);
  assert.ok(recall.body.hits.length >= 1, '应召回刚写入的事实');
  assert.ok(recall.body.hits[0].memory.text.includes('小 Y'));

  const captured = await call('/v1/sources/content', {
    method: 'POST',
    body: JSON.stringify({ scope_id: scope.body.scope_id, source_id: 'turn-1', content: '今天聊了桌宠的记忆上限' }),
  });
  assert.equal(captured.status, 202);
  assert.equal(captured.body.accepted, true);
  const dup = await call('/v1/sources/content', {
    method: 'POST',
    body: JSON.stringify({ scope_id: scope.body.scope_id, source_id: 'turn-1', content: '今天聊了桌宠的记忆上限' }),
  });
  assert.equal(dup.body.duplicate, true, '同一 source_id 应判重');

  const topic = await call('/v1/topic-memory/search', { method: 'POST', body: JSON.stringify({ query: 'x' }) });
  assert.deepEqual(topic.body.hits, []);

  const config = await call('/memories/config', { method: 'POST', body: JSON.stringify({ limit: 1 }) });
  assert.equal(config.body.limits.facts, 1);

  const listed = await call('/memories?limit=5');
  assert.equal(listed.body.counts.facts, 1);

  const del = await call(`/memories/${add.body.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);

  await server.close();
}

// 8. 桌宠说「记住」要真落地：Capture 抽事实 + 判重 + 事实加权压过啰嗦对话
{
  const store = newStore(5, 5, pathFor('t8'));
  const server = await startServer({ store, host: '127.0.0.1', port: 0, token: '', promptSection: false, captureDialogs: true });
  const call = async (path, init) => {
    const res = await fetch(server.url + path, init);
    const text = await res.text();
    return { status: res.status, body: text === '' ? undefined : JSON.parse(text) };
  };
  const scope = await call('/v1/scopes', {
    method: 'POST',
    body: JSON.stringify({ title: 'dsh-pet:main', summary: 's' }),
  });
  const sid = scope.body.scope_id;

  const turn = (source_id, content) =>
    call('/v1/sources/content', {
      method: 'POST',
      body: JSON.stringify({ scope_id: sid, source_id, content }),
    });

  const first = await turn('t1', '用户：记住，我养了一只叫呆毛的猫\n宠物：行，记下了');
  assert.equal(first.body.remembered.length, 1, '「记住…」应抽出一条事实');
  assert.equal(store.counts().facts, 1);
  assert.equal(store.list({ pool: 'facts' })[0].text, '我养了一只叫呆毛的猫', '动词与逗号要去掉');

  const again = await turn('t2', '用户：记住，我养了一只叫呆毛的猫\n宠物：又记一遍');
  assert.equal(again.body.remembered.length, 0, '同一句事实不该重复记');

  const question = await turn('t3', '用户：你还记得呆毛吗\n宠物：记得');
  assert.equal(question.body.remembered.length, 0, '反问不是写入请求');

  const negated = await turn('t4', '用户：不用记住这个\n宠物：好');
  assert.equal(negated.body.remembered.length, 0, '否定句不该写');

  // 事实加权：又长又相关的对话原文不该把短事实挤出召回
  store.addDialog({ text: '用户：呆毛的猫粮放哪了 宠物：' + '袋子在厨房柜子最上层靠左边那个位置放着'.repeat(3), scopeId: sid, sourceId: 'big-1' });
  const hits = store.search({ query: '呆毛', limit: 2 });
  assert.equal(hits[0].item.kind, 'fact', '事实应排在同分对话之前');
  await server.close();
}

// 9. 「记住」的句式矩阵：该写的都写，反问/否定/无动词都不写
{
  const store = newStore(20, 20, pathFor('t9'));
  const server = await startServer({ store, host: '127.0.0.1', port: 0, token: '', promptSection: false, captureDialogs: true });
  const say = async (line) => {
    const res = await fetch(server.url + '/v1/sources/content', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope_id: 'sc1', source_id: 's' + Math.random(), content: '用户：' + line + '\n宠物：好' }),
    });
    const body = await res.json();
    return (body.remembered ?? []).length;
  };
  assert.equal(await say('记住，我养了一只叫呆毛的猫'), 1);
  assert.equal(await say('你把这事记一下：周五交报告'), 1);
  assert.equal(await say('以后都别忘了我喜欢冰美式'), 1);
  assert.equal(await say('长期记忆里记着我生日是 3 月 14 日'), 1);
  assert.equal(await say('你还记得呆毛吗'), 0, '反问不写');
  assert.equal(await say('不用记住这个'), 0, '否定不写');
  assert.equal(await say('你现在应该可以记了吧'), 0, '没有要求记住的动词就不写');
  // 疑问句只在问「记没记住」，剩下的残渣不能当事实（真实翻车：「你记下了吗」写进了「了吗」）
  assert.equal(await say('你记下了吗'), 0, '「了你」不能落成事实');
  assert.equal(await say('你记住了吗？'), 0);
  assert.equal(await say('记下了没有'), 0);
  assert.equal(await say('记住了没'), 0);
  assert.equal(await say('记下了，明天下午三点开会'), 1, '陈述句里的「了」要剥掉，实体要留下');
  assert.equal(await say('记住 3 月 14 日是我生日'), 1);
  const texts = store.list({ pool: 'facts' }).map((x) => x.text);
  assert.ok(texts.includes('我养了一只叫呆毛的猫'), '动词与标点要去掉');
  assert.ok(texts.includes('我喜欢冰美式'));
  assert.ok(texts.includes('明天下午三点开会'), '句首的「了，」要剥净');
  assert.ok(texts.includes('3 月 14 日是我生日'));
  assert.ok(!texts.some((t) => /^[了吗么呢吧啊呀]/.test(t)), '事实不该以语气词开头');
  assert.equal(store.counts().facts, 6);
  // 代词与指令句：句子里有动词但抽出来只剩「自己」，不是事实
  assert.equal(await say('你自己记着点'), 0, '指令句的代词不算事实');
  // 桌宠自己写下的「记忆：…」行：它没有工具调用，只能靠这个标记表态
  const petNote = await fetch(server.url + '/v1/sources/content', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope_id: 'sc1', source_id: 'p1', content: '用户：你自己记着点\n宠物：行，我记下了。\n记忆：呆毛是只猫' }),
  });
  const petBody = await petNote.json();
  assert.equal((petBody.remembered ?? []).length, 1, '桌宠的 [记忆:…] 要落成事实');
  assert.equal(store.counts().facts, 7);
  const petFact = store.list({ pool: 'facts' }).find((x) => x.text === '呆毛是只猫');
  assert.ok(petFact && petFact.tags.includes('from-pet'), '来源要标 from-pet');

  // 「记着点：…」——「点」和冒号是动词的尾巴，不是内容
  assert.equal(await say('记着点：我把钥匙放在玄关了'), 1, '「记着点：」也要能写');
  assert.ok(store.list({ pool: 'facts' }).some((x) => x.text === '我把钥匙放在玄关了'), '「点：」要剥净');

  // 面板：GET / 出 HTML，GET /health 仍是 JSON
  const page = await fetch(server.url + '/');
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.ok((await page.text()).includes('长期记忆'));
  const health = await (await fetch(server.url + '/health')).json();
  assert.equal(health.ok, true);
  await server.close();
}

rmSync(dir, { recursive: true, force: true });

console.log('ok: 9 组测试全部通过（FIFO 淘汰 / 落盘 / 分池 / 去重 / 检索 / 调上限 / HTTP 契约 / 对话抽取事实 / 句式矩阵与面板 / 桌宠记忆行）');
