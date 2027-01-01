// Offline smoke of the real original Electron preload and renderer, including
// responsive emote geometry. Run with Electron, not Node. No platform actions.
const {app,BrowserWindow,ipcMain,session,protocol,net}=require('electron');
const http=require('node:http');
const {once}=require('node:events');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const assert=require('node:assert/strict');
const root=process.env.FC_SMOKE_ROOT || path.resolve(__dirname,'..');
const output=process.env.FC_SMOKE_OUTPUT || path.resolve(__dirname,'..','app-smoke.png');
app.setPath('userData',fs.mkdtempSync(path.join(os.tmpdir(),'friendly-chat-smoke-')));
app.commandLine.appendSwitch('disable-background-networking');
app.disableHardwareAcceleration();
global.fetch=async()=>{throw Error('Offline fixture');};
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let server,window;
app.whenReady().then(async()=> {
  let foreignRequests=0;
  server=http.createServer((_req,res)=>{foreignRequests++;res.end('Another application');});
  server.listen(Number(process.env.FC_SMOKE_PORT || 0),'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  const origin='http://localhost:'+port;
  session.defaultSession.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!details.url.startsWith(origin+'/')&&!details.url.startsWith('data:')}));
  const url=require(path.join(root,'server.js')).registerDesktop({port,twitch:{client_id:'fixture'}},protocol,net);
  assert.equal(url,origin+'/friendly-chat.html');
  window=new BrowserWindow({show:false,width:1280,height:800,webPreferences:{backgroundThrottling:false,nodeIntegration:false,contextIsolation:true,preload:path.join(root,'preload.js')}});
  require(path.join(root,'automatic-update')).registerAutomaticUpdates(ipcMain,app);
  ipcMain.handle('window-always-on-top', (_event, enabled)=>{
    if(typeof enabled==='boolean') window.setAlwaysOnTop(enabled);
    return window.isAlwaysOnTop();
  });
  await window.loadURL(url);
  const result=await window.webContents.executeJavaScript(`(async()=>{
    const config=await (await fetch('/config')).json();
    const post=await fetch('/kick-mod',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'ban',broadcasterId:2})});
    return [config.twitch.client_id,config.port,getRedirectUri(),(await post.json()).error];
  })()`);
  assert.deepEqual(result,['fixture',port,url,'Could not resolve user ID for moderation target']);
  window.webContents.setWindowOpenHandler(()=>({ action:'allow', overrideBrowserWindowOptions:{show:false} }));
  const callback=await window.webContents.executeJavaScript(`new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('Missing OAuth callback')),5000);
    window.addEventListener('message',event=>{
      if(event.data?.type!=='oauth_callback') return;
      clearTimeout(timeout);
      resolve([event.origin,event.data.platform,event.data.token]);
    });
    window.open(getRedirectUri()+'#access_token=test-only&state=twitch','fixture');
  })`);
  assert.deepEqual(callback,[origin,'twitch','test-only']);
  assert.equal(foreignRequests,0);
  console.log('PASS: renderer, configuration, OAuth popup callback and POST with port '+port+' occupied.');
  for(const expected of [true,false]) {
    await window.webContents.executeJavaScript("document.getElementById('always-on-top').click()");
    await pause(100);
    assert.equal(window.isAlwaysOnTop(),expected);
    assert.equal(await window.webContents.executeJavaScript("document.getElementById('always-on-top').getAttribute('aria-pressed')"),String(expected));
  }
  await window.webContents.executeJavaScript(`
    document.querySelector('.skip-btn').click();
    const stablePaint=document.createElement('style');
    stablePaint.textContent='*{transition:none!important;animation:none!important;}';
    document.head.appendChild(stablePaint);
    const api=window.__friendlyChat, state=api.S;
    state.channels.twitch='stream';state.channels.kick='stream';
    state.auth.twitch=state.auth.kick=true;state.tokens.twitch='fixture';state.tokens.kick='fixture';
    state.nativeEmotes.twitch={};
    for(let i=0;i<12;i++) {
      const svg='<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="7" fill="'+['#9146ff','#00b86b','#d29516'][i%3]+'"/><text x="16" y="23" text-anchor="middle" fill="white" font-size="21">'+String.fromCharCode(65+i)+'</text></svg>';
      state.nativeEmotes.twitch['emote'+i]={url:'data:image/svg+xml;base64,'+btoa(svg),source:'Twitch Global',owner:i<3?'Streamer':''};
    }
    api.emotePreferences.toggle({platform:'twitch',name:'emote4'});
    api.emotePreferences.remember('twitch',Object.keys(state.nativeEmotes.twitch).join(' '),api.allEmoteEntries());
    api.renderQuickEmotes();refreshTargets();
    const badgeArtwork=state.nativeEmotes.twitch.emote1.url;
    state.twitchBadges.global.moderator={1:{image_url_1x:badgeArtwork,title:'Moderator'}};
    api.addMsg('twitch','Viewer','hello emote1',{
      messageId:'fixture1',color:'#a970ff',badgeHtml:renderTwitchBadges('moderator/1'),
    });
    api.addMsg('kick','KickModerator','Badge fixture',{
      badgeHtml:renderKickBadges([{type:'moderator'}]),
    });
    state.channels.youtube='fixture';
    api.renderYouTubeMessage({kind:'message',author:'Channel Owner',badges:[{type:'owner'}],runs:[{type:'text',text:'Badge fixture'}]});
    state.channels.youtube=null;
    api.addMsg('kick','KickViewer','The original merged feed is still here',{messageId:'fixture2',color:'#20bb64'});
    for(const text of ['Connected to Twitch: stream','Loaded 201 cached Kick emotes','Loaded 45 third-party emotes (7TV/BTTV/FFZ)']) {
      if(api.addSys(text) !== null) throw Error('Diagnostic entered the feed');
    }
    api.addEvent('twitch','Viewer resubscribed (12 months).',{body:'Happy to be here! emote1'});
    api.addEvent('kick','KickViewer gifted 3 subs to the community.');
    api.addSys('Twitch: Your message was not sent. Please wait a moment before trying again.');
    api.flushFeed();
  `);
  assert(await window.webContents.executeJavaScript(`(() => {
    const images = document.querySelectorAll('.twitch-badge-img');
    const icons = [...document.querySelectorAll('.kick-badges .chat-role-icon,.yt-badges .chat-role-icon')];
    return images.length === 1 && images[0].getBoundingClientRect().width > 0 &&
      icons.length === 2 && icons.every(icon => icon.getBoundingClientRect().width === 16 &&
        getComputedStyle(icon,'::before').clipPath !== 'none' && icon.textContent === '') &&
      !document.querySelector('.m-author .badge');
  })()`), 'Twitch artwork and Kick and YouTube role icons render beside authors');
  const composer = await window.webContents.executeJavaScript(`(() => {
    const input = document.querySelector('#send-input');
    input.value = 'hello emote1 friend';
    input.dispatchEvent(new Event('input', {bubbles:true}));
    const image = document.querySelector('#composer-display img').getBoundingClientRect();
    return {left:image.left+image.width/4,right:image.right-image.width/4,y:image.top+image.height/2};
  })()`);
  const debuggerClient = window.webContents.debugger;
  debuggerClient.attach();
  try {
    const mouse = (type,x,buttons,modifiers=0) => debuggerClient.sendCommand('Input.dispatchMouseEvent',{
      type,x,y:composer.y,button:'left',buttons,modifiers,clickCount:type==='mouseMoved'?0:1,
    });
    const selection=()=>window.webContents.executeJavaScript(`(() => {
      const input=document.querySelector('#send-input');
      return [input.selectionStart,input.selectionEnd];
    })()`);
    await mouse('mousePressed',composer.left,1);
    await mouse('mouseReleased',composer.left,0);
    assert.deepEqual(await selection(),[6,6]);
    await mouse('mousePressed',composer.right,1);
    await mouse('mouseReleased',composer.right,0);
    assert.deepEqual(await selection(),[12,12]);
    await mouse('mousePressed',composer.left,1,8);
    await mouse('mouseReleased',composer.left,0,8);
    assert.deepEqual(await selection(),[6,12]);
    const editState=()=>window.webContents.executeJavaScript(`(() => {
      const input=document.querySelector('#send-input');
      return [input.value,document.querySelector('#composer-display').hidden];
    })()`);
    const key=(type,key,code,modifiers=0)=>debuggerClient.sendCommand('Input.dispatchKeyEvent',{
      type,key,code,modifiers,windowsVirtualKeyCode:{Backspace:8,Delete:46,z:90}[key],
    });
    for(const [name,offset] of [['Backspace',12],['Delete',6]]) {
      await window.webContents.executeJavaScript('document.querySelector("#send-input").setSelectionRange('+offset+','+offset+')');
      await key('rawKeyDown',name,name);
      await key('keyUp',name,name);
      assert.deepEqual(await editState(),['hello  friend',true]);
      const undoModifier=process.platform==='darwin'?4:2;
      await key('rawKeyDown','z','KeyZ',undoModifier);
      await key('keyUp','z','KeyZ',undoModifier);
      assert.deepEqual(await editState(),['hello emote1 friend',false]);
    }
  } finally {
    debuggerClient.detach();
  }
  for(const width of [1280,800,520]) {
    window.setContentSize(width,800);await pause(150);
    assert(await window.webContents.executeJavaScript(`(() => {
      const input = document.querySelector('#send-input');
      const display = document.querySelector('#composer-display');
      input.value = 'hello emote1 friend';
      input.dispatchEvent(new Event('input', {bubbles:true}));
      const image = display.querySelector('img');
      const box = input.getBoundingClientRect();
      const emote = image.getBoundingClientRect();
      const valid = image.alt === 'emote1' && emote.width > 0 && emote.left > box.left &&
        emote.right < box.right && emote.top >= box.top && emote.bottom <= box.bottom;
      input.setSelectionRange(6,6);
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));
      const right = input.selectionStart === 12 && input.selectionEnd === 12;
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',shiftKey:true,bubbles:true,cancelable:true}));
      if(!right || input.selectionStart !== 6 || input.selectionEnd !== 12) return false;
      input.setSelectionRange(12,12);
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',bubbles:true,cancelable:true}));
      const backspace = display.hidden && input.value === 'hello  friend' && input.selectionStart === 6;
      input.value = 'hello emote1 friend';
      input.dispatchEvent(new Event('input', {bubbles:true}));
      input.setSelectionRange(6,6);
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true,cancelable:true}));
      return valid && backspace && display.hidden && input.value === 'hello  friend' && input.selectionStart === 6;
    })()`), 'Emote renders inside the composer at ' + width);
    assert(await window.webContents.executeJavaScript(`(() => {
      const triggers = [...document.querySelectorAll('.recent-channel-select')];
      triggers[0].closest('details').open = true;
      return triggers.length === 3 && triggers.every(b => {
        const r = b.getBoundingClientRect(), parent = b.parentElement.getBoundingClientRect();
        return b.textContent === 'Recent' && r.width > 0 && r.right <= parent.right && b.scrollWidth <= b.clientWidth;
      });
    })()`), 'Recent label fits at ' + width);
    assert(await window.webContents.executeJavaScript(`(() => {
      rememberRecentChannel('twitch', 'fixture');
      const trigger = document.querySelector('#hist-twitch');
      trigger.click();
      const list = document.querySelector('#list-twitch');
      const name = list.querySelector('.recent-open').getBoundingClientRect();
      const x = list.querySelector('.recent-remove').getBoundingClientRect();
      const valid = list.matches(':popover-open') && name.width > 0 && x.left >= name.right && x.right <= innerWidth;
      list.hidePopover();
      return valid;
    })()`), 'Recent removal button is to the right at ' + width);
    const geometry=await window.webContents.executeJavaScript(`(()=>{
      const bar=document.getElementById('quick-emotes'),bounds=bar.getBoundingClientRect();
      return {bar:{left:bounds.left,right:bounds.right},buttons:[...bar.querySelectorAll('button')].map(button=>{const r=button.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top};}),notices:[...document.querySelectorAll('.sys-msg')].map(row=>({width:row.clientWidth,scroll:row.scrollWidth,font:getComputedStyle(row).fontSize,style:getComputedStyle(row).fontStyle})),node:typeof require,extension:typeof chrome?.runtime?.id};
    })()`);
    assert(geometry.buttons.length>=1&&geometry.buttons.length<=8);
    assert(geometry.buttons.every(b=>Math.abs(b.top-geometry.buttons[0].top)<1&&b.left>=geometry.bar.left&&b.right<=geometry.bar.right+1));
    assert.equal(geometry.node,'undefined');assert.equal(geometry.extension,'undefined');
    assert.equal(geometry.notices.length,3);
    assert(geometry.notices.every(row=>row.scroll<=row.width+1&&parseFloat(row.font)>=12&&row.style==='normal'),'notice geometry and readability');
    const channelControls=await window.webContents.executeJavaScript(`(()=>{
      const controls=document.querySelector('.channel-controls');
      const summary=controls.querySelector('summary');
      const topRow=document.querySelector('.topbar-row');
      const height=el=>el.getBoundingClientRect().height;
      const expanded=height(controls), topHeight=height(topRow);
      summary.click();
      const collapsed=height(controls), sameTop=height(topRow)===topHeight;
      const summaryHeight=height(summary);
      summary.click();
      return {expanded,collapsed,summaryHeight,sameTop,reopened:height(controls)===expanded};
    })()`);
    assert(channelControls.collapsed<channelControls.expanded && channelControls.sameTop && channelControls.reopened);
    assert.equal(channelControls.collapsed,channelControls.summaryHeight,'collapsed controls occupy only the summary height');
  }
  await window.webContents.executeJavaScript(`document.getElementById('settings-btn').click();document.getElementById('set-quick-emotes').click();`);
  assert(await window.webContents.executeJavaScript(`document.getElementById('quick-emotes').hidden`));
  await window.webContents.executeJavaScript(`document.getElementById('set-quick-emotes').click();document.getElementById('settings-close').click();document.getElementById('emote-btn').click();`);
  const headers=await window.webContents.executeJavaScript(`[...document.querySelectorAll('#emote-results .ac-header')].map(e=>e.textContent)`);
  assert.deepEqual(headers,['Favorites (1)','Streamer · Twitch (3)','Twitch Global (8)']);
  window.setContentSize(1280,800);await pause(150);
  const decoded=await window.webContents.executeJavaScript(`(async()=>{
    const images=[...document.querySelectorAll('#emote-results img')];
    images.forEach(image=>{image.loading='eager';});
    await Promise.all(images.map(image=>image.decode()));
    return images.every(image=>image.naturalWidth>0);
  })()`);
  assert(decoded,'visible picker images must load');
  await window.webContents.executeJavaScript(`document.getElementById('emote-btn').click();applyThemeMode('dark');`);
  await pause(350);
  assert.equal(await window.webContents.executeJavaScript(`getComputedStyle(document.querySelector('.sys-body')).color`),'rgb(199, 199, 218)');
  fs.writeFileSync(output,(await window.webContents.capturePage()).toPNG());
  await window.webContents.executeJavaScript(`applyThemeMode('light');`);
  await pause(350);
  assert.equal(await window.webContents.executeJavaScript(`getComputedStyle(document.querySelector('.sys-body')).color`),'rgb(74, 85, 102)');
  fs.writeFileSync(output.replace(/\.png$/, '-light.png'),(await window.webContents.capturePage()).toPNG());
  const lastEmote=await window.webContents.executeJavaScript(`(()=>{
    document.getElementById('send-input').value='';
    const store=window.__friendlyChat.S.nativeEmotes.twitch;
    for(let i=12;i<300;i++) store['emote'+i]={...store.emote11};
    document.getElementById('emote-btn').click();
    const popup=document.getElementById('autocomplete-popup');
    const last=popup.querySelector('img[alt="emote299"]');
    popup.scrollTop=popup.scrollHeight;
    const box=last.getBoundingClientRect();
    const target=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
    if(popup.scrollTop===0 || document.getElementById('emote-search').value || target!==last) return null;
    target.click();
    return document.getElementById('send-input').value;
  })()`);
  assert.equal(lastEmote,'emote299 ','scroll to and insert the last emote without searching');
  console.log('PASS: original Electron renderer, favorites/streamer/category order, quick-bar toggle and one-row 1–8 geometry at 1280/800/520px.');
  console.log('Screenshot: '+output);
  console.log('PASS: silent diagnostics, preserved event/feedback rows, readable notice styles, no overflow at all widths, and dark/light screenshots.');
  assert.equal(foreignRequests,0,'the other application must receive no requests');
  window.destroy();server.close(()=>app.exit(0));
}).catch(error=>{console.error(error);if(window&&!window.isDestroyed())window.destroy();if(server)server.close();app.exit(1);});
