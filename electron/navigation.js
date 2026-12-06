function normalizeNavigationUrl(input) {
  const value = String(input || '').trim();
  if (!value) return '';
  return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

function partitionForAccount(accountId) {
  return `persist:settlement-monitor-${String(accountId)}`;
}

function isRedirectAbort(error) {
  return error?.code === 'ERR_ABORTED'
    || error?.errno === -3
    || /ERR_ABORTED|\(-3\)/i.test(error?.message || '');
}

function isTransientScriptError(error) {
  return isRedirectAbort(error)
    || /Execution context was destroyed|detached frame|frame was detached/i.test(error?.message || '');
}

function selectFastestRoute(rows) {
  const routes = (rows || [])
    .map((row) => {
      const match = String(row.label || '').match(/(\d+)\s*ms/i);
      return { text: String(row.text || '').trim(), speed: Number(match?.[1] || 99999) };
    })
    .filter((item) => /^https?:\/\//i.test(item.text))
    .sort((a, b) => a.speed - b.speed);
  return { routes, selected: routes[0] || null };
}

function loginFormScript(username, password, captcha, submitForm, requiresCaptcha = true) {
  const literal = (value) => JSON.stringify(String(value));
  return `(() => {
    try {
      const visible = el => {
        if (el.disabled || el.readOnly) return false;
        if (typeof getComputedStyle !== 'function' || !el.getBoundingClientRect) return true;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      let inputs = [...document.querySelectorAll('input')].filter(el => !['button','submit','hidden'].includes(el.type) && visible(el));
      if (inputs.length < ${requiresCaptcha ? 3 : 2}) throw new Error('LOGIN_FORM_INVALID：登录表单输入框不足，请盘内查看');
      const hint = el => [el.name, el.id, el.placeholder, el.getAttribute?.('aria-label')].filter(Boolean).join(' ').toLowerCase();
      const matches = (el, words) => words.some(word => hint(el).includes(word));
      const invalidForm = () => { throw new Error('LOGIN_FORM_INVALID：登录表单字段无法唯一确认或填写校验未通过，请盘内查看'); };
      const controls = [...document.querySelectorAll('button, input[type=button], input[type=submit], a')].filter(visible);
      const submits = controls.filter(el => /^登(?:录|陸|陆|入|⼊)$/.test([...(el.innerText || el.value || '')].filter(char => char.trim()).join('')));
      if (${Boolean(submitForm)} && submits.length !== 1) invalidForm();
      const submit = submits.length === 1 ? submits[0] : null;
      if (submit?.form) inputs = inputs.filter(el => el.form === submit.form);
      const passwords = inputs.filter(el => el.type === 'password');
      if (passwords.length !== 1) invalidForm();
      const passwordInput = passwords[0];
      if (passwordInput.form) inputs = inputs.filter(el => el.form === passwordInput.form);
      const isCaptcha = el => matches(el, ['captcha', 'verify', 'checkcode', 'code', '验证码']);
      const namedUsers = inputs.filter(el => el !== passwordInput && !isCaptcha(el) && matches(el, ['account', 'username', 'user', 'loginname', '账号', '用户']));
      const users = namedUsers.length ? namedUsers : inputs.filter(el => el !== passwordInput && !isCaptcha(el));
      if (users.length !== 1) invalidForm();
      const usernameInput = users[0];
      const namedCaptchas = inputs.filter(el => el !== passwordInput && el !== usernameInput && isCaptcha(el));
      const captchas = namedCaptchas.length ? namedCaptchas : inputs.filter(el => el !== passwordInput && el !== usernameInput);
      if (${requiresCaptcha} && captchas.length !== 1) invalidForm();
      const captchaInput = captchas[0] || null;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      const set = (el, value) => {
        setter?.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      set(usernameInput, ${literal(username)});
      set(passwordInput, ${literal(password)});
      if (${Boolean(captcha)} && captchaInput) set(captchaInput, ${literal(captcha)});
      if (usernameInput.value !== ${literal(username)} || passwordInput.value !== ${literal(password)}
        || (${Boolean(captcha)} && captchaInput.value !== ${literal(captcha)})
        || inputs.some(el => el.isConnected === false)) invalidForm();
      if (!${Boolean(submitForm)}) {
        (captchaInput || passwordInput).focus();
        return true;
      }
      window.__settlementMonitorLoginError = '';
      const baseline = ${loginFailureScript()};
      const attempt = { baseline, alerted: false, inlineChanged: false };
      window.__settlementMonitorLoginAttempt = attempt;
      window.__settlementMonitorLoginObserver?.disconnect();
      if (typeof MutationObserver === 'function' && document.body) {
        const selectors = '[role=alert], .error, .errors, .alert, .message, .msg, .tips, [class*=error], [class*=message]';
        const observer = new MutationObserver(records => {
          const changed = records.some(record => {
            const element = record.target.nodeType === 1 ? record.target : record.target.parentElement;
            return element?.closest(selectors) || [...record.addedNodes].some(node => node.nodeType === 1 && (node.matches(selectors) || node.querySelector(selectors)));
          });
          if (changed) { attempt.inlineChanged = true; observer.disconnect(); }
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
        window.__settlementMonitorLoginObserver = observer;
      }
      window.alert = message => {
        window.__settlementMonitorLoginError = String(message || '登录失败');
        window.__settlementMonitorLoginAttempt.alerted = true;
      };
      submit.click();
    } catch (error) {
      if (String(error?.message || '').startsWith('LOGIN_FORM_INVALID')) return { loginFormInvalid: true };
      throw error;
    }
  })()`;
}

function loginSubmissionScript(username, password, captcha) {
  return loginFormScript(username, password, captcha, true);
}

function loginPrefillScript(username, password) {
  return loginFormScript(username, password, '', false);
}

function crownLoginFormScript(username, password, securityCode, submitForm) {
  const literal = (value) => JSON.stringify(String(value));
  return `(() => {
    const inputs = [...document.querySelectorAll('input')].filter(el => !['button','submit','hidden'].includes(el.type));
    if (inputs.length < 2) throw new Error('皇冠登录表单缺少账号或密码输入框');
    const hint = el => [el.name, el.id, el.placeholder, el.getAttribute?.('aria-label')].filter(Boolean).join(' ').toLowerCase();
    const nearbyText = el => [hint(el), el.closest?.('label, .form-group, .input-group, .field')?.innerText || ''].join(' ').toLowerCase();
    const matches = (el, words) => words.some(word => nearbyText(el).includes(word));
    const passwordInput = inputs.find(el => el.type === 'password') || null;
    const securityCodeInput = inputs.find(el => matches(el, ['securitycode', 'safecode', 'security code', '安全代码', '安全码'])) || null;
    const usernameInput = inputs.find(el => matches(el, ['account', 'username', 'user', 'loginname', '账号', '用户']) && el !== securityCodeInput)
      || inputs.find(el => el !== passwordInput && el !== securityCodeInput && !matches(el, ['captcha', 'verify', 'checkcode', '验证码']))
      || null;
    if (!usernameInput || !passwordInput) throw new Error('无法定位皇冠登录账号或密码输入框');
    if (${Boolean(securityCode)} && !securityCodeInput) throw new Error('皇冠登录页未找到安全代码输入框');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    const set = (el, value) => {
      setter?.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set(usernameInput, ${literal(username)});
    set(passwordInput, ${literal(password)});
    if (${Boolean(securityCode)} && securityCodeInput) set(securityCodeInput, ${literal(securityCode)});
    if (!${Boolean(submitForm)}) {
      (securityCodeInput || passwordInput).focus();
      return true;
    }
    window.__settlementMonitorLoginError = '';
    window.alert = message => { window.__settlementMonitorLoginError = String(message || '登录失败'); };
    const controls = [...document.querySelectorAll('button, input[type=button], input[type=submit], a')];
    const submit = controls.find(el => /^登(?:录|陸|陆|入|⼊)$/.test([...(el.innerText || el.value || '')].filter(char => char.trim()).join('')));
    if (!submit) throw new Error('没有登录按钮');
    submit.click();
  })()`;
}

function crownLoginSubmissionScript(username, password, securityCode = '') {
  return crownLoginFormScript(username, password, securityCode, true);
}

function crownLoginPrefillScript(username, password, securityCode = '') {
  return crownLoginFormScript(username, password, securityCode, false);
}

function selectCaptchaCandidateDetails(candidates, expectedLength = 0) {
  const requiredLength = Number(expectedLength) >= 4 && Number(expectedLength) <= 6 ? Number(expectedLength) : 0;
  const normalized = (candidates || [])
    .map((candidate) => ({
      digits: String(candidate?.text || candidate?.digits || '').replace(/\D/g, '').slice(0, 6),
      confidence: Number(candidate?.confidence) || 0,
    }))
    .filter((candidate) => requiredLength
      ? candidate.digits.length === requiredLength
      : candidate.digits.length >= 4 && candidate.digits.length <= 6);
  const scores = new Map();
  for (const candidate of normalized) {
    const current = scores.get(candidate.digits) || { count: 0, confidence: 0 };
    current.count += 1;
    current.confidence = Math.max(current.confidence, candidate.confidence);
    scores.set(candidate.digits, current);
  }
  const ranked = [...scores.entries()]
    .sort((a, b) => (b[1].confidence + b[1].count * 40) - (a[1].confidence + a[1].count * 40));
  const [digits, evidence] = ranked[0] || ['', { count: 0, confidence: 0 }];
  const runnerUp = ranked[1]?.[1];
  const decisive = evidence.count >= 2 || (evidence.confidence >= 88 && (!runnerUp || evidence.confidence - runnerUp.confidence >= 18));
  return {
    digits,
    expectedLength: requiredLength,
    confidence: evidence.confidence,
    votes: evidence.count,
    candidates: normalized.length,
    decisive,
  };
}

function selectCaptchaCandidate(candidates, expectedLength = 0) {
  return selectCaptchaCandidateDetails(candidates, expectedLength).digits;
}

function isCredentialFailure(message) {
  const text = String(message || '');
  return /(账号|用户|用户名|密码).*(错误|不正确|无效|不存在|停用|冻结|锁定|不符)/.test(text)
    || /(错误|不正确|无效|不存在|停用|冻结|锁定|不符).*(账号|用户|用户名|密码)/.test(text);
}

function isAmbiguousCredentialFailure(message) {
  if (/锁定|冻结|停用|不存在|禁用/.test(String(message || ''))) return false;
  return /(?:账号|帐号|账户|用户名|用户)\s*(?:或|或者|和|及|\/)\s*密码.*(?:错误|不正确|不符)/.test(String(message || ''));
}

function loginFailureScript(freshSubmission = false) {
  return `(() => {
    const attempt = window.__settlementMonitorLoginAttempt;
    if (window.__settlementMonitorLoginError && (!${freshSubmission} || !attempt || attempt.alerted)) return String(window.__settlementMonitorLoginError).trim();
    const failureWords = ['错误', '失败', '不正确', '无效', '不存在', '过期', '锁定', '冻结', '停用', '不符', '请重新', '不能为空'];
    const selectors = '[role=alert], .error, .errors, .alert, .message, .msg, .tips, [class*=error], [class*=message]';
    const candidates = [...document.querySelectorAll(selectors)]
      .filter(el => {
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      })
      .map(el => (el.innerText || el.textContent || '').trim())
      .concat((document.body?.innerText || '').split(String.fromCharCode(10)).map(line => line.trim()))
      .filter(text => text.length >= 2 && text.length <= 120 && failureWords.some(word => text.includes(word)));
    const failure = candidates.sort((a, b) => a.length - b.length)[0] || '';
    return ${freshSubmission} && attempt && !attempt.inlineChanged && failure === attempt.baseline ? '' : failure;
  })()`;
}

module.exports = {
  normalizeNavigationUrl,
  partitionForAccount,
  isRedirectAbort,
  isTransientScriptError,
  selectFastestRoute,
  loginSubmissionScript,
  loginPrefillScript,
  crownLoginSubmissionScript,
  crownLoginPrefillScript,
  selectCaptchaCandidateDetails,
  selectCaptchaCandidate,
  isCredentialFailure,
  isAmbiguousCredentialFailure,
  loginFailureScript,
};
