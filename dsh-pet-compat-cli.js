#!/usr/bin/env node
/** 手动检查/应用 dsh-pet 兼容补丁：node dsh-pet-compat-cli.js [--pet <dsh-pet目录>] */
import { ensureDshPetCompat } from './dsh-pet-compat.js';
const i = process.argv.indexOf('--pet');
const petDir = i > 0 ? process.argv[i + 1] : '';
const report = ensureDshPetCompat({ petDir, logger: console, force: true });
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
