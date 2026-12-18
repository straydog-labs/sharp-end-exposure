import assert from 'assert';
import {
  startStaticServer, launchChromium, withPage, tap, waitForScreen,
  USER_ID
} from './harness.mjs';

async function run(){
  const { server, port } = await startStaticServer();
  const browser = await launchChromium();
  try{
    // Case 1: delete_my_account succeeds and also removes the auth.users row.
    await withPage(browser, port, {
      stub: async function(route, ctx){
        if(ctx.method === 'POST' && ctx.url.indexOf('/rest/v1/rpc/delete_my_account') !== -1){
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, auth_user_deleted: true, deleted_counts: { sessions: 3 } })
          });
          return true;
        }
        return false;
      }
    }, async function(page, recorded){
      await page.waitForFunction(function(){
        return typeof window.submitDeleteAccount === 'function' && typeof window.onDeleteAccountConfirmInput === 'function';
      }, null, { timeout: 30000 });
      await page.evaluate(function(uid){
        window._authUser = { id: uid };
        window._authToken = 'test-token';
        try{ localStorage.setItem('see_sentinel_value', '1'); }catch(e){}
        showScreen('screen-delete-account');
      }, USER_ID);
      await waitForScreen(page, 'screen-delete-account');

      var startDisabled = await page.evaluate(function(){
        return document.getElementById('delete-account-confirm-btn').disabled;
      });
      assert.strictEqual(startDisabled, true, 'confirm button must start disabled');

      await page.evaluate(function(){
        var input = document.getElementById('delete-account-confirm-input');
        input.value = 'delete';
        input.dispatchEvent(new Event('input'));
      });
      var stillDisabled = await page.evaluate(function(){
        return document.getElementById('delete-account-confirm-btn').disabled;
      });
      assert.strictEqual(stillDisabled, true, 'lowercase delete must not enable the confirm button');

      await page.evaluate(function(){
        var input = document.getElementById('delete-account-confirm-input');
        input.value = 'DELETE';
        input.dispatchEvent(new Event('input'));
      });
      var enabled = await page.evaluate(function(){
        return !document.getElementById('delete-account-confirm-btn').disabled;
      });
      assert.ok(enabled, 'exact DELETE must enable the confirm button');

      await tap(page, '#delete-account-confirm-btn');
      await waitForScreen(page, 'screen-delete-account-done');

      var rpcCalls = recorded.filter(function(r){
        return r.method === 'POST' && r.url.indexOf('/rest/v1/rpc/delete_my_account') !== -1;
      });
      assert.strictEqual(rpcCalls.length, 1, 'delete_my_account RPC must be called exactly once');

      var storageCleared = await page.evaluate(function(){ return localStorage.getItem('see_sentinel_value'); });
      assert.strictEqual(storageCleared, null, 'localStorage must be cleared after a successful deletion');

      var authCleared = await page.evaluate(function(){ return window._authUser; });
      assert.strictEqual(authCleared, null, 'in-memory auth user must be cleared after a successful deletion');

      var doneLabel = await page.evaluate(function(){ return document.getElementById('delete-account-done-btn').textContent; });
      assert.strictEqual(doneLabel, 'Return to sign in');

      console.log('ok - delete account: type-DELETE gate, single RPC call, storage and auth cleared, confirmation screen');
    });

    // Case 2: delete_my_account removes the data but auth.users could not be removed.
    await withPage(browser, port, {
      stub: async function(route, ctx){
        if(ctx.method === 'POST' && ctx.url.indexOf('/rest/v1/rpc/delete_my_account') !== -1){
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, auth_user_deleted: false, auth_delete_error: 'simulated for test' })
          });
          return true;
        }
        return false;
      }
    }, async function(page, recorded){
      await page.waitForFunction(function(){
        return typeof window.submitDeleteAccount === 'function';
      }, null, { timeout: 30000 });
      await page.evaluate(function(uid){
        window._authUser = { id: uid };
        window._authToken = 'test-token';
        showScreen('screen-delete-account');
      }, USER_ID);
      await waitForScreen(page, 'screen-delete-account');
      await page.evaluate(function(){
        var input = document.getElementById('delete-account-confirm-input');
        input.value = 'DELETE';
        input.dispatchEvent(new Event('input'));
      });
      await tap(page, '#delete-account-confirm-btn');
      await waitForScreen(page, 'screen-delete-account-done');

      var authStillSet = await page.evaluate(function(){ return window._authUser && window._authUser.id; });
      assert.strictEqual(authStillSet, USER_ID, 'must not sign out when auth_user_deleted is false');

      var body = await page.evaluate(function(){ return document.getElementById('delete-account-done-body').textContent; });
      assert.ok(/beta@straydoglabs\.com/.test(body), 'failure message must direct the user to email support');

      var label = await page.evaluate(function(){ return document.getElementById('delete-account-done-btn').textContent; });
      assert.strictEqual(label, 'Back to profile');

      console.log('ok - delete account: auth_user_deleted false shows the support message and does not sign out');
    });
  }finally{
    await browser.close();
    await new Promise(function(resolve){ server.close(resolve); });
  }
}

run().catch(function(err){
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
