# 메신저 채널 어댑터

도리는 네 메신저로 말한다: 디스코드, 텔레그램(도리방), 슬랙, 도리톡. 각자의 수신 프로그램은 **일부러 따로** 둔다 — 하나가 죽어도 나머지 셋은 계속 듣는다. 공통으로 묶는 것은 두 가지뿐이다: 메시지를 판(lead pane)에 넘길 때의 모양, 그리고 판이 쓴 답을 찾아 **온 방으로만** 돌려보내는 일.

## 지금 각 메신저가 듣는 곳

| 메신저 | 수신 프로그램 | launchd |
|---|---|---|
| 디스코드 | `dori inbound discord` — 게이트웨이 소켓 + 백필 (`messenger/discord-inbound.ts`) | `com.dori.superagent-discord` |
| 텔레그램 | `dori inbound telegram` — `getUpdates` 폴링 (`cli-telegram.ts` → `messenger/telegram-inbound.ts`) | 같은 프로세스 안에서 함께 돈다 |
| 슬랙 | `dori inbound slack` — 스레드/멘션 폴링 (`cli-slack.ts` → `messenger/slack-inbound.ts`) | 같은 프로세스 안에서 함께 돈다 |
| 도리톡 | `~/.dori-superagent/doritalk/mac-bridge.ts` — 허브 `/state` 폴링 | `com.dori.doritalk-mac` |

수신 쪽은 그대로 둔다. 소켓·폴링·오프셋·재연결은 메신저마다 다르고, 다른 것과 섞으면 한쪽 장애가 다른 쪽을 멈춘다.

## 공통 층

```
messenger/
  channel.ts        메신저 하나의 모양: RoomTarget(플랫폼·방·메시지·스레드)
                    RoomMessage(+글쓴이·본문·답장/멘션), Channel(prompt·limit·format·post)
                    splitForLimit(본문 자르기), postAnswer(한 번에 보내기), promptOf(판에 넣을 글)
  reply-loop.ts     공통 답 루프: 넘김 → 턴이 끝날 때까지 대기 → 판 로그에서 답 읽기 → 온 방으로만 답
  pane.ts           leadPane 해석과 그 판의 세션기록 찾기 (PR #11 고침이 사는 곳)
  answer-log.ts     세션기록 JSONL에서 마지막 assistant 답 읽기 (라우팅 줄·핸드오프 블록 제외)
  handoff.ts        판에 글 넣기 (초안 있으면 거부, backtick/`$( ` 는 모양만 바꿈)
  room-state.ts     대기 목록·로그 파일 (메신저별 이름으로 분리)
  session-log.ts    pid → 판의 세션 파일 (부팅 세대 확인)
```

메신저가 채우는 것은 `Channel` 하나뿐이다:

```ts
type Channel = {
  platform: "telegram" | "discord" | "slack" | "doritalk";
  limit?: number;                                     // 한 본문 최대 길이 (디코 2000자)
  format?: (text: string) => string;                  // 보내기 전 변환 (디코 링크 만들기)
  prompt: (m: RoomMessage, session: string) => string; // 판에 넣을 한 줄
  post: (t: RoomTarget, part: string, first: boolean) => Promise<readonly string[]>;
};
```

`startReplyLoop({ channel, stateName, stateDir, config, rts })` 에 넘기면 나머지는 같다. 지금 이 구조로 도는 것은 셋이다 — 디스코드(`discord-channel.ts`, `discord-answers.ts` 가 그 위의 얇은 층), 텔레그램(`telegram-channel.ts`, 수신은 `cli-telegram.ts`), 슬랙(`slack-channel.ts`, 수신은 `cli-slack.ts`). 도리톡은 이 PR 로 `doritalkChannel` 이 생겼고, 남은 일은 그 채널을 맥 다리 수신 경로에 꽂는 것이다 — `stateName: "doritalk"` 으로 루프를 띄우는 곳이 아직 없어, 지금 도리톡 답은 맥 다리(`~/.dori-superagent/doritalk/mac-bridge.ts`)가 올린다. 배선은 후속 PR 이다. 도리톡에서 `RoomTarget.room` 은 대화방 id 가 아니라 **답할 봇의 멤버 id**(`doritalk-say --as <봇>` 에 그대로 들어감)다 — 그 봇의 방이 곧 답할 곳이라서다. 수신 경로를 꽂을 때 `room` 에 방 id 를 넣으면 답이 엉뚱한 `--as` 로 간다.

## 답은 온 곳으로만
한 번 넘긴 메시지는 대기 목록(`<메신저>-reply-pending.json`)에 남고, 루프가 판의 턴이 끝난 뒤 그 방으로 답을 올리고 지운다. 다른 메신저의 대기 목록은 읽지 않으므로, 디코 글이 텔레로 새지 않는다(`channel-isolation.test.ts`).

판이 막 시작해 세션기록이 아직 없을 때(probe 가 foreground 를 못 주는 ~0.5초 창, #209)는 몇 번 재시도해 그 창 하나로 글을 잃지 않는다(`sessionPathForPaneWhenReady`).

답을 올리다 실패하면 **다시 시도하지 않는다** — 보내기는 이미 도착했을 수 있어 두 번째 시도가 같은 답을 방에 두 번 올린다. 모든 메신저에서 루프는 실패를 `<메신저>-replies.log` 에 기록한 뒤 대기 목록에서 지운다. 방에 한 줄로 알리는 것(`올리지 못했어요`, 보내기 시간 초과나 허브 응답 없음(curl 28/52/56)이면 도착했을 수 있어 `올렸는지 확인하지 못했어요`, 긴 답의 뒷부분이 실패하면 앞부분은 올라갔다고 함께 알림)은 지금 도리톡 채널(`doritalkChannel.post`)만 한다 — 디코·텔레·슬랙은 실패해도 방에는 아무것도 안 뜨고 로그에만 남는다. 답 자체는 판의 세션기록에 남아 있다. 실패를 로그 한 줄로만 남기면 답이 영구히 사라진 것처럼 보인다.

## 회귀 시험

| 파일 | 무엇을 지키나 |
|---|---|
| `channel-roundtrip.test.ts` | 디코·텔레·슬랙 각각: 방 글 → 판 넘김 → 답이 그 방에 한 번만 |
| `telegram-roundtrip.test.ts` | 텔레그램 수신 전체(`runTelegramInbound`): 무한 폴링 → 판 → 답이 그 주제로 |
| `slack-roundtrip.test.ts` | 슬랙 수신 전체(`runSlackInbound`): 폴링 → 판 → 답이 그 스레드로 |
| `channel-roundtrip-doritalk.test.ts` | 도리톡: 방 글 → 판 → 답이 그 봇 방으로 한 번만, 긴 답은 나눠서, 보내기 실패는 방에 알리고 기록한 뒤 다시 시도하지 않음 |
| `doritalk-channel-rules.test.ts` | 도리톡 채널 자체: 명령 한 번에 본문 하나, 본문 길이 상한으로 나눠 보내기, 보내기가 멈추면 잘라내기 |
| `channel-isolation.test.ts` | 같은 답 두 번 금지, 메신저 간 섞임 금지 |
| `pane-session.test.ts` | 판의 세션 고르기: 다른 레인 파일 금지, 부팅 세대, pgid, 재시도 |
| `discord-pane-miss.test.ts` | 판 못 찾음 note, probe.cwd 우선, list 1회 |
| `discord-*.test.ts` | 봇 호출 답, 놓친 대화, 답 자르기·링크 |

## 다음 메신저 옮기기

1. 그 클라이언트로 `Channel` 을 만든다 (텔레: topic 스레드 유지, 슬랙: thread_ts 유지).
2. 그 수신 경로가 `startReplyLoop(...).enqueue(message, sessionLog)` 를 부르게 한다.
3. `bun run ci` + 그 메신저 실물 1회 확인. 메신저 하나에 PR 하나.
