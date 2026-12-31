// «Outliners» indicators (Outliners mode only). Their code is private and runs on Outliners'
// servers: this app never receives it. A chart indicator here is just a reference
// (`outliners:<id>`) and the remote engine below asks the server for the computed model
// (series of numbers, backgrounds and, for the backtest, trades) to draw it.
//
// They are not library scripts: different id prefix (`ol-`), their own persistence, and no
// editor, «ver código», duplicate, export or AI prompt — those features only see `oc-` scripts.
import type {
    EngineCapabilities,
    EngineContextSnapshot,
    ExecutionHandlers,
    ExecutionRequest,
    ExecutionSession,
    IndicatorModel,
    InputSchema,
    InputValue,
    PreparedScript,
    ScriptingEngine,
    WidgetContext,
} from '@luxalgo/vela/plugin';
import type { Vela } from '@luxalgo/vela';
import { registerStatePersistence } from '@luxalgo/vela/plugin';
import { workspace } from '../app/app';
import { api, ApiError } from '../cloud/api';
import { CLOUD } from '../cloud/config';

export const OUTLINERS_LANGUAGE = 'outliners';
const ID_PREFIX = 'ol-';
const SOURCE_PREFIX = 'outliners:';

export interface OutlinersIndicator {
    id: string;
    name: string;
    title: string;
    overlay: boolean;
    description: string;
    inputs: InputSchema[];
    locked: boolean;
    unlockLabel: string;
}

const sourceOf = (id: string): string => SOURCE_PREFIX + id;
const idOfSource = (source: string): string | null => (source.startsWith(SOURCE_PREFIX) ? source.slice(SOURCE_PREFIX.length) : null);
export const isOutlinersHandle = (h: { language?: string; id: string }): boolean => h.language === OUTLINERS_LANGUAGE || h.id.startsWith(ID_PREFIX);

let catalog: Promise<OutlinersIndicator[]> | null = null;
/** Names, descriptions, inputs and lock state, from Outliners (cached for the session). */
export function outlinersCatalog(refresh = false): Promise<OutlinersIndicator[]> {
    if (!CLOUD) return Promise.resolve([]);
    if (refresh) catalog = null;
    catalog ??= api<{ indicators: OutlinersIndicator[] }>(`/indicators/catalog?lang=${document.documentElement.lang === 'en' ? 'en' : 'es'}`)
        .then((r) => r.indicators)
        .catch((e: unknown) => {
            catalog = null;
            throw e;
        });
    return catalog;
}

/** Coins the server has validated data for, from a chart symbol (BINANCE:BTCUSDT, COINBASE:ETH-USD…). */
export function coinOf(symbol: string): string | null {
    let t = symbol.toUpperCase().trim();
    t = t.slice(t.lastIndexOf(':') + 1).replace(/\.P$/, '');
    const dash = t.indexOf('-');
    if (dash > 0) t = t.slice(0, dash);
    t = t.replace(/(USDT|USDC|USD|PERP)$/, '');
    return ['BTC', 'ETH', 'SOL', 'BNB'].includes(t) ? t : null;
}
const isDaily = (tf: string): boolean => /^1?D$/i.test(tf);

/** The server computes with its own instance id; the chart expects ids under this instance. */
function rebind<T>(value: T, from: string, to: string): T {
    if (typeof value === 'string') return (value.startsWith(from) ? to + value.slice(from.length) : value) as T;
    if (Array.isArray(value)) return value.map((v) => rebind(v, from, to)) as T;
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = k === 'points' || k === 'markers' ? v : rebind(v, from, to);
        return out as T;
    }
    return value;
}

type Context = Pick<EngineContextSnapshot, 'strategy' | 'trades'> | null;
interface Token {
    id: string;
    instanceId: string;
    title: string;
    overlay: boolean;
}

class OutlinersEngine implements ScriptingEngine {
    readonly language = OUTLINERS_LANGUAGE;
    readonly capabilities: EngineCapabilities = { streaming: false, visibleRange: false, inputs: true, props: false };

    async prepare(source: string, instanceId: string): Promise<PreparedScript> {
        const id = idOfSource(source);
        const entry = id ? (await outlinersCatalog()).find((e) => e.id === id) : undefined;
        if (!entry) throw new Error('Indicador Outliners desconocido.');
        const token: Token = { id: entry.id, instanceId, title: entry.title, overlay: entry.overlay };
        return { language: OUTLINERS_LANGUAGE, inputs: entry.inputs, meta: { title: entry.title, overlay: entry.overlay }, reactsToViewport: false, token };
    }

    execute(req: ExecutionRequest, handlers: ExecutionHandlers): ExecutionSession {
        const token = req.prepared.token as Token;
        let inputs: Record<string, InputValue> = req.inputs ?? {};
        let stopped = false;
        let seq = 0;
        let context: Context = null;
        let from: number | null = null;
        const bars = () => req.getBars?.() ?? req.bars;

        const run = async (): Promise<void> => {
            const mine = ++seq;
            if (!isDaily(req.market.timeframe)) {
                handlers.onError?.(new Error('Los indicadores Outliners se calculan al cierre diario: cambia el gráfico a 1D.'));
                return;
            }
            from = bars()[0]?.time ?? null;
            try {
                const res = await api<{ model: IndicatorModel; context: Context }>('/indicators/run', {
                    method: 'POST',
                    body: JSON.stringify({ id: token.id, symbol: req.market.symbol, timeframe: req.market.timeframe, inputs, from }),
                });
                if (stopped || mine !== seq) return;
                context = res.context;
                handlers.onModel(rebind(res.model, `ol-${token.id}`, token.instanceId));
                handlers.onDone?.();
            } catch (e) {
                if (stopped || mine !== seq) return;
                handlers.onError?.(e instanceof ApiError || e instanceof Error ? e : new Error(String(e)));
            }
        };
        void run();

        return {
            getContext: async () =>
                context
                    ? {
                          language: OUTLINERS_LANGUAGE,
                          phase: 'idle',
                          barIndex: Math.max(0, bars().length - 1),
                          meta: { title: token.title, overlay: token.overlay },
                          plots: {},
                          variables: {},
                          ...(context.strategy ? { strategy: context.strategy } : {}),
                          ...(context.trades ? { trades: context.trades } : {}),
                          warnings: [],
                      }
                    : null,
            stop: () => {
                stopped = true;
            },
            update: (next) => {
                inputs = next;
                void run();
            },
            setVisibleRange: () => undefined,
            // More history loaded on the left: ask again so the indicator covers it too.
            notifyBars: () => {
                const first = bars()[0]?.time;
                if (first != null && from != null && first < from) void run();
            },
        };
    }
}

export const createOutlinersEngine = (): ScriptingEngine => new OutlinersEngine();

let n = 0;
const newId = (): string => `${ID_PREFIX}${Date.now().toString(36)}${(n++).toString(36)}`;

/** Puts an Outliners indicator on the chart (switching to the daily timeframe if needed). */
export async function addOutliners(chart: Vela, id: string, opts: { inputs?: Record<string, InputValue>; instanceId?: string; quiet?: boolean } = {}): Promise<boolean> {
    const toast = (m: string, kind: 'info' | 'error' | 'success') => workspace()?.toast(m, kind, 8000);
    let entry: OutlinersIndicator | undefined;
    try {
        entry = (await outlinersCatalog()).find((e) => e.id === id);
    } catch {
        toast('No se pudo cargar la lista de indicadores Outliners.', 'error');
        return false;
    }
    if (!entry) return false;
    if (entry.locked) {
        if (!opts.quiet) toast(`«${entry.name}» se desbloquea con ${entry.unlockLabel} de volumen operado en Markets con el código de Outliners.`, 'info');
        return false;
    }
    if (!coinOf(chart.market.symbol ?? '')) {
        if (!opts.quiet) toast(`«${entry.name}» está disponible en BTC, ETH, SOL y BNB.`, 'info');
        return false;
    }
    if (!isDaily(chart.market.timeframe ?? '')) await chart.setMarket({ timeframe: 'D' });
    const res = await chart.runIndicator(sourceOf(id), { id: opts.instanceId ?? newId(), language: OUTLINERS_LANGUAGE, inputs: opts.inputs, title: entry.title, overlay: entry.overlay });
    if (!res.ok) {
        if (!opts.quiet) toast(`«${entry.name}»: ${res.error?.message ?? 'no se pudo calcular.'}`, 'error');
        return false;
    }
    if (!opts.quiet) toast(`Agregado: ${entry.name}`, 'success');
    return true;
}

interface Stored {
    id: string;
    ref: string;
    inputs: Record<string, InputValue>;
    visible: boolean;
}

export function registerOutlinersPersistence(): void {
    if (!CLOUD) return;
    registerStatePersistence({
        key: 'oc.outliners',
        scope: 'cell',
        serialize: (ctx) =>
            ctx.chart
                .indicators()
                .filter((h) => isOutlinersHandle(h) && typeof h.source === 'string')
                .map<Stored>((h) => ({ id: h.id, ref: idOfSource(h.source!) ?? '', inputs: h.inputValues(), visible: h.visible })),
        restore: (payload, ctx) => {
            if (!Array.isArray(payload)) return;
            void (async () => {
                const live = new Set(ctx.chart.indicators().map((h) => h.id));
                for (const raw of payload as Partial<Stored>[]) {
                    if (!raw || typeof raw.id !== 'string' || typeof raw.ref !== 'string' || live.has(raw.id)) continue;
                    const ok = await addOutliners(ctx.chart, raw.ref, { instanceId: raw.id, inputs: raw.inputs ?? undefined, quiet: true });
                    if (ok && raw.visible === false) ctx.chart.indicators().find((h) => h.id === raw.id)?.setVisible(false);
                }
            })();
        },
    });
}

/** `?symbol=BINANCE:BTCUSDT&interval=D&indicator=outliners-strategy-full` (links from «Indicadores»). */
export async function applyDeepLink(ctx: Pick<WidgetContext, 'chart'> | { chart: Vela }): Promise<void> {
    const q = new URLSearchParams(location.search);
    const symbol = q.get('symbol');
    const interval = q.get('interval');
    const indicator = q.get('indicator');
    if (!symbol && !interval && !indicator) return;
    if (symbol || interval) await ctx.chart.setMarket({ ...(symbol ? { symbol } : {}), ...(interval ? { timeframe: interval } : {}) });
    if (indicator && CLOUD) {
        const already = ctx.chart.indicators().some((h) => isOutlinersHandle(h) && h.source === sourceOf(indicator));
        if (!already) await addOutliners(ctx.chart, indicator);
    }
    history.replaceState(null, '', location.pathname + location.hash);
}
