/**
 * 本轮验收：双宠闲聊开关（默认关 / 自然结束 / 硬上限 / 手动可停）+ 小喇叭群发（顺序 / 语音等待 / 双方短期记忆 / 无口令 403）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTO_DIALOGUE_MAX_TURNS, createBroadcastManager, createDialogueManager, createStore, createVoiceGate, startServer, stripMemoryMarkup } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'pet-memory-turn-'));
const configFile = join(dir, 'main-config.jsonc');
writeFileSync(
  configFile,
  JSON.stringify({ voiceEnabled: false, pets: [{ id: 'main', name: '大肥鱼', display: 'desktop' }, { id: 'pet-2', name: '小肥鱼', display: 'desktop' }] }),
  'utf8',
);
process.env.DSH_PET_MAIN_CONFIG = configFile;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeoutMs = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true;
    await sleep(5);
  }
  return false;
}
let failures = 0;
const out = [];
async function check(name, fn) {
  try {
    await fn();
    out.push('  ✓ ' + name);
  } catch (error) {
    failures += 1;
    out.push('  ✗ ' + name + '\n      ' + (error?.stack ?? error));
  }
}
const newStore = (tag) => {
  const store = createStore({ file: join(dir, `${tag}.json`), limit: 5, dialogLimit: 50, maxTextChars: 400 });
  store.load();
  return store;
};
const fake = (replies) => {
  const calls = [];
  const chat = async (petId, prompt, image, options) => {
    calls.push({ petId, prompt, options });
    const next = replies[Math.min(calls.length - 1, replies.length - 1)];
    return { ok: true, text: typeof next === 'function' ? next(calls.length - 1, petId) : next };
  };
  return { calls, chat };
};

await check('双宠闲聊：默认 idle；toggleAuto 打开 auto；模型 END / 重复 / 空回复都能自然结束', async () => {
  const s = newStore('auto-natural');
  const a = fake(['大肥鱼：今天天气真好呀。\n\n[记忆] 小肥鱼答应不烤鱼了。', '小肥鱼：是呀，适合出去走走。\n[记忆: 备注不该出现在气泡里]', '大肥鱼：那就这么定了，我们走吧。', '小肥鱼：[[END]]\n[记忆] 这句也不该泄漏']);
  const mgr = createDialogueManager({ store: s, logger: null, getChatWithPet: () => a.chat });
  assert.deepEqual(mgr.snapshot(), { status: 'idle', messages: [], mode: null, endReason: null }, '默认关');
  const run = mgr.toggleAuto();
  assert.equal(run.status, 'running');
  assert.equal(run.mode, 'auto');
  assert.equal(await until(() => !mgr.active()), true);
  const done = mgr.snapshot();
  assert.equal(done.status, 'done');
  assert.equal(done.endReason, 'natural');
  assert.equal(done.messages.length, 3);
  assert.deepEqual(done.messages.map((m) => m.speakerId), ['main', 'pet-2', 'main']);
  assert.deepEqual(done.messages.map((m) => m.text), ['今天天气真好呀。', '是呀，适合出去走走。', '那就这么定了，我们走吧。'], '模型误写的 [记忆] 行必须从气泡和短期记忆中剥掉');
  assert.ok(done.messages.every((m) => !m.text.includes('[记忆') && !m.text.includes('小肥鱼答应不烤鱼')));
  assert.equal(a.calls.length, 4, '收到 END 的那次也算模型调用');
  assert.match(a.calls[0].prompt, /\[\[END\]\]/, 'auto 提示词教模型用结束暗号');
  assert.ok(a.calls.every((c) => c.options?.dialogue === true));
  const mainScope = s.findScopeByTitle('dsh-pet:main').scope_id;
  const pet2Scope = s.findScopeByTitle('dsh-pet:pet-2').scope_id;
  assert.equal(s.counts(mainScope).dialogs, 3, '双方短期记忆都收 3 句');
  assert.equal(s.counts(pet2Scope).dialogs, 3);
  assert.equal(s.list({ pool: 'facts', scopeId: mainScope }).length, 0, '闲聊不自动写长期记忆');

  const b = fake(['大肥鱼：嗯。', '小肥鱼：好呀。', '大肥鱼：嗯。']);
  const rep = createDialogueManager({ store: newStore('auto-repeat'), logger: null, getChatWithPet: () => b.chat });
  rep.toggleAuto();
  assert.equal(await until(() => !rep.active()), true);
  assert.equal(rep.snapshot().endReason, 'repeat');
  assert.equal(rep.snapshot().messages.length, 2);

  const c = fake(['大肥鱼：你好呀。', '   ']);
  const emp = createDialogueManager({ store: newStore('auto-empty'), logger: null, getChatWithPet: () => c.chat });
  emp.toggleAuto();
  assert.equal(await until(() => !emp.active()), true);
  assert.equal(emp.snapshot().endReason, 'empty');
  assert.equal(emp.snapshot().messages.length, 1);
});

await check('双宠闲聊：没话可讲时硬上限 30 句；手动关可立刻停；开着时再开不重复启动', async () => {
  const s = newStore('auto-limit');
  const a = fake([(i, petId) => (petId === 'main' ? `大肥鱼：第${i}句新鲜话。` : `小肥鱼：第${i}句新鲜话。`)]);
  const mgr = createDialogueManager({ store: s, logger: null, getChatWithPet: () => a.chat });
  mgr.toggleAuto();
  assert.equal(await until(() => !mgr.active(), 5000), true);
  const done = mgr.snapshot();
  assert.equal(done.endReason, 'limit');
  assert.equal(done.messages.length, AUTO_DIALOGUE_MAX_TURNS);
  assert.equal(AUTO_DIALOGUE_MAX_TURNS, 30);
  assert.equal(a.calls.length, 30);
  const again = mgr.toggleAuto();
  assert.equal(again.status, 'running', '结束后再打开是全新一场');
  assert.equal(mgr.toggleAuto().mode, 'auto', '已开着再点返回当前');
  await until(() => mgr.snapshot().messages.length >= 1);

  let release;
  const gateP = new Promise((r) => { release = r; });
  const slow = async () => { await gateP; return { ok: true, text: '大肥鱼：慢一句。' }; };
  const m2 = createDialogueManager({ store: newStore('auto-stop'), logger: null, getChatWithPet: () => slow });
  m2.toggleAuto();
  assert.equal(m2.active(), true);
  const stopping = m2.toggleAuto(false);
  assert.equal(stopping.status, 'stopping');
  release();
  assert.equal(await until(() => !m2.active()), true);
  assert.equal(m2.snapshot().status, 'stopped');
});

await check('小喇叭：主人先发→当前宠物先说→另一只接着说；语音播完才轮到下一只，双方短期记忆一致', async () => {
  const s = newStore('broadcast');
  const a = fake(['大肥鱼：我看到主人的消息啦。\n[记忆] 这条不该进记录', '小肥鱼：我也看到啦！今晚一起吃饭。\n[记忆：这条也不该进记录]']);
  const gate = createVoiceGate({ startGraceMs: 500, endTimeoutMs: 2000 });
  // 这里单独给广播开闸用：测试里把 config 改成 voiceEnabled true 会影响其它用例，所以用 isVoiceEnabled 参数控制。
  const mgr = createBroadcastManager({ store: s, logger: null, getChatWithPet: () => a.chat, voiceGate: gate, isVoiceEnabled: () => true });
  assert.equal(mgr.snapshot().status, 'idle');
  const snap = mgr.start({ text: '今晚一起吃饭吗？', petId: 'main' });
  assert.equal(snap.status, 'running');
  assert.deepEqual(snap.participants.map((p) => p.id), ['main', 'pet-2']);
  assert.equal(await until(() => mgr.snapshot().messages.length === 2), true);
  await sleep(30);
  assert.deepEqual(a.calls.map((c) => c.petId), ['main'], '大肥鱼语音没播完，小肥鱼不能抢话');
  assert.match(a.calls[0].prompt, /主人：今晚一起吃饭吗？/);
  assert.equal(gate.notify({ petId: 'main', kind: 'start', text: '大肥鱼：我看到主人的消息啦。' }), true);
  await sleep(20);
  assert.equal(a.calls.length, 1);
  assert.equal(gate.notify({ petId: 'main', kind: 'end', text: '大肥鱼：我看到主人的消息啦。' }), true);
  assert.equal(await until(() => mgr.snapshot().messages.length === 3), true);
  assert.deepEqual(a.calls.map((c) => c.petId), ['main', 'pet-2']);
  assert.match(a.calls[1].prompt, /主人：今晚一起吃饭吗？/);
  assert.match(a.calls[1].prompt, /大肥鱼：我看到主人的消息啦/);
  assert.equal(gate.notify({ petId: 'pet-2', kind: 'start', text: '小肥鱼：我也看到啦！今晚一起吃饭。' }), true);
  assert.equal(gate.notify({ petId: 'pet-2', kind: 'end', text: '小肥鱼：我也看到啦！今晚一起吃饭。' }), true);
  assert.equal(await until(() => !mgr.active()), true);
  const done = mgr.snapshot();
  assert.equal(done.status, 'done');
  assert.deepEqual(done.messages.map((m) => m.role), ['user', 'pet', 'pet']);
  assert.deepEqual(done.messages.map((m) => m.speakerId), ['user', 'main', 'pet-2']);
  assert.deepEqual(done.messages.map((m) => m.text), ['今晚一起吃饭吗？', '我看到主人的消息啦。', '我也看到啦！今晚一起吃饭。']);
  const mainScope = s.findScopeByTitle('dsh-pet:main').scope_id;
  const pet2Scope = s.findScopeByTitle('dsh-pet:pet-2').scope_id;
  const m1 = s.list({ pool: 'dialogs', scopeId: mainScope, limit: 50 }).map((d) => d.text).reverse();
  const m2 = s.list({ pool: 'dialogs', scopeId: pet2Scope, limit: 50 }).map((d) => d.text).reverse();
  assert.deepEqual(m1, ['用户：今晚一起吃饭吗？', '大肥鱼：我看到主人的消息啦。', '小肥鱼：我也看到啦！今晚一起吃饭。']);
  assert.deepEqual(m2, m1, '两只桌宠的短期记忆里是同一份完整群发记录');
  assert.equal(s.list({ pool: 'facts', scopeId: mainScope }).length, 0);
});

await check('HTTP：/dialogue/toggle 与 /broadcast 都要求面板口令；空闲时关开关是空操作；小喇叭不带口令 403', async () => {
  const s = newStore('http-turn');
  const a = fake(['大肥鱼：在呢在呢。', '小肥鱼：我也听见啦。']);
  const server = await startServer({ store: s, host: '127.0.0.1', port: 0, token: '', captureDialogs: true, recallLimit: 3, logger: null, getChatWithPet: () => a.chat, uiKey: 'ui-turn-key' });
  const base = server.url;
  const ui = { 'x-petmem-ui': 'ui-turn-key', 'content-type': 'application/json' };
  try {
    let res = await fetch(base + '/dialogue/toggle', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 403);
    res = await fetch(base + '/broadcast', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hi' }) });
    assert.equal(res.status, 403);
    res = await fetch(base + '/broadcast/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 403);
    res = await fetch(base + '/dialogue/toggle', { method: 'POST', headers: ui, body: JSON.stringify({ enabled: false }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'idle', '默认关：空闲时关是空操作');
    res = await fetch(base + '/dialogue/toggle', { method: 'POST', headers: ui, body: '{}' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).mode, 'auto');
    assert.equal(await until(() => false, 30), false); // let run start
    for (let i = 0; i < 200; i += 1) {
      const snap = await (await fetch(base + '/dialogue')).json();
      if (snap.status !== 'running' && snap.status !== 'stopping') break;
      await sleep(10);
    }
    res = await fetch(base + '/broadcast', { method: 'POST', headers: ui, body: JSON.stringify({ text: '大家好呀', petId: 'main' }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'running');
    for (let i = 0; i < 200; i += 1) {
      const snap = await (await fetch(base + '/broadcast')).json();
      if (snap.status !== 'running' && snap.status !== 'stopping') break;
      await sleep(10);
    }
    assert.equal((await (await fetch(base + '/broadcast')).json()).status, 'done');
    const html = await (await fetch(base + '/')).text();
    assert.equal(html.includes('id="startDialogue"'), false);
    assert.ok(html.includes('id="dlgMessages"'));
    assert.ok(html.includes('ui-turn-key'));
  } finally {
    await server.close();
  }
});

await check('记忆标记清理：行内/换行/全半角冒号/普通文本', async () => {
  assert.equal(stripMemoryMarkup('你好\n[记忆] 备注'), '你好');
  assert.equal(stripMemoryMarkup('你好\n[记忆: 备注]'), '你好');
  assert.equal(stripMemoryMarkup('你好 [记忆：备注] 再见'), '你好再见');
  assert.equal(stripMemoryMarkup('普通一句话'), '普通一句话');
});

rmSync(dir, { recursive: true, force: true });
process.stdout.write(out.join('\n') + '\n');
if (failures > 0) {
  console.error(`\nFAILED ${failures} 组`);
  process.exit(1);
}
console.log('\nok: 双宠闲聊开关与小喇叭全部通过');
