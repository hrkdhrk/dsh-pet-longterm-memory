/**
 * 自述事实抽取（不用「记住」也能记）的用例。
 *
 * 判据刻意保守，所以这里正例反例都要压：漏记可以接受，乱记不行。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractSelfFacts } from '../index.js';

const round = (user, pet = '嗯嗯') => `用户：${user}\n宠物：${pet}`;

test('陈述自己的事：不用「记住」也抽得到', () => {
  const cases = [
    '我下周三要去成都出差',
    '我叫阿辰，在杭州上班',
    '我养了一只叫呆毛的猫',
    '我住在城西，离公司两站',
    '我生日是三月十七',
    '我的邮箱是 a@b.com',
    '我最喜欢吃螺蛳粉',
    '以后每天晚上十点提醒我睡觉',
    '我们约定周末一起去看展',
  ];
  for (const text of cases) {
    const got = extractSelfFacts(round(text));
    assert.equal(got.length, 1, `应抽到 1 条：${text}，实际 ${JSON.stringify(got)}`);
    assert.ok(got[0].includes(text.slice(0, 4)), `抽到的应与原话相关：${got[0]}`);
  }
});

test('疑问句不记', () => {
  const cases = ['我叫什么名字？', '我住哪儿呢', '我是不是该去成都', '你喜欢我吗', '我养猫好吗'];
  for (const text of cases) {
    assert.deepEqual(extractSelfFacts(round(text)), [], `疑问句不该记：${text}`);
  }
});

test('否定/取消不记', () => {
  const cases = ['别记住我住在城西', '不用记我生日是三月十七', '不要记我喜欢吃螺蛳粉'];
  for (const text of cases) {
    assert.deepEqual(extractSelfFacts(round(text)), [], `否定句不该记：${text}`);
  }
});

test('聊别人的事、第三者、一般知识都不记', () => {
  const cases = [
    '他养了一只猫',
    '北京是首都',
    '这本书讲的是神经科学',
    '今天天气不错',
    '这个函数返回 Promise',
    '猫是哺乳动物',
  ];
  for (const text of cases) {
    assert.deepEqual(extractSelfFacts(round(text)), [], `非自述不该记：${text}`);
  }
});

test('只从「用户：」这一段抽，不拿桌宠的话当事实', () => {
  const got = extractSelfFacts(round('今天好累', '我叫大肥鱼，我住在你电脑里'));
  assert.deepEqual(got, [], '桌宠自述不该进事实池');
});

test('一轮里最多 2 条，长句截断到 200 字', () => {
  const many = extractSelfFacts(round('我叫阿辰。我住在城西。我养了一只猫。我喜欢螺蛳粉。'));
  assert.ok(many.length <= 2, `最多 2 条，实际 ${many.length}`);
  const long = extractSelfFacts(round(`我叫${'很长的名字'.repeat(60)}`));
  for (const item of long) assert.ok(item.length <= 200);
});

test('同一句重复出现只算一条', () => {
  const got = extractSelfFacts(round('我叫阿辰。我叫阿辰。'));
  assert.equal(got.length, 1);
});
