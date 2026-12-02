import { swaggerUI } from '@hono/swagger-ui';
import type { Context } from 'hono';
import { OpenAPIHono, createRoute } from '@hono/zod-openapi';
import { amountToUnits, displayAmount, normalizeAmount, unitsToAmount } from './money';
import {
	createEntrySchema,
	createEntryBatchSchema,
	entryDetailResponseSchema,
	entryPageSchema,
	entryResponseSchema,
	entryBatchResponseSchema,
	errorSchema,
	healthSchema,
	authLoginSchema,
	authSessionSchema,
	categoriesResponseSchema,
	coarseCategorySchema,
	fineCategoryCreateSchema,
	fineCategoryPatchSchema,
	fineCategorySchema,
	ledgerSettingsSchema,
	ledgerSettingsUpdateSchema,
	analyticsSummaryQuerySchema,
	analyticsSummarySchema,
	netWorthQuerySchema,
	netWorthSummarySchema,
	idParamSchema,
	listQuerySchema,
	reversalResponseSchema,
} from './schemas';
import { localDateInTimezone, localDateToUtc, shiftCalendarDate, shiftCalendarMonth, wageCycleStart } from './time';

type LedgerEnv = Env & {
	LEDGER_API_KEY?: string;
	LEDGER_PASSWORD?: string;
	TURNSTILE_SECRET_KEY?: string;
	TURNSTILE_SECRET?: string;
	TURNSTILE_VERIFY_URL?: string;
	LEDGER_TIMEZONE?: string;
	ASSETS?: { fetch: typeof fetch };
};
type LedgerContext = Context<{ Bindings: LedgerEnv }>;
type EntryType = 'income' | 'expense' | 'due_expense';
type DueStatus = 'unpaid' | 'paid' | 'cancelled';
type EntryRow = {
	id: string;
	type: EntryType;
	amount_units: string;
	occurred_at: string;
	due_at: string | null;
	due_status: DueStatus | null;
	category: string | null;
	category_id?: number | null;
	subcategory_id?: number | null;
	note: string | null;
	is_reversal: number;
	reversal_of: string | null;
	reversed_at: string | null;
	version: number;
	created_at: string;
	updated_at: string;
};
type StoredEntryRow = EntryRow & { idempotency_payload: string | null };
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 503;
type Sort = keyof typeof sortMap;
type CursorContext = {
	sort: string;
	from: string | null;
	to: string | null;
	category: string | null;
	type: string | null;
	categoryId: number | null;
	subcategoryId: number | null;
};
type CursorPayload = { key: string; id: string; context: CursorContext };
type CreateEntryInput = {
	type: 'income' | 'expense';
	amount: string;
	occurredAt: string;
	dueAt?: string;
	category?: string | null;
	categoryId?: number | null;
	subcategoryId?: number | null;
	note?: string | null;
};
type PreparedEntry = {
	input: CreateEntryInput;
	amount: string;
	amountUnits: string;
	occurredAt: string;
	dueAt: null;
	category: string | null;
	categoryId: number | null;
	subcategoryId: number | null;
	note: string | null;
	payload: string;
};
type ListEntriesQuery = {
	cursor?: string;
	limit: number;
	from?: string;
	to?: string;
	category?: string;
	type?: EntryType;
	categoryId?: number;
	subcategoryId?: number;
	sort: Sort;
};

type AnalyticsSummaryQuery = { from: string; to: string; level: 'coarse' | 'fine' };
type NetWorthQuery = { anchor?: string };

const sortMap = {
	'occurredAt.desc': 'occurred_at DESC, id DESC',
	'occurredAt.asc': 'occurred_at ASC, id ASC',
	'createdAt.desc': 'created_at DESC, id DESC',
	'amount.desc': 'CAST(amount_units AS INTEGER) DESC, id DESC',
	'amount.asc': 'CAST(amount_units AS INTEGER) ASC, id ASC',
} as const;

const SESSION_COOKIE = 'ledger_session';
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_FAILURE_LIMIT = 5;
const loginFailures = new Map<string, { count: number; resetAt: number }>();
const ANALYTICS_VALID_WHERE = "type IN ('income', 'expense') AND is_reversal = 0 AND reversal_of IS NULL AND reversed_at IS NULL";

const app = new OpenAPIHono<{ Bindings: LedgerEnv }>({
	defaultHook: (result, c) => {
		if (!result.success) return jsonError(c, 400, 'invalid request');
	},
});

const now = () => new Date().toISOString();

function roundedRatio(numerator: bigint, denominator: bigint): bigint {
	const negative = numerator < 0n;
	const absoluteNumerator = negative ? -numerator : numerator;
	const rounded = (absoluteNumerator + denominator / 2n) / denominator;
	return negative ? -rounded : rounded;
}

type AuthState = { authenticated: boolean; source: 'bearer' | 'session' | 'none'; expiresAt?: string };
type SessionRow = { token_hash: string; created_at: string; expires_at: string; last_seen_at: string };

function base64Url(bytes: ArrayBuffer | Uint8Array) {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let binary = '';
	for (const byte of view) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hashToken(token: string) {
	return base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
}

function readCookie(request: Request, name: string) {
	const header = request.headers.get('Cookie');
	if (!header) return null;
	for (const part of header.split(';')) {
		const [key, ...value] = part.trim().split('=');
		if (key === name) return value.join('=') || null;
	}
	return null;
}

function sessionCookie(token: string, maxAge = SESSION_LIFETIME_MS / 1000) {
	return `${SESSION_COOKIE}=${token}; Max-Age=${Math.max(0, Math.floor(maxAge))}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

function withCookie(response: Response, cookie: string) {
	const headers = new Headers(response.headers);
	headers.append('Set-Cookie', cookie);
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function renewSessionCookie(c: LedgerContext, response: Response, auth: AuthState) {
	if (auth.source !== 'session') return response;
	const token = readCookie(c.req.raw, SESSION_COOKIE);
	return token ? withCookie(response, sessionCookie(token)) : response;
}

function sameOrigin(c: LedgerContext) {
	const expected = new URL(c.req.url).origin;
	const origin = c.req.header('Origin');
	if (origin) return origin === expected;
	const referer = c.req.header('Referer');
	if (!referer) return false;
	try {
		return new URL(referer).origin === expected;
	} catch {
		return false;
	}
}

function mutationSourceAllowed(c: LedgerContext) {
	return Boolean(c.req.header('Origin') || c.req.header('Referer')) && sameOrigin(c);
}

function clientKey(c: LedgerContext) {
	return c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() || 'unknown';
}

function isRateLimited(key: string) {
	const current = Date.now();
	const record = loginFailures.get(key);
	if (!record || record.resetAt <= current) {
		loginFailures.set(key, { count: 0, resetAt: current + LOGIN_WINDOW_MS });
		return false;
	}
	return record.count >= LOGIN_FAILURE_LIMIT;
}

function recordLoginFailure(key: string) {
	const current = Date.now();
	const record = loginFailures.get(key);
	if (!record || record.resetAt <= current) {
		loginFailures.set(key, { count: 1, resetAt: current + LOGIN_WINDOW_MS });
		return;
	}
	record.count += 1;
}

async function verifyTurnstile(c: LedgerContext, token: string) {
	const secret = c.env.TURNSTILE_SECRET_KEY || c.env.TURNSTILE_SECRET;
	if (!secret || !token) return false;
	try {
		const response = await fetch(c.env.TURNSTILE_VERIFY_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ secret, response: token, remoteip: clientKey(c) }).toString(),
		});
		if (!response.ok) return false;
		const body = (await response.json()) as { success?: boolean };
		return body.success === true;
	} catch {
		return false;
	}
}

async function authenticate(c: LedgerContext): Promise<AuthState> {
	if (c.env.LEDGER_API_KEY && c.req.header('Authorization') === `Bearer ${c.env.LEDGER_API_KEY}`) {
		return { authenticated: true, source: 'bearer' };
	}
	const token = readCookie(c.req.raw, SESSION_COOKIE);
	if (!token) return { authenticated: false, source: 'none' };
	const tokenHash = await hashToken(token);
	const row = await c.env.DB.prepare('SELECT * FROM auth_sessions WHERE token_hash = ?').bind(tokenHash).first<SessionRow>();
	if (!row) return { authenticated: false, source: 'none' };
	const current = Date.now();
	if (Date.parse(row.expires_at) <= current) {
		await c.env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').bind(tokenHash).run();
		return { authenticated: false, source: 'none' };
	}
	const expiresAt = new Date(current + SESSION_LIFETIME_MS).toISOString();
	await c.env.DB.prepare('UPDATE auth_sessions SET expires_at = ?, last_seen_at = ? WHERE token_hash = ?')
		.bind(expiresAt, new Date(current).toISOString(), tokenHash)
		.run();
	return { authenticated: true, source: 'session', expiresAt };
}

function jsonError(c: LedgerContext, status: ErrorStatus, message: string): Response {
	return c.json({ error: { message } }, status);
}

function acceptsHtml(c: LedgerContext) {
	return c.req.header('Accept')?.includes('text/html') ?? false;
}

async function serveSpa(c: LedgerContext) {
	if (!c.env.ASSETS) return null;
	const response = await c.env.ASSETS.fetch(new Request(new URL('/', c.req.url), c.req.raw));
	return response.status === 404 ? null : response;
}

function isSpaRoute(pathname: string) {
	return pathname === '/analytics' || pathname === '/settings' || /^\/entries(?:\/[^/]+)?$/.test(pathname);
}

function registerOpenApi(route: unknown, handler: (c: LedgerContext) => unknown) {
	const openapi = (app as unknown as { openapi: (route: unknown, handler: unknown) => unknown }).openapi;
	return Reflect.apply(openapi, app, [route, handler]);
}

function validated<T>(c: LedgerContext, target: 'json' | 'query' | 'param'): T {
	const request = c.req as unknown as { valid: (name: string) => unknown };
	return request.valid(target) as T;
}

function toEntry(row: EntryRow) {
	return {
		id: row.id,
		type: row.type,
		amount: unitsToAmount(BigInt(row.amount_units)),
		displayAmount: displayAmount(unitsToAmount(BigInt(row.amount_units))),
		occurredAt: row.occurred_at,
		dueAt: row.due_at,
		dueStatus: row.due_status,
		category: row.category,
		categoryId: row.category_id ?? null,
		subcategoryId: row.subcategory_id ?? null,
		note: row.note,
		isReversal: row.is_reversal === 1,
		reversalOf: row.reversal_of,
		reversedAt: row.reversed_at,
		version: row.version,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function encodeCursor(value: CursorPayload) {
	return btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeCursor(value: string): CursorPayload | null {
	try {
		const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
		const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
		const parsed: unknown = JSON.parse(atob(padded));
		if (!isCursorPayload(parsed)) return null;
		return parsed;
	} catch {
		return null;
	}
}

function isCursorPayload(value: unknown): value is CursorPayload {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as Partial<CursorPayload>;
	return (
		typeof candidate.key === 'string' &&
		typeof candidate.id === 'string' &&
		Boolean(candidate.context) &&
		typeof candidate.context?.sort === 'string' &&
		(candidate.context.from === null || typeof candidate.context.from === 'string') &&
		(candidate.context.to === null || typeof candidate.context.to === 'string') &&
		(candidate.context.category === null || typeof candidate.context.category === 'string')
		&& (candidate.context.type === undefined || candidate.context.type === null || typeof candidate.context.type === 'string')
		&& (candidate.context.categoryId === undefined || candidate.context.categoryId === null || typeof candidate.context.categoryId === 'number')
		&& (candidate.context.subcategoryId === undefined || candidate.context.subcategoryId === null || typeof candidate.context.subcategoryId === 'number')
	);
}

function cursorContext(query: { sort: string; from?: string; to?: string; category?: string; type?: string; categoryId?: number; subcategoryId?: number }): CursorContext {
	return {
		sort: query.sort,
		from: query.from ?? null,
		to: query.to ?? null,
		category: query.category ?? null,
		type: query.type ?? null,
		categoryId: query.categoryId ?? null,
		subcategoryId: query.subcategoryId ?? null,
	};
}

function cursorKey(row: EntryRow, sort: Sort) {
	if (sort.startsWith('occurredAt')) return row.occurred_at;
	if (sort.startsWith('createdAt')) return row.created_at;
	return row.amount_units;
}

function cursorColumn(sort: Sort) {
	if (sort.startsWith('occurredAt')) return 'occurred_at';
	if (sort.startsWith('createdAt')) return 'created_at';
	return 'CAST(amount_units AS INTEGER)';
}

const errorResponse = {
	description: 'Error',
	content: { 'application/json': { schema: errorSchema } },
} as const;

const healthRoute = createRoute({
	method: 'get',
	path: '/health',
	responses: {
		200: { description: 'Health status', content: { 'application/json': { schema: healthSchema } } },
	},
});

const healthDbRoute = createRoute({
	method: 'get',
	path: '/health/db',
	responses: {
		200: { description: 'Database health status', content: { 'application/json': { schema: healthSchema } } },
		503: errorResponse,
	},
});

const authLoginRoute = createRoute({
	method: 'post',
	path: '/auth/login',
	request: { body: { required: true, content: { 'application/json': { schema: authLoginSchema } } } },
	responses: {
		200: { description: 'Authenticated', content: { 'application/json': { schema: authSessionSchema } } },
		400: errorResponse,
		401: errorResponse,
		429: errorResponse,
	},
});

const authSessionRoute = createRoute({
	method: 'get',
	path: '/auth/session',
	responses: {
		200: { description: 'Session state', content: { 'application/json': { schema: authSessionSchema } } },
	},
});

const authLogoutRoute = createRoute({
	method: 'post',
	path: '/auth/logout',
	responses: {
		204: { description: 'Logged out' },
		403: errorResponse,
	},
});

const listEntriesRoute = createRoute({
	method: 'get',
	path: '/entries',
	security: [{ bearerAuth: [] }],
	request: { query: listQuerySchema },
	responses: {
		200: { description: 'A page of entries', content: { 'application/json': { schema: entryPageSchema } } },
		400: errorResponse,
		403: errorResponse,
	},
});

const createEntryRoute = createRoute({
	method: 'post',
	path: '/entries',
	security: [{ bearerAuth: [] }],
	parameters: [
		{
			name: 'Idempotency-Key',
			in: 'header',
			required: true,
			schema: { type: 'string', minLength: 1 },
		},
	],
	request: {
		body: { required: true, content: { 'application/json': { schema: createEntrySchema } } },
	},
	responses: {
		200: { description: 'Existing idempotent entry', content: { 'application/json': { schema: entryResponseSchema } } },
		201: { description: 'Created', content: { 'application/json': { schema: entryResponseSchema } } },
		400: errorResponse,
		403: errorResponse,
		409: errorResponse,
	},
});

const createEntryBatchRoute = createRoute({
	method: 'post',
	path: '/entries/batch',
	security: [{ bearerAuth: [] }],
	parameters: [
		{
			name: 'Idempotency-Key',
			in: 'header',
			required: true,
			schema: { type: 'string', minLength: 1 },
		},
	],
	request: {
		body: { required: true, content: { 'application/json': { schema: createEntryBatchSchema } } },
	},
	responses: {
		200: { description: 'Existing idempotent entries', content: { 'application/json': { schema: entryBatchResponseSchema } } },
		201: { description: 'Created', content: { 'application/json': { schema: entryBatchResponseSchema } } },
		400: errorResponse,
		403: errorResponse,
		409: errorResponse,
	},
});

const entryByIdRoute = createRoute({
	method: 'get',
	path: '/entries/{id}',
	security: [{ bearerAuth: [] }],
	request: { params: idParamSchema },
	responses: {
		200: { description: 'Entry and its reversal relationship', content: { 'application/json': { schema: entryDetailResponseSchema } } },
		403: errorResponse,
		404: errorResponse,
	},
});

const reverseEntryRoute = createRoute({
	method: 'delete',
	path: '/entries/{id}',
	security: [{ bearerAuth: [] }],
	request: { params: idParamSchema },
	responses: {
		200: { description: 'Original and reversal entries', content: { 'application/json': { schema: reversalResponseSchema } } },
		403: errorResponse,
		404: errorResponse,
		409: errorResponse,
	},
});

const payEntryRoute = createRoute({
	method: 'post',
	path: '/entries/{id}/pay',
	security: [{ bearerAuth: [] }],
	request: { params: idParamSchema },
	responses: {
		200: { description: 'Updated entry', content: { 'application/json': { schema: entryResponseSchema } } },
		403: errorResponse,
		404: errorResponse,
		409: errorResponse,
	},
});

const categoriesRoute = createRoute({
	method: 'get',
	path: '/categories',
	security: [{ bearerAuth: [] }],
	responses: {
		200: { description: 'Categories', content: { 'application/json': { schema: categoriesResponseSchema } } },
		403: errorResponse,
	},
});

const fineCategoryCreateRoute = createRoute({
	method: 'post',
	path: '/categories/fine',
	security: [{ bearerAuth: [] }],
	request: { body: { required: true, content: { 'application/json': { schema: fineCategoryCreateSchema } } } },
	responses: {
		201: { description: 'Created', content: { 'application/json': { schema: fineCategorySchema } } },
		400: errorResponse,
		403: errorResponse,
	},
});

const fineCategoryPatchRoute = createRoute({
	method: 'patch',
	path: '/categories/fine/{id}',
	security: [{ bearerAuth: [] }],
	request: {
		params: idParamSchema,
		body: { required: true, content: { 'application/json': { schema: fineCategoryPatchSchema } } },
	},
	responses: {
		200: { description: 'Updated', content: { 'application/json': { schema: fineCategorySchema } } },
		400: errorResponse,
		403: errorResponse,
		404: errorResponse,
	},
});

const fineCategoryDisableRoute = createRoute({
	method: 'post',
	path: '/categories/fine/{id}/disable',
	security: [{ bearerAuth: [] }],
	request: { params: idParamSchema },
	responses: {
		200: { description: 'Disabled', content: { 'application/json': { schema: fineCategorySchema } } },
		403: errorResponse,
		404: errorResponse,
	},
});

const ledgerSettingsGetRoute = createRoute({
	method: 'get',
	path: '/settings/ledger',
	security: [{ bearerAuth: [] }],
	responses: {
		200: { description: 'Ledger settings', content: { 'application/json': { schema: ledgerSettingsSchema } } },
		403: errorResponse,
	},
});

const ledgerSettingsPutRoute = createRoute({
	method: 'put',
	path: '/settings/ledger',
	security: [{ bearerAuth: [] }],
	request: { body: { required: true, content: { 'application/json': { schema: ledgerSettingsUpdateSchema } } } },
	responses: {
		200: { description: 'Updated settings', content: { 'application/json': { schema: ledgerSettingsSchema } } },
		400: errorResponse,
		403: errorResponse,
	},
});

const analyticsSummaryRoute = createRoute({
	method: 'get',
	path: '/analytics/summary',
	security: [{ bearerAuth: [] }],
	request: { query: analyticsSummaryQuerySchema },
	responses: {
		200: { description: 'Analytics summary', content: { 'application/json': { schema: analyticsSummarySchema } } },
		400: errorResponse,
		403: errorResponse,
	},
});

const netWorthRoute = createRoute({
	method: 'get',
	path: '/analytics/net-worth',
	security: [{ bearerAuth: [] }],
	request: { query: netWorthQuerySchema },
	responses: {
		200: { description: 'Net worth trend', content: { 'application/json': { schema: netWorthSummarySchema } } },
		400: errorResponse,
		403: errorResponse,
	},
});

registerOpenApi(healthRoute, (c: LedgerContext) => c.json({ status: 'ok' }, 200));

registerOpenApi(healthDbRoute, async (c: LedgerContext) => {
	try {
		const result = await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
		return c.json({ status: result?.ok === 1 ? 'ok' : 'degraded' }, 200);
	} catch (error) {
		console.error('D1 health check failed', error);
		return jsonError(c, 503, 'database health check failed');
	}
});

registerOpenApi(authLoginRoute, async (c: LedgerContext) => {
	if (c.req.header('Origin') || c.req.header('Referer')) {
		if (!sameOrigin(c)) return jsonError(c, 403, 'forbidden');
	}
	const key = clientKey(c);
	if (isRateLimited(key)) {
		const response = jsonError(c, 429, 'authentication failed');
		response.headers.set('Retry-After', '60');
		return response;
	}
	const input = validated<{ password: string; turnstileToken: string }>(c, 'json');
	const configuredPassword = c.env.LEDGER_PASSWORD;
	const turnstileValid = await verifyTurnstile(c, input.turnstileToken);
	if (!configuredPassword || input.password !== configuredPassword || !turnstileValid) {
		recordLoginFailure(key);
		return jsonError(c, 401, 'authentication failed');
	}
	const token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
	const tokenHash = await hashToken(token);
	const createdAt = new Date();
	const expiresAt = new Date(createdAt.getTime() + SESSION_LIFETIME_MS).toISOString();
	await c.env.DB.prepare('INSERT INTO auth_sessions (token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?)')
		.bind(tokenHash, createdAt.toISOString(), expiresAt, createdAt.toISOString())
		.run();
	loginFailures.delete(key);
	const response = c.json({ authenticated: true, expiresAt }, 200);
	return withCookie(response, sessionCookie(token));
});

registerOpenApi(authSessionRoute, async (c: LedgerContext) => {
	const auth = await authenticate(c);
	if (!auth.authenticated) return c.json({ authenticated: false }, 200);
	return renewSessionCookie(c, c.json({ authenticated: true, expiresAt: auth.expiresAt }, 200), auth);
});

registerOpenApi(authLogoutRoute, async (c: LedgerContext) => {
	if (c.req.header('Origin') || c.req.header('Referer')) {
		if (!sameOrigin(c)) return jsonError(c, 403, 'forbidden');
	}
	const token = readCookie(c.req.raw, SESSION_COOKIE);
	if (token) {
		await c.env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').bind(await hashToken(token)).run();
	}
	return withCookie(new Response(null, { status: 204 }), sessionCookie('', 0));
});

app.get('/', async (c) => {
	if (c.env.ASSETS && c.req.header('Accept')?.includes('text/html')) {
		const asset = await serveSpa(c);
		if (asset) return asset;
	}
	return c.text('Hello World!');
});

app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', {
	type: 'http',
	scheme: 'bearer',
	bearerFormat: 'API key',
});

app.doc('/openapi.json', {
	openapi: '3.0.3',
	info: {
		title: 'Ledger API',
		version: '1.0.0',
		description: 'Single-user RMB ledger with immutable entries and reversal-based correction.',
	},
	servers: [{ url: '/' }],
});

app.get('/docs', swaggerUI({ url: '/openapi.json', persistAuthorization: true }));

async function protectApi(c: LedgerContext, next: () => Promise<void>) {
	if (c.req.method === 'GET' && acceptsHtml(c) && isSpaRoute(new URL(c.req.url).pathname)) {
		const spa = await serveSpa(c);
		if (spa) return spa as never;
	}
	const auth = await authenticate(c);
	if (!auth.authenticated) return jsonError(c, 403, 'forbidden') as never;
	const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
	if (mutating && !mutationSourceAllowed(c)) return jsonError(c, 403, 'forbidden') as never;
	await next();
	c.res = renewSessionCookie(c, c.res, auth);
}

app.use('/categories', protectApi);
app.use('/settings', protectApi);
app.use('/analytics', protectApi);

app.use('/entries', async (c, next) => {
	if (c.req.method === 'GET' && acceptsHtml(c) && isSpaRoute(new URL(c.req.url).pathname)) {
		const spa = await serveSpa(c);
		if (spa) return spa as never;
	}
	const auth = await authenticate(c);
	if (!auth.authenticated) return jsonError(c, 403, 'forbidden');
	const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
	if (mutating && !mutationSourceAllowed(c)) {
		return jsonError(c, 403, 'forbidden');
	}
	await next();
	c.res = renewSessionCookie(c, c.res, auth);
});

app.get('/entries/new', async (c) => {
	const spa = await serveSpa(c);
	return spa ?? c.text('Not Found', 404);
});

function toFineCategory(row: { id: number; name: string; coarse_category_id: number; sort_order: number; is_active: number }) {
	return {
		id: row.id,
		name: row.name,
		coarseCategoryId: row.coarse_category_id,
		sortOrder: row.sort_order,
		isActive: row.is_active === 1,
	};
}

registerOpenApi(categoriesRoute, async (c: LedgerContext) => {
	const coarse = await c.env.DB.prepare('SELECT id, name FROM coarse_categories ORDER BY id').all<{ id: number; name: string }>();
	const fine = await c.env.DB.prepare('SELECT id, name, coarse_category_id, sort_order, is_active FROM fine_categories ORDER BY coarse_category_id, sort_order, id').all<{
		id: number; name: string; coarse_category_id: number; sort_order: number; is_active: number;
	}>();
	return c.json({ coarseCategories: coarse.results, fineCategories: fine.results.map(toFineCategory) }, 200);
});

registerOpenApi(fineCategoryCreateRoute, async (c: LedgerContext) => {
	const input = validated<{ name: string; coarseCategoryId: number; sortOrder?: number }>(c, 'json');
	const parent = await c.env.DB.prepare('SELECT id FROM coarse_categories WHERE id = ?').bind(input.coarseCategoryId).first();
	if (!parent) return jsonError(c, 400, 'invalid coarse category');
	let sortOrder = input.sortOrder;
	if (sortOrder === undefined) {
		const last = await c.env.DB.prepare('SELECT COALESCE(MAX(sort_order), -1) AS value FROM fine_categories WHERE coarse_category_id = ?').bind(input.coarseCategoryId).first<{ value: number }>();
		sortOrder = (last?.value ?? -1) + 1;
	}
	const result = await c.env.DB.prepare('INSERT INTO fine_categories (name, coarse_category_id, sort_order, is_active) VALUES (?, ?, ?, 1)')
		.bind(input.name, input.coarseCategoryId, sortOrder).run();
	const row = await c.env.DB.prepare('SELECT id, name, coarse_category_id, sort_order, is_active FROM fine_categories WHERE id = ?').bind(result.meta.last_row_id).first<{
		id: number; name: string; coarse_category_id: number; sort_order: number; is_active: number;
	}>();
	return c.json(toFineCategory(row!), 201);
});

registerOpenApi(fineCategoryPatchRoute, async (c: LedgerContext) => {
	const { id } = validated<{ id: string }>(c, 'param');
	const input = validated<{ name?: string; sortOrder?: number }>(c, 'json');
	const existing = await c.env.DB.prepare('SELECT id, name, coarse_category_id, sort_order, is_active FROM fine_categories WHERE id = ?').bind(Number(id)).first<{
		id: number; name: string; coarse_category_id: number; sort_order: number; is_active: number;
	}>();
	if (!existing) return jsonError(c, 404, 'fine category not found');
	const name = input.name ?? existing.name;
	const sortOrder = input.sortOrder ?? existing.sort_order;
	await c.env.DB.prepare('UPDATE fine_categories SET name = ?, sort_order = ? WHERE id = ?').bind(name, sortOrder, existing.id).run();
	return c.json(toFineCategory({ ...existing, name, sort_order: sortOrder }), 200);
});

registerOpenApi(fineCategoryDisableRoute, async (c: LedgerContext) => {
	const { id } = validated<{ id: string }>(c, 'param');
	const existing = await c.env.DB.prepare('SELECT id, name, coarse_category_id, sort_order, is_active FROM fine_categories WHERE id = ?').bind(Number(id)).first<{
		id: number; name: string; coarse_category_id: number; sort_order: number; is_active: number;
	}>();
	if (!existing) return jsonError(c, 404, 'fine category not found');
	await c.env.DB.prepare('UPDATE fine_categories SET is_active = 0 WHERE id = ?').bind(existing.id).run();
	return c.json(toFineCategory({ ...existing, is_active: 0 }), 200);
});

app.delete('/categories/fine/:id', (c: LedgerContext) => jsonError(c, 409, 'fine categories cannot be deleted'));

registerOpenApi(ledgerSettingsGetRoute, async (c: LedgerContext) => {
	const row = await c.env.DB.prepare('SELECT payday_day FROM ledger_settings WHERE id = 1').first<{ payday_day: number }>();
	return c.json({ paydayDay: row?.payday_day ?? 20, timezone: c.env.LEDGER_TIMEZONE || 'Asia/Shanghai' }, 200);
});

registerOpenApi(ledgerSettingsPutRoute, async (c: LedgerContext) => {
	const input = validated<{ paydayDay?: number; paydayAnchor?: number; payday?: number }>(c, 'json');
	const paydayDay = input.paydayDay ?? input.paydayAnchor ?? input.payday;
	if (!paydayDay || paydayDay < 1 || paydayDay > 28) return jsonError(c, 400, 'paydayDay must be between 1 and 28');
	await c.env.DB.prepare('INSERT INTO ledger_settings (id, payday_day, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payday_day = excluded.payday_day, updated_at = excluded.updated_at')
		.bind(paydayDay, now()).run();
	return c.json({ paydayDay, timezone: c.env.LEDGER_TIMEZONE || 'Asia/Shanghai' }, 200);
});

registerOpenApi(analyticsSummaryRoute, async (c: LedgerContext) => {
	const query = validated<AnalyticsSummaryQuery>(c, 'query');
	if (query.from >= query.to) return jsonError(c, 400, 'from must be before to');
	const timezone = c.env.LEDGER_TIMEZONE || 'Asia/Shanghai';
	const fromUtc = localDateToUtc(query.from, timezone);
	const toUtc = localDateToUtc(query.to, timezone);
	const rows = await c.env.DB.prepare(`SELECT type, amount_units, category_id, subcategory_id FROM entries WHERE ${ANALYTICS_VALID_WHERE}`).all<{
		type: 'income' | 'expense'; amount_units: string; category_id: number | null; subcategory_id: number | null;
	}>();
	const periodRows = await c.env.DB.prepare(`SELECT type, amount_units, category_id, subcategory_id FROM entries WHERE ${ANALYTICS_VALID_WHERE} AND occurred_at >= ? AND occurred_at < ?`)
		.bind(fromUtc, toUtc).all<{
			type: 'income' | 'expense'; amount_units: string; category_id: number | null; subcategory_id: number | null;
		}>();
	const coarseRows = await c.env.DB.prepare('SELECT id, name FROM coarse_categories ORDER BY id').all<{ id: number; name: string }>();
	const coarseNames = new Map(coarseRows.results.map((row) => [row.id, row.name]));
	const fineRows = await c.env.DB.prepare('SELECT id, name, coarse_category_id FROM fine_categories ORDER BY coarse_category_id, sort_order, id').all<{
		id: number; name: string; coarse_category_id: number;
	}>();
	const fineById = new Map(fineRows.results.map((row) => [row.id, row]));
	const sum = (items: typeof periodRows.results, type: 'income' | 'expense') => items.filter((row) => row.type === type).reduce((total, row) => total + BigInt(row.amount_units), 0n);
	const periodIncomeUnits = sum(periodRows.results, 'income');
	const periodExpenseUnits = sum(periodRows.results, 'expense');
	const balanceUnits = rows.results.reduce((total, row) => total + (row.type === 'income' ? 1n : -1n) * BigInt(row.amount_units), 0n);
	const grouped = new Map<string, { id: number | null; name: string; parentId?: number; parentName?: string; units: bigint; count: number }>();
	if (query.level === 'coarse') {
		for (const row of coarseRows.results) grouped.set(`coarse:${row.id}`, { id: row.id, name: row.name, units: 0n, count: 0 });
	} else {
		for (const row of fineRows.results) {
			grouped.set(`fine:${row.id}`, {
				id: row.id,
				name: row.name,
				parentId: row.coarse_category_id,
				parentName: coarseNames.get(row.coarse_category_id) ?? '未分类',
				units: 0n,
				count: 0,
			});
		}
	}
	for (const row of periodRows.results) {
		if (row.type !== 'expense') continue;
		let key: string;
		let id: number | null;
		let name: string;
		let parentId: number | undefined;
		let parentName: string | undefined;
		if (query.level === 'coarse' && row.category_id !== null && coarseNames.has(row.category_id)) {
			key = `coarse:${row.category_id}`; id = row.category_id; name = coarseNames.get(row.category_id)!;
		} else if (query.level === 'fine' && row.subcategory_id !== null && fineById.has(row.subcategory_id)) {
			const fine = fineById.get(row.subcategory_id)!;
			key = `fine:${fine.id}`;
			id = fine.id;
			name = fine.name;
			parentId = fine.coarse_category_id;
			parentName = coarseNames.get(fine.coarse_category_id) ?? '未分类';
		} else {
			key = 'uncategorized'; id = null; name = '未分类';
		}
		const current = grouped.get(key) ?? { id, name, parentId, parentName, units: 0n, count: 0 };
		current.units += BigInt(row.amount_units); current.count += 1; grouped.set(key, current);
	}
	return c.json({
		from: query.from,
		to: query.to,
		periodIncome: unitsToAmount(periodIncomeUnits),
		periodExpense: unitsToAmount(periodExpenseUnits),
		periodNet: unitsToAmount(periodIncomeUnits - periodExpenseUnits),
		currentBalance: unitsToAmount(balanceUnits),
		items: [...grouped.values()].map((item) => {
			const amount = unitsToAmount(item.units);
			return {
				id: item.id,
				name: item.name,
				...(item.parentId === undefined ? {} : { parentId: item.parentId }),
				...(item.parentName === undefined ? {} : { parentName: item.parentName }),
				amount,
				displayAmount: item.units === 0n ? '0.000' : displayAmount(amount),
				count: item.count,
			};
		}),
	}, 200);
});

registerOpenApi(netWorthRoute, async (c: LedgerContext) => {
	const query = validated<NetWorthQuery>(c, 'query');
	const timezone = c.env.LEDGER_TIMEZONE || 'Asia/Shanghai';
	const anchor = query.anchor ?? localDateInTimezone(timezone);
	const settingsRow = await c.env.DB.prepare('SELECT payday_day FROM ledger_settings WHERE id = 1').first<{ payday_day: number }>();
	const paydayDay = settingsRow?.payday_day ?? 20;
	const currentCycleStart = wageCycleStart(anchor, paydayDay);
	const cycleStarts = Array.from({ length: 5 }, (_, index) => shiftCalendarMonth(currentCycleStart, index - 4));
	const from = cycleStarts[0];
	const fromUtc = localDateToUtc(from, timezone);
	const toUtc = localDateToUtc(shiftCalendarDate(anchor, 1), timezone);
	const rows = await c.env.DB.prepare(`SELECT type, amount_units, occurred_at FROM entries WHERE ${ANALYTICS_VALID_WHERE} AND occurred_at < ?`)
		.bind(toUtc)
		.all<{ type: 'income' | 'expense'; amount_units: string; occurred_at: string }>();

	let openingUnits = 0n;
	const dailyNet = new Map<string, bigint>();
	for (const row of rows.results) {
		const signedUnits = (row.type === 'income' ? 1n : -1n) * BigInt(row.amount_units);
		if (row.occurred_at < fromUtc) {
			openingUnits += signedUnits;
			continue;
		}
		const date = localDateInTimezone(timezone, new Date(row.occurred_at));
		dailyNet.set(date, (dailyNet.get(date) ?? 0n) + signedUnits);
	}

	const pointUnits: { date: string; units: bigint }[] = [];
	let balanceUnits = openingUnits;
	for (let date = from; date <= anchor; date = shiftCalendarDate(date, 1)) {
		balanceUnits += dailyNet.get(date) ?? 0n;
		pointUnits.push({ date, units: balanceUnits });
	}

	const periods = cycleStarts.map((start, index) => ({
		start,
		end: index === cycleStarts.length - 1 ? shiftCalendarMonth(currentCycleStart, 1) : cycleStarts[index + 1],
	}));
	const currentUnits = pointUnits[pointUnits.length - 1]?.units ?? 0n;
	const previousDate = shiftCalendarDate(currentCycleStart, -1);
	const previousUnits = pointUnits.find((point) => point.date === previousDate)?.units ?? 0n;
	const changeUnits = currentUnits - previousUnits;
	const absolutePreviousUnits = previousUnits < 0n ? -previousUnits : previousUnits;
	const changePercent = previousUnits === 0n
		? null
		: (Number(roundedRatio(changeUnits * 1000n, absolutePreviousUnits)) / 10).toFixed(1);

	return c.json({
		from,
		to: anchor,
		currentBalance: unitsToAmount(currentUnits),
		previousBalance: unitsToAmount(previousUnits),
		change: unitsToAmount(changeUnits),
		changePercent,
		periods,
		points: pointUnits.map((point) => ({ date: point.date, balance: unitsToAmount(point.units) })),
	}, 200);
});

async function prepareEntry(db: D1Database, input: CreateEntryInput): Promise<{ value: PreparedEntry } | { error: string }> {
	let amount: string;
	try {
		amount = normalizeAmount(input.amount);
	} catch {
		return { error: 'invalid amount' };
	}
	const occurredAt = new Date(input.occurredAt).toISOString();
	const dueAt = null;
	const categoryId = input.categoryId ?? null;
	const subcategoryId = input.subcategoryId ?? null;
	if (input.type === 'expense' && categoryId === null) return { error: 'expense category is required' };
	if (subcategoryId !== null && categoryId === null) return { error: 'subcategory requires a coarse category' };
	if (categoryId !== null) {
		const coarse = await db.prepare('SELECT id FROM coarse_categories WHERE id = ?').bind(categoryId).first();
		if (!coarse) return { error: 'invalid coarse category' };
	}
	if (subcategoryId !== null) {
		const fine = await db.prepare('SELECT id FROM fine_categories WHERE id = ? AND coarse_category_id = ? AND is_active = 1').bind(subcategoryId, categoryId).first();
		if (!fine) return { error: 'invalid or inactive fine category' };
	}
	const category = input.category ?? null;
	const note = input.note ?? null;
	const payload = JSON.stringify({ type: input.type, amount, occurredAt, dueAt, category, categoryId, subcategoryId, note });
	return {
		value: {
			input,
			amount,
			amountUnits: amountToUnits(amount).toString(),
			occurredAt,
			dueAt,
			category,
			categoryId,
			subcategoryId,
			note,
			payload,
		},
	};
}

function entryInsertStatement(db: D1Database, entry: PreparedEntry, id: string, idempotencyKey: string, timestamp: string) {
	return db.prepare(
		`INSERT INTO entries (
			id, type, amount_units, occurred_at, due_at, due_status,
			category, category_id, subcategory_id, note, idempotency_key, idempotency_payload, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).bind(
		id,
		entry.input.type,
		entry.amountUnits,
		entry.occurredAt,
		entry.dueAt,
		null,
		entry.category,
		entry.categoryId,
		entry.subcategoryId,
		entry.note,
		idempotencyKey,
		entry.payload,
		timestamp,
		timestamp,
	);
}

registerOpenApi(createEntryBatchRoute, async (c: LedgerContext) => {
	const idempotencyKey = c.req.header('Idempotency-Key');
	if (!idempotencyKey) return jsonError(c, 400, 'Idempotency-Key is required');
	const input = validated<{ entries: CreateEntryInput[] }>(c, 'json');
	const prepared: PreparedEntry[] = [];
	for (const entry of input.entries) {
		const result = await prepareEntry(c.env.DB, entry);
		if ('error' in result) return jsonError(c, 400, result.error);
		prepared.push(result.value);
	}
	const batchPayloads = prepared.map((entry) => JSON.stringify({ batchSize: prepared.length, entry: JSON.parse(entry.payload) }));
	const keys = prepared.map((_, index) => `batch:${idempotencyKey}:${index}`);
	const existingRows = await Promise.all(keys.map((key) => c.env.DB.prepare('SELECT * FROM entries WHERE idempotency_key = ?').bind(key).first<StoredEntryRow>()));
	if (existingRows.some(Boolean)) {
		if (existingRows.some((row) => !row)) return jsonError(c, 409, 'Idempotency-Key was already used with a different request');
		const matches = existingRows.every((row, index) => row?.idempotency_payload === batchPayloads[index]);
		if (!matches) return jsonError(c, 409, 'Idempotency-Key was already used with a different request');
		return c.json({ entries: existingRows.map((row) => toEntry(row as StoredEntryRow)) }, 200);
	}

	const ids = prepared.map(() => crypto.randomUUID());
	const timestamp = now();
	try {
		await c.env.DB.batch(prepared.map((entry, index) => entryInsertStatement(c.env.DB, { ...entry, payload: batchPayloads[index] }, ids[index], keys[index], timestamp)));
	} catch (error) {
		const concurrentRows = await Promise.all(keys.map((key) => c.env.DB.prepare('SELECT * FROM entries WHERE idempotency_key = ?').bind(key).first<StoredEntryRow>()));
		if (concurrentRows.every(Boolean) && concurrentRows.every((row, index) => row?.idempotency_payload === batchPayloads[index])) {
			return c.json({ entries: concurrentRows.map((row) => toEntry(row as StoredEntryRow)) }, 200);
		}
		throw error;
	}
	const rows = await Promise.all(ids.map((id) => c.env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(id).first<EntryRow>()));
	return c.json({ entries: rows.map((row) => toEntry(row as EntryRow)) }, 201);
});

registerOpenApi(createEntryRoute, async (c: LedgerContext) => {
	const idempotencyKey = c.req.header('Idempotency-Key');
	if (!idempotencyKey) return jsonError(c, 400, 'Idempotency-Key is required');
	const input = validated<CreateEntryInput>(c, 'json');
	const preparedResult = await prepareEntry(c.env.DB, input);
	if ('error' in preparedResult) return jsonError(c, 400, preparedResult.error);
	const prepared = preparedResult.value;
	const { payload } = prepared;
	const existing = await c.env.DB.prepare('SELECT * FROM entries WHERE idempotency_key = ?').bind(idempotencyKey).first<StoredEntryRow>();
	if (existing) {
		if (existing.idempotency_payload !== payload) {
			return jsonError(c, 409, 'Idempotency-Key was already used with a different request');
		}
		return c.json({ entry: toEntry(existing) }, 200);
	}

	const id = crypto.randomUUID();
	const timestamp = now();
	try {
		await entryInsertStatement(c.env.DB, prepared, id, idempotencyKey, timestamp).run();
	} catch (error) {
		const concurrent = await c.env.DB.prepare('SELECT * FROM entries WHERE idempotency_key = ?')
			.bind(idempotencyKey)
			.first<StoredEntryRow>();
		if (concurrent?.idempotency_payload === payload) return c.json({ entry: toEntry(concurrent) }, 200);
		throw error;
	}
	const row = await c.env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(id).first<EntryRow>();
	return c.json({ entry: toEntry(row as EntryRow) }, 201);
});

registerOpenApi(listEntriesRoute, async (c: LedgerContext) => {
	const query = validated<ListEntriesQuery>(c, 'query');
	const sort = query.sort as Sort;
	const where: string[] = [];
	const bindings: unknown[] = [];
	const timezone = c.env.LEDGER_TIMEZONE || 'Asia/Shanghai';
	if (query.from) {
		try {
			where.push('occurred_at >= ?');
			bindings.push(localDateToUtc(query.from, timezone));
		} catch {
			return jsonError(c, 400, 'invalid from date');
		}
	}
	if (query.to) {
		try {
			where.push('occurred_at < ?');
			bindings.push(localDateToUtc(query.to, timezone));
		} catch {
			return jsonError(c, 400, 'invalid to date');
		}
	}
	if (query.category) {
		where.push('category = ?');
		bindings.push(query.category);
	}
	if (query.type) {
		where.push('type = ?');
		bindings.push(query.type);
	}
	if (query.categoryId !== undefined) {
		where.push('category_id = ?');
		bindings.push(query.categoryId);
	}
	if (query.subcategoryId !== undefined) {
		where.push('subcategory_id = ?');
		bindings.push(query.subcategoryId);
	}

	const context = cursorContext(query);
	if (query.cursor) {
		const decoded = decodeCursor(query.cursor);
		if (!decoded || JSON.stringify(decoded.context) !== JSON.stringify(context)) {
			return jsonError(c, 400, 'invalid cursor');
		}
		const descending = sort.endsWith('.desc');
		const operator = descending ? '<' : '>';
		const keyColumn = cursorColumn(sort);
		where.push(`(${keyColumn} ${operator} ? OR (${keyColumn} = ? AND id ${operator} ?))`);
		bindings.push(decoded.key, decoded.key, decoded.id);
	}

	const result = await c.env.DB.prepare(
		`SELECT * FROM entries${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${sortMap[sort]} LIMIT ?`,
	)
		.bind(...bindings, query.limit + 1)
		.all<EntryRow>();
	const rows = result.results;
	const page = rows.slice(0, query.limit);
	const nextCursor =
		rows.length > query.limit && page.length > 0
			? encodeCursor({ key: cursorKey(page[page.length - 1], sort), id: page[page.length - 1].id, context })
			: null;
	return c.json({ items: page.map(toEntry), nextCursor }, 200);
});

registerOpenApi(entryByIdRoute, async (c: LedgerContext) => {
	if (acceptsHtml(c)) {
		const spa = await serveSpa(c);
		if (spa) return spa;
	}
	const { id } = validated<{ id: string }>(c, 'param');
	const row = await c.env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(id).first<EntryRow>();
	if (!row) return jsonError(c, 404, 'entry not found');
	const relatedRow = row.reversal_of
		? await c.env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(row.reversal_of).first<EntryRow>()
		: await c.env.DB.prepare('SELECT * FROM entries WHERE reversal_of = ?').bind(row.id).first<EntryRow>();
	return c.json({ entry: toEntry(row), relatedEntry: relatedRow ? toEntry(relatedRow) : null }, 200);
});

registerOpenApi(reverseEntryRoute, async (c: LedgerContext) => {
	const { id } = validated<{ id: string }>(c, 'param');
	const row = await c.env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(id).first<EntryRow>();
	if (!row) return jsonError(c, 404, 'entry not found');
	if (row.is_reversal === 1 || row.reversal_of || row.reversed_at) {
		return jsonError(c, 409, 'reversal entries cannot be reversed');
	}
	if (await c.env.DB.prepare('SELECT id FROM entries WHERE reversal_of = ?').bind(id).first()) {
		return jsonError(c, 409, 'entry already reversed');
	}

	const reversalId = crypto.randomUUID();
	const timestamp = now();
	const reverseType: EntryType = row.type === 'income' ? 'expense' : 'income';
	try {
		await c.env.DB.batch([
			c.env.DB.prepare(
				`INSERT INTO entries (
					id, type, amount_units, occurred_at, category, category_id, subcategory_id, note,
					is_reversal, reversal_of, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
				).bind(
				reversalId,
				reverseType,
				row.amount_units,
				row.occurred_at,
				row.category,
				row.category_id ?? null,
				row.subcategory_id ?? null,
				`Reversal of ${row.id}${row.note ? `: ${row.note}` : ''}`,
				id,
				timestamp,
				timestamp,
			),
			c.env.DB.prepare(
				'UPDATE entries SET version = version + 1, reversed_at = ?, ' +
					"due_status = CASE WHEN type = 'due_expense' THEN 'cancelled' ELSE due_status END, " +
					'updated_at = ? WHERE id = ? AND reversal_of IS NULL AND is_reversal = 0 AND reversed_at IS NULL',
			).bind(timestamp, timestamp, id),
		]);
	} catch (error) {
		if (await c.env.DB.prepare('SELECT id FROM entries WHERE reversal_of = ?').bind(id).first()) {
			return jsonError(c, 409, 'entry already reversed');
		}
		throw error;
	}

	const updatedOriginal = await c.env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(id).first<EntryRow>();
	const reversal = await c.env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(reversalId).first<EntryRow>();
	return c.json({ entry: toEntry(updatedOriginal as EntryRow), reversal: toEntry(reversal as EntryRow) }, 200);
});

registerOpenApi(payEntryRoute, async (c: LedgerContext) => {
	const { id } = validated<{ id: string }>(c, 'param');
	const row = await c.env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(id).first<EntryRow>();
	if (!row) return jsonError(c, 404, 'entry not found');
	if (row.type !== 'due_expense') return jsonError(c, 409, 'only due expenses can be paid');
	if (row.reversed_at || row.due_status === 'cancelled') return jsonError(c, 409, 'reversed entries cannot be paid');
	if (row.due_status === 'paid') return c.json({ entry: toEntry(row) }, 200);

	const result = await c.env.DB.prepare(
		"UPDATE entries SET due_status = 'paid', version = version + 1, updated_at = ? " +
			"WHERE id = ? AND version = ? AND due_status = 'unpaid' AND reversed_at IS NULL",
	)
		.bind(now(), id, row.version)
		.run();
	if (!result.meta.changes) return jsonError(c, 409, 'entry was modified');
	const updated = await c.env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(id).first<EntryRow>();
	return c.json({ entry: toEntry(updated as EntryRow) }, 200);
});

app.notFound(async (c) => {
	const pathname = new URL(c.req.url).pathname;
	const apiPath = /^\/(?:auth|entries|categories|settings|analytics)(?:\/|$)/.test(pathname);
	if (apiPath) return jsonError(c, 404, 'not found');
	if (c.env.ASSETS) {
		const assetResponse = await c.env.ASSETS.fetch(c.req.raw);
		if (assetResponse.status !== 404) return assetResponse;
		if (!pathname.includes('.')) {
			const spa = await serveSpa(c);
			if (spa) return spa;
		}
	}
	return c.text('Not Found', 404);
});

export default app satisfies ExportedHandler<Env>;
