import { test,expect } from '@playwright/test';

for (const mode of ['reserved','shared','partial','general','unknown']) {
 test(`MCP ${mode} ticket details and original images survive a phone reload and open in Door`,async({page,request,context,browserName})=>{
   await page.addInitScript(()=>{
     const create=URL.createObjectURL.bind(URL);
     window.ticketBlobs=new Map();
     URL.createObjectURL=blob=>{const url=create(blob);window.ticketBlobs.set(url,blob);return url;};
   });
   await request.post('/__test/reset');
   const response=await request.post('/__test/ingest',{data:{mode}});
   expect(response.ok()).toBe(true);
   const data=await response.json();
   const count=mode==='general'||mode==='unknown'?1:3;
   expect(data.artifacts).toHaveLength(mode==='reserved'?3:1);
   expect(data.artifacts.every(a=>a.storageRef.provider==='supabase-storage')).toBe(true);
   await context.addCookies([{name:'browser-regression-access',value:'browser-regression',url:'http://localhost:4178',httpOnly:true,sameSite:'Strict'}]);
   await page.goto('/#'+data.tripId);
   await expect(page.locator('#status')).toHaveText('Sync complete');
   await page.evaluate(()=>navigator.serviceWorker.ready);
   await page.reload();
   await expect(page.locator('#status')).toHaveText('Sync complete');
   await expect.poll(()=>page.evaluate(()=>Boolean(navigator.serviceWorker.controller))).toBe(true);
   const tickets=page.locator(`[data-tickets="${data.eventId}"]`);
   await expect(tickets).toHaveText(`${count}/${count} ready offline`);
   if(browserName==='chromium')await context.setOffline(true);
   else await request.post('/__test/connectivity',{data:{apiAvailable:false}});

   await page.reload();
   await expect(tickets).toHaveText(`${count}/${count} ready offline`);
   const artifactRequests=[];
   page.on('request',r=>{if(r.url().includes('/client/artifacts/'))artifactRequests.push(r.url());});
   await tickets.tap();
   const door=page.locator('#door');
   const details=door.getByRole('region',{name:'Ticket details'});
   for(let i=0;i<count;i++){
     const img=door.locator('#code img');
     await expect(img).toBeVisible();
     await expect(img).toBeInViewport();
     await expect(img).toHaveAttribute('src',/^blob:/);
     const hash=await img.evaluate(async e=>{
       const bytes=await window.ticketBlobs.get(e.src).arrayBuffer();
       return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
     });
     expect(hash).toBe(data.hashes[mode==='shared'||mode==='partial'?0:i]);
     await expect.poll(()=>img.evaluate(e=>e.complete&&e.naturalWidth>0)).toBe(true);
     await expect(details).toContainText('Example Opera House');
     await expect(details).toContainText('Dec 10, 2030');
     if(mode==='unknown'){
       await expect(details.getByText('Seat assignment unavailable')).toBeVisible();
       await expect(details).not.toContainText('Confirmation');
     }else if(mode==='general'){
       await expect(details.getByText('General admission')).toBeVisible();
       await expect(details).not.toContainText('Seat assignment unavailable');
       await expect(details).not.toContainText('Confirmation');
     }else{
       const seat=value=>`Section Orchestra · Level Main · Row B · Seat ${value}`;
       const names=['Alex','Blair','Casey'];
       await expect(door).toContainText(`${i+1} of 3 · ${names[i]}`);
       await expect(details).toContainText('EXAMPLE-35');
       const assignments=mode==='shared'?names.map((name,index)=>`${name} · ${seat(11+index)}`):[seat(11+i)];
       await expect(details.getByRole('listitem')).toHaveText(mode==='partial'?[`Casey · ${seat(13)}`]:assignments);
     }
     if(i<count-1)await door.locator('#next').tap();
   }
   expect(artifactRequests).toEqual([]);
   await door.locator('#close').tap();
 });
}
