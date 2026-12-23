/**
 * The worker's `/api/*` routes, read from the app itself, so a test over "every route" covers a
 * new one without a list to update. Path parameters are filled with ids the routes accept.
 */
import app from '../../index.js';

const API_PREFIX = '/api/';
/** Answered before authentication, so no session rule applies to it. */
const PUBLIC_ROUTE = '/api/health';
/** What Hono records as the method of `app.use` middleware. */
const MIDDLEWARE_METHOD = 'ALL';
/** Answered for every session, or gated by a permission other than `dashboard.read`. */
const NOT_DATA_ROUTE = /^\/api\/(?:me$|admin\/|org\/)/;

/** The metric routes accept only a known metric name; every other parameter takes any id. */
function sampleParam(_match: string, param: string): string {
  return param === 'name' ? 'relevance' : 'id-1';
}

/** Hono lists a route once per handler, so repeats are dropped. */
function authenticatedRoutes(): Array<[method: string, path: string]> {
  const routes = app.routes
    .filter(({ method, path }) => method !== MIDDLEWARE_METHOD && path.startsWith(API_PREFIX) && path !== PUBLIC_ROUTE)
    .map(({ method, path }): [string, [string, string]] => [`${method} ${path}`, [method, path.replace(/:(\w+)/g, sampleParam)]]);
  return [...new Map(routes).values()];
}

/** Every route behind the auth middleware. */
export const AUTHENTICATED_ROUTES = authenticatedRoutes();

/** The paths of every route `dashboard.read` opens. */
export const DATA_ROUTES = AUTHENTICATED_ROUTES
  .filter(([method, path]) => method === 'GET' && !NOT_DATA_ROUTE.test(path))
  .map(([, path]) => path);
