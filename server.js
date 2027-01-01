// Workspace platform V1: zero-dependency Node server.
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),net=require('net'),dns=require('dns').promises;
const PORT=process.env.PORT||3000;
const BASE=(process.env.BASE_URL||'').replace(/\/$/,'');
const SECRET=process.env.SESSION_SECRET||crypto.randomBytes(16).toString('hex');
const ALLOWED=(process.env.ALLOWED_EMAILS||'').toLowerCase().split(',').map(s=>s.trim()).filter(Boolean);
// The email bridge sends from the owner's Gmail, so only owner accounts may use it.
const BRIDGE_OWNERS=['amaank7007@gmail.com','geekadonis225@gmail.com'];
const GID=process.env.GOOGLE_CLIENT_ID||'',GSEC=process.env.GOOGLE_CLIENT_SECRET||'';
const BRIDGE_TOKEN=process.env.BRIDGE_TOKEN||'';
const MAIL_URL=process.env.MAIL_WEBHOOK_URL||'',MAIL_SECRET=process.env.MAIL_WEBHOOK_SECRET||'',INSTINCT_ADDR=(process.env.INSTINCT_ADDR||'mq9dyn@mail.instinct.com').toLowerCase();
const DEV_LOGIN=process.env.DEV_LOGIN==='1';
const DATA=process.env.DATA_DIR||path.join(__dirname,'data');
try{fs.mkdirSync(DATA,{recursive:true})}catch(e){}
const FILE=path.join(DATA,'db.json');
let fileMtime=0;try{fileMtime=fs.statSync(FILE).mtimeMs}catch(e){}
let db={users:{}};
try{db=JSON.parse(fs.readFileSync(FILE,'utf8'))}catch(e){}
// persistent store: Postgres (Neon) when DATABASE_URL is set, JSON file otherwise
const PGURL=process.env.DATABASE_URL||'';
let pool=null;
if(PGURL){
  try{const {Pool}=require('pg');pool=new Pool({connectionString:PGURL,ssl:{rejectUnauthorized:false},max:3});pool.on('error',e=>console.error('store: pool error:',e.message));console.log('store: postgres configured')}
  catch(e){console.error('store: pg init failed:',e.message)}
}
// A failed store must never be silent: while it is down, writes are refused rather than
// written to the container's own disk, which does not survive a restart.
let storeDown=false;
async function loadDB(){
  if(!pool)return;
  try{
    await pool.query('create table if not exists app_state(id text primary key, doc jsonb not null, updated_at timestamptz not null default now())');
    const r=await pool.query("select doc, updated_at from app_state where id='main'");
    const row=r.rows[0];
    const rowAt=row&&row.updated_at?new Date(row.updated_at).getTime():0;
    const fileHasUsers=!!(db&&db.users&&Object.keys(db.users).length);
    if(fileHasUsers&&fileMtime>rowAt){
      await pool.query("insert into app_state(id,doc,updated_at) values('main',$1::jsonb,now()) on conflict (id) do update set doc=$1::jsonb, updated_at=now()",[JSON.stringify(db)]);
      console.log('store: local file is newer than postgres, pushed the file document through');
    }else if(row&&row.doc&&row.doc.users){
      db=row.doc;console.log('store: loaded from postgres, users='+Object.keys(db.users).length)
    }else{
      await pool.query("insert into app_state(id,doc) values('main',$1::jsonb) on conflict (id) do nothing",[JSON.stringify(db)]);console.log('store: seeded postgres')
    }
    storeDown=false;
  }catch(e){storeDown=true;console.error('store: load failed, storage marked down, writes will be refused:',e.message)}
}
let saveT=null;let lastPoll=0;const bridgeLive=()=>!!BRIDGE_TOKEN&&Date.now()-lastPoll<15*60*1000;
let pgSaving=false,pgDirty=false;
async function pgSave(){
  if(!pool)return;
  if(pgSaving){pgDirty=true;return}
  pgSaving=true;
  const q="insert into app_state(id,doc,updated_at) values('main',$1::jsonb,now()) on conflict (id) do update set doc=$1::jsonb, updated_at=now()";
  try{await pool.query(q,[JSON.stringify(db)]);storeDown=false}
  catch(e){
    // Neon suspends after 5 idle minutes and drops its connections; retry once so the write lands
    try{await pool.query(q,[JSON.stringify(db)]);storeDown=false}
    catch(e2){storeDown=true;console.error('store: save failed, storage marked down:',e2.message)}
  }
  pgSaving=false;
  if(pgDirty){pgDirty=false;pgSave()}
}
// While the store is down, re-probe it; the in-memory document is authoritative for this process.
if(pool)setInterval(async()=>{
  if(!storeDown)return;
  try{await pool.query('select 1');storeDown=false;console.log('store: back up, pushing the in-memory document');await pgSave()}
  catch(e){}
},30000);
function save(){clearTimeout(saveT);saveT=setTimeout(()=>{if(pool){pgSave()}else{try{fs.writeFile(FILE,JSON.stringify(db),()=>{})}catch(e){}}},200)}
const uid=()=>crypto.randomBytes(6).toString('hex');
function user(email){
  if(!db.users[email]){
    db.users[email]={email,chats:[],projects:[],skills:[
      {id:uid(),name:'research',desc:'Sourced comparison reports.',text:'You are a careful researcher. Compare options, state what you do not know, and list sources.'},
      {id:uid(),name:'video-edit',desc:'Preview first, never post without approval.',text:'For video work: render, check frames, send a low-res preview first. Never post without explicit approval.'}],
      models:[]};
    save();
  }
  return db.users[email];
}
// built-in free model via router (key from env, never sent to browser)
const BUILTIN=process.env.FREELLM_KEY?{id:'builtin',label:'FreeLLM router (free)',base:process.env.FREELLM_BASE||'https://freellmapi-geek.onrender.com/v1',model:process.env.FREELLM_MODEL||'auto',key:process.env.FREELLM_KEY}:null;
const PRESETS=[
 {provider:'Google Gemini',base:'https://generativelanguage.googleapis.com/v1beta/openai',model:'gemini-2.5-flash'},
 {provider:'NVIDIA (free)',base:'https://integrate.api.nvidia.com/v1',model:'meta/llama-3.3-70b-instruct'},
 {provider:'Groq',base:'https://api.groq.com/openai/v1',model:'llama-3.3-70b-versatile'},
 {provider:'OpenRouter',base:'https://openrouter.ai/api/v1',model:'meta-llama/llama-3.3-70b-instruct:free'},
 {provider:'Cerebras',base:'https://api.cerebras.ai/v1',model:'llama-3.3-70b'},
 {provider:'Custom (OpenAI-compatible)',base:'',model:''}];
// sessions
const sign=v=>crypto.createHmac('sha256',SECRET).update(v).digest('hex');
function mkCookie(email){const v=Buffer.from(JSON.stringify({e:email,t:Date.now()})).toString('base64url');return v+'.'+sign(v)}
function readSess(req){const m=/(?:^|; )s=([^;]+)/.exec(req.headers.cookie||'');if(!m)return null;const[v,s]=m[1].split('.');if(!v||s!==sign(v))return null;try{const o=JSON.parse(Buffer.from(v,'base64url'));if(Date.now()-o.t>30*864e5)return null;return ALLOWED.includes(o.e)?o.e:null}catch(e){return null}}
const send=(res,code,obj,h={})=>{res.writeHead(code,{'content-type':'application/json',...h});res.end(JSON.stringify(obj))};
const body=req=>new Promise(r=>{let b='';req.on('data',c=>{b+=c;if(b.length>2e6)req.destroy()});req.on('end',()=>{try{r(JSON.parse(b||'{}'))}catch(e){r({})}})});
// in-memory rate limits: a fixed window per key, pruned as it goes
const hits=new Map();
function limited(key,limit,winMs){
  const t=Date.now(),a=(hits.get(key)||[]).filter(x=>t-x<winMs);
  a.push(t);hits.set(key,a);
  return a.length>limit;
}
setInterval(()=>{const t=Date.now();for(const [k,a] of hits)if(!a.length||t-a[a.length-1]>600000)hits.delete(k)},300000).unref();
const secureCk=BASE.startsWith('https')?'; Secure':'';
let JW={t:0,keys:[]};
async function googleKeys(){
  if(Date.now()-JW.t<36e5&&JW.keys.length)return JW.keys;
  const r=await fetch('https://www.googleapis.com/oauth2/v3/certs',{signal:AbortSignal.timeout(15000)});
  const j=await r.json();JW={t:Date.now(),keys:j.keys||[]};return JW.keys;
}
async function verifyIdToken(tok){
  const parts=String(tok).split('.');if(parts.length!==3)throw new Error('bad token');
  const head=JSON.parse(Buffer.from(parts[0],'base64url')),pay=JSON.parse(Buffer.from(parts[1],'base64url'));
  if(head.alg!=='RS256')throw new Error('alg');
  const keys=await googleKeys();const k=keys.find(x=>x.kid===head.kid);if(!k)throw new Error('kid');
  const pub=crypto.createPublicKey({key:k,format:'jwk'});
  if(!crypto.verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),pub,Buffer.from(parts[2],'base64url')))throw new Error('sig');
  const iss=String(pay.iss||'');
  if(iss!=='https://accounts.google.com'&&iss!=='accounts.google.com')throw new Error('iss');
  if(pay.aud!==GID)throw new Error('aud');
  if(!(pay.exp*1000>Date.now()))throw new Error('exp');
  return pay;
}
async function llm(m,messages){
  const chk=await checkBase(m.base);
  if(!chk.ok)throw new Error(chk.err);
  let key;try{key=decKey(m.key)}catch(e){throw new Error('This model key could not be decrypted. Re-add it under Models.')}
  const r=await fetch(m.base.replace(/\/$/,'')+'/chat/completions',{method:'POST',redirect:'manual',headers:{'content-type':'application/json',authorization:'Bearer '+key},body:JSON.stringify({model:m.model,messages}),signal:AbortSignal.timeout(90000)});
  if(r.status>=300&&r.status<400)throw new Error('Model endpoint tried to redirect to another host, which is not allowed.');
  const t=await r.text();let j;try{j=JSON.parse(t)}catch(e){}
  if(!r.ok)throw new Error('Model error '+r.status+': '+(j&&(j.error&&(j.error.message||j.error))||t).toString().slice(0,200));
  return j.choices[0].message.content;
}
const pub=m=>({id:m.id,label:m.label,provider:m.provider,model:m.model,hasKey:true});
// --- model keys encrypted at rest (AES-256-GCM, key derived from a server-side secret) ---
const STABLE=process.env.KEY_SECRET||process.env.SESSION_SECRET||'';
const KEYMAT=STABLE?crypto.createHash('sha256').update(STABLE+'|ws-model-keys-v1').digest():null;
const ENC='enc1:';
if(!KEYMAT)console.warn('keys: no stable server secret set, model keys stay in plain text');
function encKey(v){
  if(!KEYMAT)return String(v);
  const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',KEYMAT,iv);
  const ct=Buffer.concat([c.update(String(v),'utf8'),c.final()]);
  return ENC+iv.toString('base64')+'.'+c.getAuthTag().toString('base64')+'.'+ct.toString('base64');
}
function decKey(v){
  const s=String(v||'');
  if(!s.startsWith(ENC))return s;
  const p=s.slice(ENC.length).split('.');
  const d=crypto.createDecipheriv('aes-256-gcm',KEYMAT,Buffer.from(p[0],'base64'));
  d.setAuthTag(Buffer.from(p[1],'base64'));
  return Buffer.concat([d.update(Buffer.from(p[2],'base64')),d.final()]).toString('utf8');
}
function encryptExistingKeys(){
  if(!KEYMAT)return 0;let n=0;
  for(const us of Object.values(db.users||{}))for(const m of (us.models||[]))if(m.key&&!String(m.key).startsWith(ENC)){m.key=encKey(m.key);n++}
  return n;
}
// --- refuse model base URLs that point inside the network (SSRF) ---
function ipIsPublic(ip){
  const v=net.isIP(ip);
  if(v===4){const p=ip.split('.').map(Number);
    if(p[0]===0||p[0]===10||p[0]===127)return false;
    if(p[0]===169&&p[1]===254)return false;
    if(p[0]===172&&p[1]>=16&&p[1]<=31)return false;
    if(p[0]===192&&p[1]===168)return false;
    if(p[0]===192&&p[1]===0&&p[2]===0)return false;
    if(p[0]===100&&p[1]>=64&&p[1]<=127)return false;
    if(p[0]===198&&(p[1]===18||p[1]===19))return false;
    if(p[0]>=224)return false;
    return true;}
  if(v===6){const a=ip.toLowerCase();
    if(a==='::1'||a==='::')return false;
    if(a.startsWith('::ffff:'))return ipIsPublic(a.slice(7));
    if(a.startsWith('fc')||a.startsWith('fd'))return false;
    if(/^fe[89ab]/.test(a))return false;
    return true;}
  return false;
}
async function checkBase(raw){
  let u;try{u=new URL(String(raw||'').trim())}catch(e){return {ok:false,err:'Base URL is not a valid URL.'}}
  if(u.protocol!=='https:')return {ok:false,err:'Base URL must start with https://.'};
  const host=u.hostname.toLowerCase().replace(/^\[|\]$/g,'');
  if(host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||host.endsWith('.internal')||host==='metadata.google.internal')
    return {ok:false,err:'Base URL must point to a public host, not '+host+'.'};
  let addrs=[];
  if(net.isIP(host))addrs=[host];
  else{try{addrs=(await dns.lookup(host,{all:true,verbatim:true})).map(x=>x.address)}catch(e){return {ok:false,err:'Base URL host could not be resolved: '+host+'.'}}}
  if(!addrs.length)return {ok:false,err:'Base URL host could not be resolved: '+host+'.'};
  for(const a of addrs)if(!ipIsPublic(a))return {ok:false,err:'Base URL resolves to a private or internal address ('+a+'), which is not allowed.'};
  return {ok:true,host,addrs};
}
// One place that hands a chat message to the mail bridge, so a failed send is a state, not a guess.
async function mailOut(email,c,um){
  if(!MAIL_URL)return {ok:false,err:'Mail handoff is not configured on the server'};
  try{
    const r=await fetch(MAIL_URL,{method:'POST',redirect:'follow',headers:{'content-type':'text/plain'},body:JSON.stringify({secret:MAIL_SECRET,to:INSTINCT_ADDR,subject:'[WS-'+c.id+'] '+c.title,body:um.text+'\n\n--\nSent from the Workspace app by '+email+'. Reply to this email; keep the [WS-'+c.id+'] tag in the subject. Money, deletes and account changes must be confirmed on WhatsApp.'}),signal:AbortSignal.timeout(30000)});
    const j=await r.json().catch(()=>({}));
    if(j&&j.ok)return {ok:true};
    return {ok:false,err:'Mail handoff refused it'+(j&&j.error?' ('+String(j.error).slice(0,80)+')':'')};
  }catch(e){
    const t=e&&(e.name==='TimeoutError'||e.name==='AbortError');
    return {ok:false,err:t?'Mail handoff timed out after 30s':'Mail handoff unreachable'};
  }
}
const srv=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://x');const p=u.pathname;
  try{
  const xff=String(req.headers['x-forwarded-for']||'').split(',').map(s=>s.trim()).filter(Boolean);
  const ip=(xff.length?xff[xff.length-1]:'')||(req.socket&&req.socket.remoteAddress)||'?';
  if((p.startsWith('/auth/')||p==='/api/config')&&limited('a:'+ip,30,60000))return send(res,429,{error:'Too many attempts. Try again in a minute.'});
  if(p.startsWith('/api/')&&!p.startsWith('/api/bridge/')&&limited('i:'+ip,300,60000))return send(res,429,{error:'Too many requests. Try again in a minute.'});
  if(p==='/healthz')return send(res,200,{ok:true,store:pool?(storeDown?'down':'up'):'file'});
  // Instinct bridge (token auth, not session)
  if(p.startsWith('/api/bridge/')){
    if(!BRIDGE_TOKEN||req.headers.authorization!=='Bearer '+BRIDGE_TOKEN)return send(res,401,{error:'unauthorized'});
    if(pool&&storeDown&&req.method!=='GET')return send(res,503,{error:'Storage is unavailable right now, so nothing was saved. Retry shortly.'});
    if(p==='/api/bridge/pending'){lastPoll=Date.now();const out=[];for(const us of Object.values(db.users))for(const c of us.chats)for(const m of c.messages)if(m.to==='instinct'&&m.status==='queued')out.push({user:us.email,chat:c.id,message:m.id,text:m.text,title:c.title});return send(res,200,{pending:out})}
    if(p==='/api/bridge/ingest'&&req.method==='POST'){
      lastPoll=Date.now();const b=await body(req);let n=0;
      for(const m of (b.messages||[])){
        const rawFrom=String(m.from||'').toLowerCase();const ang=/<([^<>\s]+@[^<>\s]+)>/.exec(rawFrom);const fromAddr=ang?ang[1]:((/[^\s<>,;"]+@[^\s<>,;"]+/.exec(rawFrom)||[])[0]||'');
        if(fromAddr!==INSTINCT_ADDR)continue;
        if(m.spam===true||m.bulk===true)continue;
        const t=/\[WS-([a-f0-9]{12})\]/.exec(String(m.subject||''));if(!t)continue;
        let hit=null;for(const us of Object.values(db.users)){const c=us.chats.find(x=>x.id===t[1]);if(c){hit=c;break}}
        if(!hit||hit.messages.some(x=>x.mailId&&x.mailId===m.id))continue;
        if(!hit.messages.some(x=>x.to==='instinct'))continue;
        hit.messages.forEach(x=>{if(x.to==='instinct'&&x.status!=='answered')x.status='answered'});
        hit.messages.push({id:uid(),mailId:m.id,role:'assistant',who:'Instinct (email)',text:String(m.body||'').slice(0,20000),ts:Date.now()});hit.ts=Date.now();n++;
      }
      if(n)save();return send(res,200,{ok:true,ingested:n});
    }
    if(p==='/api/bridge/reply'&&req.method==='POST'){const b=await body(req);const us=db.users[b.user];const c=us&&us.chats.find(x=>x.id===b.chat);if(!c)return send(res,404,{error:'no chat'});
      const orig=c.messages.find(x=>x.id===b.message);if(orig)orig.status='answered';
      c.messages.push({id:uid(),role:'assistant',who:'Instinct',text:String(b.text||'').slice(0,20000),ts:Date.now()});save();return send(res,200,{ok:true})}
    return send(res,404,{error:'nf'});
  }
  if(p==='/auth/gis'&&req.method==='POST'){
    const b=await body(req);
    try{
      const info=await verifyIdToken(String(b.credential||''));
      const email=String(info.email||'').toLowerCase();
      if(!info.email_verified||!ALLOWED.includes(email))return send(res,403,{error:'denied'});
      res.writeHead(200,{'content-type':'application/json','set-cookie':'s='+mkCookie(email)+'; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax'+secureCk});
      return res.end(JSON.stringify({ok:true,email}));
    }catch(e){return send(res,401,{error:'token'})}
  }
  if(p==='/auth/google'){
    if(!GID)return send(res,503,{error:'Google login not configured'});
    const st=uid();
    const q=new URLSearchParams({client_id:GID,redirect_uri:BASE+'/auth/callback',response_type:'code',scope:'openid email profile',state:st,prompt:'select_account'});
    res.writeHead(302,{location:'https://accounts.google.com/o/oauth2/v2/auth?'+q,'set-cookie':'st='+st+'; HttpOnly; Path=/; Max-Age=600; SameSite=Lax'+secureCk});return res.end();
  }
  if(p==='/auth/callback'){
    const ck=/(?:^|; )st=([^;]+)/.exec(req.headers.cookie||'');
    if(!ck||ck[1]!==u.searchParams.get('state')){res.writeHead(302,{location:'/?e=state'});return res.end()}
    const tr=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({code:u.searchParams.get('code')||'',client_id:GID,client_secret:GSEC,redirect_uri:BASE+'/auth/callback',grant_type:'authorization_code'})});
    const tj=await tr.json();
    if(!tj.access_token){res.writeHead(302,{location:'/?e=token'});return res.end()}
    const ui=await (await fetch('https://openidconnect.googleapis.com/v1/userinfo',{headers:{authorization:'Bearer '+tj.access_token}})).json();
    const email=(ui.email||'').toLowerCase();
    if(!ui.email_verified||!ALLOWED.includes(email)){res.writeHead(302,{location:'/?e=denied'});return res.end()}
    res.writeHead(302,{location:'/','set-cookie':'s='+mkCookie(email)+'; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax'+secureCk});return res.end();
  }
  if(p==='/auth/dev'&&DEV_LOGIN){res.writeHead(302,{location:'/','set-cookie':'s='+mkCookie(ALLOWED[0])+'; HttpOnly; Path=/; SameSite=Lax'});return res.end()}
  if(p==='/auth/logout'){res.writeHead(302,{location:'/','set-cookie':'s=; Path=/; Max-Age=0'});return res.end()}
  if(p==='/api/config')return send(res,200,{google:!!GID,gcid:GID,bridge:bridgeLive(),builtin:!!BUILTIN,dev:DEV_LOGIN,mail:!!MAIL_URL});
  if(p.startsWith('/api/')){
    const email=readSess(req);if(!email)return send(res,401,{error:'login'});
    if(limited('s:'+email,240,60000))return send(res,429,{error:'Too many requests. Try again in a minute.'});
    if(pool&&storeDown&&req.method!=='GET')return send(res,503,{error:'Storage is unavailable right now, so nothing was saved. Try again in a minute.'});
    if(/^\/api\/chats\/[^/]+\/(send|retry)$/.test(p)&&limited('e:'+email,20,60000))return send(res,429,{error:'Slow down: too many messages in a minute.'});
    const us=user(email);const b=req.method==='POST'||req.method==='PUT'?await body(req):{};
    const seg=p.split('/').slice(2);
    if(seg[0]==='state')return send(res,200,{email,chats:us.chats.map(c=>({id:c.id,title:c.title,project:c.project,n:c.messages.length,ts:c.ts})).sort((a,b)=>b.ts-a.ts),projects:us.projects,skills:us.skills,models:[...(BUILTIN?[{id:'builtin',label:BUILTIN.label,provider:'router',model:BUILTIN.model,hasKey:true}]:[]),...us.models.map(pub)],presets:PRESETS,bridge:bridgeLive()});
    if(seg[0]==='restore'&&req.method==='POST'){
      const id=String(b.id||'');if(!/^[a-f0-9]{12}$/.test(id))return send(res,400,{error:'id'});
      let c=us.chats.find(x=>x.id===id);
      if(!c){c={id,title:String(b.title||'Restored chat').slice(0,80),project:null,messages:[],ts:Date.now()};us.chats.push(c)}
      for(const m of (b.messages||[])){
        const text=String(m.text||'').slice(0,20000);if(!text)continue;
        const role=m.role==='assistant'?'assistant':'user';
        if(c.messages.some(x=>x.role===role&&x.text===text))continue;
        const msg={id:uid(),role,text,ts:Number(m.ts)||Date.now()};
        if(role==='user'){msg.to='instinct';msg.status='answered'}else{msg.who=String(m.who||'Instinct (email)').slice(0,40)}
        c.messages.push(msg);
      }
      c.messages.sort((a,z)=>a.ts-z.ts);c.ts=Date.now();save();
      return send(res,200,{chat:c});
    }
    if(seg[0]==='chats'&&req.method==='POST'&&!seg[1]){const c={id:uid(),title:b.title||'New chat',project:b.project||null,messages:[],ts:Date.now()};us.chats.push(c);save();return send(res,200,c)}
    if(seg[0]==='chats'&&seg[1]){const c=us.chats.find(x=>x.id===seg[1]);if(!c)return send(res,404,{error:'nf'});
      if(!seg[2]&&req.method==='GET')return send(res,200,c);
      if(seg[2]==='tail'&&req.method==='GET')return send(res,200,{n:c.messages.length,sig:c.messages.length+'|'+c.messages.map(m=>(m.status||'-')+':'+(m.text||'').length).join(',')+'|'+c.title});
      if(!seg[2]&&req.method==='DELETE'){us.chats=us.chats.filter(x=>x!==c);save();return send(res,200,{ok:1})}
      if(seg[2]==='rename'){c.title=String(b.title||c.title).slice(0,80);save();return send(res,200,c)}
      if(seg[2]==='retry'&&req.method==='POST'){
        const m=c.messages.find(x=>x.id===String(b.message||''));
        if(!m||m.to!=='instinct')return send(res,404,{error:'no message'});
        if(m.status==='answered')return send(res,400,{error:'This message already got a reply.'});
        if(!BRIDGE_OWNERS.includes(email))return send(res,403,{error:'bridge_owner_only',message:'The Instinct email bridge is owner-only.'});
        const out=await mailOut(email,c,m);
        m.status=out.ok?'emailed':'failed';if(out.ok)delete m.err;else m.err=out.err;
        c.ts=Date.now();save();
        return send(res,200,{sent:out.ok,error:out.ok?undefined:out.err,chat:c})}
      if(seg[2]==='send'&&req.method==='POST'){
        const text=String(b.text||'').trim();if(!text)return send(res,400,{error:'empty'});
        const um={id:uid(),role:'user',text,ts:Date.now()};
        if(b.model==='instinct'){
          if(!BRIDGE_OWNERS.includes(email))return send(res,403,{error:'bridge_owner_only',message:'The Instinct email bridge is owner-only. Add your own free model key under Models to chat here, or ask the owner.'});
          um.to='instinct';um.status='sending';c.messages.push(um);if(c.title==='New chat')c.title=text.slice(0,40);c.ts=Date.now();
          const out=await mailOut(email,c,um);
          um.status=out.ok?'emailed':'failed';if(out.ok)delete um.err;else um.err=out.err;
          save();return send(res,200,{sent:out.ok,chat:c})}
        c.messages.push(um);if(c.title==='New chat')c.title=text.slice(0,40);c.ts=Date.now();
        let m=b.model==='builtin'?BUILTIN:us.models.find(x=>x.id===b.model);
        if(!m){c.messages.push({id:uid(),role:'assistant',who:'System',text:'No model selected. Add a free API key under Models, or pick one.',ts:Date.now(),error:true});save();return send(res,200,{chat:c})}
        let sys=[];const pr=us.projects.find(x=>x.id===c.project);if(pr&&pr.instructions)sys.push('Project "'+pr.name+'": '+pr.instructions);
        const sk=/^\/([\w-]+)\s*/.exec(text);let userText=text;
        if(sk){const s=us.skills.find(x=>x.name===sk[1]);if(s){sys.push('Skill '+s.name+': '+s.text);userText=text.slice(sk[0].length)||text}}
        const hist=c.messages.filter(x=>!x.error&&x.role&&x.to!=='instinct'&&x.who!=='Instinct').slice(-20).map(x=>({role:x.role,content:x===um?userText:x.text}));
        try{const out=await llm(m,[...(sys.length?[{role:'system',content:sys.join('\n')}]:[]),...hist]);c.messages.push({id:uid(),role:'assistant',who:m.label||m.model,text:out,ts:Date.now()})}
        catch(e){c.messages.push({id:uid(),role:'assistant',who:'System',text:String(e.message),ts:Date.now(),error:true})}
        save();return send(res,200,{chat:c})}
    }
    if(seg[0]==='projects'){
      if(req.method==='POST'){const x={id:uid(),name:String(b.name||'Untitled').slice(0,60),desc:String(b.desc||'').slice(0,200),instructions:String(b.instructions||'').slice(0,4000),ts:Date.now()};us.projects.push(x);save();return send(res,200,x)}
      if(req.method==='DELETE'&&seg[1]){us.projects=us.projects.filter(x=>x.id!==seg[1]);us.chats.forEach(c=>{if(c.project===seg[1])c.project=null});save();return send(res,200,{ok:1})}
    }
    if(seg[0]==='skills'){
      if(req.method==='POST'){const name=String(b.name||'').toLowerCase().replace(/[^a-z0-9-]/g,'-').slice(0,30);if(!name)return send(res,400,{error:'name'});const x={id:uid(),name,desc:String(b.desc||'').slice(0,200),text:String(b.text||'').slice(0,6000)};us.skills=us.skills.filter(s=>s.name!==name);us.skills.push(x);save();return send(res,200,x)}
      if(req.method==='DELETE'&&seg[1]){us.skills=us.skills.filter(x=>x.id!==seg[1]);save();return send(res,200,{ok:1})}
    }
    if(seg[0]==='models'){
      if(req.method==='POST'){if(!b.key||!b.base||!b.model)return send(res,400,{error:'base, model and key required'});
        const chk=await checkBase(b.base);
        if(!chk.ok)return send(res,400,{error:chk.err});
        const x={id:uid(),provider:String(b.provider||'Custom'),label:String(b.provider||'Custom')+' · '+b.model,base:String(b.base),model:String(b.model),key:encKey(String(b.key))};us.models.push(x);save();return send(res,200,pub(x))}
      if(req.method==='DELETE'&&seg[1]){us.models=us.models.filter(x=>x.id!==seg[1]);save();return send(res,200,{ok:1})}
    }
    return send(res,404,{error:'nf'});
  }
  // static
  let f=p==='/'?'/index.html':p;f=path.normalize(f).replace(/^(\.\.[\/\\])+/,'');
  const fp=path.join(__dirname,'public',f);
  if(!fp.startsWith(path.join(__dirname,'public'))||!fs.existsSync(fp)){res.writeHead(404);return res.end('Not found')}
  res.writeHead(200,{'content-type':fp.endsWith('.html')?'text/html; charset=utf-8':fp.endsWith('.css')?'text/css':'text/plain'});fs.createReadStream(fp).pipe(res);
  }catch(e){console.error(e);try{send(res,500,{error:'server'})}catch(_){}}
});
loadDB().then(()=>{const n=encryptExistingKeys();if(n){save();console.log('keys: encrypted '+n+' stored model key(s)')}srv.listen(PORT,()=>console.log('listening',PORT))});
