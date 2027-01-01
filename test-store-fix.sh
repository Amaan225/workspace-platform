#!/usr/bin/env bash
# Proves the store fix (commit "Store: Postgres is the only writer..."):
#   1. with no DATABASE_URL the app runs on the JSON file and says so
#   2. with DATABASE_URL unreachable, writes are refused with a clear message
#      instead of silently landing on the container's own disk
#   3. on boot a newer local document is pushed through instead of being
#      overwritten by a stale Postgres row
#   4. a stale local file never beats a newer Postgres row
#   5. when the store comes back, the app notices on its own and pushes the
#      in-memory document
# Runs against a stub `pg` module, so no database is needed.
set -u
cd "$(dirname "$0")"
PASS=0; FAIL=0
ok(){ echo "PASS: $1"; PASS=$((PASS+1)); }
bad(){ echo "FAIL: $1"; FAIL=$((FAIL+1)); }
TMP=$(mktemp -d)
PIDS=()
cleanup(){ for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; rm -rf "$TMP"; }
trap cleanup EXIT

# ---- stub pg: one row in app_state, held in a JSON file so tests can inspect it
mkdir -p "$TMP/pgmod/pg"
cat > "$TMP/pgmod/pg/index.js" <<'STUB'
const fs=require('fs');
const STATE=process.env.FAKEPG_STATE, FAIL=process.env.FAKEPG_FAIL;
const read=()=>{try{return JSON.parse(fs.readFileSync(STATE,'utf8'))}catch(e){return {doc:null,updated_at:null,log:[]}}};
const write=s=>fs.writeFileSync(STATE,JSON.stringify(s));
const down=()=>FAIL&&fs.existsSync(FAIL);
class Pool{
  async query(sql,params){
    if(down())throw new Error('connect ECONNREFUSED (stub store down)');
    const q=String(sql), s=read();
    if(/create table/i.test(q))return {rows:[]};
    if(/^select 1/.test(q.trim()))return {rows:[{x:1}]};
    if(/select doc, ?updated_at from app_state/i.test(q))return {rows:s.doc?[{doc:s.doc,updated_at:s.updated_at}]:[]};
    if(/insert into app_state\(id,doc,updated_at\)/i.test(q)){
      s.doc=JSON.parse(params[0]); s.updated_at=new Date().toISOString();
      s.log=(s.log||[]).concat(['upsert']); write(s); return {rows:[]};
    }
    if(/insert into app_state\(id,doc\)/i.test(q)){
      if(!s.doc){s.doc=JSON.parse(params[0]); s.updated_at=new Date().toISOString(); s.log=(s.log||[]).concat(['seed']); write(s)}
      return {rows:[]};
    }
    return {rows:[]};
  }
}
module.exports={Pool};
STUB

start(){ # start <name> <port> <datadir> [extra env as KEY=VAL ...]
  local name=$1 port=$2 data=$3; shift 3
  env PORT="$port" DATA_DIR="$data" SESSION_SECRET=testsecret ALLOWED_EMAILS=owner@example.com \
      DEV_LOGIN=1 BRIDGE_TOKEN=tok MAIL_WEBHOOK_URL=http://127.0.0.1:9/none \
      NODE_PATH="$TMP/pgmod" "$@" node server.js > "$TMP/$name.log" 2>&1 &
  local pid=$!; PIDS+=("$pid")
  for _ in $(seq 1 60); do
    if curl -s -m 2 -o /dev/null "http://127.0.0.1:$port/healthz"; then echo "$pid"; return 0; fi
    sleep 0.25
  done
  echo ""; return 1
}
healthz(){ curl -s -m 5 "http://127.0.0.1:$1/healthz"; }
cookie(){ curl -s -m 5 -o /dev/null -D - "http://127.0.0.1:$1/auth/dev" | tr -d '\r' | awk -F's=' '/^set-cookie: s=/{split($2,a,";");print "s="a[1]}'; }

# ---------- 1. no DATABASE_URL: file mode, writes work
D1="$TMP/d1"; mkdir -p "$D1"
P1=$(start file 3101 "$D1") || { bad "server did not start (file mode)"; }
H=$(healthz 3101)
echo "$H" | grep -q '"store":"file"' && ok "no DATABASE_URL: /healthz reports store:file" || bad "file mode healthz: $H"
C=$(cookie 3101)
CODE=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -X POST -H "cookie: $C" -H 'content-type: application/json' -d '{"title":"hello"}' "http://127.0.0.1:3101/api/chats")
[ "$CODE" = "200" ] && ok "no DATABASE_URL: a write still succeeds (file mode)" || bad "file mode write returned $CODE"
kill "$P1" 2>/dev/null

# ---------- 2. DATABASE_URL unreachable: writes refused, reads still served
D2="$TMP/d2"; mkdir -p "$D2"
P2=$(start down 3102 "$D2" DATABASE_URL=postgres://u:p@127.0.0.1:1/x) || { bad "server did not start (store down)"; }
H=$(healthz 3102)
echo "$H" | grep -q '"store":"down"' && ok "store unreachable: /healthz reports store:down" || bad "store-down healthz: $H"
C=$(cookie 3102)
BODY=$(curl -s -m 5 -X POST -H "cookie: $C" -H 'content-type: application/json' -d '{"title":"should not save"}' "http://127.0.0.1:3102/api/chats")
echo "$BODY" | grep -q 'nothing was saved' && ok "store unreachable: a write is refused with a clear message" || bad "store-down write body: $BODY"
CODE=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "cookie: $C" "http://127.0.0.1:3102/api/state")
[ "$CODE" = "200" ] && ok "store unreachable: reads still work" || bad "store-down read returned $CODE"
BC=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' -d '{"messages":[]}' "http://127.0.0.1:3102/api/bridge/ingest")
[ "$BC" = "503" ] && ok "store unreachable: the bridge write path is refused too" || bad "store-down bridge ingest returned $BC"
[ -f "$D2/db.json" ] && bad "store unreachable: something was written to the local file anyway" || ok "store unreachable: nothing was written to the local file"
kill "$P2" 2>/dev/null

# ---------- 3. newer local document wins at boot and is pushed through
D3="$TMP/d3"; mkdir -p "$D3"
cat > "$D3/db.json" <<'J'
{"users":{"fileuser@example.com":{"email":"fileuser@example.com","chats":[{"id":"aaaaaaaaaaaa","title":"from the file","messages":[],"ts":1}],"projects":[],"skills":[],"models":[]}}}
J
S3="$TMP/s3.json"; echo '{"doc":{"users":{"stale@example.com":{"email":"stale@example.com","chats":[],"projects":[],"skills":[],"models":[]}}},"updated_at":"2020-01-01T00:00:00.000Z","log":[]}' > "$S3"
P3=$(start newer 3103 "$D3" DATABASE_URL=postgres://stub FAKEPG_STATE="$S3") || { bad "server did not start (file newer)"; }
sleep 0.5
grep -q 'pushed the file document through' "$TMP/newer.log" && ok "boot: newer local file is pushed through to the store" || bad "boot push not logged: $(tail -3 "$TMP/newer.log")"
jq -e '.doc.users["fileuser@example.com"]' "$S3" >/dev/null 2>&1 && ok "boot: the store now holds the local document" || bad "boot: store doc is $(jq -c '.doc.users|keys' "$S3")"
H=$(healthz 3103); echo "$H" | grep -q '"store":"up"' && ok "boot: /healthz reports store:up after the push" || bad "after-push healthz: $H"
kill "$P3" 2>/dev/null

# ---------- 4. a stale local file never beats a newer row
D4="$TMP/d4"; mkdir -p "$D4"
echo '{"users":{"oldfile@example.com":{"email":"oldfile@example.com","chats":[],"projects":[],"skills":[],"models":[]}}}' > "$D4/db.json"
touch -d '2020-01-01' "$D4/db.json"
S4="$TMP/s4.json"; echo '{"doc":{"users":{"rowuser@example.com":{"email":"rowuser@example.com","chats":[{"id":"bbbbbbbbbbbb","title":"from the row","messages":[],"ts":2}],"projects":[],"skills":[],"models":[]}}},"updated_at":"2026-12-30T00:00:00.000Z","log":[]}' > "$S4"
P4=$(start older 3104 "$D4" DATABASE_URL=postgres://stub FAKEPG_STATE="$S4") || { bad "server did not start (row newer)"; }
sleep 0.5
grep -q 'loaded from postgres' "$TMP/older.log" && ok "boot: a newer store row is loaded over a stale local file" || bad "row load not logged: $(tail -3 "$TMP/older.log")"
C=$(cookie 3104)
curl -s -m 5 -o /dev/null -X POST -H "cookie: $C" -H 'content-type: application/json' -d '{"title":"new chat"}' "http://127.0.0.1:3104/api/chats"
sleep 1
jq -e '.doc.users["owner@example.com"].chats | map(.title) | index("new chat")' "$S4" >/dev/null 2>&1 \
  && ok "write: the new chat landed in the store alongside the row's user" || bad "write did not reach the store: $(jq -c '.doc.users|keys' "$S4")"
jq -e '.doc.users["oldfile@example.com"]' "$S4" >/dev/null 2>&1 && bad "write: the stale file's user was written to the store" || ok "write: the stale file's user was not written"
kill "$P4" 2>/dev/null

# ---------- 5. store goes down mid-run, then comes back: app notices by itself
D5="$TMP/d5"; mkdir -p "$D5"
S5="$TMP/s5.json"; echo '{"doc":null,"updated_at":null,"log":[]}' > "$S5"
FAILF="$TMP/fail.flag"; touch "$FAILF"
P5=$(start recover 3105 "$D5" DATABASE_URL=postgres://stub FAKEPG_STATE="$S5" FAKEPG_FAIL="$FAILF") || { bad "server did not start (recover)"; }
H=$(healthz 3105); echo "$H" | grep -q '"store":"down"' && ok "recover: store down at boot is reported" || bad "recover boot healthz: $H"
# a signed-in read creates the owner's record in memory while the store is down
curl -s -m 5 -o /dev/null -H "cookie: $(cookie 3105)" "http://127.0.0.1:3105/api/state"
rm -f "$FAILF"
UP=0
for _ in $(seq 1 45); do
  sleep 1
  healthz 3105 | grep -q '"store":"up"' && { UP=1; break; }
done
[ "$UP" = "1" ] && ok "recover: the app noticed the store came back within 45s" || bad "recover: store never reported up"
jq -e '.doc.users["owner@example.com"]' "$S5" >/dev/null 2>&1 && ok "recover: the in-memory document was pushed once the store returned" || bad "recover: nothing was pushed after recovery ($(jq -c '.doc' "$S5" | head -c 120))"
kill "$P5" 2>/dev/null

# ---------- 6. the 1-minute poll does not write: an ingest with nothing new must not touch the store
D6="$TMP/d6"; mkdir -p "$D6"
S6="$TMP/s6.json"; echo '{"doc":null,"updated_at":null,"log":[]}' > "$S6"
P6=$(start idle 3106 "$D6" DATABASE_URL=postgres://stub FAKEPG_STATE="$S6") || { bad "server did not start (idle)"; }
C=$(cookie 3106)
CHAT=$(curl -s -m 5 -X POST -H "cookie: $C" -H 'content-type: application/json' -d '{"title":"idle test"}' "http://127.0.0.1:3106/api/chats" | jq -r '.id')
curl -s -m 5 -o /dev/null -X POST -H "cookie: $C" -H 'content-type: application/json' -d "{\"id\":\"$CHAT\",\"title\":\"idle test\",\"messages\":[{\"role\":\"user\",\"text\":\"hi instinct\"}]}" "http://127.0.0.1:3106/api/restore"
sleep 1
BEFORE=$(jq -r '.log|length' "$S6")
curl -s -m 5 -o /dev/null -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' -d '{"messages":[]}' "http://127.0.0.1:3106/api/bridge/ingest"
sleep 1
AFTER=$(jq -r '.log|length' "$S6")
[ "$BEFORE" = "$AFTER" ] && ok "poll: an ingest with nothing new does not write to the store" || bad "poll: empty ingest wrote anyway ($BEFORE -> $AFTER)"
curl -s -m 5 -o /dev/null -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' \
  -d "{\"messages\":[{\"id\":\"m1\",\"from\":\"Instinct <mq9dyn@mail.instinct.com>\",\"subject\":\"[WS-$CHAT] idle test\",\"body\":\"a real reply\"}]}" \
  "http://127.0.0.1:3106/api/bridge/ingest"
sleep 1
AFTER2=$(jq -r '.log|length' "$S6")
[ "$AFTER2" -gt "$AFTER" ] && ok "poll: a real ingested message does write to the store" || bad "poll: a real ingest did not write ($AFTER -> $AFTER2)"
kill "$P6" 2>/dev/null

echo
echo "passed $PASS, failed $FAIL"
[ "$FAIL" = "0" ]
