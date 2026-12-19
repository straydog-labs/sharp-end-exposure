import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import assert from 'assert';
import { startStaticServer, launchChromium, withPage } from './harness.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const index = readFileSync(join(root, 'index.html'), 'utf8');
const staging = readFileSync(join(root, 'index-staging.html'), 'utf8');
const sw = readFileSync(join(root, 'sw.js'), 'utf8');
assert.strictEqual(index, staging, 'index.html and index-staging.html must match');
assert.ok(/var app_version = 'index355'/.test(index));
assert.ok(/APP_VERSION = 'index355'/.test(sw));
assert.ok(/id="real-climbing-days"/.test(index), 'climbing days tile markup');
assert.ok(/Climbing days/.test(index));
assert.ok(!/\bsession\b/i.test(index.slice(index.indexOf('id="real-climbing-days"') - 400, index.indexOf('id="real-climbing-days"') + 200)), 'no "session" wording near the climbing days tile');

const browser = await launchChromium();
const { server, port } = await startStaticServer();
try{
  await withPage(browser, port, { path: '/index.html' }, async function(page){
    await page.waitForFunction(function(){
      return typeof window.computeClimbLandingStats === 'function' && typeof window.paintClimbLandingStats === 'function';
    }, null, { timeout: 30000 });

    // Pure logic: fixed "now", so month boundaries and day grouping are deterministic
    // regardless of which real day CI runs on.
    var stats = await page.evaluate(function(){
      var now = new Date(2026, 8, 10, 12, 0, 0);
      var climbs = [
        { created_at: '2026-09-10T08:00:00', baseline_zone: 'sent', grade_value: 'V2' },
        { created_at: '2026-09-10T20:00:00', baseline_zone: 'fell', grade_value: 'V2' },
        { created_at: '2026-09-05T10:00:00', baseline_zone: 'sent', grade_value: 'V3' },
        { created_at: '2026-08-31T23:00:00', baseline_zone: 'sent', grade_value: 'V3' },
        { created_at: '2026-09-06T10:00:00', baseline_zone: 'sent', grade_value: 'V1', is_baseline: true }
      ];
      return window.computeClimbLandingStats(climbs, now);
    });
    assert.strictEqual(stats.climbingDays, 2, 'Sept 10 (two climbs, one day) + Sept 5 = 2 days; Aug 31 and the baseline row are excluded');

    // DOM wiring: paintClimbLandingStats() uses the real current time internally,
    // so seed climbs at "now" too, keeping the assertion robust at any date.
    var painted = await page.evaluate(function(){
      var nowIso = new Date().toISOString();
      window.paintClimbLandingStats([
        { created_at: nowIso, baseline_zone: 'sent', grade_value: 'V1' }
      ]);
      var el = document.getElementById('real-climbing-days');
      return el ? el.textContent : null;
    });
    assert.strictEqual(painted, '1', 'paintClimbLandingStats writes the computed count into the tile');

    console.log('climbing-days-stat ok');
  });
}finally{
  await browser.close();
  server.close();
}
