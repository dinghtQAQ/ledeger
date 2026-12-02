import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

type Session = { authenticated: boolean; expiresAt?: string };
type CoarseCategory = { id: number; name: string };
type FineCategory = { id: number; name: string; coarseCategoryId: number; sortOrder: number; isActive: boolean };
type CategoriesResponse = { coarseCategories: CoarseCategory[]; fineCategories: FineCategory[] };
type LedgerSettings = { paydayDay: number; timezone: string };
type AnalyticsItem = { id: number | null; name: string; parentId?: number; parentName?: string; amount: string; displayAmount: string; count: number };
type AnalyticsSummary = { from: string; to: string; periodIncome: string; periodExpense: string; periodNet: string; currentBalance: string; items: AnalyticsItem[] };
type NetWorthPoint = { date: string; balance: string };
type NetWorthPeriod = { start: string; end: string };
type NetWorthSummary = {
	from: string;
	to: string;
	currentBalance: string;
	previousBalance: string;
	change: string;
	changePercent: string | null;
	periods: NetWorthPeriod[];
	points: NetWorthPoint[];
};
type ChartInteraction = { key: string; source: 'bar' | 'pie'; x: number; y: number };
type EntryDraft = { id: string; type: 'income' | 'expense'; categoryId: string; subcategoryId: string; amount: string; occurredAt: string; note: string };
type EntryType = 'income' | 'expense' | 'due_expense';
type Entry = {
	id: string;
	type: EntryType;
	amount: string;
	displayAmount: string;
	occurredAt: string;
	category: string | null;
	categoryId?: number | null;
	subcategoryId?: number | null;
	note: string | null;
	isReversal: boolean;
	reversalOf: string | null;
	reversedAt?: string | null;
	dueAt?: string | null;
	dueStatus?: 'unpaid' | 'paid' | 'cancelled' | null;
	version?: number;
	createdAt?: string;
	updatedAt?: string;
};
type EntryPage = { items: Entry[]; nextCursor: string | null };
type EntryDetailResponse = { entry: Entry; relatedEntry: Entry | null };

function createEntryDraft(): EntryDraft {
	return { id: createIdempotencyKey(), type: 'expense', categoryId: '', subcategoryId: '', amount: '', occurredAt: currentDateTimeLocal(), note: '' };
}

declare global {
	interface Window {
		turnstile?: {
			render: (element: HTMLElement, options: { sitekey: string; callback: (token: string) => void; 'expired-callback'?: () => void }) => string;
			reset?: (widgetId?: string) => void;
		};
		__TURNSTILE_TOKEN__?: string;
	}
}

async function api<T>(path: string, init: RequestInit = {}) {
	const response = await fetch(path, { ...init, credentials: 'same-origin', headers: { Accept: 'application/json', ...init.headers } });
	if (path !== '/auth/login' && (response.status === 401 || response.status === 403)) {
		window.dispatchEvent(new Event('session-expired'));
		throw new Error('session expired');
	}
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
		throw new Error(body?.error?.message || '请求失败');
	}
	if (response.status === 204) return undefined as T;
	return (await response.json()) as T;
}

function navigate(path: string) {
	if (window.location.pathname === path) return;
	window.history.pushState({}, '', path);
	window.dispatchEvent(new PopStateEvent('popstate'));
}

function currentDateTimeLocal() {
	const date = new Date();
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function dateTimeLocalToIso(value: string) {
	return new Date(value).toISOString();
}

function nextCalendarDate(value: string) {
	if (!value) return '';
	const date = new Date(`${value}T00:00:00`);
	date.setDate(date.getDate() + 1);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function localDateInTimezone(timezone: string, date = new Date()) {
	const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
	const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
	return `${values.year}-${values.month}-${values.day}`;
}

function shiftCalendarDate(value: string, days: number) {
	const date = new Date(`${value}T00:00:00Z`);
	date.setUTCDate(date.getUTCDate() + days);
	return date.toISOString().slice(0, 10);
}

function shiftCalendarMonth(value: string, months: number) {
	const [year, month, day] = value.split('-').map(Number);
	const date = new Date(Date.UTC(year, month - 1 + months, 1));
	const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
	date.setUTCDate(Math.min(day, lastDay));
	return date.toISOString().slice(0, 10);
}

function shiftWageCycle(range: { start: string; end: string }, months: number) {
	return { start: shiftCalendarMonth(range.start, months), end: shiftCalendarMonth(range.end, months) };
}

const ledgerAmountFormatter = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 3, maximumFractionDigits: 3 });

function formatLedgerAmount(value: string) {
	const numeric = Number(value);
	return Number.isFinite(numeric) ? ledgerAmountFormatter.format(numeric) : value;
}

function formatMonthDay(value: string) {
	const [, month, day] = value.split('-').map(Number);
	return `${month}月${day}日`;
}

function calendarDateToUtcMs(value: string) {
	return Date.parse(`${value}T00:00:00Z`);
}

function currentWageCycle(paydayDay: number, timezone: string) {
	const today = localDateInTimezone(timezone);
	const [year, month, day] = today.split('-').map(Number);
	let startYear = year;
	let startMonth = month;
	if (day < paydayDay) {
		startMonth -= 1;
		if (startMonth === 0) { startMonth = 12; startYear -= 1; }
	}
	const start = `${startYear}-${String(startMonth).padStart(2, '0')}-${String(paydayDay).padStart(2, '0')}`;
	let endYear = startYear;
	let endMonth = startMonth + 1;
	if (endMonth === 13) { endMonth = 1; endYear += 1; }
	const end = `${endYear}-${String(endMonth).padStart(2, '0')}-${String(paydayDay).padStart(2, '0')}`;
	return { start, end };
}

function entryTypeLabel(type: EntryType) {
	return type === 'income' ? '收入' : type === 'expense' ? '支出' : '到期支出';
}

function isReversibleEntry(entry: Entry) {
	return (entry.type === 'income' || entry.type === 'expense') && !entry.isReversal && !entry.reversedAt;
}

function reversalErrorMessage(error: unknown) {
	const message = error instanceof Error ? error.message : '';
	if (message.includes('already reversed') || message.includes('cannot be reversed')) return '这笔账目已完成冲正，不能重复操作';
	return message ? `冲正失败：${message}` : '冲正失败，请稍后重试';
}

function createIdempotencyKey() {
	return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function isPositiveAccountingAmount(value: string) {
	if (!/^\d+(?:\.\d+)?$/.test(value)) return false;
	const [integer, fraction = ''] = value.split('.');
	if (BigInt(integer) > 0n) return true;
	const kept = fraction.padEnd(4, '0').slice(0, 4);
	let units = BigInt(kept || '0');
	if (fraction[4] && fraction[4] >= '5') units += 1n;
	return units > 0n;
}

function displayEntryCategory(entry: Entry, categories: CategoriesResponse | null) {
	const coarse = categories?.coarseCategories.find((item) => item.id === entry.categoryId);
	const fine = categories?.fineCategories.find((item) => item.id === entry.subcategoryId);
	if (fine && coarse) return `${coarse.name} / ${fine.name}`;
	if (entry.category) return entry.category;
	return coarse?.name || (entry.type === 'income' ? '未分类收入' : '未分类');
}

const pieChartColors = ['#355c7d', '#6c8eaa', '#d38b5d', '#c45145', '#6f9c8b', '#8b7aa8', '#b39a52'];

function analyticsItemKey(item: AnalyticsItem) {
	return `${item.id ?? 'uncategorized'}:${item.name}`;
}

function pieSlicePath(startPercent: number, endPercent: number) {
	const radius = 31.831;
	const startAngle = startPercent / 100 * Math.PI * 2 - Math.PI / 2;
	const endAngle = endPercent / 100 * Math.PI * 2 - Math.PI / 2;
	const startX = 50 + radius * Math.cos(startAngle);
	const startY = 50 + radius * Math.sin(startAngle);
	const endX = 50 + radius * Math.cos(endAngle);
	const endY = 50 + radius * Math.sin(endAngle);
	const largeArc = endPercent - startPercent > 50 ? 1 : 0;
	return `M 50 50 L ${startX} ${startY} A ${radius} ${radius} 0 ${largeArc} 1 ${endX} ${endY} Z`;
}

function ChartTooltip({ item, details, level, position }: { item: AnalyticsItem; details: AnalyticsItem[]; level: 'coarse' | 'fine'; position: { x: number; y: number } }) {
	const tooltipWidth = 268;
	const tooltipHeight = 180;
	const left = Math.max(8, Math.min(position.x + 14, window.innerWidth - tooltipWidth));
	const top = Math.max(8, Math.min(position.y + 14, window.innerHeight - tooltipHeight));
	return <div className="chart-tooltip" role="status" style={{ left, top }}>
		<strong>{item.name}</strong>
		<span>{item.displayAmount} · {item.count} 笔</span>
		{level === 'fine' && item.parentName && <span className="muted">所属粗类：{item.parentName}</span>}
		{level === 'coarse' && (details.length ? <ul>{details.map((detail) => <li key={analyticsItemKey(detail)}><span>{detail.name}</span><span>{detail.displayAmount} · {detail.count} 笔</span></li>)}</ul> : <span className="muted">暂无细类明细</span>)}
	</div>;
}

const NET_WORTH_CHART_WIDTH = 720;
const NET_WORTH_CHART_HEIGHT = 220;
const NET_WORTH_CHART_PADDING = { top: 18, right: 12, bottom: 18, left: 12 };

function NetWorthChart({ summary }: { summary: NetWorthSummary }) {
	const [activeIndex, setActiveIndex] = useState<number | null>(null);
	const [tooltipPosition, setTooltipPosition] = useState({ x: 0, y: 0 });
	const plotWidth = NET_WORTH_CHART_WIDTH - NET_WORTH_CHART_PADDING.left - NET_WORTH_CHART_PADDING.right;
	const plotHeight = NET_WORTH_CHART_HEIGHT - NET_WORTH_CHART_PADDING.top - NET_WORTH_CHART_PADDING.bottom;
	const fromMs = calendarDateToUtcMs(summary.from);
	const toMs = calendarDateToUtcMs(summary.to);
	const totalMs = Math.max(toMs - fromMs, 1);
	const values = summary.points.length ? summary.points.map((point) => Number(point.balance)) : [0];
	const rawMin = Math.min(...values);
	const rawMax = Math.max(...values);
	const rawRange = rawMax - rawMin;
	const padding = rawRange === 0 ? Math.max(Math.abs(rawMax) * 0.05, 1) : rawRange * 0.12;
	const yMin = rawMin - padding;
	const yMax = rawMax + padding;
	const coordinates = summary.points.map((point) => ({
		point,
		x: NET_WORTH_CHART_PADDING.left + (calendarDateToUtcMs(point.date) - fromMs) / totalMs * plotWidth,
		y: NET_WORTH_CHART_PADDING.top + (yMax - Number(point.balance)) / (yMax - yMin) * plotHeight,
	}));
	const linePath = coordinates.map((coordinate, index) => `${index === 0 ? 'M' : 'L'} ${coordinate.x.toFixed(2)} ${coordinate.y.toFixed(2)}`).join(' ');
	const lastCoordinate = coordinates[coordinates.length - 1];
	const areaPath = lastCoordinate
		? `${linePath} L ${lastCoordinate.x.toFixed(2)} ${(NET_WORTH_CHART_PADDING.top + plotHeight).toFixed(2)} L ${coordinates[0].x.toFixed(2)} ${(NET_WORTH_CHART_PADDING.top + plotHeight).toFixed(2)} Z`
		: '';
	const zeroY = yMin < 0 && yMax > 0 ? NET_WORTH_CHART_PADDING.top + yMax / (yMax - yMin) * plotHeight : null;
	const activeCoordinate = activeIndex === null ? null : coordinates[activeIndex] ?? null;

	function showPoint(index: number, x: number, y: number) {
		setActiveIndex(index);
		setTooltipPosition({ x, y });
	}

	function showPointAtIndex(index: number, element: HTMLElement) {
		const coordinate = coordinates[index];
		if (!coordinate) return;
		const rect = element.getBoundingClientRect();
		showPoint(index, rect.left + coordinate.x / NET_WORTH_CHART_WIDTH * rect.width, rect.top + coordinate.y / NET_WORTH_CHART_WIDTH * rect.width);
	}

	function handlePointerMove(event: React.PointerEvent<HTMLDivElement>) {
		if (!coordinates.length) return;
		const rect = event.currentTarget.getBoundingClientRect();
		const svgX = (event.clientX - rect.left) / rect.width * NET_WORTH_CHART_WIDTH;
		let nearestIndex = 0;
		let nearestDistance = Number.POSITIVE_INFINITY;
		coordinates.forEach((coordinate, index) => {
			const distance = Math.abs(coordinate.x - svgX);
			if (distance < nearestDistance) {
				nearestDistance = distance;
				nearestIndex = index;
			}
		});
		showPoint(nearestIndex, event.clientX, event.clientY);
	}

	function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
		if (!coordinates.length) return;
		const currentIndex = activeIndex ?? coordinates.length - 1;
		let nextIndex: number | null = null;
		if (event.key === 'ArrowLeft') nextIndex = Math.max(0, currentIndex - 1);
		if (event.key === 'ArrowRight') nextIndex = Math.min(coordinates.length - 1, currentIndex + 1);
		if (event.key === 'Home') nextIndex = 0;
		if (event.key === 'End') nextIndex = coordinates.length - 1;
		if (nextIndex === null) return;
		event.preventDefault();
		showPointAtIndex(nextIndex, event.currentTarget);
	}

	if (!summary.points.length) return <p className="muted net-worth-empty">暂无可展示的净资产数据</p>;
	const tooltipLeft = Math.max(8, Math.min(tooltipPosition.x + 14, window.innerWidth - 240));
	const tooltipTop = Math.max(8, Math.min(tooltipPosition.y + 14, window.innerHeight - 96));
	return <div
		className="net-worth-chart"
		role="img"
		tabIndex={0}
		aria-label={`净资产趋势，从 ${summary.from} 到 ${summary.to}，最新余额 ${formatLedgerAmount(summary.currentBalance)}。使用左右方向键查看每日余额。`}
		onPointerMove={handlePointerMove}
		onPointerLeave={() => setActiveIndex(null)}
		onKeyDown={handleKeyDown}
		onFocus={(event) => showPointAtIndex(coordinates.length - 1, event.currentTarget)}
		onBlur={() => setActiveIndex(null)}
	>
		<svg className="net-worth-svg" viewBox={`0 0 ${NET_WORTH_CHART_WIDTH} ${NET_WORTH_CHART_HEIGHT}`} aria-hidden="true">
			<defs>
				<linearGradient id="netWorthGradient" x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stopColor="var(--primary)" stopOpacity="0.22" />
					<stop offset="100%" stopColor="var(--primary)" stopOpacity="0" />
				</linearGradient>
			</defs>
			{zeroY !== null && <line className="net-worth-zero" x1={NET_WORTH_CHART_PADDING.left} y1={zeroY} x2={NET_WORTH_CHART_WIDTH - NET_WORTH_CHART_PADDING.right} y2={zeroY} />}
			<path className="net-worth-area" d={areaPath} />
			<path className="net-worth-line" d={linePath} />
			{activeCoordinate && <>
				<line className="net-worth-crosshair" x1={activeCoordinate.x} y1={NET_WORTH_CHART_PADDING.top} x2={activeCoordinate.x} y2={NET_WORTH_CHART_PADDING.top + plotHeight} />
				<circle className="net-worth-active-dot" cx={activeCoordinate.x} cy={activeCoordinate.y} r={5} />
			</>}
			{lastCoordinate && <circle className="net-worth-last-dot" cx={lastCoordinate.x} cy={lastCoordinate.y} r={4} />}
		</svg>
		<div className="net-worth-axis" aria-hidden="true">
			{summary.periods.map((period, index) => {
				const position = (calendarDateToUtcMs(period.start) - fromMs) / totalMs * 100;
				const className = `${index === 0 ? 'first ' : ''}${index === summary.periods.length - 1 ? 'current' : ''}`.trim();
				return <span key={period.start} className={className} style={{ left: `${position}%` }}>{formatMonthDay(period.start)}</span>;
			})}
		</div>
		{activeCoordinate && <div className="chart-tooltip net-worth-tooltip" role="status" style={{ left: tooltipLeft, top: tooltipTop }}>
			<strong>{formatMonthDay(activeCoordinate.point.date)}</strong>
			<span>{formatLedgerAmount(activeCoordinate.point.balance)}</span>
			<span className="muted">截至当日累计</span>
		</div>}
	</div>;
}

function Turnstile({ onToken, resetSignal }: { onToken: (token: string) => void; resetSignal: number }) {
	const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY;
	const [ready, setReady] = useState(Boolean(window.turnstile));
	const widgetId = useRef<string | null>(null);
	useEffect(() => {
		if (window.turnstile) {
			setReady(true);
			return;
		}
		const script = document.createElement('script');
		script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
		script.async = true;
		script.onload = () => setReady(Boolean(window.turnstile));
		document.head.appendChild(script);
		return () => script.remove();
	}, []);
	useEffect(() => {
		const target = document.querySelector<HTMLElement>('[data-turnstile]');
		if (ready && target && window.turnstile && !target.dataset.rendered) {
			target.dataset.rendered = 'true';
			widgetId.current = window.turnstile.render(target, {
				sitekey: siteKey,
				callback: onToken,
				'expired-callback': () => onToken(''),
			});
		}
	}, [onToken, ready, siteKey]);
	useEffect(() => {
		if (!resetSignal) return;
		onToken('');
		if (widgetId.current !== null) window.turnstile?.reset?.(widgetId.current);
	}, [onToken, resetSignal]);
	return <div className="turnstile" data-turnstile aria-label="Turnstile 人机验证">{!ready && '正在加载验证…'}</div>;
}

function LoginPage({ onLogin }: { onLogin: (session: Session) => void }) {
	const [password, setPassword] = useState('');
	const [turnstileToken, setTurnstileToken] = useState(window.__TURNSTILE_TOKEN__ || '');
	const [turnstileResetSignal, setTurnstileResetSignal] = useState(0);
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);
	const tokenHandler = useMemo(() => (token: string) => setTurnstileToken(token), []);
	async function submit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError('');
		if (!turnstileToken) {
			setError('请完成验证');
			return;
		}
		setBusy(true);
		try {
			const session = await api<Session>('/auth/login', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ password, turnstileToken }),
			});
			onLogin(session);
		} catch (caught) {
			setTurnstileResetSignal((signal) => signal + 1);
			setError(caught instanceof Error ? caught.message : '登录失败');
		} finally {
			setBusy(false);
		}
	}
	return (
		<main className="auth-layout">
			<section className="auth-panel" aria-labelledby="login-title">
				<p className="eyebrow">LEDEGER / PRIVATE LEDGER</p>
				<h1 id="login-title">欢迎回来</h1>
				<p className="muted">登录后查看你的工资周期与账目分析。</p>
				<form onSubmit={submit}>
					<label htmlFor="password">密码</label>
					<input id="password" name="password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required autoFocus />
					<Turnstile onToken={tokenHandler} resetSignal={turnstileResetSignal} />
					{error && <p className="error" role="alert">{error}</p>}
					<button type="submit" disabled={busy}>{busy ? '登录中…' : '登录'}</button>
				</form>
			</section>
		</main>
	);
}

function AppShell({ session, onLogout }: { session: Session; onLogout: () => void }) {
	const path = window.location.pathname;
	const isNewEntry = path === '/entries/new';
	const isEntryDetail = /^\/entries\/[^/]+$/.test(path) && !isNewEntry;
	const title = path === '/analytics' ? '分析' : path === '/entries' ? '账目' : isNewEntry ? '新增记账' : isEntryDetail ? '账目详情' : path === '/settings' ? '设置' : '分析';
	return (
		<div className="app-shell">
			<header className="topbar">
				<a className="brand" href="/analytics" onClick={(event) => { event.preventDefault(); navigate('/analytics'); }}>LeDeGer</a>
				<nav aria-label="主导航">
					<a className={path === '/analytics' ? 'active' : ''} href="/analytics" onClick={(event) => { event.preventDefault(); navigate('/analytics'); }}>分析</a>
					<a className={path === '/entries' || isEntryDetail ? 'active' : ''} href="/entries" onClick={(event) => { event.preventDefault(); navigate('/entries'); }}>账目</a>
					<a className={isNewEntry ? 'active' : ''} href="/entries/new" onClick={(event) => { event.preventDefault(); navigate('/entries/new'); }}>新增账目</a>
					<a className={path === '/settings' ? 'active' : ''} href="/settings" onClick={(event) => { event.preventDefault(); navigate('/settings'); }}>设置</a>
				</nav>
				<button className="ghost-button" onClick={onLogout}>退出</button>
			</header>
			<main className="content">
				<div className="content-heading"><div><p className="eyebrow">CURRENT WORKSPACE</p><h1>{title}</h1></div><span className="session-dot" title={session.expiresAt ? `会话有效至 ${new Date(session.expiresAt).toLocaleString()}` : '会话有效'} /></div>
				{title === '分析' ? <AnalyticsPreview /> : path === '/settings' ? <SettingsPage /> : path === '/entries/new' ? <NewEntryPage /> : path === '/entries' ? <EntriesPage /> : isEntryDetail ? <EntryDetailsPage id={path.split('/')[2]} /> : <section className="empty-state"><h2>{title}功能即将展开</h2><p>当前会话已建立，接口可以直接使用。</p></section>}
			</main>
		</div>
	);
}

function EntriesPage() {
	const [items, setItems] = useState<Entry[]>([]);
	const [nextCursor, setNextCursor] = useState<string | null>(null);
	const [categories, setCategories] = useState<CategoriesResponse | null>(null);
	const [from, setFrom] = useState('');
	const [to, setTo] = useState('');
	const [type, setType] = useState('');
	const [categoryId, setCategoryId] = useState('');
	const [subcategoryId, setSubcategoryId] = useState('');
	const [sort, setSort] = useState('occurredAt.desc');
	const [error, setError] = useState('');
	const [loadMoreError, setLoadMoreError] = useState('');
	const [reversalError, setReversalError] = useState('');
	const [reversingId, setReversingId] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadingMore, setLoadingMore] = useState(false);

	function queryString(cursor?: string) {
		const params = new URLSearchParams({ limit: '50', sort });
		if (from) params.set('from', from);
		if (to) params.set('to', nextCalendarDate(to));
		if (type) params.set('type', type);
		if (categoryId) params.set('categoryId', categoryId);
		if (subcategoryId) params.set('subcategoryId', subcategoryId);
		if (cursor) params.set('cursor', cursor);
		return `/entries?${params.toString()}`;
	}

	async function loadEntries() {
		setLoading(true);
		setError('');
		setLoadMoreError('');
		try {
			const [nextPage, nextCategories] = await Promise.all([
				api<EntryPage>(queryString()),
				api<CategoriesResponse>('/categories'),
			]);
			setItems(nextPage.items);
			setNextCursor(nextPage.nextCursor);
			setCategories(nextCategories);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : '账目加载失败');
		} finally {
			setLoading(false);
		}
	}

	async function loadMore() {
		if (!nextCursor || loadingMore) return;
		setLoadingMore(true);
		setLoadMoreError('');
		try {
			const nextPage = await api<EntryPage>(queryString(nextCursor));
			setItems((current) => [...current, ...nextPage.items]);
			setNextCursor(nextPage.nextCursor);
		} catch (caught) {
			setLoadMoreError(caught instanceof Error ? caught.message : '加载更多失败');
		} finally {
			setLoadingMore(false);
		}
	}

	async function reverse(entry: Entry) {
		if (!isReversibleEntry(entry) || reversingId) return;
		if (!window.confirm('确认冲正这笔账目？系统会保留原记录，并新增一笔相反类型的冲正记录。')) return;
		setReversingId(entry.id);
		setReversalError('');
		try {
			await api(`/entries/${encodeURIComponent(entry.id)}`, { method: 'DELETE' });
			await loadEntries();
		} catch (caught) {
			setReversalError(reversalErrorMessage(caught));
		} finally {
			setReversingId(null);
		}
	}

	function resetAndLoad() {
		void loadEntries();
	}

	useEffect(() => { void loadEntries(); }, []);

	if (loading) return <section className="empty-state"><p>正在加载账目…</p></section>;
	if (error) return <section className="empty-state"><p className="error" role="alert">{error}</p><button type="button" onClick={() => void loadEntries()}>重试</button></section>;
	return <section className="entries-layout">
		<div className="entries-toolbar"><div><p className="eyebrow">LEDGER ENTRIES</p><p className="muted">当前显示 {items.length} 笔记录</p></div><button type="button" className="primary-button" onClick={() => navigate('/entries/new')}>新增账目</button></div>
		{reversalError && <p className="error" role="alert">{reversalError}</p>}
		<form className="entries-filters" onSubmit={(event) => { event.preventDefault(); resetAndLoad(); }}>
			<div><label htmlFor="entries-from">开始日期</label><input id="entries-from" type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></div>
			<div><label htmlFor="entries-to">结束日期</label><input id="entries-to" type="date" value={to} onChange={(event) => setTo(event.target.value)} /></div>
			<div><label htmlFor="entries-type">类型</label><select id="entries-type" value={type} onChange={(event) => setType(event.target.value)}><option value="">全部类型</option><option value="income">收入</option><option value="expense">支出</option><option value="due_expense">到期支出</option></select></div>
			<div><label htmlFor="entries-category">粗分类</label><select id="entries-category" value={categoryId} onChange={(event) => { setCategoryId(event.target.value); setSubcategoryId(''); }}><option value="">全部粗分类</option>{categories?.coarseCategories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select></div>
			<div><label htmlFor="entries-subcategory">细分类</label><select id="entries-subcategory" value={subcategoryId} disabled={!categoryId} onChange={(event) => setSubcategoryId(event.target.value)}><option value="">全部细分类</option>{categories?.fineCategories.filter((fine) => !categoryId || String(fine.coarseCategoryId) === categoryId).map((fine) => <option key={fine.id} value={fine.id}>{fine.name}{!fine.isActive ? '（已停用）' : ''}</option>)}</select></div>
			<div><label htmlFor="entries-sort">排序</label><select id="entries-sort" value={sort} onChange={(event) => setSort(event.target.value)}><option value="occurredAt.desc">发生时间：新到旧</option><option value="occurredAt.asc">发生时间：旧到新</option><option value="createdAt.desc">创建时间：新到旧</option><option value="amount.desc">金额：高到低</option><option value="amount.asc">金额：低到高</option></select></div>
			<div className="filter-actions"><button type="submit" className="primary-button">应用筛选</button><button type="button" className="secondary-button" onClick={() => { setFrom(''); setTo(''); setType(''); setCategoryId(''); setSubcategoryId(''); setSort('occurredAt.desc'); window.setTimeout(() => void loadEntries(), 0); }}>重置</button></div>
		</form>
		{items.length ? <div className="entry-list">{items.map((entry) => <article className={`entry-row ${entry.isReversal ? 'reversal' : ''}`} key={entry.id}>
			<a className="entry-main entry-link" href={`/entries/${entry.id}`} onClick={(event) => { event.preventDefault(); navigate(`/entries/${entry.id}`); }}><strong>{entryTypeLabel(entry.type)}{entry.isReversal && ' · 冲正'}</strong>{entry.type !== 'income' && <span className="muted">{displayEntryCategory(entry, categories)}</span>}<span className="muted">{new Date(entry.occurredAt).toLocaleString('zh-CN')}</span>{entry.isReversal && <span className="reversal-label">冲正记录</span>}</a>
			<div className="entry-side"><strong className={entry.type === 'income' ? 'amount-income' : 'amount-expense'}>{entry.type === 'income' ? '+' : '-'}{entry.displayAmount}</strong>{entry.note && <span className="muted">{entry.note}</span>}{entry.reversedAt && <span className="reversal-label">已冲正</span>}{isReversibleEntry(entry) && <button type="button" className="danger-button" onClick={() => void reverse(entry)} disabled={reversingId !== null}>{reversingId === entry.id ? '处理中…' : '冲正这笔账目'}</button>}</div>
		</article>)}</div> : <div className="empty-state"><h2>没有匹配的账目</h2><p className="muted">尝试调整筛选条件，或记录第一笔账目。</p><button type="button" className="primary-button" onClick={() => navigate('/entries/new')}>新增账目</button></div>}
		{loadMoreError && <div className="pagination-feedback"><p className="error" role="alert">{loadMoreError}</p><button type="button" className="secondary-button" onClick={() => void loadMore()}>重试加载</button></div>}
		{nextCursor && !loadMoreError && <button type="button" className="load-more" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? '加载中…' : '加载更多'}</button>}
	</section>;
}

function EntryDetailsPage({ id }: { id: string }) {
	const [entry, setEntry] = useState<Entry | null>(null);
	const [relatedEntry, setRelatedEntry] = useState<Entry | null>(null);
	const [categories, setCategories] = useState<CategoriesResponse | null>(null);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [message, setMessage] = useState('');

	async function load() {
		setLoading(true); setError(''); setRelatedEntry(null);
		try {
			const [detail, categoryData] = await Promise.all([
				api<EntryDetailResponse>(`/entries/${encodeURIComponent(id)}`),
				api<CategoriesResponse>('/categories'),
			]);
			setEntry(detail.entry);
			setRelatedEntry(detail.relatedEntry);
			setCategories(categoryData);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : '详情加载失败');
		} finally { setLoading(false); }
	}

	useEffect(() => { void load(); }, [id]);

	async function reverse() {
		if (!entry || !isReversibleEntry(entry)) return;
		if (!window.confirm('确认冲正这笔账目？系统会保留原记录，并新增一笔相反类型的冲正记录。')) return;
		setBusy(true); setError(''); setMessage('');
		try { await api(`/entries/${encodeURIComponent(entry.id)}`, { method: 'DELETE' }); setMessage('已完成冲正'); await load(); }
		catch (caught) { setError(reversalErrorMessage(caught)); }
		finally { setBusy(false); }
	}

	if (loading) return <section className="empty-state"><p>正在加载账目详情…</p></section>;
	if (error && !entry) return <section className="empty-state"><p className="error" role="alert">{error}</p><button type="button" onClick={() => void load()}>重试</button></section>;
	if (!entry) return <section className="empty-state"><h2>找不到这笔账目</h2><button type="button" onClick={() => navigate('/entries')}>返回账目</button></section>;
	const positive = entry.type === 'income';
	return <section className="entry-detail-layout">
		<div className="detail-toolbar"><button type="button" className="secondary-button" onClick={() => navigate('/entries')}>返回账目</button><span className={`detail-badge ${entry.isReversal ? 'reversal' : ''}`}>{entry.isReversal ? '冲正记录' : entry.reversedAt ? '已冲正原账目' : '原账目'}</span></div>
		{(error || message) && <p className={error ? 'error' : 'success'} role="status">{error || message}</p>}
		<div className="detail-panel"><div className="detail-amount"><span className="muted">{entryTypeLabel(entry.type)}</span><strong className={positive ? 'amount-income' : 'amount-expense'}>{positive ? '+' : '-'}{entry.displayAmount}</strong></div>
			<dl className="detail-grid"><div><dt>发生时间</dt><dd>{new Date(entry.occurredAt).toLocaleString('zh-CN')}</dd></div>{entry.type !== 'income' && <><div><dt>粗分类</dt><dd>{displayEntryCategory(entry, categories)}</dd></div><div><dt>细分类</dt><dd>{entry.subcategoryId ? categories?.fineCategories.find((fine) => fine.id === entry.subcategoryId)?.name || `ID ${entry.subcategoryId}` : '未选择'}</dd></div></>}<div><dt>备注</dt><dd>{entry.note || '无'}</dd></div><div><dt>记录 ID</dt><dd className="detail-id">{entry.id}</dd></div><div><dt>状态</dt><dd>{entry.isReversal ? '冲正记录' : entry.reversedAt ? '已冲正' : '有效'}</dd></div></dl>
			{relatedEntry && <div className="relation-panel"><span className="muted">关联账目</span><a href={`/entries/${relatedEntry.id}`} onClick={(event) => { event.preventDefault(); navigate(`/entries/${relatedEntry.id}`); }}>{relatedEntry.isReversal ? '查看冲正记录' : '查看原账目'} · {relatedEntry.displayAmount}</a></div>}
			{isReversibleEntry(entry) && <button type="button" className="danger-button" onClick={() => void reverse()} disabled={busy}>{busy ? '处理中…' : '冲正这笔账目'}</button>}
		</div>
	</section>;
}

function NewEntryPage() {
	const [categories, setCategories] = useState<CategoriesResponse | null>(null);
	const [drafts, setDrafts] = useState<EntryDraft[]>([createEntryDraft()]);
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState('');
	const [message, setMessage] = useState('');
	const idempotencyRef = useRef<{ payload: string; key: string } | null>(null);

	useEffect(() => {
		api<CategoriesResponse>('/categories').then(setCategories).catch((caught) => setError(caught instanceof Error ? caught.message : '分类加载失败')).finally(() => setLoading(false));
	}, []);

	function updateDraft(id: string, patch: Partial<EntryDraft>) {
		setDrafts((current) => current.map((draft) => draft.id === id ? { ...draft, ...patch } : draft));
	}

	function changeDraftType(id: string, type: 'income' | 'expense') {
		updateDraft(id, type === 'income' ? { type, categoryId: '', subcategoryId: '' } : { type });
	}

	async function submit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError(''); setMessage('');
		for (const [index, draft] of drafts.entries()) {
			const row = index + 1;
			if (draft.type === 'expense' && !draft.categoryId) { setError(drafts.length === 1 ? '普通支出必须选择粗分类' : `第 ${row} 笔普通支出必须选择粗分类`); return; }
			if (!isPositiveAccountingAmount(draft.amount.trim())) { setError(drafts.length === 1 ? '请输入大于 0 的金额' : `第 ${row} 笔请输入大于 0 的金额`); return; }
			if (!draft.occurredAt) { setError(drafts.length === 1 ? '请选择发生时间' : `第 ${row} 笔请选择发生时间`); return; }
		}
		setBusy(true);
		try {
			const payload = drafts.map((draft) => ({
				type: draft.type,
				amount: draft.amount.trim(),
				occurredAt: dateTimeLocalToIso(draft.occurredAt),
				categoryId: draft.type === 'expense' && draft.categoryId ? Number(draft.categoryId) : null,
				subcategoryId: draft.type === 'expense' && draft.subcategoryId ? Number(draft.subcategoryId) : null,
				note: draft.note.trim() || null,
			}));
			const payloadKey = JSON.stringify(payload);
			if (!idempotencyRef.current || idempotencyRef.current.payload !== payloadKey) {
				idempotencyRef.current = { payload: payloadKey, key: createIdempotencyKey() };
			}
			await api<{ entries: Entry[] }>('/entries/batch', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyRef.current.key },
				body: JSON.stringify({ entries: payload }),
			});
			idempotencyRef.current = null;
			setDrafts([createEntryDraft()]);
			setMessage(payload.length === 1 ? '账目已保存，可以继续记下一笔' : `已保存 ${payload.length} 笔账目，可以继续添加`);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : '账目创建失败');
		} finally {
			setBusy(false);
		}
	}

	if (loading) return <section className="empty-state"><p>正在加载分类…</p></section>;
	if (!categories) return <section className="empty-state"><p className="error" role="alert">{error || '分类加载失败'}</p></section>;
	return <section className="new-entry-layout">
		<div className="form-intro"><p className="eyebrow">NEW LEDGER ENTRIES</p><h2>新增记账</h2><p className="muted">收入可以不选分类；普通支出需要选择粗分类，细分类可留空。一次可以提交多笔。</p></div>
		<form className="entry-form" onSubmit={submit}>
			<div className="entry-drafts">{drafts.map((draft, index) => {
				const row = index + 1;
				const availableFineCategories = categories.fineCategories.filter((fine) => fine.isActive && String(fine.coarseCategoryId) === draft.categoryId);
				const label = (name: string) => index === 0 ? name : `${name}${row}`;
				return <fieldset className="entry-draft-row" key={draft.id}>
					<legend>第 {row} 笔</legend>
					<div className="entry-draft-heading"><span>类型</span>{drafts.length > 1 && <button type="button" className="icon-button" aria-label={`删除第 ${row} 笔`} title="删除这一笔" onClick={() => setDrafts((current) => current.filter((item) => item.id !== draft.id))}>×</button>}</div>
					<div className="type-toggle" role="group" aria-label={label('账目类型')}><button type="button" className={draft.type === 'expense' ? 'selected' : ''} onClick={() => changeDraftType(draft.id, 'expense')}>普通支出</button><button type="button" className={draft.type === 'income' ? 'selected' : ''} onClick={() => changeDraftType(draft.id, 'income')}>收入</button></div>
					{draft.type === 'expense' && <div className="field-grid"><div><label htmlFor={`entry-category-${draft.id}`}>粗分类<span aria-hidden="true"> *</span></label><select id={`entry-category-${draft.id}`} aria-label={label('粗分类')} value={draft.categoryId} onChange={(event) => updateDraft(draft.id, { categoryId: event.target.value, subcategoryId: '' })}><option value="">请选择粗分类</option>{categories.coarseCategories.map((coarse) => <option key={coarse.id} value={coarse.id}>{coarse.name}</option>)}</select></div><div><label htmlFor={`entry-subcategory-${draft.id}`}>细分类（可选）</label><select id={`entry-subcategory-${draft.id}`} aria-label={label('细分类（可选）')} value={draft.subcategoryId} disabled={!draft.categoryId || availableFineCategories.length === 0} onChange={(event) => updateDraft(draft.id, { subcategoryId: event.target.value })}><option value="">不选择细分类</option>{availableFineCategories.map((fine) => <option key={fine.id} value={fine.id}>{fine.name}</option>)}</select></div></div>}
					<div className="field-grid"><div><label htmlFor={`entry-amount-${draft.id}`}>金额</label><input id={`entry-amount-${draft.id}`} aria-label={label('金额')} inputMode="decimal" value={draft.amount} onChange={(event) => updateDraft(draft.id, { amount: event.target.value })} placeholder="0.00" required /></div><div><label htmlFor={`entry-occurred-at-${draft.id}`}>发生时间</label><input id={`entry-occurred-at-${draft.id}`} aria-label={label('发生时间')} type="datetime-local" value={draft.occurredAt} onChange={(event) => updateDraft(draft.id, { occurredAt: event.target.value })} required /></div></div>
					<div><label htmlFor={`entry-note-${draft.id}`}>备注（可选）</label><textarea id={`entry-note-${draft.id}`} aria-label={label('备注（可选）')} value={draft.note} onChange={(event) => updateDraft(draft.id, { note: event.target.value })} rows={2} placeholder="写点容易回想的说明" /></div>
				</fieldset>;
			})}</div>
			<button type="button" className="secondary-button add-entry-button" onClick={() => setDrafts((current) => [...current, createEntryDraft()])} disabled={busy || drafts.length >= 50}>＋ 添加一笔</button>
			{(error || message) && <p className={error ? 'error' : 'success'} role={error ? 'alert' : 'status'}>{error || message}</p>}
			<div className="form-actions"><button type="submit" className="primary-button" disabled={busy}>{busy ? '保存中…' : drafts.length === 1 ? '保存账目' : `保存 ${drafts.length} 笔账目`}</button></div>
		</form>
	</section>;
}

function SettingsPage() {
	const [categories, setCategories] = useState<CategoriesResponse | null>(null);
	const [settings, setSettings] = useState<LedgerSettings | null>(null);
	const [paydayDay, setPaydayDay] = useState('20');
	const [newName, setNewName] = useState('');
	const [newParent, setNewParent] = useState('1');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [message, setMessage] = useState('');

	async function reload() {
		const [nextCategories, nextSettings] = await Promise.all([
			api<CategoriesResponse>('/categories'),
			api<LedgerSettings>('/settings/ledger'),
		]);
		setCategories(nextCategories);
		setSettings(nextSettings);
		setPaydayDay(String(nextSettings.paydayDay));
		if (!newParent && nextCategories.coarseCategories[0]) setNewParent(String(nextCategories.coarseCategories[0].id));
	}

	useEffect(() => {
		reload().catch((caught) => setError(caught instanceof Error ? caught.message : '设置加载失败'));
	}, []);

	async function savePayday(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setBusy(true); setError(''); setMessage('');
		try {
			const next = await api<LedgerSettings>('/settings/ledger', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paydayDay: Number(paydayDay) }) });
			setSettings(next); setPaydayDay(String(next.paydayDay)); setMessage('发薪日已保存');
		} catch (caught) { setError(caught instanceof Error ? caught.message : '保存失败'); }
		finally { setBusy(false); }
	}

	async function createFine(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!newName.trim()) return;
		setBusy(true); setError(''); setMessage('');
		try {
			await api<FineCategory>('/categories/fine', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: newName, coarseCategoryId: Number(newParent) }) });
			setNewName(''); setMessage('细类已新增'); await reload();
		} catch (caught) { setError(caught instanceof Error ? caught.message : '新增失败'); }
		finally { setBusy(false); }
	}

	async function updateFine(fine: FineCategory, patch: { name?: string; sortOrder?: number }) {
		setBusy(true); setError(''); setMessage('');
		try { await api<FineCategory>(`/categories/fine/${fine.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }); await reload(); setMessage('细类已更新'); }
		catch (caught) { setError(caught instanceof Error ? caught.message : '更新失败'); }
		finally { setBusy(false); }
	}

	async function disableFine(fine: FineCategory) {
		if (!window.confirm(`停用“${fine.name}”？历史账目仍会保留。`)) return;
		setBusy(true); setError(''); setMessage('');
		try { await api<FineCategory>(`/categories/fine/${fine.id}/disable`, { method: 'POST' }); await reload(); setMessage('细类已停用'); }
		catch (caught) { setError(caught instanceof Error ? caught.message : '停用失败'); }
		finally { setBusy(false); }
	}

	if (!categories || !settings) return <section className="empty-state"><p>正在加载设置…</p></section>;
	return <section className="settings-layout">
		{(error || message) && <p className={error ? 'error' : 'success'} role="status">{error || message}</p>}
		<div className="settings-grid">
			<section className="settings-section">
				<div className="section-heading"><div><p className="eyebrow">PAYDAY ANCHOR</p><h2>工资周期</h2></div><span className="muted">时区：{settings.timezone}</span></div>
				<form className="inline-form" onSubmit={savePayday}>
					<label htmlFor="payday-day">每月发薪日</label>
					<input id="payday-day" type="number" min="1" max="28" value={paydayDay} onChange={(event) => setPaydayDay(event.target.value)} required />
					<button type="submit" disabled={busy}>保存</button>
				</form>
				<p className="muted">可设置每月 1 至 28 日，默认值为 20 日。</p>
			</section>
			<section className="settings-section">
				<div className="section-heading"><div><p className="eyebrow">COARSE CATEGORIES</p><h2>固定粗类</h2></div><span className="muted">只读</span></div>
				<div className="coarse-list">{categories.coarseCategories.map((coarse) => <div className="category-row" key={coarse.id}><span className="category-id">{coarse.id}</span><strong>{coarse.name}</strong></div>)}</div>
			</section>
		</div>
		<section className="settings-section fine-section">
			<div className="section-heading"><div><p className="eyebrow">FINE CATEGORIES</p><h2>细类管理</h2></div><span className="muted">停用后不可用于新账目</span></div>
			<form className="fine-create" onSubmit={createFine}>
				<label htmlFor="fine-name">名称</label><input id="fine-name" value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="例如：房租" required />
				<label htmlFor="fine-parent">所属粗类</label><select id="fine-parent" value={newParent} onChange={(event) => setNewParent(event.target.value)}>{categories.coarseCategories.map((coarse) => <option key={coarse.id} value={coarse.id}>{coarse.name}</option>)}</select>
				<button type="submit" disabled={busy}>新增细类</button>
			</form>
			<div className="fine-list">{categories.coarseCategories.map((coarse) => <div className="fine-group" key={coarse.id}><h3>{coarse.name}</h3>{categories.fineCategories.filter((fine) => fine.coarseCategoryId === coarse.id).map((fine, index, siblings) => <div className={`fine-row ${fine.isActive ? '' : 'inactive'}`} key={fine.id}><span className="fine-name">{fine.name}{!fine.isActive && <em>已停用</em>}</span><span className="fine-actions"><button type="button" title="上移" aria-label={`${fine.name} 上移`} disabled={busy || index === 0} onClick={() => updateFine(fine, { sortOrder: siblings[index - 1].sortOrder - 1 })}>↑</button><button type="button" title="下移" aria-label={`${fine.name} 下移`} disabled={busy || index === siblings.length - 1} onClick={() => updateFine(fine, { sortOrder: siblings[index + 1].sortOrder + 1 })}>↓</button><button type="button" onClick={() => { const name = window.prompt('新的细类名称', fine.name); if (name?.trim()) void updateFine(fine, { name: name.trim() }); }}>改名</button>{fine.isActive && <button type="button" onClick={() => void disableFine(fine)}>停用</button>}</span></div>)}</div>)}</div>
		</section>
	</section>;
}

function AnalyticsPreview() {
	const [settings, setSettings] = useState<LedgerSettings | null>(null);
	const [summary, setSummary] = useState<AnalyticsSummary | null>(null);
	const [fineSummary, setFineSummary] = useState<AnalyticsSummary | null>(null);
	const [netWorth, setNetWorth] = useState<NetWorthSummary | null>(null);
	const [netWorthError, setNetWorthError] = useState('');
	const [range, setRange] = useState<{ start: string; end: string } | null>(null);
	const [level, setLevel] = useState<'coarse' | 'fine'>('coarse');
	const [cycleOffset, setCycleOffset] = useState(0);
	const [rangeMode, setRangeMode] = useState<'cycle' | 'custom'>('cycle');
	const [customStart, setCustomStart] = useState('');
	const [customEnd, setCustomEnd] = useState('');
	const [rangeError, setRangeError] = useState('');
	const [error, setError] = useState('');
	const [activeChartItem, setActiveChartItem] = useState<ChartInteraction | null>(null);
	function setChartInteraction(key: string, source: ChartInteraction['source'], x: number, y: number) {
		setActiveChartItem({ key, source, x, y });
	}
	function setChartInteractionFromElement(event: React.FocusEvent<Element>, key: string, source: ChartInteraction['source']) {
		const rect = event.currentTarget.getBoundingClientRect();
		setChartInteraction(key, source, rect.left + rect.width / 2, rect.top + rect.height / 2);
	}
	useEffect(() => {
		api<LedgerSettings>('/settings/ledger').then((nextSettings) => {
			setSettings(nextSettings);
			setRange(currentWageCycle(nextSettings.paydayDay, nextSettings.timezone));
		}).catch((caught) => setError(caught instanceof Error ? caught.message : '分析加载失败'));
	}, []);
	useEffect(() => {
		setNetWorthError('');
		api<NetWorthSummary>('/analytics/net-worth')
			.then(setNetWorth)
			.catch((caught) => setNetWorthError(caught instanceof Error ? caught.message : '净资产趋势加载失败'));
	}, []);
	useEffect(() => {
		if (!range) return;
		setSummary(null);
		setFineSummary(null);
		setActiveChartItem(null);
		setError('');
		Promise.all([
			api<AnalyticsSummary>(`/analytics/summary?from=${range.start}&to=${range.end}&level=${level}`),
			level === 'coarse' ? api<AnalyticsSummary>(`/analytics/summary?from=${range.start}&to=${range.end}&level=fine`) : Promise.resolve(null),
		])
			.then(([nextSummary, nextFineSummary]) => { setSummary(nextSummary); setFineSummary(nextFineSummary); })
			.catch((caught) => setError(caught instanceof Error ? caught.message : '分析加载失败'));
	}, [range, level]);

	function selectCycle(offset: number) {
		if (!settings) return;
		const current = currentWageCycle(settings.paydayDay, settings.timezone);
		setCycleOffset(offset);
		setRangeMode('cycle');
		setRange(shiftWageCycle(current, offset));
		setRangeError('');
	}

	function applyCustomRange(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!customStart || !customEnd) {
			setRangeError('请选择开始和结束日期');
			return;
		}
		if (customStart > customEnd) {
			setRangeError('开始日期不能晚于结束日期');
			return;
		}
		setRangeError('');
		setCycleOffset(0);
		setRangeMode('custom');
		setRange({ start: customStart, end: nextCalendarDate(customEnd) });
	}
	const fineDetailsByParent = useMemo(() => {
		const result = new Map<number, AnalyticsItem[]>();
		for (const item of fineSummary?.items ?? []) {
			if (item.parentId === undefined || Number(item.amount) <= 0) continue;
			const current = result.get(item.parentId) ?? [];
			current.push(item);
			result.set(item.parentId, current);
		}
		return result;
	}, [fineSummary]);

	if (error) return <section className="empty-state"><p className="error" role="alert">{error}</p><button type="button" onClick={() => window.location.reload()}>重试</button></section>;
	if (!settings || !range || !summary) return <section className="empty-state"><p>正在加载分析…</p></section>;
	const maxAmount = Math.max(...summary.items.map((item) => Number(item.amount)), 1);
	const displayedEnd = shiftCalendarDate(range.end, -1);
	const chartName = level === 'coarse' ? '粗分类支出' : '细分类支出';
	const pieItems = summary.items.filter((item) => Number(item.amount) > 0);
	const pieTotal = pieItems.reduce((sum, item) => sum + Number(item.amount), 0);
	const detailsFor = (item: AnalyticsItem) => item.id === null ? [] : fineDetailsByParent.get(item.id) ?? [];
	const netWorthChange = Number(netWorth?.change ?? 0);
	const netWorthChangeAmount = formatLedgerAmount((netWorth?.change ?? '0').replace(/^-/, ''));
	const netWorthChangeLabel = netWorthChange === 0 || netWorthChangeAmount === '0.000'
		? '持平'
		: `${netWorthChange > 0 ? '↑' : '↓'} ${netWorthChangeAmount}`;
	const netWorthChangeClass = netWorthChangeLabel === '持平' ? 'muted' : netWorthChange > 0 ? 'amount-income' : 'amount-expense';
	let pieCursor = 0;
	return <section className="overview">
		<div className="analysis-range"><div><p className="eyebrow">{rangeMode === 'custom' ? 'CUSTOM DATE RANGE' : cycleOffset === 0 ? 'CURRENT WAGE CYCLE' : cycleOffset < 0 ? 'PREVIOUS WAGE CYCLE' : 'NEXT WAGE CYCLE'}</p><h2>{range.start} 至 {displayedEnd}</h2></div><span className="muted">时区：{settings.timezone}</span></div>
		<div className="analysis-controls">
			<div className="cycle-controls" aria-label="工资周期导航"><button type="button" className="secondary-button" onClick={() => selectCycle(cycleOffset - 1)}>上一周期</button><button type="button" className="secondary-button" onClick={() => selectCycle(0)}>当前周期</button><button type="button" className="secondary-button" onClick={() => selectCycle(cycleOffset + 1)}>下一周期</button></div>
			<div className="level-toggle" role="group" aria-label="图表层级"><button type="button" className={level === 'coarse' ? 'selected' : ''} aria-pressed={level === 'coarse'} onClick={() => setLevel('coarse')}>粗类</button><button type="button" className={level === 'fine' ? 'selected' : ''} aria-pressed={level === 'fine'} onClick={() => setLevel('fine')}>细类</button></div>
		</div>
		<form className="analysis-custom-range" onSubmit={applyCustomRange}><div><label htmlFor="analytics-from">开始日期</label><input id="analytics-from" type="date" value={customStart} onChange={(event) => setCustomStart(event.target.value)} /></div><div><label htmlFor="analytics-to">结束日期</label><input id="analytics-to" type="date" value={customEnd} onChange={(event) => setCustomEnd(event.target.value)} /></div><button type="submit" className="secondary-button">应用范围</button></form>
		{rangeError && <p className="error" role="alert">{rangeError}</p>}
		<div className="summary-grid"><article><span>周期收入</span><strong className="amount-income">+{summary.periodIncome}</strong></article><article><span>普通支出</span><strong className="amount-expense">-{summary.periodExpense}</strong></article><article><span>周期净额</span><strong className={summary.periodNet.startsWith('-') ? 'amount-expense' : 'amount-income'}>{summary.periodNet}</strong></article><article><span>当前余额</span><strong>{summary.currentBalance}</strong></article></div>
		<div className="net-worth-panel">
			<div className="section-heading"><div><p className="eyebrow">NET WORTH</p><h2>净资产</h2></div><span className="muted">{netWorth ? `最近 5 个周期 · 截至 ${netWorth.to}` : '最近 5 个工资周期'}</span></div>
			{netWorthError ? <p className="error" role="alert">{netWorthError}</p> : !netWorth ? <p className="muted">正在加载净资产趋势…</p> : <>
				<div className="net-worth-head">
					<strong className="net-worth-value">{formatLedgerAmount(netWorth.currentBalance)}</strong>
					<div className="net-worth-delta">
						<span className={netWorthChangeClass}>{netWorthChangeLabel}</span>
						{netWorth.changePercent !== null && <span className="muted">({netWorth.changePercent}%)</span>}
						<span className="muted">较上周期</span>
					</div>
				</div>
				<NetWorthChart summary={netWorth} />
			</>}
		</div>
		<div className="chart-panel"><div className="section-heading"><div><p className="eyebrow">SPENDING MAP</p><h2>{chartName}</h2></div><span className="muted">金额 / 笔数</span></div><div className="chart-visuals"><div className="bar-chart-wrap"><div className={`bar-chart ${level === 'fine' ? 'fine-chart' : ''}`} role="img" aria-label={`${chartName}柱状图`}>{summary.items.map((item) => {
			const itemKey = analyticsItemKey(item);
			return <div className="bar-item chart-point" key={itemKey} role="button" tabIndex={0} aria-label={`${item.name}：${item.displayAmount}，${item.count} 笔`} onMouseEnter={(event) => setChartInteraction(itemKey, 'bar', event.clientX, event.clientY)} onMouseMove={(event) => setChartInteraction(itemKey, 'bar', event.clientX, event.clientY)} onMouseLeave={() => setActiveChartItem(null)} onFocus={(event) => setChartInteractionFromElement(event, itemKey, 'bar')} onBlur={() => setActiveChartItem(null)}><div className="bar-track"><div className="bar-fill" style={{ height: `${Math.max(0, Number(item.amount) / maxAmount * 100)}%` }} /></div><strong>{item.name}</strong>{level === 'fine' && item.parentName && <span className="muted">{item.parentName}</span>}<span className="muted">{item.displayAmount} · {item.count} 笔</span>{activeChartItem?.source === 'bar' && activeChartItem.key === itemKey && <ChartTooltip item={item} details={detailsFor(item)} level={level} position={activeChartItem} />}</div>;
		})}</div></div><div className="pie-chart-wrap"><div className="pie-chart" role="img" aria-label={`${chartName}饼图`}><svg className="pie-chart-svg" viewBox="0 0 100 100" role="group" aria-label={`${chartName}饼图`}>{pieItems.map((item, index) => {
			const itemKey = analyticsItemKey(item);
			const percentage = pieTotal ? Number(item.amount) / pieTotal * 100 : 0;
			const offset = pieCursor;
			pieCursor += percentage;
			const interactionProps = { key: itemKey, className: 'pie-segment', fill: pieChartColors[index % pieChartColors.length], role: 'button' as const, tabIndex: 0, 'aria-label': `${item.name}：${item.displayAmount}，${item.count} 笔`, onMouseEnter: (event: React.MouseEvent<SVGElement>) => setChartInteraction(itemKey, 'pie', event.clientX, event.clientY), onMouseMove: (event: React.MouseEvent<SVGElement>) => setChartInteraction(itemKey, 'pie', event.clientX, event.clientY), onMouseLeave: () => setActiveChartItem(null), onFocus: (event: React.FocusEvent<Element>) => setChartInteractionFromElement(event, itemKey, 'pie'), onBlur: () => setActiveChartItem(null) };
			return percentage >= 99.999 ? <circle {...interactionProps} cx="50" cy="50" r="31.831" /> : <path {...interactionProps} d={pieSlicePath(offset, offset + percentage)} />;
		})}</svg>{activeChartItem?.source === 'pie' && (() => { const item = pieItems.find((candidate) => analyticsItemKey(candidate) === activeChartItem.key); return item ? <ChartTooltip item={item} details={detailsFor(item)} level={level} position={activeChartItem} /> : null; })()}</div>{pieItems.length ? <div className="pie-legend">{pieItems.map((item, index) => { const itemKey = analyticsItemKey(item); return <div className="pie-legend-item chart-point" key={itemKey} role="button" tabIndex={0} onMouseEnter={(event) => setChartInteraction(itemKey, 'pie', event.clientX, event.clientY)} onMouseMove={(event) => setChartInteraction(itemKey, 'pie', event.clientX, event.clientY)} onMouseLeave={() => setActiveChartItem(null)} onFocus={(event) => setChartInteractionFromElement(event, itemKey, 'pie')} onBlur={() => setActiveChartItem(null)}><span className="pie-legend-swatch" style={{ background: pieChartColors[index % pieChartColors.length] }} /><span>{item.name}</span><span className="muted">{item.displayAmount} · {pieTotal ? `${(Number(item.amount) / pieTotal * 100).toFixed(1)}%` : '0%'}</span></div>; })}</div> : <p className="muted pie-empty">当前周期暂无支出</p>}</div></div></div>
	</section>;
}

function Root() {
	const [session, setSession] = useState<Session | null>(null);
	const [path, setPath] = useState(window.location.pathname);
	useEffect(() => {
		const onPop = () => setPath(window.location.pathname);
		const onExpired = () => { setSession({ authenticated: false }); navigate('/login'); };
		window.addEventListener('popstate', onPop);
		window.addEventListener('session-expired', onExpired);
		api<Session>('/auth/session').then(setSession).catch(() => setSession({ authenticated: false }));
		return () => { window.removeEventListener('popstate', onPop); window.removeEventListener('session-expired', onExpired); };
	}, []);
	useEffect(() => {
		if (session && !session.authenticated && path !== '/login') navigate('/login');
	}, [session, path]);
	if (!session) return <div className="loading">正在检查会话…</div>;
	if (!session.authenticated) return <LoginPage onLogin={(next) => { setSession(next); navigate('/analytics'); }} />;
	if (path === '/login') navigate('/analytics');
	return <AppShell session={session} onLogout={async () => { await api('/auth/logout', { method: 'POST' }); setSession({ authenticated: false }); navigate('/login'); }} />;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Root /></StrictMode>);
