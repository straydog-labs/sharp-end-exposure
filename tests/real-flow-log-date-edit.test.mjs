import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import assert from 'assert';
import {
  startStaticServer, launchChromium, withPage, tap, readyDial, waitForScreen,
  continueNewLogIfPicker, postsTo, firstBody, sessionRow, USER_ID, ROUTE, CLIMB_ID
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

// Fixed, frozen "now" for every test in this file: Wed 2026-12-16 noon, in
// America/Chicago. The calendar week it sits in (Mon 2026-12-14 .. Sun
// 2026-12-20) gives every test a stable, non-future Monday/Wednesday/Sunday
// to build fixtures from, regardless of which real day CI runs on.
const TZ_CONTEXT = { timezoneId: 'America/Chicago' };
// page.clock.setFixedTime() parses a plain (no-offset) string in the test
// runner's own timezone, not the browser context's emulated one — so every
// fixed instant here is given as an explicit UTC instant. Chicago is UTC-6
// (CST, no DST) in December: 2026-12-16T12:00:00 America/Chicago is
// 2026-12-16T18:00:00Z.
const FIXED_NOW = '2026-12-16T18:00:00Z';
const TODAY_KEY = '2026-12-16';
const MONDAY_KEY = '2026-12-14';     // this week's Monday (band start)
const WEDNESDAY_KEY = '2026-12-16';  // == TODAY_KEY
const PRIOR_SUNDAY_KEY = '2026-12-13'; // last week's Sunday (prior band)

async function boot(page){
  await page.clock.setFixedTime(FIXED_NOW);
  await page.waitForFunction(function(){
    return typeof window.startLogFlow === 'function' && typeof window.editClimbFromLog === 'function';
  }, null, { timeout: 30000 });
  await page.evaluate(function(userId){
    window._authUser = { id: userId };
    window._authToken = 'test-token';
    window.loadClimbLog = function(){ return Promise.resolve(); };
  }, USER_ID);
}

async function tapThroughToLogName(page){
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
}

function dotTag(page, day){
  return page.evaluate(function(d){
    var el = document.querySelector('#home-week-dots [data-day="' + d + '"]');
    return el ? el.tagName : null;
  }, day);
}

// --- Test 1: backdated new log lands on the chosen day and fills that day's dot ---
async function test_backdatedLogAppearsOnThatDay(browser, port){
  await withPage(browser, port, { context: TZ_CONTEXT }, async function(page, recorded){
    await boot(page);
    // Simulate Home already loaded earlier this visit, so the live-repaint
    // path inside sbInsertSession/noteHomeSessionRow actually fires on save
    // (mirrors test_editSheetMovesDotInWeekCard's setup for the edit path).
    await page.evaluate(function(){
      _homeLoadedClimbs = [];
      _homeLoadedTrains = [];
      _homeLoadedPsyche = [];
      _homeLoadedDrills = [];
      window._homeRecentSessions = [];
      _homeDataReady = true;
      _homeLoadsFinished = true;
      _homeSettledViaTimeout = false;
      paintHomeWeekFromCaches();
    });
    await tapThroughToLogName(page);
    var defaultVal = await page.evaluate(function(){ return document.getElementById('log-date-input').value; });
    assert.strictEqual(defaultVal, TODAY_KEY, 'Date row must default to today');

    await page.fill('#log-date-input', MONDAY_KEY);
    await page.evaluate(function(v){ onLogDateInput(v); }, MONDAY_KEY);
    await page.fill('#log-rname-input', ROUTE);
    await tap(page, '#log-name-save');
    await page.waitForTimeout(500);

    var posts = postsTo(recorded, 'sessions', 'POST');
    assert.ok(posts.length, 'backdated log did not POST /rest/v1/sessions');
    var body = firstBody(posts);
    assert.ok(body.created_at, 'a date changed away from today must send a created_at override');
    var sentDay = await page.evaluate(function(iso){ return athleteLocalDayKeyFromIso(iso); }, body.created_at);
    assert.strictEqual(sentDay, MONDAY_KEY, 'created_at local day must match the chosen date');

    var tag = await dotTag(page, MONDAY_KEY);
    assert.strictEqual(tag, 'BUTTON', 'the chosen (backdated) day must show as a filled dot in the Week card, live, with no reload');
    console.log('ok - backdated log POSTs created_at on the chosen day and fills that day in the Week card');
  });
}

// --- Test 2: default date is today; an unchanged save omits created_at entirely ---
async function test_defaultTodaySendsNoOverride(browser, port){
  await withPage(browser, port, { context: TZ_CONTEXT }, async function(page, recorded){
    await boot(page);
    await tapThroughToLogName(page);
    var maxAttr = await page.evaluate(function(){ return document.getElementById('log-date-input').max; });
    var val = await page.evaluate(function(){ return document.getElementById('log-date-input').value; });
    assert.strictEqual(maxAttr, TODAY_KEY, 'Date row max must be today — no future dates selectable');
    assert.strictEqual(val, TODAY_KEY, 'Date row defaults to today');

    await page.fill('#log-rname-input', ROUTE);
    await tap(page, '#log-name-save');
    await page.waitForTimeout(500);

    var posts = postsTo(recorded, 'sessions', 'POST');
    assert.ok(posts.length, 'log did not POST /rest/v1/sessions');
    var body = firstBody(posts);
    assert.ok(!Object.prototype.hasOwnProperty.call(body, 'created_at'), 'unchanged date must omit created_at entirely (additive PATCH rule)');
    console.log('ok - default date is today, max=today, and an unchanged save sends no created_at override');
  });
}

// --- Test 3: resolver clamps a future selection to now (never blocks save) ---
async function test_futureDateClampedToNow(browser, port){
  await withPage(browser, port, { context: TZ_CONTEXT }, async function(page){
    await boot(page);
    var result = await page.evaluate(function(today){
      var future = new Date(2026, 11, 20); // 2026-12-20, 4 days after frozen "now"
      var futureKey = athleteLocalDayKeyFromDate(future);
      var iso = resolveLoggedClimbDateOverride(futureKey, today, null);
      var now = new Date();
      return { futureKey: futureKey, iso: iso, isFuture: iso ? (new Date(iso).getTime() > now.getTime()) : null };
    }, TODAY_KEY);
    assert.notStrictEqual(result.futureKey, TODAY_KEY, 'sanity: the probed value really is a different (future) day');
    assert.ok(result.iso, 'a future-dated selection still resolves to a override (never blocks save)');
    assert.strictEqual(result.isFuture, false, 'resolved created_at must never be later than now');
    console.log('ok - a future date selection clamps to now rather than blocking save or landing in the future');
  });
}

// --- Test 4: edit sheet prefills from created_at, PATCHes a week-crossing date change, keeps time of day ---
async function test_editSheetCrossesWeekKeepsTimeOfDay(browser, port){
  await withPage(browser, port, { context: TZ_CONTEXT }, async function(page, recorded){
    await boot(page);
    var originalIso = await page.evaluate(function(){
      var d = new Date(2026, 11, 13, 19, 45, 0, 0); // last Sunday, 7:45pm local
      return d.toISOString();
    });
    var session = sessionRow({ id: 'sess-edit-date-1', climb_id: CLIMB_ID, created_at: originalIso });
    await page.evaluate(function(args){
      window._cachedClimbs = [args.session];
      editClimbFromLog(args.session.id, 'climb-table');
    }, { session: session });
    await page.waitForTimeout(80);

    var prefill = await page.evaluate(function(){ return document.getElementById('edit-date-input').value; });
    assert.strictEqual(prefill, PRIOR_SUNDAY_KEY, 'edit sheet Date row prefills from the session created_at');

    await page.fill('#edit-date-input', MONDAY_KEY);
    await page.evaluate(function(v){ onEditDateInput(v); }, MONDAY_KEY);
    await tap(page, '#edit-save-changes-btn');
    await page.waitForTimeout(500);

    var patches = postsTo(recorded, 'sessions', 'PATCH');
    assert.ok(patches.length, 'edit did not PATCH /rest/v1/sessions');
    var body = firstBody(patches);
    assert.ok(body.created_at, 'a date-changing edit must PATCH created_at');
    var sentDay = await page.evaluate(function(iso){ return athleteLocalDayKeyFromIso(iso); }, body.created_at);
    assert.strictEqual(sentDay, MONDAY_KEY, 'PATCHed created_at must land on the newly chosen day');
    var sentTime = await page.evaluate(function(iso){ var d = new Date(iso); return { h: d.getHours(), m: d.getMinutes() }; }, body.created_at);
    assert.strictEqual(sentTime.h, 19, 'original local hour of day must be preserved on edit');
    assert.strictEqual(sentTime.m, 45, 'original local minute of day must be preserved on edit');
    console.log('ok - edit sheet prefill + a Sunday-to-Monday date change PATCHes created_at and keeps the original time of day');
  });
}

// --- Test 5: moving a climb across the week boundary changes weekly counts correctly ---
async function test_weekBoundaryChangesCounts(browser, port){
  await withPage(browser, port, { context: TZ_CONTEXT }, async function(page, recorded){
    await boot(page);
    var originalIso = await page.evaluate(function(){
      return new Date(2026, 11, 13, 10, 0, 0, 0).toISOString(); // last Sunday
    });
    var session = sessionRow({ id: 'sess-week-boundary-1', climb_id: CLIMB_ID, created_at: originalIso });
    await page.evaluate(function(args){
      window._cachedClimbs = [args.session];
      editClimbFromLog(args.session.id, 'climb-table');
    }, { session: session });
    await page.waitForTimeout(80);

    var before = await page.evaluate(function(args){
      var priorWeek = athleteWeekBounds(new Date(2026, 11, 13));
      var thisWeek = athleteWeekBounds(new Date());
      return {
        prior: countHomeWeekSessions([args.session], [], [], [], priorWeek.start),
        current: countHomeWeekSessions([args.session], [], [], [], thisWeek.start)
      };
    }, { session: session });
    assert.strictEqual(before.prior, 1, 'before the edit, the Sunday session counts toward last week');
    assert.strictEqual(before.current, 0, 'before the edit, the Sunday session does not count toward this week');

    await page.fill('#edit-date-input', MONDAY_KEY);
    await page.evaluate(function(v){ onEditDateInput(v); }, MONDAY_KEY);
    await tap(page, '#edit-save-changes-btn');
    await page.waitForTimeout(500);

    var patches = postsTo(recorded, 'sessions', 'PATCH');
    assert.ok(patches.length, 'edit did not PATCH /rest/v1/sessions');
    var movedSession = Object.assign({}, session, firstBody(patches));
    var after = await page.evaluate(function(args){
      var priorWeek = athleteWeekBounds(new Date(2026, 11, 13));
      var thisWeek = athleteWeekBounds(new Date());
      return {
        prior: countHomeWeekSessions([args.moved], [], [], [], priorWeek.start),
        current: countHomeWeekSessions([args.moved], [], [], [], thisWeek.start)
      };
    }, { moved: movedSession });
    assert.strictEqual(after.prior, 0, 'after the edit, the session no longer counts toward last week');
    assert.strictEqual(after.current, 1, 'after the edit, the session now counts toward this week');
    console.log('ok - moving a climb from Sunday to Monday moves it out of last week\'s count and into this week\'s');
  });
}

// --- Test 6: edit-sheet date change live-repaints the Week card (no reload) ---
async function test_editSheetMovesDotInWeekCard(browser, port){
  await withPage(browser, port, { context: TZ_CONTEXT }, async function(page, recorded){
    await boot(page);
    var originalIso = await page.evaluate(function(){
      return new Date(2026, 11, 14, 9, 0, 0, 0).toISOString(); // this week's Monday, 9am
    });
    var session = sessionRow({ id: 'sess-week-move-1', climb_id: CLIMB_ID, created_at: originalIso });
    await page.evaluate(function(args){
      // Simulate Home already having been loaded earlier this visit.
      window._cachedClimbs = [args.session];
      window._homeRecentSessions = [args.session];
      _homeLoadedClimbs = [args.session];
      _homeLoadedTrains = [];
      _homeLoadedPsyche = [];
      _homeLoadedDrills = [];
      _homeDataReady = true;
      _homeLoadsFinished = true;
      _homeSettledViaTimeout = false;
      paintHomeWeekFromCaches();
      editClimbFromLog(args.session.id, 'home-recent');
    }, { session: session });
    await page.waitForTimeout(80);

    assert.strictEqual(await dotTag(page, MONDAY_KEY), 'BUTTON', 'before: Monday starts filled');

    await page.fill('#edit-date-input', WEDNESDAY_KEY);
    await page.evaluate(function(v){ onEditDateInput(v); }, WEDNESDAY_KEY);
    await tap(page, '#edit-save-changes-btn');
    await page.waitForTimeout(500);

    var patches = postsTo(recorded, 'sessions', 'PATCH');
    assert.ok(patches.length && firstBody(patches).created_at, 'edit PATCH must carry the new created_at');
    assert.strictEqual(await dotTag(page, WEDNESDAY_KEY), 'BUTTON', 'after: the climb shows filled under the new day with no reload');
    console.log('ok - an edit-sheet date change live-repaints the Week card onto the new day without a reload');
  });
}

// --- Test 7: 11:30pm America/Chicago stays on the chosen local day, not the next UTC day ---
async function test_chicagoLateNightStaysLocalDay(browser, port){
  await withPage(browser, port, { context: TZ_CONTEXT }, async function(page){
    await page.clock.setFixedTime('2026-12-17T05:30:00Z'); // 11:30pm Chicago-local (CST, UTC-6)
    await page.waitForFunction(function(){ return typeof window.resolveLoggedClimbDateOverride === 'function'; }, null, { timeout: 30000 });
    var result = await page.evaluate(function(){
      var now = new Date();
      var todayKey = athleteLocalDayKeyFromDate(now);
      var iso = resolveLoggedClimbDateOverride(todayKey, '2026-12-15', null);
      return {
        todayKey: todayKey,
        iso: iso,
        localDay: iso ? athleteLocalDayKeyFromIso(iso) : null,
        utcDate: iso ? new Date(iso).getUTCDate() : null
      };
    });
    assert.strictEqual(result.todayKey, '2026-12-16', '11:30pm Chicago-local still reads as Dec 16, not the UTC-rolled Dec 17');
    assert.strictEqual(result.localDay, '2026-12-16', 'a save at 11:30pm local must resolve to the local day, not roll to the next UTC day');
    assert.strictEqual(result.utcDate, 17, 'sanity: this instant does straddle a UTC day roll, so the check is non-trivial');
    console.log('ok - 11:30pm America/Chicago resolves to the local day, not the next UTC day');
  });
}

// --- Test 8: bounding-box — footer never covers the new Date row, 390x667 and 390x844 ---
async function test_dateRowClearsFooter(browser, port){
  var sizes = [{ width: 390, height: 667 }, { width: 390, height: 844 }];
  for(var i = 0; i < sizes.length; i++){
    var size = sizes[i];
    await withPage(browser, port, { context: TZ_CONTEXT, viewport: size }, async function(page){
      await boot(page);
      await tapThroughToLogName(page);
      await page.evaluate(function(){
        var body = document.querySelector('#screen-log-name .log-flow-body');
        if(body) body.scrollTop = body.scrollHeight;
      });
      await page.waitForTimeout(60);
      var dump = await page.evaluate(function(){
        var field = document.getElementById('log-date-field');
        var footer = document.querySelector('#screen-log-name .log-flow-footer');
        var fr = field ? field.getBoundingClientRect() : null;
        var or = footer ? footer.getBoundingClientRect() : null;
        return { fieldBottom: fr ? fr.bottom : null, footerTop: or ? or.top : null, fieldVisible: !!(field && field.offsetHeight > 0) };
      });
      assert.ok(dump.fieldVisible, 'log-date-field must be visible at ' + size.width + 'x' + size.height);
      assert.ok(dump.fieldBottom <= dump.footerTop + 0.5,
        'log-flow-footer must not cover the Date row at ' + size.width + 'x' + size.height +
        ' (fieldBottom=' + dump.fieldBottom + ' footerTop=' + dump.footerTop + ')');
    });

    await withPage(browser, port, { context: TZ_CONTEXT, viewport: size }, async function(page){
      await boot(page);
      var session = sessionRow({ id: 'sess-bbox-1', climb_id: CLIMB_ID });
      await page.evaluate(function(args){
        window._cachedClimbs = [args.session];
        editClimbFromLog(args.session.id, 'climb-table');
      }, { session: session });
      await page.waitForTimeout(80);
      await page.evaluate(function(){
        // #edit-date-field sits inside #edit-sheet-body, the sheet's own
        // scrollable region (the footer lives outside it, pinned via flex) —
        // bring the field into that scroller's view before measuring.
        var field = document.getElementById('edit-date-field');
        if(field) field.scrollIntoView({ block: 'start' });
      });
      await page.waitForTimeout(60);
      var dump = await page.evaluate(function(){
        var field = document.getElementById('edit-date-field');
        var footer = document.getElementById('edit-sheet-footer');
        var fr = field ? field.getBoundingClientRect() : null;
        var or = footer ? footer.getBoundingClientRect() : null;
        return { fieldBottom: fr ? fr.bottom : null, footerTop: or ? or.top : null, fieldVisible: !!(field && field.offsetHeight > 0) };
      });
      assert.ok(dump.fieldVisible, 'edit-date-field must be visible at ' + size.width + 'x' + size.height);
      assert.ok(dump.fieldBottom <= dump.footerTop + 0.5,
        'edit-sheet-footer must not cover the Date row at ' + size.width + 'x' + size.height +
        ' (fieldBottom=' + dump.fieldBottom + ' footerTop=' + dump.footerTop + ')');
    });
  }
  console.log('ok - the Date row never sits under the footer at 390x667 or 390x844 (Log flow + Edit sheet)');
}

async function run(){
  const { server, port } = await startStaticServer();
  const browser = await launchChromium();
  try{
    await test_backdatedLogAppearsOnThatDay(browser, port);
    await test_defaultTodaySendsNoOverride(browser, port);
    await test_futureDateClampedToNow(browser, port);
    await test_editSheetCrossesWeekKeepsTimeOfDay(browser, port);
    await test_weekBoundaryChangesCounts(browser, port);
    await test_editSheetMovesDotInWeekCard(browser, port);
    await test_chicagoLateNightStaysLocalDay(browser, port);
    await test_dateRowClearsFooter(browser, port);
  }finally{
    await browser.close();
    await new Promise(function(resolve){ server.close(resolve); });
  }
  console.log('\nreal-flow-log-date-edit: all checks passed');
}

run().catch(function(err){
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
