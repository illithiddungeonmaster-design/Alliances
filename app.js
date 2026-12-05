(function(){
'use strict';
/* ---------- constants ---------- */
/* Game settings. These start as the defaults for new lobbies (fetched from /api/config) and are replaced by the
   lobby's own settings as soon as a lobby is open, so older lobbies keep the rules they were created with. */
var SIZE=20, AP_MIN=18*60, WIN_END=22*60+15, LOOT=false, GEO=false, CAVES=false, START_STABILITY=3, EXTEND_COST=2, TEXTMAX=300;
function setCfg(c){SIZE=c.size;AP_MIN=c.apAt;WIN_END=c.winEnd;LOOT=!!c.loot;GEO=!!c.geo;CAVES=!!c.caves}
function toTime(m){return String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0')}
function fromTime(v){var q=String(v||'').split(':');return q.length<2||q[0]===''||q[1]===''?NaN:+q[0]*60+ +q[1]}
function fmtClock(m){var h=Math.floor(m/60),mm=m%60;return ((h+11)%12+1)+':'+String(mm).padStart(2,'0')+' '+(h<12?'am':'pm')}
var TZS=[['America/Chicago','Central US (Chicago)'],['America/New_York','Eastern US (New York)'],['America/Denver','Mountain US (Denver)'],['America/Los_Angeles','Pacific US (Los Angeles)'],['UTC','UTC'],['Europe/London','United Kingdom (London)'],['Europe/Berlin','Central Europe (Berlin)'],['Asia/Kolkata','India (Kolkata)'],['Asia/Tokyo','Japan (Tokyo)'],['Australia/Sydney','Australia (Sydney)']];
var DEFAULT_TZ='America/Chicago';
var ALPHA='ABCDEFGHJKMNPQRSTUVWXYZ23456789';
var dn=null; try{dn=new Intl.DisplayNames(['en'],{type:'region'})}catch(e){}
function cname(cc){try{return (dn&&dn.of(cc))||cc}catch(e){return cc}}
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function colL(i){return i<26?String.fromCharCode(65+i):'A'+String.fromCharCode(65+i-26)}
function coord(x,y){return colL(x)+(y+1)}
var skew=0;
function now(){return Date.now()+skew}

/* ---------- codes ---------- */
function normCode(s){return String(s||'').toUpperCase().replace(/[^A-Z0-9]/g,'')}
function fmtCode(s){return (s.match(/.{1,5}/g)||[]).join('-')}
function validChars(n){return n.split('').every(function(c){return ALPHA.indexOf(c)>=0})}

/* ---------- time helpers (the game runs in its own time zone) ---------- */
var fmtCache={};
function parts(ms,tz){
  var f=fmtCache[tz]; if(!f) f=fmtCache[tz]=new Intl.DateTimeFormat('en-US',{timeZone:tz,hourCycle:'h23',year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',second:'numeric'});
  var o={}; f.formatToParts(ms).forEach(function(p){if(p.type!=='literal')o[p.type]=+p.value});
  if(o.hour===24)o.hour=0; return o;
}
function dayIdx(ms,tz){var p=parts(ms,tz);return Math.floor(Date.UTC(p.year,p.month-1,p.day)/864e5)}
function minsOf(ms,tz){var p=parts(ms,tz);return p.hour*60+p.minute+p.second/60}
function grantDay(ms,tz){return dayIdx(ms,tz)-(minsOf(ms,tz)<AP_MIN?1:0)}
function wallToEpoch(day,mins,tz){var base=day*864e5+mins*6e4,t=base;for(var i=0;i<3;i++){var p=parts(t,tz);t+=base-Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second)}return t}
function windowInfo(ms,tz){
  var d=dayIdx(ms,tz),m=minsOf(ms,tz);
  if(m>=AP_MIN&&m<WIN_END) return {open:true,closeAt:wallToEpoch(d,WIN_END,tz),nextAp:wallToEpoch(d+1,AP_MIN,tz)};
  var next=m<AP_MIN?wallToEpoch(d,AP_MIN,tz):wallToEpoch(d+1,AP_MIN,tz);
  return {open:false,opensAt:next,nextAp:next};
}
function tzAbbr(tz,ms){try{var p=new Intl.DateTimeFormat('en-US',{timeZone:tz,timeZoneName:'short'}).formatToParts(ms).find(function(x){return x.type==='timeZoneName'});return p?p.value:tz}catch(e){return tz}}
function hms(ms){var s=Math.max(0,Math.floor(ms/1000)),h=Math.floor(s/3600),m=Math.floor(s%3600/60);s%=60;return h+':'+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0')}
function timeIn(ms,tz){return new Date(ms).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',timeZone:tz})}
function stamp(ms){return new Date(ms).toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})}
function dist(a,b){return Math.max(Math.abs(a.x-b.x),Math.abs(a.y-b.y))}

/* ---------- app state ---------- */
var session=null;      /* {lobby, p, m, entered} */
var st=null;           /* what the server lets this viewer see */
var version=0,loaded=false,notFound=false,offline=false,rateLimited=false,busy=false,pollTimer=null,pollGen=0;
var tab=null,filter='all',zoom=false,sel=null,armed=null,armTimer=null,note=null,lastSeen=null,lastKey='';
var lobbyTz=null,codeText='',codeErr=null,fresh=null,codesOpen=false,createErr=null;
var chatCache={},chatTop=0,chatMore=false,chatInit=false;
var viewLayer=null,lastMyLayer=0,form=null,lastCfgKey='',conv='g',chatDraft='',chatSeen={},chatKey='',chatForce=false,groupOpen=false,grpDraft='',grpSel={},sideStale=false,lastPointer=0;
function resetUi(){chatCache={};chatTop=0;chatMore=false;chatInit=false;viewLayer=null;lastMyLayer=0;form=null;lastCfgKey='';conv='g';chatDraft='';chatSeen={};chatKey='';groupOpen=false;grpDraft='';grpSel={};sideStale=false}
var elStatus=document.getElementById('status'),elBoard=document.getElementById('boardPanel'),elSide=document.getElementById('side');

function lsGet(k){try{return localStorage.getItem(k)}catch(e){return null}}
function lsSet(k,v){try{if(v==null)localStorage.removeItem(k);else localStorage.setItem(k,v)}catch(e){}}
function savedMap(){try{return JSON.parse(lsGet('alliances:codes')||'{}')||{}}catch(e){return {}}}
function saveCodes(lobby,patch){
  var m=savedMap(),e=m[lobby]||{};
  Object.keys(patch).forEach(function(k){if(patch[k]==null)delete e[k];else e[k]=patch[k]});
  if(e.p||e.m)m[lobby]=e;else delete m[lobby];
  lsSet('alliances:codes',JSON.stringify(m));
}

/* ---------- talking to the server ---------- */
async function api(method,path,body){
  var h={'Content-Type':'application/json'};
  if(session&&session.p)h['X-Player-Code']=session.p;
  if(session&&session.m)h['X-Master-Code']=session.m;
  var r=await fetch(path,{method:method,headers:h,body:body?JSON.stringify(body):undefined,cache:'no-store'});
  var ts=r.headers.get('X-Server-Time'); if(ts)skew=+ts-Date.now();
  if(r.status===304)return {notModified:true};
  var j={};try{j=await r.json()}catch(e){}
  if(!r.ok){var err=new Error(j.error||'Something went wrong.');err.status=r.status;throw err}
  return j;
}
/* Messages arrive in pieces (the latest page first, then only what is new), so they are collected here. */
function chatList(groups){
  var g={};groups.forEach(function(x){g['u'+x.id]=1});
  return Object.keys(chatCache).map(function(k){return chatCache[k]}).filter(function(m){return m.s.charAt(0)!=='u'||g[m.s]}).sort(function(a,b){return a.id-b.id});
}
function mergeChat(c){
  c.msgs.forEach(function(m){chatCache[m.id]=m});
  if(c.top>chatTop)chatTop=c.top;
  if(!chatInit&&c.more!==undefined){chatMore=!!c.more;chatInit=true}
  return {msgs:chatList(c.groups),groups:c.groups};
}
function apply(v){
  version=v.version;
  if(v.cfg)setCfg(v.cfg);
  var s={code:v.code,phase:v.phase,tz:v.tz,winner:v.winner,players:{},jury:{},log:v.log,me:v.me,isMaster:v.isMaster,host:v.host||null,terrain:v.terrain||null,cave:v.cave||null,chat:v.chat?mergeChat(v.chat):null};
  var ml=v.mine?v.mine.layer||0:0;if(ml!==lastMyLayer){lastMyLayer=ml;viewLayer=null}
  var ck=JSON.stringify(v.cfg);if(ck!==lastCfgKey){lastCfgKey=ck;form=null}
  if(v.me&&session&&chatKey!==session.lobby+':'+v.me){chatKey=session.lobby+':'+v.me;try{chatSeen=JSON.parse(lsGet('alliances:chat:'+chatKey)||'{}')||{}}catch(e){chatSeen={}}}
  Object.keys(v.players).forEach(function(c){s.players[c]=Object.assign({},v.players[c])});
  if(v.me&&v.mine&&s.players[v.me])Object.assign(s.players[v.me],v.mine);
  if(v.me&&v.myVote)s.jury[v.me]=v.myVote;
  st=s;loaded=true;notFound=false;offline=false;
  if(session){
    if(session.p&&v.codes.player==='invalid'){session.p=null;saveCodes(session.lobby,{p:null});if(session.entered)codeErr='That player code does not match any country in lobby '+session.lobby+'.'}
    if(session.m&&v.codes.master==='invalid'){session.m=null;saveCodes(session.lobby,{m:null});if(session.entered)codeErr='That master code does not match lobby '+session.lobby+'.'}
    session.entered=false;
  }
}
/* Polling is the main request cost on Cloudflare's free plan (100,000 Functions requests per day),
   so it slows right down whenever nothing can change: orders only happen during the daily action window. */
function pollDelay(){
  var base;
  if(offline)base=10000;
  else if(!st||st.phase==='lobby')base=5000;
  else if(st.phase==='over')base=60000;
  else base=windowInfo(now(),st.tz).open?3000:30000;
  if(tab==='chat'&&st&&st.me&&st.chat&&!document.hidden)base=Math.min(base,4000);
  return document.hidden?Math.max(base*3,30000):base;
}
function schedulePoll(delay){
  clearTimeout(pollTimer);var gen=pollGen;
  pollTimer=setTimeout(function(){if(gen===pollGen)poll()},delay);
}
async function poll(force){
  if(!session)return;
  var gen=pollGen,lobby=session.lobby;
  try{
    var wantHost=tab==='master'&&st&&st.isMaster;
    var q='?since='+(force?0:version)+'&ca='+chatTop+(wantHost?'&host=1':'');
    var r=await api('GET','/api/lobbies/'+lobby+q);
    if(gen!==pollGen)return;
    rateLimited=false;
    if(!r.notModified){apply(r);render()}else if(offline){offline=false;render()}
  }catch(e){
    if(gen!==pollGen)return;
    if(e.status===404){loaded=true;notFound=true;st=null;render();return}
    if(e.status===429){rateLimited=true;note={ok:false,text:e.message};render();schedulePoll(60000);return}
    if(!offline){offline=true;render()}
  }
  schedulePoll(rateLimited?60000:pollDelay());
}
async function openLobby(lobby,opts){
  opts=opts||{};pollGen++;clearTimeout(pollTimer);
  var sv=savedMap()[lobby]||{};
  session={lobby:lobby,p:opts.p||sv.p||null,m:opts.m||sv.m||null,entered:!!opts.entered};
  if(opts.p)saveCodes(lobby,{p:opts.p});if(opts.m)saveCodes(lobby,{m:opts.m});
  st=null;version=0;loaded=false;notFound=false;tab=null;sel=null;note=null;armed=null;lastSeen=null;fresh=null;codeErr=null;resetUi();
  lsSet('alliances:last',lobby);
  render();
  await poll(true);
}
function leaveView(){
  pollGen++;clearTimeout(pollTimer);
  session=null;st=null;loaded=false;note=null;fresh=null;codeErr=null;tab=null;lsSet('alliances:last',null);render();
}
async function handleCode(text){
  var n=normCode(text);codeErr=null;note=null;
  if([5,15,20].indexOf(n.length)<0||!validChars(n)){
    codeErr='That code is not valid. Lobby codes have 5 characters, player codes 15 and master codes 20. The letters I, L and O and the digits 0 and 1 are never used.';
    render();return;
  }
  codeText='';
  await openLobby(n.slice(0,5),n.length===15?{p:n,entered:true}:n.length===20?{m:n,entered:true}:{});
}
async function createLobby(tz){
  busy=true;createErr=null;render();
  try{
    var r=await api('POST','/api/lobbies',{tz:tz});
    var master=normCode(r.master);busy=false;
    await openLobby(r.lobby,{m:master});
    fresh={kind:'master',code:fmtCode(master)};render();return;
  }catch(e){createErr=e.message||'Could not create a lobby.'}
  busy=false;render();
}

/* ---------- rendering ---------- */
function alives(){return Object.keys(st.players).filter(function(c){return st.players[c].alive})}
function surf(q){return q.x!=null&&!q.u&&q.layer!==1}      /* standing on the surface, so everyone can see where */
function occupied(x,y){return alives().some(function(c){var q=st.players[c];return surf(q)&&q.x===x&&q.y===y})}
var TNAME={M:'mountain',O:'ocean',E:'cave entrance','.':'plain'};
var WHY={edge:'edge of the map',rock:'solid rock',ocean:'ocean',occupied:'occupied'};
function terrainAt(x,y){return st&&st.terrain?st.terrain[y*SIZE+x]:'.'}
function underground(){var me=st&&st.me,p=me&&st.players[me];return !!(p&&p.alive&&st.phase==='running'&&p.layer===1&&st.cave)}
function layerView(){return underground()?(viewLayer||'cave'):'surface'}
/* what stepping onto a square would cost, and whether it is allowed */
function moveInfo(p,nx,ny){
  if(nx<0||ny<0||nx>=SIZE||ny>=SIZE)return {ok:false,why:'edge'};
  var k=ny*SIZE+nx;
  if(p.layer===1&&st.cave){
    if(st.cave.t[k]==='#')return {ok:false,why:'rock'};
    var occ=Object.keys(st.cave.p).some(function(c){var q=st.cave.p[c];return q.x===nx&&q.y===ny});
    return occ?{ok:false,why:'occupied'}:{ok:true,cost:1,name:st.cave.t[k]==='X'?'cave exit':'passage'};
  }
  var tc=terrainAt(nx,ny);
  if(tc==='O')return {ok:false,why:'ocean'};
  if(occupied(nx,ny))return {ok:false,why:'occupied'};
  return {ok:true,cost:(tc==='M'||tc==='E')?2:1,name:TNAME[tc]};
}
function moveLabel(dirName,nx,ny,mi){return 'Move '+dirName+(mi.ok?' to '+coord(nx,ny)+' ('+mi.name+(mi.cost>1?', '+mi.cost+' AP':'')+')':' ('+WHY[mi.why]+', blocked)')}
function chip(cc,me){return '<span class="chip"><i class="flag f-'+cc+'"></i>'+esc(cname(cc))+(me&&cc===me?' (you)':'')+'</span>'}

function statusHTML(){
  var h='';
  if(!session)return '<div class="pill"><b>Welcome</b><small>Create a lobby, or enter a code to join one.</small></div>';
  h+='<div class="pill"><small>Lobby</small><b class="mono" style="letter-spacing:.1em">'+esc(session.lobby)+'</b><button class="btn small" data-act="refresh" data-fid="refresh">Refresh</button><button class="btn small" data-act="leave-view" data-fid="leave-view">Switch lobby</button></div>';
  if(offline)h+='<div class="pill closed"><b>Offline</b><small>Cannot reach the server. Retrying.</small></div>';
  if(!loaded)return h+'<div class="pill"><small>Connecting to the game</small></div>';
  if(!st)return h+'<div class="pill closed"><b>Not found</b></div>';
  if(st.phase==='lobby')h+='<div class="pill"><b>Lobby</b><small>'+Object.keys(st.players).length+' joined</small></div>';
  else if(st.phase==='over')h+='<div class="pill over"><b>Game over</b>'+(st.winner?'<small>'+esc(cname(st.winner))+' won</small>':'')+'</div>';
  else h+='<div class="pill"><b>Live</b><small>'+alives().length+' of '+Object.keys(st.players).length+' countries in play</small></div>';
  var t=now(),w=windowInfo(t,st.tz),ab=tzAbbr(st.tz,t),d=dayIdx(t,st.tz);
  var s1=wallToEpoch(d,AP_MIN,st.tz),s2=wallToEpoch(d,WIN_END,st.tz);
  var local=timeIn(s1,undefined)!==timeIn(s1,st.tz)?' Your clock: '+timeIn(s1)+' to '+timeIn(s2)+'.':'';
  if(st.phase==='running')h+='<div class="pill '+(w.open?'open':'closed')+'"><span class="dot"></span><b>'+(w.open?'Action window open':'Action window closed')+'</b><span class="mono" data-bind="winclock">'+(w.open?'closes in '+hms(w.closeAt-t):'opens in '+hms(w.opensAt-t))+'</span></div>';
  h+='<div class="pill"><small>+1 AP daily at '+fmtClock(AP_MIN)+' '+ab+'. Action window '+fmtClock(AP_MIN)+' to '+fmtClock(WIN_END)+' '+ab+'.'+esc(local)+'</small></div>';
  return h;
}
function tickStatus(){
  if(!st||st.phase!=='running')return;
  var t=now(),w=windowInfo(t,st.tz),a=document.querySelector('[data-bind="winclock"]');
  if(a)a.textContent=w.open?'closes in '+hms(w.closeAt-t):'opens in '+hms(w.opensAt-t);
  var b=document.querySelector('[data-bind="apclock"]');if(b)b.textContent=hms(w.nextAp-t);
}

function boardHTML(){
  var me=st&&st.me,p=me&&st.players[me],inPlay=!!(p&&p.alive&&st.phase==='running'&&p.lives!=null);
  var under=underground(),cave=layerView()==='cave',act=inPlay&&(under?cave:true);
  var occ={},wreck={};
  if(cave){Object.keys(st.cave.p).forEach(function(c){var q=st.cave.p[c];occ[q.y*SIZE+q.x]=c});occ[p.y*SIZE+p.x]=me}
  else if(st&&st.phase!=='lobby'){Object.keys(st.players).forEach(function(c){var q=st.players[c];if(!surf(q))return;if(q.alive)occ[q.y*SIZE+q.x]=c;else wreck[q.y*SIZE+q.x]=c})}
  var open=st&&st.phase==='running'&&windowInfo(now(),st.tz).open,canMove=act&&open&&!busy;
  var g='<div class="lab"></div>';for(var x=0;x<SIZE;x++)g+='<div class="lab">'+colL(x)+'</div>';
  for(var y=0;y<SIZE;y++){
    g+='<div class="lab">'+(y+1)+'</div>';
    for(x=0;x<SIZE;x++){
      var k=y*SIZE+x,c=occ[k],cls='cell',inner='',tag='div',attrs='';
      if(cave){var ch=st.cave.t[k];cls+=' '+(ch==='?'?'c-U':ch==='#'?'c-R':ch==='X'?'c-X':'c-P');if(ch==='X')attrs=' title="'+coord(x,y)+' cave exit"'}
      else{var tc=terrainAt(x,y);if(tc!=='.'){cls+=' t-'+tc;attrs=' title="'+coord(x,y)+' '+TNAME[tc]+'"'}}
      var d=act?Math.max(Math.abs(x-p.x),Math.abs(y-p.y)):99;
      if(act&&d<=p.reach&&d>0)cls+=' rng';
      if(c){
        var tn='nation f-'+c+(c===me?' me':'')+(c===sel?' sel':'')+(act&&c!==me&&d<=p.reach?' hot':'');
        inner='<span class="'+tn+'" role="img" aria-label="'+esc(cname(c))+' at '+coord(x,y)+(c===me?' (you)':'')+'" title="'+esc(cname(c))+' · '+coord(x,y)+'"></span>';
      }else{
        if(wreck[k])inner='<span class="wreck" title="Fallen: '+esc(cname(wreck[k]))+'" aria-hidden="true">×</span>';
        if(canMove&&d===1){var mi=moveInfo(p,x,y);if(mi.ok&&p.ap>=mi.cost){tag='button';cls+=' mv';attrs=' data-act="move" data-dx="'+(x-p.x)+'" data-dy="'+(y-p.y)+'" data-fid="cell-'+x+'-'+y+'" aria-label="Move to '+coord(x,y)+' ('+mi.name+(mi.cost>1?', '+mi.cost+' AP':'')+')"'}}
      }
      g+='<'+tag+' class="'+cls+'"'+attrs+'>'+inner+'</'+tag+'>';
    }
  }
  var h='<div class="panel-head"><h2>'+(cave?'Caves':'Map')+'</h2><div class="row">';
  if(under)h+='<div class="seg" role="group" aria-label="Map layer"><button data-act="layer" data-v="cave" data-fid="ly-cave" aria-pressed="'+cave+'">Caves</button><button data-act="layer" data-v="surface" data-fid="ly-surf" aria-pressed="'+!cave+'">Surface</button></div>';
  h+='<div class="seg" role="group" aria-label="Map size"><button data-act="zoom" data-v="0" aria-pressed="'+(!zoom)+'">Fit</button><button data-act="zoom" data-v="1" aria-pressed="'+zoom+'">Large</button></div></div></div>';
  if(under&&!cave)h+='<div class="notice info" style="margin-bottom:8px">You are underground. This is the surface, for looking only. You cannot target anything here. Switch back to Caves to act.</div>';
  h+='<div class="boardscroll'+(zoom?' zoom':'')+'"><div class="board" style="--n:'+SIZE+'" role="group" aria-label="'+SIZE+' by '+SIZE+(cave?' cave':'')+' map, columns A to '+colL(SIZE-1)+', rows 1 to '+SIZE+'">'+g+'</div></div>';
  h+='<div class="legend">';
  if(act)h+='<span><i class="key me"></i>You</span><span><i class="key rng"></i>Your reach</span>'+(cave?'':'<span><i class="key hot"></i>Country in your reach</span>')+(canMove?'<span><i class="key mv"></i>Click to move</span>':'');
  if(cave)h+='<span><i class="key cp"></i>Passage</span><span><i class="key cr"></i>Rock</span><span><i class="key cx"></i>Cave exit (climb out, 1 AP)</span><span><i class="key cu"></i>Not explored</span>';
  else{
    if(GEO)h+='<span><i class="key mtn"></i>Mountain (2 AP to enter)</span><span><i class="key sea"></i>Ocean (no entry)</span>';
    if(CAVES)h+='<span><i class="key ent"></i>Cave entrance (2 AP to enter)</span>';
    h+='<span>× Fallen country</span>';
  }
  h+='</div>';
  h+='<p class="fogline">'+(cave?'Underground you only see countries within your reach. Squares you have explored stay on your map. Nobody on the surface can see this map.':'You can see where every country on the surface is. Stability, action points, reach and orders stay private to each player.')+'</p>';
  if(st&&st.phase==='lobby')h+='<div class="notice info" style="margin-top:10px">Countries are placed on random squares when the host starts the game.'+(GEO||CAVES?' The map is generated at that moment.':'')+'</div>';
  return h;
}

function shields(n){var h='';for(var i=0;i<START_STABILITY;i++)h+='<svg class="shield'+(i<n?' on':'')+'" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l7.5 2.8v6c0 4.8-3.2 8.6-7.5 10.2-4.3-1.6-7.5-5.4-7.5-10.2v-6z"/></svg>';return h}

function whereText(p){
  if(!p.alive)return p.layer===1?'Collapsed in the caves':'Collapsed at '+coord(p.x,p.y);
  if(p.layer===1)return 'Underground at '+coord(p.x,p.y)+(st.cave&&st.cave.t[p.y*SIZE+p.x]==='X'?' (cave exit)':'');
  var tn=terrainAt(p.x,p.y);return 'Square '+coord(p.x,p.y)+(tn==='M'?' (mountain)':tn==='E'?' (cave entrance)':'');
}
function mineHTML(me){
  var p=st.players[me],w=windowInfo(now(),st.tz);
  var h='<div class="panel mine"><div class="mine-top"><i class="bigflag f-'+me+'" role="img" aria-label="Your flag"></i><div><h2>'+esc(cname(me))+'</h2><div class="where mono">'+whereText(p)+'</div></div></div>';
  if(p.alive&&p.lives!=null){
    h+='<div class="stats"><div class="stat"><div class="k">Stability</div><div class="hearts" role="img" aria-label="'+p.lives+' of '+START_STABILITY+' stability">'+shields(p.lives)+'</div></div>';
    h+='<div class="stat"><div class="k">Action points</div><div class="v">'+p.ap+'</div></div>';
    h+='<div class="stat"><div class="k">Reach</div><div class="v">'+p.reach+'</div></div></div>';
    if(st.phase==='running')h+='<p class="private-note">Next +1 AP in <span class="mono" data-bind="apclock">'+hms(w.nextAp-now())+'</span>. Only you can see these numbers.</p>';
  }else if(!p.alive)h+='<div class="notice info">Your country has collapsed, but you still have a say. Use the Orders tab to vote on who receives bonus AP.</div>';
  return h+'</div>';
}

function ordersHTML(me){
  var p=st.players[me],t=now(),w=windowInfo(t,st.tz),h='<div class="stack">';
  if(st.phase==='over')return '<div class="empty">The game is over.</div>';
  if(!p.alive){
    var vote=st.jury[me];
    h+='<div><h3>Council vote</h3><p class="private-note">Each day the country with the most council votes receives +1 AP at '+fmtClock(AP_MIN)+'. A tie gives nobody the point. Votes reset daily and nobody sees how you voted. You can also talk with the other fallen countries in the Chat tab.</p></div>';
    if(note)h+='<div class="notice '+(note.ok?'good':'bad')+'" role="status">'+esc(note.text)+'</div>';
    h+='<ul class="list">';
    alives().forEach(function(c){h+='<li><span class="chip"><i class="flag f-'+c+'"></i>'+esc(cname(c))+'</span><button class="btn small'+(vote===c?' primary':'')+'" data-act="vote" data-cc="'+c+'" data-fid="vote-'+c+'" '+(busy?'disabled':'')+'>'+(vote===c?'Your vote':'Vote')+'</button></li>'});
    return h+'</ul></div>';
  }
  var under=underground(),can=w.open&&p.ap>=1&&!busy;
  if(!w.open)h+='<div class="notice warn">The action window is closed. The next one opens at '+fmtClock(AP_MIN)+' '+tzAbbr(st.tz,t)+'. Your action points are safe until then.</div>';
  else if(p.ap<1)h+='<div class="notice warn">You are out of action points. The next one arrives at '+fmtClock(AP_MIN)+' tomorrow.</div>';
  else h+='<div class="notice good">The action window is open. Moving, sanctioning and sending aid cost 1 AP'+(GEO||CAVES?' unless the terrain says otherwise':'')+'. Extending your reach costs '+EXTEND_COST+' AP.</div>';
  if(note)h+='<div class="notice '+(note.ok?'good':'bad')+'" role="status">'+esc(note.text)+'</div>';
  var dirs=[[-1,-1,'↖','north-west'],[0,-1,'↑','north'],[1,-1,'↗','north-east'],[-1,0,'←','west'],[0,0],[1,0,'→','east'],[-1,1,'↙','south-west'],[0,1,'↓','south'],[1,1,'↘','south-east']];
  h+='<div><h3>Move</h3><div class="move-wrap"><div class="pad">';
  dirs.forEach(function(d){
    if(!d[3]){h+='<div class="mid">You</div>';return}
    var nx=p.x+d[0],ny=p.y+d[1],mi=moveInfo(p,nx,ny),ok=mi.ok&&can&&p.ap>=mi.cost;
    h+='<button data-act="move" data-dx="'+d[0]+'" data-dy="'+d[1]+'" data-fid="pad-'+d[0]+'-'+d[1]+'" aria-label="'+moveLabel(d[3],nx,ny,mi)+'" '+(ok?'':'disabled')+'>'+d[2]+(mi.ok&&mi.cost>1?'<small>'+mi.cost+' AP</small>':'')+'</button>';
  });
  h+='</div><p class="private-note" style="flex:1;min-width:140px">Move one square in any direction, diagonals included. You can also click a highlighted square on the map.'+(under?' Underground, rock blocks the way.':'')+(GEO&&!under?' Mountains cost 2 AP to enter and oceans cannot be crossed.':'')+(CAVES&&!under?' Cave entrances cost 2 AP and take you underground.':'')+'</p></div></div>';
  if(under&&st.cave.t[p.y*SIZE+p.x]==='X')h+='<div><h3>Cave exit</h3><div class="row"><button class="btn small" data-act="climb" data-fid="climb" '+(can?'':'disabled')+'>Climb out to the surface (1 AP)</button><span class="private-note">You come out at '+coord(p.x,p.y)+'. It must be free.</span></div></div>';
  var pool=under?Object.keys(st.cave.p).map(function(c){return {c:c,x:st.cave.p[c].x,y:st.cave.p[c].y}}):alives().filter(function(c){return c!==me&&surf(st.players[c])}).map(function(c){return {c:c,x:st.players[c].x,y:st.players[c].y}});
  var tg=pool.filter(function(q){return dist(p,q)<=p.reach}).sort(function(a,b){return dist(p,a)-dist(p,b)});
  h+='<div><h3>'+(under?'Countries you can see in reach':'Countries in reach')+' ('+p.reach+')</h3>';
  if(!tg.length)h+='<div class="empty">'+(under?'You can see nobody within '+p.reach+' squares.':'No country is within '+p.reach+' squares of you.')+'</div>';
  else{
    h+='<ul class="list">';
    tg.forEach(function(q){var c=q.c,ks='sanction:'+c,kg='aid:'+c,sc=!under&&terrainAt(q.x,q.y)==='M'?2:1,canS=w.open&&p.ap>=sc&&!busy;
      h+='<li class="'+(c===sel?'sel-row':'')+'"><div>'+chip(c)+'<div class="meta">'+coord(q.x,q.y)+' · '+dist(p,q)+' square'+(dist(p,q)>1?'s':'')+' away'+(sc>1?' · on a mountain':'')+'</div></div><div class="row">'+
      '<button class="btn small danger'+(armed===ks?' armed':'')+'" data-act="sanction" data-cc="'+c+'" data-fid="'+ks+'" '+(canS?'':'disabled')+'>'+(armed===ks?'Confirm sanction':'Sanction'+(sc>1?' ('+sc+' AP)':''))+'</button>'+
      '<button class="btn small'+(armed===kg?' armed':'')+'" data-act="aid" data-cc="'+c+'" data-fid="'+kg+'" '+(can?'':'disabled')+'>'+(armed===kg?'Confirm aid':'Send 1 AP')+'</button></div></li>';});
    h+='</ul>';
  }
  h+='</div>';
  var canUp=can&&p.ap>=EXTEND_COST;
  h+='<div><h3>Extend reach ('+EXTEND_COST+' AP)</h3><div class="row"><button class="btn small'+(armed==='up'?' armed':'')+'" data-act="extend" data-fid="up" '+(canUp?'':'disabled')+'>'+(armed==='up'?'Confirm':'Extend reach to '+(p.reach+1))+'</button><span class="private-note">Costs '+EXTEND_COST+' AP. Permanent. Reaches one more square in every direction.</span></div></div>';
  return h+'</div>';
}

function formState(){return form||{size:SIZE,apAt:AP_MIN,winEnd:WIN_END,geo:GEO,caves:CAVES}}
function settingsHTML(running){
  var f=formState(),bad=!(f.winEnd-f.apAt>=15),h='<div class="stack">';
  if(!running)h+='<label class="fld">Map size<select id="sizeIn" data-fid="sizeIn">'+[10,15,20,25,30].map(function(n){return '<option value="'+n+'"'+(n===f.size?' selected':'')+'>'+n+' × '+n+' ('+n*n+' squares)</option>'}).join('')+'</select></label>';
  h+='<div class="row"><label class="fld">AP are issued and orders open at<input type="time" id="apIn" data-fid="apIn" value="'+toTime(f.apAt)+'" required></label><label class="fld">Orders close at<input type="time" id="endIn" data-fid="endIn" value="'+toTime(f.winEnd)+'" required></label></div>';
  if(bad)h+='<div class="notice bad" role="alert">Orders must stay open for at least 15 minutes, and close before midnight.</div>';
  if(!running)h+='<label class="chk"><input type="checkbox" id="geoIn" data-fid="geoIn"'+(f.geo?' checked':'')+'><span><b>Geography</b><br>Mountain ranges and lakes. Mountains cost 2 AP to enter and +1 AP to sanction a country standing on one. Oceans block movement. No islands.</span></label>'+
    '<label class="chk"><input type="checkbox" id="cavesIn" data-fid="cavesIn"'+(f.caves?' checked':'')+'><span><b>Caves</b><br>A hidden second map below the surface, reached through cave entrances (2 AP). Only countries underground can see it.</span></label>';
  h+='<div class="row"><button class="btn small primary" data-act="settings" data-fid="settings" '+(busy?'disabled':'')+'>Save settings</button><span class="private-note">'+(running?'Changes take effect at once and are announced in the log.':'The map size, Geography and Caves cannot be changed once the game starts.')+'</span></div></div>';
  return h;
}
function summaryHTML(){
  var ab=tzAbbr(st.tz,now());
  return '<div class="notice"><b>Game settings</b><ul style="margin:4px 0 0;padding-left:18px"><li>Map: '+SIZE+' × '+SIZE+'</li><li>AP are issued and orders open at '+fmtClock(AP_MIN)+' '+ab+'. Orders close at '+fmtClock(WIN_END)+' '+ab+'.</li><li>Geography (mountains and lakes): '+(GEO?'on':'off')+'</li><li>Caves: '+(CAVES?'on':'off')+'</li></ul></div>';
}
function lobbyHTML(me){
  var ids=Object.keys(st.players),h='<div class="stack">';
  if(note)h+='<div class="notice '+(note.ok?'good':'bad')+'" role="status">'+esc(note.text)+'</div>';
  if(me)h+='<div class="notice good"><div class="row"><i class="bigflag f-'+me+'" style="width:48px;height:34px" role="img" aria-label="Your flag"></i><div><b>You are '+esc(cname(me))+'.</b><br>Keep your player code safe. The host starts the game when everyone is in.</div></div></div>';
  else h+='<div class="notice info">Join to receive a random country flag and a personal player code. Your flag is your identity for the whole game.</div>';
  h+='<div class="row">';
  if(!me)h+='<button class="btn primary" data-act="join" data-fid="join" '+(busy?'disabled':'')+'>Join game</button>';
  else h+='<button class="btn" data-act="leave" data-fid="leave" '+(busy?'disabled':'')+'>Leave lobby</button>';
  h+='</div><div><h3>Joined ('+ids.length+')</h3>';
  if(ids.length){h+='<div class="lobby-grid" style="margin-top:8px">';ids.forEach(function(c){h+=chip(c,me)});h+='</div>'}else h+='<div class="empty">Nobody has joined yet. Share the lobby code <b class="mono">'+esc(session.lobby)+'</b> with your players.</div>';
  h+='</div>';
  if(st.isMaster){
    var tz=lobbyTz||st.tz,opts=TZS.slice();if(!opts.some(function(o){return o[0]===tz}))opts.unshift([tz,tz]);
    h+='<div class="panel" style="background:var(--surface-2)"><h3>Host controls</h3><div class="stack" style="margin-top:8px"><label for="tzSel" style="font-size:14px">Game time zone. The times below are in this zone.</label><select id="tzSel" data-fid="tz">'+opts.map(function(o){return '<option value="'+esc(o[0])+'"'+(o[0]===tz?' selected':'')+'>'+esc(o[1])+'</option>'}).join('')+'</select>'+
      settingsHTML(false)+
      '<div class="row"><button class="btn primary" data-act="start" data-fid="start" '+(ids.length<2||busy?'disabled':'')+'>Start game</button>'+(ids.length<2?'<span class="private-note">Needs at least 2 countries.</span>':'<span class="private-note">Save your settings first. The map is generated when you start.</span>')+'</div></div></div>';
  }else h+=summaryHTML()+'<p class="private-note">Waiting for the host to start the game.</p>';
  return h+'</div>';
}

function rosterHTML(me){
  var ids=Object.keys(st.players).sort(function(a,b){return (st.players[b].alive-st.players[a].alive)||cname(a).localeCompare(cname(b))});
  var h='<p class="private-note" style="margin-bottom:6px">Positions on the surface are public. Select a country to find it on the map.</p><ul class="list">';
  ids.forEach(function(c){var q=st.players[c];
    h+='<li class="'+(q.alive?'':'dead')+(c===sel?' sel-row':'')+'"><div>'+chip(c,me)+'<div class="meta">'+(q.alive?(q.u?'Underground':'Square '+coord(q.x,q.y)):'Collapsed')+'</div></div>'+(q.alive&&!q.u&&q.x!=null?'<button class="btn small" data-act="sel" data-cc="'+c+'" data-fid="sel-'+c+'" aria-pressed="'+(c===sel)+'">'+(c===sel?'Hide':'Find')+'</button>':'')+'</li>';});
  return h+'</ul>';
}

function masterHTML(){
  var h='<div class="stack"><div class="notice warn">Host view. This shows every country’s hidden stability, AP and reach. Keep it away from players. It is only sent to your browser while this tab is open.</div>';
  if(note)h+='<div class="notice '+(note.ok?'good':'bad')+'" role="status">'+esc(note.text)+'</div>';
  h+='<div class="panel" style="background:var(--surface-2)"><h3>Schedule ('+esc(tzAbbr(st.tz,now()))+')</h3><div style="margin-top:8px">'+(st.phase==='over'?'<p class="private-note">The game is over.</p>':settingsHTML(true))+'</div></div>';
  var rows=(st.host||[]).slice().sort(function(a,b){return cname(a.cc).localeCompare(cname(b.cc))});
  h+='<div class="tbl"><table class="mtable"><thead><tr><th>Country</th><th>Square</th><th>Stability</th><th>AP</th><th>Reach</th><th>Status</th><th></th></tr></thead><tbody>';
  if(!st.host)h+='<tr><td colspan="7">Loading</td></tr>';
  rows.forEach(function(q){var on=q.x!=null;
    h+='<tr><td>'+chip(q.cc)+'</td><td class="mono">'+(on?(q.l?'Cave ':'')+coord(q.x,q.y):'–')+'</td><td class="mono">'+(on?q.lives:'–')+'</td><td class="mono">'+(on?q.ap:'–')+'</td><td class="mono">'+(on?q.reach:'–')+'</td><td>'+(!on?'In lobby':q.alive?'In play':'Collapsed')+'</td><td><button class="btn small" data-act="newcode" data-cc="'+q.cc+'" data-fid="nc-'+q.cc+'" '+(busy?'disabled':'')+'>New code</button></td></tr>';});
  h+='</tbody></table></div><p class="private-note">"New code" replaces that country’s player code, for when its player loses it. The old code stops working at once.</p>';
  h+='<div class="row"><button class="btn small" data-act="export" data-fid="export">Download game data</button></div>';
  h+='<div><h3>Danger zone</h3><div class="row" style="margin-top:8px"><button class="btn danger small'+(armed==='reset'?' armed':'')+'" data-act="reset" data-fid="reset" '+(busy?'disabled':'')+'>'+(armed==='reset'?'Confirm: erase this game':'Reset to an empty lobby')+'</button><span class="private-note">Same lobby code. Removes all countries and the log.</span></div></div></div>';
  return h;
}

function logText(e,me){
  switch(e.k){
    case 'open':return 'The lobby was opened.';
    case 'join':return chip(e.a,me)+' joined the lobby.';
    case 'start':return 'The game has begun with '+e.n+' countries, each on a random square.';
    case 'move':return chip(e.a,me)+' moved from '+coord(e.fx,e.fy)+' to '+coord(e.x,e.y)+'.';
    case 'kill':return chip(e.a,me)+' imposed the final sanction. '+chip(e.b,me)+' has collapsed'+(e.cave?' underground.':' at '+coord(e.x,e.y)+'.');
    case 'win':return chip(e.a,me)+' is the last country standing and wins the game.';
    case 'grant':return 'Daily action points issued: every country still in play gets +1 AP.';
    case 'hit':return chip(e.a)+' sanctioned you. Your stability is now '+e.left+'.';
    case 'shot':return 'Your sanction reached '+chip(e.b)+'. Their remaining stability is hidden from you.';
    case 'loot':return 'You received '+e.n+' AP from the fallen '+chip(e.b)+'.';
    case 'gave':return 'You sent 1 AP in aid to '+chip(e.b)+'.';
    case 'got':return chip(e.a)+' sent you 1 AP in aid.';
    case 'up':return 'You extended your reach to '+e.r+'.';
    case 'council':return 'The council voted for you. You gained +1 AP.';
    case 'sched':return 'The host changed the schedule. AP are now issued and orders open at '+fmtClock(e.a)+'. Orders close at '+fmtClock(e.e)+' ('+tzAbbr(st.tz,e.t)+').';
    case 'enter':return chip(e.a,me)+' stepped onto the cave entrance at '+coord(e.x,e.y)+' and went underground.';
    case 'climb':return chip(e.a,me)+' climbed out of the caves at '+coord(e.x,e.y)+'.';
    case 'cmove':return chip(e.a,me)+' moved from '+coord(e.fx,e.fy)+' to '+coord(e.x,e.y)+' in the caves.';
  }
  return 'Unknown event.';
}
function logHTML(me){
  var all=st.log.slice().reverse();
  var list=all.filter(function(e){return filter==='all'||(filter==='public'?!e.to&&!e.cv:!!e.to||!!e.cv)}).slice(0,200);
  var h='<div class="panel-head" style="margin-bottom:8px"><div class="seg" role="group" aria-label="Filter log">'+
    [['all','All'],['public','Public'],['mine','Only me']].map(function(f){return '<button data-act="filter" data-v="'+f[0]+'" data-fid="f-'+f[0]+'" aria-pressed="'+(filter===f[0])+'">'+f[1]+'</button>'}).join('')+'</div></div>';
  if(!list.length)return h+'<div class="empty">Nothing here yet. Moves, final sanctions and collapses appear for everyone. Sanctions that do not collapse a country, aid and reach upgrades only appear to the countries involved.</div>';
  h+='<ol class="list log" id="logList" role="log" aria-live="polite" aria-label="Game log, newest first" tabindex="0" style="list-style:none">';
  list.forEach(function(e){h+='<li class="ev'+(e.to||e.cv?' priv':'')+(e.k==='kill'?' kill':'')+'"><time>'+esc(stamp(e.t))+'</time><div>'+logText(e,me)+(e.to?'<span class="tag">Only you</span>':e.cv?'<span class="tag">Caves</span>':'')+'</div></li>'});
  return h+'</ol>';
}

function featuresHTML(){
  var on=function(v){return session&&st?' <span class="tag">'+(v?'On in this lobby':'Off in this lobby')+'</span>':''};
  return '<h3>Schedule</h3><p>The host chooses when AP are issued (which is also when orders open) and when orders close. They can change both before or during the game, and any change is announced in the log.</p>'+
  '<h3>Geography (optional)'+on(GEO)+'</h3><p>The host can switch this on in the lobby. The map then has mountain ranges and lakes, generated fresh for each game. Lakes never cut the land into separate islands. Countries can start on mountains but never in water.</p><ul><li>Moving onto a <b>mountain</b> costs <b>2 AP</b>.</li><li>Sanctioning a country that stands on a mountain costs <b>1 extra AP</b> (2 in total).</li><li><b>Ocean</b> squares cannot be entered. You can still reach across them.</li></ul>'+
  '<h3>Caves (optional)'+on(CAVES)+'</h3><p>The host can switch this on in the lobby. A second map lies underneath the surface, with passages that all connect. A few cave entrances appear on the surface.</p><ul><li>Stepping onto a <b>cave entrance</b> costs <b>2 AP</b> and takes you underground.</li><li>Underground you only see other countries <b>within your reach</b>. Squares you have explored stay on your map.</li><li>Nobody on the surface can see the caves, though everyone can see when a country goes underground. The log shows cave moves only to countries that can see them.</li><li>You can look at the surface with the Surface button, but you cannot target anything there, and surface countries cannot target you.</li><li>To return, stand on a <b>cave exit</b> and climb out for 1 AP.</li></ul>'+
  '<h3>Chat</h3><ul><li><b>General</b> is read by every country.</li><li>Message any country directly, or create a group of countries.</li><li><b>Council</b> is for fallen countries only. A country joins it automatically when it collapses.</li><li>Direct, group and Council messages are only sent to the countries in them. The host cannot read them, but they are stored on the game server, and they are kept for as long as the lobby exists (a lobby nobody has touched for 60 days is deleted).</li></ul>';
}
function rulesHTML(){
  var tz=st?st.tz:DEFAULT_TZ,ab=tzAbbr(tz,now());
  return '<div class="rules">'+
  '<h3>Goal</h3><p>Be the last country standing. Every player is assigned a random country, and that flag is yours for the whole game.</p>'+
  '<div class="notice"><b>At a glance:</b> each day at '+fmtClock(AP_MIN)+' '+ab+' you gain 1 AP. Spend AP until '+fmtClock(WIN_END)+' '+ab+' to move, sanction, send aid or extend your reach. The map is '+SIZE+' × '+SIZE+'.</div>'+
  '<h3>Codes</h3><ul><li><b>Lobby code</b> (5 characters): share it so friends can find your game.</li><li><b>Player code</b> (15): given to you when you join. Enter it on any device to get back to your country. Keep it private, because anyone with it can play as you.</li><li><b>Master code</b> (20): given to the host who creates the lobby. It unlocks the host controls and the host view.</li></ul>'+
  '<h3>Start</h3><p>Every country begins on a random square of the '+SIZE+' × '+SIZE+' map with <b>3 stability</b>, <b>1 action point (AP)</b> and a <b>reach of 2</b>. Columns are lettered A to '+colL(SIZE-1)+' and rows are numbered 1 to '+SIZE+'.</p>'+
  '<h3>Time</h3><ul><li>At <b>'+fmtClock(AP_MIN)+' '+ab+'</b> every day, each country still in play automatically gains <b>+1 AP</b>. Unused AP carry over with no cap.</li><li>AP can only be spent in the <b>action window, '+fmtClock(AP_MIN)+' to '+fmtClock(WIN_END)+' '+ab+'</b>. Outside it the map is frozen and nothing can be ordered.</li></ul>'+
  '<h3>Orders</h3><table><tr><th>Move (1 AP)</th><td>Step one square in any of 8 directions onto an empty square.</td></tr>'+
  '<tr><th>Sanction (1 AP)</th><td>Apply pressure to any country within your reach. It loses 1 stability, with no luck involved. At 0 stability it collapses'+(LOOT?' and its remaining AP pass to you.':'. Its remaining AP are not given to anyone, including you.')+'</td></tr>'+
  '<tr><th>Send aid (1 AP)</th><td>Give 1 of your AP to a country within reach. The AP leaves your total and joins theirs. This is how alliances are made.</td></tr>'+
  '<tr><th>Extend reach ('+EXTEND_COST+' AP)</th><td>Permanently add +1 to your reach.</td></tr></table>'+
  '<p style="margin-top:6px">Reach counts squares in a square shape, diagonals included. A reach of 2 covers any square up to 2 away in every direction.</p>'+
  featuresHTML()+
  '<h3>Fog of war</h3><div class="see"><div><b>Everyone sees</b>Where every country is, every move, which country imposes a final sanction, and which country collapses. These all appear in the log.</div><div><b>Only you see</b>Your own stability, AP, reach and orders. A sanction that does not collapse a country, aid and reach upgrades are shown only to the countries involved.</div></div>'+
  '<p>The log marks private notes with an <b>Only you</b> tag. Hidden numbers are kept on the server and are never sent to your browser, so work out your rivals from how they behave.</p>'+
  '<h3>The council</h3><p>Countries that collapse stay in the game. Each day they can vote for one country still in play. At '+fmtClock(AP_MIN)+' the country with the most votes gets an extra +1 AP. A tie gives nobody the point, and votes are secret.</p></div>';
}

/* ---------- chat ---------- */
function convOf(m,me){return m.s==='d'?'d:'+(m.f===me?m.r:m.f):m.s}
function convsFor(me){
  var cs=[{id:'g',name:'General'}],p=st.players[me],dm={};
  if(!p.alive)cs.push({id:'c',name:'Council'});
  (st.chat.groups||[]).forEach(function(g){cs.push({id:'u'+g.id,name:g.name,g:g})});
  st.chat.msgs.forEach(function(m){if(m.s==='d'){var o=m.f===me?m.r:m.f;if(st.players[o])dm[o]=1}});
  if(conv.indexOf('d:')===0&&st.players[conv.slice(2)])dm[conv.slice(2)]=1;
  Object.keys(dm).sort(function(a,b){return cname(a).localeCompare(cname(b))}).forEach(function(o){cs.push({id:'d:'+o,name:cname(o),dm:o})});
  return cs;
}
function convMsgs(id,me){return st.chat.msgs.filter(function(m){return convOf(m,me)===id})}
function unreadIn(id,me){var seen=chatSeen[id]||0;return convMsgs(id,me).filter(function(m){return m.id>seen&&m.f!==me&&!m.sys}).length}
function chatUnread(me){return convsFor(me).reduce(function(n,c){return n+unreadIn(c.id,me)},0)}
function markRead(id,me){var ms=convMsgs(id,me),top=ms.length?ms[ms.length-1].id:0;if(top>(chatSeen[id]||0)){chatSeen[id]=top;if(chatKey)lsSet('alliances:chat:'+chatKey,JSON.stringify(chatSeen))}}
function sysText(m,me){
  switch(m.sys){
    case 'fall':return chip(m.f,me)+' has collapsed and joined the Council.';
    case 'gnew':return chip(m.f,me)+' created this group.';
    case 'gadd':return chip(m.f,me)+' added '+chip(m.r,me)+'.';
    case 'gleave':return chip(m.f,me)+' left the group.';
  }
  return '';
}
function msgsInner(id,me){
  var ms=convMsgs(id,me),older=chatMore?'<li class="older"><button class="btn small" data-act="older" data-fid="older">Load earlier messages</button></li>':'';
  if(!ms.length)return older+'<li class="empty">No messages yet.</li>';
  return older+ms.map(function(m){
    if(m.sys)return '<li class="msg sys">'+sysText(m,me)+'</li>';
    return '<li class="msg'+(m.f===me?' me':'')+'"><span class="who">'+chip(m.f,me)+'</span><time>'+esc(stamp(m.t))+'</time><div class="txt">'+esc(m.x)+'</div></li>';
  }).join('');
}
function convBarInner(cs,me){
  return cs.map(function(c){var u=unreadIn(c.id,me);
    return '<button class="cv" data-act="conv" data-v="'+esc(c.id)+'" data-fid="cv-'+esc(c.id)+'" aria-pressed="'+(c.id===conv)+'">'+(c.dm?'<i class="flag f-'+c.dm+'"></i>':'')+esc(c.name)+(u&&c.id!==conv?'<span class="badge" aria-label="'+u+' new">'+u+'</span>':'')+'</button>';
  }).join('');
}
function chatHead(cur,me){
  if(cur.id==='g')return '<p class="private-note">General. Every country can read this.</p>';
  if(cur.id==='c')return '<p class="private-note">Council. Only fallen countries can read this. A country joins when it collapses and sees what is said from then on.</p>';
  if(cur.dm)return '<p class="private-note">Direct message. Only you and '+esc(cname(cur.dm))+' can read this.</p>';
  var g=cur.g,h='<p class="private-note">Group members: '+g.m.map(function(c){return chip(c,me)}).join(', ')+'.</p><div class="row"><button class="btn small" data-act="gleave" data-v="'+g.id+'" data-fid="gleave">Leave group</button>';
  if(g.o===me){
    var rest=Object.keys(st.players).filter(function(c){return g.m.indexOf(c)<0}).sort(function(a,b){return cname(a).localeCompare(cname(b))});
    if(rest.length)h+='<select id="addSel" data-fid="addSel" aria-label="Country to add">'+rest.map(function(c){return '<option value="'+c+'">'+esc(cname(c))+'</option>'}).join('')+'</select><button class="btn small" data-act="gadd" data-v="'+g.id+'" data-fid="gadd">Add to group</button>';
  }
  return h+'</div>';
}
function chatHTML(me){
  if(!st.chat)return '<div class="empty">Join the game to chat.</div>';
  var cs=convsFor(me);if(!cs.some(function(c){return c.id===conv}))conv='g';
  var cur=cs.filter(function(c){return c.id===conv})[0];markRead(conv,me);
  var others=Object.keys(st.players).filter(function(c){return c!==me}).sort(function(a,b){return cname(a).localeCompare(cname(b))});
  var h='<div class="chat"><div class="convs" id="convBar" role="group" aria-label="Conversations">'+convBarInner(cs,me)+'</div>';
  if(others.length){
    h+='<div class="row"><label class="fld">Message a country<select id="dmSel" data-fid="dmSel"><option value="">Choose a country</option>'+others.map(function(c){return '<option value="'+c+'">'+esc(cname(c))+'</option>'}).join('')+'</select></label></div>';
    h+='<details class="newgroup"'+(groupOpen?' open':'')+'><summary>New group</summary><div class="stack" style="margin-top:8px"><label class="fld">Group name<input id="grpName" data-fid="grpName" maxlength="24" value="'+esc(grpDraft)+'" autocomplete="off"></label><div class="pick" role="group" aria-label="Countries to add">'+others.map(function(c){return '<label><input type="checkbox" data-grp="'+c+'"'+(grpSel[c]?' checked':'')+'> '+chip(c)+'</label>'}).join('')+'</div><div class="row"><button class="btn small primary" data-act="mkgroup" data-fid="mkgroup" '+(busy?'disabled':'')+'>Create group</button></div></div></details>';
  }else h+='<p class="private-note">Nobody else has joined yet. Direct messages and groups appear once other countries join.</p>';
  h+='<div id="chatHead">'+chatHead(cur,me)+'</div><div id="chatNote">'+(note&&!note.ok?'<div class="notice bad" role="alert">'+esc(note.text)+'</div>':'')+'</div>';
  h+='<ol class="msgs" id="chatLog" role="log" aria-live="polite" aria-label="Messages in '+esc(cur.name)+'" tabindex="0">'+msgsInner(conv,me)+'</ol>';
  h+='<form id="chatForm" class="composer" autocomplete="off"><label class="sr" for="chatIn">Message to '+esc(cur.name)+'</label><input id="chatIn" data-fid="chatIn" maxlength="'+TEXTMAX+'" value="'+esc(chatDraft)+'" placeholder="Message '+esc(cur.name)+'" enterkeyhint="send"><button type="submit" class="btn primary" data-keepfocus="1" data-fid="chatSend">Send</button></form>';
  return h+'</div>';
}
function patchChat(){
  var me=st.me,cs=convsFor(me);if(!cs.some(function(c){return c.id===conv}))return;
  var bar=document.getElementById('convBar'),log=document.getElementById('chatLog'),nt=document.getElementById('chatNote');
  if(bar)bar.innerHTML=convBarInner(cs,me);
  if(log){var stick=chatForce||log.scrollHeight-log.scrollTop-log.clientHeight<40;markRead(conv,me);log.innerHTML=msgsInner(conv,me);if(stick){log.scrollTop=log.scrollHeight;chatForce=false}}
  if(nt)nt.innerHTML=note&&!note.ok?'<div class="notice bad" role="alert">'+esc(note.text)+'</div>':'';
}
async function sendChat(){
  var text=chatDraft.trim();if(!text||busy||!st||!st.me)return;
  var i=document.getElementById('chatIn');chatDraft='';if(i)i.value='';chatForce=true;
  var r=await post('chat',{s:conv,x:text},{quiet:true});
  if(!r){chatDraft=text;var j=document.getElementById('chatIn');if(j)j.value=text}
}

function tabsFor(me){
  var t=[];
  if(st.phase==='lobby')t.push(['lobby','Lobby']);
  else if(me&&st.players[me])t.push(['orders','Orders']);
  if(me&&st.players[me]&&st.chat)t.push(['chat','Chat']);
  t.push(['log','Log']);
  if(st.phase!=='lobby')t.push(['roster','Countries']);
  if(st.isMaster)t.push(['master','Host']);
  t.push(['rules','How to play']);
  return t;
}

function codeField(id,label,val){return '<div class="field"><label for="'+id+'">'+label+'</label><div class="row" style="flex-wrap:nowrap"><input class="codebox" id="'+id+'" readonly value="'+esc(val)+'" data-fid="'+id+'"><button class="btn small" data-act="copy" data-target="'+id+'" data-fid="copy-'+id+'">Copy</button></div></div>'}
function codesHTML(){
  if(!session)return '';
  var h='<details class="panel codes"'+(codesOpen?' open':'')+'><summary>My codes</summary>';
  h+=codeField('c-lobby','Lobby code (share this)',session.lobby);
  if(session.p)h+=codeField('c-player','Player code (keep private)',fmtCode(session.p));
  else h+='<p class="private-note" style="margin-top:10px">You have no player code on this device. Join the lobby, or enter your player code from the start screen.</p>';
  if(session.m&&st&&st.isMaster)h+=codeField('c-master','Master code (host only)',fmtCode(session.m));
  return h+'<p class="private-note" style="margin-top:10px">Codes are remembered on this device.</p></details>';
}
function freshHTML(){
  if(!fresh)return '';
  var title=fresh.kind==='player'?'Save your player code':fresh.kind==='master'?'Save your master code':'New code for '+cname(fresh.cc);
  var msg=fresh.kind==='player'?'This is the only way back into your country on another device or after clearing your browser. Anyone who has it can play as you.':
    fresh.kind==='master'?'It unlocks the host controls and host view for this lobby. It is also kept on this device. There is no way to recover it if you lose it.':
    'Give this to that player. Their old code no longer works.';
  return '<div class="panel stack fresh" role="status"><h3 style="color:var(--ink)">'+esc(title)+'</h3>'+codeField('c-fresh','Code',fresh.code)+'<p class="private-note">'+msg+'</p><div class="row"><button class="btn small primary" data-act="dismiss" data-fid="dismiss">I have saved it</button></div></div>';
}

function landingHTML(){
  var saved=savedMap(),keys=Object.keys(saved);
  var tz=lobbyTz||DEFAULT_TZ,opts=TZS.slice();if(!opts.some(function(o){return o[0]===tz}))opts.unshift([tz,tz]);
  var h='<div class="panel stack"><h2>Play</h2>';
  h+='<form id="codeForm" class="stack" autocomplete="off"><div><label for="codeIn"><h3>Enter a code</h3></label><p class="private-note">A <b>lobby code</b> opens a game so you can join it. A <b>player code</b> returns you to your country. A <b>master code</b> returns you to the host controls. Dashes are optional.</p></div>'+
    '<div class="row" style="flex-wrap:nowrap"><input class="codebox codein" id="codeIn" data-fid="codeIn" value="'+esc(codeText)+'" placeholder="e.g. K7QMX" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="30"><button type="submit" class="btn primary" data-fid="codeGo">Continue</button></div>'+
    (codeErr?'<div class="notice bad" role="alert">'+esc(codeErr)+'</div>':'')+'</form>';
  if(keys.length){h+='<div><h3>On this device</h3><ul class="list">';keys.forEach(function(k){h+='<li><div><b class="mono">'+esc(k)+'</b><div class="meta">'+(saved[k].m?'Host':'')+(saved[k].m&&saved[k].p?' and ':'')+(saved[k].p?'Player':'')+'</div></div><button class="btn small" data-act="resume" data-v="'+esc(k)+'" data-fid="resume-'+esc(k)+'">Open</button></li>'});h+='</ul></div>'}
  h+='<div class="hr">or</div><div class="stack"><div><h3>Start a new game</h3><p class="private-note">You get a lobby code to share and a master code that makes you the host.</p></div>'+
    '<label for="tzNew" style="font-size:14px">Game time zone. Action points arrive at '+fmtClock(AP_MIN)+' here.</label><select id="tzNew" data-fid="tzNew">'+opts.map(function(o){return '<option value="'+esc(o[0])+'"'+(o[0]===tz?' selected':'')+'>'+esc(o[1])+'</option>'}).join('')+'</select>'+
    '<div class="row"><button class="btn primary" data-act="create" data-fid="create" '+(busy?'disabled':'')+'>Create a lobby</button></div>'+
    (createErr?'<div class="notice bad" role="alert">'+esc(createErr)+'</div>':'')+'</div></div>';
  return h+'<div class="panel">'+rulesHTML()+'</div>';
}

function sideHTML(){
  var h='';
  if(!session)return landingHTML();
  if(!loaded)return '<div class="panel"><div class="empty">Opening lobby '+esc(session.lobby)+'.</div></div>';
  if(!st)return '<div class="panel stack"><h2>Lobby not found</h2><p>No game exists with the code <b class="mono">'+esc(session.lobby)+'</b>. Check the code and try again.</p><div class="row"><button class="btn primary" data-act="leave-view" data-fid="back">Back</button></div></div>';
  var me=st.me;
  h+=freshHTML();
  if(codeErr)h+='<div class="notice bad" role="alert">'+esc(codeErr)+'</div>';
  if(st.phase==='over'&&st.winner)h+='<div class="panel winner" role="status"><i class="bigflag f-'+st.winner+'"></i><div><h2>'+esc(cname(st.winner))+' wins</h2><p>'+(st.winner===me?'Your country is the last one standing.':'The last country standing.')+'</p></div></div>';
  if(me&&st.phase!=='lobby')h+=mineHTML(me);
  else if(!me&&st.phase!=='lobby')h+='<div class="panel"><div class="notice info">You are watching. If you are playing, use Switch lobby and enter your player code.</div></div>';
  var tabs=tabsFor(me);if(!tabs.some(function(x){return x[0]===tab}))tab=tabs[0][0];
  var maxId=0;st.log.forEach(function(e){if(e.id>maxId)maxId=e.id});
  if(lastSeen==null||tab==='log')lastSeen=maxId;
  var unread=st.log.filter(function(e){return e.id>lastSeen}).length;
  var body;
  if(tab==='lobby')body=lobbyHTML(me);
  else if(tab==='orders')body=ordersHTML(me);
  else if(tab==='chat')body=chatHTML(me);
  else if(tab==='log')body=logHTML(me);
  else if(tab==='roster')body=rosterHTML(me);
  else if(tab==='master')body=masterHTML();
  else body=rulesHTML();
  var cu=me&&st.chat&&st.players[me]?chatUnread(me):0;
  h+='<div class="panel"><div class="tabs" role="tablist">'+tabs.map(function(x){var n=x[0]==='log'?unread:x[0]==='chat'?cu:0;return '<button role="tab" id="tab-'+x[0]+'" aria-selected="'+(tab===x[0])+'" data-act="tab" data-v="'+x[0]+'" data-fid="tab-'+x[0]+'">'+x[1]+(n?'<span class="badge" aria-label="'+n+' new">'+n+'</span>':'')+'</button>'}).join('')+'</div><div role="tabpanel" aria-labelledby="tab-'+tab+'">'+body+'</div></div>'+codesHTML();
  return h;
}

function chatFocused(){var a=document.activeElement;return !!(a&&a.id==='chatIn')}
function render(){
  var a=document.activeElement,fid=a&&a.dataset?a.dataset.fid:null;
  if(tab==='chat'&&chatFocused()&&st&&st.me&&st.chat&&document.getElementById('chatLog')){
    /* the player is typing: refresh the map and the messages, but leave the composer and its cursor alone */
    elStatus.innerHTML=statusHTML();elBoard.innerHTML=boardHTML();patchChat();sideStale=true;lastKey=keyOf();return;
  }
  sideStale=false;
  var logEl=document.getElementById('logList'),ls=logEl?logEl.scrollTop:0,keep=logEl&&document.activeElement===logEl;
  var cEl=document.getElementById('chatLog'),cTop=cEl?cEl.scrollTop:0,cStick=cEl?cEl.scrollHeight-cEl.scrollTop-cEl.clientHeight<40:true;
  var selS=null,selE=null;try{if(a&&a.tagName==='INPUT'&&a.selectionStart!=null){selS=a.selectionStart;selE=a.selectionEnd}}catch(e){}
  elStatus.innerHTML=statusHTML();elBoard.innerHTML=boardHTML();elSide.innerHTML=sideHTML();
  var c2=document.getElementById('chatLog');if(c2){if(cStick||chatForce){c2.scrollTop=c2.scrollHeight;chatForce=false}else c2.scrollTop=cTop}
  if(fid){var n=document.querySelector('[data-fid="'+fid+'"]');if(n){n.focus({preventScroll:true});if(selS!=null)try{n.setSelectionRange(selS,selE)}catch(e){}}}
  else if(keep){var l=document.getElementById('logList');if(l)l.focus({preventScroll:true})}
  var l2=document.getElementById('logList');if(l2)l2.scrollTop=ls;
  lastKey=keyOf();
}
function keyOf(){if(!st)return '';var t=now();return st.phase+':'+(st.phase==='running'?(windowInfo(t,st.tz).open+':'+grantDay(t,st.tz)):'')}
function tick(){
  var k=keyOf();
  if(k!==lastKey){render();if(session&&st&&st.phase==='running')poll(true)}
  else{tickStatus();if(sideStale&&!chatFocused()&&Date.now()-lastPointer>800)render()}
}

/* ---------- actions ---------- */
async function post(verb,body,opts){
  busy=true;render();
  try{
    var r=await api('POST','/api/lobbies/'+session.lobby+'/'+verb,Object.assign({host:tab==='master',ca:chatTop},body||{}));
    if(r.view)apply(r.view);
    note=opts&&opts.quiet?null:{ok:true,text:r.ok||'Done.'};busy=false;render();return r;
  }catch(e){
    busy=false;note={ok:false,text:e.message||'Something went wrong.'};
    if(!e.status)offline=true;
    render();return null;
  }
}
function arm(key){armed=key;clearTimeout(armTimer);armTimer=setTimeout(function(){armed=null;render()},4000);render()}
function disarm(){armed=null;clearTimeout(armTimer)}

document.addEventListener('click',async function(ev){
  var b=ev.target.closest('[data-act]');if(!b||b.disabled)return;
  var a=b.dataset.act,cc=b.dataset.cc;
  if(a==='tab'){tab=b.dataset.v;note=null;if(tab==='chat')chatForce=true;render();if(tab==='master'||tab==='chat')poll(true);return}
  if(a==='layer'){viewLayer=b.dataset.v;render();return}
  if(a==='older'){
    var ids=Object.keys(chatCache).map(Number),lo=ids.length?Math.min.apply(null,ids):0,lg=document.getElementById('chatLog'),h0=lg?lg.scrollHeight:0,t0=lg?lg.scrollTop:0;
    b.disabled=true;
    try{var ro=await api('GET','/api/lobbies/'+session.lobby+'/chat?before='+lo);ro.msgs.forEach(function(m){chatCache[m.id]=m});chatMore=!!ro.more;st.chat.msgs=chatList(st.chat.groups)}catch(e){note={ok:false,text:e.message}}
    render();var l2=document.getElementById('chatLog');if(l2)l2.scrollTop=t0+(l2.scrollHeight-h0);return;
  }
  if(a==='conv'){conv=b.dataset.v;chatForce=true;render();return}
  if(a==='filter'){filter=b.dataset.v;render();return}
  if(a==='zoom'){zoom=b.dataset.v==='1';render();return}
  if(a==='sel'){sel=sel===cc?null:cc;render();return}
  if(a==='dismiss'){fresh=null;render();return}
  if(a==='leave-view'){leaveView();return}
  if(a==='refresh'){poll(true);return}
  if(a==='resume'){codeErr=null;await openLobby(b.dataset.v);return}
  if(a==='copy'){
    var inp=document.getElementById(b.dataset.target);if(!inp)return;
    var done=function(m){b.textContent=m;setTimeout(function(){b.textContent='Copy'},1800)};
    try{await navigator.clipboard.writeText(inp.value);done('Copied')}catch(e){inp.focus();inp.select();done('Press Ctrl+C')}
    return;
  }
  if(a==='settings'){
    var f=formState();
    if(!(f.winEnd-f.apAt>=15)){note={ok:false,text:'Orders must stay open for at least 15 minutes, and close before midnight.'};render();return}
    var sb={apAt:f.apAt,winEnd:f.winEnd};if(st.phase==='lobby'){sb.geo=!!f.geo;sb.caves=!!f.caves;sb.size=f.size}
    var rs=await post('settings',sb);if(rs){form=null;render()}
    return;
  }
  if(a==='mkgroup'){
    var gr=await post('group',{name:grpDraft,members:Object.keys(grpSel).filter(function(k){return grpSel[k]})},{quiet:true});
    if(gr){grpDraft='';grpSel={};groupOpen=false;if(gr.s)conv=gr.s;chatForce=true;render()}
    return;
  }
  if(a==='gleave'){var gl=await post('groupleave',{id:b.dataset.v},{quiet:true});if(gl){conv='g';chatForce=true;render()}return}
  if(a==='gadd'){var sl=document.getElementById('addSel');if(sl&&sl.value)await post('groupadd',{id:b.dataset.v,members:[sl.value]},{quiet:true});return}
  if(a==='create'){var s=document.getElementById('tzNew');await createLobby(s?s.value:DEFAULT_TZ);return}
  var needs={sanction:'sanction:'+cc,aid:'aid:'+cc,extend:'up',reset:'reset'};
  if(needs[a]&&armed!==needs[a]){arm(needs[a]);return}
  disarm();
  var lobby=session&&session.lobby;
  if(a==='move')post('move',{dx:+b.dataset.dx,dy:+b.dataset.dy});
  else if(a==='sanction'||a==='aid'||a==='vote')post(a,{cc:cc});
  else if(a==='extend')post('extend');
  else if(a==='climb')post('climb');
  else if(a==='join'){
    var r=await post('join');
    if(r&&r.player){var n=normCode(r.player);session.p=n;saveCodes(lobby,{p:n});fresh={kind:'player',code:r.player};render();poll(true)}
  }
  else if(a==='leave'){var r2=await post('leave');if(r2){session.p=null;saveCodes(lobby,{p:null});fresh=null;render();poll(true)}}
  else if(a==='start'){var t2=document.getElementById('tzSel');post('start',{tz:t2?t2.value:undefined})}
  else if(a==='reset'){var r4=await post('reset');if(r4){session.p=null;saveCodes(lobby,{p:null});tab=null;render()}}
  else if(a==='newcode'){var r3=await post('newcode',{cc:cc});if(r3&&r3.player){fresh={kind:'reissue',cc:cc,code:r3.player};render()}}
  else if(a==='export'){
    try{
      var res=await fetch('/api/lobbies/'+lobby+'/export',{headers:{'X-Master-Code':session.m||''}});
      if(!res.ok)throw new Error('Could not download.');
      var blob=await res.blob(),url=URL.createObjectURL(blob),link=document.createElement('a');
      link.href=url;link.download='alliances-'+lobby+'.json';document.body.appendChild(link);link.click();link.remove();setTimeout(function(){URL.revokeObjectURL(url)},2000);
      note={ok:true,text:'Game data downloaded.'};
    }catch(e){note={ok:false,text:e.message}}
    render();
  }
});
document.addEventListener('submit',function(ev){
  if(ev.target&&ev.target.id==='codeForm'){ev.preventDefault();var i=document.getElementById('codeIn');handleCode(i?i.value:codeText)}
  else if(ev.target&&ev.target.id==='chatForm'){ev.preventDefault();sendChat()}
});
document.addEventListener('pointerdown',function(){lastPointer=Date.now()},true);
document.addEventListener('mousedown',function(ev){if(ev.target.closest&&ev.target.closest('[data-keepfocus]'))ev.preventDefault()});
document.addEventListener('input',function(ev){
  var t=ev.target;if(!t)return;
  if(t.id==='codeIn')codeText=t.value;
  else if(t.id==='chatIn')chatDraft=t.value;
  else if(t.id==='grpName')grpDraft=t.value;
  else if(t.id==='apIn'||t.id==='endIn'){var f=Object.assign({},formState()),m=fromTime(t.value);if(!isNaN(m)){if(t.id==='apIn')f.apAt=m;else f.winEnd=m}form=f}
});
document.addEventListener('change',function(ev){
  var t=ev.target;if(!t)return;
  if(t.id==='tzSel'||t.id==='tzNew')lobbyTz=t.value;
  else if(t.id==='sizeIn'){var f2=Object.assign({},formState());f2.size=+t.value;form=f2}
  else if(t.id==='geoIn'||t.id==='cavesIn'){var f=Object.assign({},formState());if(t.id==='geoIn')f.geo=t.checked;else f.caves=t.checked;form=f}
  else if(t.id==='dmSel'&&t.value){conv='d:'+t.value;chatForce=true;render()}
  else if(t.dataset&&t.dataset.grp)grpSel[t.dataset.grp]=t.checked;
});
document.addEventListener('toggle',function(ev){var t=ev.target;if(!t||!t.classList)return;if(t.classList.contains('codes'))codesOpen=t.open;else if(t.classList.contains('newgroup'))groupOpen=t.open},true);
document.addEventListener('visibilitychange',function(){if(!document.hidden&&session)poll(true)});

/* ---------- boot ---------- */
render();
setInterval(tick,1000);
fetch('/api/config',{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){if(!session&&j&&j.cfg){setCfg(j.cfg);render()}}).catch(function(){});
var last=lsGet('alliances:last');
if(last&&/^[A-Z0-9]{5}$/.test(last))openLobby(last);
})();
