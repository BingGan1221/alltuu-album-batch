import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { AUTH_FILE, INPUT_FILE, LOG_DIR, OUTPUT_FILE } from './paths.js';
import { readAlbumRows, readExistingResults, resultFromInput, writeResults } from './excel.js';

const args = parseArgs(process.argv.slice(2));
const dryRun = Boolean(args['dry-run']);
const limit = args.limit ? Number(args.limit) : null;
const inputFile = args.input ? path.resolve(args.input) : INPUT_FILE;
const outputFile = args.output ? path.resolve(args.output) : OUTPUT_FILE;

fs.mkdirSync(LOG_DIR, { recursive: true });

const rows = await readAlbumRows(inputFile);
const targetRows = Number.isFinite(limit) && limit > 0 ? rows.slice(0, limit) : rows;

console.log(`读取到 ${rows.length} 条相册创建记录。`);
for (const row of targetRows) {
  console.log(`${row.sourceRow}: ${row.albumName} (${row.startText} - ${row.endText})`);
}

if (dryRun) {
  console.log('dry-run 完成：未打开浏览器，未创建相册。');
  process.exit(0);
}

if (!fs.existsSync(AUTH_FILE)) {
  throw new Error(`找不到登录态：${AUTH_FILE}。请先运行 npm run login，并手动登录喔图。`);
}

const existingResults = await readExistingResults(outputFile);
const resultByAlbum = new Map(existingResults.map((row) => [String(row['相册名称'] || '').trim(), row]));
const results = [...existingResults];

const browser = await chromium.launch({ headless: false, slowMo: 120 });
const context = await browser.newContext({
  storageState: AUTH_FILE,
  permissions: ['clipboard-read', 'clipboard-write'],
  viewport: { width: 1440, height: 900 }
});
const page = await context.newPage();
page.setDefaultTimeout(15000);

try {
  await openWorkbench(page);

  for (let index = 0; index < targetRows.length; index += 1) {
    const row = targetRows[index];
    const existing = resultByAlbum.get(row.albumName);
    if (existing && String(existing['状态']).includes('成功') && isValidInviteCode(existing['摄影师邀请码'])) {
      console.log(`跳过已成功：${row.albumName}`);
      continue;
    }

    console.log(`开始处理：${row.albumName}`);
    try {
      const albumIdN = await createOneAlbum(page, row);
      const invitePage = await context.newPage();
      invitePage.setDefaultTimeout(15000);
      let inviteCode = '';
      try {
        inviteCode = await copyPhotographerInviteCode(invitePage, albumIdN);
      } finally {
        await invitePage.close().catch(() => {});
      }
      await enablePostBeforeReview(page, albumIdN);
      const result = resultFromInput(row, '成功', inviteCode, '');
      upsertResult(results, result);
      resultByAlbum.set(row.albumName, result);
      await writeResults(results, outputFile);
      console.log(`完成：${row.albumName}，邀请码：${inviteCode || '(未识别)'}`);
    } catch (error) {
      const screenshot = path.join(LOG_DIR, `${safeFileName(row.albumName)}-${Date.now()}.png`);
      await page.screenshot({ path: screenshot, fullPage: true }).catch(() => {});
      const message = `${error.message}；截图：${screenshot}`;
      const result = resultFromInput(row, '失败', '', message);
      upsertResult(results, result);
      resultByAlbum.set(row.albumName, result);
      await writeResults(results, outputFile);
      console.error(`失败：${row.albumName}。${message}`);
      await pauseForHumanIfRisk(page);
    }

    if ((index + 1) % 5 === 0 && index + 1 < targetRows.length) {
      const waitMs = randomInt(180000, 300000);
      console.log(`已处理 ${index + 1} 条，暂停 ${Math.round(waitMs / 1000)} 秒。`);
      await page.waitForTimeout(waitMs);
    } else {
      await page.waitForTimeout(randomInt(5000, 12000));
    }
  }
} finally {
  await context.storageState({ path: AUTH_FILE }).catch(() => {});
  await browser.close();
}

console.log(`批量任务结束，结果文件：${outputFile}`);

async function openWorkbench(page) {
  await page.goto('https://www.alltuu.com/personalWorkbench/albumList', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  await closeOverlays(page);
  await maybeClickByText(page, '收起帮助');
}

async function createOneAlbum(page, row) {
  await openWorkbench(page);

  const existingAlbumIdN = await getAlbumIdByName(page, row.albumName);
  if (existingAlbumIdN) {
    console.log(`已存在同名相册，尝试补取邀请码：${row.albumName}`);
    await page.goto(`https://www.alltuu.com/newWorkbench/${existingAlbumIdN}/setting/basicSetting`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => {});
    await closeOverlays(page);
    return existingAlbumIdN;
  }

  const albumIdN = await copyTemplateAlbum(page);
  await editAlbumInfo(page, row, albumIdN);
  return albumIdN;
}

async function copyTemplateAlbum(page) {
  let copiedAlbum = null;
  const responsePromise = page.waitForResponse(async (response) => {
    if (!response.url().includes('/album/base/copyAlbum/')) return false;
    const data = await response.json().catch(() => null);
    copiedAlbum = data?.d || null;
    return Boolean(copiedAlbum?.albumIdN);
  }, { timeout: 20000 });

  const template = page.getByText(/模板/).first();
  await template.waitFor({ state: 'visible' });
  await template.hover();
  await page.waitForTimeout(randomInt(800, 1800));
  await forceClick(page.getByText('复制', { exact: true }).first());
  await responsePromise;
  await closeCopySuccessModal(page);
  await closeExtraPages(page);
  await page.waitForTimeout(randomInt(3000, 7000));
  return copiedAlbum.albumIdN;
}

async function editAlbumInfo(page, row, albumIdN) {
  await page.goto(`https://www.alltuu.com/newWorkbench/${albumIdN}/setting/basicSetting`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  await closeOverlays(page);

  await fillAlbumTitle(page, row.albumName);
  await fillDateRange(page, row.startText, row.endText);
  await saveSettings(page);
}

async function enablePostBeforeReview(page, albumIdN) {
  await closeOverlays(page);
  let albumInfo = null;
  const albumInfoPromise = page.waitForResponse(async (response) => {
    if (!response.url().includes('/album/query/userAlbumInfo/')) return false;
    albumInfo = await response.json().catch(() => null);
    return Boolean(albumInfo?.d);
  }, { timeout: 20000 }).catch(() => null);

  await page.goto(`https://www.alltuu.com/newWorkbench/${albumIdN}/setting/interactiveMessageSetting`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  await albumInfoPromise;
  await closeOverlays(page);

  const functionId = albumInfo?.d?.atFrontFunctionDTOS
    ?.find((item) => item.functionType === 0)
    ?.functionIdN || null;

  const result = await page.evaluate(async ({ id, functionId }) => {
    const factory = await window.interactivePosting.get('./settingPcBootstrap');
    const mod = factory();
    return mod.saveInteractiveMessageHandle(functionId, 'AUDIT', '1', id, 0);
  }, { id: albumIdN, functionId });

  if (result?.e !== 0) {
    throw new Error(`设置互动留言先发后审失败：${result?.m || JSON.stringify(result)}`);
  }

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  const selectedAudit = await page.locator('.interactiveAudit-select .ant-select-selection-item, .ant-select-selection-item')
    .first()
    .innerText()
    .catch(() => '');
  if (!selectedAudit.includes('先发后审')) {
    throw new Error('互动留言审核方式未确认变更为先发后审');
  }
}

async function copyPhotographerInviteCode(page, albumIdN) {
  await dismissGuides(page);
  await page.goto(`https://www.alltuu.com/newWorkbench/${albumIdN}/setting/processSetting`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  await dismissGuides(page);
  await page.keyboard.press('Escape').catch(() => {});
  await closeAccountDropdown(page);

  let ownerList = null;
  const ownerListPromise = page.waitForResponse(async (response) => {
    if (!response.url().includes('/album/query/queryOwnerList/')) return false;
    const requestBody = response.request().postData() || '';
    if (!requestBody.includes(`albumIdN=${albumIdN}`) || !requestBody.includes('type=2')) return false;
    ownerList = await response.json().catch(() => null);
    return Boolean(ownerList);
  }, { timeout: 20000 });

  await clickTextByDom(page, '加摄影师');
  await ownerListPromise;

  const inviteCode = ownerList?.d?.proInvite || '';
  if (isValidInviteCode(inviteCode)) return inviteCode;
  throw new Error('未识别到摄影师邀请码');
}

function extractInviteCode(text) {
  const direct = text.match(/摄影师邀请码[:：]\s*([A-Za-z0-9_-]{4,})/);
  if (direct) return direct[1];
  const generic = text.match(/邀请码[:：]\s*([A-Za-z0-9_-]{4,})/);
  if (generic) return generic[1];
  const plainCode = String(text || '').trim();
  return isValidInviteCode(plainCode) ? plainCode : '';
}

function isValidInviteCode(value) {
  const code = String(value || '').trim();
  return /^[A-Za-z0-9_-]{4,12}$/.test(code) && /[A-Za-z]/.test(code);
}

async function getAlbumIdByName(page, albumName) {
  let albumList = null;
  const responsePromise = page.waitForResponse(async (response) => {
    if (!response.url().includes('/album/query/queryAlbumList/')) return false;
    const data = await response.json().catch(() => null);
    if (!data?.d?.list) return false;
    albumList = data.d.list;
    return true;
  }, { timeout: 15000 }).catch(() => null);

  await openWorkbench(page);
  await responsePromise;
  return albumList?.find((album) => album.title === albumName)?.albumIdN || null;
}

async function fillAlbumTitle(page, value) {
  const title = page.locator('textarea[placeholder*="活动名称"], textarea').nth(0);
  await title.waitFor({ state: 'visible' });
  await title.fill(value);
}

async function fillDateRange(page, startText, endText) {
  const start = page.locator('input[placeholder*="开始时间"], input.el-range-input').nth(0);
  const end = page.locator('input[placeholder*="结束时间"], input.el-range-input').nth(1);
  await start.waitFor({ state: 'visible' });
  await start.fill(startText.replaceAll('/', '.'));
  await end.fill(endText.replaceAll('/', '.'));
  await end.press('Enter').catch(() => {});
}

async function saveSettings(page) {
  await clickFirstVisible(page, [
    page.getByText('保存设置', { exact: true }),
    page.getByText('保存', { exact: true }),
    page.getByRole('button', { name: /保存/ })
  ]);
  await page.waitForTimeout(randomInt(1500, 3500));
}

async function closeOverlays(page) {
  const closeTexts = ['我知道了', '跳过', '关闭'];
  for (let pass = 0; pass < 4; pass += 1) {
    let clicked = false;
    for (const text of closeTexts) {
      const locator = page.getByText(text, { exact: true }).first();
      if (await locator.isVisible().catch(() => false)) {
        await locator.click({ force: true }).catch(() => {});
        await page.waitForTimeout(500);
        clicked = true;
      }
    }
    const closeIcon = page.locator('.ant-modal-close, .el-dialog__close, .el-icon-close, [aria-label="Close"]').first();
    if (await closeIcon.isVisible().catch(() => false)) {
      await closeIcon.click({ force: true }).catch(() => {});
      await page.waitForTimeout(500);
      clicked = true;
    }
    if (!clicked) break;
  }
}

async function dismissGuides(page) {
  await page.evaluate(() => {
    const selectors = [
      '.driver-overlay',
      '.driver-popover',
      '.driver-popover-arrow',
      '[class*="driver-overlay"]',
      '[class*="driver-popover"]'
    ];
    for (const selector of selectors) {
      document.querySelectorAll(selector).forEach((element) => element.remove());
    }
    document.body.style.pointerEvents = '';
    document.documentElement.style.pointerEvents = '';
    document.body.classList.forEach((className) => {
      if (className.includes('driver')) document.body.classList.remove(className);
    });
  }).catch(() => {});
}

async function closeAccountDropdown(page) {
  await page.evaluate(() => {
    const candidates = [...document.querySelectorAll('*')].filter((element) => {
      const text = element.textContent || '';
      const rect = element.getBoundingClientRect();
      return rect.width > 200
        && rect.height > 200
        && rect.left > window.innerWidth * 0.55
        && /个人资料|退出登录|我的云空间|开通会员/.test(text);
    });
    candidates.forEach((element) => element.remove());
  }).catch(() => {});
}

async function closeCopySuccessModal(page) {
  const modal = page.getByText('复制成功', { exact: true }).first();
  if (!await modal.isVisible({ timeout: 5000 }).catch(() => false)) return;

  const dontShowAgain = page.getByText('下次不再提醒', { exact: true }).first();
  if (await dontShowAgain.isVisible().catch(() => false)) {
    await dontShowAgain.click({ force: true }).catch(() => {});
    await page.waitForTimeout(300);
  }

  const acknowledge = page.getByText('我知道了', { exact: true }).first();
  if (await acknowledge.isVisible().catch(() => false)) {
    await acknowledge.click({ force: true });
  } else {
    await page.locator('.ant-modal-close, .el-dialog__close, [aria-label="Close"]').first().click({ force: true });
  }
  await page.waitForTimeout(800);
}

async function closeExtraPages(page) {
  for (const candidate of page.context().pages()) {
    if (candidate === page) continue;
    await closeCopySuccessModal(candidate).catch(() => {});
    await candidate.close().catch(() => {});
  }
}

async function clickPathByText(page, labels) {
  for (const label of labels) {
    await maybeClickByText(page, label);
    await page.waitForTimeout(randomInt(500, 1200));
  }
}

async function maybeClickByText(page, text) {
  const locators = [
    page.getByText(text, { exact: true }),
    page.getByRole('button', { name: new RegExp(text) }),
    page.getByRole('link', { name: new RegExp(text) })
  ];
  return clickFirstVisible(page, locators, false);
}

async function clickFirstVisible(page, locators, required = true) {
  for (const locator of locators) {
    const first = locator.first();
    if (await first.isVisible().catch(() => false)) {
      await forceClick(first);
      return true;
    }
  }
  if (required) throw new Error('找不到可点击元素');
  return false;
}

async function forceClick(locator) {
  await locator.waitFor({ state: 'attached' });
  await locator.evaluate((element) => {
    element.scrollIntoView({ block: 'center', inline: 'center' });
    element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, view: window }));
    element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, view: window }));
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
    element.click();
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
}

async function clickTextByDom(page, exactText) {
  const clicked = await page.evaluate((text) => {
    const isVisible = (element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== 'hidden'
        && style.display !== 'none'
        && rect.width > 0
        && rect.height > 0;
    };
    const candidates = [...document.querySelectorAll('button, span, div, a')]
      .filter((element) => element.textContent?.trim() === text && isVisible(element));
    const target = candidates
      .sort((a, b) => {
        const aArea = a.getBoundingClientRect().width * a.getBoundingClientRect().height;
        const bArea = b.getBoundingClientRect().width * b.getBoundingClientRect().height;
        return aArea - bArea;
      })[0];
    if (!target) return false;
    target.scrollIntoView({ block: 'center', inline: 'center' });
    for (const eventName of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      target.dispatchEvent(new MouseEvent(eventName, { bubbles: true, cancelable: true, view: window }));
    }
    return true;
  }, exactText);
  if (!clicked) throw new Error(`找不到可点击文本：${exactText}`);
}

async function clickCenter(page, locator) {
  await locator.waitFor({ state: 'visible' });
  const box = await locator.boundingBox();
  if (!box) throw new Error('目标元素没有可点击区域');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(80);
  await page.mouse.up();
}

async function pauseForHumanIfRisk(page) {
  const text = await page.locator('body').innerText().catch(() => '');
  if (/短信验证|异常登录|操作频繁|风控|安全验证|滑块验证/.test(text)) {
    console.error('检测到可能的验证或风控提示。请在浏览器中人工处理后重新运行。');
    throw new Error('检测到验证或风控提示，已停止批量任务');
  }
}

function upsertResult(results, result) {
  const albumName = result['相册名称'];
  const index = results.findIndex((item) => String(item['相册名称'] || '').trim() === albumName);
  if (index >= 0) results[index] = result;
  else results.push(result);
}

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) parsed[key] = true;
      else {
        parsed[key] = next;
        i += 1;
      }
    }
  }
  return parsed;
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function safeFileName(value) {
  return String(value).replace(/[\\/:*?"<>|]/g, '_');
}
