const test = require('node:test');
const assert = require('node:assert/strict');
const { SiteClient } = require('../electron/monitor');
const { isAmbiguousCredentialFailure } = require('../electron/navigation');

function loginFixture(failures) {
  const client = new SiteClient({ id: 'synthetic', username: 'fixture', password: 'fixture-password' }, {});
  const observed = { loads: 0, refreshes: 0, submissions: 0, scenes: 0, freshChecks: [] };
  client.window = { webContents: { executeJavaScript: async script => {
    if (script.includes('submit.click()')) observed.submissions++;
    return true;
  } } };
  client.ownsWindow = true;
  client.isLoggedIn = async () => false;
  client.loadLoginPage = async () => { observed.loads++; };
  client.refreshCaptcha = async () => { observed.refreshes++; };
  client.readCaptcha = async () => ({ digits: '4821', decisive: true, fingerprint: 'image-' + observed.loads });
  client.readLoginFailure = async () => '';
  client.rememberLoginScene = async () => { observed.scenes++; };
  client.waitForLoginOutcome = async (_timeout, _baseline, freshSubmission) => {
    observed.freshChecks.push(freshSubmission);
    const failure = failures.shift();
    return { loggedIn: !failure, failure: failure || '' };
  };
  return { client, observed };
}

test('generic account-or-password rejection reloads once and refreshes captcha before successful login', async () => {
  const { client, observed } = loginFixture(['账号或密码错误。', '']);
  await client.login('https://fixture.invalid');
  assert.deepEqual(observed, { loads: 2, refreshes: 2, submissions: 2, scenes: 1, freshChecks: [true, true] });
});

test('a repeated generic rejection stops after the single refreshed retry with an ambiguous cause', async () => {
  const { client, observed } = loginFixture(['账号或密码错误。', '账号或密码错误。']);
  await assert.rejects(client.login('https://fixture.invalid'), { code: 'LOGIN_REJECTED_AMBIGUOUS' });
  assert.equal(observed.submissions, 2);
  assert.equal(observed.loads, 2);
});

test('explicit blocked accounts or password errors require intervention after one submission', async () => {
  for (const failure of ['密码错误', '账号已锁定', '账号或密码错误，账号已冻结']) {
    assert.equal(isAmbiguousCredentialFailure(failure), false);
    const { client, observed } = loginFixture([failure]);
    await assert.rejects(client.login('https://fixture.invalid'), /网站提示/);
    assert.equal(observed.submissions, 1);
    assert.equal(observed.loads, 1);
  }
});

test('a fresh rejection with the same text as the previous attempt is handled immediately', async () => {
  const client = new SiteClient({}, {});
  client.isLoggedIn = async () => false;
  client.readLoginFailure = async fresh => { assert.equal(fresh, true); return '验证码错误'; };
  assert.deepEqual(await client.waitForLoginOutcome(1000, '验证码错误', true), { loggedIn: false, failure: '验证码错误' });
});
