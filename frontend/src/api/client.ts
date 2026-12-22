const DEFAULT_PROD_API_URL = 'https://krikbuzz-live-api-z45n.onrender.com';

const rawApiUrl = (import.meta.env.VITE_API_URL as string | undefined)?.trim();
const rawWsUrl = (import.meta.env.VITE_WS_URL as string | undefined)?.trim();

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export const API_BASE = rawApiUrl
  ? stripTrailingSlash(rawApiUrl)
  : import.meta.env.PROD
    ? DEFAULT_PROD_API_URL
    : '';

export function getSocketBaseUrl(): string {
  if (rawWsUrl) {
    return stripTrailingSlash(rawWsUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://'));
  }
  if (API_BASE) return API_BASE;
  if (import.meta.env.PROD) return DEFAULT_PROD_API_URL;
  return window.location.origin;
}

export function getNativeWsBaseUrl(): string {
  if (rawWsUrl) {
    return stripTrailingSlash(rawWsUrl.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://'));
  }
  const httpBase = getSocketBaseUrl();
  return stripTrailingSlash(httpBase.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://'));
}

export const TOKEN_STORAGE_KEY = 'krikbuzz_auth_token';

export class ApiError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Storage unavailable
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit & { token?: string | null } = {},
): Promise<T> {
  const { token, headers, ...rest } = options;
  const authToken = token !== undefined ? token : getStoredToken();

  const mergedHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(headers as Record<string, string>),
  };
  if (authToken) {
    mergedHeaders.Authorization = `Bearer ${authToken}`;
  }

  const response = await fetch(`${API_BASE}${path}`, {
    ...rest,
    headers: mergedHeaders,
  });

  const text = await response.text();
  let data: unknown = null;
  let parsedOk = false;
  if (text) {
    try {
      data = JSON.parse(text);
      parsedOk = true;
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const errObj = data as { error?: string; code?: string; details?: unknown } | null;
    throw new ApiError(
      response.status,
      errObj?.error || `Request failed with status ${response.status}`,
      errObj?.code,
      errObj?.details,
    );
  }

  if (!parsedOk || data === null) {
    throw new ApiError(
      response.status,
      'Unexpected non-JSON response received from backend API.',
      'INVALID_JSON_RESPONSE',
    );
  }

  return data as T;
}
