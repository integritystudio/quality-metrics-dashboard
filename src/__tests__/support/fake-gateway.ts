/**
 * An in-memory api-gateway for the admin customer view's tests, installed as `fetch`.
 *
 * Gateway requests are matched by path under {@link API_GATEWAY_URL}; the dashboard
 * worker's `POST /api/org/switch`, which the hub's Observability card calls, answers `{}`.
 * `control.refuse` makes every gateway call fail the chosen way so error paths can be
 * driven without touching the fixtures; `control.refuseRoute` narrows it to one route, so a
 * poll can fail after a first load succeeded.
 */
import { vi } from 'vitest';
import { API_GATEWAY_URL } from '../../lib/gateway.js';
import { headersOf } from './query-harness.js';
import { defined } from './defined.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../../lib/http-constants.js';

export type GatewayRoute = 'directory' | 'billing' | 'usage' | 'quota' | 'entitlements' | 'plan' | 'changePlan';
export type GatewayRefusal = { status: number; body?: unknown } | 'network-error';

export type GatewayRequest = {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}

type Responders = Partial<Record<GatewayRoute, (orgId: string, body: unknown) => unknown>>;

const SWITCH_PATH = '/api/org/switch';

const ROUTE_PATTERNS: Array<[route: GatewayRoute, pattern: RegExp, method?: 'POST']> = [
  ['directory', /^\/v1\/admin\/orgs$/],
  ['billing', /^\/v1\/admin\/orgs\/([^/]+)\/billing-status$/],
  ['usage', /^\/v1\/admin\/orgs\/([^/]+)\/usage\/summary$/],
  ['quota', /^\/v1\/admin\/orgs\/([^/]+)\/quota\/status$/],
  ['entitlements', /^\/v1\/admin\/orgs\/([^/]+)\/entitlements$/],
  ['plan', /^\/v1\/admin\/orgs\/([^/]+)\/plan$/],
  ['changePlan', /^\/v1\/admin\/orgs\/([^/]+)\/plan$/, 'POST'],
];

function json(body: unknown, status: number = HttpStatus.Ok): Response {
  return new Response(JSON.stringify(body), { status, headers: { [CONTENT_TYPE_HEADER]: ContentType.Json } });
}

type GatewayControl = { refuse: GatewayRefusal | null; refuseRoute: GatewayRoute | null };

/** The route for this method (GET unless the table says otherwise) and path, with the org id it captured. */
function matchRoute(method: string, path: string): { route: GatewayRoute; orgId: string } | null {
  for (const [route, pattern, routeMethod = 'GET'] of ROUTE_PATTERNS) {
    const m = routeMethod === method ? pattern.exec(path) : null;
    if (m) return { route, orgId: m[1] ?? '' };
  }
  return null;
}

/** The answer a refusal in force for this route produces, or null to serve the fixture. */
function refusalResponse(control: GatewayControl, route: GatewayRoute): Promise<Response> | null {
  const { refuse, refuseRoute } = control;
  if (refuse === null) return null;
  if (refuseRoute !== null && refuseRoute !== route) return null;
  if (refuse === 'network-error') return Promise.reject(new TypeError('Failed to fetch'));
  return Promise.resolve(json(refuse.body ?? { error: { message: 'refused' } }, refuse.status));
}

/** The parsed JSON body, or undefined for a request without one. */
function jsonBodyOf(init: RequestInit | undefined): unknown {
  return typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
}

export function startFakeGateway(responders: Responders) {
  const requests: GatewayRequest[] = [];
  const control: GatewayControl = { refuse: null, refuseRoute: null };

  vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const isGateway = input.startsWith(API_GATEWAY_URL);
    const path = isGateway ? input.slice(API_GATEWAY_URL.length) : input;
    const body = jsonBodyOf(init);
    requests.push({ method, url: input, path, headers: headersOf(init), ...(body !== undefined && { body }) });

    if (path === SWITCH_PATH && method === 'POST') return Promise.resolve(json({}));
    if (!isGateway) throw new Error(`fake gateway has no route for ${method} ${input}`);

    const matched = matchRoute(method, path);
    if (!matched) throw new Error(`fake gateway has no route for ${method} ${path}`);

    const refusal = refusalResponse(control, matched.route);
    if (refusal) return refusal;

    const responder = responders[matched.route];
    if (!responder) throw new Error(`fake gateway has no fixture for ${matched.route}`);
    return Promise.resolve(json(responder(matched.orgId, body)));
  }));

  return {
    control,
    requests,
    gatewayRequests: () => requests.filter((r) => r.url.startsWith(API_GATEWAY_URL)),
    requestsFor: (route: GatewayRoute) => {
      const [, pattern, method = 'GET'] = defined(ROUTE_PATTERNS.find(([name]) => name === route));
      return requests.filter((r) => r.url.startsWith(API_GATEWAY_URL) && r.method === method && pattern.test(r.path));
    },
    switchRequests: () => requests.filter((r) => r.path === SWITCH_PATH),
  };
}
