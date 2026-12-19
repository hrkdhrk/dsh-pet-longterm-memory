/**
 * 带令牌的临时服务：只给人工/浏览器验收用（`node test/token-server.mjs [port] [token]`）。
 *
 * 用来验证两件事：配了令牌以后（1）面板页面本身还能打开；（2）页面自己发出的请求带上了令牌，
 * 不会一进页面就 401。数据落在临时文件里，不碰真实记忆。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, startServer } from '../index.js';

const port = Number(process.argv[2] ?? 47124);
const token = String(process.argv[3] ?? 's3cret');

const file = join(mkdtempSync(join(tmpdir(), 'petmem-token-')), 'memories.json');
const store = createStore({ file, limit: 5, dialogLimit: 5, maxTextChars: 500 });
store.load();
store.addFact({ text: '带令牌的服务：面板应当能读到这一条', kind: 'fact' });

const server = await startServer({ store, host: '127.0.0.1', port, token, captureDialogs: true, recallLimit: 5 });
console.log(`listening ${server.url} token=${token} file=${file}`);
// startServer 会把 server unref 掉（插件里不该阻止宿主退出）；这个脚本没有别的活干，得自己挂住。
setInterval(() => {}, 1 << 30);
