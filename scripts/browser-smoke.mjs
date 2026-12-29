import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';

const reservation=createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
const dir=await mkdtemp(path.join(tmpdir(),'crave-browser-'));
const base=`http://127.0.0.1:${port}`;
const child=spawn(process.execPath,['dist/web/server.js'],{env:{...process.env,PORT:String(port),SQLITE_DB_PATH:path.join(dir,'demo.db'),OPENAI_API_KEY:'',SWIGGY_MCP_ACCESS_TOKEN:'',USE_MOCK_MCP:'true',SWIGGY_MCP_URL:'http://127.0.0.1:1/food'},stdio:['ignore','pipe','pipe']});
let logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
let browser;let page;
try{
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw new Error(logs);
    try{if((await fetch(base+'/health')).ok)break;}catch{}
    await new Promise(r=>setTimeout(r,50));
  }
  browser=await chromium.launch({headless:true});
  page=await browser.newPage({viewport:{width:1280,height:900}});
  const errors=[];page.on('pageerror',e=>{errors.push(e.message);console.error('Browser JS error:',e.message);});
  let remote=0;
  await page.route('**/*',async route=>{if(!route.request().url().startsWith(base)){remote++;await route.abort();}else await route.continue();});
  await page.goto(base);await page.locator('#onboarding[open]').waitFor();
  await page.selectOption('#address','mock-home');await page.click('#continue-chat');
  await page.locator('#onboarding').waitFor({state:'hidden'});await page.waitForFunction(()=>!sending && Boolean(mode));
  await page.fill('#message','You decide: pizza up to ₹900');
  await page.click('#send');
  await page.locator('.food-card').first().waitFor();
  await page.locator('.food-card button').filter({hasText:'Review order'}).first().click();
  await page.locator('#review-items select').first().selectOption('regular');
  await page.click('#update-review-cart');await page.locator('#review-status').filter({hasText:'Cart verified'}).waitFor();
  await page.click('#prepare-payment');await page.locator('#review-payment button').filter({hasText:'Pay on delivery'}).click();
  const final=page.locator('#review-payment button').filter({hasText:'Simulate · Place order'});
  await final.waitFor();assert.match(await page.locator('.final-summary').innerText(),/Demo delivery address/);
  await final.click();await page.locator('.order-status-card').filter({hasText:'PLACED'}).waitFor();
  await page.click('#close-review');
  await page.reload();await page.locator('.order-status-card').filter({hasText:'PLACED'}).waitFor();
  await page.locator('.order-status-card button').filter({hasText:'Check status'}).first().click();
  await page.locator('.order-status-card').filter({hasText:'preparing your meal'}).waitFor();
  if(process.env.CRAVE_SCREENSHOT)await page.screenshot({path:process.env.CRAVE_SCREENSHOT,fullPage:true});
  // A second independent meal exercises the UPI path. It requires explicit
  // replacement consent because the fixture cart still contains the COD meal.
  await page.fill('#message','Pizza up to ₹900');await page.click('#send');await page.locator('#send:not([disabled])').waitFor();
  await page.locator('.food-card button').filter({hasText:'Review order'}).last().click();
  await page.locator('#review-items select').first().selectOption('regular');await page.click('#update-review-cart');
  await page.locator('#replace-cart[open]').waitFor();await page.click('#confirm-replace-cart');
  await page.locator('#review-status').filter({hasText:'Cart verified'}).waitFor();await page.click('#prepare-payment');
  await page.locator('#review-payment button').filter({hasText:'Demo scan QR'}).click();
  await page.locator('#review-payment button').filter({hasText:'Continue to UPI'}).click();
  await page.locator('.order-status-card').filter({hasText:'PENDING_PAYMENT'}).waitFor();
  await page.click('#close-review');await page.reload();
  await page.locator('.order-status-card').filter({hasText:'PENDING_PAYMENT'}).waitFor();
  await page.getByText('Refresh order statuses',{exact:true}).click();
  const pay=page.locator('.order-status-card button').filter({hasText:'Simulate payment success'});
  if(await pay.isDisabled()){await page.waitForTimeout(1100);await page.getByText('Refresh order statuses',{exact:true}).click();}
  await pay.click();await page.waitForFunction(()=>document.querySelectorAll('.order-status-card strong').length===2 && [...document.querySelectorAll('.order-status-card strong')].every(e=>e.textContent.includes('PLACED')));
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));
  await page.context().request.post(base+'/api/mode',{data:{mode:'live'}});await page.reload();
  await page.locator('#onboarding[open]').waitFor();
  assert.equal((await (await page.context().request.get(base+'/api/attempts')).json()).length,0);
  await page.context().request.post(base+'/api/mode',{data:{mode:'mock'}});await page.reload();
  await page.locator('.order-status-card').first().waitFor();
  assert.equal((await (await page.context().request.get(base+'/api/attempts')).json()).length,2);
  assert.deepEqual(errors,[]);assert.equal(remote,0);
  console.log('Browser smoke passed: COD, UPI, replacement consent, refresh recovery, tracking, mobile width, mode isolation; zero remote requests.');
}catch(error){if(page)console.error('Demo browser state:',await page.locator('body').innerText());throw error;}finally{
  await browser?.close();
  if(child.exitCode===null){const stopped=once(child,'exit');child.kill('SIGTERM');await stopped;}
  await rm(dir,{recursive:true,force:true});
}
