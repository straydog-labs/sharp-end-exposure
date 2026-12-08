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

function readNameSlot(prefix){
  return function(page){
    return page.evaluate(function(p){
      var text = document.getElementById(p + '-name-text');
      var add = document.getElementById(p + '-name-add');
      var inputWrap = document.getElementById(p + '-name-input-wrap');
      var gym = document.getElementById(p + '-name-gym');
      var error = document.getElementById(p + '-name-error');
      return {
        textHidden: !!(text && text.hidden),
        text: text ? text.textContent : null,
        addHidden: !!(add && add.hidden),
        inputWrapHidden: !!(inputWrap && inputWrap.hidden),
        gymHidden: !!(gym && gym.hidden),
        gym: gym ? gym.textContent : null,
        errorHidden: !!(error && error.hidden),
        error: error ? error.textContent : null
      };
    }, prefix);
  };
}
var readLogDoneSlot = readNameSlot('log-done');

async function renderLogDoneWith(page, routeName, gymName, sessId){
  await page.evaluate(function(args){
    logState.routeName = args.routeName;
    logState.grade = '5.10d';
    logState.terrain = 'Overhang';
    logState.result = 'took';
    logState.sessId = args.sessId || 'sess-name-test';
    logDetailsState.gymName = args.gymName;
    populateLogDoneScreen(true);
    showScreen('screen-log-done');
  }, { routeName: routeName, gymName: gymName, sessId: sessId });
  await waitForScreen(page, 'screen-log-done');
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

    await tap(page, '.log-flow-prompt-actions :has-text("Done for now")');
    await waitForScreen(page, 'screen-log-done');
    var slot = await readLogDoneSlot(page);
    assert.strictEqual(slot.textHidden, false);
    assert.strictEqual(slot.text, 'Ticks Are For Kids', 'name on screen matches the saved value');
    assert.strictEqual(slot.addHidden, true, 'no add-name link for a named climb');

    var gradeText = await page.evaluate(function(){ return document.getElementById('log-done-grade').textContent; });
    assert.strictEqual(gradeText, GRADE);
  });
  console.log('real-flow-logged-climb-name: named climb shown, no add link [ok]');
}

// --- Test 2: unnamed climb shows the add-name link; adding a name PATCHes
// sessions.route_name and shows it in place ---
async function test_addNameFlow(browser, port){
  await withPage(browser, port, {}, async function(page, recorded){
    await boot(page);
    await renderLogDoneWith(page, null, '', 'sess-add-name-1');
    var before = await readLogDoneSlot(page);
    assert.strictEqual(before.addHidden, false, 'add-name link shown for an unnamed climb');
    assert.strictEqual(before.textHidden, true);

    await tap(page, '#log-done-name-add');
    var opened = await readLogDoneSlot(page);
    assert.strictEqual(opened.inputWrapHidden, false, 'tapping + Add climb name opens the inline input');
    assert.strictEqual(opened.addHidden, true);

    await page.fill('#log-done-name-input', 'New Named Route');
    await tap(page, '#log-done-name-input-wrap .logged-name-save');
    await page.waitForFunction(function(){
      var t = document.getElementById('log-done-name-text');
      return t && !t.hidden && t.textContent === 'New Named Route';
    }, null, { timeout: 4000 });

    var patches = postsTo(recorded, 'sessions', 'PATCH');
    assert.ok(patches.length, 'Save PATCHed /rest/v1/sessions');
    var body = firstBody(patches);
    assert.strictEqual(body.route_name, 'New Named Route');

    var after = await readLogDoneSlot(page);
    assert.strictEqual(after.text, 'New Named Route', 'name shows in place after save');
    assert.strictEqual(after.addHidden, true);
    assert.strictEqual(after.inputWrapHidden, true);
  });
  console.log('real-flow-logged-climb-name: unnamed climb add-name link PATCHes route_name and shows in place [ok]');
}

// --- Test 3: a failed PATCH keeps the typed text and shows an in-page error ---
async function test_addNamePatchFailure(browser, port){
  await withPage(browser, port, {
    stub: async function(route, info){
      if(info.method === 'PATCH' && info.url.indexOf('/rest/v1/sessions') !== -1){
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"server error"}' });
        return true;
      }
      return false;
    }
  }, async function(page){
    await boot(page);
    await renderLogDoneWith(page, null, '', 'sess-add-name-fail');
    await tap(page, '#log-done-name-add');
    await page.fill('#log-done-name-input', 'Will Not Save');
    await tap(page, '#log-done-name-input-wrap .logged-name-save');
    await page.waitForFunction(function(){
      var err = document.getElementById('log-done-name-error');
      return !!(err && !err.hidden && err.textContent);
    }, null, { timeout: 4000 });
    var r = await readLogDoneSlot(page);
    assert.strictEqual(r.inputWrapHidden, false, 'input stays open on a failed save');
    assert.strictEqual(r.errorHidden, false, 'in-page error is shown');
    var inputVal = await page.evaluate(function(){ return document.getElementById('log-done-name-input').value; });
    assert.strictEqual(inputVal, 'Will Not Save', 'the typed text stays in the box');
  });
  console.log('real-flow-logged-climb-name: failed PATCH keeps the text and shows an in-page error [ok]');
}

async function test_autoPlaceholderTreatedAsUnnamed(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, 'Climb 7', '');
    var r = await readLogDoneSlot(page);
    assert.strictEqual(r.textHidden, true, '"Climb N" auto-placeholder is treated as unnamed');
    assert.strictEqual(r.addHidden, false, 'add-name link shown for the auto placeholder');
  });
  console.log('real-flow-logged-climb-name: auto "Climb N" placeholder treated as unnamed [ok]');
}

async function test_unnamedWithGymSubline(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, null, 'Movement Gym');
    var r = await readLogDoneSlot(page);
    assert.strictEqual(r.textHidden, true, 'no name title when unnamed, even with a gym on file');
    assert.strictEqual(r.addHidden, false, 'add-name link still shown');
    assert.strictEqual(r.gymHidden, false, 'gym name shown as a subline');
    assert.strictEqual(r.gym, 'Movement Gym');
  });
  console.log('real-flow-logged-climb-name: unnamed + gym name shows gym as a subline, add link still shown [ok]');
}

async function test_namedWithGymSubline(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, 'Real Name Here', 'Movement Gym');
    var r = await readLogDoneSlot(page);
    assert.strictEqual(r.textHidden, false);
    assert.strictEqual(r.text, 'Real Name Here', 'the gym name never replaces a real name');
    assert.strictEqual(r.gymHidden, false, 'gym still shown as a subline alongside the real name');
    assert.strictEqual(r.gym, 'Movement Gym');
  });
  console.log('real-flow-logged-climb-name: named climb + gym shows both, gym never becomes the title [ok]');
}

async function test_unnamedNoGym(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, '', '');
    var r = await readLogDoneSlot(page);
    assert.strictEqual(r.textHidden, true);
    assert.strictEqual(r.addHidden, false, 'add-name link shown with nothing else present');
    assert.strictEqual(r.gymHidden, true, 'no gym subline when there is no gym name');
  });
  console.log('real-flow-logged-climb-name: unnamed + no gym still shows the add-name link [ok]');
}

// --- Catalog pick whose row has no name: add link, not blank ---
async function test_catalogPickNoName(browser, port){
  await withPage(browser, port, {}, async function(page){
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
    // By this point every async step the wizard kicks off on its own
    // (which-climb resolution, gym-catalog load) has settled, so a direct
    // pickGymClimbByIndex() call here reproduces a real catalog tap without
    // racing those async transitions (the catalog screen itself only shows
    // when the stubbed environment has catalog rows to list).
    await page.evaluate(function(){
      _gymCatalogRows = [{ id: 'gym-climb-no-name', terrain_type: 'Overhang' }];
      pickGymClimbByIndex(0);
    });
    await waitForScreen(page, 'screen-log-terrain');
    var routeNameAfterPick = await page.evaluate(function(){ return logState.routeName; });
    assert.ok(!routeNameAfterPick, 'an unnamed catalog row leaves routeName unset');
    await page.evaluate(function(){
      logState.grade = '5.10d';
      logState.sessId = 'sess-catalog-no-name';
      populateLogDoneScreen(true);
      showScreen('screen-log-done');
    });
    await waitForScreen(page, 'screen-log-done');
    var r = await readLogDoneSlot(page);
    assert.strictEqual(r.textHidden, true);
    assert.strictEqual(r.addHidden, false, 'add-name link shown, not a blank row');
  });
  console.log('real-flow-logged-climb-name: catalog pick with an unnamed row shows the add link [ok]');
}

// --- Long names, no overflow, other card content stays visible ---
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
        var name = document.getElementById('log-done-name-text');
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

// --- The name is escaped as text, never parsed as HTML ---
async function test_nameEscaped(browser, port){
  await withPage(browser, port, {}, async function(page){
    await boot(page);
    await renderLogDoneWith(page, 'Name <b>x</b> Test', '');
    var r = await page.evaluate(function(){
      var el = document.getElementById('log-done-name-text');
      return { text: el.textContent, hasBold: !!el.querySelector('b') };
    });
    assert.strictEqual(r.text, 'Name <b>x</b> Test');
    assert.strictEqual(r.hasBold, false, 'no <b> element was created — the tag is literal text');
  });
  console.log('real-flow-logged-climb-name: a name containing markup renders as literal text [ok]');
}

// --- Existing controls on screen-log-done still work ---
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

    var notesOk = await page.evaluate(function(){
      try{ openLoggedClimbNotes(); return true; }catch(e){ return false; }
    });
    assert.ok(notesOk, 'Your notes for this climb still runs with no error');

    await tap(page, '.log-flow-done-actions :has-text("Log another climb")');
    await continueNewLogIfPicker(page);
  });
  console.log('real-flow-logged-climb-name: + Add a note and Log another climb still work [ok]');
}

// --- The celebrate screen: name, gym subline, add-name link, and edit-climb
// repaint all behave the same as on screen-log-done ---
async function test_celebrateScreenName(browser, port){
  await withPage(browser, port, {
    stub: async function(route, info){
      if(info.method === 'GET' && info.url.indexOf('/rest/v1/sessions') !== -1){
        await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
        return true;
      }
      return false;
    }
  }, async function(page, recorded){
    await boot(page);
    await page.evaluate(function(){
      logState.routeName = 'Celebrate Route';
      logState.grade = '5.9';
      logState.terrain = 'Vertical';
      logState.result = 'sent';
      logState.sessId = 'sess-celebrate-1';
      showScreen('screen-celebrate');
    });
    await page.evaluate(function(){ return renderCelebrate(); });
    var r = await page.evaluate(function(){
      var el = document.getElementById('cel-name-text');
      var add = document.getElementById('cel-name-add');
      return { text: el.textContent, hidden: el.hidden, addHidden: add.hidden };
    });
    assert.strictEqual(r.hidden, false);
    assert.strictEqual(r.text, 'Celebrate Route');
    assert.strictEqual(r.addHidden, true);

    // Unnamed on celebrate: add link + inline save also work there.
    await page.evaluate(function(){ logState.routeName = null; return renderCelebrate(); });
    await tap(page, '#cel-name-add');
    await page.fill('#cel-name-input', 'Celebrate Added Name');
    await tap(page, '#cel-name-input-wrap .logged-name-save');
    await page.waitForFunction(function(){
      var t = document.getElementById('cel-name-text');
      return t && !t.hidden && t.textContent === 'Celebrate Added Name';
    }, null, { timeout: 4000 });
    var patches = postsTo(recorded, 'sessions', 'PATCH');
    assert.ok(patches.length, 'celebrate add-name also PATCHes sessions');
    assert.strictEqual(firstBody(patches).route_name, 'Celebrate Added Name');
  });
  console.log('real-flow-logged-climb-name: celebrate screen shows the name and supports add-name too [ok]');
}

async function runAll(browser, label){
  var started = await startStaticServer();
  try{
    await test_namedClimbTapThrough(browser, started.port);
    await test_addNameFlow(browser, started.port);
    await test_addNamePatchFailure(browser, started.port);
    await test_autoPlaceholderTreatedAsUnnamed(browser, started.port);
    await test_unnamedWithGymSubline(browser, started.port);
    await test_namedWithGymSubline(browser, started.port);
    await test_unnamedNoGym(browser, started.port);
    await test_catalogPickNoName(browser, started.port);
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
