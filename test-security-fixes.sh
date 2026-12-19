#!/bin/bash
# Local proof for the three security fixes: SSRF guard, key encryption, rate limits.
set -u
cd /downloads/wsapp
export DEV_LOGIN=1 ALLOWED_EMAILS=amaank7007@gmail.com BRIDGE_TOKEN=testtok SESSION_SECRET=stable-test-secret KEY_SECRET=stable-key-secret
export DATA_DIR=/tmp/wssec-data
rm -rf "$DATA_DIR"; mkdir -p "$DATA_DIR"
PORT=3200 node server.js > /tmp/secapp.log 2>&1 &
APP=$!
sleep 1.5
curl -s -c /tmp/ck2.txt -o /dev/null -L http://127.0.0.1:3200/auth/dev
B=http://127.0.0.1:3200

echo '=== 1. SSRF guard on the model base URL ==='
for base in "http://example.com/v1" "https://127.0.0.1/v1" "https://169.254.169.254/latest" "https://localhost/v1" "https://localtest.me/v1" "https://10.0.0.5/v1" "https://[::1]/v1"; do
  printf '%-32s -> ' "$base"
  curl -s -b /tmp/ck2.txt -H 'content-type: application/json' \
    -d "{\"provider\":\"Custom\",\"base\":\"$base\",\"model\":\"m\",\"key\":\"sk-test-123\"}" \
    $B/api/models
  echo
done
echo '--- a public one must be accepted ---'
RESP=$(curl -s -b /tmp/ck2.txt -H 'content-type: application/json' \
  -d '{"provider":"Custom","base":"https://example.com/v1","model":"m","key":"sk-test-123"}' $B/api/models)
echo "$RESP"

echo
echo '=== 2. key encrypted at rest ==='
sleep 0.5
node -e "
const db=require('/tmp/wssec-data/db.json');
const m=db.users['amaank7007@gmail.com'].models[0];
console.log('stored key prefix :',String(m.key).slice(0,12));
console.log('plaintext present :',JSON.stringify(db).includes('sk-test-123'));
"

echo
echo '=== 3. decryption round trip (send reaches the model endpoint, not a decrypt error) ==='
CHAT=$(curl -s -b /tmp/ck2.txt -H 'content-type: application/json' -d '{"title":"sec"}' $B/api/chats | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).id))")
MID=$(curl -s -b /tmp/ck2.txt $B/api/state | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).models[0].id))")
curl -s -b /tmp/ck2.txt -H 'content-type: application/json' -d "{\"text\":\"hi\",\"model\":\"$MID\"}" "$B/api/chats/$CHAT/send" \
 | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const c=JSON.parse(s).chat;const last=c.messages[c.messages.length-1];console.log('reply:',(last.text||'').slice(0,120))})"

echo
echo '=== 4. legacy plaintext key is encrypted on boot ==='
kill $APP 2>/dev/null; sleep 0.7
node -e "
const fs=require('fs'),p='/tmp/wssec-data/db.json',db=JSON.parse(fs.readFileSync(p,'utf8'));
db.users['amaank7007@gmail.com'].models[0].key='sk-legacy-plain';
fs.writeFileSync(p,JSON.stringify(db));
console.log('seeded plaintext key: sk-legacy-plain');
"
PORT=3200 node server.js > /tmp/secapp2.log 2>&1 &
APP=$!
sleep 1.5
grep -i 'keys: encrypted' /tmp/secapp2.log
node -e "
const db=require('/tmp/wssec-data/db.json');
const m=db.users['amaank7007@gmail.com'].models[0];
console.log('after boot prefix :',String(m.key).slice(0,12));
console.log('plaintext present :',JSON.stringify(db).includes('sk-legacy-plain'));
"
curl -s -c /tmp/ck2.txt -o /dev/null -L $B/auth/dev

echo
echo '=== 5. rate limits ==='
echo '--- per-IP on /api, unauthenticated (limit 300/min), spoofed first XFF entry, same real IP ---'
IP429=0; IPFIRST=0
for i in $(seq 1 330); do
  c=$(curl -s -o /dev/null -w '%{http_code}' -H "x-forwarded-for: 198.18.0.$i, 203.0.113.77" $B/api/state)
  if [ "$c" = "429" ]; then IP429=$((IP429+1)); [ "$IPFIRST" = "0" ] && IPFIRST=$i; fi
done
echo "429 responses: $IP429, first at request $IPFIRST (expected first at 301, proving the spoofed entry is ignored)"
echo '--- per-session on /api (limit 240/min), unique real IP per request ---'
kill $APP 2>/dev/null; sleep 0.7
PORT=3200 node server.js > /tmp/secapp3.log 2>&1 &
APP=$!
sleep 1.5
curl -s -c /tmp/ck2.txt -o /dev/null -L $B/auth/dev
S429=0; SFIRST=0
for i in $(seq 1 260); do
  c=$(curl -s -o /dev/null -w '%{http_code}' -b /tmp/ck2.txt -H "x-forwarded-for: 198.51.100.$i" $B/api/state)
  if [ "$c" = "429" ]; then S429=$((S429+1)); [ "$SFIRST" = "0" ] && SFIRST=$i; fi
done
echo "429 responses: $S429, first at request $SFIRST (expected first at 241)"
echo '--- auth route (limit 30/min per IP) ---'
A429=0; AFIRST=0
for i in $(seq 1 40); do
  c=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H 'x-forwarded-for: 203.0.113.9' -d '{"credential":"x"}' $B/auth/gis)
  if [ "$c" = "429" ]; then A429=$((A429+1)); [ "$AFIRST" = "0" ] && AFIRST=$i; fi
done
echo "429 responses: $A429, first at request $AFIRST (expected first at 31)"
echo '--- normal use stays under the limits: 200 reads, one IP, one session ---'
kill $APP 2>/dev/null; sleep 0.7
PORT=3200 node server.js > /tmp/secapp4.log 2>&1 &
APP=$!
sleep 1.5
curl -s -c /tmp/ck2.txt -o /dev/null -L $B/auth/dev
N429=0
for i in $(seq 1 200); do
  c=$(curl -s -o /dev/null -w '%{http_code}' -b /tmp/ck2.txt -H 'x-forwarded-for: 203.0.113.55' $B/api/state)
  [ "$c" = "429" ] && N429=$((N429+1))
done
echo "429 responses in 200 reads: $N429 (expected 0)"
echo '--- a chat send loop hits its own tighter limit (20/min) ---'
CHAT2=$(curl -s -b /tmp/ck2.txt -H 'content-type: application/json' -d '{"title":"rl"}' $B/api/chats | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).id))")
E429=0; EFIRST=0
for i in $(seq 1 25); do
  c=$(curl -s -o /dev/null -w '%{http_code}' -b /tmp/ck2.txt -H 'content-type: application/json' -H 'x-forwarded-for: 203.0.113.56' -d '{"text":"hi","model":"nope"}' "$B/api/chats/$CHAT2/send")
  if [ "$c" = "429" ]; then E429=$((E429+1)); [ "$EFIRST" = "0" ] && EFIRST=$i; fi
done
echo "429 responses: $E429, first at request $EFIRST (expected first at 21)"

kill $APP 2>/dev/null
echo done
