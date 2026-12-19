/**
 * 新功能验收：永久记忆（仅用户面板可增删/只读参考）、双桌宠直接对话、碎碎念进入短期记忆。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDialogueManager, createStore, recordWhisper, startServer, stripSpeakerPrefix } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'pet-memory-features-'));
const configFile = join(dir, 'main-config.jsonc');
writeFileSync(
  configFile,
  ['{', '  "pets": [', '    { "id": "main", "name": "大肥鱼" },', '    { "id": "pet-2", "name": "小肥鱼" },', '  ],', '}', ''].join('\n'),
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
const newStore = (tag, limit = 2, dialogLimit = 2) => {
  const store = createStore({ file: join(dir, `${tag}.json`), limit, dialogLimit, maxTextChars: 200 });
  store.load();
  return store;
};
const texts = (items) => items.map((i) => i.text);

await check('永久记忆：用户手写无限条、不淘汰、不挤占短期/长期，跨重启仍在', () => {
  const s = newStore('permanent', 1, 1);
  s.addFact({ text: '普通事实1', scopeId: 'A' });
  s.addFact({ text: '普通事实2', scopeId: 'A' });
  for (let i = 1; i <= 5; i += 1) s.addPermanent({ text: `永久 A-${i}`, tags: ['约定', String(i)], scopeId: 'A' });
  const r = s.addPermanent({ text: '永久 B-1', scopeId: 'B' });
  assert.equal(r.record.origin, 'user');
  assert.equal(r.record.kind, 'permanent');
  assert.deepEqual(texts(s.list({ pool: 'permanent', scopeId: 'A' })).sort(), ['永久 A-1', '永久 A-2', '永久 A-3', '永久 A-4', '永久 A-5']);
  assert.deepEqual(texts(s.list({ pool: 'permanent', scopeId: 'B' })), ['永久 B-1']);
  assert.equal(s.permanentCount('A'), 5);
  assert.equal(s.permanentCount(), 6);
  assert.deepEqual(s.counts('A'), { facts: 1, dialogs: 0 }, '永久条目不混进事实计数');
  assert.equal(s.list({ pool: 'facts', scopeId: 'A' })[0].text, '普通事实2', '永久不挤占事实上限');
  const dup = s.addPermanent({ text: '永久 A-1', scopeId: 'A' });
  assert.equal(dup.duplicate, true);
  assert.equal(s.permanentCount('A'), 5, '重复手写不重复存');
  s.setLimits({ limit: 3, dialogLimit: 1 });
  assert.equal(s.permanentCount('A'), 5, '调上限也不淘汰永久记忆');
  assert.equal(s.forget(s.list({ pool: 'permanent', scopeId: 'A' })[0].id), undefined, '普通 forget 碰不到永久池');
  const reloaded = createStore({ file: join(dir, 'permanent.json'), limit: 3, dialogLimit: 1, maxTextChars: 200 });
  reloaded.load();
  assert.equal(reloaded.permanentCount('A'), 5, '重读文件后永久记忆还在');
  assert.equal(reloaded.getPermanent(r.record.id).text, '永久 B-1');
  assert.equal(reloaded.search({ query: '永久', scopeId: 'B' }).some((h) => h.item.text === '永久 B-1'), true, '检索能看到本桌宠的永久记忆');
  assert.equal(reloaded.search({ query: '永久', scopeId: 'A' }).some((h) => h.item.text === '永久 B-1'), false, '看不到别只桌宠的永久记忆');
  const removed = reloaded.deletePermanent(r.record.id);
  assert.equal(removed.text, '永久 B-1');
  assert.equal(reloaded.permanentCount(), 5);
});

await check('碎碎念只进对应桌宠的短期对话池（带前缀、同事件不重复）', () => {
  const s = newStore('whisper', 5, 3);
  const mainScope = s.ensureScope({ title: 'dsh-pet:main', summary: '' }).scope_id;
  s.addDialog({ text: '用户：你好\n宠物：你好呀', scopeId: mainScope, sourceId: 'chat:1' });
  const event = { petId: 'pet-2', text: '今天窗外有好大一片云呀', kind: 'whisper', ts: 1766000000000 };
  const w = recordWhisper(s, event);
  assert.ok(w?.record?.id);
  assert.equal(w.record.text, '碎碎念：今天窗外有好大一片云呀');
  const pet2Scope = s.findScopeByTitle('dsh-pet:pet-2').scope_id;
  assert.equal(w.record.scopeId, pet2Scope);
  assert.equal(recordWhisper(s, event), undefined, '同一事件重放不重复写');
  assert.equal(s.counts(pet2Scope).dialogs, 1, '只写进小肥鱼的短期记忆');
  assert.equal(s.counts(mainScope).dialogs, 1, '大肥鱼不受影响');
  assert.equal(recordWhisper(s, { petId: 'pet-2', text: '   ' }), undefined);
});

await check('stripSpeakerPrefix 去掉模型自加的名字冒号前缀', () => {
  assert.equal(stripSpeakerPrefix('大肥鱼：哼，我才不理你。', '大肥鱼'), '哼，我才不理你。');
  assert.equal(stripSpeakerPrefix('小肥鱼: 姐姐好', '小肥鱼'), '姐姐好');
  assert.equal(stripSpeakerPrefix('【大肥鱼】今天吃什么', '大肥鱼'), '今天吃什么');
  assert.equal(stripSpeakerPrefix('  没有前缀  ', '大肥鱼'), '没有前缀');
});

await check('双宠对话：轮流发言、带上一句上下文、双方短期记忆都记全部气泡、长期/永久不动', async () => {
  const s = newStore('dialogue', 3, 20);
  const factsBefore = JSON.stringify(s.list({ pool: 'facts' }));
  const permBefore = JSON.stringify(s.list({ pool: 'permanent' }));
  const calls = [];
  const replies = ['大肥鱼：小肥鱼，今天乖不乖？', '小肥鱼：姐姐，我今天超乖的！', '大肥鱼：那就好，奖励你一条小鱼干。'];
  const fakeChat = async (petId, prompt, image, options) => {
    calls.push({ petId, prompt, image, options });
    return { ok: true, text: replies[calls.length - 1] };
  };
  const mgr = createDialogueManager({ store: s, logger: null, getChatWithPet: () => fakeChat });
  assert.equal(mgr.snapshot().status, 'idle');
  const firstSnapshot = mgr.start({ first: 'main', second: 'pet-2', topic: '今天的日常', turns: 3 });
  assert.equal(firstSnapshot.status, 'running');
  for (let i = 0; i < 100; i += 1) {
    if (mgr.snapshot().status !== 'running' && mgr.snapshot().status !== 'stopping') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const done = mgr.snapshot();
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.messages.length, 3);
  assert.deepEqual(done.messages.map((m) => m.speakerId), ['main', 'pet-2', 'main']);
  assert.equal(done.messages[0].text, '小肥鱼，今天乖不乖？', '前缀去掉后气泡更干净');
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.options && c.options.dialogue === true && c.image === undefined), '绝不走普通聊天记忆写入模式');
  assert.match(calls[0].prompt, /今天的日常/);
  assert.match(calls[1].prompt, /小肥鱼，今天乖不乖/);
  const mainScope = s.findScopeByTitle('dsh-pet:main').scope_id;
  const pet2Scope = s.findScopeByTitle('dsh-pet:pet-2').scope_id;
  const mainDialogs = s.list({ pool: 'dialogs', scopeId: mainScope, limit: 50 });
  const pet2Dialogs = s.list({ pool: 'dialogs', scopeId: pet2Scope, limit: 50 });
  assert.equal(mainDialogs.length, 3);
  assert.equal(pet2Dialogs.length, 3);
  assert.deepEqual(new Set(texts(mainDialogs)), new Set(['大肥鱼：小肥鱼，今天乖不乖？', '小肥鱼：姐姐，我今天超乖的！', '大肥鱼：那就好，奖励你一条小鱼干。']), '大肥鱼的短期记忆含双方气泡');
  assert.deepEqual(new Set(texts(pet2Dialogs)), new Set(texts(mainDialogs)), '小肥鱼的短期记忆也含双方气泡');
  assert.equal(JSON.stringify(s.list({ pool: 'facts' })), factsBefore, '对话绝不写长期事实');
  assert.equal(JSON.stringify(s.list({ pool: 'permanent' })), permBefore, '对话绝不碰永久记忆');
  assert.equal(s.permanentCount(), 0);
});

await check('双宠对话：手动停止不再继说；同一时间只能一场；失败给出错误状态', async () => {
  const s = newStore('dialogue-stop', 3, 20);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const slow = async () => { calls += 1; await gate; return { ok: true, text: '大肥鱼：说一半' }; };
  const mgr = createDialogueManager({ store: s, logger: null, getChatWithPet: () => slow });
  mgr.start({ first: 'main', second: 'pet-2', turns: 4 });
  await new Promise((r) => setTimeout(r, 15));
  assert.throws(() => mgr.start({ first: 'main', second: 'pet-2', turns: 4 }), /进行中/);
  assert.equal(mgr.stop().status, 'stopping');
  release();
  await new Promise((r) => setTimeout(r, 30));
  const snap = mgr.snapshot();
  assert.equal(snap.status, 'stopped');
  assert.equal(calls, 1, '停止后不再请求下一回合');
  assert.equal(snap.messages.length, 0, '正在生成的半句不记入任何一方短期记忆');
  assert.equal(s.counts().dialogs, 0);
  const bad = createDialogueManager({ store: s, logger: null, getChatWithPet: () => async () => ({ ok: false, message: '余额不足' }) });
  bad.start({ first: 'main', second: 'pet-2', turns: 2 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bad.snapshot().status, 'error');
  assert.match(bad.snapshot().error, /余额不足/);
  const same = createDialogueManager({ store: s, logger: null, getChatWithPet: () => async () => ({ ok: true, text: 'x' }) });
  assert.throws(() => same.start({ first: 'main', second: 'main' }), /两只不同/);
  const missing = createDialogueManager({ store: s, logger: null, getChatWithPet: () => undefined });
  assert.throws(() => missing.start({ first: 'main', second: 'pet-2' }), /还没就绪/);
});

await check('HTTP：永久记忆必须带面板口令；模型工具/普通接口写不进、删不掉；对话接口同样受控', async () => {
  const s = newStore('http', 5, 20);
  let calls = 0;
  const fakeChat = async (petId, prompt) => {
    calls += 1;
    return { ok: true, text: petId === 'main' ? '大肥鱼：妹妹今天想聊什么？' : '小肥鱼：想听姐姐讲故事！' };
  };
  const server = await startServer({ store: s, host: '127.0.0.1', port: 0, token: '', captureDialogs: true, recallLimit: 3, logger: null, getChatWithPet: () => fakeChat, uiKey: 'test-panel-key' });
  const base = server.url;
  try {
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.permanent, 0);
    assert.deepEqual(health.features, ['permanent', 'dialogue', 'whisper-short-term', 'directive-relay']);
    assert.equal(JSON.stringify(health).includes('test-panel-key'), false, '口令不通过 /health 泄露');
    const addBody = JSON.stringify({ pet: 'main', text: '永远相信主人', tags: ['约定'] });
    let res = await fetch(base + '/memories/permanent', { method: 'POST', headers: { 'content-type': 'application/json' }, body: addBody });
    assert.equal(res.status, 403, '没有面板口令不能写永久记忆');
    res = await fetch(base + '/memories', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pet: 'main', kind: 'permanent', text: '伪装成永久' }) });
    assert.equal(res.status, 201);
    assert.equal(s.permanentCount(), 0, '普通 /memories 只能写进有上限的长期事实池');
    res = await fetch(base + '/v1/sources/content', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope_id: 'scope-main', source_id: 's1', content: '用户：把这条放进永久记忆\n宠物：好的' }) });
    assert.equal(res.status, 202);
    assert.equal(s.permanentCount(), 0, '桌宠捕获接口绝对写不进永久池');
    const ui = { 'content-type': 'application/json', 'x-petmem-ui': 'test-panel-key' };
    res = await fetch(base + '/memories/permanent', { method: 'POST', headers: ui, body: addBody });
    assert.equal(res.status, 201);
    const added = await res.json();
    assert.equal(added.permanent, 1);
    res = await fetch(base + '/memories/permanent', { method: 'POST', headers: ui, body: addBody });
    assert.equal((await res.json()).duplicate, true, '面板重复提交也不重复写');
    assert.equal(s.permanentCount(), 1);
    const list = await (await fetch(base + '/memories?pool=permanent&pet=main')).json();
    assert.equal(list.permanent, 1);
    assert.equal(list.items[0].text, '永远相信主人');
    assert.equal(list.items[0].origin, 'user');
    const listOther = await (await fetch(base + '/memories?pool=permanent&pet=pet-2')).json();
    assert.equal(listOther.permanent, 0, '永久记忆也按桌宠隔离');
    res = await fetch(base + '/memories/' + added.id, { method: 'DELETE' });
    assert.equal(res.status, 403, '没有面板口令删不了永久记忆');
    assert.equal(s.permanentCount(), 1);
    const page = await (await fetch(base + '/')).text();
    assert.ok(page.includes('id="tab-permanent"') && page.includes('id="tab-dialogue"') && page.includes('id="dlgMessages"'), '永久记忆与只读对话日志页签都在');
    assert.equal(page.includes('id="startDialogue"'), false, '对话页签不再有手动开始控件（开关在桌宠右键菜单）');
    assert.ok(page.includes('test-panel-key'), '面板脚本带上了口令');
    assert.equal(page.includes('__PETMEM_UI_KEY__'), false, '占位符已被替换');
    // 对话：无口令不能发起/停止
    res = await fetch(base + '/dialogue/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ turns: 2 }) });
    assert.equal(res.status, 403);
    assert.equal((await (await fetch(base + '/dialogue')).json()).status, 'idle');
    res = await fetch(base + '/dialogue/start', { method: 'POST', headers: ui, body: JSON.stringify({ first: 'main', second: 'pet-2', turns: 2, topic: '睡前故事' }) });
    assert.equal(res.status, 200);
    let snap;
    for (let i = 0; i < 100; i += 1) {
      snap = await (await fetch(base + '/dialogue')).json();
      if (snap.status !== 'running' && snap.status !== 'stopping') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(snap.status, 'done');
    assert.equal(snap.messages.length, 2);
    assert.equal(calls, 2);
    const mainScope = s.findScopeByTitle('dsh-pet:main').scope_id;
    const pet2Scope = s.findScopeByTitle('dsh-pet:pet-2').scope_id;
    assert.equal(s.counts(mainScope).dialogs, 2, '双方短期记忆都已记录');
    assert.equal(s.counts(pet2Scope).dialogs, 2);
    assert.equal(s.permanentCount(), 1, '对话不动永久记忆');
    res = await fetch(base + '/memories/' + added.id, { method: 'DELETE', headers: { 'x-petmem-ui': 'test-panel-key' } });
    assert.equal(res.status, 200, '用户面板带口令可删永久记忆');
    assert.equal((await res.json()).permanent, 0);
  } finally {
    await server.close();
  }
});

rmSync(dir, { recursive: true, force: true });
process.stdout.write(out.join('\n') + '\n');
if (failures > 0) {
  console.error(`\nFAILED ${failures} 组`);
  process.exit(1);
}
console.log('\nok: 永久记忆 / 双桌宠对话 / 碎碎念入短期记忆 全部通过');
