'use strict';
/**
 * RustAI — plays through the normal web UI, backed by the Rust engine over one
 * of two transports:
 *
 *   'worker' (default) — the engine's WebAssembly build inside a dedicated Web
 *   Worker (rust-worker.js). Fully client-side, so it works on the static
 *   GitHub Pages deployment. Roughly 1.5-3x slower than native for the same
 *   wall clock, which is priced into the site's tier time budgets.
 *
 *   'fetch' — the native engine on a localhost helper (engine/server/serve.py
 *   answering /api/move). Dev playtests only; reached via ?ai=rust_native.
 *
 * Both transports return the SAME response shape, so everything below the
 * transport seam — the replay-verification gate, lastMeta, history threading —
 * is one code path.
 *
 * The engine chooses from its OWN full enumeration — every push destination, dash
 * sacrifice subset, dash target and spell-resolution variant — and returns a JS
 * action list plus the position that list must produce. The browser asserts the
 * replay landed there and refuses the move otherwise.
 *
 * Why the assertion matters: `turns[].actions` feeds game review,
 * `reconstructGameLog`, SGN export and `ai/import_human_games.py`, so a silent
 * divergence between the engine's idea of the position and the board's would
 * corrupt recorded history and training data. Better to stop with a clear error.
 *
 * An earlier version had the browser propose candidates and the engine pick an
 * index. That was safe but capped the engine at the browser's `ENUM_CAPS`, which
 * offers on the order of 4,000x fewer turns per position.
 *
 * The 39 core spells plus Tectonic and Providence are supported: the engine
 * does not implement the fan-made Panda pack or the Experimental playtest pack
 * and rejects positions containing them rather than mis-resolving.
 */

// Bumped on every committed engine rebuild (see engine/build-wasm.sh). Threaded
// as ?v= onto the worker, glue and .wasm URLs so the service worker's cached
// copies can never be stale — an old set is simply never requested again.
const RUST_ENGINE_VERSION = 35;

/**
 * Singleton owner of the wasm worker. Modeled on caveman-ai.js's
 * AiSearchWorker: id-keyed promise map; on worker error every pending search
 * rejects and the worker is torn down, to be rebuilt on the next call so one
 * crash doesn't strand the rest of the game.
 */
class RustEngineWorker {
	/** @param {number} [maxThreads] - cap on this worker's thread pool */
	constructor(maxThreads) {
		this._maxThreads = maxThreads || Infinity;
		this._worker = null;
		this._pending = new Map();   // id -> {resolve, reject, onProgress}
		this._nextId = 1;
		this._readyPromise = null;
	}

	_ensureWorker() {
		if (this._worker) return this._worker;
		if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
			throw new Error('This browser cannot run the Rust engine ' +
				'(missing Worker or WebAssembly support).');
		}
		const base = (typeof window !== 'undefined' && window.RUST_WORKER_URL)
			|| 'static/scripts/engine/rust-worker.js';
		this._worker = new Worker(base + '?v=' + RUST_ENGINE_VERSION);
		this._worker.onmessage = (e) => this._onMessage(e.data || {});
		this._worker.onerror = (e) => this._onWorkerError(e);
		// First message, before any new_game / ponder / search that would load
		// the engine: how many threads its pool may start.
		this._worker.postMessage({ type: 'configure', threads: Math.min(rustThreadCount(), this._maxThreads) });
		return this._worker;
	}

	_onMessage(msg) {
		if (msg.type === 'ponder_progress') {
			if (this.onPonderProgress) this.onPonderProgress(msg);
			return;                                    // fire-and-forget, no id
		}
		const p = this._pending.get(msg.id);
		if (!p) return;
		if (msg.type === 'progress') {
			if (p.onProgress) p.onProgress(msg);
			return;                                    // search still running
		}
		this._pending.delete(msg.id);
		if (msg.type === 'error') p.reject(new Error(msg.message));
		else if (msg.type === 'ready') p.resolve(msg.info);
		else p.resolve(msg.res);
	}

	_onWorkerError(e) {
		const err = new Error('Rust engine worker crashed: ' +
			((e && e.message) || 'unknown') +
			'. If this is the first run, the engine download may have failed — ' +
			'reload while online.');
		for (const p of this._pending.values()) p.reject(err);
		this._pending.clear();
		if (this._worker) { this._worker.terminate(); this._worker = null; }
		this._readyPromise = null;                    // rebuild + re-init next call
	}

	/** Fetch+compile the wasm once, off the critical path. Memoized. The
	 *  worker starts its thread pool here (`rustThreadCount()`: more than one
	 *  only on a cross-origin-isolated page); searches then pick their own
	 *  count up to that. */
	init() {
		if (!this._readyPromise) {
			this._readyPromise = new Promise((resolve, reject) => {
				const id = this._nextId++;
				this._pending.set(id, { resolve, reject });
				this._ensureWorker().postMessage({ type: 'init', id });
			});
		}
		return this._readyPromise;
	}

	async search(req, onProgress) {
		await this.init();
		return new Promise((resolve, reject) => {
			const id = this._nextId++;
			this._pending.set(id, { resolve, reject, onProgress });
			this._worker.postMessage(Object.assign({ type: 'search', id }, req));
		});
	}

	/** Puzzles: judge the position after the mover's turn (opponent to move) and
	 *  get the opponent's reply. See wasm.rs judge_move for the result shape. */
	async judge(req) {
		await this.init();
		return new Promise((resolve, reject) => {
			const id = this._nextId++;
			this._pending.set(id, { resolve, reject });
			this._worker.postMessage(Object.assign({ type: 'judge', id }, req));
		});
	}

	/** Abandon every pending call (the analysis board, when its position
	 *  changes). A wasm search is one synchronous call and cannot be stopped,
	 *  so the worker is terminated; the next call rebuilds it, with a fresh
	 *  table. Pending promises reject with an error named 'cancelled'. */
	cancel() {
		if (!this._worker) return;
		const err = new Error('cancelled');
		err.name = 'cancelled';
		for (const p of this._pending.values()) p.reject(err);
		this._pending.clear();
		this._worker.terminate();
		this._worker = null;
		this._readyPromise = null;
	}

	/** Fire-and-forget control message (new_game / ponder / ponder_stop). The
	 *  worker handles messages in order, so this never races a search. */
	post(msg) {
		try { this._ensureWorker().postMessage(msg); }
		catch (e) { /* surfaced on the next search */ }
	}
}

// Worker 0 is the one engine every tier uses. Step 6 option A (a PROTOTYPE, off
// by default) adds more: `rustWorkerCount` > 1 splits each move's root across
// that many workers, each with its own Engine and table (no shared memory, so
// it works on GitHub Pages as-is).
const _rustEnginePool = [];
function getRustEnginePool(n) {
	while (_rustEnginePool.length < n) _rustEnginePool.push(new RustEngineWorker());
	return _rustEnginePool.slice(0, Math.max(1, n));
}
function getRustEngineWorker() { return getRustEnginePool(1)[0]; }

/**
 * The device setting's worker count ('auto'): up to 4, leaving a core for the
 * page. Measured 2026-10 (engine/reports/2026-10-r2-multicore.md).
 */
function recommendedRustWorkers(hardwareConcurrency) {
	const hc = Math.floor(Number(hardwareConcurrency) || 0);
	return Math.max(1, Math.min(4, hc - 1));
}

/** The account page's device setting (localStorage 'sigil.rustWorkers'):
 *  'auto' or unset (one worker). Never throws (private mode, blocked storage). */
/**
 * Search threads for the threaded engine (2026-10-12, engine/build-wasm-mt.sh):
 * the native parallel root, +58 Elo at 10 s and +50 at 60 s natively with 4
 * threads. It needs SharedArrayBuffer, i.e. a cross-origin-isolated page (the
 * service worker isolates game.html); everywhere else 1. The account setting
 * localStorage 'sigil.rustThreads' = '1' turns it off, a number caps it;
 * default min(4, hardwareConcurrency - 1), leaving a core for the page.
 */
function rustThreadCount() {
	const g = (typeof self !== 'undefined') ? self : {};
	if (!g.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') return 1;
	let setting;
	try { setting = (typeof localStorage !== 'undefined' && localStorage.getItem('sigil.rustThreads')) || 'auto'; }
	catch (e) { setting = 'auto'; }
	const hc = Math.floor(Number((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 0));
	const auto = Math.max(1, Math.min(4, hc - 1));
	if (setting === 'auto') return auto;
	return Math.max(1, Math.min(auto, Math.floor(Number(setting) || 1)));
}

function rustWorkersSetting() {
	try { return (typeof localStorage !== 'undefined' && localStorage.getItem('sigil.rustWorkers')) || undefined; }
	catch (e) { return undefined; }
}

/**
 * How many root-split workers to use: `requested` (RustAI's `workers` option,
 * else `window.SIGIL_RUST_WORKERS`), capped at hardwareConcurrency - 1 so the
 * page keeps a core; 1 (the shipped single worker) when unset or unknown.
 */
function rustWorkerCount(requested, hardwareConcurrency) {
	if (requested === 'auto') return recommendedRustWorkers(hardwareConcurrency);
	const want = Math.floor(Number(requested) || 1);
	const hc = Math.floor(Number(hardwareConcurrency) || 0);
	const cap = Math.max(1, hc - 1);
	return Math.max(1, Math.min(want, cap));
}

/**
 * Combine the per-part results of a root-split search into one /api/move
 * result: the best root score among the parts that completed a depth (scores
 * of different parts are from the same root and mover, so comparable; a part
 * one iteration shallower is the price of the prototype), ties to the deeper
 * part. `nodes` becomes the total; `split` records the per-part view.
 */
function pickSplitResult(results, perDepth) {
	const ok = results.filter((r) => r && r.ok && Array.isArray(r.actions) && r.actions.length);
	if (!ok.length) return results.find((r) => r) || { ok: false, error: 'no part returned a move' };
	const done = ok.filter((r) => (r.depth || 0) > 0);
	const pool = done.length ? done : ok;
	// Scores of different depths are not comparable (2026-10 round 2: comparing
	// final scores lost -27 Elo at 2 parts and -90 at 4). With the per-part
	// progress history (`perDepth[i]` = [[depth, uiScore], ...]) the parts are
	// compared at the deepest depth every one of them completed.
	const hist = (r) => (perDepth && perDepth[results.indexOf(r)]) || null;
	const useCommon = !!perDepth && pool.every((r) => hist(r) && hist(r).length);
	const common = useCommon ? Math.min(...pool.map((r) => Math.max(...hist(r).map((x) => x[0])))) : 0;
	const key = (r) => {
		if (!useCommon) return r.score;
		const at = hist(r).filter((x) => x[0] === common);
		return at.length ? at[at.length - 1][1] : r.score_ui;
	};
	let best = pool[0];
	for (const r of pool) {
		const kr = key(r), kb = key(best);
		if (kr > kb || (kr === kb && (r.depth || 0) > (best.depth || 0))) best = r;
	}
	const out = Object.assign({}, best);
	out.nodes = out.all_nodes = ok.reduce((s, r) => s + (r.all_nodes || r.nodes || 0), 0);
	out.split = { parts: results.length, chosen: results.indexOf(best),
		depths: results.map((r) => (r && r.depth) || 0),
		scores: results.map((r) => (r && r.ok) ? r.score : null),
		common_depth: useCommon ? common : null };
	return out;
}

class RustAI {
	constructor(options) {
		options = options || {};
		this.transport = options.transport || 'worker';
		this.endpoint = options.endpoint || '/api/move';
		this.timeMs = (options.timeLimit !== undefined ? options.timeLimit : 60) * 1000;
		// Game clock (v15): `{ baseMs, incMs }` gives the AI a whole-game clock
		// instead of a fixed per-move budget. Each move gets
		// RustAI.moveBudgetMs(remaining, inc, movesPlayed) -- the engine's
		// `search::move_budget_ms`, mirrored here so the browser needs no
		// round trip -- and the exact-clock search spends exactly that. The
		// clock is charged with the WALL time of the move (search plus
		// messaging) and credited the increment afterwards; it never goes
		// below zero and never stops the AI (Sigil has no time forfeit).
		this.clock = options.clock ? { baseMs: options.clock.baseMs | 0, incMs: options.clock.incMs | 0 } : null;
		this.clockMs = this.clock ? this.clock.baseMs : null;
		this.movesPlayed = 0;
		this.lastBudgetMs = null;
		// When the game controller owns the clock (GameClock), it hands the
		// AI a `clockSource()` returning its remaining ms; the AI then only
		// allocates and never charges itself.
		this.clockSource = options.clockSource || null;
		// Engine config, mirroring serve.py's shipped defaults. Deviating from
		// these is a measured strength loss (see py.rs's warnings on eval).
		this.ttBits = options.ttBits || 20;
		this.widthScale = options.widthScale || 4;
		this.evalName = options.evalName || 'nnue_mt256';  // eval.rs SHIPPED_EVAL
		this.adaptive = options.adaptive || [0.10, 2, 6];
		// Search threads for this AI's moves (capped by the worker's pool; 1 on
		// a page that is not cross-origin isolated). The quick tiers stay at 1.
		this.threads = Math.max(1, Math.floor(Number(options.threads) || 1));
		// Pondering: while the human thinks, the worker searches the position
		// they are looking at and primes the persistent table (TT priming, as
		// caveman-ai.js does). Set by game-board-local.js from the account
		// setting; `ponderPolicy` 'default-on' means ponder unless the user has
		// explicitly turned it off (anonymous players have no profile).
		this.pondering = false;
		this.ponderPolicy = options.ponderPolicy || 'setting';
		this.ponderSliceMs = options.ponderSliceMs || 250;
		this.ponderMaxDepth = options.ponderMaxDepth || 12;
		this.lastMeta = null;
		this._historySfns = [];
		// Step 6 option A root split (prototype): 1 = the shipped single worker.
		const hc = (typeof navigator !== 'undefined') ? navigator.hardwareConcurrency : 0;
		const req = (options.workers !== undefined) ? options.workers
			: ((typeof window !== 'undefined' && window.SIGIL_RUST_WORKERS) || rustWorkersSetting() || 1);
		this.workers = (this.transport === 'worker' && !options.ownWorker) ? rustWorkerCount(req, hc) : 1;
		// The root-split prototype (several workers) and the threaded engine
		// would oversubscribe the cores together: split workers run one thread.
		if (this.workers > 1) this.threads = 1;
		// Engine vs engine: each side searches in a worker of its own. In the
		// shared one, the weaker tier would read the stronger tier's table.
		this._ownWorker = (options.ownWorker && this.transport === 'worker')
			? new RustEngineWorker(this.threads) : null;
		// One RustAI per game: reset the workers' persistent tables so a previous
		// game's entries cannot leak into this one.
		if (this.transport === 'worker') {
			this._postAll({ type: 'new_game', ttBits: this.ttBits });
		}
	}

	/** Fire-and-forget to every worker this AI uses. */
	_postAll(msg) {
		try { for (const w of (this._ownWorker ? [this._ownWorker] : getRustEnginePool(this.workers))) w.post(msg); }
		catch (e) { /* surfaced on first move */ }
	}

	/** Game over: free this AI's own worker and its table (no-op when shared). */
	dispose() {
		if (this._ownWorker) this._ownWorker.cancel();
	}

	/** Per-move budget from a game clock: `search::move_budget_ms`, same
	 * constants (18-move horizon, floor of 6 moves, 2% reserve of at least
	 * 150 ms, 50 ms floor). Keep in step with the Rust; wasm-smoke checks. */
	static moveBudgetMs(remainingMs, incMs, movesPlayed) {
		remainingMs = Math.max(0, Math.floor(remainingMs));
		incMs = Math.max(0, Math.floor(incMs));
		const reserve = Math.max(Math.floor(remainingMs / 50), 150);
		const avail = Math.max(0, remainingMs - reserve);
		const movesLeft = Math.max(18 - movesPlayed, 6);
		const share = incMs + Math.floor(avail / movesLeft);
		return Math.max(Math.min(share, avail), 50);
	}
	/** Parse "5+0" / "10+1" (minutes + seconds per move) into { baseMs, incMs }; null if malformed. */
	static parseClock(text) {
		if (!text) return null;
		const m = /^\s*(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)\s*$/.exec(String(text));
		if (!m) return null;
		const baseMs = Math.round(parseFloat(m[1]) * 60000);
		const incMs = Math.round(parseFloat(m[2]) * 1000);
		if (!(baseMs > 0) || !(incMs >= 0)) return null;
		return { baseMs, incMs };
	}
	/** The budget the next search gets: the clock share, or the fixed per-move time. */
	nextBudgetMs() {
		if (!this.clock) return this.timeMs;
		if (this.clockSource) this.clockMs = Math.max(0, this.clockSource() | 0);
		return RustAI.moveBudgetMs(this.clockMs, this.clock.incMs, this.movesPlayed);
	}
	/** Whether pondering should be on for this AI given the auth manager's
	 *  profile. 'default-on' policy: on unless explicitly disabled. */
	ponderEnabledFor(auth) {
		if (this.ponderPolicy === 'off') return false;
		const profile = auth && auth.userProfile;
		if (this.ponderPolicy === 'default-on') {
			return !(profile && profile.enablePondering === false);
		}
		return !!(auth && auth.enablePondering);
	}

	/** Start fetching+compiling the wasm now, so the first AI move doesn't pay
	 *  for the download. Safe to call any number of times. */
	static preload() {
		try { getRustEngineWorker().init().catch(() => { /* surfaced on first move */ }); }
		catch (e) { /* surfaced on first move */ }
	}

	/**
	 * Called by the controller when the HUMAN is on move. Always records the
	 * position in the repetition history (it used to record only AI-root
	 * positions, so a threefold that repeated on the human's move was invisible
	 * to the engine). Then, if pondering is on, asks the worker to prime the
	 * table from this position until the next search or cancelPonder.
	 */
	startPonder(board) {
		if (this.transport !== 'worker') return;
		let sfn;
		try {
			if (variantHasDuplicates(board.variant) || variantHasScramble(board.variant)) return;
			sfn = boardToSfn(SimBoard.fromSigilBoard(board));
		} catch (e) { return; }
		if (this._historySfns[this._historySfns.length - 1] !== sfn) this._historySfns.push(sfn);
		if (!this.pondering) return;
		// Every worker ponders the whole position (the worker drops any root
		// split for a ponder), so each one's table is primed for its next part.
		this._postAll({
			type: 'ponder', sfn: sfn, ttBits: this.ttBits, widthScale: this.widthScale, threads: this.threads,
			historySfns: this._historySfns.slice(-64), evalName: this.evalName,
			adaptive: this.adaptive, sliceMs: this.ponderSliceMs, maxDepth: this.ponderMaxDepth,
		});
	}

	cancelPonder() {
		if (this.transport !== 'worker') return;
		this._postAll({ type: 'ponder_stop' });
	}

	async _send(sfn, onProgress) {
		const budgetMs = this.nextBudgetMs();
		this.lastBudgetMs = budgetMs;
		// The CURRENT position is itself an occurrence for threefold counting
		// (the engine's search path does not include its root), so send it along
		// with the saved history. `_historySfns` only gains `sfn` after this
		// call, so each visit counts exactly once.
		const history = this._historySfns.slice(-64).concat([sfn]);
		if (this.transport === 'fetch') {
			try {
				const r = await fetch(this.endpoint, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						sfn: sfn,
						time_ms: budgetMs,
						history_sfns: history,
					}),
				});
				return await r.json();
			} catch (e) {
				throw new Error(
					'Rust engine unreachable at ' + this.endpoint + '. Start it with:\n' +
					'  python engine/server/serve.py --docs docs --time 60\n' +
					'and open the game from that server (http://localhost:8000/...).\n' +
					'Underlying error: ' + e);
			}
		}
		const t0 = Date.now();
		const req = {
			sfn: sfn,
			timeMs: budgetMs,
			ttBits: this.ttBits,
			widthScale: this.widthScale,
			historySfns: history,
			evalName: this.evalName,
			adaptive: this.adaptive,
			threads: this.threads,
		};
		const progress = (msg) => {
			// Per-completed-depth ticks; same fields the caveman meter renders.
			if (onProgress) onProgress({
				depth: msg.depth, score: msg.score, nodes: msg.nodes,
				timeMs: Date.now() - t0,
				budgetMs: budgetMs,
				clockMs: this.clockMs,
			});
		};
		if (this._ownWorker) return this._ownWorker.search(req, progress);
		if (this.workers <= 1) return getRustEngineWorker().search(req, progress);
		// Root split: every worker searches its part with the same clock; the
		// meter follows part 0.
		const pool = getRustEnginePool(this.workers);
		const perDepth = pool.map(() => []);
		const results = await Promise.all(pool.map((w, i) => w.search(
			Object.assign({}, req, { split: [i, pool.length] }), (msg) => {
				perDepth[i].push([msg.depth, msg.score]);
				if (i === 0 && progress) progress(msg);
			})));
		return pickSplitResult(results, perDepth);
	}

	async pickTurn(board, color, onProgress) {
		// The Allow Duplicates variant names copies X~2/X~3, which the engine's
		// fixed spell table cannot represent (and its SFN reader would fold the
		// variant token to standard). Refuse up front with a clear message.
		if (variantHasDuplicates(board.variant)) {
			throw new Error('Rust engine error: the Allow Duplicates variant is not supported by this engine tier.');
		}
		// Scramble changes the terminal rules, which the engine does not model
		// (its SFN reader would fold the token to standard). Refuse likewise.
		if (variantHasScramble(board.variant)) {
			throw new Error('Rust engine error: the Scramble variant is not supported by this engine tier.');
		}
		const sim = SimBoard.fromSigilBoard(board);
		const sfn = boardToSfn(sim);
		const tMove0 = Date.now();
		const res = await this._send(sfn, onProgress);
		// Game clock: charge the wall time of the whole move, credit the increment.
		if (this.clock) {
			if (this.clockSource) this.clockMs = Math.max(0, this.clockSource() | 0);
			else this.clockMs = Math.max(0, this.clockMs - (Date.now() - tMove0)) + this.clock.incMs;
			this.movesPlayed += 1;
		}
		if (!res || !res.ok) {
			throw new Error('Rust engine error: ' + ((res && res.error) || 'unknown') +
				'\nIf this mentions an out-of-scope spell, the draw includes a pack the ' +
				'engine does not implement (Panda / Experimental).');
		}

		const turn = await rustActionsToTurn(sim, color, res.actions, res.expected_sfn);

		// `stones` / `mateIn` / `mateProven` are the engine's display report
		// (search::report): stones from the AI's POV with the even-game offset
		// applied (an even game reads 0.0, not ±0.5), mateIn in the WINNER's
		// own turns, signed (+ the AI wins), mateProven false when the search
		// was width- or window-limited ("likely win in N"). `score_ui` is the
		// legacy Caveman-unit field, kept for the fallback formatter.
		this.lastMeta = {
			// `all_nodes` counts every search thread; `nodes` only the caller's.
			depth: res.depth, nodes: res.all_nodes || res.nodes,
			// Selective depth (deepest ply the search reached) and, when the
			// root finished early, how deep the reply position was read with
			// the rest of the clock (v15 `exact_clock`).
			seldepth: (typeof res.seldepth === 'number') ? res.seldepth : null,
			overflowDepth: (typeof res.overflow_depth === 'number') ? res.overflow_depth : 0,
			score: (res.score_ui !== undefined ? res.score_ui : res.score),
			scoreCentistones: res.score,
			stones: (typeof res.stones === 'number') ? res.stones : null,
			mateIn: (typeof res.mate_in === 'number') ? res.mate_in : null,
			mateProven: !!res.mate_proven,
			// Competitive opening selector: {spell, node, reply, value} on the
			// free-placement turn, else null.
			opening: res.opening || null,
			timeMs: Math.round((res.seconds || 0) * 1000),
			// Game clock: this move's budget and what is left (after the increment).
			budgetMs: this.lastBudgetMs,
			clockMs: this.clockMs,
			clock: this.clock,
			engineVersion: RUST_ENGINE_VERSION,
			expanded: (typeof res.expanded === 'number') ? res.expanded : null,
			ttPermille: (typeof res.tt_permille === 'number') ? res.tt_permille : null,
			ponderDepth: (typeof res.ponder_depth === 'number') ? res.ponder_depth : null,
			ponderNodes: (typeof res.ponder_nodes === 'number') ? res.ponder_nodes : null,
			eval: res.eval || this.evalName || null,
			threads: (typeof res.threads === 'number') ? res.threads : (this.threads || 1),
			threadsWanted: (typeof res.threads_wanted === 'number') ? res.threads_wanted : (this.workers || 1),
			mtError: res.mt_error || null,
		};
		if (onProgress) onProgress(this.lastMeta);
		this._historySfns.push(sfn);
		return turn;
	}
}

/**
 * The replay gate, shared by every consumer of an engine action list: replay
 * the actions on a throwaway copy of `sim` and refuse them unless they
 * reproduce the position the engine said they would. Returns a SimTurn.
 *
 * The engine's live replies (`emit_actions`) hand back the board BEFORE the
 * end-of-turn Seal of Destruction burn, which the controller applies next.
 * Puzzle lines store the position after it (the mate solver's own boards):
 * pass `{ endOfTurn: true }` to compare those with the burn applied.
 */
async function rustActionsToTurn(sim, color, actions, expectedSfn, opts) {
	{
		const probe = sim.copy();
		probe.enemy = (c) => (c === 'red' ? 'blue' : 'red');
		probe.getBoardStatePayload = () => ({});
		try {
			await applyAITurn(probe, { actions: actions }, color, () => {});
			probe.update();
			if (opts && opts.endOfTurn) sealOfDestructionBurn(probe, color);
			probe.checkGameOver(color);
			probe.turnCounter++;
			probe.whoseTurn = (color === 'red') ? 'blue' : 'red';
			probe.update();
		} catch (e) {
			throw new Error('Rust engine action replay threw: ' + e);
		}
		// Includes the Providence banks (the optional `pm:` token), which the
		// stone field does not show.
		const key = (x) => { const p = x.split(' '); return [p[0], p[1], p[3], p[4], p[5],
			p.find(t => t.startsWith('pm:')) || ''].join(' '); };
		if (key(boardToSfn(probe)) !== key(expectedSfn)) {
			throw new Error(
				'Rust engine action list did not reproduce its own position — refusing ' +
				'the move rather than corrupting the game record.\n' +
				'  replayed: ' + key(boardToSfn(probe)) + '\n' +
				'  expected: ' + key(expectedSfn));
		}
	}
	return new SimTurn(actions.map((a) => {
		const act = new SimAction(a.type, {});
		Object.assign(act, a);
		return act;
	}));
}

/** Puzzles: judge + reply. `board` is a SigilBoard with the opponent to move. */
RustAI.judgeMove = async function (board, plies, timeMs) {
	const sim = SimBoard.fromSigilBoard(board);
	const sfn = boardToSfn(sim);
	const res = await getRustEngineWorker().judge({ sfn, plies, timeMs, ttBits: 18 });
	if (!res || !res.ok) throw new Error('Rust engine judge error: ' + ((res && res.error) || 'unknown'));
	res.turn = await rustActionsToTurn(sim, board.whoseTurn, res.actions, res.expected_sfn);
	return res;
};

// Exposed for tools/wasm-smoke.js, which drives the same combination headless.
RustAI.pickSplitResult = pickSplitResult;
RustAI.rustWorkerCount = rustWorkerCount;
RustAI.recommendedRustWorkers = recommendedRustWorkers;

if (typeof window !== 'undefined') window.RustAI = RustAI;
