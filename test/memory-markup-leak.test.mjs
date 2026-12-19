/**
 * 回归：模型的内部记忆备注不是台词，不能出现在气泡、TTS 或双宠对话/短期记忆里。
 * 实测模型会写成「[记忆] 内容」（无冒号）；dsh-pet 原正则只认「[记忆:内容]」，导致整段被念出。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripMemoryMarkup } from '../index.js';

const dshPetIndex = join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-pet', 'lib', 'index.js');
const source = readFileSync(dshPetIndex, 'utf8');
const start = source.indexOf('const MEM_MARK =');
const end = source.indexOf('function memoryInstruction()', start);
assert.ok(start >= 0 && end > start, '桌宠宿主里应存在 extractChatMemory 的标记解析实现');
const extractChatMemory = new Function(source.slice(start, end) + '; return extractChatMemory;')();

const reply = '买回来了？行，那我看看鱼新不新鲜。';
const note = '主人买回了鱼，让我们自己去做，给小肥鱼那份我来管。';
for (const raw of [
  `${reply}\n\n[记忆] ${note}`,
  `${reply}\n\n[记忆：${note}]`,
  `${reply}\n\n[记忆:${note}]`,
]) {
  const got = extractChatMemory(raw);
  assert.equal(got.text, reply, '宿主应把备注从正文/TTS 文本中剥掉');
  assert.deepEqual(got.notes, [note], '被剥掉的备注仍应交给记忆捕获');
}
assert.deepEqual(extractChatMemory('只有正文，没有备注。'), { text: '只有正文，没有备注。', notes: [] });

assert.equal(stripMemoryMarkup(`${reply}\n\n[记忆] ${note}`), reply);
assert.equal(stripMemoryMarkup(`${reply} [记忆] ${note}`), reply);
assert.equal(stripMemoryMarkup(`${reply}\n[记忆：${note}]`), reply);
assert.equal(stripMemoryMarkup(`${reply}\n普通正文第二行`), `${reply}\n普通正文第二行`);

console.log('memory-markup-leak: 全部通过（宿主剥除 + 插件兜底）');
