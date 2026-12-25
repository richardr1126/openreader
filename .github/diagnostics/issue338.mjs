import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const wait = ms => new Promise(r => setTimeout(r, ms));
const dir = 'issue338-output'; fs.mkdirSync(dir,{recursive:true});
const log = (...x) => console.log(...x);
let ws; let seq = 0; const pending = new Map();
async function poll(fn, timeout=40000) {
  let last; const end=Date.now()+timeout;
  while(Date.now()<end) { try { const v=await fn(); if(v) return v; }catch(e){last=e;} await wait(400); }
  throw Error('poll timeout: '+(last?.message||'')); 
}
const target = await poll(async()=> (await (await fetch('http://127.0.0.1:9338/json/list')).json()).find(t=>t.type==='page' && /^http:\/\/127\.0\.0\.1:/.test(t.url)), 180000);
ws=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
ws.onmessage = ({data}) => {const m=JSON.parse(data);const cb=pending.get(m.id);if(cb){pending.delete(m.id);m.error?cb.reject(Error(m.error.message)):cb.resolve(m.result);}};
function cdp(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));setTimeout(()=>{if(pending.delete(id))reject(Error('CDP timeout '+method));},15000).unref();});}
async function e(expression){const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.text);return r.result.value;}
const expr= sel => `(() => { const q=${sel}; if(!q)return null; const r=q.getBoundingClientRect();return r.width&&r.height?{x:r.x+r.width/2,y:r.y+r.height/2,rect:[r.x,r.y,r.width,r.height],text:q.innerText,hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML.slice(0,220),region:getComputedStyle(q).getPropertyValue('app-region'),scale:devicePixelRatio}:null})()`;
const by = s => 'document.querySelector('+JSON.stringify(s)+')';
const button = label => `Array.from(document.querySelectorAll('button')).find(x=>x.textContent.trim()===${JSON.stringify(label)} && x.getBoundingClientRect().width>0)`;
async function snap(label){const shot=await cdp('Page.captureScreenshot',{format:'png'});fs.writeFileSync(dir+'/'+label+'.png',Buffer.from(shot.data,'base64'));}
async function native(q, label) {
  const p=await poll(()=>e(expr(q))); log(label,JSON.stringify(p));
  await e("window.__clicks=[]; if(!window.__clickLog){window.__clickLog=true; for(const type of ['pointerdown','mousedown','mouseup','click'])document.addEventListener(type, ev=>window.__clicks.push({type,target:ev.target?.closest('a,button')?.getAttribute('aria-label')||ev.target?.tagName}),true);}");
  const out=execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File','.github/diagnostics/native-click.ps1','-X',String(Math.round(p.x*p.scale)),'-Y',String(Math.round(p.y*p.scale))],{encoding:'utf8'});
  log(out.trim());await wait(1500);log('events',JSON.stringify(await e('window.__clicks||[]')),'path',await e('location.pathname+location.search'));return p;
}
async function renderer(q,label) { const p=await poll(()=>e(expr(q)));log(label,JSON.stringify(p));await cdp('Input.dispatchMouseEvent',{type:'mousePressed',x:p.x,y:p.y,button:'left',clickCount:1});await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',x:p.x,y:p.y,button:'left',clickCount:1}); await wait(1500); }
async function dismiss() {
  // Fresh disposable installation: choose the service path instead of downloading a model.
  for(let i=0;i<12;i++){
    const state=await e(`Array.from(document.querySelectorAll('[role="dialog"],dialog[open]')).map(x=>x.innerText.slice(0,180))`);
    if(state?.length)log('Dialog',JSON.stringify(state));
    const options=['Set up a service','Later','Close','Done','Continue','Got it'];
    let acted=false;
    for(const name of options) {
      const query=`Array.from(document.querySelectorAll('[role="dialog"] button,dialog[open] button')).find(x=>x.textContent.trim()===${JSON.stringify(name)} || x.getAttribute('aria-label')===${JSON.stringify(name)})`;
      if(await e(expr(query))){await renderer(query,'Dismiss '+name);acted=true;break;}
    }
    if(!acted){if(!state?.length) return; if(state.some(x=>x.startsWith('Changelog'))){await cdp('Input.dispatchMouseEvent',{type:'mousePressed',x:4,y:60,button:'left',clickCount:1});await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',x:4,y:60,button:'left',clickCount:1});await wait(500);}else await wait(750);}
  }
}
const close=by('a[aria-label="Close settings"]');
try{
  await poll(()=>e('document.readyState==="complete"&&location.pathname.startsWith("/app")'),120000);
  await wait(4500);
  const screen=await e('({width:screen.availWidth,height:screen.availHeight,x:screenX,y:screenY,outerWidth,outerHeight})'); log('screen',screen);
  if(screen.x<0 || screen.y<0 || screen.x+screen.outerWidth>screen.width || screen.y+screen.outerHeight>screen.height){execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File','.github/diagnostics/native-click.ps1','-Width',String(Math.min(1274,screen.width)),'-Height',String(Math.min(859,screen.height))]);await wait(500);}
  await dismiss();
  log('start',await e('location.pathname+location.search'),await e('document.title'));
  if(await e('location.pathname!=="/app/settings"')){
    const settings=by('a[aria-label="Settings"]');await native(settings,'Open settings using OS');await poll(()=>e('location.pathname==="/app/settings"'));
  }
  await dismiss();
  const custom=by('button[aria-label="Customize"]');
  if(await e(expr(custom))) await native(custom,'Customize sidebar positive control');
  await wait(1500);
  await e(`document.documentElement.classList.remove('light','dark','lavender','rose','sky','slate','ocean','forest','sunset','sea','mint','custom'); document.documentElement.classList.add('sand')`);
  await snap('before');
  const version=process.env.VERSION;
  let failed=false;
  for(const mode of version==='5.8.0'?['floating','docked']:['default']){
    if(mode!=='default'){
      // Set only the existing header preference for this diagnostic; no production data.
      await e(`document.documentElement.dataset.header=${JSON.stringify(mode)}`);
      await wait(300);
    }
    log('layout',await e(`({header:document.documentElement.dataset.header, gap:getComputedStyle(document.documentElement).getPropertyValue('--top-bar-gap'),overlay:navigator.windowControlsOverlay?.getTitlebarAreaRect().toJSON(),dpr:devicePixelRatio,viewport:[innerWidth,innerHeight]})`));
    await native(close,'Native close '+mode);
    let ok=await e('location.pathname==="/app"');
    log('NATIVE RESULT',version,mode,ok);
    if(!ok){
      failed=true;await snap('failed-'+mode);
      for(const [name,css] of [
        ['no decorative overlay','[data-bar=top]::after { display:none !important; }'],
        ['header position relative','[data-app-header] { position:relative !important; }'],
        ['titlebar pseudo no-drag','[data-bar=top]::after { app-region:no-drag !important; -webkit-app-region:no-drag !important; }'],
        ['toolbar row no-drag','.titlebar > div > div { app-region:no-drag !important; -webkit-app-region:no-drag !important; }'],
        ['explicit drag spacer only','body::before,.titlebar { app-region:no-drag !important; -webkit-app-region:no-drag !important; } .titlebar > div > div > .flex-1 { app-region:drag !important; -webkit-app-region:drag !important; }'],
        ['no stacking isolation','[data-bar=top] { isolation: auto !important; }'],
        ['no outer pointer-events','[data-app-header] { pointer-events: auto !important; }'],
        ['disable title bar drag (diagnostic only)','.titlebar { app-region: no-drag !important; -webkit-app-region: no-drag !important; }'],
        ['no drag anywhere (diagnostic only)','body::before,.titlebar,.titlebar * { app-region: no-drag !important; -webkit-app-region: no-drag !important; }']
      ]){
        await e(`(()=>{document.querySelector('#diagstyle')?.remove();const s=document.createElement('style');s.id='diagstyle';s.textContent=${JSON.stringify(css)};document.head.append(s)})()`);
        await wait(400);
        const spacer=await e(expr(by('.titlebar > div > div > .flex-1')));
        if(spacer)log('BLANK TITLEBAR PROBE',name,execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File','.github/diagnostics/native-click.ps1','-X',String(Math.round(spacer.x*spacer.scale)),'-Y',String(Math.round(spacer.y*spacer.scale)),'-Probe'],{encoding:'utf8'}).trim());
        await native(close,'CSS isolation '+name);
        const restored=await e('location.pathname==="/app"');log('CSS RESULT',name,restored);
        if(restored){await native(by('a[aria-label="Settings"]'),'Reopen after isolated change');await poll(()=>e('location.pathname==="/app/settings"'));await dismiss();}
      }
      await e("document.querySelector('#diagstyle')?.remove()");await wait(400);
      await renderer(close,'Renderer-level comparison');log('CDP RESULT',await e('location.pathname==="/app"'));
    }
    if(await e('location.pathname==="/app"')){
      await native(by('a[aria-label="Settings"]'),'Reopen settings');await poll(()=>e('location.pathname==="/app/settings"'));await dismiss();
      if(await e(expr(custom))) await native(custom,'Customize sidebar');
    }
  }
  if(failed) process.exitCode=1;
}catch(err){log(err.stack);try{await snap('error');log((await e('document.body.innerText')).slice(0,700));}catch{}process.exitCode=2;}
finally{ws.close();}
