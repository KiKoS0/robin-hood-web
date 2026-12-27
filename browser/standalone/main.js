import {install} from '../d3d8-bridge.js';
import {createDevice} from '../d3d8-device.js';
import {installSaves} from '../saves.js';
import {loadStartup} from './assets.js';
import {texturePack, textureUrls} from './hd.js';
import {createOcclusion} from './ao.js';
import {createShadowMap} from './shadow-map.js';
import {installMovies} from './movies.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const temporary = params.get('saves') === 'temporary';
const custom = ['scale','msaa','af','hd','wide','cinematic','ao','shadows'].some(key=>params.has(key));
const fail = error => {
  console.error(error);
  $('status').hidden=false;
  $('status').textContent=error.message || String(error);
};

function preference(id, fallback) {
  const control=$(id), key=`robin.${id}`;
  const field=control.type==='checkbox'?'checked':'value';
  control[field]=fallback;
  if(temporary)return;
  try {
    const saved=localStorage.getItem(key);
    if(saved!==null)control[field]=field==='checked'?saved==='true':saved;
  } catch {}
  control.onchange=()=>{try { localStorage.setItem(key,String(control[field])); } catch {}};
}
preference('enhanced',true);
preference('aspect','auto');
preference('skipMovies',false);
preference('fps',false);
if(params.has('movies')||temporary) {
  $('skipMovies').checked=params.get('movies')!=='1';
  $('skipMovies').disabled=$('skipMovies').checked;
}
$('quality').hidden=custom;
if(custom) {
  $('aspect').value=params.get('wide')==='1'?'wide':'classic';
  $('aspect').disabled=true;
  $('qualityNote').textContent='The graphics options in this link set the aspect ratio.';
}
$('settings').onclick=()=>$('options').showModal();
$('notices').onclick=()=>$('credits').showModal();
$('backup').hidden=temporary;
$('retry').onclick=()=>location.reload();
$('full').onclick=()=>$('player').requestFullscreen().catch(fail);
function graphics(m) {
  const config=custom?params:new URLSearchParams($('enhanced').checked?'wide=1&scale=3&msaa=4&af=16&hd=1&ao=1&cinematic=1':'');
  if(!custom && $('aspect').value!=='auto')config.set('wide',$('aspect').value==='wide'?'1':'0');
  m.robinCinematic=config.get('cinematic')==='1';
  if(config.get('hd')==='1')m.robinHD=texturePack(m.robinCinematic);
  m.robinAmbient=config.get('ao')==='1';
  m.robinShadows=config.get('shadows')==='1';
  if(config.get('shadows')==='map')m.robinShadowMap=createShadowMap;
  if(m.robinAmbient||m.robinShadows||m.robinShadowMap||m.robinCinematic)m.robinAO=createOcclusion;
  m.robinWide=config.get('wide')==='1';
  const scale=Number(config.get('scale')),samples=Number(config.get('msaa')),af=Number(config.get('af'));
  m.robinAnisotropy=[4,8,16].includes(af)?af:1;
  m.robinCreateOwnedDevice=options=>createDevice({...options,scale:[2,3,4].includes(scale)?scale:1,
    samples:[2,4].includes(samples)?samples:0});
}

async function init() {
  if (!globalThis.WebAssembly?.Suspending || !WebAssembly.promising || !globalThis.DecompressionStream) {
    throw Error('This browser can’t load the game. Try the latest desktop Chrome or Edge.');
  }
  const probe=document.createElement('canvas').getContext('webgl2');
  if (!probe) throw Error('WebGL 2 is unavailable. Enable hardware acceleration and restart your browser.');
  probe.getExtension('WEBGL_lose_context')?.loseContext();
  const m = await loadStartup({canvas:$('canvas'), printErr:console.error,
    paceToDisplay:navigator.userAgent.includes('Firefox/')}, fraction => {
    if ($('progress').hidden) return;
    $('message').textContent=`Preparing the camp… ${Math.floor(fraction*100)}%`;
    $('progress').value=fraction;
  });
  window.Module=m;
  install(m);
  installMovies(m);
  m.loadingScene=loading=>{
    if(loading)$('status').textContent='Loading scene…';
    if($('status').textContent==='Loading scene…')$('status').hidden=!loading;
  };
  const download=$('download'), note=$('downloadNote');
  let transfer;
  download.disabled=!globalThis.caches;
  if(download.disabled)note.textContent='This browser can’t store game files here.';
  download.onclick=async()=>{
    if(transfer) {
      download.disabled=true;
      transfer.abort();
      return;
    }
    transfer=new AbortController();
    download.textContent='Pause download';
    note.textContent='Checking saved files…';
    try {
      const textures=await textureUrls(transfer.signal);
      await m.downloadGame(textures,transfer.signal,(done,total)=>{
        note.textContent=`${done} of ${total} files saved. Keep this tab open.`;
      });
      download.textContent='Download complete';
      download.disabled=true;
      note.textContent='Game files saved in this browser. You still need a connection to open the player.';
    } catch(error) {
      download.disabled=false;
      download.textContent='Resume download';
      if(transfer.signal.aborted)note.textContent='Paused. Completed files stay in this browser.';
      else if(error.name==='QuotaExceededError')note.textContent='Not enough browser storage. Free some space and resume.';
      else note.textContent='Download interrupted. Check your connection and browser storage, then resume.';
    } finally {
      transfer=null;
    }
  };
  for(const dialog of document.querySelectorAll('dialog')) {
    dialog.onclose=()=>{
      if(m.running && !m.robinMoviePlaying)$('canvas').focus({preventScroll:true});
    };
  }
  window.start=async()=>{
    if(m.running)return;
    graphics(m);
    m.running=true;
    if(m.robinWide)$('canvas').parentElement.classList.add('wide');
    $('camp').hidden=true;
    $('play').disabled=$('load').disabled=$('enhanced').disabled=$('aspect').disabled=true;
    if(!custom)$('qualityNote').textContent=`Playing in ${m.robinWide?'16:9':'4:3'}. Reload to change graphics or aspect ratio.`;
    $('capture').hidden=false;
    $('quality').title='Choose graphics before starting the game';
    $('saveHelp').textContent='Save and load in the game menu. Reload the page to import or delete slots.';
    $('slots').querySelectorAll('button').forEach(button=>button.remove());
    $('canvas').focus({preventScroll:true});
    let last=performance.now(), frames=0;
    const timer=setInterval(()=>{
      const now=performance.now(), next=m.robinFrameStats.swaps||0;
      $('rate').textContent=Math.round((next-frames)*1000/(now-last));
      frames=next; last=now;
    },1000);
    try {
      await m._run_game();
      $('message').textContent='Game closed.';
    } catch(error) {
      console.error(error);
      $('message').textContent=`The game stopped: ${error.message || error}`;
    } finally {
      clearInterval(timer);
      $('rate').textContent='';
      $('status').hidden=true;
      $('capture').hidden=true;
      $('camp').hidden=$('message').hidden=$('retry').hidden=false;
      $('play').hidden=true;
      document.exitPointerLock();
    }
  };
  const saveError=error=>{ $('storage').textContent=error.message; };
  const saves=installSaves(window,{standalone:m,temporary,status:(text,value)=>{
    if(!value) {
      $('storage').textContent=text;
      $('library').title=text;
      $('count').hidden=false;
      $('count').textContent='!';
      return;
    }
    const slots=value.files.filter(file=>/^Game/i.test(file.name));
    $('count').hidden=!slots.length;
    $('count').textContent=slots.length;
    $('library').title='';
    $('slots').replaceChildren();
    for(const file of slots) {
      const row=document.createElement('div');
      row.className='slot';
      const name=`Slot ${file.name.slice(4,6)}`;
      row.textContent=name;
      if(!m.running) {
        const remove=document.createElement('button');
        remove.textContent='Delete';
        remove.setAttribute('aria-label',`Delete ${name}`);
        remove.onclick=async()=>{
          if(!confirm(`Delete ${name} from this browser? This cannot be undone.`))return;
          try { await saves.import({...value,files:value.files.filter(f=>f!==file)}); }
          catch(error){saveError(error);}
        };
        row.append(remove);
      }
      $('slots').append(row);
    }
    $('save').disabled=!value.files.length;
    $('storage').textContent=temporary?'Temporary session. Saves will disappear on reload.':slots.length?'Stored in this browser.':'No saved games yet.';
  }});
  await saves.ready;
  $('library').onclick=()=>$('saves').showModal();
  $('capture').onclick=async()=>{
    $('canvas').focus();
    try { await $('canvas').requestPointerLock(); } catch(error) { fail(error); }
  };
  document.addEventListener('pointerlockchange',()=>{
    const label=document.pointerLockElement ? 'Escape to release' : 'Capture mouse';
    $('capture').setAttribute('aria-label',label);
    $('capture').querySelector('span').textContent=label;
  });
  $('play').onclick=()=>window.start().catch(fail);
  $('load').onclick=()=>$('file').click();
  $('file').onchange=async()=>{
    if (!$('file').files.length) return;
    try {
      const value=JSON.parse(await $('file').files[0].text());
      if (!saves.temporary && !confirm('Replace your browser saves with this backup?')) return;
      await saves.import(value);
      $('storage').textContent='Backup imported. Choose Load Game after starting.';
    } catch(error){saveError(error);} finally { $('file').value=''; }
  };
  $('save').onclick=async()=>{
    try {
      const a=document.createElement('a');
      a.href=URL.createObjectURL(new Blob([JSON.stringify(await saves.export())],{type:'application/json'}));
      a.download='robin-saves.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    } catch(error){saveError(error);}
  };
  $('play').disabled=$('library').disabled=false;
  $('progress').hidden=$('message').hidden=true;
  $('play').hidden=false;
}
init().catch(error=>{
  console.error(error);
  $('progress').hidden=true;
  $('message').textContent=error.message;
  $('retry').hidden=false;
});
