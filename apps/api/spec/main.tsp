import "@typespec/http";
import "@typespec/openapi3";

using TypeSpec.Http;

@service(#{ title: "日常政策所 API" })
@server("/", "日常政策所")

@route("/api")
namespace EverydayPolicy;

model Problem {
  code: string;
  message: string;
  errorId?: string;
}

@error
model BadRequest { @statusCode statusCode: 400; @body body: Problem; }
@error
model Unauthorized { @statusCode statusCode: 401; @body body: Problem; }
@error
model NotFound { @statusCode statusCode: 404; @body body: Problem; }
@error
model Conflict { @statusCode statusCode: 409; @body body: Problem; }
@error
model PayloadTooLarge { @statusCode statusCode: 413; @body body: Problem; }
@error
model TooManyRequests { @statusCode statusCode: 429; @body body: Problem; }
@error
model Unavailable { @statusCode statusCode: 503; @body body: Problem; }

alias Session = ApiKeyAuth<ApiKeyLocation.cookie, "policy_session">;
alias AdminSession = ApiKeyAuth<ApiKeyLocation.cookie, "policy_admin">;
alias AccountError = BadRequest | Unauthorized | Conflict | TooManyRequests;

@tag("服務狀態")
@route("/health")
@get
op health(): { status: "ok" } | { @statusCode statusCode: 503; @body body: { status: "unavailable" }; };

@tag("爬蟲")
@route("/crawler/dry-run")
@post
op dryRun(): { mode: "dry-run"; fetched: 0 };

@maxLength(255)
scalar Email extends string;

model Credentials {
  email: Email;
  @minLength(8) @maxLength(128) password: string;
}

model HistoryItem {
  id: string;
  branched?: boolean;
  legacy?: boolean;
  title: string;
  policyId?: string;
  tags: string[];
}

model Profile {
  email: Email;
  analysisCount: int32;
  voiceCount: int32;
}

@tag("帳號")
@route("/account")
namespace Account {
  @post @route("/register") op register(@body credentials: Credentials): Profile | AccountError;
  @post @route("/login") op login(@body credentials: Credentials): Profile | AccountError;
  @useAuth(Session) @post @route("/logout") op logout(): NoContentResponse;
  @useAuth(Session) @get @route("/me") op me(): Profile | Unauthorized;
  @useAuth(Session | NoAuth) @get @route("/session") op session(): { account?: Profile } | Unavailable;
  @useAuth(Session) @get @route("/history") op history(): HistoryItem[] | Unauthorized;
  @useAuth(Session) @get @route("/conversations/{id}") op conversation(@path id: string): Conversation | Unauthorized | NotFound;
  /** A picture attached to one of the account's conversation turns. */
  @useAuth(Session) @get @route("/conversation-images/{id}") op conversationImage(@path id: string):
    { @header contentType: "image/png" | "image/jpeg" | "image/webp"; @body image: bytes; } | Unauthorized | NotFound;
}

model PolicyCover {
  src: string;
  alt: string;
  credit?: string;
  creditUrl?: url;
  license?: string;
  licenseUrl?: url;
  provider?: "unsplash";
}

model PolicyCard {
  id: string;
  title: string;
  state?: string;
  summary?: string;
  tags: string[];
  example?: boolean;
  cover?: PolicyCover;
}

model Citation {
  id: string;
  title: string;
  url: url;
  publisher?: string;
  date?: string;
  referenceLabel?: string;
  shownInDocuments?: boolean;
  kind: "official" | "research" | "news" | "social";
}

model Paragraph {
  text: string;
  @minItems(1) sourceIds: string[];
}

model ChartPoint {
  xValue?: float64;
  label: string;
  value: float64;
  displayValue?: string;
  share?: float64;
  displayShare?: string;
}

model Chart {
  xAxisLabel?: string;
  kind: "distribution" | "bar" | "metric" | "line" | "pie" | "scatter" | "gauge" | "funnel" | "radar";
  title: string;
  headline?: string;
  subtitle?: string;
  points: ChartPoint[];
  unit?: string;
  scope?: string;
  period?: string;
  @minItems(1) sourceIds: string[];
}

model TimelineStep {
  title: string;
  detail?: string;
  action?: string;
  date?: string;
  current?: boolean;
}

model Scheme {
  title: string;
  state: string;
  description: string;
  milestone?: string;
  steps: TimelineStep[];
  @minItems(1) sourceIds: string[];
}

model Viewpoint {
  title: string;
  attribution: string;
  text: string;
  @minItems(1) sourceIds: string[];
}

model PolicyPage {
  schemaVersion: 1;
  policy: PolicyCard;
  asOf: plainDate;
  followerCount?: int32;
  summary: Paragraph[];
  cover?: PolicyCover;
  background: Paragraph[];
  backgroundCharts: Chart[];
  schemes: Scheme[];
  viewpoints: Viewpoint[];
  viewpointCharts: Chart[];
  documents: Citation[];
  relatedPolicies: PolicyCard[];
}

model Choice { id: string; label: string; }
model FocusQuestion { prompt: string; choices: Choice[]; }
model AnalysisImage {
  contentType: "image/png" | "image/jpeg" | "image/webp";
  @minLength(4) @maxLength(2097152) base64: string;
}

model AnalysisTurn {
  role: "user" | "assistant";
  state?: "clarify" | "results" | "no_match" | "generate" | "answer";
  @maxLength(600) text: string;
}

model AnalysisRequest {
  @maxLength(2000) description: string;
  image?: AnalysisImage;
  input: "text" | "voice";
  @maxItems(3) answers?: string[];
  @maxItems(16) context?: AnalysisTurn[];
  conversationId?: string;
  @minValue(1) revision?: int32;
  /** Number of turns to retain from the parent when starting a branch at a clarification. */
  @minValue(1) forkAt?: int32;
  /** The page of this conversation the user last read; a follow-up is answered from it when it can be. */
  @maxLength(30) focusPageId?: string;
}

alias ChartFormat = "pie" | "bar" | "line" | "scatter" | "gauge" | "funnel" | "radar";
model ChartOptions {
  @maxItems(7) preferred: ChartFormat[];
  @maxItems(7) excluded: ChartFormat[];
  varied: boolean;
}

/** What a generated page will cover: decided by analysis, sent back unchanged to start generation. */
model PagePlan {
  chartPreference?: ChartFormat;
  chartOptions?: ChartOptions;
  @minLength(1) @maxLength(120) title: string;
  @minLength(1) @maxLength(300) question: string;
  @maxLength(120) aspect?: string;
  intent: "analysis" | "overview";
  @maxItems(20) policyIds: string[];
  @maxLength(20) category: string;
  @maxItems(5) assumptions?: string[];
}

model ScopeCluster {
  name: string;
  @minValue(1) @maxValue(3) cost: int32;
}

/** The scope estimate behind an analysis decision (see page-generation.md). */
model ScopeReport {
  /** 0-100: how broad the question is, from six weighted dimensions. */
  score: float64;
  /** Information cost of the needed policy clusters over one page's budget; above 1 does not fit one page. */
  loadRatio: float64;
  /** The model's intent confidence (0-1). */
  intentConfidence: float64;
  coverage: float64;
  /** Expected scope reduction of the proposed question, minus the friction of asking it. */
  questionUtility: float64;
  /** The six 0-4 ratings behind the score. */
  dimensions: ScopeDimensions;
  /** Which decision rule applied first (apps/api/src/features/pages/scope.ts). */
  rule: "not_relevant" | "needs_topic" | "duplicate" | "user_skipped" | "overview" | "clear_and_fits" | "turn_limit" | "useful_question" | "no_useful_question";
  clusters: ScopeCluster[];
}

model ScopeDimensions {
  breadth: int32;
  ambiguity: int32;
  jurisdiction: int32;
  audience: int32;
  mechanism: int32;
  time: int32;
}

/** A section of a page that an answer relies on. `anchor` is the section's element ID on the page. */
model SectionReference {
  anchor: string;
  label: string;
  /** Start of the section's text, to notice that the page has changed since. */
  excerpt: string;
}

model AnswerParagraph {
  text: string;
  @minItems(1) sections: SectionReference[];
}

/** A reply written from one page the user was given in this conversation. */
model PageAnswer {
  pageId: string;
  pageTitle: string;
  paragraphs: AnswerParagraph[];
  /** The official sources cited by the sections above. */
  documents: Citation[];
}

/** A card drawn by the server: static HTML (Tailwind classes, inlined icons and chart SVG) and its CSS, for a 400×400 canvas shown in a shadow root and scaled to fit. */
model CardCanvas {
  html: string;
  css: string;
}

model DigestCard {
  /** The card in words, for screen readers and later conversation turns. */
  title: string;
  text: string;
  @minItems(1) sourceIds: string[];
  /** Missing on cards written before cards were drawn. */
  canvas?: CardCanvas;
}

/** 懶人包: a few short cards saying what policy means for what this user said. */
model Digest {
  cards: DigestCard[];
  documents: Citation[];
  asOf: plainDate;
  /** Shown when the official sources do not cover the issue. */
  note?: string;
}

model AnalysisResult {
  conversationId?: string;
  @minValue(1) revision?: int32;
  @maxLength(150) reply?: string;
  /** `results`: an existing page covers this exact issue. `generate`: a page can be written from `plan`. `answer`: answered from a page of this conversation. */
  state: "clarify" | "results" | "no_match" | "generate" | "answer";
  question?: FocusQuestion;
  /** Existing pages to offer: the exact one first for `results`, similar ones for `generate`. */
  policies: PolicyCard[];
  plan?: PagePlan;
  answer?: PageAnswer;
  scope?: ScopeReport;
}

model ConversationTurn {
  text: string;
  result: AnalysisResult;
  /** The picture attached to this message, served from /api/account/conversation-images/{imageId}. */
  imageId?: string;
  /** The message rewritten to stand alone, when it only made sense after the earlier turns. */
  standalone?: string;
  digest?: Digest;
  generatedPageId?: string;
}

model Conversation {
  id: string;
  title: string;
  @minValue(1) revision?: int32;
  branched?: boolean;
  /** Index of the turn whose answer cards are being written in the background. */
  @minValue(0) digestTurn?: int32;
  /** Index of the turn whose analysis page is being generated in the background. */
  @minValue(0) pageTurn?: int32;
  turns: ConversationTurn[];
  legacyResult?: PolicyCard;
}

model PageGenerationRequest {
  ...PagePlan;
  conversationId?: string;
  @minValue(1) revision?: int32;
  /** Index of the conversation turn whose plan to use; the last turn by default. */
  @minValue(0) turn?: int32;
}

model DigestRequest {
  conversationId: string;
  @minValue(1) revision: int32;
  /** Index of the conversation turn to write cards for. */
  @minValue(0) turn: int32;
}

/** One line of the generation stream (application/x-ndjson). */
model GenerationEvent {
  type: "progress" | "done" | "error";
  stage?: "policies" | "evidence" | "writing" | "photo" | "checking";
  @minValue(0) @maxValue(100) percent?: int32;
  message?: string;
  errorId?: string;
  pageId?: string;
  digest?: Digest;
  @minValue(1) revision?: int32;
}

enum PolicyReaction { care, indifferent }
model ReactionStatus { reaction?: PolicyReaction; }
model ReactionUpdate { reaction: PolicyReaction | "clear"; }

@tag("公共政策")
@route("/policies")
namespace Policies {
  @get op list(@query @maxLength(200) q?: string, @query @maxLength(80) category?: string): PolicyCard[] | BadRequest | Unavailable;
  @get @route("/{id}") op get(@path id: string): PolicyPage | NotFound | Unavailable;
  @useAuth(Session | NoAuth) @get @route("/{id}/reaction")
  op reaction(@path id: string): ReactionStatus | NotFound;
  @useAuth(Session) @put @route("/{id}/reaction")
  op setReaction(@path id: string, @body update: ReactionUpdate): NoContentResponse | BadRequest | Unauthorized | NotFound;
}

@tag("公共政策")
@get @route("/policy-covers/{id}")
op policyCover(@path id: string, @header ifNoneMatch?: string):
  { @header contentType: "image/webp"; @header("etag") etag: string; @body image: bytes; }
  | { @statusCode statusCode: 304; @header("etag") etag: string; }
  | NotFound | Unavailable;

@tag("公共政策")
@get @route("/photo-covers/{key}")
op photoCover(@path key: string, @header ifNoneMatch?: string):
  { @header contentType: "image/avif"; @header("etag") etag: string; @body image: bytes; }
  | { @statusCode statusCode: 304; @header("etag") etag: string; }
  | { @statusCode statusCode: 308; @header location: string; }
  | NotFound | Unavailable;

@tag("分析")
@post @route("/analysis") @useAuth(Session)
op analyze(@body input: AnalysisRequest): AnalysisResult | BadRequest | Unauthorized | NotFound | Conflict | PayloadTooLarge | TooManyRequests | Unavailable;

@tag("分析")
@post @route("/digests") @useAuth(Session)
op digest(@body input: DigestRequest): { @header contentType: "application/x-ndjson"; @body events: GenerationEvent; }
  | BadRequest | Unauthorized | NotFound | Conflict | TooManyRequests | Unavailable;

@tag("分析頁")
@route("/pages")
namespace Pages {
  @useAuth(Session) @post
  op generate(@body plan: PageGenerationRequest): { @header contentType: "application/x-ndjson"; @body events: GenerationEvent; }
    | BadRequest | Unauthorized | NotFound | Conflict | TooManyRequests | Unavailable;
  @get @route("/{id}") op get(@path id: string): PolicyPage | NotFound | Unavailable;
  @useAuth(Session | NoAuth) @get @route("/{id}/reaction")
  op reaction(@path id: string): ReactionStatus | NotFound;
  @useAuth(Session) @put @route("/{id}/reaction")
  op setReaction(@path id: string, @body update: ReactionUpdate): NoContentResponse | BadRequest | Unauthorized | NotFound;
}

@tag("收藏")
@route("/following")
@useAuth(Session)
namespace Following {
  /** Completed pages in the shared saved collection. */
  @get op list(): PolicyCard[] | Unauthorized;
  @get @route("/{id}") op status(@path id: string): { followed: boolean } | Unauthorized;
  @put @route("/{id}") op add(@path id: string): NoContentResponse | Unauthorized | NotFound;
  @delete @route("/{id}") op remove(@path id: string): NoContentResponse | Unauthorized;
}

/** A topic saved to explore later: a page, or a conversation turn whose page does not exist yet. */
model ReadLaterItem {
  key: string;
  title: string;
  /** `ready`: `policy` can be opened. Otherwise open the conversation: `generating` now, only its `cards` are done, or `unfinished`. */
  state: "ready" | "generating" | "cards" | "unfinished";
  @minValue(0) @maxValue(100) percent?: int32;
  policy?: PolicyCard;
  conversationId?: string;
}

@tag("收藏")
@route("/read-later")
@useAuth(Session)
namespace ReadLater {
  /** All saved items, including unfinished conversation turns. */
  @get op list(): ReadLaterItem[] | Unauthorized;
  /** `id` is a page ("page-12"), a policy ID, or a conversation turn ("chat-<conversation>-<turn>"). */
  @put @route("/{id}") op add(@path id: string): NoContentResponse | Unauthorized | NotFound;
  @delete @route("/{id}") op remove(@path id: string): NoContentResponse | Unauthorized;
}

/** A card picture from the illustration library (prompts/crisis-card.json): the key the web app draws, and a prompt for generating it. */
model CrisisIllustration {
  key: string;
  label: string;
  prompt: string;
}

/** The news story a card is based on. Only the headline, date and link are shown; the facts are what the card may use. */
model CrisisNews {
  newsId: string;
  title: string;
  publisher: string;
  publishedDate: plainDate;
  url: url;
  verifiedFacts: string[];
  unverifiedClaims: string[];
}

model CrisisFront {
  title: string;
  scenario: string;
  coreProblem: string;
  consequences: string[];
  /** Always shown: the scenario is a second-person rewrite of the story. */
  adaptationNotice: string;
  /** Details in the scenario that the story does not state. */
  adaptedDetails: string[];
  illustration: CrisisIllustration;
  cta: string;
}

model CrisisPolicy {
  id: string;
  name: string;
  agency?: string;
  /** How to use it, for remedies from the curated catalog. */
  channel?: string;
  /** The official page for it, when one was checked. */
  url?: url;
  /** Whether /policies/{id} has a page to open. */
  hasPage: boolean;
}

model CrisisSolution {
  problem: string;
  policy: CrisisPolicy;
  solutionType: "預防型" | "止損型" | "補救型" | "支持型" | "改善型";
  action: string;
  eligibility: string;
  limitations: string;
  authority: string;
  /** The official sources (law articles, government documents) the solution rests on. */
  @minItems(1) sources: Citation[];
}

model CrisisBack {
  itemName: string;
  title: string;
  illustration: CrisisIllustration;
  @minItems(1) @maxItems(3) solutions: CrisisSolution[];
  relatedPolicies: CrisisPolicy[];
  cta: string;
}

model CrisisCategory {
  lifeDomain: string;
  crisisType: "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H";
  crisisTypeLabel: string;
  secondaryTags: string[];
  solutionTypes: string[];
}

/** 人生慘局卡: a reviewed card, with the trouble on the front and the remedies on the back. */
model CrisisCard {
  schemaVersion: 1;
  id: string;
  analysisPageId?: string;
  asOf: plainDate;
  category: CrisisCategory;
  news: CrisisNews;
  front: CrisisFront;
  back: CrisisBack;
}

@tag("人生慘局卡")
@route("/cards")
namespace Cards {
  /** 本日抽卡: today's card, one of the approved cards in turn (the day changes at midnight Taiwan time). */
  @get @route("/today") op today(): CrisisCard | NotFound | Unavailable;
  /** An approved card by ID (card-<n>). */
  @get @route("/{id}") op get(@path id: string): CrisisCard | NotFound | Unavailable;
}

/** A picture from the 每日一政策 illustration library (prompts/quiz.json): the key the web app draws, and a prompt for generating it. */
model QuizIllustration {
  key: string;
  label: string;
  prompt: string;
}

model QuizPolicy {
  id: string;
  name: string;
  agency?: string;
  /** The official page for it, when the database has one. */
  url?: url;
  /** Whether /policies/{id} has a page to open. */
  hasPage: boolean;
}

/** Where the policy stood on `asOf`, and the official sources that say so. Only 現行 and 已通過未施行 are rules people can rely on. */
model QuizPolicyStatus {
  status: "現行" | "已通過未施行" | "草案" | "提案" | "討論中" | "已廢止";
  note: string;
  asOf: plainDate;
  sources: Citation[];
}

/** The back of the card for one option: a policy fact the reader may not know, tied to what they chose. */
model QuizFeedback {
  title: string;
  policyExplanation: string;
  everydayRelevance: string;
  /** For 日常困境型 and 權益認知型 something to do; for 價值取捨型 and 角色代入型 the trade-off the choice brings. */
  suggestedActionOrTradeoff: string;
  illustration: QuizIllustration;
  relatedPolicies: QuizPolicy[];
  /** The official sources (law articles, government documents) the feedback rests on. */
  @minItems(1) sources: Citation[];
}

model QuizOption {
  /** A, B, C or D, in the order shown. */
  optionId: string;
  text: string;
  feedback: QuizFeedback;
}

model QuizCategory {
  lifeDomain: string;
  secondaryDomains: string[];
  questionType: "A" | "B" | "C" | "D";
  questionTypeLabel: string;
}

/** 每日一政策: a reviewed scenario question about one policy, with its own feedback card for each option. */
model QuizQuestion {
  schemaVersion: 1;
  id: string;
  analysisPageId?: string;
  asOf: plainDate;
  policy: QuizPolicy;
  category: QuizCategory;
  policyStatus: QuizPolicyStatus;
  scenario: string;
  question: string;
  @minItems(2) @maxItems(4) options: QuizOption[];
  /** Only 權益認知型 questions may have one, when the official sources settle the answer. */
  hasCorrectAnswer: boolean;
  correctOptionId?: string;
}

model QuizVoteUpdate { optionId: "A" | "B" | "C" | "D"; }
model QuizVoteCount { optionId: string; @minValue(0) count: int32; }
model QuizVoteResult {
  selected?: string;
  @minValue(0) total: int32;
  options: QuizVoteCount[];
}

@tag("每日一政策")
@route("/quiz")
namespace Quiz {
  /** Today's question, one of the approved questions in turn (the day changes at midnight Taiwan time). */
  @get @route("/today") op today(): QuizQuestion | NotFound | Unavailable;
  /** A random approved question that has a published analysis page. */
  @get @route("/random") op random(): QuizQuestion | NotFound | Unavailable;
  @get @route("/{id}/vote") op vote(@path id: string): QuizVoteResult | NotFound;
  @put @route("/{id}/vote") op setVote(@path id: string, @body vote: QuizVoteUpdate): QuizVoteResult | BadRequest | NotFound | TooManyRequests;
  /** An approved question by ID (quiz-<n>). */
  @get @route("/{id}") op get(@path id: string): QuizQuestion | NotFound | Unavailable;
}

/** 政策時光機: when a law event happened. Each is a date the law's history or a cited document states; null when none does. */
model TimelineDates {
  /** 立法院通過 (rarely in the sources). */
  passed: plainDate | null;
  /** 總統公布. */
  promulgated: plainDate | null;
  /** 施行. */
  effective: plainDate | null;
  /** Where each date comes from. */
  note: string;
}

model TimelineEvent {
  name: string;
  type: "制定" | "修正" | "廢止" | "施行";
  dates: TimelineDates;
}

model TimelineSection {
  text: string;
  @minItems(1) sources: Citation[];
}

model TimelinePolicy {
  id: string;
  name: string;
  agency?: string;
  url?: url;
  hasPage: boolean;
  status: "現行" | "已修正" | "已廢止" | "已通過未施行";
  statusAsOf: plainDate;
  statusNote: string;
  statusSources: Citation[];
}

model TimelineRelatedPolicy {
  id: string;
  name: string;
  relation: "取代" | "延續" | "依據" | "相關";
  hasPage: boolean;
}

/** 政策時光機: a reviewed card about one dated event in a law's history, told as before / the change / now. */
model TimelineCard {
  schemaVersion: 1;
  id: string;
  analysisPageId?: string;
  asOf: plainDate;
  category: { lifeDomain: string; secondaryTags: string[] };
  event: TimelineEvent;
  home: { title: string; summary: string; illustration: QuizIllustration };
  story: { eventTitle: string; before: TimelineSection; change: TimelineSection; now: TimelineSection };
  policy: TimelinePolicy;
  relatedPolicies: TimelineRelatedPolicy[];
}

@tag("政策時光機")
@route("/timeline")
namespace Timeline {
  /** Today's card, one of the approved cards in turn (the day changes at midnight Taiwan time). */
  @get @route("/today") op today(): TimelineCard | NotFound | Unavailable;
  /** A random approved card that has a published analysis page. */
  @get @route("/random") op random(): TimelineCard | NotFound | Unavailable;
  /** An approved card by ID (timeline-<n>). */
  @get @route("/{id}") op get(@path id: string): TimelineCard | NotFound | Unavailable;
}

enum Provider { codex, claude, openai, anthropic }
enum CliProvider { codex, claude }
enum ApiProvider { openai, anthropic }
model ProviderKey { @minLength(1) @maxLength(512) key: string; }
model AdminCredentials { @minLength(1) @maxLength(256) password: string; }
model ProviderStatus {
  provider: Provider;
  /** configured means a server API key is present. Use testModel to verify inference. */
  state: "unavailable" | "configured" | "ready" | "authorizing" | "connected" | "failed" | "external";
  verificationUrl?: url;
  userCode?: string;
  /** Claude: the sign-in page shows a code that the admin pastes back. */
  needsCode?: boolean;
  /** A safe explanation when a provider could not finish authorization. */
  message?: string;
}

model AuthorizationCode { @minLength(1) @maxLength(512) code: string; }

union ThinkingEffort { "none", "minimal", "low", "medium", "high", "xhigh", "max" }

model AiModelOption {
  id: string;
  name: string;
  isDefault: boolean;
  efforts: ThinkingEffort[];
}

model AiTestResult {
  reply: string;
  elapsedMs: int32;
}

model AiTaskSetting {
  task: "analysis" | "generation";
  provider: Provider;
  @pattern("^[A-Za-z0-9_.:-]{1,64}$") `model`?: string;
  effort?: ThinkingEffort;
}

@tag("管理")
@route("/admin")
namespace Admin {
  @post @route("/session") op unlock(@body credentials: AdminCredentials): NoContentResponse | AccountError | Unavailable;
  @useAuth(AdminSession) @delete @route("/session") op lock(): NoContentResponse;
  @useAuth(AdminSession) @get @route("/providers") op providers(): ProviderStatus[] | Unauthorized;
  /** Check model access and replace the key. Never return credentials. */
  @useAuth(AdminSession) @put @route("/providers/{provider}/key")
  op saveKey(@path provider: ApiProvider, @body input: ProviderKey): NoContentResponse | BadRequest | Unauthorized | Conflict | TooManyRequests | Unavailable;
  @useAuth(AdminSession) @delete @route("/providers/{provider}/key")
  op removeKey(@path provider: ApiProvider): NoContentResponse | BadRequest | Unauthorized | Unavailable;
  @useAuth(AdminSession) @post @route("/providers/{provider}/authorize")
  op authorize(@path provider: CliProvider): ProviderStatus | Unauthorized | Conflict | Unavailable;
  @useAuth(AdminSession) @post @route("/providers/{provider}/code")
  op submitCode(@path provider: CliProvider, @body code: AuthorizationCode): ProviderStatus | BadRequest | Unauthorized | Conflict;
  @useAuth(AdminSession) @delete @route("/providers/{provider}/authorize")
  op signOut(@path provider: CliProvider): NoContentResponse | Unauthorized;
  @useAuth(AdminSession) @get @route("/models") op models(): AiTaskSetting[] | Unauthorized;
  @useAuth(AdminSession) @put @route("/models")
  op setModels(@body settings: AiTaskSetting[]): AiTaskSetting[] | BadRequest | Unauthorized | Conflict | Unavailable;
  @useAuth(AdminSession) @get @route("/providers/{provider}/models")
  op availableModels(@path provider: Provider): AiModelOption[] | Unauthorized | Conflict | Unavailable;
  @useAuth(AdminSession) @post @route("/models/test")
  op testModel(@body setting: AiTaskSetting): AiTestResult | BadRequest | Unauthorized | NotFound | Conflict | TooManyRequests | Unavailable;
}
