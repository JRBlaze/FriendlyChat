const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const root = path.resolve(__dirname,'..');
test('Electron registers desktop routes once before loading the isolated window', async () => {
  const saved={x:-1400,y:100,width:900,height:700};
  const relocated={x:136,y:0,width:1100,height:760};
  const cases=[
    {locked:false},
    {locked:true,failure:'registration'},
    {locked:true,failure:'load'},
    {locked:true},
    {locked:true,state:'invalid JSON'},
    {locked:true,state:'null'},
    {locked:true,state:'{"x":"invalid"}'},
    {locked:true,state:JSON.stringify({...saved,width:1})},
    {locked:true,state:JSON.stringify({...saved,height:1})},
    {locked:true,state:JSON.stringify(saved),expected:saved,secondary:true},
    {locked:true,state:JSON.stringify({...saved,alwaysOnTop:true}),expected:saved,secondary:true,alwaysOnTop:true},
    {locked:true,state:JSON.stringify({...saved,alwaysOnTop:'true'}),expected:saved,secondary:true},
    {locked:true,state:JSON.stringify({x:5000,y:-300,width:1100,height:1000}),expected:relocated},
    {locked:true,writeFails:true},
  ];
  for(const {locked,failure,state,expected,secondary,writeFails,alwaysOnTop=false} of cases) {
    let registrations=0,quits=0,window,warning;
    const errors=[];
    const userData=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'friendly-chat-test-'));
    const statePath=path.join(userData,'window-state.json');
    try {
    if(state !== undefined) fs.writeFileSync(statePath,state);
    const app=new EventEmitter();Object.assign(app,{requestSingleInstanceLock:()=>locked,quit:()=>quits++,setAppUserModelId(){},whenReady:()=>Promise.resolve(),getPath:()=>userData});
    const menus=[];
    class BrowserWindow extends EventEmitter {
      constructor(options){super();this.options=options;this.top=options.alwaysOnTop ?? false;this.webContents=new EventEmitter();this.webContents.setWindowOpenHandler=fn=>{this.webContents.open=fn;};window=this;}
      isDestroyed(){return false;}
      async loadURL(url){
        assert.equal(registrations,1);
        if(failure==='load') throw Error('load');
        this.url=url;
      }
      getNormalBounds(){return saved;}
      isAlwaysOnTop(){return this.top;}
      setAlwaysOnTop(value){this.top=value;}
    }
    const handlers=new Map();
    const electron={app,BrowserWindow,Menu:{buildFromTemplate(items){return {popup(options){menus.push({items:Array.from(items,item=>({...item})),window:options.window});}};}},ipcMain:{handle(name,fn){handlers.set(name,fn);}},shell:{openExternal(){}},nativeImage:{},
      screen:{getDisplayMatching(){return {workArea:{x:secondary?-1600:0,y:0,width:secondary?1600:1236,height:secondary?900:760}};}}};
    electron.protocol={};
    electron.net={};
    electron.dialog={showErrorBox(title,message){errors.push([title,message]);}};
    vm.runInNewContext(fs.readFileSync(path.join(root,'main.js'),'utf8'),{
      __dirname:root,require(name){
        if(name==='electron') return electron;
        if(name==='./server') return {registerDesktop(config,protocol,net){
          assert.equal(config.port,8080);
          assert.equal(protocol,electron.protocol);
          assert.equal(net,electron.net);
          registrations++;
          if(failure==='registration') throw Error('registration');
          return 'http://localhost:9333/friendly-chat.html';
        }};
        if(name.startsWith('./')) return require(path.join(root,name));
        return require(name);
      },process:{platform:'win32',arch:'x64'},console:{...console,warn:(...args)=>{warning=args;}},setTimeout,
    },{filename:path.join(root,'main.js')});
    assert.equal(registrations,0);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(registrations,locked?1:0);
    assert.equal(quits,locked&&!failure?0:1);
    if(failure) {
      assert.deepEqual(errors,[['Friendly Chat could not start',failure]]);
      if(failure==='registration') assert.equal(window,undefined);
      continue;
    }
    assert.deepEqual(errors,[]);
    const updateTop=handlers.get('window-always-on-top');
    assert.equal(updateTop({sender:{}},true),undefined);
    if(locked) {
      const event={sender:window.webContents};
      assert.equal(updateTop(event),alwaysOnTop);
      assert.equal(updateTop(event,'invalid'),alwaysOnTop);
      assert.equal(updateTop(event,!alwaysOnTop),!alwaysOnTop);
      const {x,y,width,height}=window.options;
      assert.deepEqual({x,y,width,height},expected ?? {x:undefined,y:undefined,width:1280,height:800});
      assert.equal(window.url,'http://localhost:9333/friendly-chat.html');
      const original=window;
      app.emit('activate');
      assert.equal(window,original);
      assert.equal(window.options.webPreferences.preload,path.join(root,'preload.js'));
      assert.equal(window.options.webPreferences.contextIsolation,true);
      assert.equal(window.options.webPreferences.nodeIntegration,false);
      assert.equal(window.options.webPreferences.nodeIntegrationInSubFrames,undefined);
      assert.equal(window.options.webPreferences.backgroundThrottling,false);
      window.webContents.backgroundThrottling=window.options.webPreferences.backgroundThrottling;
      for(const [event,visible,minimized,throttle] of [
        ['blur',true,false,false], ['minimize',true,true,true],
        ['restore',true,false,false], ['hide',false,false,true],
        ['show',true,true,true], ['restore',true,false,false],
        ['hide',false,false,true], ['show',true,false,false],
      ]) {
        window.isVisible=()=>visible;
        window.isMinimized=()=>minimized;
        window.emit(event);
        assert.equal(window.webContents.backgroundThrottling,throttle,event);
      }
      const flags = {canCut:true,canCopy:true,canPaste:true};
      const rightClick = params => window.webContents.emit('context-menu', {}, {dictionarySuggestions:[], ...params});
      const replacements=[];
      window.webContents.replaceMisspelling=word=>replacements.push(word);
      rightClick({isEditable:false,selectionText:'',editFlags:flags});
      assert.equal(menus.length,0);
      rightClick({isEditable:false,selectionText:'chat message',editFlags:flags});
      assert.deepEqual(menus.pop(),{window,items:[{role:'copy',enabled:true}]});
      rightClick({isEditable:true,selectionText:'draft',editFlags:flags});
      assert.deepEqual(menus.pop(),{window,items:[
        {role:'cut',enabled:true},{role:'copy',enabled:true},{role:'paste',enabled:true},
      ]});
      rightClick({isEditable:true,selectionText:'',editFlags:{canCut:false,canCopy:false,canPaste:true}});
      assert.deepEqual(menus.pop(),{window,items:[
        {role:'cut',enabled:false},{role:'copy',enabled:false},{role:'paste',enabled:true},
      ]});
      rightClick({isEditable:true,selectionText:'',editFlags:flags,dictionarySuggestions:['hello','help']});
      const spelling=menus.pop().items;
      assert.equal(spelling[0].label,'hello');
      assert.equal(spelling[1].label,'help');
      assert.equal(spelling[2].type,'separator');
      spelling[0].click();
      assert.deepEqual(replacements,['hello']);
      if(writeFails) fs.mkdirSync(statePath+'.tmp');
      window.emit('close');
      if(writeFails) assert.equal(warning[0],'Could not save window bounds:');
      else {
        assert.deepEqual(JSON.parse(fs.readFileSync(statePath,'utf8')),{...saved,alwaysOnTop:!alwaysOnTop});
        assert.equal(fs.existsSync(statePath+'.tmp'),false);
      }
      original.emit('closed');
      app.emit('activate');
      assert.notEqual(window,original);
      assert.equal(window.url,original.url);
      assert.equal(registrations,1);
    } else assert.equal(window,undefined);
    } finally {
      fs.rmSync(userData,{recursive:true,force:true});
    }
  }
});

test('preload forwards window settings through the dedicated IPC channel', () => {
  let api;
  const calls=[];
  vm.runInNewContext(fs.readFileSync(path.join(root,'preload.js'),'utf8'),{
    require:()=>({
      contextBridge:{exposeInMainWorld(name,value){assert.equal(name,'electronAPI');api=value;}},
      ipcRenderer:{invoke(...args){calls.push(args);return true;}},
    }),
  });
  assert.equal(api.alwaysOnTop(),true);
  assert.equal(api.alwaysOnTop(false),true);
  assert.deepEqual(calls,[['window-always-on-top',undefined],['window-always-on-top',false]]);
});

test('automatic updates verify the release and install on supported Windows and Linux configurations',async()=>{
  const {registerAutomaticUpdates}=require('../automatic-update');
  const {createHash}=require('node:crypto');
  const folder=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'fc-auto-test-'));
  const payload=Buffer.from('new installer bytes');
  const digest='sha256:'+createHash('sha256').update(payload).digest('hex');
  const appImage=path.join(folder,'Friendly Chat.AppImage');
  const github='https://github.com/JRBlaze/FriendlyChat/releases/download/v2.0.0/';
  try {
    fs.writeFileSync(appImage,'old installer');
    for(const [isPackaged,runtime] of [
      [false,{platform:'linux',env:{APPIMAGE:appImage}}],
      [true,{platform:'linux',env:{}}],
      [true,{platform:'linux',env:{APPIMAGE:path.join(folder,'missing.AppImage')}}],
      [true,{platform:'linux',env:{APPIMAGE:folder}}],
      [true,{platform:'win32',env:{LOCALAPPDATA:path.join(folder,'different')}}],
    ]) {
      const handlers=new Map();
      registerAutomaticUpdates({handle:(key,fn)=>handlers.set(key,fn)},{
        isPackaged,getPath:()=>path.join(folder,'Friendly Chat.exe'),
      },{runtime});
      assert.equal(await handlers.get('update-auto-supported')(),false);
    }
    for(const platform of ['win32','linux','darwin']) {
      const handlers=new Map();
      const calls=[];
      const name=platform==='win32'?'Friendly.Chat.Setup.2.0.0.exe':'Friendly.Chat-2.0.0.AppImage';
      const asset={name,browser_download_url:github+name,digest};
      let body=payload;
      let downloadStatus=200;
      let launchFails=false;
      let finalUrl='';
      registerAutomaticUpdates({handle:(key,fn)=>handlers.set(key,fn)},{
        isPackaged:true,getPath:()=>path.join(folder,'Friendly Chat.exe'),getVersion:()=> '1.0.0',
        relaunch:options=>calls.push(options),quit:()=>calls.push('quit'),
      },{
        runtime:{platform,arch:'x64',env:{APPIMAGE:appImage,LOCALAPPDATA:folder},argv:['electron','--fixture']},
        fetchImpl:async url=>url.startsWith('https://api.github.com')
          ? Response.json({tag_name:'v2.0.0',assets:[asset]})
          : Object.defineProperty(new Response(body,{status:downloadStatus}),'url',{value:finalUrl}),
        spawnInstaller:(file,args,options)=>{
          assert.deepEqual(args,['/S','--updated','--force-run']);
          assert.deepEqual(options,{detached:true,stdio:'ignore',windowsHide:true});
          try { assert.deepEqual(fs.readFileSync(file),payload); }
          finally { fs.rmSync(path.dirname(file),{recursive:true,force:true}); }
          const child=new EventEmitter();
          child.unref=()=>calls.push('setup');
          queueMicrotask(()=>launchFails ? child.emit('error',new Error('Could not launch setup')) : child.emit('spawn'));
          return child;
        },
        defer:callback=>callback(),
      });
      const prepare=version=>handlers.get('update-auto-prepare')(null,version);
      const install=(version,apply)=>handlers.get('update-auto-install')(null,version,apply);
      assert.equal(await handlers.get('update-auto-supported')(),platform!=='darwin');
      if(platform==='darwin') {
        assert.match((await prepare('2.0.0')).error,/unavailable/);
        continue;
      }
      assert.match((await install('2.0.0',true)).error,/matching update/);
      assert.match((await prepare('3.0.0')).error,/release has changed/);
      downloadStatus=404;
      assert.match((await prepare('2.0.0')).error,/download failed/);
      downloadStatus=200;
      finalUrl='https://invalid.test/installer';
      assert.match((await prepare('2.0.0')).error,/unexpected update download host/i);
      finalUrl='';
      body=Buffer.from('corrupt');
      assert.match((await prepare('2.0.0')).error,/checksum/);
      body=payload;
      asset.digest='';
      assert.match((await prepare('2.0.0')).error,/verified installer/);
      asset.digest=digest;
      finalUrl=github+name;
      assert.deepEqual(await prepare('2.0.0'),{ready:true});
      assert.match((await prepare('2.0.0')).error,/already running/);
      assert.match((await install('3.0.0',true)).error,/matching update/);
      assert.deepEqual(await install('2.0.0',false),{cancelled:true});
      assert.deepEqual(await prepare('2.0.0'),{ready:true});
      assert.equal(calls.length,0);
      if(platform==='linux') assert.equal(fs.readFileSync(appImage,'utf8'),'old installer');
      if(platform==='win32') {
        launchFails=true;
        assert.match((await install('2.0.0',true)).error,/Could not launch setup/);
        launchFails=false;
        assert.deepEqual(await prepare('2.0.0'),{ready:true});
      }
      assert.deepEqual(await install('2.0.0',true),{installing:true});
      assert.match((await prepare('2.0.0')).error,/already running/);
      if(platform==='linux') {
        assert.deepEqual(fs.readFileSync(appImage),payload);
        assert.deepEqual(calls,[{execPath:fs.realpathSync(appImage),args:['--fixture']},'quit']);
      } else {
        assert.deepEqual(calls,['setup','quit']);
      }
    }
  } finally {
    fs.rmSync(folder,{recursive:true,force:true});
  }
});
