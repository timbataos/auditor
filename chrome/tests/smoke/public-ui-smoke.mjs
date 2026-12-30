import {createRequire} from 'node:module';
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_DIR||'playwright');
const ext=resolve('dist/auditor-chrome');
const tmp=mkdtempSync(join(tmpdir(),'auditor-public-ui-'));
const out=resolve('test-output/public-ui');mkdirSync(out,{recursive:true});
let ctx;
try {
 ctx=await chromium.launchPersistentContext(tmp,{headless:true,channel:'chromium',args:[`--disable-extensions-except=${ext}`,`--load-extension=${ext}`]});
 const sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker');
 const origin=`chrome-extension://${new URL(sw.url()).hostname}`;
 const page=await ctx.newPage();
 const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 for(const colorScheme of ['light','dark']){
  await page.emulateMedia({colorScheme});
  for(const [name,width,height] of [['popup',360,680],['review',1200,820],['review',375,760],['help',375,760]]){
   await page.setViewportSize({width,height});
   await page.goto(`${origin}/${name}.html`);
   await page.waitForTimeout(300);
   assert.match(await page.locator('body').innerText(),/CtrlRock/);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),`${name} overflow at ${width}`);
   if(name==="popup") assert.ok(await page.evaluate(()=>document.documentElement.scrollHeight<=680),"idle popup too tall");
   await page.screenshot({path:join(out,`${name}-${width}-${colorScheme}.png`),fullPage:true});
   console.log('PASS',name,width,colorScheme);
  }
  await page.goto(`${origin}/review.html`);
  await page.locator('#tx-settings summary').click();
  assert.ok(await page.locator('#tx-endpoint').isVisible());
  await page.locator('#tx-local').click();
  assert.equal(await page.locator('#tx-endpoint').inputValue(),'http://127.0.0.1:18830');
  assert.equal(await page.locator('#tx-enabled').isChecked(),false);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'settings overflow on narrow page');
  await page.screenshot({path:join(out,`settings-375-${colorScheme}.png`),fullPage:true});
 }
 assert.deepEqual(errors,[]);
 console.log('PASS public UI light/dark, narrow and desktop, no page errors');
}finally{await ctx?.close();rmSync(tmp,{recursive:true,force:true})}
