// Watch AI vs AI (index.html's picker, game.html?red=<tier>&blue=<tier>).
//   1. The menu builds the link from the two selects and keeps the variant.
//   2. Both sides are played by engines, each with a worker of its own and the
//      whole game in its repetition history; the page offers no moves, forfeit
//      or take back, and clicks do nothing.
//   3. Pause holds the board, even with a search in flight; Resume plays on.
//   4. The finished game can be reviewed and rematched with the tiers swapped,
//      and nothing is saved or queued for upload.
//   5. A variant the Rust engine does not play falls back to the JS tiers.
//   6. A watched game goes on from a position (?sfn=), with no side picker.
//
//   (cd docs && python3 -m http.server 8765) &
//   node tools/browser/watch-ai-test.js http://localhost:8765 [screenshot-dir]
'use strict';
const puppeteer = require('puppeteer');
const BASE = process.argv[2] || 'http://localhost:8765';
const SHOTS = process.argv[3] || '';

let failures = 0;
function check(label, ok, extra) {
	console.log((ok ? 'ok   ' : 'FAIL ') + label, ok || extra === undefined ? '' : JSON.stringify(extra));
	if (!ok) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// gstatic downloads flake here: serve the Firebase SDK from memory.
const _sdk = new Map();
async function sdk(url) {
	for (let i = 0; !_sdk.has(url) && i < 5; i++) {
		try {
			const r = await fetch(url);
			if (r.ok) _sdk.set(url, await r.text());
		} catch (e) { /* retry */ }
	}
	if (!_sdk.has(url)) throw new Error('could not fetch ' + url);
	return _sdk.get(url);
}

async function newPage(browser, errors) {
	const ctx = await browser.createBrowserContext();
	const page = await ctx.newPage();
	await page.setBypassServiceWorker(true);
	await page.setRequestInterception(true);
	page.on('request', (r) => {
		const u = r.url();
		if (/firebaseio\.com|identitytoolkit|securetoken|firebaseinstallations|cloudfunctions/.test(u)) return r.abort();
		if (u.startsWith('https://www.gstatic.com/firebasejs/')) {
			return sdk(u).then((body) => r.respond({ status: 200, contentType: 'text/javascript', body }), () => r.continue());
		}
		r.continue();
	});
	page.on('pageerror', (e) => errors.push(page.url().replace(BASE, '') + ': ' + e.message));
	page.on('dialog', (d) => { errors.push('dialog: ' + d.type() + ' ' + d.message()); d.accept(); });
	await page.setViewport({ width: 1200, height: 900 });
	await page.evaluateOnNewDocument(() => {
		window.G = () => Alpine.$data(document.querySelector('[x-data^="gameBoard"]'));
		// The page's GameController (null until the game starts).
		Object.defineProperty(window, '__gc', { get: () => (window.Alpine && Alpine.raw(G()._engine)) || null });
	});
	return page;
}
const turns = (page, n) => page.waitForFunction((k) => window.__gc && window.__gc._gameLog.length >= k, { timeout: 60000, polling: 50 }, n);
// No animation or pacing delays from here on.
const hurry = (page) => page.evaluate(() => {
	GameController.prototype._delay = () => Promise.resolve();
	_aiDelay = () => Promise.resolve();   // eslint-disable-line no-global-assign, no-undef
});
const visible = (page, text) => page.evaluate((t) => [...document.querySelectorAll('.action-button, .win-modal__btn')]
	.some((b) => b.textContent.trim() === t && b.offsetHeight > 0 && getComputedStyle(b).visibility === 'visible'), text);

async function menu(browser, errors) {
	const page = await newPage(browser, errors);
	await page.goto(BASE + '/index.html', { waitUntil: 'load', timeout: 60000 });
	await page.click('#vs-ai-btn');
	await page.click('#watch-ai-btn');
	const open = await page.evaluate(() => ['ai-difficulty-row', 'watch-row'].map((id) => document.getElementById(id).classList.contains('is-open')));
	check('menu: the watch picker opens and closes the vs AI one', !open[0] && open[1], open);
	await page.select('#watch-red', 'rust_hard');
	await page.evaluate(() => document.getElementById('variant-deathmatch').click());
	await page.select('#watch-blue', 'rust_easy');
	const href = () => page.evaluate(() => document.getElementById('watch-start').getAttribute('href'));
	check('menu: link has both tiers and the variant', await href() === 'game.html?red=rust_hard&blue=rust_easy&variant=deathmatch', await href());
	if (SHOTS) await page.screenshot({ path: SHOTS + '/menu.png' });
	await page.evaluate(() => document.getElementById('variant-deathmatch').click());
	check('menu: and drops it again', await href() === 'game.html?red=rust_hard&blue=rust_easy', await href());
	await page.setViewport({ width: 375, height: 700 });
	const wide = await page.evaluate(() => document.documentElement.scrollWidth);
	check('menu: fits a phone', wide <= 375, wide);
	if (SHOTS) await page.screenshot({ path: SHOTS + '/menu-phone.png' });
}

async function game(browser, errors) {
	const page = await newPage(browser, errors);
	await page.goto(BASE + '/game.html?red=rust_easy&blue=rust_medium', { waitUntil: 'load', timeout: 60000 });
	await turns(page, 3);
	const st = await page.evaluate(() => {
		const { red, blue } = window.__gc.ais;
		return {
			colors: window.__gc._gameLog.map((t) => t.color).join(), kinds: window.__gc._gameLog.every((t) => t.kind === 'sim'),
			times: [red.timeMs, blue.timeMs], own: !!red._ownWorker && !!blue._ownWorker && red._ownWorker !== blue._ownWorker,
			bar: document.querySelector('.watch-bar').innerText.replace(/\s+/g, ' '),
			report: G().messageHistory.some((m) => /^Red AI: depth \d/.test(m)),
			takeBack: G().canTakeBack(), id: new URLSearchParams(location.search).get('id'),
		};
	});
	check('both sides are played by engines', /^red,blue,red/.test(st.colors) && st.kinds, st);
	check('at their own tiers, in separate workers', st.times.join() === '100,1000' && st.own, st);
	check('the page names both engines', /^Red: Easy vs Blue: Medium/.test(st.bar), st.bar);
	check('the log shows each engine\'s report', st.report);
	check('no forfeit, no take back, no save id', !(await visible(page, 'Forfeit')) && !st.takeBack && !st.id, st);

	// Pause while Blue (1 s) is searching: its turn is held until Resume.
	await page.waitForFunction(() => G().aiThinking && G().aiThinkingColor === 'blue', { timeout: 60000, polling: 20 });
	await page.evaluate(() => [...document.querySelectorAll('.action-button')].find((b) => b.textContent.trim() === 'Pause').click());
	const snap = () => page.evaluate(() => boardToSfn(window.__gc.board) + ' #' + window.__gc._gameLog.length);
	const held = await snap();
	const boardY = () => page.evaluate(() => document.querySelector('.stone-nodes').getBoundingClientRect().y + scrollY);
	const thinkingY = await boardY();
	await sleep(3500);
	const thinking = await page.evaluate(() => G().aiThinking);
	check('paused: the search ends but the board holds', await snap() === held && !thinking, [held, await snap()]);
	check('the board does not move when a search starts or ends', await boardY() === thinkingY, [thinkingY, await boardY()]);
	await page.evaluate(() => { for (const n of document.querySelectorAll('.stone-node')) n.click(); });
	check('paused: clicking the board does nothing', await snap() === held);
	check('the button offers Resume', await visible(page, 'Resume'));
	if (SHOTS) await page.screenshot({ path: SHOTS + '/paused.png' });
	await page.evaluate(() => [...document.querySelectorAll('.action-button')].find((b) => b.textContent.trim() === 'Resume').click());
	await turns(page, Number(held.split('#')[1]) + 2);
	check('resumed: play goes on', true);

	const hist = await page.evaluate(() => new Promise((res) => {
		const t = setInterval(() => {
			const g = window.__gc;
			if (!G().aiThinking || G().aiThinkingColor !== 'blue') return;
			clearInterval(t);
			res({ red: g.ais.red._historySfns.length, blue: g.ais.blue._historySfns.length, turns: g._gameLog.length });
		}, 20);
	}));
	// Blue is searching: Red has every position up to and including this one.
	check('each engine knows the whole game (repetition)', hist.red === hist.turns + 1 && hist.blue === hist.turns, hist);
}

async function finish(browser, errors) {
	const page = await newPage(browser, errors);
	await page.goto(BASE + '/game.html?red=rust_easy&blue=rust_easy', { waitUntil: 'load', timeout: 60000 });
	await page.waitForFunction(() => window.__gc, { timeout: 60000 });
	await hurry(page);
	// Tell the sides apart after the swap.
	await page.evaluate(() => { G().watch.blue = 'rust_medium'; });
	await page.waitForFunction(() => G().winner && G().reviewSfns.length, { timeout: 90000 });
	await sleep(500);
	const end = await page.evaluate(() => ({
		turns: window.__gc._gameLog.length, sfns: G().reviewSfns.length,
		names: [G()._redNameForExport, G()._blueNameForExport],
		queued: OfflineGameQueue.count(), saves: LocalSaveStore.list().length,
		freed: Object.values(window.__gc.ais).every((ai) => !ai._ownWorker._worker),
		spells: window.__gc.board.spellNames.join(),
	}));
	check('the finished game can be reviewed', end.turns > 5 && end.sfns === end.turns + 1, end);
	check('nothing saved or queued for upload', end.queued === 0 && end.saves === 0, end);
	check('both engines are freed', end.freed);
	await page.evaluate(() => { G().startReview(); G().reviewFirst(); });
	await page.evaluate(() => G().reviewNext());
	check('review steps through it', await page.evaluate(() => G().reviewIndex) === 1);
	await page.evaluate(() => { G().exitReview(); G().openRematchMenu(); });
	await sleep(300);
	check('rematch offers a swap', await visible(page, 'Swap Colors'));
	if (SHOTS) await page.screenshot({ path: SHOTS + '/over.png' });
	await Promise.all([
		page.waitForNavigation({ waitUntil: 'load', timeout: 60000 }),
		page.evaluate(() => G().playAgainSameLayoutSwap()),
	]);
	await page.waitForFunction(() => window.__gc && window.__gc.board, { timeout: 60000 });
	const re = await page.evaluate(() => ({ watch: { ...G().watch }, spells: window.__gc.board.spellNames.join(), q: location.search }));
	check('swapped tiers, same spells', re.watch.red === 'rust_medium' && re.watch.blue === 'rust_easy' && re.spells === end.spells, re);
}

async function fallback(browser, errors) {
	const page = await newPage(browser, errors);
	await page.goto(BASE + '/game.html?red=rust_easy&blue=rust_medium&variant=scramble', { waitUntil: 'load', timeout: 60000 });
	await turns(page, 3);
	const st = await page.evaluate(() => ({
		kinds: ['red', 'blue'].map((c) => window.__gc.ais[c].constructor.name + ' ' + window.__gc.ais[c].options.timeLimit),
		note: G().messageHistory.find((m) => /Rust engine does not support/.test(m)),
	}));
	check('Scramble: the JS tiers play, same budgets', st.kinds.join() === 'CavemanAI 0.1,CavemanAI 1', st.kinds);
	check('Scramble: and the log says so', /playing the easy and medium JS engine tiers \(same time budget\)/.test(st.note || ''), st.note);
}

async function position(browser, errors) {
	const page = await newPage(browser, errors);
	await page.goto(BASE + '/game.html?red=rust_easy&blue=nonsense', { waitUntil: 'load', timeout: 60000 });
	await turns(page, 2);
	const st = await page.evaluate(() => ({ watch: { ...G().watch }, sfn: window.__gc._gameLog[1].sfnAfter }));
	check('an unknown tier plays as Medium', st.watch.blue === 'rust_medium', st.watch);
	await page.goto(BASE + '/game.html?red=rust_easy&blue=rust_easy&sfn=' + encodeURIComponent(st.sfn), { waitUntil: 'load', timeout: 60000 });
	await turns(page, 2);
	const on = await page.evaluate(() => ({ picker: !!G().sideOffer, first: window.__gc._gameLog[0].color, n: window.__gc._gameLog[0].turnNumber }));
	check('from a position: plays on, no side picker', !on.picker && on.first === 'red' && on.n === 3, on);
}

(async () => {
	const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
	const errors = [];
	try {
		// The timed parts run side by side; the engines need a core each.
		await Promise.all([menu, game, fallback].map((f) => f(browser, errors)));
		await Promise.all([finish, position].map((f) => f(browser, errors)));
		check('no page errors or dialogs', errors.length === 0, errors);
	} catch (e) {
		check('exception: ' + e.message, false, errors);
	} finally {
		await browser.close();
	}
	console.log(failures ? failures + ' FAILED' : 'WATCH AI TEST OK');
	process.exit(failures ? 1 : 0);
})();
