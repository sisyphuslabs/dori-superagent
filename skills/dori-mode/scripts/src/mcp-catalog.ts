/**
 * 원격 MCP 연결 카탈로그 — 공식 원격 MCP 서버 중 OAuth(동적 클라이언트 등록 + PKCE)를 스스로 지원하는 것만.
 * 2026-12-04 에 omo 5.1.70 의 실제 `/mcp auth-start` 로 후보들을 확인해 인가 주소 발급까지 되는 것만 남겼다.
 */
export type CatalogEntry = {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly url: string;
};

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: "notion",
    name: "Notion",
    category: "업무",
    description: "페이지와 데이터베이스를 찾고 읽고 씁니다",
    url: "https://mcp.notion.com/mcp",
  },
  {
    id: "linear",
    name: "Linear",
    category: "업무",
    description: "이슈를 찾고 만들고 상태를 바꿉니다",
    url: "https://mcp.linear.app/mcp",
  },
  {
    id: "atlassian",
    name: "Jira · Confluence",
    category: "업무",
    description: "Jira 이슈와 Confluence 문서를 다룹니다",
    url: "https://mcp.atlassian.com/v1/mcp",
  },
  {
    id: "monday",
    name: "monday.com",
    category: "업무",
    description: "보드와 아이템을 보고 바꿉니다",
    url: "https://mcp.monday.com/mcp",
  },
  {
    id: "granola",
    name: "Granola",
    category: "업무",
    description: "회의 노트와 결정 사항을 찾습니다",
    url: "https://mcp.granola.ai/mcp",
  },
  {
    id: "sentry",
    name: "Sentry",
    category: "개발",
    description: "에러와 이슈를 찾아 원인을 봅니다",
    url: "https://mcp.sentry.dev/mcp",
  },
  {
    id: "supabase",
    name: "Supabase",
    category: "개발",
    description: "프로젝트와 테이블, 로그를 봅니다",
    url: "https://mcp.supabase.com/mcp",
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    category: "개발",
    description: "계정과 도메인, 워커 상태를 봅니다",
    url: "https://mcp.cloudflare.com/mcp",
  },
  {
    id: "posthog",
    name: "PostHog",
    category: "데이터",
    description: "제품 지표와 이벤트를 조회합니다",
    url: "https://mcp.posthog.com/mcp",
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    category: "데이터",
    description: "모델과 데이터셋, Spaces 를 찾습니다",
    url: "https://huggingface.co/mcp",
  },
  {
    id: "canva",
    name: "Canva",
    category: "디자인",
    description: "디자인을 찾고 새로 만듭니다",
    url: "https://mcp.canva.com/mcp",
  },
  {
    id: "webflow",
    name: "Webflow",
    category: "디자인",
    description: "사이트와 CMS 항목을 다룹니다",
    url: "https://mcp.webflow.com/mcp",
  },
  {
    id: "paypal",
    name: "PayPal",
    category: "결제",
    description: "거래와 인보이스를 조회합니다",
    url: "https://mcp.paypal.com/mcp",
  },
  {
    id: "stripe",
    name: "Stripe",
    category: "결제",
    description: "결제와 고객, 구독을 조회합니다",
    url: "https://mcp.stripe.com",
  },
];

export const catalogEntry = (id: string): CatalogEntry | undefined =>
  CATALOG.find((entry) => entry.id === id.toLowerCase().trim());

export const catalogLines = (): string[] =>
  CATALOG.map((entry) => `- ${entry.id} · ${entry.name} (${entry.category}) — ${entry.description}`);
