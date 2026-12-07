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
}

model PolicyCover {
  src: string;
  alt: string;
  credit?: string;
  creditUrl?: url;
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
  label: string;
  value: float64;
  displayValue?: string;
  share?: float64;
  displayShare?: string;
}

model Chart {
  kind: "distribution" | "bar" | "metric" | "line" | "pie";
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
  @maxLength(600) text: string;
}

model AnalysisRequest {
  @maxLength(2000) description: string;
  image?: AnalysisImage;
  input: "text" | "voice";
  @maxItems(3) answers?: string[];
  @maxItems(8) context?: AnalysisTurn[];
}

model AnalysisResult {
  state: "clarify" | "results" | "no_match";
  question?: FocusQuestion;
  policies: PolicyCard[];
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

@tag("分析")
@post @route("/analysis") @useAuth(Session)
op analyze(@body input: AnalysisRequest): AnalysisResult | BadRequest | Unauthorized | PayloadTooLarge | TooManyRequests | Unavailable;

@tag("追蹤")
@route("/following")
@useAuth(Session)
namespace Following {
  @get op list(): PolicyCard[] | Unauthorized;
  @get @route("/{id}") op status(@path id: string): { followed: boolean } | Unauthorized;
  @put @route("/{id}") op add(@path id: string): NoContentResponse | Unauthorized | NotFound;
  @delete @route("/{id}") op remove(@path id: string): NoContentResponse | Unauthorized;
}

enum Provider { codex, claude }
model AdminCredentials { @minLength(1) @maxLength(256) password: string; }
model ProviderStatus {
  provider: Provider;
  state: "unavailable" | "ready" | "authorizing" | "connected" | "failed" | "external";
  verificationUrl?: url;
  userCode?: string;
}

@tag("管理")
@route("/admin")
namespace Admin {
  @post @route("/session") op unlock(@body credentials: AdminCredentials): NoContentResponse | AccountError | Unavailable;
  @useAuth(AdminSession) @delete @route("/session") op lock(): NoContentResponse;
  @useAuth(AdminSession) @get @route("/providers") op providers(): ProviderStatus[] | Unauthorized;
  @useAuth(AdminSession) @post @route("/providers/{provider}/authorize")
  op authorize(@path provider: Provider): ProviderStatus | Unauthorized | Conflict | Unavailable;
}
