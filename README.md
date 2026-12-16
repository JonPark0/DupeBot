# DupeBot: Discord 중복 게시물 감지 봇

서버에 올라오는 글을 지켜보다가 **이전에 올라왔던 링크나 사진이 다시 올라오면** 이모지로 반응하고,
원본 게시물을 바로 아래에 전달(Forward)하거나 링크로 답장합니다.

- **링크**: 추적 파라미터·모바일 주소·embed 우회 도메인(fxtwitter 등)을 정규화해서 비교
- **사진**: 같은 파일(SHA-256)뿐 아니라 재압축·크기 변경된 같은 사진(64비트 dHash)도 감지
- **동영상**: 첨부한 동영상 파일이 완전히 같으면 감지 (다시 인코딩하거나 잘라낸 영상은 다른 파일로 봄)
- **비슷한 기사 (선택)**: 다른 주소로 올라온 같은 기사·영상을 AI가 판정 (Anthropic API, Baze 게이트웨이, OpenAI 호환 API 중 선택)
  (API 키가 없거나 API가 실패해도 나머지 기능은 그대로 동작)
- 메시지 원문과 이미지 파일은 저장하지 않습니다 (해시, Discord ID, 시각, 링크 미리보기 제목·설명만 저장)

## 구성

```
DupeBot (TypeScript, Node.js 26, discord.js v14)
├── Discord Gateway (메시지 생성·수정·삭제 이벤트)
├── PostgreSQL 18 (전용 컨테이너, pg_trgm)
└── LLM API (선택, 의미 기반 판정: Anthropic / Baze / OpenAI 호환)
```

## 설치

### 1. Discord 봇 만들기

1. [Developer Portal](https://discord.com/developers/applications) → New Application
2. **Bot** 탭 → Token 복사 → `DISCORD_TOKEN`, General Information의 Application ID → `DISCORD_CLIENT_ID`
3. **Bot → Privileged Gateway Intents → MESSAGE CONTENT INTENT** 켜기 (필수)
4. **OAuth2 → URL Generator**: scopes `bot`, `applications.commands`, 권한은 아래 표의 항목 선택 후 초대

| 권한 | 용도 |
|---|---|
| View Channels | 메시지 읽기 |
| Read Message History | 원본 메시지 조회, `/dupe backfill` |
| Add Reactions | 중복 표시 이모지 |
| Send Messages / Send Messages in Threads | 원본 전달, 링크 답장 |
| Embed Links | 답장 링크 미리보기 |

필요한 Gateway Intent: `Guilds`, `GuildMessages`, `MessageContent`

### 2. 실행

```bash
cp .env.example .env   # DISCORD_TOKEN, DISCORD_CLIENT_ID, POSTGRES_PASSWORD 입력
docker compose pull
docker compose up -d
docker compose logs -f dupe-bot
```

- 이미지는 GitHub Actions가 빌드해 `ghcr.io/jonpark0/dupebot`에 올립니다. 로컬 빌드: `docker compose up -d --build`
- DB는 이 compose의 전용 `postgres:18-alpine` 컨테이너(`dupebot-db`)를 쓰고, 데이터는 `./data/db`에 저장합니다. 다른 봇의 DB와 공유하지 않습니다.
- 스키마는 `db/migrations/NNN_*.sql`이며 봇이 시작할 때 아직 적용되지 않은 파일만 적용합니다(`schema_migrations`에 기록).
- 백업은 저장소가 아니라 서버의 공통 백업(`~/site-backup/backup.sh`, R2)이 맡습니다.
- 구성 규칙: [docker_dev_conventions / DB 규칙 v1](https://github.com/JonPark0/docker_dev_conventions/blob/main/docs/database.md)

## 명령어

| 명령 | 권한 | 설명 |
|---|---|---|
| `/dupe config` | 서버 관리 | 옵션 없이 실행하면 현재 설정 표시. `emoji`, `semantic_emoji`, `mode`(forward/reply/react/sticker), `threshold`(사진 유사도), `same_author_minutes`, `semantic`(AI 판정 on/off), `sticker`(스티커 이름, `none`=해제), `sticker_react` |
| `/dupe channel` | 서버 관리 | `include`(감시 목록에 추가. 목록이 있으면 그 채널만 감시), `exclude`(제외), `remove`, `clear`(모든 채널 감시) |
| `/dupe relay` | 서버 관리 | 링크 변환 봇 등록 (`add`/`remove`/`list`, `bot` 또는 `id`). 아래 [링크 변환 봇](#링크-변환-봇) 참고 |
| `/dupe backfill` | 서버 관리 | 과거 메시지 색인 (기본 1000개, 최대 20000개, `RETENTION_DAYS`보다 오래된 메시지에서 멈춤). **반응은 달지 않습니다**. 진행 상황은 `/status`와 로그에 표시 |
| `/status` | 모두 | DB 상태, AI 판정 상태(공급자·모델, 켜짐/일시 중지/예산 소진/꺼짐), 오늘 사용량, 색인 수(링크·이미지·동영상), 진행 중인 과거 메시지 색인 |
| 메시지 우클릭 → 앱 → **중복 아님** | 메시지 관리 | DupeBot의 반응·전달·답장을 지우고, 그 링크·사진을 앞으로 중복으로 보지 않음 |

스레드는 상위 채널의 감시/제외 설정을 따릅니다.

## 동작

1. 메시지가 올라오면 링크와 사진을 지문(해시)으로 만들어 저장합니다.
   Discord가 링크 미리보기(embed)를 나중에 붙이면 수정 이벤트에서 다시 확인합니다.
2. 같은 서버에 더 오래된 같은 지문이 있으면 반응합니다. 확인 순서: 같은 링크 → 같은 동영상 파일 → 같은 사진 파일 → 비슷한 사진(dHash. 기준 안의 사진 중 가장 가까운 사진을 원본으로 봄)
3. 반응 방식 (`mode`):
   - `forward` (기본): 이모지 + 원본 메시지를 바로 아래에 전달
   - `reply`: 이모지 + "이전에 올라온 게시물이에요: 링크 (작성자, 시각)" 답장 (알림 없음)
   - `react`: 이모지만
   - `sticker`: 재게시 글에 답글로 **서버 스티커** + "이전에 올라온 게시물이에요: 링크 (작성자, 시각)".
     `/dupe config mode:sticker sticker:스티커이름`으로 켭니다. 이 서버에 등록된 스티커만 쓸 수 있고,
     이모지 반응은 `sticker_react:true`일 때만 함께 답니다. 스티커가 지정되지 않았거나 삭제됐으면 이모지와 링크 답장으로 대신합니다.
     AI가 판정한 비슷한 기사는 이 모드에서도 이모지와 링크 답장입니다.
4. **비공개 채널 보호**: 원본이 다른 채널에 있고 @everyone 또는 새 작성자가 그 채널을 볼 수 없으면
   전달·답장 없이 이모지만 답니다 (`sticker` 모드에서는 링크 없이 스티커만).
5. 감지하지 않는 것: 봇·웹훅 메시지(`/dupe relay`로 등록한 링크 변환 봇은 제외), 전달(Forward)된 메시지, tenor/giphy 반응 GIF, Discord 자체 링크,
   기사 미리보기 썸네일(사이트 로고가 여러 기사에 재사용되므로), 64px 미만 이미지,
   같은 작성자가 `same_author_minutes`(기본 10분) 안에 다시 올린 것
6. 원본이 삭제됐으면 색인에서 지우고 그다음으로 오래된 게시물을 원본으로 씁니다.
   반응한 게시물(재게시)이 삭제되면 그 아래 전달하거나 답장한 봇 메시지도 지웁니다.
7. `RETENTION_DAYS`(기본 365일)가 지난 지문은 매일 삭제합니다.

### 링크 변환 봇

회원이 올린 `x.com` 링크를 지우고 `fixupx.com` 등으로 바꿔 다시 올리는 봇이 있으면, 기본 설정에서는
링크가 전부 봇 메시지가 되어 감지되지 않습니다. 그 봇을 등록하면:

```
/dupe relay action:add bot:@봇이름
/dupe backfill channel:#채널      # 이미 올라온 변환 글도 색인
```

- 등록한 봇의 글은 **그 글이 언급한 첫 번째 회원**이 올린 것으로 봅니다(같은 작성자 재게시 규칙, 비공개 채널 보호 모두 그 회원 기준).
  언급이 없으면 봇 자신이 작성자입니다.
- 봇 계정이 아닌 웹훅이나 앱으로 올라오는 경우 `id` 옵션에 웹훅 ID나 애플리케이션 ID를 넣습니다.
- 회원의 원래 글은 봇이 곧 지우므로, 등록한 봇이 있는 서버에서는 회원 글에 답하기 전에
  `RELAY_GRACE_MS`(기본 4초) 기다렸다가 글이 남아 있을 때만 반응합니다. 지워지면 봇이 다시 올린 글에 반응합니다.

### 비슷한 기사 판정 (AI, 선택)

판정에 쓸 LLM은 `LLM_PROVIDER`로 고릅니다. 지정하지 않으면 키가 설정된 첫 번째(anthropic, baze, openai 순서)를 씁니다.

| `LLM_PROVIDER` | 필요한 설정 | 기본 모델 |
|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-haiku-5-5` |
| `baze` | `BAZE_API_KEY` (BAZE → API Gateway에서 발급) | `claude-haiku-5-5` (Baze 게이트웨이의 Claude, 단가 동일) |
| `openai` | `OPENAI_BASE_URL`(기본 `https://api.openai.com/v1`), `OPENAI_API_KEY`, `LLM_MODEL` | 없음 (꼭 지정) |
| `none` | | 판정 끔 |

- `openai`는 Chat Completions(`/chat/completions`)와 JSON 스키마 응답(`response_format`)을 지원하는 서버면 됩니다.
  로컬 서버(Ollama, vLLM, LM Studio 등)는 키 없이도 쓸 수 있습니다.
- 모델은 `LLM_MODEL`로 바꿉니다. 예전 설정 `ANTHROPIC_MODEL`도 그대로 읽습니다.
- 모델을 바꾸면 `LLM_PRICE_INPUT_PER_MTOK` / `LLM_PRICE_OUTPUT_PER_MTOK`도 그 모델 단가로 맞춰야 일일 예산이 정확합니다.


정확히 일치하는 것이 없는 링크만 대상입니다.

1. 최근 14일 링크 중 미리보기 제목·설명이 비슷한 것(pg_trgm)을 최대 5개 고릅니다. 후보가 없으면 AI를 부르지 않습니다.
2. AI(기본 `claude-haiku-5-5`, JSON 스키마 출력)가 "같은 기사·사건·영상인가"를 판정합니다.
3. 확신도가 `SEMANTIC_MIN_CONFIDENCE`(기본 0.85) 이상이면 **다른 이모지**(🤔) + **링크 답장**만 답니다 (전달하지 않음).
4. 판정은 대기열에서 한 번에 하나씩 처리하고, 밀리면(`SEMANTIC_MAX_BACKLOG`) 새 요청은 건너뜁니다.

미리보기 텍스트는 웹페이지에서 온 신뢰할 수 없는 데이터로 취급합니다: JSON으로 구분해 넘기고,
그 안의 지시는 따르지 말라고 명시하며, 응답은 스키마·범위를 검사해 벗어나면 버립니다.

#### 장애 시 동작 (Failsafe)

| 상황 | 동작 |
|---|---|
| 선택한 공급자의 키(또는 `openai`의 `LLM_MODEL`) 없음 | 의미 판정 꺼짐. 링크·사진 감지는 그대로 |
| 크레딧·사용 한도 부족 (Anthropic 400 잔액 부족, 402, 429 insufficient_quota) | **6시간** 판정 건너뜀 (`ERROR` 로그), `/status`에 "크레딧 또는 사용 한도 부족" |
| 401 / 403 (키 오류) | 30분간 판정 건너뜀 (`ERROR` 로그) |
| 400 (요청 형식 오류) | 30분간 판정 건너뜀 (`ERROR` 로그) |
| 404 / 410 (모델 없음·폐기, 잘못된 주소) | 판정 꺼짐, `LLM_MODEL`이나 주소를 고친 뒤 재시작 필요 (`ERROR` 로그). 시작 시 한 번 호출해 미리 확인 |
| 429 / 5xx / 시간 초과 / 네트워크 오류 | 60초간 판정 건너뜀 (`WARN` 로그) |
| 거절(refusal), 출력 잘림, JSON 스키마 위반 | 그 링크만 판정 없이 넘어감 |
| 오늘 사용액이 `LLM_DAILY_BUDGET_USD` 이상 | 00:00 UTC까지 판정 건너뜀 |

사용량(호출 수, 토큰, USD)은 DB의 `llm_usage` 테이블에 날짜별로 저장되고 `/status`에 표시됩니다.
Anthropic Console에서 이 봇 전용 키를 만들고 workspace 지출 한도를 걸어 두면 2차 안전장치가 됩니다.

## 환경 변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `DISCORD_TOKEN` | (없음) | 봇 토큰 (필수) |
| `DISCORD_CLIENT_ID` | (없음) | Application ID (필수) |
| `POSTGRES_PASSWORD` | (없음) | DB 비밀번호 (필수, 영문·숫자·`-`·`_`만) |
| `POSTGRES_USER` / `POSTGRES_DB` | `dupebot` | DB 사용자 / 이름 |
| `DATABASE_URL` | compose가 생성 | Docker 밖에서 실행할 때만 직접 지정 |
| `DEFAULT_EMOJI` | `🔁` | 중복 이모지 (서버별로 `/dupe config`에서 변경) |
| `DEFAULT_SEMANTIC_EMOJI` | `🤔` | 비슷한 기사 이모지 |
| `DEFAULT_MODE` | `forward` | `forward` / `reply` / `react` / `sticker` (스티커는 서버별로 `/dupe config sticker:`로 지정) |
| `DEFAULT_HAMMING_THRESHOLD` | `4` | 같은 사진으로 볼 dHash 차이 (64비트 중). 밝기 변화가 적은 그림(어두운 캡처, 흰 배경 짤 등)은 서버 설정과 관계없이 2까지만 같은 사진으로 봄 |
| `DEFAULT_SAME_AUTHOR_MINUTES` | `10` | 같은 작성자 재게시 무시 시간 (0 = 항상 감지) |
| `RETENTION_DAYS` | `365` | 지문 보존 기간 (0이면 삭제하지 않음). `/dupe backfill`도 이보다 오래된 메시지에서 멈춤 |
| `RELAY_GRACE_MS` | `4000` | 링크 변환 봇이 등록된 서버에서 회원 글에 답하기 전 기다리는 시간 |
| `IMAGE_MAX_BYTES` | `20971520` | 이보다 큰 이미지는 건너뜀 |
| `VIDEO_MAX_BYTES` | `104857600` | 이보다 큰 동영상 첨부는 건너뜀 (0 = 동영상 감지 끔). 감지할 때마다 파일을 내려받아 해시를 계산 |
| `IMAGE_MIN_SIZE` | `64` | 가로·세로 중 하나라도 이보다 작으면 건너뜀 (px) |
| `LLM_PROVIDER` | 키가 있는 첫 공급자 | `anthropic` / `baze` / `openai` / `none` |
| `LLM_MODEL` | `claude-haiku-5-5` (`openai`는 없음) | 판정 모델 (예전 이름 `ANTHROPIC_MODEL`도 읽음) |
| `ANTHROPIC_API_KEY` | (없음) | `anthropic`용 키 |
| `BAZE_API_KEY` | (없음) | `baze`용 키 |
| `BAZE_BASE_URL` | `https://factchat-cloud.mindlogic.ai/v1/gateway` | Baze 게이트웨이 주소 |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | `openai`용 Chat Completions 기본 주소 |
| `OPENAI_API_KEY` | (없음) | `openai`용 키 (로컬 서버는 비워도 됨) |
| `LLM_TIMEOUT_MS` | `10000` | 요청 시간 제한 (재시도 1회) |
| `LLM_DAILY_BUDGET_USD` | `0.5` | 일일 사용 한도 (0 = 제한 없음) |
| `LLM_PRICE_INPUT_PER_MTOK` / `_OUTPUT_` | `0.1` / `0.5` | 예산 계산용 단가 (USD / 백만 토큰) |
| `SEMANTIC_MIN_CONFIDENCE` | `0.85` | 이 확신도 이상일 때만 반응 |
| `SEMANTIC_WINDOW_DAYS` | `14` | 후보로 볼 기간 |
| `SEMANTIC_MAX_CANDIDATES` | `5` | AI에 보낼 최대 후보 수 |
| `SEMANTIC_MIN_SIMILARITY` | `0.15` | 후보가 될 최소 pg_trgm 유사도 |
| `SEMANTIC_MAX_BACKLOG` | `20` | 판정 대기열 최대 길이 |
| `LOG_LEVEL` | `info` | `error` / `warn` / `info` / `debug` |

## 개발

```bash
npm install
npm run typecheck   # TypeScript 7
npm test            # DB·Discord·네트워크 없이 실행 (가짜 저장소·가짜 LLM 응답)
npm run build       # dist/ 로 컴파일 (Docker 이미지가 실행하는 것)
npm run dev         # src/index.ts 직접 실행 (Postgres 필요: compose.dev.yml로 db를 localhost에 띄움, .env 자동 로드)
```

- 테스트 범위: URL 정규화, dHash·해밍 거리, 링크·이미지 수집 규칙, 매칭(같은 작성자·허용 목록·수정 이벤트),
  전달/답장/반응 결정(비공개 채널 보호), AI 장애 처리(키 없음·인증 오류·크레딧 부족·429·404/410·거절·잘못된 JSON·예산, Anthropic과 OpenAI 호환 모두)
- 데이터 확인: `docker compose exec db psql -U dupebot -d dupebot -c "SELECT kind, count(*) FROM fingerprints GROUP BY kind;"`
