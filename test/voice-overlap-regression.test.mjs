/**
 * 回归：dsh-pet 在 chatWithPet 返回前就可能把 say 写进状态并开始播报，
 * /voice-event 的 start 会早于 voiceGate.arm 到达。不能用「从现在起等 start」，
 * 也不能把上一句同文语音的旧 end 当成这一句已经播完。否则两只桌宠会同时说话。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBroadcastManager, createDialogueManager, createStore, createVoiceGate } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'pet-memory-overlap-'));
const configFile = join(dir, 'main-config.jsonc');
writeFileSync(
  configFile,
  JSON.stringify({ voiceEnabled: true, pets: [{ id: 'main', name: '大肥鱼' }, { id: 'pet-2', name: '小肥鱼' }] }),
  'utf8',
);
process.env.DSH_PET_MAIN_CONFIG = configFile;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await sleep(5);
  }
  return false;
}
let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log('  ✓ ' + name);
  } catch (error) {
    failures += 1;
    console.error('  ✗ ' + name + '\n      ' + (error?.stack ?? error));
  }
}
const newStore = (tag) => {
  const store = createStore({ file: join(dir, `${tag}.json`), limit: 5, dialogLimit: 40, maxTextChars: 400 });
  store.load();
  return store;
};

await check('双宠闲聊：start 在 chatWithPet 返回前到达，也要等这一句 end 才生成下一句', async () => {
  const store = newStore('auto');
  const gate = createVoiceGate({ startGraceMs: 30, endTimeoutMs: 1500 });
  const calls = [];
  const replies = ['大肥鱼：小肥鱼，晚上好呀。', '小肥鱼：姐姐晚上好！'];
  const fakeChat = async (petId) => {
    calls.push(petId);
    const text = replies[calls.length - 1];
    // 模拟真实宿主：chatWithPet 内先 writePet('say')，渲染进程马上 emit start，然后 HTTP 才返回。
    gate.notify({ petId, kind: 'start', text, seq: 1 });
    return { ok: true, text };
  };
  const mgr = createDialogueManager({ store, logger: null, getChatWithPet: () => fakeChat, voiceGate: gate, isVoiceEnabled: () => true });
  mgr.start({ mode: 'auto', first: 'main', second: 'pet-2', turns: 2 });
  assert.equal(await until(() => mgr.snapshot().messages.length === 1), true);
  await sleep(80);
  assert.deepEqual(calls, ['main'], '第一句语音还没结束，不能提前让第二只开始生成/说话');
  assert.equal(mgr.snapshot().messages.length, 1);
  gate.notify({ petId: 'main', kind: 'end', text: replies[0], seq: 1 });
  assert.equal(await until(() => calls.length === 2), true, '第一句 end 后才轮到小肥鱼');
  gate.notify({ petId: 'pet-2', kind: 'end', text: replies[1], seq: 1 });
  assert.equal(await until(() => mgr.snapshot().status === 'done'), true, JSON.stringify(mgr.snapshot()));
  assert.equal(mgr.snapshot().messages.length, 2);
});

await check('双宠闲聊：上一场同文语音的旧 end 不能把新一句当作已经播完', async () => {
  const store = newStore('stale');
  const gate = createVoiceGate({ startGraceMs: 30, endTimeoutMs: 1500 });
  const text = '大肥鱼：晚安。';
  gate.notify({ petId: 'main', kind: 'start', text, seq: 1 });
  gate.notify({ petId: 'main', kind: 'end', text, seq: 1 });
  const calls = [];
  const fakeChat = async (petId) => {
    calls.push(petId);
    return { ok: true, text };
  };
  const mgr = createDialogueManager({ store, logger: null, getChatWithPet: () => fakeChat, voiceGate: gate, isVoiceEnabled: () => true });
  mgr.start({ mode: 'auto', first: 'main', second: 'pet-2', turns: 1 });
  assert.equal(await until(() => mgr.snapshot().messages.length === 1), true);
  await sleep(80);
  assert.deepEqual(calls, ['main'], '新一句的 start 还没到，旧 end 不算数');
  gate.notify({ petId: 'main', kind: 'start', text, seq: 2 });
  await sleep(80);
  assert.deepEqual(calls, ['main'], '新一句 start 后仍须等同一 seq 的 end');
  gate.notify({ petId: 'main', kind: 'end', text, seq: 2 });
  assert.equal(await until(() => mgr.snapshot().status === 'done'), true);
});

await check('小喇叭：start 早到 + 原文含 [记忆] 标记时，也按真实播报文本等到 end', async () => {
  const store = newStore('broadcast');
  const gate = createVoiceGate({ startGraceMs: 30, endTimeoutMs: 1500 });
  const calls = [];
  const raw = ['大肥鱼：好呀。[记忆：记下了]', '小肥鱼：我也好呀。'];
  const fakeChat = async (petId) => {
    calls.push(petId);
    const text = raw[calls.length - 1];
    // 渲染端念的是 say.text 原文（含标记）；气泡/短期记忆才剥掉标记。
    gate.notify({ petId, kind: 'start', text, seq: 1 });
    return { ok: true, text };
  };
  const mgr = createBroadcastManager({ store, logger: null, getChatWithPet: () => fakeChat, voiceGate: gate, isVoiceEnabled: () => true });
  mgr.start({ text: '小喇叭测试', petId: 'main' });
  assert.equal(await until(() => mgr.snapshot().messages.length === 2), true);
  assert.equal(mgr.snapshot().messages[1].text, '好呀。', '短期记忆/界面显示应剥掉 [记忆] 标记');
  await sleep(80);
  assert.deepEqual(calls, ['main'], '第一只的语音没结束前，小喇叭不能让第二只开口');
  gate.notify({ petId: 'main', kind: 'end', text: raw[0], seq: 1 });
  assert.equal(await until(() => calls.length === 2), true);
  gate.notify({ petId: 'pet-2', kind: 'end', text: raw[1], seq: 1 });
  assert.equal(await until(() => mgr.snapshot().status === 'done'), true, JSON.stringify(mgr.snapshot()));
});

await check('闸门：同一 seq 的 end 先到、迟到的 start 不能把它翻回“正在播”', async () => {
  const gate = createVoiceGate({ startGraceMs: 30, endTimeoutMs: 500 });
  const since = gate.mark('main');
  const v = gate.arm('main', { text: '补一句。', includeRecent: true, since });
  gate.notify({ petId: 'main', kind: 'end', text: '补一句。', seq: 7 });
  gate.notify({ petId: 'main', kind: 'start', text: '补一句。', seq: 7 });
  const outcome = await v.wait();
  assert.equal(outcome.reason, 'ended');
});

rmSync(dir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`\nFAILED ${failures} 组`);
  process.exit(1);
}
console.log('\nok: 语音早到/迟到竞态与双宠不叠音回归全部通过');
