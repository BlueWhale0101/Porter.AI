import {test,expect} from '@playwright/test';

test('same-container windows share changes while an installation-time cookie copy ages independently',async({browser,baseURL})=>{
  const safari=await browser.newContext();
  const marker=value=>({name:'fixture_generation',value,url:baseURL,httpOnly:true,sameSite:'Strict'});
  const generation=async context=>(await context.cookies(baseURL)).find(c=>c.name==='fixture_generation')?.value;
  await safari.addCookies([marker('initial')]);
  // Model the documented install-time copy using a harmless counter.
  const installed=await browser.newContext({storageState:await safari.storageState()});
  try {
    const tab=await safari.newPage(), sibling=await safari.newPage(), standalone=await installed.newPage();
    await Promise.all([tab,sibling,standalone].map(p=>p.goto(baseURL+'/health')));
    await tab.evaluate(()=>localStorage.setItem('fixture_generation','second'));
    expect(await sibling.evaluate(()=>localStorage.getItem('fixture_generation'))).toBe('second');
    expect(await standalone.evaluate(()=>localStorage.getItem('fixture_generation'))).toBeNull();
    await safari.addCookies([marker('second')]);
    await safari.addCookies([marker('third')]);
    expect(await generation(sibling.context())).toBe('third');
    expect(await generation(standalone.context())).toBe('initial');
  } finally {await Promise.all([safari.close(),installed.close()]);}
});
