import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import assert from 'assert';
import {
  startStaticServer, launchChromium, withPage, tap, readyDial, waitForScreen,
  continueNewLogIfPicker, postsTo, firstBody, USER_ID, GRADE, TERRAIN
} from './harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const index = readFileSync(join(root, 'index.html'), 'utf8');
const staging = readFileSync(join(root, 'index-staging.html'), 'utf8');
const sw = readFileSync(join(root, 'sw.js'), 'utf8');
const htmlVer = (index.match(/var app_version = '([^']+)'/) || [])[1];

assert.strictEqual(index, staging, 'index.html and index-staging.html must match');
assert.ok(htmlVer, 'app_version pin');
assert.ok(new RegExp("APP_VERSION = '" + htmlVer + "'").test(sw));

async function boot(page){
  await page.waitForFunction(function(){
    return typeof window.startLogFlow === 'function' && typeof window.populateLogDoneScreen === 'function';
  }, null, { timeout: 30000 });
  await page.evaluate(function(userId){
    window._authUser = { id: userId };
    window._authToken = 'test-token';
    window.loadClimbLog = function(){ return Promise.resolve(); };
    window.loadHomeScreen = function(){ return Promise.resolve(); };
  }, USER_ID);
}

async function readLogDoneName(page){
  return page.evaluate(function(){
    var el = document.getElementById('log-done-name');
    return el ? { text: el.textContent, hidden: el.hidden } : null;
  });
}

// --- Test 1: full tap-through with a named climb ---
async function test_namedClimbTapThrough(browser, port){
  await withPage(browser, port, {}, async function(page, recorded){
    await boot(page);
    await page.evaluate(function(){ startLogFlow(); });
    await continueNewLogIfPicker(page);
    await page.waitForTimeout(80);
    await readyDial(page);
    await tap(page, '#log-act-continue');
    await waitForScreen(page, 'screen-log-result');
    await tap(page, '#btn-sent');
    await tap(page, '#log-result-continue');
    await page.waitForTimeout(300);
    var catalogOn = await page.evaluate(function(){
      var el = document.getElementById('screen-log-catalog');
      return !!(el && el.classList.contains('active'));
    });
    if(catalogOn) await tap(page, '#gym-catalog-skip');
    await waitForScreen(page, 'screen-log-terrain');
    await tap(page, '.terrain-chips .chip:has-text("Overhang")');
    await tap(page, '#log-terrain-continue');
    await waitForScreen(page, 'screen-log-details');
    await tap(page, '#log-details-continue');
    await waitForScreen(page, 'screen-log-grade');
    await tap(page, '#grade-grid .grade-btn:has-text("5.11a")');
    await tap(page, '#log-grade-continue');
    await waitForScreen(page, 'screen-log-name');
    await page.fill('#log-rname-input', 'Ticks Are For Kids');
    await tap(page, '#log-name-save');
    await waitForScreen(page, 'screen-log-prompt');

    var posts = postsTo(recorded, 'sessions', 'POST');
    assert.ok(posts.length, 'log climb did not POST /rest/v1/sessions');
    var body = firstBody(posts);
    assert.strictEqual(body.route_name, 'Ticks Are For Kids');
    assert.strictEqual(body.grade_value, GRADE);
    assert.strictEqual(body.climbing_type, TERRAIN);

    // populateLogDoneScreen() already ran as part of the save; confirm the
    // name is there before we even navigate, then navigate and confirm again.
    var pre = await readLogDoneName(page);
    assert.strictEqual(pre.hidden, false, 'name painted before navigating to Done');
    assert.strictEqual(pre.text, 'Ticks Are For Kids');

    await tap(page, '.log-flow-prompt-actions :has-text("Done for now")');
    await waitForScreen(page, 'screen-log-done');
    var done = await readLogDoneName(page);
    assert.strictEqual(done.hidden, false);
    assert.strictEqual(done.text, 'Ticks Are For Kids', 'name on screen matches the saved value');

    var gradeText = await page.evaluate(function(){ return document.getElementById('log-done-grade').textContent; });
    assert.strictEqual(gradeText, GRADE);
  });
  console.log('real-flow-logged-climb-name: named climb visible after full tap-through save [ok]');
}

// --- Test 2/3: fallback and no-fallback cases (direct render, like other
// existing tests that assert populateLogDoneScreen() output without
// re-driving the whole six-screen wizard for every variant) ---
async function renderLogDoneWith(page, routeName, gymName){
  await page.evaluate(function(args){
    logState.routeName = args.routeName;
    logState.grade = '5.10d';
    logState.terrain = 'Overhang';
    logState.result = 'took';
    logDetailsState.gymName = args.gymName;
    populateLogDoneScreen(true);
    showScreen('screen-log-done');
  }, { routeName: routeName, gymName: gymName });
  await waitForScreen(page, 'screen-log-done');
}

async function test_unnamedWithArea(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, null, 'Movement Gym');
    var r = await readLogDoneName(page);
    assert.strictEqual(r.hidden, false, 'area shown when the climb has no name');
    assert.strictEqual(r.text, 'Movement Gym');
  });
  console.log('real-flow-logged-climb-name: unnamed + area shows the gym name [ok]');
}

async function test_unnamedNoArea(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, '', '');
    var r = await readLogDoneName(page);
    assert.strictEqual(r.hidden, true, 'no name row and no gap when neither name nor area exists');
    assert.strictEqual(r.text, '');
    var box = await page.evaluate(function(){
      var el = document.getElementById('log-done-name');
      var rect = el.getBoundingClientRect();
      return { height: rect.height, width: rect.width };
    });
    assert.strictEqual(box.height, 0, 'hidden element takes no vertical space');
  });
  console.log('real-flow-logged-climb-name: unnamed + no area leaves no gap [ok]');
}

async function test_autoPlaceholderTreatedAsUnnamed(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, 'Climb 7', '');
    var r = await readLogDoneName(page);
    assert.strictEqual(r.hidden, true, '"Climb N" auto-placeholder is treated as unnamed, like isUnnamedClimbName() elsewhere');
  });
  console.log('real-flow-logged-climb-name: auto "Climb N" placeholder treated as unnamed [ok]');
}

// --- Test 4: long names, no overflow, other card content stays visible ---
async function test_longNameNoOverflow(browser, port){
  var longName = 'A'.repeat(60) + ' route that keeps going and going and going and going';
  var longWord = 'B'.repeat(60);
  var viewports = [
    { width: 390, height: 667 },
    { width: 390, height: 844 },
    { width: 360, height: 740 }
  ];
  for(var i = 0; i < viewports.length; i++){
    await withPage(browser, port, { viewport: viewports[i] }, async function(page){
      await boot(page);
      await renderLogDoneWith(page, longName, '');
      var r = await page.evaluate(function(){
        var card = document.querySelector('.log-done-summary-card');
        var name = document.getElementById('log-done-name');
        var grade = document.getElementById('log-done-grade');
        var meta = document.getElementById('log-done-meta');
        var addNote = document.getElementById('log-done-add-note');
        var cardBox = card.getBoundingClientRect();
        var nameBox = name.getBoundingClientRect();
        return {
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          nameInsideCard: nameBox.right <= cardBox.right + 1 && nameBox.left >= cardBox.left - 1,
          gradeVisible: grade.getBoundingClientRect().top < window.innerHeight,
          metaVisible: meta.getBoundingClientRect().top < window.innerHeight,
          addNoteVisible: addNote.getBoundingClientRect().top < window.innerHeight
        };
      });
      assert.ok(r.scrollW <= r.innerW + 1, viewports[i].width + 'x' + viewports[i].height + ' long name causes no horizontal overflow, scrollW=' + r.scrollW + ' innerW=' + r.innerW);
      assert.ok(r.nameInsideCard, 'name stays inside the card');
      assert.ok(r.gradeVisible && r.metaVisible && r.addNoteVisible, 'grade/meta/+Add a note stay visible without extra scrolling');

      await renderLogDoneWith(page, longWord, '');
      var r2 = await page.evaluate(function(){
        return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
      });
      assert.ok(r2.scrollW <= r2.innerW + 1, 'single 60-char word with no spaces still causes no horizontal overflow');
    });
  }
  console.log('real-flow-logged-climb-name: long names wrap/clamp with no overflow at 390x667, 390x844, 360x740 [ok]');
}

// --- Test 5: the name is escaped as text, never parsed as HTML ---
async function test_nameEscaped(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, 'Name <b>x</b> Test', '');
    var r = await page.evaluate(function(){
      var el = document.getElementById('log-done-name');
      return { text: el.textContent, hasBold: !!el.querySelector('b'), innerHTML: el.innerHTML };
    });
    assert.strictEqual(r.text, 'Name <b>x</b> Test');
    assert.strictEqual(r.hasBold, false, 'no <b> element was created — the tag is literal text');
    assert.ok(r.innerHTML.indexOf('&lt;b&gt;') !== -1 || r.innerHTML.indexOf('<b>x</b>') === -1 || !r.hasBold);
  });
  console.log('real-flow-logged-climb-name: a name containing markup renders as literal text [ok]');
}

// --- Test 6: existing controls on screen-log-done still work ---
async function test_existingControlsStillWork(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, 'Still Works Route', '');
    await tap(page, '#log-done-add-note');
    var panelOpen = await page.evaluate(function(){
      var panel = document.getElementById('log-reflection-panel');
      return panel && panel.style.display === 'block';
    });
    assert.ok(panelOpen, '+ Add a note still opens the reflection panel');

    await page.evaluate(function(){
      logState.sessId = 'sess-still-works';
    });
    var notesOk = await page.evaluate(function(){
      try{ openLoggedClimbNotes(); return true; }catch(e){ return false; }
    });
    assert.ok(notesOk, 'Your notes for this climb still runs with no error');

    await tap(page, '.log-flow-done-actions :has-text("Log another climb")');
    await continueNewLogIfPicker(page);
  });
  console.log('real-flow-logged-climb-name: + Add a note and Log another climb still work [ok]');
}

// --- Test 7: the celebrate screen also gets the name ---
async function test_celebrateScreenName(browser, port){
  await withPage(browser, port, {
    stub: async function(route, info){
      if(info.method === 'GET' && info.url.indexOf('/rest/v1/sessions') !== -1){
        await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
        return true;
      }
      return false;
    }
  }, async function(page){
    await boot(page);
    await page.evaluate(function(){
      logState.routeName = 'Celebrate Route';
      logState.grade = '5.9';
      logState.terrain = 'Vertical';
      logState.result = 'sent';
      showScreen('screen-celebrate');
    });
    await page.evaluate(function(){ return renderCelebrate(); });
    var r = await page.evaluate(function(){
      var el = document.getElementById('cel-name');
      return { text: el.textContent, hidden: el.hidden };
    });
    assert.strictEqual(r.hidden, false);
    assert.strictEqual(r.text, 'Celebrate Route');
  });
  console.log('real-flow-logged-climb-name: celebrate screen also shows the climb name [ok]');
}

async function runAll(browser, label){
  var started = await startStaticServer();
  try{
    await test_namedClimbTapThrough(browser, started.port);
    await test_unnamedWithArea(browser, started.port);
    await test_unnamedNoArea(browser, started.port);
    await test_autoPlaceholderTreatedAsUnnamed(browser, started.port);
    await test_longNameNoOverflow(browser, started.port);
    await test_nameEscaped(browser, started.port);
    await test_existingControlsStillWork(browser, started.port);
    await test_celebrateScreenName(browser, started.port);
  } finally {
    await new Promise(function(resolve){ started.server.close(resolve); });
  }
  console.log('real-flow-logged-climb-name (' + label + '): all checks passed');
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
