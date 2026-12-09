export const DEFAULT_BASE_URL = "https://api.trafficox.com/api";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`TrafficOX API responded ${status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  }
}

// An Api-Key can be issued with a limited set of scopes (`category:level`, e.g.
// `stats:read`, `domain_filters:write`). The two refusals below are the ones a
// model must tell apart: a bad key is a configuration problem and retrying is
// pointless, a missing scope is fixable by issuing a key that carries it. Both
// messages name the fix, because the first reader of them is the model.

// 401: the key itself is missing, invalid, revoked, disabled or suspended.
export class AuthError extends ApiError {
  constructor(
    status: number,
    body: unknown,
    readonly code: string | undefined,
  ) {
    super(status, body);
    this.message =
      `TrafficOX API key was rejected (${status}${code ? ` ${code}` : ""}): ${errorText(body) ?? "no reason given"}. ` +
      "Do not retry: the key in TRAFFICOX_API_KEY has to be fixed in the MCP client configuration " +
      "(dashboard → API → keys). Tell the user which key is configured and stop.";
  }
}

// 403 insufficient_scope: valid key, but the endpoint needs a scope it lacks.
export class ScopeError extends ApiError {
  constructor(
    status: number,
    body: unknown,
    readonly requiredScope: string | undefined,
    readonly requiredLevel: string | undefined,
  ) {
    super(status, body);
    this.message = `API key lacks scope \`${scopeLabel(requiredScope, requiredLevel)}\`, which this endpoint requires. ${FIX_SCOPE}`;
  }
}

// 403 banner_not_available: banner is in beta, and until the account has it
// (global release or the per-account beta flag) every banner write — order
// update/play/pause, RTB feed play/pause — is refused. Reads stay open, so the
// model must not conclude the key or the arguments are wrong.
export const BANNER_NOT_AVAILABLE = "banner_not_available";

export class BannerNotAvailableError extends ApiError {
  constructor(status: number, body: unknown) {
    super(status, body);
    this.message =
      `Banner is not enabled for this TrafficOX account yet (${status} ${BANNER_NOT_AVAILABLE}): banner is in beta, and until it is ` +
      "enabled for the account, changes to banner orders and banner RTB feeds are refused; reading banner orders and statistics still works. " +
      "This is not a wrong argument or a missing API key scope: retrying or calling another tool will not help. " +
      "Tell the user to ask their TrafficOX account manager to enable banner (beta) access.";
  }
}

// 403 without insufficient_scope: user_disabled, api_access_disabled, …
export class ForbiddenError extends ApiError {
  constructor(
    status: number,
    body: unknown,
    readonly code: string | undefined,
  ) {
    super(status, body);
    this.message =
      `TrafficOX API refused the request (403${code ? ` ${code}` : ""}): ${errorText(body) ?? "no reason given"}. ` +
      "This is an account-level restriction, not a wrong argument: retrying or calling another tool will not help. " +
      "Tell the user to check API access for their account.";
  }
}

export const FIX_SCOPE =
  "This is not a wrong argument and retrying will not help: ask the user to issue a new API key with that scope " +
  "(dashboard → API → keys) and put it in TRAFFICOX_API_KEY.";

export function scopeLabel(scope: string | undefined, level: string | undefined): string {
  if (!scope) return "unknown";
  return level ? `${scope}:${level}` : scope;
}

function errorText(body: unknown): string | null {
  if (typeof body === "string") return body.trim() || null;
  if (!body || typeof body !== "object") return null;
  const error = (body as Record<string, unknown>).error;
  return typeof error === "string" ? error : null;
}

function bodyCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const code = (body as Record<string, unknown>).code;
  return typeof code === "string" ? code : undefined;
}

function bodyString(body: unknown, key: string): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const v = (body as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

export const INSUFFICIENT_SCOPE = "insufficient_scope";

// The one place that turns an HTTP status into the error class the tools react to.
export function apiErrorFor(status: number, body: unknown): ApiError {
  const code = bodyCode(body);
  if (status === 401) return new AuthError(status, body, code);
  if (status === 403) {
    if (code === INSUFFICIENT_SCOPE) {
      return new ScopeError(status, body, bodyString(body, "required_scope"), bodyString(body, "required_level"));
    }
    // The API sends this one as `{ error: "banner_not_available" }`, no `code`.
    if (code === BANNER_NOT_AVAILABLE || errorText(body) === BANNER_NOT_AVAILABLE) return new BannerNotAvailableError(status, body);
    return new ForbiddenError(status, body, code);
  }
  return new ApiError(status, body);
}

type Query = Record<string, string | number | undefined>;

// Thin wrapper over the public REST API. Every call is made with the user's
// own Api-Key, so the server can only see and do what that key allows.
export class TrafficoxClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = DEFAULT_BASE_URL,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get(path: string, query?: Query) {
    return this.request("GET", path, undefined, query);
  }

  post(path: string, body?: object) {
    return this.request("POST", path, body);
  }

  async request(method: string, path: string, body?: object, query?: Query): Promise<unknown> {
    const url = new URL(this.baseUrl.replace(/\/+$/, "") + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }

    const res = await this.fetchImpl(url, {
      method,
      headers: {
        "Api-Key": this.apiKey,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // non-JSON body (proxy error page etc.) — keep the raw text
    }

    if (!res.ok) throw apiErrorFor(res.status, parsed);
    // v1 filter validation renders `{ errors: "..." }` with status 200.
    if (isErrorEnvelope(parsed)) throw new ApiError(422, parsed);
    return parsed;
  }
}

function isErrorEnvelope(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "errors";
}
