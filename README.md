# doss.im — 소원 별하늘

로컬 수집기(유튜브 라이브 채팅) → 웹훅 → 별하늘 페이지. 서버는 Node 1개, DB는 PostgreSQL.

## 구성

- `server.mjs` — HTTP 서버 하나. 정적 페이지 + 웹훅 수신 + 소원 등록 + 별 밝기 + SSE 실시간 push
- `public/index.html` — 페이지 전체(캔버스 렌더러 + UI). 프레임워크 없음
- `public/favicon.svg` · `apple-touch-icon.png` — 아이콘
- `Dockerfile`, `docker-compose.yml` — 앱 + PostgreSQL 17
- `pgdata` 볼륨 — PostgreSQL 데이터 (컨테이너와 분리)
- Cloudflare Tunnel 은 저장소가 아니라 서버에서 관리한다. `/etc/cloudflared/config.yml` 의 ingress 는 `http://127.0.0.1:8787` (doss.im, www.doss.im), 자격증명은 `/etc/cloudflared/creds.json` (root 600).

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
- 수집기는 User-Agent를 명시할 것(예: `doss-collector/1.0`). 파이썬·노드 기본 UA는 Cloudflare 봇 차단에 걸려 `403` 이 날 수 있다.
- 소원이 아닌 채팅은 저장하지 않는다: 한 글자, 한글/영문이 없는 메시지(숫자·이모지·기호만), `!`/`/` 명령, 인사말만 있는 메시지, 감탄사만 있는 메시지(`우와`, `대박` 등). 응답의 `skipped` 로 집계된다.
- 욕설·비하·혐오 표현과 정치 발언(정치인·정당·탄핵 등)도 저장하지 않는다. 웹훅은 `skipped`, `/api/wish` 는 `400 {"error":"blocked"}` 로 응답한다.
- YouTube 이모지 shortcode(`:red_heart:`)는 유니코드(❤️)로 변환하고, 알 수 없는 코드는 제거한다. 시간(`02:27:48`)은 그대로 둔다.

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
- IP는 Cloudflare Tunnel이 강제 설정하는 `CF-Connecting-IP` 만 신뢰한다(없으면 소켓 주소). `X-Forwarded-For` 는 위조 가능하므로 쓰지 않는다. 저장 시 `IP_SALT` 로 해시

## 운영 구조 (2026-12-14 이관 후)

- 공개 진입: Cloudflare → Tunnel `doss-im-sky2` (`58fa2605-d1f3-41ac-926f-fdf277ccb579`) → 이 서버의 `127.0.0.1:8787`
- 터널 서비스: systemd `cloudflared.service` (enabled, active). 설정 `/etc/cloudflared/config.yml`, 자격증명 `/etc/cloudflared/creds.json` (root 600)
- 앱 컨테이너: `doss-app-1` (node:24-alpine, `127.0.0.1:8787->8787`)
- DB 컨테이너: `doss-db-1` (postgres:17-alpine). 호스트 loopback `127.0.0.1:5433` → 컨테이너 5432 로만 노출(외부 비공개). SSH 터널로 접속: `ssh -N -L 5433:127.0.0.1:5433 ubuntu@<서버>` 후 DBeaver 에서 `127.0.0.1:5433`, db `sky`, user `sky`
- 데이터 볼륨: `doss_pgdata` → `/var/lib/docker/volumes/doss_pgdata/_data`
- 앱 비밀값: `/home/ubuntu/projects/doss/.env` (600, git 제외)

## 백업

- 스크립트: `/home/ubuntu/.hermes/scripts/doss-db-backup.sh` (pg_dump → gzip, 7일 보관)
- 타이머: `doss-db-backup.timer` 매일 04:20 KST
- 경로: `/home/ubuntu/backup/doss-YYYYMMDD.sql.gz` (600)
- 실패 시에만 텔레그램 알림. 복구 검증은 임시 DB(`doss_verify`)에 복원 후 count 확인.

## 감시·자동 차단 (week.im 과 동일한 규칙 기반)

- 앱이 접근 로그를 `logs/access.log` (JSON 라인)에 남기고, 컨테이너 밖으로 `./logs` 볼륨으로 노출
- 앱 내부 자동 차단: 1시간에 4xx 150건 또는 스캔 경로 2건이면 해당 IP를 8시간 차단(429). 8시간 차단이 끝난 뒤 다시 시도하면(2번째 차단) 바로 영구 차단(재공격 누적 기준 30일). `logs/ip-blocks.json` 에 저장
- `doss-watch.timer` (5분): 5xx 급증, 스캔 급증, 단일 IP 폭주, SSH 인증 실패, 핵심 파일 변조(FIM), 백업 신선도, 컨테이너/터널 상태, 디스크, healthz 확인 후 텔레그램 알림
- `doss-watch-deadman.timer` (10분): 감시가 20분 이상 멈추면 경고
- 상태 파일: `/home/ubuntu/.hermes/state/doss-watch.json`

## 변경 이력

- 2026-12-14: SQLite → PostgreSQL 17 이관, Docker compose 구성. 기존 60,408건(id 보존) + votes 2건 임포트. Cloudflare Tunnel 을 맥(8790)에서 이 서버(8787)로 이전. 일일 백업 추가.

## 데이터 초기화

```sh
docker compose down -v
docker compose up -d --build
```
