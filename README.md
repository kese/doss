# doss.im — 소원 별하늘

로컬 수집기(유튜브 라이브 채팅) → 웹훅 → 별하늘 페이지. 서버는 Node 1개, DB는 PostgreSQL.

## 구성

- `server.mjs` — HTTP 서버 하나. 정적 페이지 + 웹훅 수신 + 소원 등록 + 별 밝기 + SSE 실시간 push
- `public/index.html` — 페이지 전체(캔버스 렌더러 + UI). 프레임워크 없음
- `public/favicon.svg` · `apple-touch-icon.png` — 아이콘
- `Dockerfile`, `docker-compose.yml` — 앱 + PostgreSQL 17
- `pgdata` 볼륨 — PostgreSQL 데이터 (컨테이너와 분리)
- Cloudflare Tunnel 은 저장소 밖에서 관리한다. `tunnel2.yml` 의 서비스 주소는 `http://127.0.0.1:8787` 이어야 한다(기존 8790).

## 실행 (Docker)

```sh
cp .env.example .env      # 값 채우기
docker compose up -d --build
curl -s http://127.0.0.1:8787/healthz
```

로그: `docker compose logs -f app`
중지: `docker compose down` (데이터는 유지)
데이터까지 삭제: `docker compose down -v`

## 환경변수

| 이름 | 필수 | 기본값 | 설명 |
|---|---|---|---|
| `POSTGRES_PASSWORD` | O | — | compose 의 DB 비밀번호. URL 에 들어가므로 영문·숫자만 권장 |
| `DATABASE_URL` | O | compose 가 자동 구성 | `postgres://sky:<password>@db:5432/sky` |
| `WEBHOOK_SECRET` | O | — | `X-Webhook-Secret` 비교 값 (`timingSafeEqual`) |
| `IP_SALT` | O | — | IP 해시 솔트 (sha256 앞 32자 저장) |
| `WISHES_PER_DAY` | X | `5` | IP당 하루 소원 한도 |
| `QUOTA_RESET_AT` | X | `0` | 한도 리셋 기준 시각(ms epoch). 0이면 KST 자정 |

## 웹훅

```
POST https://doss.im/webhook
Content-Type: application/json
X-Webhook-Secret: <WEBHOOK_SECRET>

{"events":[
  {"channel":"...","video_id":"...","message_id":"...","type":"textMessageEvent",
   "timestamp_usec":"1765710000000000","timestamp_kst":"2026-12-14 22:10:00",
   "author_name":"...","author_channel_id":"...","message_text":"...","raw_runs":[]}
]}
```

- 배열만 보내도 받는다(`[...]`).
- `message_id` 유니크. 같은 배치를 다시 보내도 중복은 버린다(재전송 안전).
- 응답: `{"ok":true,"accepted":N,"dupes":N,"skipped":N}` (빈 텍스트는 skip)
- 시크릿이 틀리면 `401`.

## API

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/api/stars?limit=60000` | 별 좌표/밝기 초기 로드 |
| GET | `/api/star/:id` | 별 하나의 소원문(비밀은 작성자 IP에만) |
| GET | `/api/recent?limit=6` | 최근 소원(비밀은 text=null) |
| POST | `/api/wish` | `{text, priv, cid, yaw, pitch}` 웹 소원 |
| POST | `/api/brighten` | `{id, on}` 밝히기(IP당 1회) |
| GET | `/api/stream` | SSE (`star`/`bulk`/`bright`, 20초 ping) |
| GET | `/healthz` | 상태 |

## 동작 규칙

- 소원은 IP당 하루 `WISHES_PER_DAY` 개
- 별 클릭 = 밝히기. IP당 별 하나에 1회, 다시 클릭하면 취소
- 자물쇠 모드 = 나만 보기. 남이 그 별에 호버하면 고정 문구만 보인다
- 밝기는 모든 접속자에게 SSE로 즉시 반영
- IP는 `CF-Connecting-IP` → `X-Forwarded-For` → socket 순으로 읽고 `IP_SALT` 로 해시해 저장

## 데이터 초기화

```sh
docker compose down -v
docker compose up -d --build
```
