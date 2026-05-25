import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright';
import { AUTH_FILE } from './paths.js';

const browser = await chromium.launch({ headless: false, slowMo: 80 });
const context = await browser.newContext();
const page = await context.newPage();

await page.goto('https://www.alltuu.com/', { waitUntil: 'domcontentloaded' });

console.log('浏览器已打开喔图官网。请手动完成登录，并进入能看到工作台/相册列表的页面。');
const rl = readline.createInterface({ input, output });
await rl.question('完成登录后，回到终端按 Enter 保存登录态...');
rl.close();

fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
await page.evaluate(() => {
  localStorage.removeItem('savePwd');
}).catch(() => {});
await context.storageState({ path: AUTH_FILE });
await browser.close();

console.log(`登录态已保存：${AUTH_FILE}`);
