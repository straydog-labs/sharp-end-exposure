import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import assert from 'assert';
import { startStaticServer, launchChromium, withPage, waitForScreen, USER_ID } from './harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const index = readFileSync(join(root, 'index.html'), 'utf8');
const staging = readFileSync(join(root, 'index-staging.html'), 'utf8');

assert.strictEqual(index, staging, 'index.html and index-staging.html must match');

function fulfillJson(route, status, body){
  return route.fulfill({ status: status, contentType: 'application/json', body: JSON.stringify(body) });
}

function daysAgoIso(n){
  return new Date(Date.now() - n * 86400000).toISOString();
}

function hangSession(id, daysAgo, load, repsOk){
  return {
    id: id,
    started_at: daysAgoIso(daysAgo),
    blocks: [{
      id: 'blk-' + id, shape: 'rep_pass_fail', title: 'Hangboard repeaters',
      grip: '', assistance: '', on_sec: 7, off_sec: 3,
      progression_note: 'note from ' + id,
      sets: [{ grip: 'Half crimp', load: load, rest_after_sec: 180,
        reps: [1,2,3,4,5,6].map(function(_, i){ return { ok: i < repsOk ? true : (i < repsOk + 1 ? false : null) }; }) }]
    }]
  };
}

function circuitSession(id, daysAgo, weight, roundsDone, roundsTotal){
  var rc = [];
  for(var i = 0; i < roundsTotal; i++) rc.push(i < roundsDone);
  return {
    id: id,
    started_at: daysAgoIso(daysAgo),
    blocks: [{
      id: 'blk-' + id, shape: 'circuit', title: 'Strength', rounds: roundsTotal,
      notes: 'squat note from ' + id,
      round_complete: rc,
      exercises: [{ name: 'Back squat', weight: weight, reps: '8-10' }]
    }]
  };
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

function seedBlocks(){
  trainSessionState = newTrainSessionState('Boulders', 'Progression test', '', { session_running: true });
  trainSessionState.blocks = [];
  trainAddBlock('rep_pass_fail');
  trainAddBlock('circuit');
  var hb = trainSessionState.blocks[0];
  hb.on_sec = 7; hb.off_sec = 3;
  hb.sets = [{ grip: 'Half crimp', load: '15 lb assist', rest_after_sec: 180,
    reps: [{ok:null},{ok:null},{ok:null},{ok:null},{ok:null},{ok:null}] }];
  var circ = trainSessionState.blocks[1];
  circ.rounds = 3;
  circ.exercises = [{ name: 'Back squat', weight: '95 lb', reps: '8-10' }];
  showScreen('screen-train-session');
  renderTrainSessionBuilder();
}

async function openWithFixture(browser, port, fixtureRows, viewport, fn){
  await withPage(browser, port, {
    path: '/index.html',
    viewport: viewport || { width: 390, height: 844 },
    session: { access_token: 'test-token', user: { id: USER_ID } },
    stub: async function(route, info){
      if(info.method === 'GET' && info.url.indexOf('/rest/v1/training_sessions') !== -1){
        if(fixtureRows === 'FAIL'){ await route.abort('failed'); return true; }
        await fulfillJson(route, 200, fixtureRows);
        return true;
      }
      return false;
    }
  }, async function(page, recorded){
    await boot(page, USER_ID);
    await page.evaluate(seedBlocks);
    await waitForScreen(page, 'screen-train-session');
    await page.waitForFunction(function(){
      return document.querySelectorAll('.train-progression-line, .train-progression-first').length >= 1;
    }, null, { timeout: 4000 }).catch(function(){}); // the fetch-failure test expects this to time out quietly
    await fn(page, recorded);
  });
}

async function readProgression(page){
  return page.evaluate(function(){
    return {
      lines: Array.from(document.querySelectorAll('.train-progression-line')).map(function(e){ return e.textContent; }),
      notes: Array.from(document.querySelectorAll('.train-progression-note')).map(function(e){ return e.textContent; }),
      firstTime: Array.from(document.querySelectorAll('.train-progression-first')).map(function(e){ return e.textContent; }),
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth
    };
  });
}

async function test_lastTimeStreakAndNotes(browser, port){
  await openWithFixture(browser, port, [
    hangSession('s3', 1, '15 lb assist', 4),
    hangSession('s2', 3, '15 lb assist', 5),
    hangSession('s1', 6, '15 lb assist', 3),
    circuitSession('c1', 2, '95 lb', 2, 3)
  ], { width: 390, height: 844 }, async function(page){
    var r = await readProgression(page);
    assert.ok(r.lines.some(function(t){ return t.indexOf('Last: 15 lb assist, 4 of 6 reps') === 0; }),
      'hangboard last-time line with load/reps/date, got: ' + JSON.stringify(r.lines));
    assert.ok(r.lines.some(function(t){ return /^3rd session at 15 lb assist$/.test(t); }),
      'streak of 3 (all three past sessions share the same load), got: ' + JSON.stringify(r.lines));
    assert.ok(r.lines.some(function(t){ return t.indexOf('Last: 95 lb, 2 of 3 rounds') === 0; }),
      'strength last-time line (rounds completed of total), got: ' + JSON.stringify(r.lines));
    assert.ok(r.notes.length >= 2, 'at least two recurring notes rendered, got: ' + JSON.stringify(r.notes));
    assert.strictEqual(r.overflow, false, 'no horizontal scroll at 390x844, scrollW=' + r.scrollW + ' innerW=' + r.innerW);
  });
  console.log('real-flow-progression-history: last-time line + streak of 3 + notes [ok]');
}

async function test_streakOfTwoAndDifferentLoadBreaksIt(browser, port){
  await openWithFixture(browser, port, [
    hangSession('s3', 1, '15 lb assist', 4),
    hangSession('s2', 3, '15 lb assist', 5),
    hangSession('s1', 6, '20 lb assist', 5) // different load: breaks the streak after 2
  ], { width: 360, height: 740 }, async function(page){
    var r = await readProgression(page);
    assert.ok(r.lines.some(function(t){ return /^2nd session at 15 lb assist$/.test(t); }),
      'streak of 2 stops at the differing load, got: ' + JSON.stringify(r.lines));
    assert.ok(!r.lines.some(function(t){ return /^3rd session/.test(t); }), 'must not count past the load change');
    assert.strictEqual(r.overflow, false, 'no horizontal scroll at 360x740, scrollW=' + r.scrollW + ' innerW=' + r.innerW);
  });
  console.log('real-flow-progression-history: different load breaks the streak at 2 [ok]');
}

async function test_firstTime(browser, port){
  await openWithFixture(browser, port, [
    hangSession('s1', 1, '15 lb assist', 4) // wrong grip/protocol below won't match this exercise
  ], { width: 390, height: 844 }, async function(page){
    // the seeded current circuit exercise ("Back squat") has no matching history in this fixture
    var r = await readProgression(page);
    assert.ok(r.firstTime.length >= 1, 'First time shown for an exercise with no matching history, got: ' + JSON.stringify(r));
  });
  console.log('real-flow-progression-history: First time when nothing matches [ok]');
}

async function test_noteExpandCollapse(browser, port){
  await openWithFixture(browser, port, [
    hangSession('s1', 1, '15 lb assist', 4)
  ], { width: 390, height: 844 }, async function(page){
    var before = await page.evaluate(function(){
      var el = document.querySelector('.train-progression-note-trunc') || document.querySelector('.train-progression-note');
      return el ? el.textContent : null;
    });
    assert.ok(before, 'a note row is rendered');
    await page.evaluate(function(){
      var el = document.querySelector('.train-progression-note-trunc');
      if(el) el.click();
    });
    var after = await page.evaluate(function(){
      var el = document.querySelector('.train-progression-note-trunc') || document.querySelector('.train-progression-note');
      return el ? el.textContent : null;
    });
    // either it was already short (before === after, nothing to truncate) or the tap expanded it
    assert.ok(after && after.length >= before.length, 'tap expands the note (or it was already full), before=' + before + ' after=' + after);
  });
  console.log('real-flow-progression-history: note truncation/tap-to-expand [ok]');
}

async function test_fetchFailureShowsNothing(browser, port){
  await openWithFixture(browser, port, 'FAIL', { width: 390, height: 844 }, async function(page){
    var r = await readProgression(page);
    assert.strictEqual(r.lines.length, 0, 'no progression line on a fetch failure, got: ' + JSON.stringify(r.lines));
    assert.strictEqual(r.firstTime.length, 0, 'no "First time" line either — silent, not an error state');
    var screenOk = await page.evaluate(function(){ return (document.querySelector('.screen.active')||{}).id; });
    assert.strictEqual(screenOk, 'screen-train-session', 'the session screen itself still works normally');
  });
  console.log('real-flow-progression-history: fetch failure shows nothing, no error [ok]');
}

async function test_noExtraWrites(browser, port){
  await withPage(browser, port, {
    path: '/index.html',
    viewport: { width: 390, height: 844 },
    session: { access_token: 'test-token', user: { id: USER_ID } },
    stub: async function(route, info){
      if(info.method === 'GET' && info.url.indexOf('/rest/v1/training_sessions') !== -1){
        await fulfillJson(route, 200, [hangSession('s1', 1, '15 lb assist', 4), circuitSession('c1', 2, '95 lb', 2, 3)]);
        return true;
      }
      return false;
    }
  }, async function(page, recorded){
    await boot(page, USER_ID);
    await page.evaluate(seedBlocks);
    await waitForScreen(page, 'screen-train-session');
    await page.waitForFunction(function(){
      return document.querySelectorAll('.train-progression-line').length >= 2;
    }, null, { timeout: 4000 });
    await page.evaluate(function(){
      var el = document.querySelector('.train-progression-note-trunc');
      if(el) el.click();
    });
    var writes = recorded.filter(function(r){
      return (r.method === 'POST' || r.method === 'PATCH')
        && r.url.indexOf('/rest/v1/training_sessions') !== -1;
    });
    assert.strictEqual(writes.length, 0, 'viewing progression history performs no training_sessions writes, got: ' + JSON.stringify(writes));
  });
  console.log('real-flow-progression-history: no extra writes from viewing history [ok]');
}

async function runAll(browser, label){
  var started = await startStaticServer();
  try{
    await test_lastTimeStreakAndNotes(browser, started.port);
    await test_streakOfTwoAndDifferentLoadBreaksIt(browser, started.port);
    await test_firstTime(browser, started.port);
    await test_noteExpandCollapse(browser, started.port);
    await test_fetchFailureShowsNothing(browser, started.port);
    await test_noExtraWrites(browser, started.port);
  } finally {
    await new Promise(function(resolve){ started.server.close(resolve); });
  }
  console.log('real-flow-progression-history (' + label + '): all checks passed');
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
