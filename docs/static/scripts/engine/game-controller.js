/**
 * GameController — replaces the Python server game loop for local play.
 *
 * Uses async/await with a Promise-based input mechanism.
 * The UI calls handlePlayerAction(message) which resolves the pending promise.
 */
class GameController {
	/**
	 * @param {Function} emitEvent - callback to send events to the UI
	 * @param {Object} [options]
	 * @param {string} [options.aiColor] - 'blue' if AI plays blue, null for local 2-player
	 * @param {Object} [options.ai] - AI player instance (GreedyAI or NeuralAI)
	 * @param {{red: Object, blue: Object}} [options.ais] - engine vs engine: an AI
	 *   for each side, instead of aiColor/ai. No input is ever asked for.
	 * @param {string[]} [options.spellNames] - 9-spell list to use instead of generating one (e.g. for "play again with same layout")
	 */
	constructor(emitEvent, options) {
		this.emit = emitEvent;
		this.board = null;
		this._inputResolve = null;
		this._resetRequested = false;
		this.aiColor = (options && options.aiColor) || null;
		// Replaying a RECORDED transcript (game-review.js reconstructGameLog):
		// keep the pre-2026-11 handling of a move click on a Fissure wall and
		// of an opening placement off the empty nodes, which spent the move.
		// Records from before the fix carry such clicks (room S8VFHM, an
		// opening click on the opponent's stone); live play never does now,
		// and a rejected click is never recorded.
		this.legacyReplay = !!(options && options.legacyReplay);
		this.ai = (options && options.ai) || null;
		this.ais = (options && options.ais) || null;
		// Engine vs engine can be paused (setPaused).
		this._paused = false;
		this._resumeResolve = null;
		this.variant = normalizeVariant(options && options.variant);
		const slotCount = boardLayoutDef(variantBoardLayout(this.variant)).positionCount;
		this.spellNamesOverride = (options && Array.isArray(options.spellNames) && options.spellNames.length === slotCount)
			? options.spellNames.slice()
			: null;
		this._gameLog = [];
		// Per-turn input transcript (SGN-T): every resolved getInput token
		// for the current turn, in prompt order. Reset in the turn preamble.
		this._currentTurnActions = [];
		this._lastTurnKind = 'input';
		this._lastSimActions = null;
		// Game clock (GameClock): `options.clock` = { baseMs, incMs }, with
		// `options.clockState` = { red, blue } remaining ms when resuming a
		// saved game. Ticks every 250 ms while the game runs; the side to move
		// is charged wall time, credited the increment when its turn ends, and
		// LOSES when its clock reaches zero -- human or AI alike.
		this.clock = (options && options.clock && typeof GameClock !== 'undefined')
			? new GameClock(options.clock, options.clockState || null) : null;
		this._clockInterval = null;
		this._timeoutColor = null;
	}

	/** Called by UI when the player clicks a node, spell, dash, pass, or reset. */
	handlePlayerAction(message) {
		if (message === 'reset') {
			this._resetRequested = true;
			// Also resolve pending input so the async loop can unwind
			if (this._inputResolve) {
				this._inputResolve('__reset__');
				this._inputResolve = null;
			}
			return;
		}
		if (message === 'forfeit') {
			// The game ends as a win for the forfeiter's opponent. Takes effect
			// at the next input prompt (immediately when one is pending), so a
			// forfeit clicked during the AI's think lands at the start of the
			// human's turn — the human is then the side to move, i.e. the loser.
			this._forfeitRequested = true;
			if (this._inputResolve) {
				this._inputResolve('__forfeit__');
				this._inputResolve = null;
			}
			return;
		}
		if (this._inputResolve) {
			const resolve = this._inputResolve;
			this._inputResolve = null;
			resolve(message);
		}
	}

	/** The AI playing `color`, or null for a human side. */
	_aiFor(color) {
		if (this.ais) return this.ais[color] || null;
		return (this.ai && color === this.aiColor) ? this.ai : null;
	}

	/**
	 * Hold or resume an engine vs engine game. A search cannot be interrupted,
	 * so one in flight finishes, but its turn is not played until the game is
	 * resumed: the board stays as it was when the viewer paused. Not for
	 * clocked games (the clock would keep running).
	 */
	setPaused(on) {
		this._paused = !!on;
		if (!this._paused && this._resumeResolve) {
			const resolve = this._resumeResolve;
			this._resumeResolve = null;
			resolve();
		}
	}

	async _untilResumed() {
		while (this._paused) await new Promise(resolve => { this._resumeResolve = resolve; });
	}

	/** Returns a promise that resolves when the player acts. Sends the prompt payload to UI. */
	_waitForInput(payload) {
		this.emit(payload);
		return new Promise(resolve => {
			this._inputResolve = resolve;
		});
	}

	/** Convenience: get input and check for reset. Throws ResetError if reset requested. */
	async getInput(payload) {
		// Checked BEFORE the wait too, so a forfeit clicked while no input was
		// pending (during the opponent's turn) fires at the next prompt instead
		// of requiring one more click from the player who already gave up.
		if (this._timeoutColor) throw new TimeoutError(this._timeoutColor);
		if (this._forfeitRequested) throw new ForfeitError();
		const resp = await this._waitForInput(payload);
		if (this._timeoutColor) throw new TimeoutError(this._timeoutColor);
		if (this._forfeitRequested) throw new ForfeitError();
		if (this._resetRequested) {
			throw new ResetError();
		}
		// Record the resolved token for the turn transcript. Every choice a
		// human makes flows through here (moves, dash sacrifices, casts,
		// refill keeps, resolver targets, push destinations), so the token
		// list deterministically replays the turn — same encoding the
		// multiplayer wire protocol already uses. The ResetError throw above
		// keeps aborted inputs out (the preamble clears the buffer anyway).
		this._currentTurnActions.push(resp);
		return resp;
	}

	async startGame(importSfn) {
		let spellNames = null;
		if (!importSfn) {
			if (this.spellNamesOverride) {
				spellNames = this.spellNamesOverride;
			} else {
				spellNames = generateSpellList(readStoredExpansions(), variantHasDuplicates(this.variant));
			}
		}
		this.board = new SigilBoard(spellNames, this.variant);

		if (importSfn) {
			this.board.loadFromSfn(importSfn);
			// loadFromSfn replays the imported state but doesn't change
			// `variant`. The imported SFN may carry its own variant
			// token; honor it when present.
			try {
				const imported = sfnToDict(importSfn);
				if (imported && imported.variant) this.board.variant = imported.variant;
			} catch (e) { /* tolerate non-strict imports */ }
		} else {
			this.board.setupInitial();
		}

		// Send spell setup
		const spellSetup = { type: 'spellsetup' };
		const spellTextSetup = { type: 'spelltextsetup' };
		const posNames = spellSlotNames();
		for (let i = 0; i < posNames.length; i++) {
			const name = this.board.spellNames[i];
			spellSetup[posNames[i]] = name;
			spellTextSetup[posNames[i]] = {
				name: displaySpellName(name),
				text: SPELL_TEXTS[name] || '',
			};
		}
		this.emit(spellSetup);
		this.emit(spellTextSetup);

		// Send initial board state
		this.board.update();
		this.emit(this.board.getBoardStatePayload());

		if (importSfn) {
			const nextTurn = this.board.turnCounter % 2 === 0 ? 'Red' : 'Blue';
			this.emit({ type: 'message', message: "Imported position \u2014 " + nextTurn + "'s turn.", awaiting: null });
		} else if (this.ais) {
			this.emit({ type: 'message', message: "AI vs AI \u2014 Red goes first.", awaiting: null });
		} else if (this.aiColor) {
			const humanColor = this.aiColor === 'red' ? 'Blue' : 'Red';
			this.emit({ type: 'message', message: "vs AI \u2014 You are " + humanColor + ". Red goes first.", awaiting: null });
		} else {
			this.emit({ type: 'message', message: "Local 1v1 \u2014 Red goes first.", awaiting: null });
		}

		// Send SFN
		this._emitSfn();

		// Small delay then start game loop
		await this._delay(500);
		this._runGameLoop();
	}

	_emitSfn() {
		const sfn = boardToSfn(this.board);
		this.emit({ type: 'sfn_update', sfn });
	}

	_delay(ms) {
		return new Promise(r => setTimeout(r, ms));
	}

	async _runGameLoop() {
		const board = this.board;
		let resetThisTurn = false;
		this._startClockTicks();

		while (true) {
			try {
				if (!resetThisTurn) {
					const loopCount = board.takeSnapshot();
					// Threefold repetition: Blue wins on the 3rd occurrence (per
					// the rulebook). Same rule in every mode — the only mode
					// difference lives inside takeSnapshot's position key.
					if (loopCount === 2) {
						this.emit({ type: 'message', message: 'Repeated position: this board state has occurred twice. If it repeats once more, Blue wins by threefold repetition — play a different move to avoid it.', awaiting: null });
					} else if (loopCount >= 3) {
						this.emit({ type: 'message', message: 'Threefold repetition — Blue wins.', awaiting: null });
						board.gameover = true;
						board.winner = 'blue';
						this._stopClockTicks();
						this.emit({ type: 'game_over', winner: 'blue', gameLog: this._gameLog });
						return;
					}
				}

				board.turnCounter++;
				if (board.turnCounter % 2 === 1) {
					board.whoseTurn = 'red';
				} else {
					board.whoseTurn = 'blue';
				}

				const color = board.whoseTurn;
				let turnMsg;
				if (color === 'red') {
					turnMsg = 'Red Turn ' + (Math.floor(board.turnCounter / 2) + 1);
				} else {
					turnMsg = 'Blue Turn ' + Math.floor(board.turnCounter / 2);
				}
				this.emit({ type: 'whoseturndisplay', color, message: turnMsg });
				// The mover's clock runs from here (a reset within the turn does
				// not restart it: GameClock.start is idempotent for the running side).
				if (this.clock) { this.clock.start(color, Date.now()); this._emitClockTick(); }

				// Beginning-of-turn trigger: holding the Seal of Destruction loses.
				if (board.chargedSpells[color].includes('Seal_of_Destruction')) {
					this.emit({ type: 'message', message: 'DESTRUCTION CLAIMS YOU!', awaiting: null });
					board.gameover = true;
					board.winner = board.enemy(color);
					if (this.ai && typeof this.ai.cancelPonder === 'function') {
						try { this.ai.cancelPonder(); } catch (_) { /* non-fatal */ }
					}
					this.emit({ type: 'game_over', winner: board.winner, gameLog: this._gameLog });
					return;
				}

				if (board.gameover) {
					// Stop any background ponder so it doesn't burn CPU
					// after the game ends.
					if (this.ai && typeof this.ai.cancelPonder === 'function') {
						try { this.ai.cancelPonder(); } catch (_) { /* non-fatal */ }
					}
					this.emit({ type: 'game_over', winner: board.winner, gameLog: this._gameLog });
					return;
				}

				// Take turn
				this._resetRequested = false;
				board.crushedThisTurn = false;
				this._currentTurnActions = [];
				this._lastTurnKind = 'input';
				this._lastSimActions = null;
				const turnSfn = boardToSfn(board);

				// Providence: a turn that starts with a nonempty bank may
				// place one banked stone after the regular move.
				board.providenceOpen = board.providenceBank[color] > 0;

				// Pondering: while the human is on move and there's an AI
				// opponent, fire a background search to prime the shared TT.
				// No move prediction — the search runs as the side-to-move
				// (the human) and accumulates TT entries the AI's real
				// search will reuse when it later searches from the post-
				// human-move SFN.
				// (Engine vs engine: pondering is off, but the call still puts the
				// opponent's position in the waiting engine's repetition history.)
				const waitingAi = this._aiFor(board.enemy(color));
				if (waitingAi && typeof waitingAi.startPonder === 'function') {
					try { waitingAi.startPonder(board); } catch (_) { /* non-fatal */ }
				}

				const moverAi = this._aiFor(color);
				if (moverAi) {
					await this._takeAITurn(color, moverAi);
				} else {
					await this._takeTurn(color, true, true, true, true);
				}
				// Turn over: stop the mover's clock and credit the increment.
				if (this.clock) { this.clock.stop(Date.now()); this._emitClockTick(); }

				// EOT triggers
				this._eotTriggers(color);

				board.update();
				this.emit(board.getBoardStatePayload());
				this._emitSfn();

				// Record turn for game review. In-memory entries stay "fat"
				// (sfnBefore/sfnAfter for scrubbing); at-rest formats (SGN-T
				// export, local saves, rooms gameLog) keep only kind+actions
				// and reconstruct the SFNs by replay on load.
				const turnEntry = {
					color: color,
					turnNumber: board.turnCounter,
					sfnBefore: turnSfn,
					sfnAfter: boardToSfn(board),
					kind: this._lastTurnKind,
					actions: this._lastTurnKind === 'sim'
						? this._lastSimActions
						: this._currentTurnActions.slice(),
				};
				this._gameLog.push(turnEntry);
				this.emit({ type: 'turn_complete', turn: turnEntry });

				resetThisTurn = false;

				if (board.gameover) {
					// Stop any background ponder so it doesn't burn CPU
					// after the game ends.
					if (this.ai && typeof this.ai.cancelPonder === 'function') {
						try { this.ai.cancelPonder(); } catch (_) { /* non-fatal */ }
					}
					this._stopClockTicks();
					this.emit({ type: 'game_over', winner: board.winner, gameLog: this._gameLog });
					return;
				}

			} catch (e) {
				if (e instanceof TimeoutError) {
					// The side to move ran out of time: their opponent wins. Same
					// shape as a forfeit: the loser's half-made turn is rewound so
					// the recorded final position is the clean start of the turn.
					const loser = e.color || board.whoseTurn;
					const victor = board.enemy(loser);
					if (board.whoseTurn === loser) board.restoreSnapshot();
					board.gameover = true;
					board.winner = victor;
					this._stopClockTicks();
					this._emitClockTick();
					this.emit(board.getBoardStatePayload());
					this._emitSfn();
					this.emit({ type: 'message', awaiting: null,
						message: (loser === 'red' ? 'Red' : 'Blue') + ' ran out of time.' });
					if (this.ai && typeof this.ai.cancelPonder === 'function') {
						try { this.ai.cancelPonder(); } catch (_) { /* non-fatal */ }
					}
					this.emit({ type: 'game_over', winner: victor, gameLog: this._gameLog, endReason: 'time' });
					return;
				}
				if (e instanceof ResetError) {
					this.emit({ type: 'message', message: 'Resetting Turn', awaiting: null });
					board.restoreSnapshot();
					this.emit(board.getBoardStatePayload());
					this._emitSfn();
					resetThisTurn = true;
					continue;
				}
				if (e instanceof ForfeitError) {
					// The side to move gave up: their opponent wins. Capture the
					// loser BEFORE restoring the snapshot (restore rewinds
					// whoseTurn along with everything else), then rewind so the
					// recorded final position is the clean start of the forfeited
					// turn rather than whatever mid-turn state the click caught.
					this._forfeitRequested = false;
					const loser = board.whoseTurn;
					const victor = board.enemy(loser);
					board.restoreSnapshot();
					board.gameover = true;
					board.winner = victor;
					this.emit(board.getBoardStatePayload());
					this._emitSfn();
					this.emit({ type: 'message', awaiting: null,
						message: (loser === 'red' ? 'Red' : 'Blue') + ' forfeits.' });
					if (this.ai && typeof this.ai.cancelPonder === 'function') {
						try { this.ai.cancelPonder(); } catch (_) { /* non-fatal */ }
					}
					this._stopClockTicks();
					this.emit({ type: 'game_over', winner: victor, gameLog: this._gameLog, endReason: 'forfeit' });
					return;
				}
				throw e;
			}
		}
	}

	// `extracast` marks the spell window Rapids reopens after its cast: one
	// more cast is allowed but no dash. It is a separate flag (rather than
	// candash=false) because Surge/Splash read `candash` as "has not dashed".
	async _takeTurn(color, canmove, candash, canspell, cansummer, extracast = false) {
		const board = this.board;
		board.update();

		// Competitive variant opening: this player has no stones yet —
		// their entire turn is a single free blink onto any empty node.
		if (canmove && variantHasCompetitive(board.variant) && board.totalStones[color] === 0) {
			const moveoptions = {};
			for (const n of NODE_ORDER) {
				if (board.stones[n] === null) moveoptions[n] = color;
			}
			// Only an empty node is a placement. A click anywhere else (a
			// Fissure wall, the opponent's stone) used to skip the placement and
			// spend the turn; it is asked for again, and the rejected click is
			// kept out of the transcript (a pre-fix replay would spend the turn).
			let resp;
			for (;;) {
				resp = await this.getInput({
					type: 'message',
					message: 'Place your first stone (Competitive opening).',
					awaiting: 'node',
					moveoptions,
				});
				if (moveoptions[resp] || this.legacyReplay) break;
				const log = this._currentTurnActions;
				if (log.length && log[log.length - 1] === resp) log.pop();
			}
			if (moveoptions[resp]) {
				board.stones[resp] = color;
				board.lastPlay = resp;
				board.lastPlayer = color;
				board.update();
				this.emit({ type: 'new_stone_animation', color, node: resp });
				this.emit(board.getBoardStatePayload());
			}
			// Wait for an explicit end-turn so the player can hit Reset
			// before committing. AI players send 'pass' immediately via
			// _takeAITurn's competitive-opening path, so this awaits at
			// most a single click for humans and is invisible for AI.
			await this.getInput({
				type: 'message',
				message: 'Stone placed. End turn or reset.',
				awaiting: 'action',
				actionlist: ['pass'],
			});
			return;
		}

		// Providence: after the regular move (or when none was legal), offer
		// the optional banked-stone placement once. Passing there ends the turn.
		if (!canmove && board.providenceOpen) {
			board.providenceOpen = false;
			if (await this._providenceStep(color)) return;
		}

		const enemy = board.enemy(color);
		const actions = [];
		let spellList = [];
		let moveoptions = {};

		if (canmove) {
			actions.push('move');
			moveoptions = getStandardMoveTargets(board, color, true);
			// No legal move, but the turn is NOT over: a turn is move +
			// optional dash + optional cast (ruling 2026-08-26, mirrored by
			// the engine's enumerator), so a surrounded player may still
			// dash, cast, or pass. This used to `return` here and silently
			// skip the whole turn.
			if (Object.keys(moveoptions).length === 0) {
				this.emit({ type: 'message', awaiting: null,
					message: 'No legal stone placement: dash, cast a spell, or pass.' });
				return this._takeTurn(color, false, candash, canspell, cansummer, extracast);
			}
		} else {
			// Post-move options
			// canDash() folds in Seal of Autumn: when the enemy holds it, only
			// stones outside the spell sigils may be sacrificed, so a dash is
			// offered only when enough eligible stones exist to pay for it.
			if (candash && canspell && !extracast && canDash(board, color)) {
				actions.push('dash');
			}

			let summerActive = false;
			if (board.chargedSpells[color].includes('Seal_of_Summer') && cansummer) {
				summerActive = true;
			}

			if (board.silenced && board.silenced[color]) {
				// Silenced: cannot cast spells on this turn
			} else if (canspell || (!canspell && summerActive)) {
				board.update();
				for (const spellName of board.chargedSpells[color]) {
					const info = CORE_SPELLS[spellName];
					if (!info || info.static) continue;

					if (info.ischarm) {
						if (board.chargedSpells[enemy].includes('Seal_of_Winter')) continue;
						if (baseSpellName(spellName) === 'Surge') {
							if (!candash) {
								actions.push(spellName);
								spellList.push(spellName);
							}
							continue;
						}
						if (baseSpellName(spellName) === 'Splash') {
							if (candash) {
								actions.push(spellName);
								spellList.push(spellName);
							}
							continue;
						}
						if (canspell || (!canspell && summerActive)) {
							actions.push(spellName);
							spellList.push(spellName);
						}
					} else {
						if (board.lock[color] === spellName) {
							if (board.chargedSpells[color].includes('Seal_of_Spring') && board.springlock[color] !== spellName) {
								actions.push(spellName);
								spellList.push(spellName);
							}
						} else {
							actions.push(spellName);
							spellList.push(spellName);
						}
					}
				}
			}

			actions.push('pass');
		}

		// Send action prompt
		const action = await this.getInput({
			type: 'message',
			message: canmove ? 'Choose where to move.' : String(actions),
			awaiting: 'action',
			actionlist: actions,
			moveoptions,
		});

		// Validate
		const nodeNames = Object.keys(board.stones);

		if (actions.includes('move') && nodeNames.includes(action)) {
			// Player clicked a node while 'move' was available (shortcut)
			await this._doMove(color, action, true);
			await this._takeTurn(color, false, candash, canspell, cansummer);
			return;
		}

		if (!actions.includes(action) && !nodeNames.includes(action)) {
			// Invalid — retry
			await this._takeTurn(color, canmove, candash, canspell, cansummer, extracast);
			return;
		}

		if (action === 'pass') {
			return;
		}

		if (action === 'dash') {
			const hasLightning = board.chargedSpells[color].includes('Seal_of_Lightning');
			await this._doDash(color, hasLightning);
			await this._takeTurn(color, canmove, false, canspell, cansummer);
			return;
		}

		if (spellList.includes(action)) {
			await this._castSpell(action, color);
			if (CORE_SPELLS[action] && CORE_SPELLS[action].extra_cast) {
				// Rapids: one more cast this turn (no dash). Seal of Summer's
				// window is spent only if THIS was the Summer cast.
				await this._takeTurn(color, false, candash, true, canspell ? cansummer : false, true);
			} else if (canspell) {
				await this._takeTurn(color, false, candash, false, cansummer);
			} else {
				await this._takeTurn(color, false, candash, false, false);
			}
			return;
		}
	}

	/**
	 * Providence: offer to place one banked stone, an ordinary adjacent soft
	 * or hard move (Seal of Wind's blink and the enemy Seal of Stone's
	 * soft-only rule apply to the regular move only). Skipping, or having no
	 * legal node, leaves the stone banked. Returns true iff the player ended
	 * the turn from this prompt.
	 */
	async _providenceStep(color) {
		const board = this.board;
		const moveoptions = getStandardMoveTargets(board, color, false);
		if (Object.keys(moveoptions).length === 0) {
			this.emit({ type: 'message', awaiting: null,
				message: 'No legal Providence placement: your banked stones stay banked.' });
			return false;
		}
		const bank = board.providenceBank[color];
		const action = await this.getInput({
			type: 'message',
			message: 'Providence: place a banked stone (' + bank + ' in bank), or skip.',
			awaiting: 'action',
			actionlist: ['providence', 'skip_providence', 'pass'],
			moveoptions,
		});
		if (action === 'pass') return true;
		if (action === 'skip_providence') return false;
		if (moveoptions[action]) {
			board.providenceBank[color]--;
			await this._doMove(color, action, false);
			return false;
		}
		return this._providenceStep(color);
	}

	async _doMove(color, nodeName, standardMove) {
		const board = this.board;
		const node = nodeName;
		const enemy = board.enemy(color);
		const hasWind = standardMove && board.chargedSpells[color].includes('Seal_of_Wind');

		// Check adjacency
		let adjacent = false;
		for (const nb of ADJACENCY[node]) {
			if (board.stones[nb] === color) { adjacent = true; break; }
		}

		if (board.stones[node] === color) {
			// Invalid - own stone
			return this._promptMove(color, standardMove);
		}
		// A Fissure wall is not a move target: clicking one used to fall
		// through every branch below and spend the move (or the dash's move)
		// without placing a stone (SigilBench v3 rules differential test).
		// The rejected click is also dropped from the turn transcript, so a
		// recorded game replays the same under a controller from before the
		// fix (which would have spent the move on it).
		if (board.stones[node] === DESTROYED && !this.legacyReplay) {
			const log = this._currentTurnActions;
			if (log.length && log[log.length - 1] === node) log.pop();
			return this._promptMove(color, standardMove);
		}

		// Seal of Stone (enemy-held): the opening move must be soft.
		if (violatesSealOfStone(board, color, node, standardMove)) {
			return this._promptMove(color, standardMove);
		}

		if (violatesBulwark(board, color, node)) {
			return this._promptMove(color, standardMove);
		}

		if (!adjacent && !hasWind) {
			return this._promptMove(color, standardMove);
		}

		if (!adjacent && hasWind) {
			// Blink move
			if (board.stones[node] === null) {
				board.stones[node] = color;
				this.emit({ type: 'new_stone_animation', color, node });
				board.lastPlay = node;
				board.lastPlayer = color;
				board.update();
				this.emit(board.getBoardStatePayload());
			} else if (board.stones[node] === enemy) {
				await doPushEnemy(board, node, color, this.getInput.bind(this), this.emit);
			}
			return;
		}

		if (board.stones[node] === null) {
			board.stones[node] = color;
			this.emit({ type: 'new_stone_animation', color, node });
			board.lastPlay = node;
			board.lastPlayer = color;
			board.update();
			this.emit(board.getBoardStatePayload());
		} else if (board.stones[node] === enemy) {
			await doPushEnemy(board, node, color, this.getInput.bind(this), this.emit);
		}
	}

	async _promptMove(color, standardMove) {
		const board = this.board;
		const moveoptions = getStandardMoveTargets(board, color, standardMove);

		const resp = await this.getInput({
			type: 'message', message: 'Choose where to move.',
			awaiting: 'node', moveoptions,
		});
		await this._doMove(color, resp, standardMove);
	}

	async _doDash(color, lightning) {
		const board = this.board;
		const enemy = board.enemy(color);

		this.emit({ type: 'message', message: (color === 'red' ? 'Red' : 'Blue') + ' dashes!', awaiting: null });

		// Seal of Autumn (held by the enemy) bars sacrificing stones that sit
		// on a spell sigil. Highlight only the eligible stones when restricted;
		// otherwise keep the classic "click any of your stones" prompt.
		const restricted = board.chargedSpells[enemy].includes('Seal_of_Autumn');
		const eligible = new Set(dashSacrificeOptions(board, color));
		const sacOptions = () => {
			if (!restricted) return {};
			const mo = {};
			for (const n of eligible) if (board.stones[n] === color) mo[n] = color;
			return mo;
		};
		const count = lightning ? 1 : 2;
		const firstMsg = lightning ? 'Choose a stone to sacrifice.' : 'Sacrifice two stones.';

		for (let i = 0; i < count; i++) {
			while (true) {
				const resp = await this.getInput({
					type: 'message', message: i === 0 ? firstMsg : '',
					awaiting: 'node', moveoptions: sacOptions(),
				});
				if (board.stones[resp] === color && eligible.has(resp)) {
					board.stones[resp] = null;
					if (board.lastPlay === resp) {
						board.lastPlay = null;
						board.lastPlayer = null;
					}
					board.update();
					this.emit(board.getBoardStatePayload());
					break;
				}
			}
		}

		// Move after dash
		await this._promptMove(color, false);
		board.update();
		this.emit(board.getBoardStatePayload());
	}

	async _castSpell(spellName, color) {
		const board = this.board;
		const info = CORE_SPELLS[spellName];
		const spellIdx = board.spellNames.indexOf(spellName);
		const posIdx = spellIdx + 1;
		const positionNodes = POSITIONS[posIdx];

		const pname = color[0].toUpperCase() + color.slice(1);
		this.emit({ type: 'message', message: pname + ' casts ' + displaySpellName(spellName), awaiting: null });

		// Sacrifice all stones in spell position (never clobber a wall: a
		// destroyed node stays destroyed even if it sits in this position).
		for (const n of positionNodes) {
			if (board.stones[n] === DESTROYED) continue;
			board.stones[n] = null;
			if (board.lastPlay === n) {
				board.lastPlay = null;
				board.lastPlayer = null;
			}
		}

		// Refill (non-charms only)
		if (!info.ischarm) {
			let refills = board.mana[color];
			// Lifesap (static): casting a 5-node spell grants a 2-stone refill.
			if (positionNodes.length === 5 && board.chargedSpells[color].includes('Lifesap')) {
				refills = Math.max(refills, 2);
			}
			if (refills > 0) {
				const emptyNodes = positionNodes.filter(n => board.stones[n] === null);
				if (refills >= emptyNodes.length) {
					// No degrees of freedom: fill every empty spell node and skip the prompt.
					for (const n of emptyNodes) { board.stones[n] = color; }
					board.update();
					this.emit(board.getBoardStatePayload());
					this.emit({ type: 'donerefilling', playercolor: color });
				} else {
					const msg = refills === 1
						? 'You get to keep 1 stone in ' + displaySpellName(spellName) + '.'
						: 'You get to keep ' + refills + ' stones in ' + displaySpellName(spellName) + '.';
					this.emit({ type: 'message', message: msg, awaiting: null });

					while (refills > 0) {
						// Send chooserefills event
						const refillPayload = { type: 'chooserefills', playercolor: color };
						for (const n of positionNodes) {
							if (board.stones[n] === null) {
								refillPayload[n] = 'True';
							}
						}
						this.emit(refillPayload);

						const resp = await this.getInput({
							type: 'message', message: 'Select a stone to keep:',
							awaiting: 'node', moveoptions: {},
						});

						if (!positionNodes.includes(resp)) {
							this.emit({ type: 'message', message: "That's not a node in your spell!", awaiting: null });
							continue;
						}
						if (board.stones[resp] !== null) {
							this.emit({ type: 'message', message: 'You already kept that stone!', awaiting: null });
							continue;
						}

						board.stones[resp] = color;
						refills--;
						board.update();
						this.emit(board.getBoardStatePayload());
					}

					this.emit({ type: 'donerefilling', playercolor: color });
				}
			}
		}

		board.update();
		this.emit(board.getBoardStatePayload());

		// Resolve spell effect
		const resolveType = info.resolve;
		if (resolveType && SpellResolvers[resolveType]) {
			await SpellResolvers[resolveType](board, color, spellName, this.getInput.bind(this), this.emit);
		}

		board.update();
		this.emit(board.getBoardStatePayload());

		// Lock management (non-charms only)
		if (!info.ischarm) {
			if (board.lock[color] === spellName) {
				board.springlock[color] = spellName;
				this.emit({ type: 'message', message: displaySpellName(spellName) + ' is Springlocked for ' + pname, awaiting: null });
			} else {
				board.lock[color] = spellName;
				board.springlock[color] = null;
			}
			if (!variantHasDeathmatch(board.variant)) board.spellCounter[color]++; // Deathmatch removes the counter
		}

		board.update();
		this.emit(board.getBoardStatePayload());
	}

	async _takeAITurn(color, ai) {
		const board = this.board;
		// Engine vs engine: a beat between turns, so a fast tier can be followed.
		if (this.ais) await this._delay(700);
		await this._untilResumed();
		// Free the worker for the real search. Ponder (if it was running)
		// exits at its next iterative-deepening boundary; its TT entries
		// remain in the shared MinimaxTT and are reused below.
		if (typeof ai.cancelPonder === 'function') {
			ai.cancelPonder();
		}
		this.emit({ type: 'ai_thinking_start', color });
		this.emit({ type: 'message', message: 'AI is thinking...', awaiting: null });
		await this._delay(300);

		const onProgress = (info) => {
			// info: { depth, score, timeMs, nodes, ttSize }
			this.emit({ type: 'ai_thinking_progress', color, ...info });
		};

		const turn = await ai.pickTurn(board, color, onProgress);
		this.emit({ type: 'ai_thinking_end', color });
		await this._untilResumed();
		// An AI that thought past its clock loses on time like anyone else;
		// its move is never applied.
		if (this._timeoutColor) throw new TimeoutError(this._timeoutColor);
		if (ai.lastMeta) {
			const turnNum = (board.turnCounter !== undefined ? board.turnCounter : board.turnNumber);
			this.emit({ type: 'ai_think_report', color, turnNumber: turnNum, turnCounter: turnNum, ...ai.lastMeta });
		}
		// AI turns record their SimActions (replayed via applyAITurn on
		// import) instead of an input-token transcript.
		this._lastTurnKind = 'sim';
		this._lastSimActions = (turn && turn.actions) ? turn.actions : [];
		await applyAITurn(board, turn, color, this.emit);
	}

	_eotTriggers(color) {
		const board = this.board;

		board.providenceOpen = false;
		if (board.silenced) board.silenced[color] = false;
		// Seal of Destruction end-of-turn effect
		if (sealOfDestructionBurn(board, color)) {
			this.emit({ type: 'message', message: 'DESTRUCTION BURNS!', awaiting: null });
		}

		// Check win conditions
		board.update();
		board.checkGameOver(color);
	}
}

class ResetError extends Error {
	constructor() { super('reset'); }
}

class ForfeitError extends Error {
	constructor() { super('forfeit'); }
}

/** A clock ran out: `color` is the side that flagged. */
class TimeoutError extends Error {
	constructor(color) { super('timeout'); this.color = color; }
}

// ---- GameController: game clock helpers ----
GameController.prototype._startClockTicks = function () {
	if (!this.clock || this._clockInterval) return;
	this._clockInterval = setInterval(() => this._tickClock(), 250);
};
GameController.prototype._stopClockTicks = function () {
	if (this._clockInterval) { clearInterval(this._clockInterval); this._clockInterval = null; }
};
GameController.prototype._emitClockTick = function () {
	if (!this.clock) return;
	const snap = this.clock.snapshot(Date.now());
	this.emit({ type: 'clock_tick', red: snap.red, blue: snap.blue, active: snap.active,
	            label: GameClock.label(this.clock), flagged: this._timeoutColor });
};
GameController.prototype._tickClock = function () {
	if (!this.clock) return;
	if (this.board && this.board.gameover) { this._stopClockTicks(); return; }
	this._emitClockTick();
	const f = this.clock.flagged(Date.now());
	if (f && !this._timeoutColor) {
		this._timeoutColor = f;
		// A human mid-prompt: unwind the pending input so the loop can end
		// the game (getInput throws TimeoutError). An AI mid-search is caught
		// when pickTurn returns.
		if (this._inputResolve) {
			const resolve = this._inputResolve;
			this._inputResolve = null;
			resolve('__timeout__');
		}
	}
};
