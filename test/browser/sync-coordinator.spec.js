import {test,expect} from '@playwright/test';
test('fresh wakes skip work and stale restoration shares its packet request with manual Sync',async({page,context,request})=>{
  const {tripId}=await(await request.post('/__test/reset')).json();
  await context.addCookies([{name:'browser-regression-access',value:'browser-regression',url:'http://localhost:4178',httpOnly:true}]);
  let packets=0,downloads=0;
  page.on('request',req=>{const path=new URL(req.url()).pathname;if(path.endsWith('/packet'))packets++;if(path.startsWith('/client/artifacts/'))downloads++;});
  await page.goto('/?porter-diagnostics=1#'+tripId);
  await expect(page.locator('#status')).toHaveText('Sync complete');
  // Wait for the attempt to finish retiring receipts before signalling a fresh wake.
  await page.locator('#porter-diagnostics summary').tap();
  await expect.poll(async()=>{
    await page.locator('[data-refresh]').evaluate(el=>el.click());
    await expect(page.locator('#porter-diagnostics')).toHaveAttribute('data-state','ready');
    return page.locator('#porter-diagnostics pre').textContent();
  }).toContain('"finishedAt"');
  const initial=downloads;
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await request.post('/__test/hold');expect(packets).toBe(1);
  await page.evaluate(()=>{
    const clock=Date.now.bind(Date);Date.now=()=>clock()+3600000;
    window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
  });
  await expect.poll(()=>packets).toBe(2);
  await page.locator('#refresh').tap();await request.post('/__test/release');
  await expect(page.locator('#app h1')).toHaveText('Updated regression Trip');
  expect(packets).toBe(2);expect(downloads).toBe(initial);
});

test('429 persists across same-origin pages while cached Journey remains usable',async({page,context,request})=>{
  const {tripId}=await(await request.post('/__test/reset')).json();
  await context.addCookies([{name:'browser-regression-access',value:'browser-regression',url:'http://localhost:4178',httpOnly:true}]);
  const url='/?porter-diagnostics=1#'+tripId;
  await page.goto(url);await expect(page.locator('#status')).toHaveText('Sync complete');
  let limited=0;
  await context.route('**/client/trips/*/packet',route=>{limited++;return route.fulfill({status:429,headers:{'Retry-After':'300'}});});
  await page.locator('#refresh').tap();
  await expect(page.locator('#status')).toContainText('rate limited');
  const sibling=await context.newPage();await sibling.goto(url);
  await expect(sibling.locator('#app h1')).toHaveText('Browser regression Trip');
  await sibling.locator('#sync-details summary').tap();
  await expect(sibling.locator('#sync-details p')).toContainText('Sync deferred');
  await sibling.locator('#refresh').tap();expect(limited).toBe(1);
});
