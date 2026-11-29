/* eslint-disable @typescript-eslint/no-explicit-any */
// Tiny HTTP client for the real running test server. No mocking: every call is a real request.

export const BASE = () => `http://localhost:${process.env.TEST_PORT ?? 3100}`;

export type Res = {
  status: number;
  json: any;
  text: string;
  /** "name=value" pairs from Set-Cookie, ready to send back as a Cookie header */
  cookie: string;
  setCookie: string[];
  headers: Headers;
};

type Opts = {
  body?: unknown;
  cookie?: string;
  id?: string | number;
  query?: Record<string, string | number>;
  /** send exactly this raw string as the body (for malformed-JSON tests) */
  raw?: string;
  headers?: Record<string, string>;
};

export async function api(method: string, resource: string, opts: Opts = {}): Promise<Res> {
  const url = new URL(`${BASE()}/api/platform`);
  url.searchParams.set("resource", resource);
  if (opts.id !== undefined) url.searchParams.set("id", String(opts.id));
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));

  const res = await fetch(url, {
    method,
    redirect: "manual",
    headers: {
      ...(opts.body !== undefined || opts.raw !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...opts.headers,
    },
    body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON (e.g. redirect) */
  }
  const setCookie = res.headers.getSetCookie();
  return {
    status: res.status,
    json,
    text,
    cookie: setCookie.map((c) => c.split(";")[0]).join("; "),
    setCookie,
    headers: res.headers,
  };
}

export const get = (resource: string, o?: Opts) => api("GET", resource, o);
export const post = (resource: string, o?: Opts) => api("POST", resource, o);
export const put = (resource: string, o?: Opts) => api("PUT", resource, o);
export const del = (resource: string, o?: Opts) => api("DELETE", resource, o);
