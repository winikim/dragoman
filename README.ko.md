# dragoman

[English](README.md)

> 채팅 플랫폼 메시지를 CLI 기반 AI 에이전트로 라우팅하는 봇

**Dragoman**은 채팅 플랫폼(현재 Slack, 향후 Discord / Google Chat)의 메시지를 CLI 기반 AI 에이전트(**Claude Code**, **Codex**)로 전달하고 답변을 돌려주는 봇입니다. 하나의 프리셋에 여러 에이전트를 정의하고, 트리거 키워드로 라우팅하며, 교차 리뷰 기능도 지원합니다. 동시성·속도·쿼터 가드가 내장되어 사용량을 안전하게 관리합니다.

이름은 역사적인 *드라고만*(dragoman) — 제국의 교차로에서 언어와 문화를 중개한 통역관에서 유래했습니다. 이 프로젝트는 채팅 플랫폼과 CLI 에이전트 사이에서 같은 역할을 합니다.

## 설계 원칙

1. **CLI 네이티브** — 로컬 `claude` 및/또는 `codex` 바이너리를 서브프로세스로 실행합니다. API 키가 필요 없습니다 — CLI에 이미 설정된 인증을 그대로 사용합니다.
2. **기본 읽기 전용** — MCP 읽기 도구와 텍스트 생성만 허용합니다. `Bash`, `Write`, `Edit`, `MultiEdit`, `WebFetch`, `WebSearch`는 기본 비활성화입니다.
3. **멀티에이전트** — 하나의 프리셋에 여러 에이전트(Claude Code, Codex 등)를 정의할 수 있습니다. 트리거 키워드로 라우팅하고, 매칭이 없으면 기본 에이전트가 처리합니다.
4. **프리셋 기반** — 봇의 성격, 에이전트 구성, 도구, 가드 임계값이 모두 JSON 프리셋 파일에 있습니다. 코어 코드에 도메인 특화 문구가 없습니다.
5. **리뷰 모드** — 두 에이전트를 순차 실행해 교차 검증할 수 있습니다 (예: Claude가 답변, Codex가 비평).

## 아키텍처

```
Slack Bolt (SocketMode)
    └─ SlackHandler
        ├─ RateLimiter        (슬라이딩 윈도우)
        ├─ UsageTracker       (롤링 예산)
        ├─ ConcurrencyGuard   (글로벌 + 유저별 세마포어)
        └─ 에이전트 라우팅
              ├─ ClaudeCodeAgent  (claude -p 서브프로세스, NDJSON 파싱)
              ├─ CodexAgent       (codex exec --json, 스트리밍 이벤트)
              └─ MCP 서버         (에이전트별 mcp-servers.json으로 구성)
                    ├─ redash-server.js          (사전 등록 쿼리, 읽기 전용)
                    └─ consult-codex-server.js   (에이전트 간 상담)
```

### 메시지 라우팅

1. `reviewTriggers` 매칭 → **리뷰 모드** (기본 에이전트 답변 → `reviewWith` 에이전트가 비평)
2. 보조 에이전트의 `triggers` 매칭 → 해당 에이전트로 라우팅
3. 매칭 없음 → `primaryAgent`가 처리

**트리거 문법.** 트리거는 **메시지 시작 부분**에서 콜론 또는 공백이 뒤따르는 경우에만 매칭됩니다. 키워드 포함 검색이 *아닙니다*.

```
✅ "codex: 이 코드 설명해줘"      → 트리거 "codex" 매칭
✅ "codex 이 코드 설명해줘"       → 트리거 "codex" 매칭
❌ "codex한테 이거 물어봐"        → 매칭 안 됨 (codex가 메시지 시작 부분에 없음)
```

### 컨텍스트와 세션

- **스레드 기반 컨텍스트.** 사용자가 Slack 스레드에 답글을 달면, Dragoman이 해당 스레드의 이전 메시지들을 프롬프트 앞에 추가하여 에이전트에 멀티턴 컨텍스트를 제공합니다. **스레드에서 답글**을 달아야 대화가 이어집니다 — 최상위 메시지는 독립적입니다.
- **취소.** 같은 스레드에 새 메시지가 오면 진행 중인 요청이 취소됩니다.
### 가드

모든 수신 메시지는 에이전트에 도달하기 전에 세 가지 가드를 순서대로 통과합니다. 사용자는 항상 즉시 피드백을 받습니다 — 조용한 블로킹은 없습니다.

```
메시지 → RateLimiter → UsageTracker → ConcurrencyGuard → 에이전트
```

| 가드 | 역할 | 동작 방식 | 설정 필드 |
|------|------|----------|----------|
| **RateLimiter** | 버스트 트래픽 방지 | 60초 슬라이딩 윈도우. 직전 1분간 요청 수가 한도를 초과하면 거부. | `requestsPerMinute` (기본: 30) |
| **UsageTracker** | 총 사용량 상한 | 5시간 롤링 윈도우. 에이전트 호출마다 카운트하여 예산에 도달하면 이전 항목이 만료될 때까지 거부. CLI 쓰로틀링이나 예상치 못한 API 비용을 방지. | `dailyMessageBudget` (기본: 300) |
| **ConcurrencyGuard** | 병렬 에이전트 프로세스 제한 | 2단계 세마포어: 글로벌 상한 + 유저별 상한. 글로벌 슬롯이 가득 차면 요청이 **큐잉**되며, 사용자에게 "앞에 N건 대기 중" 메시지를 보낸 후 슬롯이 열리면 자동 실행. 유저별 초과와 큐 오버플로우는 즉시 거부. | `globalConcurrency` (기본: 5), `perUserConcurrency` (기본: 1), `maxQueueSize` (기본: 100) |

각 가드에는 프리셋 `messages` 블록에서 커스터마이징 가능한 메시지(`rateLimit`, `budgetExhausted`, `busy`, `queued`)가 매핑되어 있습니다. `queued` 메시지는 `{position}` 플레이스홀더를 지원합니다.

### Slack 포맷팅

AI 에이전트는 표준 Markdown을 출력하지만, Slack은 자체 마크업 형식(mrkdwn)을 사용합니다. Dragoman이 응답을 게시하기 전에 자동으로 변환합니다:

| Markdown | Slack 결과 |
|----------|-----------|
| `**bold**` | `*bold*` (Slack 볼드) |
| `# Heading` | `*Heading*` (볼드 텍스트) |
| `[text](url)` | `<url\|text>` (Slack 링크) |
| `---` | `───────────────` (수평선) |
| Markdown 표 | 네이티브 Slack **table 블록** (헤더 볼드) |

표는 Slack 네이티브 `table` 블록으로 렌더링됩니다 — 코드 블록 우회 방식이 아닙니다.

## 요구사항

1. **Node.js >= 22** — [다운로드](https://nodejs.org/)
2. **Claude Code CLI** — `npm i -g @anthropic-ai/claude-code && claude login`
3. Socket Mode가 활성화된 **Slack 앱** (아래 설정 참조)
4. *(선택)* 멀티에이전트 구성 시 **Codex CLI**

## 빠른 시작

> 이미 Slack 앱과 Claude CLI 로그인이 되어 있다면 5분 이내에 완료됩니다.

```bash
git clone <your-repo-url>
cd dragoman
npm install
cp .env.example .env
```

`.env`에 Slack 토큰을 입력합니다:
```bash
SLACK_BOT_TOKEN=xoxb-your-token
SLACK_APP_TOKEN=xapp-your-token
SLACK_SIGNING_SECRET=your-secret
```

봇을 시작합니다:
```bash
npm run dev
```

`⚡ dragoman running (preset=default)` 메시지가 나오면 정상 실행 중입니다. Slack에서 봇을 멘션해 보세요:

```
@YourBot 뭐 할 수 있어?
```

### Slack 앱 설정 (최초 1회)

1. [api.slack.com](https://api.slack.com)에서 새 Slack 앱을 생성합니다.
2. **Socket Mode**를 활성화하고 `connections:write` 스코프를 가진 App-Level Token을 생성 → `SLACK_APP_TOKEN`.
3. Bot 스코프: `app_mentions:read`, `chat:write`, `channels:history`, `im:history`, `im:read`, `im:write`, `mpim:history`, `mpim:read`, `mpim:write`.
4. 이벤트 구독: `app_mention`, `message.im`, `message.mpim`.
5. 워크스페이스에 앱을 설치하고 Bot Token (`xoxb-...`) 복사 → `SLACK_BOT_TOKEN`.
6. Basic Information에서 Signing Secret 복사 → `SLACK_SIGNING_SECRET`.

### 사용법

| 동작 | 예시 |
|------|------|
| 기본 에이전트에 질문 | `@bot 환불 정책이 뭐야?` |
| 특정 에이전트로 라우팅 | `@bot codex: 이 아키텍처 설명해줘` |
| 멀티턴 대화 | **같은 스레드**에 답글을 달아 컨텍스트 유지 |
| 교차 리뷰 | `@bot review: 이 설계가 맞나?` |

## 환경 변수

| 변수 | 필수 | 설명 |
|------|------|------|
| `SLACK_BOT_TOKEN` | O | Slack 봇 토큰 (`xoxb-...`) |
| `SLACK_APP_TOKEN` | O | Slack 앱 레벨 토큰 (`xapp-...`) |
| `SLACK_SIGNING_SECRET` | O | Slack 서명 시크릿 |
| `DRAGOMAN_PRESET` | X | 프리셋 파일 경로 (기본: `./presets/default.json`) |
| `CLAUDE_BIN` | X | Claude Code 바이너리 경로 (기본: `claude`) |
| `REDASH_URL` | X | Redash 인스턴스 URL (Redash MCP 서버용) |
| `REDASH_API_KEY` | X | Redash API 키 |
| `REDASH_QUERIES_FILE` | X | 쿼리명 → Redash 쿼리 ID 매핑 JSON 파일 |
| `REDASH_MAX_AGE_SEC` | X | Redash 쿼리 캐시 최대 수명 초 (기본: 3600) |
| `REDASH_POLL_SECONDS` | X | Redash 작업 폴링 타임아웃 초 (기본: 180) |
| `CODEX_BIN` | X | Codex 바이너리 경로 (기본: `codex`) |
| `CODEX_MODEL` | X | Codex 모델명 |
| `CODEX_REASONING_EFFORT` | X | Codex 추론 노력 수준 |
| `CODEX_CWD` | X | Codex 에이전트 작업 디렉토리 |
| `CODEX_TIMEOUT_MS` | X | Codex 실행 타임아웃 ms (기본: 120000) |

## 프리셋

**프리셋**은 하나의 Dragoman 인스턴스를 구성하는 JSON 파일입니다: 어떤 에이전트를 실행하고, 메시지를 어떻게 라우팅하며, 가드 임계값을 어떻게 설정할지 정의합니다. 도메인 특화 문구는 프리셋에만 작성합니다.

### 프리셋 스키마

```ts
interface Preset {
  name: string;
  primaryAgent: string;              // 기본 에이전트 ID
  agents: AgentConfig[];             // 하나 이상의 에이전트
  reviewTriggers?: string[];         // 리뷰 모드 활성화 키워드
  reviewWith?: string;               // 리뷰/비평 에이전트 ID
  guards: {
    globalConcurrency: number;       // 최대 동시 요청 수 (기본: 5)
    perUserConcurrency: number;      // 유저별 최대 (기본: 1)
    requestsPerMinute: number;       // 분당 속도 제한 (기본: 30)
    dailyMessageBudget: number;      // 롤링 메시지 예산 (기본: 300)
    maxQueueSize?: number;           // 최대 큐 대기 수 (기본: 100)
  };
  messages?: {                       // 봇 메시지 커스터마이징 (선택)
    loading?: string;               // 에이전트 처리 중 표시
    rateLimit?: string;             // 속도 제한 시 표시
    busy?: string;                  // 유저별 초과 또는 큐 오버플로우 시 표시
    queued?: string;                // 큐 대기 시 표시; {position} 플레이스홀더 지원
    budgetExhausted?: string;       // 쿼터 초과 시 표시
    noResponse?: string;            // 에이전트가 빈 응답을 반환할 때 표시
    error?: string;                 // 에러 발생 시 표시
  };
}

interface AgentConfig {
  id: string;
  runtime: 'claude-code' | 'codex';
  displayName: string;
  triggers?: string[];               // 이 에이전트로 라우팅하는 키워드
  cwd?: string;                      // 작업 디렉토리 (양쪽 런타임, 아래 참조)
  // Claude Code 전용
  systemPrompt?: string;
  mcpConfigPath?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions';
  // Codex 전용
  bin?: string;
  model?: string;
  reasoningEffort?: string;
}
```

### 기본 프리셋

`presets/default.json`은 단일 Claude Code 에이전트를 사용하는 최소 구성의 Q&A 봇입니다. 읽기 전용이며 도메인 특화 문구가 없습니다.

### 직접 프리셋 작성하기

1. `presets/default.json`을 `presets/<이름>.local.json`으로 복사합니다 (gitignore 대상).
2. `agents` 배열에 에이전트를 정의합니다. 각 에이전트에 `id`, `runtime`, `displayName`이 필요합니다.
3. `primaryAgent`에 기본 메시지를 처리할 에이전트 ID를 설정합니다.
4. 보조 에이전트에 `triggers`를 추가해 키워드 기반 라우팅을 설정합니다.
5. 선택적으로 `reviewTriggers`와 `reviewWith`를 설정해 교차 리뷰를 활성화합니다.
6. `.env`에 `DRAGOMAN_PRESET=./presets/<이름>.local.json`을 설정합니다.

### `cwd`로 지식 기준점 설정

`cwd` 필드는 에이전트 서브프로세스의 **작업 디렉토리**를 설정합니다. Claude Code 에이전트에서 특히 유용합니다: Claude Code는 작업 디렉토리의 `CLAUDE.md`를 자동으로 로드하므로, `cwd`가 곧 **지식 기준점**이 됩니다.

```json
{
  "id": "assistant",
  "runtime": "claude-code",
  "cwd": "/path/to/your/knowledge",
  "systemPrompt": "당신은 Q&A 봇입니다..."
}
```

이렇게 설정하면:
- Claude Code가 `/path/to/your/knowledge` 안에서 실행되며 해당 디렉토리의 `CLAUDE.md`를 자동 로드
- 지식 디렉토리의 `CLAUDE.md`에 구조, 용어집, 규칙 등을 정의하면 에이전트가 이를 기준으로 동작
- `Read`, `Grep`, `Glob` 호출이 이 디렉토리 기준으로 상대 경로 해석
- dragoman 프로세스 자체는 영향 없음 — 에이전트 서브프로세스만 이 `cwd`를 사용

`cwd`를 생략하면 에이전트는 dragoman의 작업 디렉토리를 상속합니다.

### 예시: 멀티에이전트 프리셋

```json
{
  "name": "my-team",
  "primaryAgent": "assistant",
  "agents": [
    {
      "id": "assistant",
      "runtime": "claude-code",
      "displayName": "어시스턴트",
      "systemPrompt": "당신은 엔지니어링 팀의 Slack 도우미 봇입니다...",
      "mcpConfigPath": "./mcp-servers.json",
      "allowedTools": [],
      "disallowedTools": ["Bash", "Write", "Edit", "MultiEdit", "WebFetch", "WebSearch"],
      "permissionMode": "bypassPermissions"
    },
    {
      "id": "codex",
      "runtime": "codex",
      "displayName": "Codex",
      "triggers": ["codex", "코덱스"],
      "model": "o4-mini",
      "reasoningEffort": "high"
    }
  ],
  "reviewTriggers": ["리뷰", "토론", "review"],
  "reviewWith": "codex",
  "guards": {
    "globalConcurrency": 5,
    "perUserConcurrency": 1,
    "requestsPerMinute": 30,
    "dailyMessageBudget": 300
  }
}
```

## MCP 서버

`mcp-examples/` 디렉토리에 레퍼런스 구현이 있습니다:

| 서버 | 설명 |
|------|------|
| `redash-server.js` | **사전 등록된** Redash 쿼리 ID만 실행합니다. 임의 SQL을 수락하지 않습니다. 파라미터 쿼리와 폴링 타임아웃을 지원합니다. |
| `consult-codex-server.js` | Codex CLI로 프롬프트를 전달해 에이전트 간 상담을 MCP로 제공합니다. |

`mcp-servers.json`에 서버를 등록합니다. 환경 변수 치환(`${REDASH_URL}`, `${REDASH_API_KEY}` 등)이 Claude Code CLI에 의해 지원됩니다.

어떤 MCP 서버든 추가할 수 있습니다 — Dragoman은 특정 서버에 의존하지 않고, 프리셋의 허용 목록만 참조합니다.

## 팀에 맞게 커스터마이징

1. **프리셋** — `.local.json` 프리셋에 팀의 역할, 규칙, 용어를 작성하세요.
2. **지식** — 에이전트 설정의 `cwd`를 팀이 관리하는 마크다운 문서 디렉토리로 지정하세요. Claude Code가 해당 디렉토리의 `CLAUDE.md`를 자동 로드하여 봇의 검색 가능한 지식 기준점이 됩니다.
3. **데이터 소스** — 읽기 전용 데이터 소스용 MCP 서버를 추가하세요 (Redash, Metabase, Notion, Confluence 등).
4. **에이전트** — 세컨드 오피니언용 Codex 에이전트를 추가하거나, 서로 다른 시스템 프롬프트를 가진 여러 Claude Code 에이전트를 역할별로 구성할 수 있습니다.
5. **가드** — 프리셋에서 `globalConcurrency` / `dailyMessageBudget`을 조정하세요. 소규모 팀이라면 기본값(5 / 300)이 안전한 출발점입니다.

### 예시 프리셋

`presets/examples/` 디렉토리에 바로 사용할 수 있는 출발점이 있습니다:

| 파일 | 설명 |
|------|------|
| `simple-qa.json` | 최소 구성 단일 에이전트 Q&A 봇 (중립 톤) |
| `persona-bot.json` | 커스텀 페르소나 봇 — 이름, 성격, 말투, 커스텀 메시지 |
| `multi-agent.json` | Claude Code + Codex 듀얼 에이전트 + 리뷰 모드 |
| `knowledge-bot.json` | `cwd` 기반 지식 Q&A 봇 + 도메인 라우팅 |

하나를 `presets/my-bot.local.json`으로 복사하고, 수정한 뒤 `DRAGOMAN_PRESET=./presets/my-bot.local.json`으로 지정하세요.

## 운영 배포

[pm2](https://pm2.keymetrics.io/)가 필요합니다 (`npm i -g pm2`):

```bash
npm run build
npm run pm2:start     # pm2로 시작
npm run pm2:restart   # 환경 변수 리로드와 함께 재시작
npm run pm2:stop      # 중지
npm run pm2:logs      # 로그 확인
```

## 제한사항

1. **제공자 ToS 확인 필요.** Dragoman 자체는 MIT 라이선스이지만, 단일 CLI 로그인으로 여러 사용자를 라우팅하는 것이 AI 제공자의 이용약관에 부합하는지는 배포 시나리오에 따라 다릅니다. 해당 ToS(Anthropic, OpenAI 등)를 확인하세요.
2. **PII 미편집.** MCP 서버가 민감 데이터를 반환하면, 집계값이나 마스킹된 값을 반환하도록 설계하세요. Dragoman은 자체 편집을 하지 않습니다.
3. **권한 강화는 사용자 책임.** 민감한 도구에 대해서는 프리셋의 시스템 프롬프트나 MCP 서버 레벨에서 사용자 허용 목록 확인을 추가하세요.
4. **CLI 드리프트.** `claude -p`와 `codex exec`의 플래그 세트가 버전 간 변경될 수 있습니다. 업그레이드 후 `src/agents/`의 인자를 검증하세요.

## 파일 구조

```
dragoman/
├── package.json
├── tsconfig.json
├── ecosystem.config.js       # pm2 설정
├── .env.example
├── .gitignore
├── LICENSE
├── README.md                 # 영문 README
├── README.ko.md              # 한글 README
├── mcp-servers.json          # MCP 서버 레지스트리
├── presets/
│   ├── default.json          # 범용 기본 프리셋 (단일 Claude Code 에이전트)
│   └── examples/
│       ├── simple-qa.json    # 최소 Q&A
│       ├── persona-bot.json  # 커스텀 페르소나 (이름, 말투, 메시지)
│       ├── multi-agent.json  # Claude Code + Codex 리뷰 모드
│       └── knowledge-bot.json # cwd 기반 지식 Q&A
├── src/
│   ├── index.ts              # 진입점; 프리셋 로드, 에이전트 생성, 핸들러 연결
│   ├── types.ts              # Preset, AgentConfig, GuardConfig 인터페이스
│   ├── agent.ts              # Agent 인터페이스 + 트리거 매칭 유틸리티
│   ├── slack-handler.ts      # Slack 이벤트 → 라우팅 → 가드 → 에이전트
│   ├── claude-handler.ts     # claude -p 서브프로세스 래퍼 + 세션 맵
│   ├── concurrency-guard.ts  # 글로벌 + 유저별 세마포어
│   ├── rate-limiter.ts       # 슬라이딩 윈도우 속도 제한
│   ├── usage-tracker.ts      # 롤링 쿼터 가드
│   └── agents/
│       ├── claude-code-agent.ts  # Claude Code 런타임 (NDJSON, 세션 유지)
│       └── codex-agent.ts        # Codex 런타임 (JSON 이벤트 스트림)
└── mcp-examples/
    ├── redash-server.js          # 사전 등록 Redash 쿼리 (읽기 전용)
    └── consult-codex-server.js   # 에이전트 간 Codex 상담
```

## 로드맵

- **Phase K2** — 추가 MCP 서버 예제 (Notion, Confluence, 벡터 검색)
- **Phase K3** — 유저별 장기 기억 MCP 서버
- **Phase A1** — Discord, Google Chat 어댑터
- **Phase D1** — CLI 계약 테스트 + 드리프트 대응 스냅샷 테스트
- **Phase W1** — PR 생성 모드 (워크트리 격리 + 휴먼 승인 게이트)

## 라이선스

[MIT](LICENSE)
