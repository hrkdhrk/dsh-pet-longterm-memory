/**
 * 双桌宠对话等语音：每句必须收到该桌宠、该原文的 utterance end 后才进入下一轮。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDialogueManager, createStore, createVoiceGate, startServer } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'pet-memory-voice-'));
const configFile = join(dir, 'main-config.jsonc');
writeFileSync(
  configFile,
  JSON.stringify({ voiceEnabled: true, pets: [{ id: 'main', name: '大肥鱼', display: 'desktop' }, { id: 'pet-2', name: '小肥鱼', display: 'desktop' }] }),
  'utf8',
);
process.env.DSH_PET_MAIN_CONFIG = configFile;
let failures = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await sleep(5);
  }
  return false;
}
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
  const store = createStore({ file: join(dir, `${tag}.json`), limit: 5, dialogLimit: 20, maxTextChars: 400 });
  store.load();
  return store;
};

await check('闸门：没收到 end 不结束，错句/错宠物的 start/end 不算数', async () => {
  const gate = createVoiceGate({ startGraceMs: 500, endTimeoutMs: 1000 });
  const v = gate.arm('main', { text: '大肥鱼：你好' });
  let settled = false;
  const waiting = v.wait().then((result) => { settled = true; return result; });
  assert.equal(gate.notify({ petId: 'pet-2', kind: 'end', text: '大肥鱼：你好' }), false, '别只宠物的回执不算');
  assert.equal(gate.notify({ petId: 'main', kind: 'start', text: '大肥鱼：别的句子' }), false, '别的句子不算');
  assert.equal(gate.notify({ petId: 'main', kind: 'end', text: '大肥鱼：别的句子' }), false);
  assert.equal(gate.notify({ petId: 'main', kind: 'start', text: '大肥鱼：你好' }), true);
  await sleep(25);
  assert.equal(settled, false, 'start 之后必须等 end');
  assert.equal(gate.notify({ petId: 'main', kind: 'end', text: '大肥鱼：你好' }), true);
  const outcome = await waiting;
  assert.equal(outcome.reason, 'ended');
  assert.equal(outcome.heardStart, true);
  assert.equal(gate.pending(), 0);
});

await check('双宠对话：第一句播完前不发第二句、不显示第二条；两句依次结束后才完成', async () => {
  const store = newStore('dialogue-voice');
  const gate = createVoiceGate({ startGraceMs: 500, endTimeoutMs: 2000 });
  const calls = [];
  const replies = ['大肥鱼：小肥鱼，早呀。', '小肥鱼：姐姐早上好！', '大肥鱼：今天也要开心。'];
  const fakeChat = async (petId) => {
    calls.push(petId);
    return { ok: true, text: replies[calls.length - 1] };
  };
  const mgr = createDialogueManager({ store, logger: null, getChatWithPet: () => fakeChat, voiceGate: gate });
  const snap = mgr.start({ first: 'main', second: 'pet-2', turns: 3 });
  assert.equal(snap.status, 'running');
  assert.equal(await until(() => mgr.snapshot().messages.length === 1), true);
  await sleep(40);
  assert.deepEqual(calls, ['main'], '第一句语音还没结束，第二句不能生成');
  assert.equal(mgr.snapshot().messages.length, 1, '第二句不能提前弹出');
  assert.equal(gate.notify({ petId: 'main', kind: 'start', text: replies[0] }), true);
  await sleep(25);
  assert.deepEqual(calls, ['main'], '语音朗读中仍不能进下一轮');
  assert.equal(gate.notify({ petId: 'main', kind: 'end', text: replies[0] }), true);
  assert.equal(await until(() => mgr.snapshot().messages.length === 2), true);
  assert.deepEqual(calls, ['main', 'pet-2'], '播完后才轮到小肥鱼');
  await sleep(25);
  assert.equal(mgr.snapshot().messages.length, 2);
  assert.equal(gate.notify({ petId: 'pet-2', kind: 'start', text: replies[1] }), true);
  assert.equal(gate.notify({ petId: 'pet-2', kind: 'end', text: replies[1] }), true);
  assert.equal(await until(() => mgr.snapshot().messages.length === 3), true);
  assert.equal(gate.notify({ petId: 'main', kind: 'start', text: replies[2] }), true);
  assert.equal(gate.notify({ petId: 'main', kind: 'end', text: replies[2] }), true);
  assert.equal(await until(() => mgr.snapshot().status === 'done'), true);
  assert.equal(mgr.snapshot().messages.length, 3);
  assert.equal(calls.length, 3);
});

await check('手动停止会立刻取消语音等待，不再继续后续回合', async () => {
  const store = newStore('voice-cancel');
  const gate = createVoiceGate({ startGraceMs: 5000, endTimeoutMs: 5000 });
  let n = 0;
  const fakeChat = async () => { n += 1; return { ok: true, text: '大肥鱼：说到一半。' }; };
  const mgr = createDialogueManager({ store, logger: null, getChatWithPet: () => fakeChat, voiceGate: gate });
  mgr.start({ first: 'main', second: 'pet-2', turns: 4 });
  assert.equal(await until(() => mgr.snapshot().messages.length === 1), true);
  const t0 = Date.now();
  assert.equal(mgr.stop().status, 'stopping');
  assert.equal(await until(() => mgr.snapshot().status === 'stopped', 300), true);
  assert.ok(Date.now() - t0 < 300, '不用等 startGrace 或语音回执');
  await sleep(30);
  assert.equal(n, 1);
  assert.equal(mgr.snapshot().messages.length, 1);
  assert.equal(gate.pending(), 0);
});

await check('语音没开始（比如窗口隐藏/语音关闭）时按宽限期兜底放行，不会卡死', async () => {
  const store = newStore('voice-grace');
  const gate = createVoiceGate({ startGraceMs: 35, endTimeoutMs: 200 });
  let n = 0;
  const fakeChat = async () => { n += 1; return { ok: true, text: `第${n}句` }; };
  const mgr = createDialogueManager({ store, logger: null, getChatWithPet: () => fakeChat, voiceGate: gate });
  mgr.start({ first: 'main', second: 'pet-2', turns: 2 });
  assert.equal(await until(() => mgr.snapshot().status === 'done', 800), true);
  assert.equal(n, 2);
  assert.equal(mgr.snapshot().messages.length, 2);
  assert.equal(gate.pending(), 0);
});

await check('HTTP /voice-event：无需面板口令即可放行；对话只在语音 end 后推进', async () => {
  const store = newStore('voice-http');
  const gate = createVoiceGate({ startGraceMs: 800, endTimeoutMs: 3000 });
  const calls = [];
  const replies = ['大肥鱼：你好呀。', '小肥鱼：姐姐好。'];
  const fakeChat = async (petId) => { calls.push(petId); return { ok: true, text: replies[calls.length - 1] }; };
  const server = await startServer({ store, host: '127.0.0.1', port: 0, token: 'secret-token', captureDialogs: true, recallLimit: 3, logger: null, getChatWithPet: () => fakeChat, uiKey: 'k', voiceGate: gate });
  const base = server.url;
  try {
    let res = await fetch(base + '/dialogue/start', { method: 'POST', headers: { 'content-type': 'application/json', 'x-petmem-ui': 'k', authorization: 'Bearer secret-token' }, body: JSON.stringify({ first: 'main', second: 'pet-2', turns: 2 }) });
    assert.equal(res.status, 200);
    assert.equal(await until(() => calls.length === 1), true);
    let snap = await (await fetch(base + '/dialogue', { headers: { authorization: 'Bearer secret-token' } })).json();
    assert.equal(snap.messages.length, 1);
    await sleep(50);
    assert.equal(calls.length, 1, '未收到语音结束前不生成下一句');
    res = await fetch(base + '/voice-event', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ petId: 'main', kind: 'start', text: replies[0] }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).handled, true);
    await sleep(30);
    assert.equal(calls.length, 1);
    res = await fetch(base + '/voice-event', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ petId: 'main', kind: 'end', text: replies[0] }) });
    assert.equal((await res.json()).handled, true);
    assert.equal(await until(() => calls.length === 2), true);
    res = await fetch(base + '/voice-event', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ petId: 'pet-2', kind: 'start', text: replies[1] }) });
    assert.equal((await res.json()).handled, true);
    res = await fetch(base + '/voice-event', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ petId: 'pet-2', kind: 'end', text: replies[1] }) });
    assert.equal((await res.json()).handled, true);
    assert.equal(await until(() => calls.length === 2), true);
    for (let i = 0; i < 50; i += 1) {
      snap = await (await fetch(base + '/dialogue', { headers: { authorization: 'Bearer secret-token' } })).json();
      if (snap.status === 'done') break;
      await sleep(10);
    }
    assert.equal(snap.status, 'done');
    assert.equal(snap.messages.length, 2);
  } finally {
    await server.close();
  }
});

rmSync(dir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`\nFAILED ${failures} 组`);
  process.exit(1);
}
console.log('\nok: 语音读完再进下一轮对话 全部通过');
