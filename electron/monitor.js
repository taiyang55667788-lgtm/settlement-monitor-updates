const path = require('node:path');
const crypto = require('node:crypto');
const { BrowserWindow, session, nativeImage, net } = require('electron');
const { createWorker, PSM } = require('tesseract.js');
const { splitReportRows, parseSettlementTable, parseCrownGeneralAgentTable, parseCrownDashboardDetails, legacyAlertStep, agentPathKey, applySubagentAlertSteps, evaluateSubagentAlertLevels } = require('./report-parser');
const { ALERT_METRIC, alertLedgerKey, alertHistoryForPeriod, pendingAlertNotifications, recordAlertLevel, migrateZeroTierHistory, bufferedAlertLevel } = require('./alert-ledger');
const { accountSystemId, crownLoginEntry, metricForAccount, CROWN_URLS } = require('./monitor-systems');
const { PairingClient } = require('./pairing');
const { CommandReplies } = require('./command-replies');
const { sessionReason, telegramFault, finishDrawRead } = require('./status-detail');
const { loadLoginPage } = require('./login-page-load');
const { captureFailureScene, retainedScenes, sceneLoginReason } = require('./failure-scene');
const { captchaImageScript, refreshLoadedCaptcha } = require('./captcha-refresh');
const { guardSettlementDialogs, destroyMarketWindow, settlementDelay } = require('./settlement-dialog');
const { PROFIT_METRIC, profitMetric, historyFields, hasReminder, profitRequiredForPath, specialProfitPath, specialProfitOwner, reminderOwnerPath, displayProfitPath } = require('./agent-profit');
const { MAX_DESCENDANT_DEPTH } = require('./agent-depth');
const { importantBranch, addNoDataTargets, staleTargets, boundedOperation, NotificationOutbox } = require('./reliability');
const { CACHE_MS, scanState, branchHasTarget, priorityPaths, retryDelay, networkRecoveryDelay } = require('./continuous-monitor');
const { DirectReportReader, clearDirectSession } = require('./direct-report');
const { failureCategory, failedBranch, readSummary } = require('./runtime-health');
const { DRAW_POLL_MS, DRAW_READ_DELAY_MS, DRAW_STALE_MS, parseSettledDraw, parseReportSettlementDraw, parseDrawStateResponse, drawStateFailure, compareDrawId, observeSettledDraw } = require('./draw-trigger');
const {
  partitionForAccount,
  isRedirectAbort,
  isTransientScriptError,
  selectFastestRoute,
  loginSubmissionScript,
  loginPrefillScript,
  crownLoginSubmissionScript,
  crownLoginPrefillScript,
  selectCaptchaCandidateDetails,
  isCredentialFailure,
  isAmbiguousCredentialFailure,
  loginFailureScript,
} = require('./navigation');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function loginProbeFallback(error) {
  if (error.code === 'SESSION_CHECK_TIMEOUT' || error.code === 'READ_INTERRUPTED') throw error;
  return false;
}
function failureKind(error) {
  if (error?.code === 'LOGIN_REJECTED_AMBIGUOUS') return '登录校验未通过';
  if (error?.code === 'LOGIN_FORM_INVALID' || /LOGIN_FORM_INVALID/.test(error?.message || '')) return '登录表单校验';
  if (['CAPTCHA_IMAGE_LOAD_TIMEOUT', 'CAPTCHA_IMAGE_NOT_READY'].includes(error?.code)) return '网络或加载超时';
  if (isCredentialFailure(String(error?.message || error))) return '账号凭据';
  return failureCategory(error);
}

function compactUuid(id) {
  const hex = String(id || '').replace(/-/g, '');
  return /^[0-9a-f]{32}$/i.test(hex) ? Buffer.from(hex, 'hex').toString('base64url') : '';
}

function telegramQueryPanel() {
  return { inline_keyboard: [
    [{ text: '📋 状态', callback_data: 'q:status' }, { text: '🔄 刷新报表', callback_data: 'q:report' }],
    [{ text: '🏆 排行', callback_data: 'q:top' }, { text: '🧾 最近提醒', callback_data: 'q:alerts' }],
    [{ text: '👤 按账号刷新', callback_data: 'q:accounts' }],
  ] };
}

function telegramAccountPanel(pairingToken, accounts) {
  const device = compactUuid(String(pairingToken || '').split('.')[0]);
  if (!device) return null;
  const buttons = accounts.slice(0, 20).flatMap((account) => {
    const accountId = compactUuid(account.id);
    return accountId ? [{ text: `🔄 ${String(account.name || '未命名账号').slice(0, 48)}`, callback_data: `q:check:${device}:${accountId}` }] : [];
  });
  if (!buttons.length) return null;
  return { inline_keyboard: [
    ...Array.from({ length: Math.ceil(buttons.length / 2) }, (_, index) => buttons.slice(index * 2, index * 2 + 2)),
    [{ text: '📋 返回状态', callback_data: 'q:status' }],
  ] };
}

function telegramStatusLabel(status) {
  return ({ waiting: '等待首次读取', checking: '读取中', ok: '正常', triggered: '已触发提醒', partial: '部分完成', stale: '数据过期', recovering: '恢复中', manual: '需要手动处理', error: '读取失败' })[status] || String(status || '未知');
}
// 皇冠会在登录后的报表请求中拒绝 Electron 默认 UA；使用桌面 Chrome 标识，
// 与用户在 Chrome 中可正常查看盘口的环境保持一致。
const CROWN_BROWSER_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

function settlementWeekRange(now = new Date()) {
  const date = new Date(now);
  const day = date.getDay();
  const beforeMondayCutoff = day === 1 && date.getHours() < 7;
  date.setDate(date.getDate() - ((day + 6) % 7) - (beforeMondayCutoff ? 7 : 0));
  const format = (value) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  const start = format(date); date.setDate(date.getDate() + 6);
  return { start, end: format(date) };
}

function marketSchedule(now = new Date()) {
  const opening = new Date(now);
  opening.setHours(7, 0, 30, 0);
  const closed = now.getHours() === 6 || (now.getHours() === 7 && now < opening);
  return { closed, nextReadAt: opening.toISOString() };
}

function inQuietHours(policy, now = new Date()) {
  const start = String(policy?.quietStart || '');
  const end = String(policy?.quietEnd || '');
  if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end) || start === end) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  const minutes = (value) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  const from = minutes(start); const to = minutes(end);
  return from < to ? current >= from && current < to : current >= from || current < to;
}

function deltaHistoryForPeriod(history, period, metric) {
  return history?.period === period && history?.metric === metric && history.agents && typeof history.agents === 'object'
    ? history : { period, metric, agents: {} };
}

function captchaOcrVariants(image) {
  const size = image.getSize();
  const width = Math.max(180, size.width * 4);
  const height = Math.max(72, size.height * 4);
  const enlarged = image.resize({ width, height, quality: 'best' });
  const variants = [enlarged.toPNG()];
  const bitmap = enlarged.toBitmap();
  const presets = [
    { threshold: 118, inverted: false },
    { threshold: 145, inverted: false },
    { threshold: 172, inverted: false },
    { threshold: 145, inverted: true },
  ];
  for (const { threshold, inverted } of presets) {
    const processed = Buffer.from(bitmap);
    for (let offset = 0; offset + 3 < processed.length; offset += 4) {
      const brightness = (processed[offset] * 0.299) + (processed[offset + 1] * 0.587) + (processed[offset + 2] * 0.114);
      const blackOrWhite = brightness < threshold ? 0 : 255;
      const value = inverted ? 255 - blackOrWhite : blackOrWhite;
      processed[offset] = value;
      processed[offset + 1] = value;
      processed[offset + 2] = value;
    }
    variants.push(nativeImage.createFromBitmap(processed, { width, height, scaleFactor: 1 }).toPNG());
  }
  return variants;
}

function captchaFingerprint(image) {
  return crypto.createHash('sha256').update(image.toPNG()).digest('hex');
}

function jsString(value) {
  return JSON.stringify(String(value));
}

function crownReportPeriodScript() {
  return `(() => {
    const matches = [...(document.body.innerText || '').matchAll(/(\\d{4})\\/(\\d{1,2})\\/(\\d{1,2})\\s*~\\s*(\\d{4})\\/(\\d{1,2})\\/(\\d{1,2})/g)];
    const toDate = (year, month, day) => Date.UTC(Number(year), Number(month) - 1, Number(day));
    const match = matches.find(item => toDate(item[4], item[5], item[6]) - toDate(item[1], item[2], item[3]) === 6 * 86400000);
    if (!match) return null;
    const format = (year, month, day) => [year, month, day].map((part, index) => index ? String(part).padStart(2, '0') : part).join('-');
    return { start: format(match[1], match[2], match[3]), end: format(match[4], match[5], match[6]) };
  })()`;
}

async function waitUntil(win, test, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      if (await win.webContents.executeJavaScript(`Boolean(${test})`, true)) return true;
    } catch (error) {
      if (!isTransientScriptError(error)) lastError = error;
    }
    await sleep(400);
  }
  if (lastError) throw lastError;
  return false;
}

async function executePageAction(win, script) {
  try {
    const result = await win.webContents.executeJavaScript(script, true);
    if (result?.loginFormInvalid) throw Object.assign(new Error('登录表单字段或填写结果校验未通过，请盘内查看'), { code: 'LOGIN_FORM_INVALID' });
    return result;
  } catch (error) {
    if (isTransientScriptError(error)) return undefined;
    if (/Script failed to execute/i.test(error?.message || '') && win.webContents.isLoading()) return undefined;
    throw error;
  }
}

function liveFrames(win) {
  const mainFrame = win.webContents.mainFrame;
  return (mainFrame?.framesInSubtree || [mainFrame]).filter((frame) => frame && !frame.isDestroyed());
}

async function executeInFrames(win, script, accept = Boolean) {
  for (const frame of liveFrames(win)) {
    try {
      const result = await frame.executeJavaScript(script, true);
      if (accept(result)) return result;
    } catch (error) {
      if (!isTransientScriptError(error) && !frame.isDestroyed()) throw error;
    }
  }
  return undefined;
}

async function waitUntilAnyFrame(win, test, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await executeInFrames(win, `Boolean(${test})`).catch(() => false);
    if (found) return true;
    await sleep(400);
  }
  return false;
}

async function load(win, url) {
  let timeout;
  try {
    const navigation = win.loadURL(url);
    // 某些皇冠备用域名不会报错也不会完成加载。给每次跳转设上限，让调用方
    // 有机会改用下一个允许域名，不能让整次登录永远卡在“正在打开”。
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => {
        win.webContents.stop();
        reject(new Error(`网页加载超时：${url}`));
      }, 15000);
    });
    await Promise.race([navigation, deadline]);
  } catch (error) {
    if (!isRedirectAbort(error)) throw error;
    await new Promise((resolve) => {
      if (!win.webContents.isLoading()) return resolve();
      const timer = setTimeout(resolve, 12000);
      win.webContents.once('did-stop-loading', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    const finalUrl = win.webContents.getURL();
    if (!/^https?:\/\//i.test(finalUrl)) throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  await sleep(350);
}

class SiteClient {
  constructor(account, status) {
    this.account = account;
    this.status = status;
    this.metric = metricForAccount(account);
    this.window = null;
    this.ocr = null;
    this.ownsWindow = true;
    this.sessionCheckTimeoutMs = 5000;
    // A report page can occasionally stop responding while the site session is
    // otherwise healthy.  Keep this shorter than the whole-account watchdog so
    // one blocked report never consumes an entire automatic interval.
    this.reportReadTimeoutMs = 45000;
    this.cancelled = false;
  }

  async open() {
    this.status.stage = '正在初始化监控窗口';
    this.onProgress?.();
    const partition = partitionForAccount(this.account.id);
    const crown = accountSystemId(this.account) === 'crown';
    this.window = new BrowserWindow({
      // 皇冠首页会在 document.visibilityState 为 hidden 时延后创建报表卡片。
      // 第一次读取先让真实窗口完成渲染，成功后由 MonitorService 隐藏并复用它。
      show: crown,
      width: 1280,
      height: 900,
      webPreferences: {
        partition,
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await this.armSettlementDialogs();
    // All account partitions connect directly, independently of notification routing.
    // This changes only this app session, never the operating-system proxy or TUN.
    await this.window.webContents.session.setProxy({ mode: 'direct' });
    if (crown) {
      this.window.webContents.setUserAgent(CROWN_BROWSER_USER_AGENT);
    }
    this.window.webContents.setWindowOpenHandler(({ url }) => ({ action: 'deny' }));
  }

  async armSettlementDialogs() {
    this.dialogGuard = await guardSettlementDialogs(this.window, () => this.onSettlement?.());
  }

  async withDialogGuard(operation) {
    try { return await (this.dialogGuard ? this.dialogGuard.run(operation) : operation()); }
    catch (error) {
      if (error.code === 'SETTLEMENT_DIALOG_PENDING') {
        this.cancelled = true;
        this.disposeDirectReader();
        this.currentReportPath = null;
        if (this.window && !this.window.isDestroyed()) destroyMarketWindow(this.window);
      }
      throw error;
    }
  }

  async discoverAgentUrl() {
    if (accountSystemId(this.account) === 'crown') return this.account.navUrl;
    await this.rememberLoginScene();
    if (this.cancelled) throw Object.assign(new Error('读取已中断'), { code: 'READ_INTERRUPTED' });
    this.status.stage = '正在打开导航网址';
    await load(this.window, this.account.navUrl);
    this.status.stage = '正在填写安全码';
    const inputFound = await waitUntil(this.window, `document.querySelectorAll('input').length > 0`, 12000);
    if (!inputFound) throw new Error('导航页没有找到安全码输入框');
    await executePageAction(this.window, `(() => {
      const input = [...document.querySelectorAll('input')].find(el => !['button','submit','hidden'].includes(el.type));
      if (!input) throw new Error('没有安全码输入框');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, ${jsString(this.account.securityCode)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const controls = [...document.querySelectorAll('button, input[type=submit], a')];
      const submit = controls.find(el => /搜索一下|进入|提交|确定/.test(el.innerText || el.value || ''));
      if (!submit) throw new Error('没有安全码提交按钮');
      submit.click();
    })()`, true);
    const routeReady = await waitUntil(this.window, `/线路选择|代理线路/.test(document.body.innerText)`, 15000);
    if (!routeReady) throw new Error('安全码未通过或线路页加载超时');
    await waitUntil(this.window, `[...document.querySelectorAll('tr')].some(row => /代理线路/.test(row.innerText) && /\\d+\\s*ms/i.test(row.innerText))`, 15000);
    const routeRows = await this.window.webContents.executeJavaScript(`(() => [...document.querySelectorAll('tr')]
      .filter(row => /代理线路/.test(row.innerText))
      .map(row => ({ text: (row.querySelector('a')?.innerText || '').trim(), label: row.innerText })))()`, true);
    const { routes, selected } = selectFastestRoute(routeRows);
    if (!selected?.text) throw new Error('线路页没有可用的代理网址');
    this.status.routes = routes;
    this.status.routeSpeed = selected.speed < 99999 ? selected.speed : null;
    this.status.routeHost = new URL(selected.text).host;
    this.status.stage = `已选择最快线路 ${this.status.routeSpeed ?? '—'}ms`;
    return selected.text;
  }

  async isLoggedIn() {
    if (this.cancelled) throw Object.assign(new Error('读取已中断'), { code: 'READ_INTERRUPTED' });
    const win = this.window;
    // executeJavaScript can remain pending on a new window with no loaded document.
    const url = win.webContents.getURL?.();
    if (url === '' || url === 'about:blank') return false;
    let timer;
    try {
      return await Promise.race([
        this.readLoginState(win),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('登录会话检查超时（页面无响应）'), { code: 'SESSION_CHECK_TIMEOUT' })), this.sessionCheckTimeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async readLoginState(win) {
    if (accountSystemId(this.account) === 'crown') {
      return Boolean(await executeInFrames(win, `Boolean(document.querySelector('#left_dsearch_user_type, #date_div_600, #dashboard_main, .dashboard_main, #data_right_scroll, .data_right_scroll')) || /绩效概况/.test(document.body.innerText)`));
    }
    return win.webContents.executeJavaScript(`/报表查询/.test(document.body.innerText) && !/管理员登录/.test(document.body.innerText)`, true);
  }

  async readCaptcha() {
    const info = await this.window.webContents.executeJavaScript(`(() => {
      const images = [...document.images];
      const sized = img => {
        const r = img.getBoundingClientRect();
        return r.width >= 45 && r.width <= 220 && r.height >= 18 && r.height <= 80;
      };
      const image = images.find(img => sized(img) && /captcha|verify|checkcode|validcode/i.test([img.src, img.id, img.className, img.alt].join(' ')))
        || images.find(img => {
        const r = img.getBoundingClientRect();
        const context = img.closest('li, tr, div')?.innerText || '';
        return r.width >= 45 && r.width <= 220 && r.height >= 18 && r.height <= 80 && /验证码/.test(context);
      }) || images.find(sized);
      if (!image) return null;
      const r = image.getBoundingClientRect();
      const inputs = [...document.querySelectorAll('input')].filter(el => !['button','submit','hidden','password'].includes(el.type));
      const hint = el => [el.name, el.id, el.placeholder].filter(Boolean).join(' ').toLowerCase();
      const captchaInput = inputs.find(el => /captcha|verify|checkcode|验证码/.test(hint(el))) || inputs[inputs.length - 1];
      const expectedLength = Number(captchaInput?.maxLength);
      return {
        rect: { x: Math.max(0, Math.floor(r.x)), y: Math.max(0, Math.floor(r.y)), width: Math.ceil(r.width), height: Math.ceil(r.height) },
        expectedLength: expectedLength >= 4 && expectedLength <= 6 ? expectedLength : 0,
        source: image.currentSrc || image.src || '',
        ready: image.complete && image.naturalWidth > 0 && image.naturalHeight > 0,
      };
    })()`, true);
    if (!info?.rect) throw Object.assign(new Error('找不到已加载的验证码图片'), { code: 'CAPTCHA_IMAGE_NOT_READY' });
    if (!info.ready) throw Object.assign(new Error('验证码图片未加载完成'), { code: 'CAPTCHA_IMAGE_NOT_READY' });
    const image = await this.window.webContents.capturePage(info.rect);
    if (!this.ocr) {
      const langPath = path.dirname(require.resolve('@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'));
      this.ocr = await createWorker('eng', 1, { langPath, gzip: true, logger: () => {} });
      await this.ocr.setParameters({ tessedit_char_whitelist: '0123456789', tessedit_pageseg_mode: PSM.SINGLE_WORD });
    }
    const candidates = [];
    for (const variant of captchaOcrVariants(image)) {
      const result = await this.ocr.recognize(variant);
      candidates.push({ text: result.data.text, confidence: result.data.confidence });
    }
    const candidate = selectCaptchaCandidateDetails(candidates, info.expectedLength);
    return { ...candidate, fingerprint: captchaFingerprint(image), source: info.source };
  }

  async refreshCaptcha() {
    this.status.stage = '正在刷新并等待新验证码图片';
    return refreshLoadedCaptcha({
      snapshot: async () => {
        const info = await this.window.webContents.executeJavaScript(captchaImageScript(), true);
        if (!info?.ready) return { ready: false };
        const image = await this.window.webContents.capturePage(info.rect);
        return { ready: true, fingerprint: captchaFingerprint(image) };
      },
      click: () => executePageAction(this.window, captchaImageScript(true)),
      wait: sleep, cancelled: () => this.cancelled,
    });
  }

  async crownHumanVerificationRequired() {
    return Boolean(await executePageAction(this.window, `(() => {
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      const inputHint = input => [input.name, input.id, input.placeholder, input.getAttribute('aria-label'), input.closest('label, .form-group, .input-group, .field')?.innerText]
        .filter(Boolean).join(' ').toLowerCase();
      const hasCaptchaInput = [...document.querySelectorAll('input')].some(input => /captcha|verify|checkcode|validcode|验证码|图形验证|人机验证/.test(inputHint(input)));
      const hasChallengeText = /图形验证|验证码|人机验证|滑动验证|拖动滑块|相关的图案|排序点击/.test(compact(document.body.innerText));
      return hasCaptchaInput || hasChallengeText;
    })()`));
  }

  async loadCrownLoginPage(agentUrl) {
    // 历史检查状态可能保留已失效的备用域名。手动盘内查看和重新登录应
    // 优先采用用户当前保存的皇冠域名，不能先被旧线路的证书错误卡住。
    const configuredUrl = CROWN_URLS.find((url) => {
      try { return new URL(url).host === new URL(this.account.crownDomain || this.account.navUrl).host; } catch { return false; }
    }) || CROWN_URLS[0];
    // 本地 DOM 烟雾测试传入 file:// 夹具；不能为了测试去访问真实盘口域名。
    // 生产环境仍然只尝试已配置或白名单中的皇冠线路。
    const candidates = String(agentUrl || '').startsWith('file:')
      ? [agentUrl]
      : [configuredUrl, ...CROWN_URLS, agentUrl]
        .filter((url, index, values) => url && values.indexOf(url) === index);
    const entryAliases = JSON.stringify(crownLoginEntry(this.account.crownLoginEntry, this.account.monitorMetric).aliases);
    let lastError;
    const failures = [];
    for (const candidate of candidates) {
      try {
        await load(this.window, candidate);
        // 皇冠首页可能在已登录内容的下方保留一段“网络问题”提示；只要
        // 登录表单或已登录的页面已经存在，就应继续使用该有效会话，而不是
        // 因这段附带文案错误切到另一条线路。
        const ready = await waitUntilAnyFrame(this.window, `(() => {
          const hasLoginForm = Boolean(document.querySelector('input[type="password"]'));
          const hasLoggedInPage = Boolean(document.querySelector('#left_dsearch_user_type, #date_div_600, #dashboard_main, .dashboard_main'))
            || /绩效概况/.test(document.body.innerText || '');
          const aliases = ${entryAliases};
          const normalize = value => String(value || '').replace(/\s+/g, '').toLowerCase();
          const hasLoginEntry = [...document.querySelectorAll('a, button, li, [role="button"]')]
            .some(node => aliases.some(alias => normalize(node.innerText).includes(normalize(alias))));
          return hasLoginForm || hasLoggedInPage || hasLoginEntry;
        })()`, 15000);
        if (ready) {
          this.status.routeHost = new URL(candidate).host;
          return candidate;
        }
        lastError = new Error(`${new URL(candidate).host} 未显示可用的登录页`);
        failures.push(lastError.message);
      } catch (error) {
        lastError = error;
        failures.push(`${new URL(candidate).host}：${error?.message || error}`);
      }
    }
    throw new Error(`皇冠登录页无法加载（${failures.join('；') || lastError?.message || '三个允许域名均不可用'}）`);
  }

  async readLoginFailure(freshSubmission = false) {
    return this.window.webContents.executeJavaScript(loginFailureScript(freshSubmission), true).catch(() => '');
  }

  async waitForLoginOutcome(timeoutMs = 10000, ignoredFailure = '', freshSubmission = false) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isLoggedIn().catch(loginProbeFallback)) return { loggedIn: true, failure: '' };
      const failure = await this.readLoginFailure(freshSubmission);
      if (failure && (freshSubmission || failure !== ignoredFailure)) return { loggedIn: false, failure };
      await sleep(350);
    }
    return { loggedIn: false, failure: '' };
  }

  async login(agentUrl, { credentialRetry = false } = {}) {
    if (accountSystemId(this.account) === 'crown') return this.loginCrown(agentUrl);
    this.status.stage = '正在检查登录会话';
    this.onProgress?.();
    if (await this.isLoggedIn().catch(loginProbeFallback)) return;
    clearDirectSession(this.window?.webContents?.session);
    if (!this.ownsWindow && this.window.isVisible()) {
      const error = new Error('等待你在“盘内查看”完成验证码登录');
      error.code = 'MANUAL_LOGIN_REQUIRED';
      throw error;
    }
    this.status.stage = '正在打开代理登录页';
    this.onProgress?.();
    await this.loadLoginPage(agentUrl);
    if (await this.isLoggedIn()) {
      this.status.stage = '登录状态有效';
      return;
    }
    const formReady = await waitUntil(this.window, `document.querySelectorAll('input').length >= 3`, 12000);
    if (!formReady) throw new Error('代理登录页加载失败');
    if (this.status.lastSuccessAt) {
      this.status.sessionLostThisRound = true;
      this.status.sessionRecoveryReason ||= '登录页要求重新登录（失效原因未确认）';
    }
    let lastFailure = '';
    let previousCaptchaFingerprint = '';
    await this.refreshCaptcha();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      this.status.stage = `正在识别验证码（第 ${attempt}/3 次）`;
      let recognition;
      try { recognition = await this.readCaptcha(); }
      catch (error) {
        if (error.code !== 'CAPTCHA_IMAGE_NOT_READY') throw error;
        await this.refreshCaptcha();
        recognition = await this.readCaptcha();
      }
      if (recognition.fingerprint === previousCaptchaFingerprint) {
        lastFailure = '验证码图片未刷新，已停止重复提交';
        await this.refreshCaptcha();
        continue;
      }
      previousCaptchaFingerprint = recognition.fingerprint;
      if (recognition.digits.length < 4) {
        lastFailure = '验证码图片无法识别';
        await this.refreshCaptcha();
        continue;
      }
      if (!recognition.decisive) {
        lastFailure = `验证码识别置信度不足（${recognition.votes} 组一致，最高 ${Math.round(recognition.confidence)}%）`;
        this.status.stage = `${lastFailure}，正在更换图片（第 ${attempt}/3 次）`;
        await this.refreshCaptcha();
        continue;
      }
      const captcha = recognition.digits;
      const baselineFailure = await this.readLoginFailure();
      await executePageAction(this.window, loginSubmissionScript(this.account.username, this.account.password, captcha));
      const outcome = await this.waitForLoginOutcome(10000, baselineFailure, true);
      if (outcome.loggedIn) {
        await executePageAction(this.window, 'window.__settlementMonitorLoginObserver?.disconnect()').catch(() => {});
        this.status.stage = '账号登录成功';
        return;
      }
      lastFailure = outcome.failure || '网站未进入报表页面';
      if (isAmbiguousCredentialFailure(lastFailure)) {
        if (!credentialRetry) {
          this.status.stage = '网站返回账号或密码错误，正在刷新登录页和验证码补试 1/1';
          this.onProgress?.();
          await this.rememberLoginScene();
          return this.login(agentUrl, { credentialRetry: true });
        }
        throw Object.assign(new Error('网站再次返回账号或密码错误；已刷新登录页和验证码补试，请人工核验登录'), { code: 'LOGIN_REJECTED_AMBIGUOUS' });
      }
      if (isCredentialFailure(lastFailure)) throw new Error(`网站提示：${lastFailure}`);
      this.status.stage = `验证码未通过，正在更换（第 ${attempt}/3 次）`;
      await this.refreshCaptcha();
    }
    throw new Error(`验证码自动识别连续三次未通过${lastFailure ? `（${lastFailure}）` : ''}；请点击“盘内查看”手动输入验证码并登录`);
  }

  async selectCrownLoginEntry() {
    const entry = crownLoginEntry(this.account.crownLoginEntry, this.account.monitorMetric);
    this.status.stage = `正在打开皇冠${entry.label}`;
    // 皇冠首次打开默认就是登入一；不等待 SPA 标签渲染，避免延迟页面被误判为
    // “找不到登入一”并关闭用户正在使用的登录窗口。
    if (entry.id === 'login-1') return;
    const aliases = JSON.stringify(entry.aliases);
    const selected = await executeInFrames(this.window, `(() => {
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      const names = ${aliases}.map(compact);
      const controls = [...document.querySelectorAll('button, input[type=button], input[type=submit], a, label, [role=tab], li')];
      const control = controls.find(el => names.includes(compact(el.innerText || el.value || el.textContent)));
      if (!control) return false;
      control.click();
      return true;
    })()`, Boolean);
    if (!selected) throw new Error(`皇冠首页未找到“${entry.label}”入口，已停止登录`);
    const ready = await waitUntilAnyFrame(this.window, `document.querySelectorAll('input:not([type=button]):not([type=submit]):not([type=hidden])').length >= 2 || Boolean(document.querySelector('#left_dsearch_user_type, #date_div_600')) || /绩效概况/.test(document.body.innerText)`, 12000);
    if (!ready) throw new Error(`皇冠${entry.label}登录页加载超时`);
  }

  async loginCrown(agentUrl) {
    this.status.stage = '正在打开皇冠登录页';
    if (await this.isLoggedIn()) {
      this.status.stage = '登录状态有效';
      return;
    }
    // 盘内查看窗口由用户完成图形验证。后台轮询绝不能在用户输入时 reload
    // 或提交表单，否则会反复清空输入并把窗口误关成一次登录失败。
    const manualFormOpen = !this.ownsWindow && this.window.isVisible() && await executeInFrames(this.window, `(() => {
      const inputs = [...document.querySelectorAll('input:not([type=button]):not([type=submit]):not([type=hidden])')];
      return inputs.some(input => input.type === 'password') && inputs.some(input => input.type !== 'password');
    })()`, Boolean);
    if (manualFormOpen) {
      const error = new Error('皇冠等待你在“盘内查看”完成安全码和图形验证；后台不会刷新或自动提交登录表单');
      error.code = 'CROWN_HUMAN_VERIFICATION_REQUIRED';
      throw error;
    }
    await this.loadCrownLoginPage(agentUrl);
    if (await this.isLoggedIn()) {
      this.status.stage = '登录状态有效';
      return;
    }
    const entry = crownLoginEntry(this.account.crownLoginEntry, this.account.monitorMetric);
    const defaultLoginFormVisible = entry.id === 'login-1' && await executeInFrames(this.window, `(() => {
      const inputs = [...document.querySelectorAll('input:not([type=button]):not([type=submit]):not([type=hidden])')];
      return inputs.some(input => input.type === 'password') && inputs.some(input => input.type !== 'password');
    })()`, Boolean).catch(() => false);
    if (defaultLoginFormVisible) this.status.stage = '皇冠登入一登录页已就绪';
    else await this.selectCrownLoginEntry();
    if (await this.isLoggedIn()) {
      this.status.stage = '登录状态有效';
      return;
    }
    const hasSecurityCode = Boolean(String(this.account.securityCode || ''));
    const formReady = await waitUntilAnyFrame(this.window, `document.querySelectorAll('input:not([type=button]):not([type=submit]):not([type=hidden])').length >= ${hasSecurityCode ? 3 : 2}`, 12000);
    if (!formReady) throw new Error(hasSecurityCode ? '皇冠登录页没有找到账号、密码和安全代码输入框' : '皇冠登录页没有找到账号和密码输入框');
    if (await this.crownHumanVerificationRequired()) {
      const error = new Error('皇冠登录需要你完成安全码和图形验证；已暂停自动提交并打开“盘内查看”');
      error.code = 'CROWN_HUMAN_VERIFICATION_REQUIRED';
      throw error;
    }
    const baselineFailure = await this.readLoginFailure();
    await executeInFrames(this.window, crownLoginSubmissionScript(this.account.username, this.account.password, this.account.securityCode), () => true);
    const outcome = await this.waitForLoginOutcome(10000, baselineFailure);
    if (outcome.loggedIn) {
      this.status.stage = '皇冠账号登录成功';
      return;
    }
    throw new Error(`皇冠登录未完成${outcome.failure ? `（${outcome.failure}）` : ''}`);
  }

  async reportUrl() {
    const href = await this.window.webContents.executeJavaScript(`(() => {
      const link = [...document.querySelectorAll('a')].find(el => /报表查询/.test(el.innerText));
      return link?.href || '';
    })()`, true);
    if (!href) throw new Error('登录后没有找到报表查询入口');
    return href;
  }

  async readLatestSettledDraw() {
    if (accountSystemId(this.account) !== 'system-166') return null;
    if (!this.window || this.window.isDestroyed()) throw new Error('盘口会话尚未就绪');
    // Prefer the rendered, authenticated home page.  The PC28 header is often
    // filled by page scripts, so the raw response need not contain the latest
    // settled period even when the user can already see it in the browser.
    try {
      const instant = await executeInFrames(this.window, `(() => {
        if (location.pathname !== '/IntimeSheet/Index') return null;
        const lottery = new URL(location.href).searchParams.get('lotteryType');
        if (!['JND282', 'JND28WEB'].includes(lottery)) return null;
        const header = document.querySelector('#drawLotterInfo');
        const drawId = header?.querySelector('#spanQishu')?.textContent?.trim();
        return header && /期开奖/.test(header.textContent) && /^\\d{5,}$/.test(drawId || '') ? { drawId, lottery } : null;
      })()`, value => Boolean(value?.drawId));
      if (instant) {
        this.status.drawSource = `即时注单开奖标题（${instant.lottery}）`;
        return instant.drawId;
      }
      const frameDraw = await executeInFrames(this.window, `(() => {
        if (location.pathname === '/IntimeSheet/Index' && !['JND282', 'JND28WEB'].includes(new URL(location.href).searchParams.get('lotteryType'))) return null;
        const text = String(document.body?.innerText || '');
        const matches = [...text.matchAll(/(?:第)?(\\d{5,})\\s*期\\s*(?:已)?开奖(?:结果|号码)?(?=[:：\\s]|$)/g)];
        return matches.length ? matches[matches.length - 1][1] : null;
      })()`, value => typeof value === 'string' && /^\d{5,}$/.test(value));
      if (frameDraw) { this.status.drawSource = '已登录页面框架'; return frameDraw; }
      const visibleText = await this.window.webContents.executeJavaScript(`String(document.body?.innerText || '')`, true);
      const visibleDraw = parseSettledDraw(visibleText);
      if (visibleDraw) { this.status.drawSource = '已登录页面'; return visibleDraw; }
    } catch {
      // A navigation or a theme without a ready DOM is not a draw failure by
      // itself.  The authenticated HTTP fallback below remains available.
    }
    const currentUrl = this.status.agentUrl || this.window.webContents.getURL();
    if (this.cancelled) throw Object.assign(new Error('开奖检测已中断'), { code: 'READ_INTERRUPTED' });
    if (!currentUrl) throw new Error('盘口会话尚未就绪');
    const url = new URL('/Home/Index', currentUrl).href;
    const response = await this.window.webContents.session.fetch(url, {
      method: 'GET', credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Object.assign(new Error(`盘口开奖状态请求失败（${response.status}）`), { code: `DRAW_HTTP_${response.status}` });
    const drawId = parseSettledDraw(await response.text());
    if (!drawId) throw Object.assign(new Error('盘口未识别到已开奖期号'), { code: 'DRAW_NOT_FOUND' });
    this.status.drawSource = '首页会话请求';
    return drawId;
  }

  async readSettledDrawQuery(query) {
    if (query.referrer && new URL(query.referrer).origin !== new URL(query.url).origin) throw Object.assign(new Error('开奖接口上下文不同源'), { code: 'DRAW_SOURCE_MISMATCH' });
    const response = await this.window.webContents.session.fetch(query.url, {
      method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
      ...(query.referrer ? { referrer: query.referrer, referrerPolicy: 'same-origin' } : {}),
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', ...(query.referrer ? { Referer: query.referrer } : {}) }, body: query.body,
    });
    if (!response.ok) throw Object.assign(new Error('开奖接口暂不可读'), { code: `DRAW_HTTP_${response.status}` });
    const body = await response.text();
    const draw = parseDrawStateResponse(body);
    if (!draw) throw Object.assign(new Error('开奖接口没有有效的已开奖期号'), { code: drawStateFailure(body) || 'DRAW_API_INVALID' });
    this.status.drawSource = '盘口开奖状态接口（JND282）';
    this.status.drawSuggestedPollMs = draw.nextPollMs;
    return draw.drawId;
  }

  async rememberLoginScene() {
    if (this.window?.isDestroyed?.()) return;
    let url;
    try { url = this.window?.webContents?.getURL?.(); } catch { return; }
    if (!url || url === 'about:blank' || this.cancelled) return;
    if ((this.status.loginTransitionScenes || []).length >= 3) return;
    const scene = await captureFailureScene(this.window, { phase: 'before-navigation' });
    this.status.loginTransitionScenes = [...(this.status.loginTransitionScenes || []), scene];
    const reason = sceneLoginReason(scene);
    if (reason) this.status.sessionRecoveryReason = reason;
  }

  async loadLoginPage(url) {
    if (this.cancelled) throw Object.assign(new Error('读取已中断'), { code: 'READ_INTERRUPTED' });
    await this.rememberLoginScene();
    if (this.cancelled) throw Object.assign(new Error('读取已中断'), { code: 'READ_INTERRUPTED' });
    if (accountSystemId(this.account) === 'crown' || String(url).startsWith('file:')) return load(this.window, url);
    return loadLoginPage(this.window, url);
  }

  async readThisWeekSettlement({ rebuild = true } = {}) {
    let reloadAfterRebuild = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await boundedOperation(
          async () => {
            if (reloadAfterRebuild && this.status.agentUrl) {
              reloadAfterRebuild = false;
              this.status.stage = '正在重新加载代理登录页';
              this.onProgress?.();
              try { await this.loadLoginPage(this.status.agentUrl); }
              catch (error) {
                if (this.cancelled || failureKind(error) !== '网络或加载超时') throw error;
                this.status.recoveryAction = '重建页加载失败，重新检查允许的登录线路';
                this.status.agentUrl = await this.discoverAgentUrl();
              }
            }
            return this.withDialogGuard(() => this.readThisWeekSettlementAttempt());
          },
          this.reportReadTimeoutMs,
          () => {
            this.disposeDirectReader();
            this.currentReportPath = null;
            this.reportRefreshNeeded = true;
            const stalledWindow = this.window;
            this.window = null;
            if (stalledWindow && !stalledWindow.isDestroyed()) destroyMarketWindow(stalledWindow);
          },
        );
      }
      catch (error) {
        if (!rebuild || error.code === 'SETTLEMENT_DIALOG_PENDING') throw error;
        const stalledReport = error.code === 'READ_WATCHDOG';
        this.status.lastFailureScene = await captureFailureScene(this.window, { phase: 'before-rebuild' });
        const reason = sceneLoginReason(this.status.lastFailureScene);
        if (reason) this.status.sessionRecoveryReason = reason;
        if ((!stalledReport && error.code !== 'SESSION_CHECK_TIMEOUT') || attempt === 1 || this.cancelled) {
          if (stalledReport) error.code = 'REPORT_PAGE_TIMEOUT';
          throw error;
        }
        this.status.stage = stalledReport
          ? '本周报表页面无响应，正在重建会话（重试 1/1）'
          : '登录会话无响应，正在重建页面（重试 1/1）';
        this.onProgress?.();
        const previous = this.window;
        this.disposeDirectReader();
        if (previous && !previous.isDestroyed()) destroyMarketWindow(previous);
        this.currentReportPath = null;
        this.reportRefreshNeeded = true;
        this.ownsWindow = true;
        if (this.cancelled) throw Object.assign(new Error('读取已中断'), { code: 'READ_INTERRUPTED' });
        await this.open();
        if (this.cancelled) throw Object.assign(new Error('读取已中断'), { code: 'READ_INTERRUPTED' });
        reloadAfterRebuild = true;
      }
    }
  }

  async readThisWeekSettlementAttempt() {
    let agentUrl = this.status.agentUrl;
    if (!agentUrl) agentUrl = await this.discoverAgentUrl();
    this.status.agentUrl = agentUrl;
    // 皇冠首页可能直接展示旧报表；保留会话的同时重新加载页面以获取本轮数据。
    if (accountSystemId(this.account) === 'crown' && await this.isLoggedIn().catch(loginProbeFallback)) {
      await load(this.window, this.window.webContents.getURL());
    }
    try {
      await this.login(agentUrl);
    } catch (error) {
      if (['SESSION_CHECK_TIMEOUT', 'READ_INTERRUPTED', 'CAPTCHA_IMAGE_LOAD_TIMEOUT', 'CAPTCHA_IMAGE_NOT_READY'].includes(error.code)) throw error;
      if (failureKind(error) !== '网络或加载超时') throw error;
      // Retry the current route before rediscovering routes or submitting again.
      await sleep(400);
      try { await this.login(agentUrl); }
      catch (retryError) {
        if (failureKind(retryError) !== '网络或加载超时') throw retryError;
        agentUrl = await this.discoverAgentUrl();
        this.status.agentUrl = agentUrl;
        await this.login(agentUrl);
      }
    }
    const crownRoutes = accountSystemId(this.account) === 'crown'
      ? [agentUrl, ...CROWN_URLS].filter((url, index, values) => url && values.indexOf(url) === index)
      : [];
    let crownRouteIndex = 0;
    let lastError;
    this.prepareDirectReader();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        this.status.stage = attempt === 1 ? `正在查询本周${this.metric.label}` : `本周${this.metric.label}校验异常，正在重试（${attempt}/3）`;
        const direct = this.reportEvidenceSupported([]) ? null : await this.tryDirectReport([]);
        if (direct) { this.reportPeriod = settlementWeekRange(); return direct; }
        this.pendingDirectRequest = null;
        await this.openThisWeekReport();
        this.currentReportPath = [];
        this.status.stage = '本周报表读取成功';
        return await this.readCurrentSettlement();
      } catch (error) {
        lastError = error;
        if (error?.code === 'CROWN_ROUTE_ERROR' && crownRouteIndex + 1 < crownRoutes.length) {
          crownRouteIndex += 1;
          agentUrl = crownRoutes[crownRouteIndex];
          this.status.agentUrl = agentUrl;
          this.status.stage = `皇冠报表线路异常，正在切换 ${new URL(agentUrl).host}`;
          await this.loginCrown(agentUrl);
          continue;
        }
        const kind = failureKind(error);
        if (error.code === 'SETTLEMENT_PENDING' || ['验证码', '账号凭据'].includes(kind)) throw error;
        if ((!/报表日期或代理层级|结算周|本周报表|报表查询页面|登录状态已失效/.test(error.message || '')
          && kind !== '网络或加载超时') || attempt === 3) throw error;
        if (error.code === 'SESSION_EXPIRED' || /登录状态已失效|登陆状态已失效|会话.*失效|登录已过期/.test(error.message || '')) {
          this.status.recoveryAction = '已确认登录失效，重新登录';
          this.status.sessionRecoveryReason ||= sessionReason(error);
          this.status.sessionLostThisRound = true;
          await this.login(agentUrl);
        } else {
          this.status.recoveryAction = '重新查询报表，保留登录会话';
          this.status.sessionRecoveryReason ||= sessionReason(error);
          this.currentReportPath = null;
          this.reportRefreshNeeded = true;
        }
        await sleep(800);
      }
    }
    throw lastError;
  }

  async openThisWeekReport() {
    const startedAt = Date.now();
    try { return await this.openThisWeekReportPage(); }
    finally {
      this.status.lastQueryMs = Date.now() - startedAt;
    }
  }

  async waitForReportResult(test, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await executeInFrames(this.window, `Boolean(${test})`).catch(() => false)) return true;
      const loginVisible = await executeInFrames(this.window, `Boolean([...document.querySelectorAll('input[type=password]')].some(input => input.getClientRects().length))`).catch(() => false);
      if (loginVisible) throw new Error('查询本周报表时登录状态已失效');
      const failure = await this.readLoginFailure();
      if (failure) throw new Error(`网站提示：${failure}`);
      await sleep(400);
    }
    return false;
  }

  async openThisWeekReportPage() {
    if (accountSystemId(this.account) === 'crown' && this.metric.id === 'general-agent-result') return this.openCrownGeneralAgentReport();
    this.previousReportText = '';
    this.status.stage = '正在打开报表查询';
    const reusable = !this.reportRefreshNeeded && await executeInFrames(this.window, `Boolean(document.querySelector('#txtStartTime') && document.querySelector('#txtEndTime') && document.querySelector('#thisWeek'))`);
    this.reportRefreshNeeded = true;
    if (!reusable) await executePageAction(this.window, `(() => new Promise((resolve, reject) => {
      const link = [...document.querySelectorAll('a')].find(el => /报表查询/.test(el.innerText));
      if (!link) throw new Error('登录后没有找到报表查询入口');
      const frame = document.querySelector('iframe#frame, iframe[name=frame]');
      if (!frame) { link.click(); resolve(true); return; }
      const timeout = setTimeout(() => reject(new Error('报表查询页面重新加载超时')), 15000);
      frame.addEventListener('load', () => { clearTimeout(timeout); resolve(true); }, { once: true });
      frame.src = link.href;
    }))()`);
    const reportReady = await waitUntilAnyFrame(
      this.window,
      `Boolean(document.querySelector('#txtStartTime') && document.querySelector('#txtEndTime') && document.querySelector('#thisWeek'))`,
      15000,
    );
    if (!reportReady) throw new Error('报表查询页面加载超时');
    this.status.stage = '正在查询本周报表';
    const weekSelected = await executeInFrames(this.window, `(() => {
      const control = document.querySelector('#thisWeek') || [...document.querySelectorAll('button, input, a')]
        .find(el => /本星期/.test(el.innerText || el.value || ''));
      if (!control) return false;
      // A reused form must prove the week button worked, not retain last round's dates.
      const startInput = document.querySelector('#txtStartTime');
      const endInput = document.querySelector('#txtEndTime');
      if (startInput) startInput.value = '';
      if (endInput) endInput.value = '';
      control.click();
      return true;
    })()`);
    if (!weekSelected) throw new Error('没有本星期按钮');
    const weekReady = await waitUntilAnyFrame(this.window, `(() => {
      const start = document.querySelector('#txtStartTime')?.value;
      const end = document.querySelector('#txtEndTime')?.value;
      return /^\\d{4}-\\d{2}-\\d{2}$/.test(start || '') && /^\\d{4}-\\d{2}-\\d{2}$/.test(end || '')
        && (Date.parse(end + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) === 6 * 86400000;
    })()`, 5000);
    if (!weekReady) throw new Error('本星期按钮未设定完整一周的日期，已停止读取以免误取今日数据');
    const weekRange = await executeInFrames(this.window, `(() => {
      const start = document.querySelector('#txtStartTime')?.value;
      const end = document.querySelector('#txtEndTime')?.value;
      return start && end ? { start, end } : null;
    })()`, Boolean);
    if (!weekRange) throw new Error('无法确认本周报表日期');
    const settlementPeriod = settlementWeekRange();
    if (weekRange.start !== settlementPeriod.start || weekRange.end !== settlementPeriod.end) {
      throw new Error(`盘口本周日期应为 ${settlementPeriod.start}—${settlementPeriod.end}（周一 07:00 切换），当前为 ${weekRange.start}—${weekRange.end}`);
    }
    await this.selectReportOption();
    const querySubmitted = await executeInFrames(this.window, `(() => {
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      const control = document.querySelector('#btnSelect') || [...document.querySelectorAll('button, input, a')]
        .find(el => compact(el.innerText || el.value) === '查询');
      if (!control) return false;
      const oldTable = document.querySelector('#mytable');
      if (oldTable) {
        oldTable.dataset.monitorPending = 'true';
        const observer = new MutationObserver(() => { delete oldTable.dataset.monitorPending; observer.disconnect(); });
        observer.observe(oldTable, { childList: true, subtree: true, characterData: true });
        setTimeout(() => observer.disconnect(), 31000);
      }
      control.click();
      return true;
    })()`);
    if (!querySubmitted) throw new Error('没有查询按钮');
    const ready = await this.waitForReportResult(`Boolean(document.querySelector('#mytable') && !document.querySelector('#mytable').dataset.monitorPending && /合计/.test(document.querySelector('#mytable').innerText))`);
    if (!ready) throw new Error('本周报表加载超时');
    this.reportPeriod = weekRange;
    await this.verifyReportPeriod(this.metric.usesSubagents ? 1 : null);
    this.reportRefreshNeeded = false;
  }

  async dismissCrownSecurityPrompt() {
    // 登录后皇冠有时会展示「账户安全 / 双重验证」的介绍弹窗。它遮住了
    // 「本周有结果」入口；这里只寻找弹窗右上角的关闭控件，绝不触发
    // 「启用双重验证」或改动任何账号安全设置。
    const dismissed = await executeInFrames(this.window, `(() => {
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      const dialogs = [...document.querySelectorAll('[role="dialog"], .modal, .dialog, .popup, div')]
        .filter(el => {
          const text = compact(el.innerText || el.textContent);
          return text.includes('账户安全') && (text.includes('双重验证') || text.includes('2FA'));
        });
      const dialog = dialogs.sort((left, right) => (left.innerText || '').length - (right.innerText || '').length)[0];
      if (!dialog) return false;
      const controls = [...dialog.querySelectorAll('button, a, [role="button"], [aria-label], [title]')];
      const close = controls.find(el => /关闭|close/i.test(el.getAttribute('aria-label') || '')
        || /关闭|close/i.test(el.getAttribute('title') || '')
        || ['×', 'x'].includes(compact(el.innerText || el.textContent)))
        || controls.find(el => {
          const label = compact(el.innerText || el.textContent);
          return !label && Boolean(el.querySelector('svg, i, img'));
        });
      if (!close) return false;
      close.click();
      return true;
    })()`, Boolean).catch(() => false);
    if (dismissed) await sleep(250);
    return dismissed;
  }

  async openCrownGeneralAgentReport() {
    this.status.stage = '正在打开皇冠本周总代理报表';
    await this.dismissCrownSecurityPrompt();
    const dashboardReady = await executeInFrames(this.window, `(() => {
      const panel = document.querySelector('#data_right_scroll, .data_right_scroll');
      const text = panel?.innerText || '';
      return Boolean(panel && text.includes('总代理结果') && text.includes('总代理实货量')
        && panel.querySelector('[id^="accid_"]') && document.querySelector('[id^="td_"][id$="_fixed"]'));
    })()`);
    if (dashboardReady) {
      const period = await executeInFrames(this.window, crownReportPeriodScript(), value => Boolean(value?.start && value?.end));
      const expected = settlementWeekRange();
      if (!period || period.start !== expected.start || period.end !== expected.end) {
        throw new Error(`皇冠当前报表日期应为 ${expected.start}—${expected.end}（周一 07:00 切换），已停止读取`);
      }
      this.reportPeriod = period;
      return;
    }
    const reportEntryReady = await waitUntilAnyFrame(this.window, `(() => {
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      return [...document.querySelectorAll('button, input[type=button], input[type=submit], a, label, [role=button], [role=tab], [onclick], li, div')]
        .some(el => ['本周有结果', '常用报表', '报表'].includes(compact(el.innerText || el.value || el.textContent)));
    })()`, 15000);
    if (!reportEntryReady) {
      const visibleActions = await executeInFrames(this.window, `(() => {
        const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
        return [...document.querySelectorAll('button, input[type=button], input[type=submit], a, label, [role=button], [role=tab], [onclick], li, div')]
          .map(el => compact(el.innerText || el.value || el.textContent)).filter(Boolean).slice(0, 12);
      })()`, Array.isArray);
      const summary = visibleActions?.length ? visibleActions.join('、') : '无可点击报表项';
      const error = new Error(`皇冠首页报表入口加载超时（当前可见项：${summary}），已停止读取`);
      if (/加载此页面时遇到问题吗？|网络问题或是您使用不支持的浏览/.test(summary)) error.code = 'CROWN_ROUTE_ERROR';
      throw error;
    }
    const reportsOpened = await executeInFrames(this.window, `(() => {
      if (document.querySelector('#result_type_div_600, #date_div_600')) return true;
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      const control = [...document.querySelectorAll('button, input[type=button], input[type=submit], a, label, [role=button], [role=tab], [onclick], li, div')]
        .find(el => ['本周有结果', '常用报表', '报表'].includes(compact(el.innerText || el.value || el.textContent)));
      if (!control) return false;
      control.click();
      return true;
    })()`);
    if (!reportsOpened) throw new Error('皇冠首页未找到“常用报表”入口，已停止读取');
    const crownReportPageReady = await waitUntilAnyFrame(this.window, `(() => {
      const text = document.body.innerText || '';
      return (text.includes('股东结果') || text.includes('总代理结果'))
        || Boolean(document.querySelector('#result_type_div_600, #date_div_600'));
    })()`, 15000);
    if (!crownReportPageReady) throw new Error('皇冠报表页面加载超时，未出现股东或总代理结果栏');
    const otherReportReady = await executeInFrames(this.window, `Boolean(document.querySelector('#result_type_div_600, #date_div_600')) || document.body.innerText.includes('股东结果')`, Boolean);
    const spaDetailsReady = !otherReportReady && await waitUntilAnyFrame(this.window, `(() => {
      const panel = document.querySelector('#data_right_scroll, .data_right_scroll');
      const text = panel?.innerText || '';
      return Boolean(panel && text.includes('总代理结果') && text.includes('总代理实货量')
        && panel.querySelector('[id^="accid_"]') && document.querySelector('[id^="td_"][id$="_fixed"]'));
    })()`, 15000);
    if (spaDetailsReady) {
      const period = await executeInFrames(this.window, crownReportPeriodScript(), value => Boolean(value?.start && value?.end));
      const expected = settlementWeekRange();
      if (!period || period.start !== expected.start || period.end !== expected.end) {
        throw new Error(`皇冠当前报表日期应为 ${expected.start}—${expected.end}（周一 07:00 切换），已停止读取`);
      }
      this.reportPeriod = period;
      return;
    }
    // 皇冠的新报表先显示「股东」汇总。总代理结果和实货量在点击当前股东帐号后
    // 才会出现；不能把这一层的股东结果误当成总代理结果。
    const shareholderDrilldown = await executeInFrames(this.window, `(() => {
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      const panel = document.querySelector('#data_right_scroll, .data_right_scroll') || document.body;
      const text = panel.innerText || '';
      if (!text.includes('股东结果') || text.includes('总代理结果')) return { needed: false };
      const expected = compact(${jsString(this.account.username)});
      const account = [...document.querySelectorAll('[id^="td_"][id$="_fixed"], a, button, [onclick], [role="button"], td, div')]
        .find(el => compact(el.innerText || el.textContent) === expected && el !== panel);
      if (!account) return { needed: true, opened: false };
      account.click();
      return { needed: true, opened: true, before: text };
    })()`, value => value !== undefined && value !== null);
    if (shareholderDrilldown?.needed) {
      if (!shareholderDrilldown.opened) throw new Error('皇冠股东汇总未找到可进入的股东帐号，已停止读取以免把股东结果当总代理结果');
      const drilled = await waitUntilAnyFrame(this.window, `(() => {
        const panel = document.querySelector('#data_right_scroll, .data_right_scroll') || document.body;
        return (panel.innerText || '').includes('总代理结果') && (panel.innerText || '').includes('总代理实货量');
      })()`, 15000);
      if (!drilled) throw new Error('皇冠股东帐号未进入总代理明细，已停止读取以免误取股东结果');
    }
    const drilledDetailsReady = await executeInFrames(this.window, `(() => {
      const panel = document.querySelector('#data_right_scroll, .data_right_scroll');
      const text = panel?.innerText || '';
      return Boolean(panel && text.includes('总代理结果') && text.includes('总代理实货量')
        && panel.querySelector('[id^="accid_"]') && document.querySelector('[id^="td_"][id$="_fixed"]'));
    })()`);
    if (drilledDetailsReady) {
      const period = await executeInFrames(this.window, crownReportPeriodScript(), value => Boolean(value?.start && value?.end));
      const expected = settlementWeekRange();
      if (!period || period.start !== expected.start || period.end !== expected.end) {
        throw new Error(`皇冠当前报表日期应为 ${expected.start}—${expected.end}（周一 07:00 切换），已停止读取`);
      }
      this.reportPeriod = period;
      return;
    }
    const ready = await waitUntilAnyFrame(this.window, `Boolean(document.querySelector('#result_type_div_600') && document.querySelector('#date_div_600'))`, 15000);
    if (!ready) throw new Error('皇冠常用报表页面加载超时');
    const week = settlementWeekRange();
    this.status.stage = '正在查询皇冠本周总代理明细';
    const selected = await executeInFrames(this.window, `(() => {
      const fire = element => { element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); };
      const values = [['#result_type_div_600', 'Y'], ['#date_div_600', 'tw'], ['#gtype_div_600', 'ALL']];
      for (const [selector, value] of values) {
        const control = document.querySelector(selector);
        if (!control) { if (selector === '#gtype_div_600') continue; return false; }
        control.value = value; fire(control);
      }
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      const query = [...document.querySelectorAll('button, input[type=button], input[type=submit], a')]
        .find(el => compact(el.innerText || el.value || el.textContent) === '查询');
      if (!query) return false;
      query.click();
      return true;
    })()`);
    if (!selected) throw new Error('皇冠常用报表缺少本周、有结果或查询控件，已停止读取');
    const [startYear, startMonth, startDay] = week.start.split('-').map(Number);
    const [endYear, endMonth, endDay] = week.end.split('-').map(Number);
    const expectedPeriod = `${startYear}/${startMonth}/${startDay} ~ ${endYear}/${endMonth}/${endDay}`;
    const queried = await waitUntilAnyFrame(this.window, `document.body.innerText.includes(${jsString(expectedPeriod)}) && [...document.querySelectorAll('button, input[type=button], input[type=submit], a')].some(el => [...String(el.innerText || el.value || el.textContent || '')].filter(char => char.trim()).join('') === '观看总代理')`, 15000);
    if (!queried) throw new Error(`皇冠本周报表未显示 ${expectedPeriod} 或“观看总代理”入口，已停止读取`);
    const opened = await executeInFrames(this.window, `(() => {
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      const control = [...document.querySelectorAll('button, input[type=button], input[type=submit], a')]
        .find(el => compact(el.innerText || el.value || el.textContent) === '观看总代理');
      if (!control) return false;
      control.click();
      return true;
    })()`);
    if (!opened) throw new Error('皇冠本周报表未找到“观看总代理”入口');
    const detailsReady = await waitUntilAnyFrame(this.window, `(() => [...document.querySelectorAll('table')].some(table => {
      const text = table.innerText || '';
      const rows = [...table.querySelectorAll('tr')];
      const hasHeaders = text.includes('总代理帐号') && text.includes('总代理结果') && text.includes('总代理实货量');
      const total = rows.find(row => row.cells?.[0]?.innerText?.trim() === '总计');
      return hasHeaders && total && !/\\*[A-Z_0-9]+\\*/.test(total.innerText || '');
    }))()`, 15000);
    if (!detailsReady) throw new Error('皇冠总代理明细未加载完成，已停止读取以免误取模板数据');
    this.reportPeriod = week;
  }

  async selectReportOption() {
    if (!this.metric.reportOption) return;
    this.status.stage = `正在选择“${this.metric.reportOption}”`;
    const option = jsString(this.metric.reportOption);
    const selected = await executeInFrames(this.window, `(() => {
      const compact = value => [...String(value || '')].filter(char => char.trim()).join('');
      const expected = compact(${option});
      const fire = element => {
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
      };
      for (const select of document.querySelectorAll('select')) {
        const choice = [...select.options].find(item => compact(item.textContent) === expected);
        if (choice) { select.value = choice.value; fire(select); return true; }
      }
      const controls = [...document.querySelectorAll('input[type=radio], input[type=checkbox]')];
      const control = controls.find((item) => {
        const labels = item.labels ? [...item.labels].map(label => label.innerText || label.textContent).join(' ') : '';
        const wrapper = item.closest('label, li, td, div')?.innerText || '';
        return compact(labels) === expected || compact(wrapper) === expected;
      });
      if (control) { control.checked = true; fire(control); return true; }
      const action = [...document.querySelectorAll('button, input[type=button], a, label')]
        .find(item => compact(item.innerText || item.value || item.textContent) === expected);
      if (action) { action.click(); return true; }
      return false;
    })()`, Boolean);
    if (!selected) throw new Error(`本周交收页面未找到“${this.metric.reportOption}”选项，已停止读取以免误取其他结果`);
  }

  async verifyReportPeriod(expectedDepth) {
    const { start, end } = this.reportPeriod || {};
    if (!start || !end) throw new Error('无法确认本周报表日期');
    const valid = await waitUntilAnyFrame(this.window, `(() => {
      const nav = document.querySelector('#navAgentReport');
      const links = nav?.querySelectorAll('#AgentReportNav a').length;
      return Boolean(nav && nav.innerText.includes(${jsString(start)}) && nav.innerText.includes(${jsString(end)})
        && (${expectedDepth === null ? 'true' : `links === ${Number(expectedDepth)}`}));
    })()`, 8000);
    if (!valid) throw new Error(`报表日期或代理层级与本周 ${start}—${end} 不符，已停止读取以免误报`);
  }

  async readCurrentSettlement() {
    if (accountSystemId(this.account) === 'crown' && this.metric.id === 'general-agent-result') return this.readCrownGeneralAgentSettlement();
    const priorText = this.previousReportText || '';
    const header = jsString(this.metric.columnLabel);
    const rawRows = await executeInFrames(this.window, `(() => {
      const tables = [...document.querySelectorAll('table')];
      const table = [document.querySelector('#mytable'), ...tables].filter(Boolean)
        .find(t => t.innerText.includes(${header}) && /合计/.test(t.innerText) && (!${Boolean(priorText)} || t.innerText !== ${jsString(priorText)}));
      if (!table) return null;
      const rows = [...table.querySelectorAll('tr')];
      return rows.map(row => [...row.cells].map(cell => ({
        text: cell.innerText,
        colspan: cell.colSpan,
        rowspan: cell.rowSpan,
        section: row.parentElement?.id || '',
      })));
    })()`, Array.isArray);
    if (!rawRows) throw new Error('没有报表表格');
    const reportText = await executeInFrames(this.window, `(() => {
      const table = [...document.querySelectorAll('table')].find(t => t.innerText.includes(${header}) && /合计/.test(t.innerText));
      return table ? document.body.innerText : null;
    })()`, value => typeof value === 'string');
    const settlementDraw = parseReportSettlementDraw(reportText || rawRows.flat().map(cell => cell.text).join(' '));
    const reportPath = this.currentReportPath || [];
    const evidenceKey = this.reportEvidenceKey(reportPath);
    const requiresEvidence = Boolean(settlementDraw || this.reportEvidenceSupported(reportPath));
    this.status.settlementCheck = {
      supported: requiresEvidence, drawId: settlementDraw || '',
      state: settlementDraw ? '报表提供结算期号，已核对' : '报表未提供可核对的结算期号，按开奖延迟读取',
    };
    this.status.settlementChecks ||= {};
    this.status.settlementChecks[evidenceKey] = this.status.settlementCheck;
    if (requiresEvidence && this.status.expectedDraw && (!settlementDraw || compareDrawId(settlementDraw, this.status.expectedDraw) < 0)) {
      this.status.settlementCheck.state = '账目尚未结算到本期，30 秒后复查';
      throw Object.assign(new Error(this.status.settlementCheck.state), { code: 'SETTLEMENT_PENDING' });
    }
    const report = parseSettlementTable(splitReportRows(rawRows), this.metric);
    if (!(this.currentReportPath || []).length) this.status.profitSupported = report.profitSupported;
    await this.learnDirectReport(report);
    return report;
  }

  reportEvidenceKey(path) {
    return `${settlementWeekRange().start}:${agentPathKey(path)}`;
  }

  reportEvidenceSupported(path) {
    return Boolean(this.status.settlementChecks?.[this.reportEvidenceKey(path)]?.supported);
  }

  prepareDirectReader() {
    const wc = this.window?.webContents;
    if (this.directReader || this.metric.id !== 'receivable-downline' || accountSystemId(this.account) === 'crown'
      || !wc?.session?.webRequest || !/^https?:/.test(wc.getURL())) return;
    const stats = this.status.directRead = { attempts: 0, successes: 0, failures: 0, fallbacks: 0, totalMs: 0, lastMs: null, learned: 0 };
    this.directReader = new DirectReportReader(wc.session, new URL(wc.getURL()).origin, stats);
    this.directSession = wc.session;
    wc.session.webRequest.onBeforeRequest({ urls: [this.directReader.origin + '/ReportNew/Agent*'] }, (details, callback) => {
      try {
        if (details.webContentsId === wc.id && details.method === 'POST' && details.uploadData?.every(x => x.bytes)) {
          const body = Buffer.concat(details.uploadData.map(x => x.bytes)).toString('utf8');
          if (body.length < 65536) this.pendingDirectRequest = { url: details.url, method: details.method, body };
        }
      } finally { callback({}); }
    });
  }

  async tryDirectReport(path) {
    if (!this.directReader || this.directReader.disabled) return null;
    if (this.cancelled) throw Object.assign(new Error('读取已中断'), { code: 'READ_INTERRUPTED' });
    // Only reuse templates while still on the origin where they were learned.
    if (new URL(this.window.webContents.getURL()).origin !== this.directReader.origin) return null;
    const period = settlementWeekRange();
    const report = await this.directReader.read(path, period, { requireProfit: this.requireProfitForRead ?? (this.status.profitSupported === true) });
    if (this.cancelled) throw Object.assign(new Error('读取已中断'), { code: 'READ_INTERRUPTED' });
    if (JSON.stringify(period) !== JSON.stringify(settlementWeekRange())) throw new Error('读取下级时本周日期范围发生变化，已停止读取');
    if (report) {
      this.currentReportPath = null; // Direct requests do not navigate the visible DOM.
      this.pendingDirectRequest = null;
      this.status.stage = '直接读取本周报表成功';
      this.status.lastQueryMs = this.status.directRead.lastMs;
    }
    return report;
  }

  async learnDirectReport(report) {
    const request = this.pendingDirectRequest;
    this.pendingDirectRequest = null;
    if (!request || !this.directReader || this.directReader.disabled || !Array.isArray(this.currentReportPath)) return;
    try {
      const data = await executeInFrames(this.window, `typeof respData === 'object' ? JSON.parse(JSON.stringify(respData)) : null`);
      const fullPath = await executeInFrames(this.window, `(() => {
        const links = [...document.querySelectorAll('#AgentReportNav a')];
        return links.length ? links.map(a => {
          const text = a.textContent.trim(); return text.match(/[（(]([^()（）]+)[）)]$/)?.[1] || text;
        }) : null;
      })()`);
      if (data && fullPath && this.directReader.learn(this.currentReportPath, this.reportPeriod, request, data, report, fullPath)) this.status.directRead.learned++;
    } catch { /* An unsupported page stays on the validated DOM reader. */ }
  }

  async readCrownGeneralAgentSettlement() {
    const dashboard = await executeInFrames(this.window, `(() => {
      const panel = document.querySelector('#data_right_scroll, .data_right_scroll');
      if (!panel || !panel.innerText.includes('总代理结果') || !panel.innerText.includes('总代理实货量')) return null;
      const numberTokens = text => (String(text || '').match(/-?[\\d,]+(?:\\.\\d+)?/g) || []);
      const rows = [...panel.querySelectorAll('[id^="accid_"]')].map(node => {
        const id = node.id.slice('accid_'.length);
        const accountCell = document.getElementById('td_' + id + '_fixed');
        const name = String(accountCell?.innerText || '').trim().split(/\\s+/)[0];
        return { name, values: numberTokens(node.innerText) };
      });
      if (!rows.length || rows.some(row => !row.name || row.values.length < 2)) return null;
      const firstRow = panel.querySelector('[id^="accid_"]');
      const totalNode = firstRow?.previousElementSibling;
      const total = numberTokens(totalNode?.innerText);
      if (total.length < 2) return null;
      return { total, agents: rows };
    })()`, value => Boolean(value));
    if (dashboard) return parseCrownDashboardDetails(dashboard);
    const rawRows = await executeInFrames(this.window, `(() => {
      const table = [...document.querySelectorAll('table')].find(candidate => {
        const text = candidate.innerText || '';
        const rows = [...candidate.querySelectorAll('tr')];
        const total = rows.find(row => row.cells?.[0]?.innerText?.trim() === '总计');
        return text.includes('总代理帐号') && text.includes('总代理结果') && text.includes('总代理实货量')
          && total && !/\\*[A-Z_0-9]+\\*/.test(total.innerText || '');
      });
      if (!table) return null;
      return [...table.querySelectorAll('tr')].map(row => [...row.cells].map(cell => ({ text: cell.innerText, colspan: cell.colSpan, rowspan: cell.rowSpan })));
    })()`);
    if (!rawRows) throw new Error('皇冠总代理明细表格不存在或仍是模板数据');
    return parseCrownGeneralAgentTable(splitReportRows(rawRows, 16));
  }

  async drillIntoAgent(name, expectedDepth, retried = false) {
    const target = jsString(name);
    const clicked = await executeInFrames(this.window, `(() => {
      const tables = [...document.querySelectorAll('table')];
      const table = [document.querySelector('#mytable'), ...tables].filter(Boolean)
        .find(t => /应收下线/.test(t.innerText) && /合计/.test(t.innerText));
      if (!table) return null;
      const row = [...table.querySelectorAll('tr')].find(tr => tr.cells?.[0]?.innerText?.trim() === ${target});
      if (!row) return null;
      const first = row.cells[0];
      const control = first.querySelector('a,button,[role="button"]')
        || (first.hasAttribute('onclick') ? first : null)
        || (row.hasAttribute('onclick') ? row : null);
      if (!control) return { noDescendants: true };
      const before = table.innerText;
      control.click();
      return { before };
    })()`, (result) => result !== null && result !== undefined);
    if (!clicked) throw new Error(`报表中找不到代理“${name}”`);
    if (clicked.noDescendants) return false;
    const changed = await waitUntilAnyFrame(this.window, `(() => {
      const table = [document.querySelector('#mytable'), ...document.querySelectorAll('table')].filter(Boolean)
        .find(t => /应收下线/.test(t.innerText) && /合计/.test(t.innerText));
      return Boolean(table && table.innerText !== ${jsString(clicked.before)});
    })()`, 12000);
    if (!changed) {
      const failure = await this.readLoginFailure();
      if (failure) throw new Error(`网站提示：${failure}`);
      if (!await this.isLoggedIn()) throw new Error('读取下级时登录状态已失效');
      if (this.window.webContents.isLoading()) throw new Error('下级报表加载超时');
      // Only a healthy, unchanged parent report can be treated as a terminal branch.
      await this.verifyReportPeriod(expectedDepth - 1);
      const healthy = await executeInFrames(this.window, `(() => {
        const text = document.body.innerText || '';
        const table = [document.querySelector('#mytable'), ...document.querySelectorAll('table')].filter(Boolean)
          .find(t => /应收下线/.test(t.innerText) && /合计/.test(t.innerText));
        return Boolean(table && table.innerText === ${jsString(clicked.before)} && !/加载中|请稍候|请求失败|网络错误|系统错误|服务异常|超时/.test(text));
      })()`, Boolean);
      if (!healthy) throw new Error('下级页面未正常响应，保留读取失败状态');
      if (!retried) return this.drillIntoAgent(name, expectedDepth, true);
      return false;
    }
    await this.verifyReportPeriod(expectedDepth);
    this.previousReportText = clicked.before;
    return true;
  }

  async readDescendantSettlement(path) {
    if (path.length > MAX_DESCENDANT_DEPTH) throw new Error('最多读取四级代理');
    const currentWeek = settlementWeekRange();
    if (this.directReader && this.reportPeriod && (this.reportPeriod.start !== currentWeek.start || this.reportPeriod.end !== currentWeek.end)) {
      throw new Error('读取下级时本周日期范围发生变化，已停止读取');
    }
    const direct = this.reportEvidenceSupported(path) ? null : await this.tryDirectReport(path);
    if (direct) return direct;
    this.pendingDirectRequest = null;
    const expectedPeriod = this.reportPeriod ? `${this.reportPeriod.start}/${this.reportPeriod.end}` : '';
    const current = this.currentReportPath;
    const canContinue = Array.isArray(current) && current.length <= path.length && current.every((name, index) => path[index] === name);
    if (!canContinue) {
      await this.openThisWeekReport();
      this.currentReportPath = [];
    }
    if (expectedPeriod && `${this.reportPeriod.start}/${this.reportPeriod.end}` !== expectedPeriod) {
      throw new Error('读取下级时本周日期范围发生变化，已停止读取');
    }
    for (const [index, name] of path.entries()) {
      if (index < this.currentReportPath.length) continue;
      this.status.stage = `正在读取 ${path.join(' / ')} 的下级`;
      this.currentReportPath = null;
      const drilled = await this.drillIntoAgent(name, index + 2);
      this.currentReportPath = path.slice(0, drilled ? index + 1 : index);
      if (!drilled) return { value: 0, agents: [] };
    }
    return this.readCurrentSettlement();
  }

  async readBranchWithRecovery(path) {
    if (this.cancelled) throw Object.assign(new Error('读取已中断'), { code: 'READ_INTERRUPTED' });
    try {
      return await boundedOperation(async () => {
        if (this.branchPageLost) {
          this.status.recoveryAction = '分支超时后重建报表页，复用登录会话';
          await this.open();
          await this.withDialogGuard(async () => {
            if (this.status.agentUrl) await load(this.window, this.status.agentUrl);
            await this.readThisWeekSettlement({ rebuild: false });
          });
          this.branchPageLost = false;
        }
        return this.withDialogGuard(() => this.readDescendantSettlement(path));
      }, this.branchTimeoutMs || 35000, () => {
        this.disposeDirectReader();
        const previous = this.window;
        this.window = null;
        this.currentReportPath = null;
        this.branchPageLost = true;
        if (previous && !previous.isDestroyed()) destroyMarketWindow(previous);
      });
    } catch (error) {
      if (error.code === 'READ_WATCHDOG') error.code = 'BRANCH_TIMEOUT';
      throw error;
    }
  }

  disposeDirectReader() {
    this.directReader?.cancel();
    if (this.directSession) this.directSession.webRequest.onBeforeRequest(null);
    this.directReader = null;
    this.directSession = null;
    this.pendingDirectRequest = null;
  }

  async close() {
    this.disposeDirectReader();
    if (this.ocr) await this.ocr.terminate().catch(() => {});
    if (this.ownsWindow && this.window && !this.window.isDestroyed()) destroyMarketWindow(this.window);
  }
}

class MonitorService {
  constructor(store, onChange, network = {}) {
    this.store = store;
    this.processStartedAt = new Date().toISOString();
    this.onChange = onChange;
    this.telegramFetch = network.fetch || ((...args) => net.fetch(...args));
    this.resolveTelegramProxy = network.resolveProxy || ((url) => session.defaultSession.resolveProxy(url));
    this.pairingClient = network.pairingClient || new PairingClient();
    if (this.pairingClient.network) this.pairingClient.network.onTransition = entry => this.store.update(data => {
      data.notificationNetworkTimeline = [...(data.notificationNetworkTimeline || []), { ...entry, pending: (data.notificationOutbox || []).length }].slice(-300);
    });
    this.createSiteClient = network.createSiteClient || ((account, status) => new SiteClient(account, status));
    this.runtime = new Map();
    this.inFlight = new Set();
    this.revisions = new Map();
    this.resetRequested = new Set();
    this.rerunRequested = new Set();
    this.fullScanRequested = new Set();
    this.viewWindows = new Map();
    this.drawWindows = new Map();
    this.createDrawWindow = network.createDrawWindow || (options => new BrowserWindow(options));
    this.openingViews = new Set();
    this.timer = null;
    this.commandTimer = null;
    this.drawTimer = null;
    this.drawPollRunning = false;
    this.drawState = new Map();
    this.drawPending = new Map();
    this.drawPollMs = network.drawPollMs || DRAW_POLL_MS;
    this.drawReadDelayMs = network.drawReadDelayMs ?? DRAW_READ_DELAY_MS;
    this.commandPollRunning = false;
    this.commandHealth = { state: 'waiting', consecutiveFailures: 0, lastSuccessAt: '', lastFailureAt: '', nextPollAt: '', code: '', phase: '' };
    this.commandReplies = new CommandReplies(store, this.pairingClient);
    this.activeReads = new Map();
    this.suspended = false;
    this.stopped = false;
    this.nextAutomaticStartAt = 0;
    this.operationTimeoutMs = network.operationTimeoutMs || 150000;
    this.rootReportTimeoutMs = Math.min(this.operationTimeoutMs, network.rootReportTimeoutMs || 45000);
    this.outbox = new NotificationOutbox(store, (text, metadata) => this.deliverOperationalTelegram(text, metadata), {
      quiet: () => inQuietHours(this.store.state.alertPolicy || {}), changed: onChange,
    });
  }

  async telegramRequest(botToken, method, init = {}) {
    const token = String(botToken || '').trim();
    if (!token) throw new Error('请先填写 Bot Token');
    try {
      return await this.telegramFetch(`https://api.telegram.org/bot${token}/${method}`, {
        ...init,
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      let proxy = '';
      try {
        proxy = String(await this.resolveTelegramProxy('https://api.telegram.org') || '');
      } catch {}
      const proxyHint = !proxy || /^DIRECT$/i.test(proxy)
        ? '当前为网络直连；如果服务器无法访问 Telegram，请在 Clash Verge 开启“系统代理”后重试'
        : `已使用 Windows 系统代理（${proxy}），请确认代理程序正在运行`;
      const code = error?.cause?.code || error?.code;
      throw new Error(`Telegram 网络连接失败：${proxyHint}${code ? `（${code}）` : ''}`);
    }
  }

  async telegramJson(botToken, method, init = {}) {
    const response = await this.telegramRequest(botToken, method, init);
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.ok) {
      const description = String(payload?.description || '').trim();
      throw new Error(`Telegram 请求失败（${response.status}）${description ? `：${description}` : ''}`);
    }
    return payload;
  }

  async startTelegramPairing() {
    if (this.store.state.telegram.pairing?.paired) throw new Error('请先解除当前绑定，再重新配对');
    const oldToken = this.store.state.telegram.pairing?.token;
    if (oldToken) await this.pairingClient.unlink(oldToken).catch(() => {});
    const pairing = await this.pairingClient.start();
    this.store.update((data) => {
      data.telegram.pairing = {
        token: pairing.token,
        code: pairing.code,
        expiresAt: pairing.expiresAt,
        botUsername: pairing.botUsername,
        paired: false,
      };
    });
    this.onChange();
    return { code: pairing.code, expiresAt: pairing.expiresAt, botUsername: pairing.botUsername };
  }

  async checkTelegramPairing() {
    const pairing = this.store.state.telegram.pairing;
    if (!pairing?.token) return { paired: false };
    let result;
    try {
      result = await this.pairingClient.status(pairing.token);
    } catch (error) {
      if (error.status !== 401) throw error;
      this.store.update((data) => {
        data.telegram.pairing = null;
        data.telegram.mode = 'off';
      });
      this.store.addEvent('error', 'Telegram 配对已失效，请重新生成配对码');
      this.onChange();
      return { paired: false, invalidated: true };
    }
    if (result.paired && !pairing.paired) {
      this.store.update((data) => {
        data.telegram.pairing.paired = true;
        data.telegram.mode = 'pairing';
      });
      this.store.addEvent('success', 'Telegram 已通过配对码绑定');
      this.onChange();
    }
    return { paired: Boolean(result.paired) };
  }

  async unlinkTelegramPairing() {
    const token = this.store.state.telegram.pairing?.token;
    if (!token) return;
    try {
      await this.pairingClient.unlink(token);
    } catch (error) {
      if (error.status !== 401) throw error;
    }
    this.store.update((data) => {
      data.telegram.pairing = null;
      data.telegram.mode = 'off';
    });
    this.store.addEvent('success', 'Telegram 配对已解除');
    this.onChange();
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    this.outbox.stopped = false;
    this.timer = setInterval(() => this.tick(), 10000);
    this.commandTimer = setInterval(() => void this.pollTelegramCommands(), 15000);
    this.drawTimer = setInterval(() => void this.pollDraws(), this.drawPollMs);
    void this.tick();
    setTimeout(() => void this.pollTelegramCommands(), 3000);
    setTimeout(() => void this.pollDraws(), 2000);
  }

  stop() {
    this.stopped = true;
    this.outbox.stopped = true;
    for (const controller of this.activeReads.values()) controller.abort();
    clearInterval(this.timer);
    clearInterval(this.commandTimer);
    clearInterval(this.drawTimer);
    this.timer = null;
    this.drawTimer = null;
    this.drawPending.clear();
    const windows = [...this.viewWindows.values(), ...this.drawWindows.values()];
    this.drawWindows.clear();
    this.viewWindows.clear();
    this.openingViews.clear();
    for (const win of windows) {
      if (!win.isDestroyed()) destroyMarketWindow(win);
    }
  }

  async pollTelegramCommands() {
    if (this.stopped || this.suspended) return;
    if (this.commandPollRunning) return;
    const pairing = this.store.state.telegram.pairing;
    if (this.store.state.telegram.mode !== 'pairing' || !pairing?.paired || !pairing.token) return;
    if (this.commandHealthToken !== pairing.token) {
      this.commandHealthToken = pairing.token;
      this.commandHealth = { state: 'waiting', consecutiveFailures: 0, lastSuccessAt: '', lastFailureAt: '', nextPollAt: '', code: '', phase: '' };
    }
    if (Date.parse(this.commandHealth.nextPollAt) > Date.now()) return;
    this.commandPollRunning = true;
    let phase = 'poll';
    try {
      if (this.commandReplies.current()) {
        phase = 'reply';
        await this.commandReplies.resume(pairing.token);
        this.commandHealth = { ...this.commandHealth, state: 'ok', category: '', consecutiveFailures: 0, nextPollAt: '', code: '', phase: '' };
        this.onChange(); return;
      }
      const command = await this.pairingClient.nextCommand(pairing.token);
      if (this.stopped || this.suspended) return; // Non-consuming pending command remains server-side.
      const restored = this.commandHealth.state === 'failed';
      this.commandHealth = { ...this.commandHealth, state: 'ok', category: '', consecutiveFailures: 0, lastSuccessAt: new Date().toISOString(), nextPollAt: '', code: '', phase: '' };
      if (restored) this.store.addEvent('success', 'Telegram 指令同步已恢复（不代表消息已发送）');
      if (restored) this.onChange();
      if (!command?.command) return;
      phase = 'reply';
      const request = typeof command.command === 'string' ? { type: command.command } : command.command;
      const respond = async (text, options = {}) => {
        if (this.store.state.telegram.mode !== 'pairing' || this.store.state.telegram.pairing?.token !== pairing.token) throw Error('指令收件人已变化，原指令留待原设备恢复');
        this.commandReplies.prepare(command.id, text, options.replyMarkup);
        await this.commandReplies.resume(pairing.token);
      };
      const enabled = this.store.state.accounts.filter((account) => account.enabled);
      const panel = telegramQueryPanel();
      if (request.type === 'accounts') {
        const accountPanel = telegramAccountPanel(pairing.token, enabled);
        await respond(accountPanel ? '👤 请选择要刷新的启用账号：' : '没有可用的账号按钮，请在桌面端确认启用账号后重试。', { replyMarkup: accountPanel || panel });
        return;
      }
      if (request.type === 'status') {
        const rows = enabled.slice(0, 20).map((account) => {
          const status = this.status(account.id);
          const lastSuccess = status.lastSuccessAt ? new Date(status.lastSuccessAt).toLocaleString('zh-CN') : '尚无成功读取';
          return `${account.name}：${telegramStatusLabel(status.status)}\n最近成功读取：${lastSuccess}${status.error ? `\n说明：${status.error}` : ''}`;
        });
        await respond(`📋 交收监控状态\n${rows.join('\n\n') || '当前没有启用账号。'}`.slice(0, 3400), { replyMarkup: panel });
        return;
      }
      const requested = request.type === 'check' && request.accountId
        ? enabled.filter((account) => account.id === request.accountId)
        : request.type === 'check' && request.argument
          ? enabled.filter((account) => account.name === request.argument) : enabled;
      if (request.type === 'check' && (request.accountId || request.argument) && !requested.length) {
        await respond(request.accountId ? '该账号已停用或不存在，请重新打开账号列表。' : `未找到启用账号：${request.argument}`, { replyMarkup: panel }); return;
      }
      if (['report', 'top', 'check'].includes(request.type)) await Promise.allSettled(requested.map((account) => this.check(account.id)));
      if (request.type === 'alerts') {
        const rows = (this.store.state.alertRecords || []).slice(0, 10).map((item) => `${item.status === 'sent' ? '✅' : '❌'} ${item.accountName} / ${displayProfitPath(item.agentPath || []).join(' / ')} · ${item.alertType === 'delta' ? `变化 ${item.change > 0 ? '+' : ''}${item.change}` : `金额 ${item.value > 0 ? '+' : ''}${item.value}`} · ${new Date(item.time).toLocaleString('zh-CN')}`);
        await respond(`🧾 最近提醒记录\n${rows.join('\n') || '暂无记录'}`, { replyMarkup: panel }); return;
      }
      if (request.type === 'top') {
        const rows = requested.flatMap((account) => this.status(account.id).subagents.filter((agent) => !agent.stale && Number.isFinite(agent.value)).map((agent) => ({ account: account.name, agent, value: agent.value }))).sort((a, b) => Math.abs(b.value) - Math.abs(a.value)).slice(0, 10).map((item, index) => `${index + 1}. ${item.account} / ${item.agent.path.join(' / ')}：${item.value > 0 ? '+' : ''}${item.value.toLocaleString('zh-CN')}`);
        const failed = requested.filter((account) => {
          const status = this.status(account.id);
          return status.status === 'error' && !status.subagents.some((agent) => !agent.stale);
        }).map((account) => account.name);
        const note = failed.length ? `\n⚠️ ${failed.join('、')} 本次刷新失败，排行不包含过期数据。` : '';
        await respond(`🏆 当前金额前 10 名\n${rows.join('\n') || '暂无本次成功读取的数据'}${note}`, { replyMarkup: panel }); return;
      }
      const rows = requested.map((account) => {
        const status = this.status(account.id);
        const period = status.reportPeriod ? `${status.reportPeriod.start}—${status.reportPeriod.end}` : '未读取';
        const agents = status.subagents || [];
        const fresh = agents.filter(agent => agent.profitOnly ? !agent.profitStale : !agent.stale);
        const stale = agents.filter(agent => agent.profitOnly ? agent.profitStale : agent.stale);
        const values = (fresh.length ? fresh : stale).map((agent) => `${displayProfitPath(agent.path).join(' / ')} ${agent.noData ? '本周暂无数据' : agent.profitOnly ? `盈亏结果：${Number.isFinite(agent.profitValue) ? `${agent.profitValue > 0 ? '+' : ''}${agent.profitValue}` : '未取得'}` : `${agent.value > 0 ? '+' : ''}${agent.value}`}${(agent.profitOnly ? agent.profitStale : agent.stale) ? '（上次成功读取，已过期）' : ''}`).slice(0, 12);
        const refreshState = !fresh.length && (status.status === 'error' || status.status === 'manual' || stale.length)
          ? `本次刷新失败：${status.error || '读取失败'}；以下为上次成功读取的过期数据`
          : stale.length
            ? `本次刷新部分完成：${fresh.length} 项本次成功读取，${stale.length} 项保留的过期数据${status.error ? `；${status.error}` : ''}`
            : `本次刷新成功：${fresh.length} 项数据已更新`;
        return [`账号：${account.name} · ${period}`, refreshState, values.join('\n') || (status.status === 'error' ? '没有可用的历史数据' : '暂无成功读取的数据')].join('\n');
      });
      await respond(`${request.type === 'check' ? '🔄 刷新完成' : '📊 当前盘口报表'}\n${rows.join('\n\n')}`.slice(0, 3400), { replyMarkup: panel });
      this.store.addEvent('success', `已响应 Telegram /${request.type} 指令`); this.onChange();
    } catch (error) {
      const failures = this.commandHealth.consecutiveFailures + 1;
      const delay = Math.min(120000, 15000 * 2 ** Math.min(failures, 3));
      const code = error.code === 'COMMAND_CONFIRMATION_REQUIRED' ? error.code : Number.isInteger(error.status) ? `HTTP_${error.status}` : 'COMMAND_NETWORK_OR_SERVICE';
      const previous = this.commandHealth;
      this.commandHealth = { ...previous, state: 'failed', category: telegramFault(error), consecutiveFailures: failures, lastFailureAt: new Date().toISOString(), nextPollAt: new Date(Date.now() + delay).toISOString(), code, phase: phase === 'reply' && this.commandReplies.current()?.stage === 'sent' ? 'ack' : phase };
      if (previous.state !== 'failed' || previous.code !== code || Date.now() - (this.commandFailureLoggedAt || 0) >= 300000) {
        this.store.addEvent('error', `Telegram ${phase === 'poll' ? '指令同步' : '指令执行/回复'}失败：${telegramFault(error)}（${code}），${delay / 1000}秒后重试同步；不自动重放已取出的指令`);
        this.commandFailureLoggedAt = Date.now();
      }
      this.onChange();
    } finally { this.commandPollRunning = false; }
  }

  async openAccountView(accountId) {
    if (this.stopped || this.maintenance?.running) throw new Error('监控已停止或正在安全清理，请稍后再打开');
    const account = this.store.state.accounts.find((item) => item.id === accountId);
    if (!account) throw new Error('账号不存在');
    const existing = this.viewWindows.get(accountId);
    if (existing && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return;
    }
    if (this.inFlight.has(accountId)) throw new Error('账号正在自动检查，请等待本次检查完成后再打开盘内查看');
    if (this.openingViews.has(accountId)) throw new Error('正在打开盘内查看，请稍候');
    const viewRevision = this.revisions.get(accountId) || 0;
    this.openingViews.add(accountId);
    try {
      const status = this.status(accountId);
      let targetUrl = status.agentUrl;
      if (!targetUrl) {
        const resolver = new SiteClient(structuredClone(account), status);
        try {
          await resolver.open();
          targetUrl = await resolver.discoverAgentUrl();
          status.agentUrl = targetUrl;
        } finally {
          await resolver.close();
        }
      }
      if (this.stopped || !this.store.state.accounts.some((item) => item.id === accountId) || (this.revisions.get(accountId) || 0) !== viewRevision) {
        throw new Error('账号配置已经变化，请重新打开盘内查看');
      }
      const win = new BrowserWindow({
        show: false,
        width: 1280,
        height: 900,
        title: `${account.name} - 盘内查看`,
        webPreferences: {
          partition: partitionForAccount(accountId),
          backgroundThrottling: false,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      await win.webContents.session.setProxy({ mode: 'direct' });
      await guardSettlementDialogs(win, () => this.noteSettlementDialog(accountId));
      if (accountSystemId(account) === 'crown') {
        win.webContents.setUserAgent(CROWN_BROWSER_USER_AGENT);
      }
      this.viewWindows.set(accountId, win);
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.on('closed', () => {
        const wasCurrent = this.viewWindows.get(accountId) === win;
        if (wasCurrent) this.viewWindows.delete(accountId);
        const current = this.store.state.accounts.find((item) => item.id === accountId);
        if (wasCurrent && current?.enabled) setImmediate(() => void this.check(accountId));
      });
      try {
        const crown = accountSystemId(account) === 'crown';
        // 盘内查看必须和自动检查一样避开已失效的备用域名；否则会把一次
        // hga030 的证书错误留在状态中，之后无法打开用户刚登录的有效会话。
        let viewClient = null;
        if (crown) {
          viewClient = new SiteClient(account, status);
          viewClient.window = win;
          targetUrl = await viewClient.loadCrownLoginPage(targetUrl);
          status.agentUrl = targetUrl;
        } else {
          await load(win, targetUrl);
        }
        const crownLoggedIn = `Boolean(document.querySelector('#left_dsearch_user_type, #date_div_600')) || /绩效概况/.test(document.body.innerText)`;
        let crownHumanVerification = false;
        if (crown && !await executeInFrames(win, crownLoggedIn, Boolean)) {
          await viewClient.selectCrownLoginEntry();
        }
        if (!await (crown
          ? executeInFrames(win, crownLoggedIn, Boolean)
          : win.webContents.executeJavaScript(`/报表查询/.test(document.body.innerText) && !/管理员登录/.test(document.body.innerText)`, true))) {
          const crownSecurityCode = crown && Boolean(String(account.securityCode || ''));
          const ready = crown
            ? await waitUntilAnyFrame(win, `document.querySelectorAll('input:not([type=button]):not([type=submit]):not([type=hidden])').length >= ${crownSecurityCode ? 3 : 2}`, 12000)
            : await waitUntil(win, `document.querySelectorAll('input:not([type=button]):not([type=submit]):not([type=hidden])').length >= 3`, 12000);
          if (!ready) throw new Error('盘内登录页加载失败');
          if (crown) await executeInFrames(win, crownLoginPrefillScript(account.username, account.password, account.securityCode), () => true);
          else await executePageAction(win, loginPrefillScript(account.username, account.password));
          if (crown && viewClient) crownHumanVerification = await viewClient.crownHumanVerificationRequired();
        }
        win.show();
        win.focus();
        status.stage = crownHumanVerification ? '皇冠图形验证已检测；已预填资料，请完成验证后登录' : crown ? '皇冠盘内查看已打开；已预填登录资料，可手动登录' : '盘内查看已打开；可手动输入验证码';
        this.onChange();
      } catch (error) {
        this.viewWindows.delete(accountId);
        if (!win.isDestroyed()) destroyMarketWindow(win);
        throw error;
      }
    } finally {
      this.openingViews.delete(accountId);
    }
  }

  status(accountId) {
    if (!this.runtime.has(accountId)) {
      const account = this.store.state.accounts.find((item) => item.id === accountId);
      const snapshot = account?.agentSnapshot;
      const metric = metricForAccount(account);
      const snapshotMatchesMetric = snapshot?.metric === metric.id || (!snapshot?.metric && metric.id === 'receivable-downline');
      const cached = snapshotMatchesMetric && Array.isArray(snapshot?.agents) ? snapshot.agents : [];
      this.runtime.set(accountId, {
        status: 'waiting',
        subagents: applySubagentAlertSteps(cached.map((agent) => ({ ...agent, stale: true, profitStale: true, staleReason: 'waiting' })), account?.subagentThresholds),
        subagentCount: snapshotMatchesMetric ? cached.filter((agent) => agent.path?.length === 1).length : null,
        reportPeriod: snapshotMatchesMetric ? snapshot?.period || null : null,
        consecutiveFailures: account?.monitorHealth?.consecutiveFailures || 0,
        lastSuccessAt: account?.monitorHealth?.lastSuccessAt || '',
        // v1 notifications fired once immediately and only used the configured
        // count for a second escalation.  Do not treat that old marker as a
        // threshold-era incident, otherwise an upgrade can emit a misleading
        // recovery message without having sent a threshold alert.
        failureNotified: account?.monitorHealth?.alertThresholdVersion === 2 && Boolean(account?.monitorHealth?.failureNotified),
        escalationNotified: Boolean(account?.monitorHealth?.escalationNotified),
        manualNotified: Boolean(account?.monitorHealth?.manualNotified),
        freshnessNotified: Boolean(account?.monitorHealth?.freshnessNotified),
        freshnessSince: account?.monitorHealth?.freshnessSince || new Date().toISOString(),
      });
    }
    return this.runtime.get(accountId);
  }

  updateSubagentAlertStep(accountId, path, alertStep, remark = '', deltaAlertStep = null, profitAlertStep = null) {
    const status = this.status(accountId);
    const key = agentPathKey(path);
    const subagent = status.subagents?.find((item) => agentPathKey(item.path) === key);
    const changedBase = subagent?.alertStep !== alertStep;
    const changedProfit = subagent?.profitAlertStep !== profitAlertStep;
    if (subagent) Object.assign(subagent, { alertStep, remark, deltaAlertStep, profitAlertStep, customized: true });
    for (const candidateKey of Object.keys(status.alertCandidates || {})) {
      try {
        const [candidatePath] = JSON.parse(Buffer.from(candidateKey.split(':').at(-1), 'base64url').toString());
        if (agentPathKey(candidatePath) === key && (candidateKey.includes(':' + PROFIT_METRIC + ':') ? changedProfit : changedBase)) delete status.alertCandidates[candidateKey];
      } catch { delete status.alertCandidates[candidateKey]; }
    }
    // Coalesce settings edits; never invalidate a healthy in-flight report.
    status.recheckRequested = true;
    if (this.inFlight.has(accountId)) this.rerunRequested.add(accountId);
    else status.nextCheckAt = new Date(Date.now() + 1000).toISOString();
  }

  async processDeltaAlerts(account, status, period, metric, quiet, notificationFailures) {
    const periodKey = `${period.start}/${period.end}`;
    const stored = this.store.state.accounts.find((item) => item.id === account.id);
    const history = deltaHistoryForPeriod(stored?.deltaHistory, periodKey, metric.id);
    const baselines = {};
    for (const subagent of status.subagents.filter((item) => !item.stale && Number.isFinite(item.value))) {
      if (!(Number(subagent.deltaAlertStep) > 0)) continue;
      const key = agentPathKey(subagent.path);
      const previous = history.agents[key];
      const baseline = { value: subagent.value, readAt: subagent.readAt || new Date().toISOString() };
      const change = Number.isFinite(previous?.value) ? subagent.value - previous.value : null;
      const shouldSend = !quiet && Number.isFinite(subagent.deltaAlertStep) && subagent.deltaAlertStep > 0 && Number.isFinite(change) && Math.abs(change) >= subagent.deltaAlertStep;
      if (shouldSend) {
        try {
          const sign = change > 0 ? '+' : '';
          const record = { alertType: 'delta', accountId: account.id, accountName: account.name, agentName: subagent.name, agentPath: subagent.path, value: subagent.value, change, alertStep: subagent.deltaAlertStep, remark: subagent.remark, period };
          const receipt = await this.sendOperationalTelegram([
            `↕️ ${metric.valueLabel}变化量提醒`, `账号：${account.name}`,
            metric.usesSubagents ? `${metric.agentLabel || '代理层级'}：${subagent.path.join(' / ')}` : `监控项：${metric.label}`,
            subagent.remark ? `备注：${subagent.remark}` : '', `报表区间：${periodKey.replace('/', '—')}`,
            `上次成功读取：${previous.value > 0 ? '+' : ''}${previous.value.toLocaleString('zh-CN')}`,
            `当前值：${subagent.value > 0 ? '+' : ''}${subagent.value.toLocaleString('zh-CN')}`,
            `本次变化：${sign}${change.toLocaleString('zh-CN')}`, `变化提醒阈值：${subagent.deltaAlertStep.toLocaleString('zh-CN')}`,
            `时间：${new Date().toLocaleString('zh-CN')}`,
          ].filter(Boolean).join('\n'), 'amount', { record, commit: data => {
            const current = data.accounts.find(item => item.id === account.id);
            if (!current) throw new Error('账号已删除');
            current.deltaHistory = deltaHistoryForPeriod(current.deltaHistory, periodKey, metric.id);
            current.deltaHistory.agents[key] = baseline;
          } });
          this.recordAlertAttempt({ status: 'sent', alertType: 'delta', accountId: account.id, accountName: account.name, agentName: subagent.name, agentPath: subagent.path, value: subagent.value, change, alertStep: subagent.deltaAlertStep, remark: subagent.remark, period }, receipt);
          this.store.addEvent('alert', `${account.name} / ${subagent.path.join(' / ')}：本次变化 ${sign}${change.toLocaleString('zh-CN')} ${receipt?.queued ? '已加入通知队列' : '已发送 Telegram 提醒'}`, account.id);
        } catch (error) {
          const message = `${subagent.name}：变化量提醒发送失败：${error.message || error}`;
          notificationFailures.push(message); subagent.alertError = error.message || String(error);
          this.recordAlertAttempt({ status: 'failed', alertType: 'delta', accountId: account.id, accountName: account.name, agentPath: subagent.path, value: subagent.value, change, alertStep: subagent.deltaAlertStep, remark: subagent.remark, error: subagent.alertError, period });
          this.store.addEvent('error', `${account.name} / ${message}`, account.id); continue;
        }
      }
      if (previous?.value !== baseline.value) baselines[key] = baseline;
    }
    if (Object.keys(baselines).length) this.store.update(data => {
      const current = data.accounts.find(item => item.id === account.id); if (!current) return;
      current.deltaHistory = deltaHistoryForPeriod(current.deltaHistory, periodKey, metric.id);
      Object.assign(current.deltaHistory.agents, baselines);
    });
  }

  async clearAccountSession(accountId) {
    const partition = partitionForAccount(accountId);
    clearDirectSession(session.fromPartition(partition));
    await session.fromPartition(partition).clearStorageData();
  }

  async invalidateAccount(accountId) {
    this.store.update(data => {
      const account = data.accounts.find(item => item.id === accountId);
      if (account) { delete account.scanCheckpoint; delete account.leafCache; }
    });
    if (this.store.state.accounts.some(account => account.id === accountId)) this.fullScanRequested.add(accountId);
    else this.fullScanRequested.delete(accountId);
    const view = this.viewWindows.get(accountId);
    this.closeDrawWindow(accountId);
    this.viewWindows.delete(accountId);
    this.openingViews.delete(accountId);
    if (view && !view.isDestroyed()) destroyMarketWindow(view);
    this.revisions.set(accountId, (this.revisions.get(accountId) || 0) + 1);
    if (this.inFlight.has(accountId)) {
      this.resetRequested.add(accountId);
      return;
    }
    await this.clearAccountSession(accountId).catch(() => {});
    this.runtime.delete(accountId);
  }

  requestRecheck(accountId) {
    this.revisions.set(accountId, (this.revisions.get(accountId) || 0) + 1);
    if (this.inFlight.has(accountId)) {
      this.rerunRequested.add(accountId);
      return;
    }
    const current = this.store.state.accounts.find((item) => item.id === accountId);
    if (current?.enabled) setImmediate(() => void this.check(accountId));
  }

  requestFullScan(accountId) {
    const account = this.store.state.accounts.find(item => item.id === accountId);
    if (!account?.enabled) throw new Error('请先启用账号，再进行全量扫描');
    this.fullScanRequested.add(accountId);
    this.store.update(data => {
      const current = data.accounts.find(item => item.id === accountId);
      delete current.scanCheckpoint; delete current.leafCache;
    });
    this.requestRecheck(accountId);
  }

  usesDrawTrigger(account) {
    return accountSystemId(account) === 'system-166' && account.drawTriggerEnabled !== false;
  }

  fixedNextCheck(account) {
    return new Date(Date.now() + Math.max(1, Number(account.intervalMinutes) || 5) * 60000).toISOString();
  }

  pauseForMarket(account, status) {
    const schedule = marketSchedule();
    if (!schedule.closed) {
      if (status.status === 'market-closed' && status.marketPreviousStatus === 'manual') {
        status.status = 'manual';
        status.stage = status.marketPreviousStage || '等待手动处理';
        status.openingRecovery = false;
        status.nextCheckAt = null;
      }
      return false;
    }
    if (status.status !== 'market-closed') {
      status.marketPreviousStatus = status.status;
      status.marketPreviousStage = status.stage;
      status.openingRecovery = true;
    }
    status.status = 'market-closed';
    status.stage = '停盘中，07:00 开盘，07:00:30 恢复读取';
    status.nextCheckAt = schedule.nextReadAt;
    status.waitingForDraw = false;
    status.drawNextProbeAt = 0;
    status.drawSuggestedPollMs = 0;
    status.drawTrigger = { ...(status.drawTrigger || {}), enabled: this.usesDrawTrigger(account), state: '停盘中，开奖检测已暂停', nextReadAt: '', nextProbeAt: '', fallback: false, error: '' };
    this.closeDrawWindow(account.id);
    this.activeReads.get(account.id)?.abort();
    const day = new Date().toLocaleDateString('sv-SE');
    if (!status.running && !this.openingViews.has(account.id) && status.pageMaintenanceDay !== day) {
      const win = this.viewWindows.get(account.id);
      if (win && !win.isDestroyed() && !win.isVisible()) {
        clearDirectSession(win.webContents?.session);
        destroyMarketWindow(win);
        this.viewWindows.delete(account.id);
        status.pageMaintenanceDay = day;
        status.maintenanceNote = '停盘期间已重建后台页面，登录会话和提醒档位保留';
      }
      this.drawState.delete(account.id);
    }
    this.drawPending.delete(account.id);
    return true;
  }

  closeDrawWindow(accountId) {
    const win = this.drawWindows.get(accountId);
    this.drawWindows.delete(accountId);
    if (win && !win.isDestroyed()) destroyMarketWindow(win);
  }

  async tryDrawQuery(client, account, win) {
    const status = this.status(account.id);
    if (!win.settlementDrawQuery || !client.readSettledDrawQuery || Date.parse(status.drawApiRetryAt) > Date.now()) return null;
    try {
      const draw = await client.readSettledDrawQuery(win.settlementDrawQuery);
      status.drawApiError = ''; status.drawApiRetryAt = ''; status.drawApiState = 'ok';
      return draw;
    } catch (error) {
      const code = /^DRAW_[A-Z_0-9]+$/.test(error.code || '') ? error.code : 'DRAW_API_NETWORK_ERROR';
      status.drawApiError = code; status.drawApiFailedAt = new Date().toISOString();
      status.drawApiRetryAt = new Date(Date.now() + (code.startsWith('DRAW_API_') && code !== 'DRAW_API_NETWORK_ERROR' ? 600000 : 60000)).toISOString();
      status.drawApiState = 'cooldown';
      return null;
    }
  }

  async readDrawState(client, account, reportWindow) {
    const existing = this.drawWindows.get(account.id);
    if (existing && !existing.isDestroyed()) {
      client.window = existing;
      const queried = await this.tryDrawQuery(client, account, existing);
      if (queried) return queried;
      try { return await client.readLatestSettledDraw(); }
      catch (error) {
        if (error.code !== 'DRAW_NOT_FOUND') throw error;
        await this.openInstantDrawPage(existing);
        return client.readLatestSettledDraw();
      }
    }
    try { return await client.readLatestSettledDraw(); }
    catch (error) {
      if (error.code !== 'DRAW_NOT_FOUND') throw error;
    }
    if (client.cancelled || this.stopped || this.suspended) throw Object.assign(new Error('开奖检测已中断'), { code: 'READ_INTERRUPTED' });
    // A dedicated authenticated home document keeps its dynamic header alive
    // without navigating away from the report or submitting login forms.
    const url = new URL('/Home/Index', reportWindow.webContents.getURL()).href;
    const win = this.createDrawWindow({ show: false, webPreferences: {
      session: reportWindow.webContents.session, backgroundThrottling: false,
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    } });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await guardSettlementDialogs(win, () => this.noteSettlementDialog(account.id));
    this.drawWindows.set(account.id, win);
    client.window = win;
    return boundedOperation(async () => {
      await load(win, url);
      await this.openInstantDrawPage(win);
      const queried = await this.tryDrawQuery(client, account, win);
      if (queried) return queried;
      return client.readLatestSettledDraw();
    }, 12000, () => this.closeDrawWindow(account.id));
  }

  async openInstantDrawPage(win) {
    const source = await executeInFrames(win, `(() => {
      const selected = document.querySelector('#lottery')?.value;
      const links = [...document.querySelectorAll('a[href]')].filter(a => a.textContent.trim() === '总项').map(a => {
        try { return new URL(a.href, location.href); } catch { return null; }
      }).filter(url => url && url.origin === location.origin && url.pathname === '/IntimeSheet/Index'
        && url.searchParams.get('page') === 'ALLSetting' && ['JND282', 'JND28WEB'].includes(url.searchParams.get('lotteryType')));
      return (links.find(url => url.searchParams.get('lotteryType') === selected) || links[0])?.href || null;
    })()`, value => typeof value === 'string' && /^https?:/.test(value));
    if (!source) throw Object.assign(new Error('盘口未提供可验证的即时注单开奖入口'), { code: 'DRAW_SOURCE_NOT_FOUND' });
    if (new URL(source).origin !== new URL(win.webContents.getURL()).origin) throw Object.assign(new Error('开奖入口与当前会话不同源'), { code: 'DRAW_SOURCE_MISMATCH' });
    await load(win, source);
    const url = new URL(source);
    if (url.searchParams.get('lotteryType') === 'JND282' && url.searchParams.get('uid') && url.searchParams.get('loginId')) {
      const api = new URL('/IntimeSheet/GetCurrentInstall', url.origin);
      api.searchParams.set('uid', url.searchParams.get('uid'));
      api.searchParams.set('loginId', url.searchParams.get('loginId'));
      // Session-bearing parameters remain only on this live window, never in diagnostics or persistent configuration.
      win.settlementDrawQuery = { url: api.href, referrer: source, body: 'lotteryType=JND282&temaType=0&organizationId=' };
    }
  }

  async pollDraws() {
    if (this.stopped || this.suspended || this.drawPollRunning || this.store.state.recoveryReviewRequired) return;
    this.drawPollRunning = true;
    try {
      const now = Date.now();
      for (const account of this.store.state.accounts.filter(item => item.enabled && this.usesDrawTrigger(item))) {
        const status = this.status(account.id);
        if (this.pauseForMarket(account, status) || status.status === 'market-waiting' || status.openingRecovery) continue;
        if (status.drawNextProbeAt > now) continue;
        if (status.status === 'manual' || status.settlementWaiting || this.openingViews.has(account.id) || this.inFlight.has(account.id)) continue;
        const win = this.viewWindows.get(account.id);
        if (!win || win.isDestroyed()) {
          status.waitingForDraw = false;
          status.drawTrigger = { enabled: true, state: '等待首次读取建立盘口会话', latestDraw: '', observedAt: '', nextReadAt: '', fallback: false, error: '' };
          continue;
        }
        try {
          const client = this.createSiteClient(structuredClone(account), status);
          status.drawSuggestedPollMs = 0;
          client.window = win;
          client.ownsWindow = false;
          const drawId = await boundedOperation(() => this.readDrawState(client, account, win), 16000, () => {
            client.cancelled = true;
            this.closeDrawWindow(account.id);
          });
          if (this.stopped || this.suspended || !this.store.state.accounts.find(item => item.id === account.id)?.enabled || this.pauseForMarket(account, status)) continue;
          status.drawNextProbeAt = Date.now() + (Number(status.drawSuggestedPollMs) || 0);
          const observedAt = Date.now();
          const observed = observeSettledDraw(this.drawState.get(account.id), drawId, observedAt, this.drawReadDelayMs);
          this.drawState.set(account.id, observed.state);
          if (observed.changed) this.drawPending.set(account.id, observed.dueAt);
          const dueAt = this.drawPending.get(account.id);
          const stalled = observed.reset || now - observed.state.changedAt >= DRAW_STALE_MS;
          status.drawTrigger = {
            enabled: true,
            state: dueAt ? '已检测新开奖，等待读取' : (observed.baseline ? '已建立开奖基准' : '监测中'),
            latestDraw: observed.state.drawId,
            observedAt: new Date(observedAt).toISOString(),
            nextReadAt: dueAt ? new Date(dueAt).toISOString() : '',
            fallback: stalled,
            error: stalled ? '已开奖期号停更超过 8 分钟或出现倒退，按固定间隔兜底' : '',
            source: status.drawSource || '',
            nextProbeAt: new Date(status.drawNextProbeAt > Date.now() ? status.drawNextProbeAt : Date.now() + this.drawPollMs).toISOString(),
          };
          // A healthy site-draw monitor supersedes the fixed timer.  The fixed
          // timer is restored only when this lightweight state request fails.
          if (stalled) {
            if (now - (status.drawPageRebuiltAt || 0) >= 60000) {
              this.closeDrawWindow(account.id);
              status.drawPageRebuiltAt = now;
            }
            status.drawTrigger.state = '开奖期号停更，固定间隔兜底';
            if (!status.nextCheckAt) status.nextCheckAt = this.fixedNextCheck(account);
          } else if (!status.recheckRequested && !['error', 'partial', 'recovering'].includes(status.status)) status.nextCheckAt = null;
          status.waitingForDraw = !stalled;
        } catch (error) {
          status.drawNextProbeAt = 0;
          status.waitingForDraw = false;
          status.drawTrigger = {
            ...(status.drawTrigger || {}), enabled: true, state: '开奖状态暂不可读，按固定间隔检查',
            fallback: true, error: `盘口开奖状态暂不可读（${/^DRAW_[A-Z_0-9]+$|^ERR_[A-Z_]+$/.test(error.code || '') ? error.code : 'DRAW_NETWORK_OR_PAGE_ERROR'}）`, nextReadAt: '',
            failedAt: new Date().toISOString(),
          };
          if (!status.nextCheckAt) status.nextCheckAt = this.fixedNextCheck(account);
        }
      }

      for (const [accountId, dueAt] of [...this.drawPending]) {
        if (dueAt > Date.now()) continue;
        const account = this.store.state.accounts.find(item => item.id === accountId);
        const status = this.status(accountId);
        if (!account?.enabled || !this.usesDrawTrigger(account) || status.status === 'manual' || this.openingViews.has(accountId)) {
          this.drawPending.delete(accountId);
          continue;
        }
        if (status.settlementWaitUntil > Date.now()) {
          this.drawPending.set(accountId, status.settlementWaitUntil);
          status.nextCheckAt = new Date(status.settlementWaitUntil).toISOString();
          continue;
        }
        if (status.status === 'error' && Date.parse(status.nextCheckAt) > Date.now()) {
          this.drawPending.set(accountId, Date.parse(status.nextCheckAt));
          status.drawTrigger.nextReadAt = status.nextCheckAt;
          continue;
        }
        this.drawPending.delete(accountId);
        status.expectedDraw = status.drawTrigger?.latestDraw || '';
        status.waitingForDraw = false;
        status.drawTrigger = { ...(status.drawTrigger || {}), enabled: true, state: '已检测开奖，正在读取', nextReadAt: '', fallback: false };
        status.nextCheckAt = null;
        if (this.inFlight.has(accountId)) this.rerunRequested.add(accountId);
        else void this.check(accountId);
      }
    } finally {
      this.drawPollRunning = false;
      this.onChange();
    }
  }

  isCurrentCheck(accountId, revision) {
    const current = this.store.state.accounts.find((item) => item.id === accountId);
    return !this.stopped && Boolean(current?.enabled) && (this.revisions.get(accountId) || 0) === revision;
  }

  async tick() {
    if (this.suspended || this.stopped || this.store.state.recoveryReviewRequired) return;
    void this.outbox.flush().catch(error => this.store.addEvent('error', `通知队列异常：${error.message}`));
    for (const account of this.store.state.accounts.filter(item => item.enabled)) {
      if (!this.pauseForMarket(account, this.status(account.id))) await this.checkFreshness(account);
    }
    if (marketSchedule().closed && this.maintenance) void this.maintenance.run().catch(() => this.store.addEvent('error', '安全清理未完成，本次跳过，不影响已保存配置'));
    this.onChange();
    const now = Date.now();
    const due = this.store.state.accounts.filter((account) => {
      const status = this.status(account.id);
      if (status.waitingForDraw && ['waiting', 'ok', 'triggered'].includes(status.status) && !status.openingRecovery && !status.recheckRequested) return false;
      return account.enabled && status.status !== 'manual' && !this.openingViews.has(account.id) && !status.running && (!status.nextCheckAt || Date.parse(status.nextCheckAt) <= now);
    });
    if (due.length && now >= this.nextAutomaticStartAt) {
      this.nextAutomaticStartAt = now + 3000;
      await this.check(due[0].id, { branchRetryOnly: this.status(due[0].id).nextCheckReason === 'branch-retry' });
    }
  }

  persistHealth(account, status) {
    this.store.update(data => {
      const current = data.accounts.find(item => item.id === account.id);
      if (current) current.monitorHealth = {
        lastSuccessAt: status.lastSuccessAt || '', consecutiveFailures: status.consecutiveFailures || 0,
        failureNotified: Boolean(status.failureNotified), escalationNotified: Boolean(status.escalationNotified), alertThresholdVersion: 2,
        manualNotified: Boolean(status.manualNotified),
        freshnessNotified: Boolean(status.freshnessNotified), freshnessSince: status.freshnessSince,
      };
    });
  }

  async updateHealth(account, status, failed) {
    status.consecutiveFailures = failed ? Number(status.consecutiveFailures || 0) + 1 : 0;
    const escalation = Math.max(1, Number(this.store.state.alertPolicy?.failureEscalation) || 3);
    try {
      // The configured value is the notification threshold, not a second
      // escalation after an immediate first alert.  A full successful root
      // read resets this chain; child-branch failures do not enter it.
      if (failed && status.status === 'manual' && !status.manualNotified) {
        await this.sendOperationalTelegram(`⚠️ 交收监控需要人工处理\n账号：${account.name}\n自动读取已暂停，请打开“盘内查看”核验登录后点击刷新。\n原因：${status.error || status.failureKind || '登录需要人工处理'}\n时间：${new Date().toLocaleString('zh-CN')}`);
        status.manualNotified = true;
        status.failureNotified = true;
      } else if (failed && status.consecutiveFailures >= escalation && !status.failureNotified) {
        await this.sendOperationalTelegram(`⚠️ 交收监控读取失败\n账号：${account.name}\n连续失败：${status.consecutiveFailures} 次（提醒阈值 ${escalation} 次）\n失败来源：${status.failureScope || status.failureKind || '读取过程'}\n位置：${status.error}\n时间：${new Date().toLocaleString('zh-CN')}`);
        status.failureNotified = true;
        status.escalationNotified = true;
      } else if (!failed && status.failureNotified) {
        await this.sendOperationalTelegram(`✅ 交收监控恢复正常\n账号：${account.name}\n时间：${new Date().toLocaleString('zh-CN')}`);
        status.failureNotified = false;
        status.escalationNotified = false;
        status.manualNotified = false;
      }
    } catch (error) {
      this.store.addEvent('error', `${account.name}：健康通知入队失败：${error.message}`, account.id);
    }
    this.persistHealth(account, status);
  }

  async checkFreshness(account) {
    const status = this.status(account.id);
    if (status.settlementWaiting) return;
    if (marketSchedule().closed || status.openingRecovery || status.status === 'market-waiting') return;
    const targets = staleTargets(account, status.subagents || [], status.freshnessSince);
    status.targetHealth = (account.subagentThresholds || []).filter(hasReminder).map(item => {
      const path = item.path || [item.name];
      const agent = (status.subagents || []).find(row => agentPathKey(row.path) === agentPathKey(path));
      return { path, lastSuccessAt: agent?.readAt || '', stale: targets.some(target => agentPathKey(target) === agentPathKey(path)) };
    });
    const changed = Boolean(targets.length) !== Boolean(status.freshnessNotified);
    status.staleTargets = targets;
    if (targets.length && ['waiting', 'ok', 'triggered', 'stale'].includes(status.status)) status.status = 'stale';
    if (!changed) return;
    try {
      await this.sendOperationalTelegram(targets.length
        ? `⚠️ 重点代理数据过期\n账号：${account.name}\n代理：${targets.slice(0, 10).map(path => path.join(' / ')).join('；')}\n超过三个检查间隔（至少五分钟）未成功更新，请查看详情。`
        : `✅ 重点代理数据已恢复更新\n账号：${account.name}`);
      status.freshnessNotified = Boolean(targets.length);
      this.persistHealth(account, status);
    } catch (error) { this.store.addEvent('error', `新鲜度通知入队失败：${error.message}`, account.id); }
    this.onChange();
  }

  suspend() {
    this.suspended = true;
    for (const accountId of this.drawWindows.keys()) this.closeDrawWindow(accountId);
    for (const controller of this.activeReads.values()) controller.abort();
  }

  resume() {
    if (this.stopped) return;
    this.suspended = false;
    for (const account of this.store.state.accounts.filter(item => item.enabled)) {
      const status = this.status(account.id);
      if (status.status === 'manual') continue;
      status.status = 'recovering';
      status.nextCheckAt = null;
      if (this.inFlight.has(account.id)) {
        this.rerunRequested.add(account.id);
        this.activeReads.get(account.id)?.abort();
      }
    }
    void this.tick();
    this.onChange();
  }

  noteSettlementDialog(accountId) {
    const status = this.status(accountId);
    status.settlementDialogCount = Math.min(1000000, (status.settlementDialogCount || 0) + 1);
    if (status.settlementWaitUntil > Date.now()) return;
    status.settlementWaitAttempt = Math.min(4, (status.settlementWaitAttempt || 0) + 1);
    status.settlementWaitUntil = Date.now() + settlementDelay(status.settlementWaitAttempt);
    status.settlementWaiting = true;
    status.nextCheckAt = new Date(status.settlementWaitUntil).toISOString();
    if (!status.running) {
      status.status = 'market-waiting';
      status.stage = '等待盘口结算，提示已自动处理';
    }
    this.store.addEvent('info', `已自动关闭盘口结算提示；${settlementDelay(status.settlementWaitAttempt) / 1000}秒后重试`, accountId);
    this.onChange();
  }

  async check(accountId, { manual = false, branchRetryOnly = false } = {}) {
    if (this.suspended || this.stopped || this.maintenance?.running || this.store.state.recoveryReviewRequired) return;
    const storedAccount = this.store.state.accounts.find((item) => item.id === accountId);
    if (!storedAccount) throw new Error('账号不存在');
    if (!storedAccount.enabled) return;
    if (this.pauseForMarket(storedAccount, this.status(accountId))) { this.onChange(); return; }
    if (this.openingViews.has(accountId)) return;
    if (this.inFlight.has(accountId)) return;
    if (this.status(accountId).settlementWaitUntil > Date.now()) return;
    this.inFlight.add(accountId);
    const checkStarted = Date.now();
    const revision = this.revisions.get(accountId) || 0;
    const account = structuredClone(storedAccount);
    const metric = metricForAccount(account);
    const status = this.status(accountId);
    const recovering = status.openingRecovery || ['error', 'recovering', 'stale'].includes(status.status) || status.failureKind === '登录状态';
    status.branchRetryRound = false;
    const bypassBranchBackoff = manual || this.fullScanRequested.has(accountId) || recovering;
    status.recheckRequested = false;
    status.sessionLostThisRound = false;
    status.sessionRecoveryReason = '';
    status.recoveryAction = '';
    status.running = true;
    status.status = 'checking';
    status.error = '';
    status.failureKind = '';
    status.failureScope = '';
    status.phaseTimings = null;
    status.readProgress = null;
    status.lastQueryMs = null;
    status.directRead = null;
    status.lastFailureScene = null;
    status.loginTransitionScenes = [];
    status.stage = '准备检查';
    this.onChange();
    const client = this.createSiteClient(account, status);
    client.onProgress = this.onChange;
    client.onSettlement = () => this.noteSettlementDialog(accountId);
    client.reportReadTimeoutMs = this.rootReportTimeoutMs;
    client.requireProfitForRead = manual || this.fullScanRequested.has(accountId) || profitRequiredForPath([], account.subagentThresholds || []);
    const branchRead = async (path, { extra = false, forceProfit = status.profitSupported === true } = {}) => {
      client.requireProfitForRead = forceProfit;
      const stats = status.phaseTimings?.profit;
      const started = Date.now();
      if (stats) { stats.queries++; if (extra) stats.extraQueries++; else stats.sharedQueries++; }
      try {
        const report = await read(() => client.readBranchWithRecovery ? client.readBranchWithRecovery(path) : client.readDescendantSettlement(path));
        if (stats && (forceProfit || Object.hasOwn(report, 'profitValue')) && !Number.isFinite(report.profitValue)) stats.missing++;
        return forceProfit && !Object.hasOwn(report, 'profitValue') ? { ...report, profitValue: null, profitIssue: 'report-unavailable' } : report;
      } catch (error) { if (stats) stats.failures++; throw error; }
      finally {
        if (stats) {
          const durationMs = Math.max(0, Date.now() - started);
          stats.durationMs += durationMs;
          if (!stats.slowest || durationMs > stats.slowest.durationMs) stats.slowest = { path: [...path], durationMs };
        }
      }
    };
    const controller = new AbortController();
    this.activeReads.set(accountId, controller);
    const guarded = operation => client.withDialogGuard ? client.withDialogGuard(operation) : operation();
    const read = operation => boundedOperation(() => guarded(operation), this.operationTimeoutMs, () => {
      client.cancelled = true;
      client.directReader?.cancel();
      if (client.window && !client.window.isDestroyed()) destroyMarketWindow(client.window);
      client.currentReportPath = null;
    }, controller.signal);
    const activeView = this.viewWindows.get(accountId);
    if (activeView && !activeView.isDestroyed()) {
      client.window = activeView;
      client.ownsWindow = false;
    }
    let manualCrownVerification = false;
    try {
      if (!client.window) await read(() => client.open());
      else if (client.armSettlementDialogs) {
        await client.armSettlementDialogs();
        if (client.dialogGuard) client.dialogGuard.pending = false;
      }
      // SiteClient owns the first 45-second recovery/rebuild.  Permit its one
      // rebuilt retry, but still cap this whole path well below the historical
      // 150-second account watchdog.
      const report = await boundedOperation(() => guarded(() => client.readThisWeekSettlement()), this.rootReportTimeoutMs * 2 + 5000, () => {
        client.disposeDirectReader?.();
        client.currentReportPath = null;
        client.reportRefreshNeeded = true;
        if (client.window && !client.window.isDestroyed()) destroyMarketWindow(client.window);
      }, controller.signal);
      if (!this.isCurrentCheck(accountId, revision)) return;
      if (this.pauseForMarket(account, status)) return;
      status.reportPeriod = client.reportPeriod;
      const rootReadAt = new Date().toISOString();
      const periodKey = `${client.reportPeriod.start}/${client.reportPeriod.end}`;
      if (status.branchFailurePeriod !== periodKey) { status.branchFailures = {}; status.branchFailurePeriod = periodKey; }
      const cachedSnapshot = this.store.state.accounts.find((item) => item.id === accountId)?.agentSnapshot;
      const cachedAgents = cachedSnapshot?.metric === metric.id ? cachedSnapshot.agents || [] : [];
      const profitEnabled = metric.id === 'receivable-downline' && (report.profitSupported === true || cachedSnapshot?.profitSupported === true);
      const retainedProfit = (path, current) => {
        const old = current || (cachedSnapshot?.period?.start === client.reportPeriod.start && cachedSnapshot?.period?.end === client.reportPeriod.end
          ? cachedAgents.find(item => agentPathKey(item.path) === agentPathKey(path)) : null);
        if (current && Date.parse(current.profitCheckedAt) >= checkStarted) return {
          profitValue: current.profitValue, profitReadAt: current.profitReadAt, profitCheckedAt: current.profitCheckedAt,
          profitStale: current.profitStale, profitIssue: current.profitIssue,
        };
        return metric.id === 'receivable-downline' ? {
          profitValue: old?.profitValue ?? null, profitReadAt: old?.profitReadAt || '', profitCheckedAt: old?.profitCheckedAt || old?.profitReadAt || '', profitStale: true,
          profitIssue: !profitEnabled ? report.profitIssue || 'missing-column' : old?.profitIssue && old.profitIssue !== 'waiting' ? old.profitIssue : old?.profitReadAt ? 'not-refreshed' : 'waiting',
        } : {};
      };
      const retryOnly = branchRetryOnly && !manual && !this.fullScanRequested.has(accountId)
        && cachedSnapshot?.period?.start === client.reportPeriod.start && cachedSnapshot?.period?.end === client.reportPeriod.end;
      status.branchRetryRound = retryOnly;
      const checkpoint = scanState(storedAccount.scanCheckpoint, metric.id, periodKey);
      const fullScan = !retryOnly && (this.fullScanRequested.has(accountId) || Boolean(storedAccount.scanCheckpoint) || cachedSnapshot?.metric !== metric.id || cachedSnapshot?.structureVersion !== 1 || (profitEnabled && cachedSnapshot?.profitScopeVersion !== 2));
      const leafCache = storedAccount.leafCache?.period === periodKey && storedAccount.leafCache.metric === metric.id
        ? structuredClone(storedAccount.leafCache) : { period: periodKey, metric: metric.id, paths: {} };
      status.scanMode = retryOnly ? '到期分支补读' : fullScan ? '全量扫描' : '按提醒读取';
      const agents = metric.usesSubagents
        ? report.agents.map((agent) => ({ ...agent, ...retainedProfit([agent.name]), path: [agent.name], readAt: rootReadAt }))
        : [{ name: metric.label, path: [metric.label], value: report.value, readAt: rootReadAt }];
      const initialBatch = agents.slice();
      const freshPaths = new Set(initialBatch.map(agent => agentPathKey(agent.path)));
      if (retryOnly) for (const cached of cachedAgents) {
        if (cached.path.length > 1 && report.agents.some(root => root.name === cached.path[0])) agents.push({ ...cached, ...retainedProfit(cached.path) });
      }
      let configuredSubagents = Array.isArray(account.subagentThresholds) ? account.subagentThresholds : [];
      const legacyStep = legacyAlertStep(account);
      if (metric.usesSubagents && !configuredSubagents.length && report.agents.length && legacyStep !== null) {
        configuredSubagents = report.agents.map((agent) => ({ name: agent.name, alertStep: legacyStep }));
        account.subagentThresholds = configuredSubagents;
        this.store.update((data) => {
          const stored = data.accounts.find((item) => item.id === account.id);
          if (stored && !(stored.subagentThresholds || []).length) stored.subagentThresholds = configuredSubagents;
        });
        this.store.addEvent('success', `${account.name}：旧版提醒条件已迁移到 ${configuredSubagents.length} 个下级代理`, account.id);
      }
      let anyTriggered = false;
      const notificationFailures = [];
      status.failureKind = '';
      status.phaseTimings = { loginAndRootMs: Date.now() - checkStarted, branches: [], ...(profitEnabled ? { profit: { queries: 0, sharedQueries: 0, extraQueries: 0, durationMs: 0, failures: 0, missing: 0, slowest: null } } : {}) };
      const publishPartialAgents = () => {
        // Freshness checks can run while the next branch is still loading.
        const readPaths = new Set(agents.map(item => agentPathKey(item.path)));
        const unread = cachedAgents.filter(old => !readPaths.has(agentPathKey(old.path)))
          .map(old => ({ ...old, ...retainedProfit(old.path), stale: true, staleReason: 'waiting' }));
        status.subagents = applySubagentAlertSteps([...agents, ...unread], configuredSubagents);
      };
      const publishBatch = async (fresh) => {
        if (!this.isCurrentCheck(accountId, revision)) return;
        for (const item of fresh) freshPaths.add(agentPathKey(item.path));
        configuredSubagents = this.store.state.accounts.find(item => item.id === accountId)?.subagentThresholds || [];
        publishPartialAgents();
        status.readProgress = { read: freshPaths.size };
        status.subagentCount = report.agents.length;
        status.totalValue = report.value;
        status.stage = '已读取 ' + agents.filter(a => !a.stale).length + ' 个代理，继续读取下级';
        this.onChange();
        const batch = applySubagentAlertSteps(fresh, configuredSubagents);
        anyTriggered = await this.processFreshBatch(account, status, client.reportPeriod, metric, revision, batch, notificationFailures) || anyTriggered;
        for (const item of batch) {
          const source = agents.find(agent => agentPathKey(agent.path) === agentPathKey(item.path));
          if (source && item.alertError) source.alertError = item.alertError;
        }
        this.onChange();
      };
      await publishBatch(initialBatch);
      const childErrors = [];
      const retryBranches = [];
      const retriedBranches = new Set();
      const publishProfit = async (path, ownReport) => {
        if (metric.id !== 'receivable-downline' || !Object.hasOwn(ownReport, 'profitValue')) return;
        const now = new Date().toISOString();
        let parent = path.length ? agents.find(item => agentPathKey(item.path) === agentPathKey(path)) : agents.find(item => item.kind === 'own-profit');
        if (!parent && !path.length) {
          parent = { name: '本级合计', path: specialProfitPath('own'), kind: 'own-profit', profitOnly: true, value: null };
          agents.unshift(parent);
        }
        const fresh = [];
        if (parent) {
          Object.assign(parent, { profitCheckedAt: now, profitIssue: ownReport.profitIssue || (Number.isFinite(ownReport.profitValue) ? '' : 'missing-column'),
            profitValue: Number.isFinite(ownReport.profitValue) ? ownReport.profitValue : null,
            profitReadAt: Number.isFinite(ownReport.profitValue) ? now : '', profitStale: !Number.isFinite(ownReport.profitValue),
            ...(parent.profitOnly ? { readAt: now, stale: false } : {}) });
          fresh.push(parent);
        }
        // Supplementary rows belong to this report, not to its descendant list.
        if (Array.isArray(ownReport.replenishments)) {
          const repPath = specialProfitPath('replenishment', path);
          const key = agentPathKey(repPath);
          const rows = ownReport.replenishments;
          let rep = agents.find(item => agentPathKey(item.path) === key);
          if (!rep) { const old = cachedAgents.find(item => item.kind === 'replenishment' && agentPathKey(item.path) === key); if (old) { rep = { ...old }; agents.push(rep); } }
          if (rows.length === 1) {
            if (!rep) { rep = { name: [...path, rows[0].name].join(' / '), path: repPath, kind: 'replenishment', profitOnly: true, value: null }; agents.push(rep); }
            Object.assign(rep, { profitValue: rows[0].profitValue, readAt: now, stale: false, profitCheckedAt: now,
              profitReadAt: Number.isFinite(rows[0].profitValue) ? now : '', profitStale: !Number.isFinite(rows[0].profitValue),
              profitIssue: Number.isFinite(rows[0].profitValue) ? '' : 'invalid-value', noData: false });
            fresh.push(rep);
          } else if (rep) {
            // A complete report with no supplementary row is not a zero-profit sample.
            Object.assign(rep, { profitValue: null, profitStale: true, profitIssue: rows.length ? 'ambiguous-column' : 'report-unavailable', profitCheckedAt: now, noData: !rows.length, stale: false });
            fresh.push(rep);
          }
        }
        configuredSubagents = this.store.state.accounts.find(item => item.id === accountId)?.subagentThresholds || [];
        const batch = applySubagentAlertSteps(fresh, configuredSubagents);
        anyTriggered = await this.processProfitBatch(account, status, client.reportPeriod, revision, batch, notificationFailures) || anyTriggered;
        if (!this.isCurrentCheck(accountId, revision)) return;
        publishPartialAgents();
        this.onChange();
      };
      await publishProfit([], report);
      const needsPrimaryBranch = path => path.length < MAX_DESCENDANT_DEPTH && (fullScan || path.length === 1 || configuredSubagents.some(setting => {
        const target = reminderOwnerPath(setting);
        return hasReminder(setting) && target.length > path.length && path.every((part, index) => target[index] === part);
      }));
      const profitDue = path => profitEnabled && (fullScan || manual || profitRequiredForPath(path, configuredSubagents));
      const needsBranch = path => !retryOnly && (needsPrimaryBranch(path) || profitDue(path));
      const branches = metric.readsDescendants !== false ? retryOnly
        ? Object.entries(status.branchFailures).filter(([, failure]) => failure.nextAt <= Date.now()).map(([key]) => JSON.parse(key))
        : report.agents.map((agent) => [agent.name]) : [];
      const mergeChildren = (path, children, freshRead = true) => {
        const parent = agents.find(item => agentPathKey(item.path) === agentPathKey(path));
        if (!parent) return [];
        if (path.length >= MAX_DESCENDANT_DEPTH) return [];
        parent.childCount = children.length; delete parent.childError;
        // Remove vanished children together with their descendants.
        for (let i = agents.length - 1; i >= 0; i--) {
          const p = agents[i].path;
          if (p.length > path.length && path.every((part, j) => p[j] === part) && !children.some(child => child.name === p[path.length])) agents.splice(i, 1);
        }
        const fresh = children.map(child => ({ ...child, ...retainedProfit([...path, child.name], agents.find(agent => agentPathKey(agent.path) === agentPathKey([...path, child.name]))), path: [...path, child.name],
          ...(freshRead ? { readAt: new Date().toISOString(), stale: false, staleReason: '' } : { stale: true, staleReason: 'checkpoint' }) }));
        for (const item of fresh) {
          const existing = agents.find(agent => agentPathKey(agent.path) === agentPathKey(item.path));
          if (existing) Object.assign(existing, item); else agents.push(item);
        }
        return fresh;
      };
      const saveBranch = (path, fresh) => {
        const key = agentPathKey(path);
        if (!fresh.length) leafCache.paths[key] = Date.now(); else delete leafCache.paths[key];
        if (fullScan) checkpoint.completed[key] = fresh;
        this.store.update(data => {
          const current = data.accounts.find(item => item.id === accountId);
          if (!current) return;
          current.leafCache = leafCache;
          if (fullScan) current.scanCheckpoint = checkpoint;
        }, { deferred: true });
      };
      let lastPriorityAt = Date.now();
      const refreshPriority = async () => {
        const settings = this.store.state.accounts.find(item => item.id === accountId)?.subagentThresholds || [];
        if (!settings.some(hasReminder)) return;
        status.stage = '全量扫描中，优先更新提醒代理'; this.onChange();
        client.requireProfitForRead = profitRequiredForPath([], settings);
        const root = await read(() => client.readThisWeekSettlement());
        if (`${client.reportPeriod.start}/${client.reportPeriod.end}` !== periodKey) throw new Error('扫描过程中结算周已切换，等待下一轮重新读取');
        const rootFresh = root.agents.map(item => ({ ...item, path: [item.name], readAt: new Date().toISOString(), stale: false }));
        const roots = new Set(rootFresh.map(item => item.name));
        for (let i = agents.length - 1; i >= 0; i--) if (!agents[i].profitOnly && !roots.has(agents[i].path[0])) agents.splice(i, 1);
        for (const item of rootFresh) {
          const old = agents.find(agent => agentPathKey(agent.path) === agentPathKey(item.path));
          if (old) Object.assign(old, item); else { agents.push(item); branches.push(item.path); }
        }
        await publishBatch(rootFresh);
        await publishProfit([], root);
        for (const path of priorityPaths(settings)) {
          if (!this.isCurrentCheck(accountId, revision)) return;
          if (!agents.some(item => agentPathKey(item.path) === agentPathKey(path))) continue;
          if (!bypassBranchBackoff && status.branchFailures[agentPathKey(path)]?.nextAt > Date.now()) continue;
          try {
            const result = await branchRead(path, { forceProfit: profitDue(path) });
            await publishProfit(path, result);
            const fresh = mergeChildren(path, result.agents);
            delete status.branchFailures[agentPathKey(path)];
            saveBranch(path, fresh); await publishBatch(fresh);
          } catch (error) {
            if (['READ_INTERRUPTED', 'READ_WATCHDOG', 'SETTLEMENT_DIALOG_PENDING'].includes(error.code) || ['登录状态','验证码','账号凭据'].includes(failureKind(error))) throw error;
            client.currentReportPath = null;
            this.store.addEvent('error', `${account.name}：此重点分支插读失败，继续其他分支：${path.join(' / ')}`, accountId);
          }
        }
        lastPriorityAt = Date.now();
      };
      while (branches.length || retryBranches.length) {
        if (fullScan && Date.now() - lastPriorityAt >= Math.max(1, Number(account.intervalMinutes) || 5) * 60000) {
          try { await refreshPriority(); }
          catch (error) {
            if (['READ_INTERRUPTED', 'READ_WATCHDOG', 'SETTLEMENT_DIALOG_PENDING'].includes(error.code) || /结算周已切换/.test(error.message)
              || ['登录状态','验证码','账号凭据'].includes(failureKind(error))) throw error;
            client.currentReportPath = null;
            this.store.addEvent('error', `${account.name}：重点插读失败，保留原扫描任务：${error.message}`, accountId);
          }
          lastPriorityAt = Date.now();
        }
        if (!branches.length) branches.push(...retryBranches.splice(0));
        // pop() retains depth-first navigation within the same priority group.
        const priority = path => (recovering || status.sessionLostThisRound) && branchHasTarget(path, configuredSubagents) ? 2 : Number(importantBranch(path, configuredSubagents));
        branches.sort((a, b) => priority(a) - priority(b));
        const path = branches.pop();
        if (path.length > MAX_DESCENDANT_DEPTH || (path.length === MAX_DESCENDANT_DEPTH && !profitEnabled)) continue;
        if (!this.isCurrentCheck(accountId, revision)) return;
        const parent = agents.find((agent) => agentPathKey(agent.path) === agentPathKey(path));
        if (!parent) continue;
        const key = agentPathKey(path);
        const hasTarget = branchHasTarget(path, configuredSubagents);
        const delayed = status.branchFailures[key];
        if (!bypassBranchBackoff && delayed?.nextAt > Date.now()) {
          if (profitEnabled) {
            parent.profitStale = true;
            parent.profitIssue = 'retry-wait';
            await this.processProfitBatch(account, status, client.reportPeriod, revision, applySubagentAlertSteps([{ ...parent, profitValue: null }], configuredSubagents), notificationFailures);
          }
          parent.childError = `此分支连续失败 ${delayed.failures} 轮，延后至 ${new Date(delayed.nextAt).toLocaleTimeString('zh-CN')} 重试`;
          childErrors.push(`${path.join(' / ')}：${parent.childError}`);
          status.phaseTimings.branches.push({ path: [...path], durationMs: 0, error: parent.childError, deferred: true });
          for (const cached of cachedAgents.filter(item => item.path?.length > path.length && path.every((part,i) => item.path[i] === part))) {
            if (!agents.some(item => agentPathKey(item.path) === agentPathKey(cached.path))) agents.push({ ...cached, stale: true, staleReason: 'failed' });
          }
          continue;
        }
        const remembered = fullScan && path.length > 1 && !hasTarget && !profitEnabled ? checkpoint.completed[key] : null;
        if (remembered) {
          const old = mergeChildren(path, remembered, false);
          for (const item of old) if (item.path.length < MAX_DESCENDANT_DEPTH) branches.push(item.path);
          continue;
        }
        if (!fullScan && !hasTarget && !profitDue(path) && Date.now() - Number(leafCache.paths[key] || 0) < CACHE_MS) {
          parent.childCount = 0; continue;
        }
        status.readProgress = { read: agents.filter(a => !a.stale).length, pendingBranches: branches.length + retryBranches.length + 1 };
        status.stage = `已读取 ${status.readProgress.read} 个代理；正在读取 ${path.join(' / ')} 的${profitEnabled ? '合计与下级' : '下级'}`;
        this.onChange();
        const branchStarted = Date.now();
        let branchError = '';
        try {
          const childReport = await branchRead(path, { extra: !needsPrimaryBranch(path), forceProfit: profitDue(path) });
          if (!this.isCurrentCheck(accountId, revision)) return;
          await publishProfit(path, childReport);
          const fresh = mergeChildren(path, childReport.agents);
          delete status.branchFailures[key];
          saveBranch(path, fresh);
          for (const child of fresh) if ((child.path.length < MAX_DESCENDANT_DEPTH || profitEnabled) && needsBranch(child.path)) branches.push(child.path);
          await publishBatch(fresh);
        } catch (error) {
          if (['READ_INTERRUPTED', 'READ_WATCHDOG', 'SETTLEMENT_DIALOG_PENDING'].includes(error.code)) throw error;
          if (profitEnabled) {
            parent.profitStale = true;
            parent.profitIssue = 'read-failed';
            await this.processProfitBatch(account, status, client.reportPeriod, revision, applySubagentAlertSteps([{ ...parent, profitValue: null }], configuredSubagents), notificationFailures);
          }
          branchError = error.message || String(error);
          const kind = failureKind(error);
          if (['登录状态', '验证码', '账号凭据'].includes(kind)) {
            if (kind === '登录状态') status.sessionLostThisRound = true;
            throw error; // Restore the session once next round, not once per branch.
          }
          client.currentReportPath = null;
          const key = agentPathKey(path);
          if (error.code !== 'SETTLEMENT_PENDING' && !retriedBranches.has(key) && !isCredentialFailure(error.message || '') && !/验证码|图形验证/.test(error.message || '')) {
            retriedBranches.add(key);
            retryBranches.push(path);
            continue;
          }
          parent.childError = error.message || String(error);
          status.branchFailures[key] = error.code === 'SETTLEMENT_PENDING'
            ? { failures: status.branchFailures[key]?.failures || 0, nextAt: Date.now() + 30000, pendingSettlement: true }
            : failedBranch(status.branchFailures[key], account.intervalMinutes);
          status.branchFailures[key].error = parent.childError;
          const failureKeys = Object.keys(status.branchFailures);
          if (failureKeys.length > 1000) delete status.branchFailures[failureKeys[0]];
          childErrors.push(`${path.join(' / ')}：${parent.childError}`);
          for (const cached of cachedAgents.filter((item) => item.path?.length > path.length && path.every((part, index) => item.path[index] === part))) {
            if (!agents.some((item) => agentPathKey(item.path) === agentPathKey(cached.path))) agents.push({ ...cached, stale: true, notRefreshed: false, staleReason: 'failed' });
          }
        } finally {
          status.phaseTimings.branches.push({ path: [...path], durationMs: Date.now() - branchStarted, error: branchError });
        }
      }
      if (!this.isCurrentCheck(accountId, revision)) return;
      if (metric.readsDescendants !== false) {
        const refreshed = new Set(status.phaseTimings.branches.filter(item => !item.error).map(item => agentPathKey(item.path)));
        refreshed.add(agentPathKey([]));
        addNoDataTargets(agents, configuredSubagents.filter(setting => specialProfitOwner(setting.path) === null), refreshed, new Date().toISOString());
        // An absent sample interrupts consecutive confirmations without resetting the ledger.
        for (const agent of agents.filter(item => item.noData)) {
          for (const key of Object.keys(status.alertCandidates || {})) {
            const configured = applySubagentAlertSteps([agent], configuredSubagents)[0];
            if ([configured.alertStep, configured.profitAlertStep].some(step => key.endsWith(':' + alertLedgerKey(agent.path, step)))) delete status.alertCandidates[key];
          }
        }
      }
      for (const cached of cachedAgents.filter(item => item.profitOnly)) {
        if (agents.some(item => agentPathKey(item.path) === agentPathKey(cached.path))) continue;
        const owner = specialProfitOwner(cached.path);
        if (owner === null || (owner.length && !agents.some(item => agentPathKey(item.path) === agentPathKey(owner)))) continue;
        agents.push({ ...cached, ...retainedProfit(cached.path), stale: true, notRefreshed: true, staleReason: 'on-demand' });
      }
      await this.processProfitBatch(account, status, client.reportPeriod, revision, applySubagentAlertSteps(agents.filter(item => item.profitOnly && item.profitStale).map(item => ({ ...item, profitValue: null })), configuredSubagents), notificationFailures);
      if (!fullScan) {
        // Keep unqueried descendants as explicitly stale structure; refreshed parent lists
        // prune agents which no longer exist, without evaluating cached amounts for alerts.
        const refreshedParents = new Set(status.phaseTimings.branches.filter(item => !item.error).map(item => agentPathKey(item.path)));
        refreshedParents.add(agentPathKey([]));
        for (const cached of [...cachedAgents].sort((a, b) => a.path.length - b.path.length)) {
          if (agents.some(item => agentPathKey(item.path) === agentPathKey(cached.path))) continue;
          const parentPath = cached.path.slice(0, -1);
          if (agents.some(item => item.noData && parentPath.length >= item.path.length && item.path.every((part, index) => parentPath[index] === part))) continue;
          if (refreshedParents.has(agentPathKey(parentPath))) continue;
          if (parentPath.length && !agents.some(item => agentPathKey(item.path) === agentPathKey(parentPath))) continue;
          agents.push({ ...cached, ...retainedProfit(cached.path), stale: true, notRefreshed: true, staleReason: 'on-demand' });
        }
      }
      for (const key of Object.keys(status.branchFailures || {})) {
        if (!agents.some(agent => agentPathKey(agent.path) === key)) { delete status.branchFailures[key]; continue; }
        if (retryOnly && !status.phaseTimings.branches.some(item => agentPathKey(item.path) === key)) childErrors.push(`${JSON.parse(key).join(' / ')}：仍待重试`);
      }
      status.stage = childErrors.length ? `本轮结束，${childErrors.length} 个分支待重试` : retryOnly ? '到期分支补读完成' : metric.readsDescendants !== false ? `最多 ${MAX_DESCENDANT_DEPTH} 级代理报表读取完成` : metric.usesSubagents ? '皇冠总代理明细读取完成' : '报表读取完成';
      status.subagents = applySubagentAlertSteps(agents, configuredSubagents);
      status.subagentCount = metric.usesSubagents ? report.agents.length : 1;
      status.totalValue = report.value;
      status.lastCheckedAt = new Date().toISOString();
      if (!childErrors.length && !retryOnly) status.lastSuccessAt = status.lastCheckedAt;
      status.lastDataUpdateAt = status.lastCheckedAt;
      this.store.update((data) => {
        const current = data.accounts.find((item) => item.id === accountId);
        if (current) {
          current.agentSnapshot = {
            structureVersion: fullScan && !childErrors.length ? 1 : cachedSnapshot?.structureVersion,
            period: client.reportPeriod,
            metric: metric.id,
            profitSupported: profitEnabled,
            profitScopeVersion: profitEnabled && fullScan && !childErrors.length ? 2 : cachedSnapshot?.profitScopeVersion,
            agents: agents.map(({ name, path, value, kind, profitOnly, noData, turnover, readAt, childCount, stale, notRefreshed, staleReason, profitValue, profitReadAt, profitStale, profitIssue, profitCheckedAt }) => ({ name, path, value, ...(profitOnly ? { kind, profitOnly } : {}), profitValue, profitReadAt, profitStale, profitIssue, profitCheckedAt, noData: Boolean(noData), stale: Boolean(stale), staleReason, notRefreshed: Boolean(notRefreshed), ...(Number.isFinite(turnover) ? { turnover } : {}), readAt, ...(Number.isFinite(childCount) ? { childCount } : {}) })),
          };
          if (fullScan && !childErrors.length) delete current.scanCheckpoint;
          const point = { time: status.lastCheckedAt, metric: metric.id, agents: agents.filter((item) => !item.stale && Date.parse(item.readAt) >= checkStarted && Number.isFinite(item.value)).map(({ path, value }) => ({ path, value })) };
          current.agentTrend = [...(Array.isArray(current.agentTrend) ? current.agentTrend : []), point]
            .filter((item) => Date.parse(item.time) >= Date.now() - 7 * 86400000).slice(-2016);
        }
      });
      if (fullScan && !childErrors.length && this.isCurrentCheck(accountId, revision)) this.fullScanRequested.delete(accountId);
      if (!childErrors.length && !notificationFailures.length && this.store.state.accounts.find((item) => item.id === accountId)?.alertHistory?.migrationPending) {
        this.store.update((data) => {
          const current = data.accounts.find((item) => item.id === accountId);
          if (current?.alertHistory?.period === periodKey) {
            current.alertHistory.migrationPending = false;
            current.alertMetricVersion = metric.alertMetric || ALERT_METRIC;
          }
        });
      }
      status.status = childErrors.length ? 'partial' : notificationFailures.length ? 'error' : anyTriggered ? 'triggered' : 'ok';
      status.readProgress = { read: freshPaths.size, pendingBranches: Object.keys(status.branchFailures || {}).length };
      status.failureKind = childErrors.length ? '部分报表读取或校验' : notificationFailures.length ? 'Telegram 发送' : '';
      status.failureScope = childErrors.length ? '下级分支（已延后重试）' : notificationFailures.length ? '金额提醒发送' : '';
      status.error = [
        childErrors.length ? `部分下级代理读取失败：${childErrors.slice(0, 3).join('；')}${childErrors.length > 3 ? `；共 ${childErrors.length} 个代理失败` : ''}` : '',
        notificationFailures.length ? `Telegram 提醒失败：${notificationFailures.join('；')}` : '',
      ].filter(Boolean).join('；');
      // Root data is valid even if a descendant was deferred.  Preserve the
      // partial state for the UI, but never turn it into an account-failure
      // Telegram alert or let it keep a previous root failure alive.
      await this.updateHealth(account, status, false);
      status.openingRecovery = false;
      status.reportRecoveryUsed = false;
      status.degradedUntil = '';
      await this.checkFreshness(account);
      if (client.window && !client.window.isDestroyed()) {
        const crownSessionWindow = activeView && !activeView.isDestroyed() ? activeView : client.window;
        this.viewWindows.set(accountId, crownSessionWindow);
        client.ownsWindow = false;
        if (activeView !== crownSessionWindow) crownSessionWindow.once('closed', () => {
          if (this.viewWindows.get(accountId) === crownSessionWindow) this.viewWindows.delete(accountId);
        });
        if (!activeView) crownSessionWindow.hide();
      }
    } catch (error) {
      if (this.pauseForMarket(account, status)) return;
      if (error.code === 'SETTLEMENT_DIALOG_PENDING' || error.code === 'SETTLEMENT_PENDING' || /当前.*报表日期应为|盘口本周日期应为/.test(error.message || '')) {
        if (error.code === 'SETTLEMENT_DIALOG_PENDING' && !status.settlementWaiting) this.noteSettlementDialog(accountId);
        status.status = 'market-waiting';
        status.stage = error.code === 'SETTLEMENT_DIALOG_PENDING' ? '等待盘口结算，已自动关闭提示，稍后重试' : error.code === 'SETTLEMENT_PENDING' ? '等待盘口账目结算，30 秒后复查' : '等待盘口切换本周报表，30 秒后复查';
        status.error = '';
        status.failureKind = '';
        status.failureScope = '';
        status.openingRecovery = true;
        status.alertCandidates = {};
        return;
      }
      if (error.code === 'READ_INTERRUPTED' || !this.isCurrentCheck(accountId, revision)) {
        status.status = 'recovering';
        status.subagents = (status.subagents || []).map(agent => ({ ...agent, stale: true, profitStale: true }));
        return;
      }
      if (this.pauseForMarket(account, status)) return;
      const scene = client.window && !client.window.isDestroyed?.()
        ? await captureFailureScene(client.window)
        : status.lastFailureScene || await captureFailureScene(null);
      try {
        this.store.update(data => {
          const current = data.accounts.find(item => item.id === accountId);
          if (current) current.failureScenes = retainedScenes([scene, ...(current.failureScenes || [])]);
        });
      } catch { this.store.addEvent('error', '失败现场摘要保存失败，未影响原恢复流程', accountId); }
      manualCrownVerification = error?.code === 'CROWN_HUMAN_VERIFICATION_REQUIRED';
      const manualRequired = manualCrownVerification || error.code === 'LOGIN_REJECTED_AMBIGUOUS'
        || ['验证码', '账号凭据', '登录表单校验'].includes(failureKind(error));
      status.status = manualRequired ? 'manual' : 'error';
      const detail = error.message || String(error);
      status.failureKind = failureKind(error);
      status.sessionRecoveryReason ||= sessionReason(error);
      status.failureScope = error.code === 'REPORT_PAGE_TIMEOUT' || error.code === 'READ_WATCHDOG'
        ? '本周报表页面/会话'
        : status.failureKind === '登录状态' ? '登录会话'
          : error.code === 'LOGIN_REJECTED_AMBIGUOUS' ? '登录校验'
          : status.failureKind === '登录表单校验' ? '登录表单'
          : status.failureKind === '验证码' ? '图形验证码'
            : status.failureKind === '账号凭据' ? '账号凭据'
              : '根报表读取';
      status.error = isTransientScriptError(error)
        ? '网页正在跳转，程序将在下次检查时自动重试'
        : `${status.stage || '检查过程'}：${detail}`;
      if (manualRequired) status.error += '；请盘内查看完成验证后关闭窗口，或更正账号后点击刷新';
      status.lastCheckedAt = new Date().toISOString();
      status.subagents = (status.subagents || []).map((agent) => ({ ...agent, stale: true, profitStale: true, staleReason: 'failed' }));
      status.alertCandidates = {};
      if (error.code === 'REPORT_PAGE_TIMEOUT' || error.code === 'READ_WATCHDOG') {
        status.degradedUntil = new Date(Date.now() + retryDelay(account, Math.max(1, Number(status.consecutiveFailures || 0) + 1))).toISOString();
        if (!status.reportRecoveryUsed) {
          status.reportRecoveryUsed = true;
          this.rerunRequested.add(accountId);
          status.stage = '本周报表超时，已重建页面和会话，正在补试 1/1';
        }
      }
      this.store.addEvent('error', `${account.name}：${status.error}`, account.id);
      await this.updateHealth(account, status, true);
    } finally {
      if (status.settlementWaiting && ['ok', 'triggered', 'partial'].includes(status.status)) {
        status.settlementWaiting = false;
        status.settlementWaitUntil = 0;
        status.settlementWaitAttempt = 0;
        this.store.addEvent('info', '盘口结算等待结束，已恢复读取', accountId);
      }
      finishDrawRead(status);
      if (status.loginTransitionScenes?.length) {
        try {
          this.store.update(data => {
            const current = data.accounts.find(item => item.id === accountId);
            if (current) current.failureScenes = retainedScenes([...status.loginTransitionScenes, ...(current.failureScenes || [])]);
          });
        } catch { this.store.addEvent('error', '登录跳转现场摘要保存失败，未影响原恢复流程', accountId); }
      }
      status.durationMs = Date.now() - checkStarted;
      status.readSamples = [...(status.readSamples || []).filter(item => Date.now() - Date.parse(item.at) < 86400000), {
        at: new Date().toISOString(), durationMs: status.durationMs, status: status.status,
        scope: status.branchRetryRound ? 'branch' : 'account',
        failureKind: status.failureKind, failureScope: status.failureScope, sessionReason: status.sessionRecoveryReason || '', sessionLost: status.sessionLostThisRound, recovery: recovering || status.sessionLostThisRound,
        direct: status.directRead ? { ...status.directRead } : null,
      }].slice(-2000);
      status.readSummary = readSummary(status.readSamples);
      if (status.sessionLostThisRound) this.store.addEvent('info', `${account.name}：登录恢复原因：${status.sessionRecoveryReason || '登录状态校验失效（具体原因未确认）'}`, accountId);
      const timings = status.phaseTimings;
      const slowest = timings?.branches.reduce((max, item) => !max || item.durationMs > max.durationMs ? item : max, null);
      this.store.addEvent('info', `${account.name}：本轮耗时 ${(status.durationMs / 1000).toFixed(1)} 秒${timings ? `；登录及首层 ${(timings.loginAndRootMs / 1000).toFixed(1)} 秒；分支 ${timings.branches.length} 个` : ''}${slowest ? `；最慢分支 ${slowest.path.join(' / ')} ${(slowest.durationMs / 1000).toFixed(1)} 秒` : ''}${status.failureKind ? `；故障类型：${status.failureKind}` : ''}`, accountId);
      this.activeReads.delete(accountId);
      await boundedOperation(() => client.close(), 10000, () => {
        if (client.window && !client.window.isDestroyed()) destroyMarketWindow(client.window);
      }).catch(() => {});
      const shouldReset = this.resetRequested.has(accountId);
      if (shouldReset) {
        do {
          this.resetRequested.delete(accountId);
          await this.clearAccountSession(accountId).catch(() => {});
        } while (this.resetRequested.has(accountId));
        this.rerunRequested.delete(accountId);
        this.runtime.delete(accountId);
      }
      status.running = false;
      this.inFlight.delete(accountId);
      if (shouldReset) {
        this.onChange();
        const current = this.store.state.accounts.find((item) => item.id === accountId);
        if (current?.enabled) setImmediate(() => void this.check(accountId));
      } else if (manualCrownVerification) {
        status.nextCheckAt = null;
        this.onChange();
        setImmediate(() => void this.openAccountView(accountId).catch((error) => {
          status.error = `无法打开皇冠盘内查看：${error.message || error}`;
          this.store.addEvent('error', `${account.name}：${status.error}`, account.id);
          this.onChange();
        }));
      } else if (this.rerunRequested.delete(accountId) && !status.settlementWaiting) {
        status.nextCheckAt = null;
        this.onChange();
        const current = this.store.state.accounts.find((item) => item.id === accountId);
        if (current?.enabled) setImmediate(() => void this.check(accountId));
      } else {
        const networkRecovery = status.status === 'error' && status.failureKind === '网络或加载超时';
        status.nextCheckAt = status.status === 'market-closed' ? marketSchedule().nextReadAt : status.status === 'manual' ? null : status.status === 'market-waiting' || status.openingRecovery
          ? new Date(Math.max(Date.now() + 30000, status.settlementWaitUntil || 0)).toISOString()
          : networkRecovery ? new Date(Date.now() + networkRecoveryDelay(status.consecutiveFailures)).toISOString()
          : new Date(Math.max(Date.now() + 1000, checkStarted + retryDelay(this.store.state.accounts.find(item => item.id === accountId) || account, status.status === 'partial' ? 0 : status.consecutiveFailures))).toISOString();
        if (status.branchRetryRound && ['ok', 'triggered', 'partial'].includes(status.status) && status.normalNextCheckAt) status.nextCheckAt = status.normalNextCheckAt;
        else status.normalNextCheckAt = status.nextCheckAt;
        status.nextCheckReason = networkRecovery ? 'network-recovery' : '';
        const branchDates = Object.values(status.branchFailures || {}).map(item => item.nextAt).filter(Number.isFinite);
        if (status.status === 'partial' && branchDates.length && Math.min(...branchDates) < Date.parse(status.nextCheckAt)) {
          status.nextCheckAt = new Date(Math.max(Date.now() + 1000, Math.min(...branchDates))).toISOString();
          status.nextCheckReason = 'branch-retry';
        }
        this.onChange();
      }
    }
  }

  async processProfitBatch(account, status, period, revision, agents, failures) {
    const batch = agents.map(agent => ({ ...agent, value: agent.profitValue, alertStep: agent.profitAlertStep, stale: agent.profitStale, deltaAlertStep: null }));
    for (const agent of batch.filter(item => !Number.isFinite(item.value))) {
      const key = alertLedgerKey(agent.path, agent.alertStep);
      for (const candidate of Object.keys(status.alertCandidates || {})) {
        if (candidate.includes(':' + PROFIT_METRIC + ':') && candidate.endsWith(':' + key)) delete status.alertCandidates[candidate];
      }
    }
    return this.processFreshBatch(account, status, period, profitMetric, revision, batch, failures);
  }

  async processFreshBatch(account, status, period, metric, revision, batch, notificationFailures) {
    if (this.stopped || marketSchedule().closed) return;
    const accountId = account.id;
    const periodKey = `${period.start}/${period.end}`;
    const persistedAccount = this.store.state.accounts.find((item) => item.id === accountId);
    const alertMetric = metric.alertMetric || ALERT_METRIC;
    const field = historyFields(alertMetric).history;
    if (alertHistoryForPeriod(persistedAccount?.[field], periodKey, alertMetric, persistedAccount?.alertMetricVersion === alertMetric) !== persistedAccount?.[field]) {
      this.store.update((data) => {
        const current = data.accounts.find((item) => item.id === accountId);
        if (!current) return;
        if (current[field]?.period && current[field].metric !== alertMetric) {
          current.alertHistoryArchive = [...(current.alertHistoryArchive || []), {
            ...current[field],
            metric: current[field].metric || 'upper-level-settlement-v1',
            archivedAt: new Date().toISOString(),
          }].slice(-12);
        }
        current[field] = alertHistoryForPeriod(current[field], periodKey, alertMetric, current.alertMetricVersion === alertMetric);
      });
    }
    const currentHistory = this.store.state.accounts.find(item => item.id === accountId)?.[field];
    if (currentHistory && currentHistory.nonzeroRetention !== 1) this.store.update(data => {
      const current = data.accounts.find(item => item.id === accountId);
      current[field] = migrateZeroTierHistory(current[field], current.tierTransitions);
    });
    let anyTriggered = false;
    if (field === 'alertHistory' && persistedAccount && !persistedAccount.notificationLedgerVersion) {
      this.store.update(data => {
        const current = data.accounts.find(item => item.id === accountId);
        if (!current) return;
        current.deliveredAlertHistory = structuredClone(current[field]);
        current.notificationLedgerVersion = 1;
      });
    }
    const policy = this.store.state.alertPolicy || {};
    const confirmationReads = Math.max(1, Math.min(10, Number(policy.confirmationReads) || 1));
    const quiet = inQuietHours(policy);
    for (const { subagent } of evaluateSubagentAlertLevels(batch.filter((agent) => !agent.stale && Number.isFinite(agent.value) && Number.isFinite(agent.alertStep) && agent.alertStep > 0))) {
      if (!this.isCurrentCheck(accountId, revision)) return;
      const alertKey = alertLedgerKey(subagent.path, subagent.alertStep);
      const history = this.store.state.accounts.find((item) => item.id === accountId)?.[field];
      const level = bufferedAlertLevel(subagent.value, subagent.alertStep, history?.agents?.[alertKey]);
      status.alertCandidates ||= {};
      const candidateKey = `${periodKey}:${alertMetric}:${alertKey}`;
      const previousCandidate = status.alertCandidates[candidateKey];
      const count = previousCandidate?.level === level ? Math.min(confirmationReads, previousCandidate.count + 1) : 1;
      status.alertCandidates[candidateKey] = { level, count };
      const confirmed = count >= confirmationReads;
      const pending = !confirmed || quiet ? [] : pendingAlertNotifications(level, history?.agents?.[alertKey], undefined, {
        initialSummary: history?.migrationPending === true,
      });
      if (level !== 0) anyTriggered = true;
      let notificationFailed = false;
      for (const notification of pending) {
        if (!this.isCurrentCheck(accountId, revision)) return;
        try {
          const receipt = await this.sendTelegram(account, subagent.value, notification.level, notification.previousLevel, subagent.name, subagent.alertStep, subagent.remark, subagent.path, period, { ...notification, metric: alertMetric });
          if (!receipt?.queued) this.store.update((data) => {
            const current = data.accounts.find((item) => item.id === accountId);
            if (!current || current[field]?.period !== periodKey) throw new Error('提醒已发送，但报表周期记录发生变化；请检查运行记录');
            current[field].agents[alertKey] = recordAlertLevel(current[field].agents[alertKey], notification.level, new Date().toISOString());
          });
          this.recordAlertAttempt({
            status: 'sent', accountId: account.id, accountName: account.name,
            agentName: subagent.name, agentPath: subagent.path, value: subagent.value,
            level: notification.level, alertStep: subagent.alertStep, remark: subagent.remark,
            period, metric: alertMetric,
          }, receipt);
          if (!this.isCurrentCheck(accountId, revision)) return;
          if (!receipt?.queued) status.lastAlertAt = new Date().toISOString();
          this.store.addEvent('alert', `${account.name} / ${subagent.path.join(' / ')}${subagent.remark ? `（${subagent.remark}）` : ''}：进入 ${notification.level > 0 ? '+' : ''}${(notification.level * subagent.alertStep).toLocaleString('zh-CN')} 档位${notification.combined ? `（合并 ${notification.count} 档）` : ''}`, account.id);
        } catch (error) {
          notificationFailed = true;
          const message = `${subagent.name}：${error.message || String(error)}`;
          subagent.alertError = error.message || String(error);
          notificationFailures.push(message);
          this.recordAlertAttempt({
            status: 'failed', accountId: account.id, accountName: account.name,
            agentName: subagent.name, agentPath: subagent.path, value: subagent.value,
            level: notification.level, alertStep: subagent.alertStep, remark: subagent.remark,
            error: subagent.alertError, period, metric: alertMetric,
          });
          this.store.addEvent('error', `${account.name} / ${message}`, account.id);
          break;
        }
      }
      if (confirmed && !quiet && !notificationFailed && (this.store.state.accounts.find(item => item.id === accountId)?.[field]?.agents?.[alertKey]?.currentLevel ?? 0) !== level) {
        this.store.update((data) => {
          const current = data.accounts.find((item) => item.id === accountId);
          if (current?.[field]?.period === periodKey) {
            this.recordTierTransition(current, alertKey, level, subagent.value, '', field);
          }
        });
      }
    }
    if (field === 'alertHistory') await this.processDeltaAlerts(account, { ...status, subagents: batch }, period, metric, quiet, notificationFailures);
    return anyTriggered;
  }

  recordAlertAttempt(record, receipt) {
    if (receipt?.queued) { this.outbox.attach(receipt, record); return; }
    if (typeof this.store.addAlertRecord === 'function') this.store.addAlertRecord(record);
  }

  recordTierTransition(account, key, level, value, sentAt = '', field = 'alertHistory') {
    const entry = account[field].agents[key];
    account.tierTransitions = [...(account.tierTransitions || []), {
      key, period: account[field].period, metric: account[field].metric,
      from: entry?.currentLevel ?? 0, to: level, value, time: new Date().toISOString(),
      processStartedAt: this.processStartedAt,
    }].slice(-100);
    account[field].agents[key] = recordAlertLevel(entry, level, sentAt);
  }

  async sendTelegram(account, value, level, previousLevel, subagentName, alertStep, remark = '', path = [subagentName], period = null, notification = {}) {
    const { botToken, chatId, mode, pairing } = this.store.state.telegram;
    if (mode === 'pairing' && !pairing?.paired) throw new Error('Telegram 配对尚未完成');
    if (mode !== 'pairing' && (!botToken || !chatId || mode !== 'legacy')) throw new Error('请先绑定 Telegram');
    const metric = notification.metric === PROFIT_METRIC ? profitMetric : metricForAccount(account);
    const field = historyFields(metric.alertMetric).history;
    if (!subagentName || !Number.isFinite(alertStep) || alertStep <= 0) throw new Error(`${metric.label}提醒资料不完整`);
    const milestone = level * alertStep;
    const previousMilestone = previousLevel * alertStep;
    const crossedCount = Math.abs(level - previousLevel);
    const firstNewMilestone = (previousLevel + Math.sign(level - previousLevel || level)) * alertStep;
    const returnedFromZero = previousLevel === 0 && this.store.state.accounts.find(item => item.id === account.id)
      ?.[field]?.agents?.[alertLedgerKey(path, alertStep)]?.zeroConfirmed === true;
    const direction = (value < 0 ? '🔴' : '🔵')
      + ((previousLevel !== 0 || returnedFromZero) && level !== previousLevel ? level > previousLevel ? '🔵' : '🔴' : '');
    const signedValue = `${value > 0 ? '+' : ''}${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const displayPath = (remark ? `（${remark}）` : '') + displayProfitPath(path).join(' / ');
    const text = [
      `${direction} ${metric.valueLabel === '本周应收下线' ? '交收提醒' : `${metric.valueLabel}提醒`}${notification.initialSummary ? '（首次读取汇总）' : ''}`,
      `账号：${account.name}`,
      metric.usesSubagents ? `${metric.agentLabel || '代理层级'}：${displayPath}` : `监控项：${remark ? `（${remark}）` : ''}${metric.label}`,
      `${direction} ${metric.valueLabel}：${signedValue}`,
      `提醒间隔：每 ${alertStep.toLocaleString('zh-CN')} 一档`,
      previousLevel || returnedFromZero ? `上一次档位：${previousMilestone > 0 ? '+' : ''}${previousMilestone.toLocaleString('zh-CN')}` : '上一次档位：无（首次提醒）',
      ...(level === 0 ? ['本次回到零档（首档以内）'] : []),
      ...(crossedCount > 1 ? [`本次跨越：${firstNewMilestone > 0 ? '+' : ''}${firstNewMilestone.toLocaleString('zh-CN')} 至 ${milestone > 0 ? '+' : ''}${milestone.toLocaleString('zh-CN')}，共 ${crossedCount} 档（已合并为一条消息）`] : []),
      `时间：${new Date().toLocaleString('zh-CN')}`,
    ].filter(Boolean).join('\n');
    const metricId = metric.alertMetric || ALERT_METRIC;
    const persisted = this.store.state.accounts.find(item => item.id === account.id);
    const ledgerKey = alertLedgerKey(path, alertStep);
    const priorTransition = (persisted?.tierTransitions || []).findLast(item => item.key === ledgerKey
      && item.period === `${period?.start}/${period?.end}` && item.metric === metricId);
    const settingChange = (persisted?.alertSettingChanges || []).findLast(item => agentPathKey(item.path) === agentPathKey(path) && (item.metric || metricForAccount(account).alertMetric || ALERT_METRIC) === metricId);
    const settingsReset = previousLevel === 0 && settingChange?.nextStep === alertStep && !settingChange.activatedAt;
    const trigger = {
      reason: settingsReset ? '修改间隔后按新档位提醒' : returnedFromZero ? '从零档重新进入非零档位' : previousLevel === 0 ? '本周首次进入非零档位'
        : level === 0 ? '回到零档' : Math.sign(level) !== Math.sign(previousLevel) ? '正负方向切换'
          : Math.abs(level) > Math.abs(previousLevel) ? '进入更高档位' : '回落到较低档位',
      previousLevel, level, value,
      previousTransitionValue: !settingsReset && priorTransition ? priorTransition.value : null,
      previousTransitionAt: !settingsReset && priorTransition ? priorTransition.time : null,
      processStartedAt: this.processStartedAt,
      processChangedSincePrevious: priorTransition?.processStartedAt ? priorTransition.processStartedAt !== this.processStartedAt : null,
      settingChange: settingChange ? { ...settingChange } : null,
      confirmationReads: Math.max(1, Math.min(10, Number(this.store.state.alertPolicy?.confirmationReads) || 1)),
      downwardBufferRatio: 0.5,
    };
    const record = { accountId: account.id, accountName: account.name, agentName: subagentName,
      agentPath: path, value, level, previousLevel, alertStep, remark, period, metric: metricId, trigger, amountDirectionDots: 'tier-v2' };
    return this.enqueueNotification(text, 'amount', { record, commit: data => {
      if (!account.id) return; // Standalone message formatting/test calls have no monitored account.
      const current = data.accounts.find(item => item.id === account.id);
      if (!current || current[field]?.period !== `${period.start}/${period.end}` || current[field].metric !== metricId) {
        throw new Error('报表周期已变化，未接受此通知');
      }
      this.recordTierTransition(current, alertLedgerKey(path, alertStep), level, value, new Date().toISOString(), field);
      if (settingsReset) {
        const change = (current.alertSettingChanges || []).findLast(item => agentPathKey(item.path) === agentPathKey(path) && (item.metric || metricForAccount(account).alertMetric || ALERT_METRIC) === metricId);
        if (change && change.time === settingChange.time) change.activatedAt = new Date().toISOString();
      }
    } });
  }

  async sendOperationalTelegram(text, kind = 'operational', options) {
    return this.enqueueNotification(text, kind, options);
  }

  enqueueNotification(text, kind, options) {
    const receipt = this.outbox.enqueue(text, kind, options);
    if (this.timer) setImmediate(() => {
      if (!this.stopped && !this.suspended) void this.outbox.flush().catch(error => this.store.addEvent('error', `通知队列异常：${error.message}`));
    });
    return receipt;
  }

  async deliverOperationalTelegram(text, metadata = {}) {
    const { botToken, chatId, mode, pairing } = this.store.state.telegram;
    if (mode === 'pairing' && pairing?.paired && pairing.token) return this.pairingClient.send(pairing.token, text, metadata);
    if (mode === 'legacy' && botToken && chatId) return this.telegramJson(botToken, 'sendMessage', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text }),
    });
    throw new Error('Telegram 尚未绑定');
  }

  async testTelegram(input = {}) {
    const pairing = this.store.state.telegram.pairing;
    if (this.store.state.telegram.mode === 'pairing') {
      if (!pairing?.paired || !pairing.token) throw new Error('Telegram 配对尚未完成');
      await this.pairingClient.test(pairing.token);
      this.store.addEvent('success', 'Telegram 测试消息已发送');
      this.onChange();
      return;
    }
    const botToken = String(input.botToken || this.store.state.telegram.botToken || '').trim();
    const chatId = String(input.chatId || this.store.state.telegram.chatId || '').trim();
    if (!botToken || !chatId) throw new Error('请先填写 Bot Token 和 Chat ID');
    await this.telegramJson(botToken, 'sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: '✅ 交收监控：Telegram 通知测试成功' }),
    });
    this.store.addEvent('success', 'Telegram 测试消息已发送');
    this.onChange();
  }

  async discoverTelegramChatId(inputToken = '') {
    const botToken = String(inputToken || this.store.state.telegram.botToken || '').trim();
    if (!botToken) throw new Error('请先填写 Bot Token');
    const payload = await this.telegramJson(botToken, 'getUpdates?offset=-1&limit=1&timeout=0');
    const chats = (payload.result || [])
      .map((update) => update.message?.chat || update.channel_post?.chat || update.edited_message?.chat)
      .filter(Boolean);
    const latest = chats[chats.length - 1];
    if (!latest?.id) throw new Error('没有找到聊天：请先在 Telegram 给机器人发送一条消息');
    return String(latest.id);
  }
}

module.exports = { MonitorService, SiteClient, settlementWeekRange, marketSchedule, MAX_DESCENDANT_DEPTH };
