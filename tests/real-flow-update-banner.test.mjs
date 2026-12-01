import { readFileSync, existsSync } from 'fs';
import { createServer } from 'http';
import { dirname, join, extname } from 'path';
import { fileURLToPath } from 'url';
import assert from 'assert';
import { startStaticServer, launchChromium, withPage, waitForScreen, USER_ID } from './harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const index = readFileSync(join(root, 'index.html'), 'utf8');
const staging = readFileSync(join(root, 'index-staging.html'), 'utf8');
const sw = readFileSync(join(root, 'sw.js'), 'utf8');
const htmlVer = (index.match(/var app_version = '([^']+)'/) || [])[1];

assert.strictEqual(index, staging, 'index.html and index-staging.html must match');
assert.ok(htmlVer, 'app_version pin');
assert.ok(new RegExp("APP_VERSION = '" + htmlVer + "'").test(sw));

function fulfillJson(route, status, body){
  return route.fulfill({ status: status, contentType: 'application/json', body: JSON.stringify(body) });
}

function seedDirtyDraft(){
  trainSessionState = newTrainSessionState('Boulders', 'Update flush test', '', { session_running: true });
  trainAddBlock('emom');
  showScreen('screen-train-session');
  renderTrainSessionBuilder(); // captures the dirty-tracking baseline
  trainSessionState.blocks[0].notes = 'mid-draft note before update';
  markTrainDraftIfChanged();
}

async function boot(page, userId){
  await page.waitForFunction(function(){
    return typeof window.newTrainSessionState === 'function' && typeof window.isWkOn === 'function' && window.isWkOn();
  }, null, { timeout: 30000 });
  await page.evaluate(function(uid){
    window._authUser = { id: uid };
    window._authToken = 'test-token';
    window._seeTestsRunning = true;
    window._hasRoutedAfterSignIn = true;
    window.loadClimbLog = function(){ return Promise.resolve(); };
    window.loadHomeScreen = function(){ return Promise.resolve(); };
    window.routeSignedInHome = function(){};
    try{ localStorage.removeItem('see_train_draft_' + uid); }catch(e){}
    var sk = document.getElementById('route-loading-skeleton');
    if(sk) sk.style.display = 'none';
  }, userId);
}

function armReloadStub(){
  return page => page.evaluate(function(){
    window._seeReloads = 0;
    _seeHadController = true;
    _seeUpdateReloading = false;
    try{ sessionStorage.removeItem('see_update_later'); }catch(e){}
    seeReloadForUpdate = function(){ window._seeReloads++; _seeUpdateReloading = true; };
  });
}

async function test1_bannerShowsNoReload(browser, port){
  await withPage(browser, port, {
    path: '/index.html',
    viewport: { width: 390, height: 844 },
    session: { access_token: 'test-token', user: { id: USER_ID } }
  }, async function(page){
    await boot(page, USER_ID);
    await page.evaluate(seedDirtyDraft);
    await waitForScreen(page, 'screen-train-session');
    await armReloadStub()(page);
    var result = await page.evaluate(function(){
      markSeeUpdatePending();
      var banner = document.getElementById('see-update-banner');
      return {
        reloads: window._seeReloads,
        hidden: banner.hidden,
        msg: (document.getElementById('see-update-banner-msg').textContent || '').trim(),
        refresh: (document.getElementById('see-update-refresh').textContent || '').trim()
      };
    });
    assert.strictEqual(result.reloads, 0, 'open draft does not auto-reload');
    assert.strictEqual(result.hidden, false, 'banner shows while a draft is open');
    assert.strictEqual(result.msg, 'New version available.');
    assert.strictEqual(result.refresh, 'Update');
  });
  console.log('real-flow-update-banner: banner shows, no auto-reload, draft open [ok]');
}

async function test2_updateFlushesThenReloads(browser, port){
  await withPage(browser, port, {
    path: '/index.html',
    viewport: { width: 390, height: 844 },
    session: { access_token: 'test-token', user: { id: USER_ID } }
  }, async function(page, recorded){
    await boot(page, USER_ID);
    await page.evaluate(seedDirtyDraft);
    await waitForScreen(page, 'screen-train-session');
    await armReloadStub()(page);
    await page.evaluate(function(){ markSeeUpdatePending(); });
    await page.click('#see-update-refresh');
    await page.waitForFunction(function(){ return window._seeReloads === 1; }, null, { timeout: 4000 });
    var posted = recorded.filter(function(r){
      return r.method === 'POST' && r.url.indexOf('/rest/v1/training_session_drafts') !== -1;
    });
    assert.ok(posted.length >= 1, 'draft was pushed to the server before reload');
    var payload = posted[posted.length - 1].body;
    assert.ok(JSON.stringify(payload).indexOf('mid-draft note before update') !== -1, 'posted draft carries the latest edit');
    var local = await page.evaluate(function(uid){
      var raw = localStorage.getItem('see_train_draft_' + uid);
      return raw ? JSON.parse(raw) : null;
    }, USER_ID);
    assert.ok(local && JSON.stringify(local.state).indexOf('mid-draft note before update') !== -1,
      'local draft copy also carries the latest edit (survives reload)');
    var errHidden = await page.evaluate(function(){
      return document.getElementById('see-update-banner-error').hidden;
    });
    assert.strictEqual(errHidden, true, 'no error shown on a successful flush');
  });
  console.log('real-flow-update-banner: Update flushes draft (local+server) then reloads [ok]');
}

async function test3_failedFlushShowsErrorNoReload(browser, port){
  await withPage(browser, port, {
    path: '/index.html',
    viewport: { width: 390, height: 844 },
    session: { access_token: 'test-token', user: { id: USER_ID } },
    stub: async function(route, info){
      if(info.method === 'POST' && info.url.indexOf('/rest/v1/training_session_drafts') !== -1){
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"server unavailable"}' });
        return true;
      }
      return false;
    }
  }, async function(page){
    await boot(page, USER_ID);
    await page.evaluate(seedDirtyDraft);
    await waitForScreen(page, 'screen-train-session');
    await armReloadStub()(page);
    await page.evaluate(function(){ markSeeUpdatePending(); });
    await page.click('#see-update-refresh');
    await page.waitForFunction(function(){
      var el = document.getElementById('see-update-banner-error');
      return !!(el && !el.hidden && el.textContent);
    }, null, { timeout: 4000 });
    var after = await page.evaluate(function(){
      return {
        reloads: window._seeReloads,
        screen: (document.querySelector('.screen.active') || {}).id,
        btnDisabled: document.getElementById('see-update-refresh').disabled,
        btnText: (document.getElementById('see-update-refresh').textContent || '').trim(),
        errorText: document.getElementById('see-update-banner-error').textContent
      };
    });
    assert.strictEqual(after.reloads, 0, 'a failed flush must not reload over unsaved work');
    assert.strictEqual(after.screen, 'screen-train-session', 'stays on the page');
    assert.strictEqual(after.btnDisabled, false, 'button is re-enabled for retry');
    assert.strictEqual(after.btnText, 'Update');
    assert.ok(after.errorText && after.errorText.length > 0, 'in-page error is shown');
  });
  console.log('real-flow-update-banner: failed flush shows in-page error, stays, no reload [ok]');
}

async function test4_buildVersionLine(browser, port){
  await withPage(browser, port, {
    path: '/index.html',
    viewport: { width: 390, height: 844 },
    session: { access_token: 'test-token', user: { id: USER_ID } }
  }, async function(page){
    await boot(page, USER_ID);
    var result = await page.evaluate(function(){
      return { text: document.getElementById('see-build-version').textContent, version: app_version };
    });
    assert.strictEqual(result.text, 'Build ' + result.version, 'build-version line shows the running version');
  });
  console.log('real-flow-update-banner: build-version line shows the right version [ok]');
}

// --- Real service-worker round trip: identical version served twice must
// never produce a controllerchange, so the banner must never appear. ---

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon'
};

function htmlFor(version){
  return index.replace("var app_version = '" + htmlVer + "'", "var app_version = '" + version + "'");
}
function swFor(version){
  return sw.replace("var APP_VERSION = '" + htmlVer + "'", "var APP_VERSION = '" + version + "'");
}

function startVersionServer(state){
  return new Promise(function(resolve){
    const server = createServer(function(req, res){
      var urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      if(urlPath === '/') urlPath = '/index.html';
      var body, type;
      if(urlPath === '/index.html'){ body = Buffer.from(htmlFor(state.version)); type = MIME['.html']; }
      else if(urlPath === '/sw.js'){ body = Buffer.from(swFor(state.version)); type = MIME['.js']; }
      else {
        var filePath = join(root, urlPath);
        if(!filePath.startsWith(root) || !existsSync(filePath)){ res.writeHead(404); res.end('not found'); return; }
        body = readFileSync(filePath);
        type = MIME[extname(filePath)] || 'application/octet-stream';
      }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', function(){ resolve({ server: server, port: server.address().port }); });
  });
}

async function bootControlled(page){
  await page.addInitScript(function(){
    try{
      localStorage.setItem('see_consent_v1', JSON.stringify({ at: 1 }));
      localStorage.setItem('see_baseline_complete', '1');
      localStorage.setItem('see_auth_dismissed', '1');
      localStorage.setItem('see_tips_enabled', '0');
      localStorage.setItem('see_device_id', 'dev_update_banner');
    }catch(e){}
  });
  await page.route('**/*', async function(route){
    var url = route.request().url();
    if(url.indexOf('cdn.jsdelivr.net') !== -1){
      return route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* cdn stub */' });
    }
    if(url.indexOf('supabase.co') !== -1){
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    }
    return route.continue();
  });
}

async function test5_noBannerWhenVersionsMatch(browser){
  const state = { version: 'indexbanner1' };
  const started = await startVersionServer(state);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  try{
    await bootControlled(page);
    await page.goto('http://127.0.0.1:' + started.port + '/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(function(){
      var screen = document.querySelector('.screen.active');
      return !!(screen && navigator.serviceWorker && navigator.serviceWorker.controller);
    }, null, { timeout: 20000 });
    assert.strictEqual(await page.evaluate(function(){ return app_version; }), 'indexbanner1');

    // Same version served again: the browser's own byte-for-byte SW update
    // check must find no difference, so no install/activate/controllerchange.
    var before = await page.evaluate(function(){
      window._seeReloads = 0;
      seeReloadForUpdate = function(){ window._seeReloads++; };
      return document.getElementById('see-update-banner').hidden;
    });
    assert.strictEqual(before, true);
    await page.evaluate(async function(){
      var reg = await navigator.serviceWorker.getRegistration();
      if(reg && reg.update) await reg.update();
    });
    await page.waitForTimeout(1500); // give a (non-existent) update a chance to misfire
    var after = await page.evaluate(function(){
      return {
        reloads: window._seeReloads,
        hidden: document.getElementById('see-update-banner').hidden,
        version: app_version
      };
    });
    assert.strictEqual(after.version, 'indexbanner1', 'version did not change');
    assert.strictEqual(after.reloads, 0, 'no reload when nothing changed');
    assert.strictEqual(after.hidden, true, 'no banner when versions match');
  } finally {
    await context.close();
    await new Promise(function(resolve){ started.server.close(resolve); });
  }
  console.log('real-flow-update-banner: no banner / no reload when versions match [ok]');
}

async function runAll(browser, label){
  var started = await startStaticServer();
  try{
    await test1_bannerShowsNoReload(browser, started.port);
    await test2_updateFlushesThenReloads(browser, started.port);
    await test3_failedFlushShowsErrorNoReload(browser, started.port);
    await test4_buildVersionLine(browser, started.port);
  } finally {
    await new Promise(function(resolve){ started.server.close(resolve); });
  }
  await test5_noBannerWhenVersionsMatch(browser);
  console.log('real-flow-update-banner (' + label + '): all checks passed');
}

export async function runWithBrowser(browser, label){
  await runAll(browser, label);
}

if(process.env.SEE_TEST_ENGINE !== 'external'){
  const browser = await launchChromium();
  try{
    await runAll(browser, 'chromium');
  } finally {
    await browser.close();
  }
}
