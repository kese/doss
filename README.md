# doss.im — 소원 별하늘

로컬 수집기(유튜브 라이브 채팅) → 웹훅 → 별하늘 페이지. 서버는 Node 1개, DB는 SQLite 1개.

## 구성

- `server.mjs` — HTTP 서버 하나. 정적 페이지 + 웹훅 수신 + 소원 등록 + 별 밝기 + SSE 실시간 push
- `public/index.html` — 페이지 전체(캔버스 렌더러 + UI). 프레임워크 없음
- `public/favicon.svg` · `apple-touch-icon.png` — 아이콘
- `data/sky.db` — SQLite (WAL). `wishes` + `votes`
- `tunnel2.yml` + `bin/cloudflared` — Cloudflare Tunnel (doss.im → 127.0.0.1:8790)
- `config.json` — 웹훅 시크릿, IP 해시 솔트, 하루 소원 한도

## 실행 / 중지

```sh
cd ~/.aside/u/0/services/wish-sky
./start.sh                 # 서버 + 터널 백그라운드 기동
kill $(cat run/server.pid) $(cat run/tunnel.pid)   # 중지
tail -f logs/server.log logs/tunnel.log            # 로그
```

## 부팅 때 자동 시작 (터미널에서 1회)

```sh
cp ~/.aside/u/0/services/wish-sky/im.doss.sky.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/im.doss.sky.plist
```

해제: `launchctl bootout gui/$(id -u)/im.doss.sky`

## 웹훅

```
POST https://doss.im/webhook
Content-Type: application/json
X-Webhook-Secret: <config.json 의 webhookSecret>

{"events":[
  {"channel":"...","video_id":"...","message_id":"...","type":"textMessageEvent",
   "timestamp_usec":"1765710000000000","timestamp_kst":"2026-12-14 22:10:00",
   "author_name":"...","author_channel_id":"...","message_text":"...","raw_runs":[]}
]}
```

- `message_id` 유니크. 같은 배치를 다시 보내도 중복은 버린다(재전송 안전).
- 응답: `{"ok":true,"accepted":N,"dupes":N,"skipped":N}` (빈 텍스트는 skip)
- 초당 수백 건도 받는다. 1~2초 배치 그대로 보내면 됨.

## API

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/api/stars?limit=60000` | 별 좌표/밝기 초기 로드 |
| GET | `/api/star/:id` | 별 하나의 소원문(비밀은 작성자 IP에만) |
| POST | `/api/wish` | `{text, priv, cid}` 웹 소원 |
| POST | `/api/brighten` | `{id}` 밝히기 토글(IP당 1회) |
| GET | `/api/stream` | SSE (`star`/`bulk`/`bright`) |
| GET | `/healthz` | 상태 |

## 동작 규칙

- 소원은 IP당 하루 5개 (`config.json` 의 `wishesPerDay`)
- 별 클릭 = 밝히기. IP당 별 하나에 1회, 다시 클릭하면 취소
- 자물쇠 모드 = 나만 보기. 남이 그 별에 호버하면 고정 문구만 보인다
- 밝기는 모든 접속자에게 SSE로 즉시 반영

## 데이터 초기화

```sh
kill $(cat run/server.pid)
rm -f data/sky.db data/sky.db-wal data/sky.db-shm
./start.sh
```
