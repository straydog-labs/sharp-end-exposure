import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import assert from 'assert';
import { startStaticServer, launchChromium, withPage, waitForScreen, tap, USER_ID } from './harness.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const index = readFileSync(join(root, 'index.html'), 'utf8');
const staging = readFileSync(join(root, 'index-staging.html'), 'utf8');
const sw = readFileSync(join(root, 'sw.js'), 'utf8');
assert.strictEqual(index, staging, 'index.html and index-staging.html must match');
assert.ok(/var app_version = 'index355'/.test(index));
assert.ok(/APP_VERSION = 'index355'/.test(sw));
assert.ok(/var CONSENT_VERSION = '2026-12-18'/.test(index));
assert.ok(/id="consent-error"/.test(index), 'consent screen needs an error element to retry into');

function fulfillJson(route, status, body){
  return route.fulfill({
    status: status,
    contentType: 'application/json',
    body: JSON.stringify(body)
  });
}

function stub(){
  var insertAttempts = 0;
  var hasRow = false;
  return async function(route, info){
    var url = info.url;
    if(info.method === 'GET' && url.indexOf('/rest/v1/consent_acknowledgments') !== -1){
      assert.ok(url.indexOf('version=eq.2026-12-18') !== -1, 'consent check filters by the current CONSENT_VERSION: ' + url);
      await fulfillJson(route, 200, hasRow ? [{ user_id: USER_ID, version: '2026-12-18' }] : []);
      return true;
    }
    if(info.method === 'POST' && url.indexOf('/rest/v1/consent_acknowledgments') !== -1){
      insertAttempts++;
      if(insertAttempts === 1){
        await fulfillJson(route, 500, { message: 'simulated insert failure' });
        return true;
      }
      hasRow = true;
      await fulfillJson(route, 201, [{ user_id: USER_ID, version: '2026-12-18', acknowledged_at: new Date().toISOString() }]);
      return true;
    }
    return false;
  };
}

const browser = await launchChromium();
const { server, port } = await startStaticServer();
try{
  await withPage(browser, port, {
    path: '/index.html',
    // harness's addInitScript always pre-sets see_consent_v1 on this device
    // (see tests/harness.mjs) — the exact "device already consented before"
    // state this test needs, with no extra setup.
    session: { access_token: 'test-token', user: { id: USER_ID } },
    stub: stub()
  }, async function(page){
    // A device-local see_consent_v1 flag is not enough for a signed-in user
    // whose account has no consent_acknowledgments row at CONSENT_VERSION.
    await waitForScreen(page, 'screen-consent');

    var pristine = await page.evaluate(function(){
      var btn = document.getElementById('consent-accept-btn');
      var err = document.getElementById('consent-error');
      return { btnText: btn ? btn.textContent.trim() : null, errVisible: err ? err.style.display !== 'none' : null };
    });
    assert.strictEqual(pristine.btnText, "I understand, let's climb");
    assert.strictEqual(pristine.errVisible, false);

    // First tap: the insert fails. Stay on screen-consent with a retry, no
    // local flag written, button back to normal so the user can try again.
    await tap(page, '#consent-accept-btn');
    await page.waitForFunction(function(){
      var err = document.getElementById('consent-error');
      return !!(err && err.style.display !== 'none' && err.textContent);
    }, null, { timeout: 8000 });
    var afterFailure = await page.evaluate(function(){
      var btn = document.getElementById('consent-accept-btn');
      var err = document.getElementById('consent-error');
      var screen = document.getElementById('screen-consent');
      return {
        errText: err.textContent,
        btnDisabled: btn.disabled,
        btnText: btn.textContent.trim(),
        screenActive: screen.classList.contains('active'),
        localFlag: localStorage.getItem('see_consent_v1')
      };
    });
    assert.strictEqual(afterFailure.errText, 'Could not save, try again');
    assert.strictEqual(afterFailure.btnDisabled, false, 'button is re-enabled after a failed save');
    assert.strictEqual(afterFailure.btnText, "I understand, let's climb");
    assert.strictEqual(afterFailure.screenActive, true, 'stays on screen-consent after a failed save');

    // Second tap: the insert succeeds. Routes on to screen-home (baseline
    // already seen, per harness default), and the local flag now reflects
    // the current CONSENT_VERSION.
    await tap(page, '#consent-accept-btn');
    await waitForScreen(page, 'screen-home');
    var afterSuccess = await page.evaluate(function(){
      var raw = localStorage.getItem('see_consent_v1');
      return raw ? JSON.parse(raw) : null;
    });
    assert.strictEqual(afterSuccess.version, '2026-12-18');

    console.log('consent-per-account ok');
  });
}finally{
  await browser.close();
  server.close();
}
