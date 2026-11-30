/**
 * Typed fetch wrapper around the Pivot Parlor Worker API.
 *
 * Usage in a loader:
 *   const api = createApiClient(context.env.API_URL, token);
 *   const data = await api.get<Shop[]>("/api/shops");
 */
import { isTraversalApiPath } from "~/lib/pathSafety";

export interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  del<T>(path: string): Promise<T>;
}

/** The HTTP status of an API refusal thrown by createApiClient, or undefined for any other error. */
export function apiErrorStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const status = (error as Error & { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

/** A text field of the body of an API refusal thrown by createApiClient
 *  (beside `error`), or undefined when it has none. */
export function apiErrorField(error: unknown, field: string): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const body = (error as Error & { body?: unknown }).body;
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

export function createApiClient(
  baseUrl: string,
  token?: string | null,
  extraHeaders?: Record<string, string>
): ApiClient {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...extraHeaders,
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  async function request<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    // Paths carry values from URLs (params, query strings). One that the URL
    // parser would resolve elsewhere (`\`, `..`, %2e) must not be sent,
    // least of all with the visitor's token.
    if (isTraversalApiPath(path)) {
      throw new Error("Refused an API path that resolves elsewhere");
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    // A gateway error page or an empty body is not JSON. Report it as the
    // refusal it is, with its status, instead of a parse error with none.
    let json: { success?: boolean; data?: T; error?: string } & T;
    try {
      json = (await res.json()) as typeof json;
    } catch {
      throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.ok ? 502 : res.status });
    }

    if (!res.ok) {
      // A plain Error (website alerts group by its name) carrying the
      // status, which apiErrorStatus reads back, and the refusal's own
      // fields, which apiErrorField reads back.
      throw Object.assign(
        new Error((json as { error?: string }).error ?? `HTTP ${res.status}`),
        { status: res.status, body: json }
      );
    }

    // Unwrap { success, data } envelope if present
    if (
      typeof json === "object" &&
      json !== null &&
      "data" in json &&
      "success" in json
    ) {
      return json.data as T;
    }

    return json as T;
  }

  return {
    get: (path) => request("GET", path),
    post: (path, body) => request("POST", path, body),
    put: (path, body) => request("PUT", path, body),
    patch: (path, body) => request("PATCH", path, body),
    del: (path) => request("DELETE", path),
  };
}
