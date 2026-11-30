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
