// Chess trainer: play against Stockfish in the browser.
// Browser port of chess_gui.py — chess.js handles the rules and PGN, and Stockfish runs
// as a WebAssembly UCI engine in Web Workers (vendor/, see README.md).

import { Chess, validateFen } from "./vendor/chess.js/chess.js";
import * as vision from "./vision.js";
import { TRAINING_GAMES } from "./training-games.js";

// Board colour themes: [light, dark]
const THEMES = {
  Green: ["#ebecd0", "#739552"],
  Brown: ["#f0d9b5", "#b58863"],
  Blue: ["#dee3e6", "#8ca2ad"],
  Gray: ["#e8e8e8", "#a0a0a0"],
};
const RIGHT_DRAG_ARROW = "#FFAB00A3";
const RIGHT_DRAG_ARROW_SHAPE = { shaftWidth: 0.225, headWidth: 0.52, headLength: 0.36, startOffset: 0.375 };
const RIGHT_CLICK_OVERLAY = "#EB6150CB";
const LAST_MOVE_OVERLAY = "#FFFF3380";
const LEGAL_MOVE_DOT = "#00000024";
const DRAG_HOVER_SQUARE = "#FFFFFFA6";
// const SUGGESTED_ARROW_SHAPE = { shaftWidth: 0.170, headWidth: 0.416, headLength: 0.288, startOffset: 0.375 };
const SUGGESTED_ARROW_SHAPE = { shaftWidth: 0.225, headWidth: 0.52, headLength: 0.36, startOffset: 0.375 };
const SUGGESTED_ARROW_BEST = "#D0000090";
const SUGGESTED_ARROW_CUTOFF = "#0000C010";
const EXPLORER_HOVER_ARROW = "#FFD000D0";  // Explorer: the engine move pointed at in the list
const SUGGESTED_MOVE_CUTOFF = 100;
const MAX_SUGGESTED_MOVES = 5;
// Shadow, when Lichess has games for the position: also show the most popular moves, enough of
// them to cover this share of the games, and outline each suggestion in black, from no outline
// for a move nobody played to SUGGESTED_OUTLINE_MAX of a square for one everybody played.
let SHADOW_POPULAR_SHARE = 0.9;
const SUGGESTED_OUTLINE_MAX = 0.06;
const STRAIGHT_KNIGHT_ARROW = true;
const EVAL_TIME_MS = 100;
const EXPLORER_LINES = 5;  // engine moves listed in Explorer mode
const TRAINING_ARROW = "#15781BD0";        // Training: the move the user is to type
const TRAINING_REPLY_DELAY_MS = 500;       // Training: pause before the other side's move
const TRAINING_INPUT = /^[a-hA-Z0-9x+#=-]$/;  // characters a move in SAN can contain (plus 0 for castling)
// Lichess Opening Explorer, for how often players chose each move (Explorer mode). Requests are
// sent one at a time, at least LICHESS_MIN_INTERVAL_MS apart (start to start).
let LICHESS_MIN_INTERVAL_MS = 250;
const LICHESS_EXPLORER_URL = "https://explorer.lichess.ovh/lichess";
const LICHESS_QUERY = {
  variant: "standard",
  speeds: "rapid",
  ratings: "1200,1400,1600,1800",  // rating bands starting at these: 1200–1999
  moves: "40",
  topGames: "0",
  recentGames: "0",
};
const LICHESS_RATE_LIMITED_PAUSE_MS = 60000;  // Lichess asks for a full minute after HTTP 429

// Piece images live in pieces/<set>/{w,b}{K,Q,R,B,N,P}.png (sets from lichess.org, see pieces/README.md).
const PIECE_SETS = ["alpha", "cardinal", "cburnett", "fresca", "maestro", "merida", "neo", "staunty"];
const UNICODE_SET = "unicode";
const DEFAULT_PIECE_SET = "neo";
// Solid glyphs are used as the piece body, outline glyphs as the border of white pieces.
// U+FE0E asks for the text (not emoji) presentation of the pawn.
const SOLID = { p: "♟︎", n: "♞", b: "♝", r: "♜", q: "♛", k: "♚" };
const OUTLINE = { p: "♙", n: "♘", b: "♗", r: "♖", q: "♕", k: "♔" };
const PIECE_NAMES = { k: "King", q: "Queen", r: "Rook", b: "Bishop", n: "Knight", p: "Pawn" };
const MATERIAL_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9 };
const MATERIAL_ORDER = ["q", "r", "b", "n", "p"];
const COMPUTER_MOVE_ANIMATION_DURATION = 150;
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

// Stockfish.js 19 builds (vendor/stockfish), with their .wasm sizes. Full is only fetched when chosen.
const ENGINES = {
  lite: { url: "vendor/stockfish/stockfish-19-lite-single.js", size: 1845971 },
  full: { url: "vendor/stockfish/stockfish-19-single.js", size: 99169054 },
};
const FULL_STRENGTH = { UCI_LimitStrength: false, "Skill Level": 20 };
const ELO_MIN = 1320, ELO_MAX = 3190;  // UCI_Elo range of Stockfish 19
const SETTINGS_KEY = "chess-trainer:settings";

const $ = id => document.getElementById(id);

/** Turn a white-POV engine score into [white share of the bar, label]. */
function scoreToBar(score) {
  if (score.type === "mate") return [score.value > 0 ? 1 : 0, `M${Math.abs(score.value)}`];
  const cp = score.value;
  return [1 / (1 + 10 ** (-cp / 400)), Math.abs(cp / 100).toFixed(1)];
}

function scoreInCentipawns(score) {
  if (score.type === "mate") return Math.sign(score.value) * (100000 - Math.abs(score.value) * 100);
  return score.value;
}

function suggestedArrowColor(gap) {
  const progress = Math.min(gap, SUGGESTED_MOVE_CUTOFF) / SUGGESTED_MOVE_CUTOFF;
  const channels = [1, 3, 5, 7].map(index => {
    const best = parseInt(SUGGESTED_ARROW_BEST.slice(index, index + 2), 16);
    const atLimit = parseInt(SUGGESTED_ARROW_CUTOFF.slice(index, index + 2), 16);
    return Math.round(best + (atLimit - best) * progress);
  });
  return `#${channels.map(channel => channel.toString(16).padStart(2, "0")).join("")}`;
}

function whitePov(score, turn) {
  if (!score) return null;
  return turn === "w" ? score : { type: score.type, value: -score.value };
}

// ------------------------------------------------------------- engine

/** A Stockfish Web Worker speaking UCI. Jobs run one at a time, like the locks in the desktop app. */
class Engine {
  /** url: the engine's .js file; wasm: promise of a URL for its .wasm (the worker starts once it resolves). */
  constructor(url, hash, wasm) {
    this.name = "Stockfish";
    this.listeners = new Set();
    this.ready = wasm.then(wasmUrl => this._start(url, wasmUrl, hash));
    this.chain = this.ready;
  }

  _start(url, wasmUrl, hash) {
    if (this.error) throw this.error;
    // Stockfish.js takes the location of its .wasm from the worker URL's hash.
    this.worker = new Worker(`${url}#${encodeURIComponent(wasmUrl)}`);
    this.worker.onmessage = e => {
      if (typeof e.data === "string") this.listeners.forEach(f => f(e.data));
    };
    this.worker.onerror = e => {
      e.preventDefault();
      this._fail(new Error(e.message || "could not load the engine"));
    };
    return this._init(hash);
  }

  _fail(error) {
    this.error ??= error;
    this.listeners.forEach(f => f(null));
  }

  terminate() {
    this.worker?.terminate();
    this._fail(new Error("engine closed"));
  }

  send(cmd) { this.worker?.postMessage(cmd); }

  /** Resolve with the first line starting with prefix; onLine sees every line until then. */
  waitFor(prefix, onLine) {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      const listener = line => {
        if (line === null) {
          this.listeners.delete(listener);
          reject(this.error);
          return;
        }
        onLine?.(line);
        if (line.startsWith(prefix)) {
          this.listeners.delete(listener);
          resolve(line);
        }
      };
      this.listeners.add(listener);
    });
  }

  async _init(hash) {
    const uciok = this.waitFor("uciok", line => {
      if (line.startsWith("id name ")) this.name = line.slice(8);
    });
    this.send("uci");
    await uciok;
    this.send(`setoption name Hash value ${hash}`);
    await this.isReady();
  }

  isReady() {
    const ok = this.waitFor("readyok");
    this.send("isready");
    return ok;
  }

  configure(options) {
    for (const [name, value] of Object.entries(options)) this.send(`setoption name ${name} value ${value}`);
  }

  /** Queue job(engine) behind the engine's other jobs. */
  run(job) {
    const result = this.chain.then(() => job(this));
    this.chain = result.catch(() => {});
    return result;
  }

  /** Search position {fen, moves} for movetime ms; returns {move, score} (score from side to move). */
  async go({ fen, moves }, movetime) {
    let score = null;
    const done = this.waitFor("bestmove", line => {
      const m = line.match(/^info .*\bscore (cp|mate) (-?\d+)/);
      if (m && !/\b(lower|upper)bound\b/.test(line)) score = { type: m[1], value: Number(m[2]) };
    });
    this.send(`position fen ${fen}${moves.length ? " moves " + moves.join(" ") : ""}`);
    this.send(`go movetime ${Math.round(movetime)}`);
    const best = (await done).split(" ")[1];
    return { move: best && best !== "(none)" ? best : null, score };
  }

  /** Search to the selected limits, calling onInfo({multipv, depth, score, pv}) as lines come in. */
  async analyse({ fen, moves }, { depth, movetime }, onInfo) {
    const done = this.waitFor("bestmove", line => {
      if (!line.startsWith("info ") || !line.includes(" pv ") || /\b(lower|upper)bound\b/.test(line)) return;
      const score = line.match(/\bscore (cp|mate) (-?\d+)/);
      if (!score) return;
      const field = name => Number((line.match(new RegExp(`\\b${name} (\\d+)`)) || [])[1] || 0);
      onInfo({
        multipv: field("multipv") || 1,
        depth: field("depth"),
        score: { type: score[1], value: Number(score[2]) },
        pv: line.split(" pv ")[1].trim().split(/\s+/),
      });
    });
    this.send(`position fen ${fen}${moves.length ? " moves " + moves.join(" ") : ""}`);
    const limits = [];
    if (depth) limits.push(`depth ${Math.round(depth)}`);
    if (movetime) limits.push(`movetime ${Math.round(movetime)}`);
    this.send(`go ${limits.join(" ")}`);
    const best = (await done).split(" ")[1];
    return best && best !== "(none)" ? best : null;
  }

  stop() { this.send("stop"); }

  newGame() {
    this.stop();
    this.run(e => { e.send("ucinewgame"); return e.isReady(); }).catch(() => {});
  }
}

// ---------------------------------------------------------------- state

const game = new Chess();
let userColor = "w";
let flipped = false;
let selected = null;     // square name of the selected piece
const markedSquares = new Set();
const markedArrows = [];
let suggestedMoves = [];
let shadowEvaluated = null;  // Shadow: {fen, arrows} for every move the engine scored, cutoff or not
let analysisRequest = 0;
let lastEngineRestart = -Infinity;
let computerMoveAnimation = null;
let drag = null;         // {x, y} pointer position (canvas pixels) while dragging
let dragStartedSelected = false;
let rightDrag = null;
const premoveQueue = [];
let thinking = false;
let evalInfo = [0.5, "0.0"];
let status = "";
let promoCancel = null;  // set while the promotion picker is open
let pieceImages = {};    // "wK" -> loaded HTMLImageElement
let mateImages = {};
// Bumped on new game / undo so results of searches already in flight are dropped.
let gen = 0;
let mode = "play";
let puzzleGoal = "win";
let puzzleStartFen = START_FEN;
let playStartFen = START_FEN;
let puzzleProgress = [];
let puzzleFinished = false;
let explorerLines = [];   // Explorer: Stockfish's top moves in the current position (see showExplorerLines)
let explorerHover = null; // index into explorerLines of the move pointed at, or null
let explorerDepth = 0;
let explorerSearching = false;
let explorerFen = null;   // the position explorerLines are for
const lichessStats = new Map();  // FEN -> {total, games: Map(SAN -> games)} from the Lichess explorer
const lichessFailed = new Map(); // FEN -> why it couldn't be fetched
let lichessWanted = null;        // FEN waiting to be fetched
let lichessBusy = false;         // a request is in flight
let lichessLastRequest = -Infinity;
let lichessPausedUntil = 0;
let lichessTimer = null;
let training = null;        // the loaded game: {title, white, black, startFen, moves, winner, ending}
let trainIndex = 0;         // the next ply of training.moves to play
let trainInput = "";        // what the user has typed for the current move
let trainError = "";
let trainMoveStart = 0;     // when the user's current move began (performance.now())
let trainMisses = 0;        // wrong entries for the current move
let trainTimes = [];        // the user's moves: {ply, san, ms, misses}
let trainFinished = false;
let lastTrainingPgn = null;
let shadowStream = null;
let shadowCaptureTimer = null;
let shadowSettling = false;        // a changed board is waiting to hold still: sample faster
let shadowBox = null;              // the board in the frame, {x, y, size} in frame pixels
let previousShadowFrame = null;    // thumbnail of the watched area at the last tick
let processedShadowFrame = null;   // thumbnail of the board as last read
let searchedShadowFrame = null;    // thumbnail of the last whole frame searched without finding a board
let shadowProcessing = false;
let lastBoardSearch = 0;           // when the last search of a whole frame found no board
let shadowVisionResult = null;
let shadowSquareColours = null;  // the colours of the last board read (vision.squareColours)
let shadowLastMove = null;         // {from, to}: the last move highlighted on the screen, shown on the board
let shadowManual = false;          // moves were made on the board: it no longer follows the screen
const SHADOW_MANUAL_LIGHTEN = 0.3; // squares are this much lighter while shadowManual
const SHADOW_FRAME_MAX = 2560;     // longest side of the frames analysed
const SHADOW_SEARCH_INTERVAL_MS = 1000;  // wait after a search that found no board
const SHADOW_STILL = 0.001;        // share of thumbnail pixels that may change between ticks while "still"
const SHADOW_CHANGED = 0.004;      // share that must differ from the last read for "the board changed"
const shadowCaptureCanvas = document.createElement("canvas");
const shadowCompareCanvas = document.createElement("canvas");
shadowCompareCanvas.width = shadowCompareCanvas.height = 96;
const moveSounds = Object.fromEntries(
  [
    ["normal", "move-self.mp3"],
    ["capture", "capture.mp3"],
    ["check", "move-check.mp3"],
    ["castle", "castle.mp3"],
    ["promotion", "promote.mp3"],
    ["checkmate", "game-end.webm"],
  ].map(([name, file]) => [name, new Audio(`sounds/${file}`)])
);

function playMoveSound(move) {
  let type = "normal";
  if (game.isCheckmate()) type = "checkmate";
  else if (move.promotion) type = "promotion";
  else if (move.san.startsWith("O-O")) type = "castle";
  else if (move.captured) type = "capture";
  else if (game.isCheck()) type = "check";
  const sound = moveSounds[type].cloneNode();
  sound.play().catch(() => {});
}

// Two engines: the opponent plays at the chosen strength; the coach runs
// evaluation and suggested-move searches at full strength.
let opponent = null;
let coach = null;

const ui = {
  canvas: $("board"),
  materialTop: $("materialTop"),
  materialBottom: $("materialBottom"),
  status: $("status"),
  engineName: $("engineName"),
  eval: $("eval"),
  evalWhite: $("evalWhite"),
  evalLabel: $("evalLabel"),
  moves: $("moves"),
  promo: $("promo"),
  promoBox: $("promoBox"),
  gameOver: $("gameOver"),
  gameOverTitle: $("gameOverTitle"),
  gameOverText: $("gameOverText"),
  gameOverRestart: $("gameOverRestart"),
  engine: $("engine"),
  thinkTime: $("thinkTime"),
  pieceSet: $("pieceSet"),
  theme: $("theme"),
  alwaysPromoteToQueen: $("alwaysPromoteToQueen"),
  endPuzzlesEarly: $("endPuzzlesEarly"),
  showEval: $("showEval"),
  showMoves: $("showMoves"),
  showSuggestedMoves: $("showSuggestedMoves"),
  showSuggestedAnnotations: $("showSuggestedAnnotations"),
  modePanel: $("modePanel"),
  playOptions: $("playOptions"),
  shadowOptions: $("shadowOptions"),
  tabPlay: $("tabPlay"),
  tabPuzzle: $("tabPuzzle"),
  tabShadow: $("tabShadow"),
  tabExplore: $("tabExplore"),
  tabTrain: $("tabTrain"),
  trainCard: $("trainCard"),
  trainTitle: $("trainTitle"),
  trainInput: $("trainInput"),
  trainError: $("trainError"),
  trainProgress: $("trainProgress"),
  trainStats: $("trainStats"),
  loadTrainGame: $("loadTrainGame"),
  randomTrainGame: $("randomTrainGame"),
  pgnDialog: $("pgnDialog"),
  pgnForm: $("pgnForm"),
  pgnText: $("pgnText"),
  pgnError: $("pgnError"),
  openSettings: $("openSettings"),
  settingsDialog: $("settingsDialog"),
  explorerCard: $("explorerCard"),
  explorerLines: $("explorerLines"),
  explorerInfo: $("explorerInfo"),
  explorerLichess: $("explorerLichess"),
  lichessToken: $("lichessToken"),
  shadowLichessOdds: $("shadowLichessOdds"),
  explorerTime: $("explorerTime"),
  explorerMaxDepth: $("explorerMaxDepth"),
  playAsRow: $("playAsRow"),
  puzzleOptions: $("puzzleOptions"),
  puzzleGoal: $("puzzleGoal"),
  puzzleProgressCard: $("puzzleProgressCard"),
  puzzleProgress: $("puzzleProgress"),
  puzzleProgressCount: $("puzzleProgressCount"),
  newGame: $("newGame"),
  watchWindow: $("watchWindow"),
  stopWatching: $("stopWatching"),
  shadowCapturePreview: $("shadowCapturePreview"),
  shadowProgress: $("shadowProgress"),
  shadowSteps: $("shadowSteps"),
  shadowFen: $("shadowFen"),
  shadowSaveFens: $("shadowSaveFens"),
  shadowSaveStatus: $("shadowSaveStatus"),
  shadowColourList: $("shadowColourList"),
  shadowConfidence: $("shadowConfidence"),
  shadowRestore: $("shadowRestore"),
  shadowBottomWhite: $("shadowBottomWhite"),
  shadowBottomBlack: $("shadowBottomBlack"),
  shadowTurnWhite: $("shadowTurnWhite"),
  shadowTurnBlack: $("shadowTurnBlack"),
  shadowDepth: $("shadowDepth"),
  shadowThinkTime: $("shadowThinkTime"),
  shadowSampleMs: $("shadowSampleMs"),
  shadowSettleMs: $("shadowSettleMs"),
  captureVideo: $("captureVideo"),
};
const ctx = ui.canvas.getContext("2d");
let sq = 0;  // square size in canvas pixels

const oppStrength = strengthControls("opp");

// ------------------------------------------------------------------- UI

function strengthControls(prefix) {
  const level = $(`${prefix}Level`), limit = $(`${prefix}Limit`), elo = $(`${prefix}Elo`), out = $(`${prefix}LevelOut`);
  const sync = () => {
    out.textContent = level.value;
    level.disabled = limit.checked;
    elo.disabled = !limit.checked;
  };
  level.addEventListener("input", sync);
  limit.addEventListener("change", sync);
  elo.addEventListener("change", () => {
    elo.value = Math.max(ELO_MIN, Math.min(ELO_MAX, parseInt(elo.value, 10) || 1500));
  });
  return { level, limit, elo, sync };
}

/** UCI options and a short label for a set of strength controls. */
function strengthOptions({ level, limit, elo }) {
  if (limit.checked) {
    const value = Math.max(ELO_MIN, Math.min(ELO_MAX, parseInt(elo.value, 10) || 1500));
    return [{ UCI_LimitStrength: true, UCI_Elo: value }, `Elo ${value}`];
  }
  return [{ UCI_LimitStrength: false, "Skill Level": Number(level.value) }, `level ${level.value}`];
}

function opponentLabel() {
  return `${opponent.name} (${strengthOptions(oppStrength)[1]})`;
}

function buildUi() {
  for (const name of [...PIECE_SETS, UNICODE_SET]) ui.pieceSet.add(new Option(name, name));
  for (const name of Object.keys(THEMES)) ui.theme.add(new Option(name, name));
  ui.pieceSet.value = DEFAULT_PIECE_SET;
  ui.theme.value = "Green";
  loadSettings();
  renderShadowColours();
  renderShadowConfidence();
  updateEvalVisibility();
  oppStrength.sync();

  ui.newGame.onclick = () => mode === "puzzle" ? restartPuzzle() : newGame();
  $("undo").onclick = undo;
  $("flip").onclick = flip;
  $("savePgn").onclick = savePgn;
  $("copyFen").onclick = () => copyText(game.fen(), "FEN copied to clipboard.");
  $("copyPgn").onclick = () => copyText(buildPgn(), "PGN copied to clipboard.");
  ui.tabPlay.onclick = () => selectMode("play");
  ui.tabPuzzle.onclick = () => selectMode("puzzle");
  ui.tabShadow.onclick = () => selectMode("shadow");
  ui.tabExplore.onclick = () => selectMode("explore");
  ui.tabTrain.onclick = () => selectMode("train");
  ui.randomTrainGame.onclick = e => {
    e.currentTarget.blur();  // so Enter goes to the move being typed, not this button
    startTraining(randomTrainingPgn());
  };
  ui.loadTrainGame.onclick = e => {
    e.currentTarget.blur();
    ui.pgnError.textContent = "";
    ui.pgnDialog.showModal();
    ui.pgnText.select();
  };
  ui.pgnForm.addEventListener("submit", e => {
    if (e.submitter?.value !== "load") return;
    e.preventDefault();  // stay open if the PGN can't be used
    try {
      const parsed = parseTrainingGame(ui.pgnText.value);
      ui.pgnDialog.close();
      startTraining(ui.pgnText.value, parsed);
    } catch (error) {
      ui.pgnError.textContent = error.message;
    }
  });
  ui.openSettings.onclick = () => ui.settingsDialog.showModal();
  ui.lichessToken.onchange = () => {
    lichessFailed.clear();
    if (lichessQueriesWanted()) requestLichessStats(game.fen());
  };
  ui.shadowLichessOdds.onchange = () => {
    if (mode !== "shadow") return;
    if (ui.shadowLichessOdds.checked) requestLichessStats(game.fen());
    else lichessWanted = null;
    redraw();
  };
  ui.settingsDialog.addEventListener("click", e => {
    // a click on the backdrop (outside the box) closes the dialog
    const r = ui.settingsDialog.getBoundingClientRect();
    if (e.target === ui.settingsDialog &&
        (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) {
      ui.settingsDialog.close();
    }
  });
  for (const input of [ui.explorerTime, ui.explorerMaxDepth]) {
    input.onchange = () => {
      if (mode === "explore") requestAnalysis();
    };
  }
  ui.explorerLines.addEventListener("mouseover", e => setExplorerHover(explorerLineIndex(e.target)));
  ui.explorerLines.addEventListener("mouseleave", () => setExplorerHover(null));
  ui.explorerLines.addEventListener("focusin", e => setExplorerHover(explorerLineIndex(e.target)));
  ui.explorerLines.addEventListener("focusout", () => setExplorerHover(null));
  ui.explorerLines.addEventListener("click", e => {
    const index = explorerLineIndex(e.target);
    if (index !== null) playExplorerLine(index);
  });
  ui.watchWindow.onclick = chooseWatchWindow;
  ui.stopWatching.onclick = stopWatching;
  ui.shadowRestore.onclick = restoreShadowPosition;
  ui.shadowSaveFens.onchange = onShadowSaveFens;
  for (const input of [ui.shadowBottomWhite, ui.shadowBottomBlack, ui.shadowTurnWhite, ui.shadowTurnBlack]) {
    input.onchange = applyShadowOptions;
  }
  for (const input of [ui.shadowDepth, ui.shadowThinkTime]) {
    input.onchange = () => {
      if (mode === "shadow") requestAnalysis();
    };
  }
  ui.puzzleGoal.onchange = () => {
    puzzleGoal = ui.puzzleGoal.value;
    puzzleProgress = [];
    renderPuzzleProgress();
    restartPuzzle();
  };
  ui.pieceSet.onchange = loadPieceImages;
  ui.theme.onchange = redraw;
  ui.showMoves.onchange = redraw;
  ui.showSuggestedAnnotations.onchange = redraw;
  ui.showSuggestedMoves.onchange = () => {
    // Explorer already has the moves; don't restart its (possibly long) search.
    if (mode === "explore") showExplorerSuggestions();
    else requestAnalysis();
  };
  ui.showEval.onchange = onShowEval;
  ui.endPuzzlesEarly.onchange = () => {
    if (mode === "puzzle") requestAnalysis();
  };
  ui.gameOver.addEventListener("close", () => {
    if (ui.gameOver.returnValue === "new") newGame();
    else if (ui.gameOver.returnValue === "restart") restartPuzzle();
  });
  document.querySelector(".panel").addEventListener("change", saveSettings);
  ui.settingsDialog.addEventListener("change", saveSettings);

  ui.canvas.addEventListener("pointerdown", onPress);
  ui.canvas.addEventListener("pointermove", onMotion);
  ui.canvas.addEventListener("pointerup", onRelease);
  ui.canvas.addEventListener("contextmenu", onContextMenu);
  ui.canvas.parentElement.addEventListener("wheel", e => e.preventDefault(), { passive: false });
  ui.engine.onchange = switchEngine;
  document.addEventListener("keydown", onKey);
  new ResizeObserver(resizeBoard).observe(ui.canvas);
  updateModeUi();
  renderPuzzleProgress();
  loadMateImages();
  startEngines();
}

function updateModeUi() {
  const isPuzzle = mode === "puzzle";
  const isShadow = mode === "shadow";
  const isExplore = mode === "explore";
  const isTrain = mode === "train";
  ui.tabTrain.setAttribute("aria-selected", String(isTrain));
  ui.trainCard.hidden = !isTrain;
  $("undo").disabled = isTrain;
  ui.tabPlay.setAttribute("aria-selected", String(mode === "play"));
  ui.tabPuzzle.setAttribute("aria-selected", String(isPuzzle));
  ui.tabExplore.setAttribute("aria-selected", String(isExplore));
  ui.tabShadow.setAttribute("aria-selected", String(isShadow));
  ui.modePanel.setAttribute("aria-labelledby", { puzzle: "tabPuzzle", shadow: "tabShadow", explore: "tabExplore", train: "tabTrain" }[mode] || "tabPlay");
  ui.playOptions.hidden = isShadow;
  ui.explorerCard.hidden = !isExplore;
  ui.playAsRow.hidden = isExplore || isTrain;
  ui.shadowOptions.hidden = !isShadow;
  ui.puzzleOptions.hidden = !isPuzzle;
  ui.puzzleProgressCard.hidden = !isPuzzle;
  ui.newGame.textContent = isPuzzle ? "Restart puzzle" : isShadow ? "Reset board" : isTrain ? "Restart game" : "New game";
  ui.puzzleGoal.value = puzzleGoal;
  updateEvalVisibility();
}

function selectMode(nextMode) {
  if (mode === nextMode) return;
  const leavingShadow = mode === "shadow" && nextMode !== "shadow";
  if (leavingShadow) stopWatching();
  if (mode === "explore") {
    coach?.stop();  // don't make the next mode wait for a long Explorer search
    explorerLines = [];
    explorerHover = null;
    lichessWanted = null;
  }
  if (mode === "shadow") lichessWanted = null;
  mode = nextMode;
  updateModeUi();
  newGame(mode === "puzzle" ? puzzleStartFen : mode === "shadow" ? START_FEN : playStartFen);
}

// ------------------------------------------------------------- shadow
//
// Shadow mode is a state machine:
//
//   idle ─▶ searching ─▶ detecting ─▶ finding ─▶ suggested
//              ▲  (board located)  (position  (Stockfish
//              │                    read)      done)  │
//              └──── the board changes on screen ◀────┘
//
//   idle       not watching
//   searching  waiting for the board to stop changing, then locating it in the frame
//   detecting  classifying the 64 squares
//   finding    Stockfish is searching the position
//   suggested  the arrows on the board are Stockfish's final suggestions
//   error      the board could not be read, the pieces don't form a legal position, or Stockfish
//              failed; left like the other states when the board changes or an option is changed
//
// Each state lists the states it may move to. Events that arrive late (a search finishing after
// the board has changed again, say) ask for a transition the state does not allow and are ignored.

const SHADOW_STATES = {
  idle: { label: "Not watching", step: -1, next: ["idle", "searching"] },
  searching: { label: "Searching for board", step: 0, next: ["searching", "detecting", "error", "idle"] },
  detecting: { label: "Detecting pieces", step: 1, next: ["searching", "detecting", "finding", "suggested", "error", "idle"] },
  finding: { label: "Finding moves", step: 2, next: ["searching", "detecting", "finding", "suggested", "error", "idle"] },
  suggested: { label: "Moves suggested", step: 3, next: ["searching", "detecting", "finding", "suggested", "error", "idle"] },
  error: { label: "Problem", step: -1, next: ["searching", "detecting", "finding", "suggested", "error", "idle"] },
};
const SHADOW_STEPS = ["searching", "detecting", "finding", "suggested"];
let shadowState = "idle";
let shadowErrorStep = 0;    // the step that failed, while in "error"
let shadowNotes = "";       // remarks about the position read (side to move changed, unsure squares)
let shadowAnalysis = null;  // the latest Shadow search: {request, fen, done, detail}

/** Move to `next` if the current state allows it; returns whether it did. */
function setShadowState(next, detail = "") {
  if (!SHADOW_STATES[shadowState].next.includes(next)) return false;
  if (next === "error" && shadowState !== "error") shadowErrorStep = Math.max(0, SHADOW_STATES[shadowState].step);
  trackSuggestedPosition(next);
  shadowState = next;
  renderShadowState(detail);
  return true;
}

function renderShadowState(detail) {
  const state = SHADOW_STATES[shadowState];
  const step = shadowState === "error" ? shadowErrorStep : state.step;
  ui.shadowProgress.dataset.state = shadowState;
  [...ui.shadowSteps.children].forEach((item, i) => {
    item.className = i < step ? "done" : i === step ? (shadowState === "error" ? "failed" : "active") : "";
  });
  // No status text under the steps: the state and its detail are the steps' tooltip.
  const label = shadowState === "error"
    ? `Stopped at: ${SHADOW_STATES[SHADOW_STEPS[step]].label}`
    : shadowState === "idle" ? state.label : `${state.label} (${step + 1}/4)`;
  ui.shadowProgress.title = detail ? `${label}: ${detail}` : label;
}

/** Called by requestAnalysis() when a Shadow search starts. */
function shadowAnalysisStarted(request, fen) {
  shadowAnalysis = { request, fen, done: false, detail: "" };
  setShadowState("finding", `Stockfish is searching (depth ${ui.shadowDepth.value}, up to ${ui.shadowThinkTime.value} s).${noteText()}`);
}

/** Called by requestAnalysis() when a Shadow search has its final suggestions. */
function shadowAnalysisFinished(request, fen, detail) {
  if (shadowAnalysis?.request !== request) shadowAnalysis = { request, fen };
  shadowAnalysis.done = true;
  shadowAnalysis.detail = detail;
  setShadowState("suggested", `${detail}${noteText()}`);
}

function shadowAnalysisFailed(request, error) {
  if (shadowAnalysis?.request !== request) return;
  setShadowState("error", `Stockfish could not search this position: ${error?.message || error}`);
}

function noteText() {
  return shadowNotes ? ` ${shadowNotes}` : "";
}

async function chooseWatchWindow() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    setShadowState("idle", "Screen sharing is not available in this browser or context.");
    setStatus("Screen sharing is not available in this browser or context.");
    return;
  }
  ui.watchWindow.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { cursor: "never" },
      audio: false,
    });
    if (mode !== "shadow") {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    shadowStream = stream;
    ui.captureVideo.srcObject = stream;
    await ui.captureVideo.play();
    resetShadowTracking();
    setShadowManual(false);
    shadowVisionResult = null;
    shadowSquareColours = null;
    renderShadowColours();
    renderShadowConfidence();
    shadowNotes = "";
    ui.shadowFen.textContent = "—";
    ui.watchWindow.hidden = true;
    ui.stopWatching.hidden = false;
    ui.shadowCapturePreview.hidden = true;
    setShadowState("searching", "Looking for a chessboard in the shared screen…");
    stream.getVideoTracks().forEach(track => track.addEventListener("ended", stopWatching, { once: true }));
    startShadowCapture();
  } catch (error) {
    if (shadowStream) stopWatching();
    setShadowState("idle", `Could not start screen sharing: ${error.message || error}`);
    setStatus(`Could not start screen sharing: ${error.message || error}`);
  } finally {
    ui.watchWindow.disabled = false;
  }
}

/** Forget where the board was and what was last read, e.g. when the shared window changes size. */
function resetShadowTracking() {
  shadowBox = null;
  previousShadowFrame = null;
  processedShadowFrame = null;
  searchedShadowFrame = null;
  lastBoardSearch = 0;
}

function stopWatching() {
  if (shadowCaptureTimer !== null) clearTimeout(shadowCaptureTimer);
  shadowCaptureTimer = null;
  shadowSettling = false;
  shadowStream?.getTracks().forEach(track => track.stop());
  shadowStream = null;
  ui.captureVideo.srcObject = null;
  resetShadowTracking();
  ui.watchWindow.hidden = false;
  ui.stopWatching.hidden = true;
  setShadowState("idle", "Screen watching stopped.");
  if (mode === "shadow") setStatus("Screen watching stopped.");
}

function startShadowCapture() {
  if (!shadowStream || mode !== "shadow") return;
  setStatus("Watching the shared screen. Looking for a chessboard…");
  scheduleShadowCapture();
}

/**
 * Sample the shared screen again after the interval set in Settings: "Screen sample interval",
 * or the shorter "While settling" one while a changed board is waiting to hold still.
 */
function scheduleShadowCapture() {
  const interval = input => {
    const value = Number(input.value);
    return Number.isFinite(value) ? Math.min(2000, Math.max(20, value)) : Number(input.defaultValue);
  };
  shadowCaptureTimer = setTimeout(() => {
    shadowCaptureTimer = null;
    if (!shadowStream || mode !== "shadow") return;
    captureShadowFrame();
    scheduleShadowCapture();
  }, interval(shadowSettling ? ui.shadowSettleMs : ui.shadowSampleMs));
}

/**
 * Every tick, compare a thumbnail of the watched area (the board, or the whole frame until a
 * board is found) with the last one and with the one last read. Until a board is found, the
 * frame is searched for one right away, still or not (but not within a second of a search that
 * found none). Once found, a change from what was read puts Shadow back to "detecting" (the board
 * is not searched for again), and once the board holds still, it is read where it was.
 */
function captureShadowFrame() {
  const video = ui.captureVideo;
  if (!shadowStream || shadowProcessing || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  const { videoWidth, videoHeight } = video;
  if (!videoWidth || !videoHeight) return;
  const scale = Math.min(1, SHADOW_FRAME_MAX / Math.max(videoWidth, videoHeight));
  const width = Math.round(videoWidth * scale), height = Math.round(videoHeight * scale);
  if (shadowCaptureCanvas.width !== width || shadowCaptureCanvas.height !== height) {
    shadowCaptureCanvas.width = width;
    shadowCaptureCanvas.height = height;
    if (shadowBox) setShadowState("searching", "The shared window changed size. Looking for the board again…");
    resetShadowTracking();
  }
  // The canvas keeps this frame until the next tick; ticks are skipped while it is being read.
  const context = shadowCaptureCanvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(video, 0, 0, width, height);
  const thumb = shadowThumbnail(shadowBox);
  const change = previousShadowFrame ? frameDifference(previousShadowFrame, thumb) : null;
  const stable = change !== null && change < SHADOW_STILL;
  previousShadowFrame = thumb;
  shadowSettling = false;
  if (shadowManual) return;  // the board shows the user's own moves: don't follow the screen

  if (!shadowBox) {
    // Searching a whole frame takes a while: not twice for the same picture, and not within a
    // second of a search that found no board.
    if (searchedShadowFrame && frameDifference(searchedShadowFrame, thumb) <= SHADOW_CHANGED) return;
    if (performance.now() - lastBoardSearch < SHADOW_SEARCH_INTERVAL_MS) return;
    processShadowCapture(context.getImageData(0, 0, width, height));
    return;
  }
  if (shadowState !== "searching" && shadowState !== "detecting") {
    if (!processedShadowFrame || frameDifference(processedShadowFrame, thumb) <= SHADOW_CHANGED) return;
    setShadowState("detecting", "The board changed. Waiting for it to settle…");
  }
  if (!stable) {
    setShadowState("detecting", "Waiting for the board to settle…");
    shadowSettling = true;
    return;
  }
  processShadowCapture(context.getImageData(0, 0, width, height));
}

async function processShadowCapture(image) {
  const stream = shadowStream;
  if (!stream || mode !== "shadow") return;
  shadowProcessing = true;
  const onProgress = () => {
    if (shadowStream === stream) setShadowState("detecting", "Classifying the 64 squares…");
  };
  try {
    let result = null;
    let searchNote = "Looking for a chessboard in the shared screen…";
    if (shadowBox) {
      // The board was read before: read it where it was, without searching the frame. Only if it
      // isn't there any more (or its square colours can't be told apart) is the frame searched.
      setShadowState("detecting", "Reading the board…");
      result = await vision.analyzeFrame(image, shadowBox, onProgress);
      if (shadowStream !== stream || mode !== "shadow") return;
      if (!result.lost) {
        result.colours = readSquareColours(result);
        if (!result.colours.light || !result.colours.dark) result = { lost: true };
      }
      if (result.lost) {
        shadowBox = null;
        result = null;
        searchNote = "The board isn't where it was. Looking for it again…";
        // The canvas still holds this frame: the ticks wait while it is being read.
        const { width, height } = shadowCaptureCanvas;
        image = shadowCaptureCanvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, width, height);
      }
    }
    if (!result) {
      setShadowState("searching", searchNote);
      result = await vision.analyzeFrame(image, null, onProgress);
      if (shadowStream !== stream || mode !== "shadow") return;
    }
    if (!result.box) {
      lastBoardSearch = performance.now();
      shadowBox = null;
      processedShadowFrame = null;
      previousShadowFrame = searchedShadowFrame = shadowThumbnail(null);
      drawShadowPreview(null);
      setShadowState("searching", "No chessboard found in the shared screen yet. Make sure the whole board is visible.");
      setStatus("Watching the shared screen. Looking for a chessboard…");
      return;
    }
    shadowBox = result.box;
    previousShadowFrame = processedShadowFrame = shadowThumbnail(shadowBox);
    drawShadowPreview(result.box);
    if (result.searched) {
      // A board just found (step 1, searching): work out which side is on the bottom. The choice
      // can still be changed by hand for this board, and is kept while the board stays put.
      const bottom = bottomSideFromPieces(result.grid);
      if (bottom) (bottom === "w" ? ui.shadowBottomWhite : ui.shadowBottomBlack).checked = true;
    }
    shadowSquareColours = result.colours ?? readSquareColours(result);
    renderShadowColours();
    result.lastMove = lastMoveFromHighlight(result, shadowSquareColours);
    result.startPosition = !result.lastMove &&
      vision.placementFen(result.grid, ui.shadowBottomBlack.checked) === START_FEN.split(" ")[0];
    if (result.lastMove) {
      // The side that didn't make the highlighted move is to move. Set the choice in the panel,
      // which can still be changed by hand for this board.
      (result.lastMove.mover === "w" ? ui.shadowTurnBlack : ui.shadowTurnWhite).checked = true;
    } else if (result.startPosition) {
      ui.shadowTurnWhite.checked = true;  // no move made yet: White starts
    }
    shadowVisionResult = result;
    renderShadowConfidence();
    if (!shadowManual) showShadowPosition(result);  // else kept for Restore
  } catch (error) {
    if (shadowStream !== stream || mode !== "shadow") return;
    if (!shadowBox) lastBoardSearch = performance.now();  // wait before searching again
    previousShadowFrame = processedShadowFrame = shadowThumbnail(shadowBox);
    const message = error.message || String(error);
    setShadowState("error", `Could not read the board: ${message}`);
    setStatus(`Shadow could not read this board: ${message}`);
  } finally {
    shadowProcessing = false;
  }
}

/** 96 × 96 thumbnail of the analysed frame: the board's box, or the whole frame. */
function shadowThumbnail(box) {
  const source = shadowCaptureCanvas;
  const [sx, sy, sw, sh] = box ? [box.x, box.y, box.size, box.size] : [0, 0, source.width, source.height];
  const context = shadowCompareCanvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(source, sx, sy, sw, sh, 0, 0, 96, 96);
  return context.getImageData(0, 0, 96, 96).data;
}

/** Show the board just read (or, with no board, the whole analysed frame) in the panel. */
function drawShadowPreview(box) {
  const source = shadowCaptureCanvas;
  const [sx, sy, sw, sh] = box ? [box.x, box.y, box.size, box.size] : [0, 0, source.width, source.height];
  const scale = Math.min(1, 320 / Math.max(sw, sh));
  const preview = ui.shadowCapturePreview;
  const width = Math.max(1, Math.round(sw * scale)), height = Math.max(1, Math.round(sh * scale));
  if (preview.width !== width || preview.height !== height) {
    preview.width = width;
    preview.height = height;
  }
  const context = preview.getContext("2d");
  context.fillStyle = "#171614";
  context.fillRect(0, 0, width, height);
  context.imageSmoothingQuality = "high";
  context.drawImage(source, sx, sy, sw, sh, 0, 0, width, height);
  preview.hidden = false;
}

/** Share of pixels (0..1) that differ clearly between two thumbnails. */
function frameDifference(previous, current) {
  let changed = 0;
  for (let i = 0; i < current.length; i += 4) {
    if (Math.max(
      Math.abs(previous[i] - current[i]),
      Math.abs(previous[i + 1] - current[i + 1]),
      Math.abs(previous[i + 2] - current[i + 2])
    ) > 14) changed++;
  }
  return changed / (current.length / 4);
}

function applyShadowOptions() {
  renderShadowConfidence();  // its square name depends on the side on the bottom
  if (shadowManual) {
    // The board holds the user's moves; only turn it to the side chosen for the bottom.
    flipped = ui.shadowBottomBlack.checked;
    redraw();
    updateMaterialDisplay();
    return;
  }
  if (shadowVisionResult) showShadowPosition(shadowVisionResult);
}

/**
 * Enter or leave the state where the board shows moves made on it rather than the watched
 * screen: screen updates are paused, the squares are lighter, and Restore is offered.
 */
function setShadowManual(on) {
  if (shadowManual === on) return;
  shadowManual = on;
  ui.shadowRestore.hidden = !on;
  shadowNotes = on ? "Showing your moves; the screen is not being followed. Restore goes back to it." : "";
  redraw();
}

/** Restore: back to the position last read from the screen, and follow the screen again. */
function restoreShadowPosition() {
  if (mode !== "shadow") return;
  setShadowManual(false);
  if (!shadowVisionResult) {
    newGame(START_FEN);
    return;
  }
  showShadowPosition(shadowVisionResult, true);
}

/**
 * Castling rights a screenshot can suggest: a king on its starting square may castle towards each
 * rook still on its starting square. ("-" when none.)
 */
function castlingRights(placement) {
  const ranks = placement.split("/").map(rank => rank.replace(/\d/g, n => ".".repeat(Number(n))));
  const [eighth, first] = [ranks[0], ranks[7]];
  let rights = "";
  if (first[4] === "K") rights += (first[7] === "R" ? "K" : "") + (first[0] === "R" ? "Q" : "");
  if (eighth[4] === "k") rights += (eighth[7] === "r" ? "k" : "") + (eighth[0] === "r" ? "q" : "");
  return rights || "-";
}

/**
 * The board's square colours as read from the frame (vision.squareColours), which the board is
 * still in: shadowCaptureCanvas keeps the frame until the reading finishes.
 */
function readSquareColours(result) {
  const { x, y, size } = result.box;
  const box = { x: Math.round(x), y: Math.round(y), size: Math.round(size) };
  const context = shadowCaptureCanvas.getContext("2d", { willReadFrequently: true });
  const image = context.getImageData(box.x, box.y, box.size, box.size);
  return vision.squareColours(image, { x: 0, y: 0, size: box.size }, result.grid);
}

/**
 * The last move as the board shows it: when two squares have the last-move highlight (see
 * vision.squareColours) and the pieces on them are all one colour, {mover, squares}: the side
 * that moved and the two squares as displayed ([row, col]). Otherwise null.
 */
function lastMoveFromHighlight(result, colours) {
  const squares = colours.lastMove;
  if (!squares) return null;
  const sides = new Set(squares.map(([row, col]) => result.grid[row][col]).filter(Boolean).map(code => code[0]));
  return sides.size === 1 ? { mover: [...sides][0], squares } : null;
}

/**
 * The Shadow panel's square colours from the last board read, on one line: "Colors:" then swatches for the light squares, the dark squares and the last-move
 * overlay, each with its colour in hex (#RRGGBB, or #RRGGBBAA for the overlay) as a tooltip; a red
 * ✕ for each colour that was not found.
 */
function renderShadowColours() {
  const colours = shadowSquareColours;
  const hex = values => "#" + values.map(v => v.toString(16).padStart(2, "0")).join("").toUpperCase();
  const highlight = colours?.highlight;
  const overlayHex = highlight && hex([...highlight.rgb, Math.round(highlight.alpha * 255)]);
  const swatches = [
    ["Light squares", colours?.light && { background: hex(colours.light), text: hex(colours.light) }],
    ["Dark squares", colours?.dark && { background: hex(colours.dark), text: hex(colours.dark) }],
    ["Last move", highlight && {
      // The overlay painted over a light square (left half) and a dark one (right half).
      background: `linear-gradient(${overlayHex}, ${overlayHex}), ` +
        `linear-gradient(90deg, ${hex(colours.light)} 50%, ${hex(colours.dark)} 50%)`,
      text: overlayHex,
    }],
  ].map(([label, found]) => {
    const swatch = document.createElement("span");
    swatch.setAttribute("role", "img");
    if (found) {
      swatch.className = "shadow-swatch";
      swatch.style.background = found.background;
      swatch.title = found.text;
      swatch.setAttribute("aria-label", `${label}: ${found.text}`);
    } else {
      swatch.className = "shadow-swatch missing";
      swatch.textContent = "✕";
      swatch.title = `${label}: not found`;
      swatch.setAttribute("aria-label", `${label}: not found`);
    }
    return swatch;
  });
  ui.shadowColourList.replaceChildren("Colors:", ...swatches);
}

/**
 * The Shadow panel's confidence line: the lowest probability the classifier gave any square of
 * the last board read, and that square, named with the side on the bottom chosen in the panel
 * ("Confidence: 77% (A4)"). Squares skipped as plainly empty count as 100%.
 */
function renderShadowConfidence() {
  const confidence = shadowVisionResult?.confidence;
  if (!confidence) {
    ui.shadowConfidence.textContent = "Confidence: —";
    return;
  }
  let lowest = null;
  confidence.forEach((cells, row) => cells.forEach((value, col) => {
    if (!lowest || value < lowest.value) lowest = { value, row, col };
  }));
  const square = displayedSquareName([lowest.row, lowest.col], ui.shadowBottomBlack.checked ? "b" : "w");
  // Rounded down, so a square that isn't certain never shows as 100%.
  ui.shadowConfidence.textContent = `Confidence: ${Math.floor(lowest.value * 100)}% (${square.toUpperCase()})`;
}

/** Weights for bottomSideFromPieces: the king and pawns say most about which side a player sits on. */
const ORIENTATION_WEIGHTS = { k: 10, p: 3, q: 1, r: 1, b: 1, n: 1 };

/**
 * Which side is on the bottom of a board as displayed (grid row 0 at the top), from where the pieces
 * stand: each side's weighted average rank as displayed (1 at the bottom, 8 at the top); the side
 * whose pieces sit higher is on top. "w", "b", or null when it can't tell (a side missing, or a tie).
 */
function bottomSideFromPieces(grid) {
  const sum = { w: 0, b: 0 }, weight = { w: 0, b: 0 };
  grid.forEach((cells, row) => cells.forEach(code => {
    if (!code) return;
    const w = ORIENTATION_WEIGHTS[code[1].toLowerCase()] ?? 1;
    sum[code[0]] += w * (8 - row);
    weight[code[0]] += w;
  }));
  if (!weight.w || !weight.b) return null;
  const white = sum.w / weight.w, black = sum.b / weight.b;
  if (white === black) return null;
  return white > black ? "b" : "w";  // White higher up: White is on top, Black on the bottom
}

/** The name of a square as displayed ([row, col], row 0 at the top), e.g. "e4". */
function displayedSquareName([row, col], bottom) {
  return bottom === "w" ? "abcdefgh"[col] + (8 - row) : "hgfedcba"[col] + (row + 1);
}

/**
 * The position for what was read, with the bottom side and side to move chosen in the panel:
 * {fen, turn, bottom, note}, or {fen, error} when it is not a legal position.
 */
function shadowPosition(result) {
  const bottom = ui.shadowBottomBlack.checked ? "b" : "w";
  let turn = ui.shadowTurnBlack.checked ? "b" : "w";
  const placement = vision.placementFen(result.grid, bottom === "b");
  const enPassant = enPassantTarget(placement, result.lastMove, bottom);
  // The en passant square only stands when the side that didn't make the pawn move is to move.
  const fenFor = side =>
    `${placement} ${side} ${castlingRights(placement)} ${side !== result.lastMove?.mover && enPassant || "-"} 0 1`;
  const { ok, error } = validateFen(fenFor(turn));
  if (!ok) return { fen: fenFor(turn), error: error.replace(/^Invalid FEN: /, "") };
  // The side not to move can't be in check (and Stockfish crashes on such a position), so a side
  // in check is the side to move.
  const other = turn === "w" ? "b" : "w";
  let note = "";
  if (result.lastMove && result.lastMove.mover !== turn) {
    const [a, b] = result.lastMove.squares.map(square => displayedSquareName(square, bottom));
    note = `Last move highlighted (${a}, ${b}): ${turn === "w" ? "White" : "Black"} to move.`;
  } else if (result.startPosition && turn === "w") {
    note = "Starting position: White to move.";
  }
  if (sideNotToMoveInCheck(fenFor(turn))) {
    if (sideNotToMoveInCheck(fenFor(other))) return { fen: fenFor(turn), error: "both kings are in check" };
    turn = other;
    note = `${turn === "w" ? "White" : "Black"} is in check, so it is ${turn === "w" ? "White" : "Black"} to move.`;
  }
  return { fen: fenFor(turn), turn, bottom, note };
}

/**
 * The en passant target square for the highlighted last move, when it was a pawn's two-square
 * advance: its from-square (on its second rank) is now empty and the to-square, two squares on in
 * the same file, holds that side's pawn. E.g. "e3" after e2–e4. null otherwise.
 */
function enPassantTarget(placement, lastMove, bottom) {
  if (!lastMove) return null;
  const pieceAt = square => {
    const row = placement.split("/")[8 - Number(square[1])].replace(/\d/g, n => ".".repeat(n));
    return row["abcdefgh".indexOf(square[0])];
  };
  const pawn = lastMove.mover === "w" ? "P" : "p";
  const [start, skipped, end] = lastMove.mover === "w" ? ["2", "3", "4"] : ["7", "6", "5"];
  const [a, b] = lastMove.squares.map(square => displayedSquareName(square, bottom));
  for (const [from, to] of [[a, b], [b, a]]) {
    if (from[0] === to[0] && from[1] === start && to[1] === end && pieceAt(from) === "." && pieceAt(to) === pawn) {
      return from[0] + skipped;
    }
  }
  return null;
}

/** Show a position read from the screen (`reload`: even if the board already has that FEN). */
function showShadowPosition(result, reload = false) {
  const position = shadowPosition(result);
  // Highlight the last move the screen shows, if it agrees with the side to move.
  const highlighted = !position.error && result.lastMove && result.lastMove.mover !== position.turn;
  const [from, to] = highlighted ? result.lastMove.squares.map(square => displayedSquareName(square, position.bottom)) : [];
  shadowLastMove = highlighted ? { from, to } : null;
  ui.shadowFen.textContent = position.fen;
  if (position.error) {
    shadowNotes = "";
    setShadowState("error", `The pieces read don't form a legal position (${position.error}). Check the side on bottom, or that the whole board is visible.`);
    setStatus(`Shadow could not use this position: ${position.error}.`);
    return;
  }
  const uncertain = result.confidence.flat().filter(confidence => confidence < 0.55).length;
  shadowNotes = [position.note, uncertain ? `${uncertain} square${uncertain === 1 ? "" : "s"} had low confidence.` : ""]
    .filter(Boolean).join(" ");
  try {
    userColor = position.turn;
    flipped = position.bottom === "b";
    if (reload || game.fen() !== position.fen) {
      gen++;
      thinking = false;
      opponent.stop();
      premoveQueue.length = 0;
      selected = null;
      game.load(position.fen);
      afterPositionChange();  // starts the search: "finding"
    } else {
      redraw();
      if (shadowAnalysis?.fen !== position.fen) requestAnalysis();
      else if (shadowAnalysis.done) setShadowState("suggested", `${shadowAnalysis.detail}${noteText()}`);
      else setShadowState("finding", `Stockfish is searching (depth ${ui.shadowDepth.value}, up to ${ui.shadowThinkTime.value} s).${noteText()}`);
    }
    setStatus(`Shadow position updated from the detected board.${noteText()}`);
  } catch (error) {
    setShadowState("error", `Could not load the position: ${error.message || error}`);
    setStatus(`Shadow could not load this position: ${error.message || error}`);
  }
}

// Saving captured FENs: a position read in Shadow mode is appended as a line to a text file the
// user picks once it has stayed in "Moves suggested" for FEN_SAVE_DELAY_MS without interruption
// (any change on the board leaves that state). Uses the File System Access API, so only Chromium
// browsers (Edge, Chrome). The file is chosen the first time the box is ticked and reused until
// the page reloads.

const FEN_SAVE_DELAY_MS = 5000;
let fenSaveFile = null;  // FileSystemFileHandle
let lastSavedFen = null;
let fenSaveQueue = Promise.resolve();  // appends run one at a time
let suggestedFen = null;    // the position shown while in "suggested", else null
let suggestedSince = 0;     // when that stretch in "suggested" began (performance.now())
let fenSaveTimer = null;

/** Called on every Shadow state change, before it happens: time how long one position stays suggested. */
function trackSuggestedPosition(next) {
  const fen = next === "suggested" && !shadowManual ? game.fen() : null;  // only positions read from the screen
  if (fen && shadowState === "suggested" && fen === suggestedFen) return;  // still the same stretch
  clearTimeout(fenSaveTimer);
  fenSaveTimer = null;
  suggestedFen = fen;
  if (!fen) return;
  suggestedSince = performance.now();
  scheduleFenSave();
}

/** Save the suggested position once it has been suggested for FEN_SAVE_DELAY_MS. */
function scheduleFenSave() {
  clearTimeout(fenSaveTimer);
  const wait = Math.max(0, suggestedSince + FEN_SAVE_DELAY_MS - performance.now());
  fenSaveTimer = setTimeout(() => {
    fenSaveTimer = null;
    if (mode === "shadow" && shadowState === "suggested" && game.fen() === suggestedFen) saveCapturedFen(suggestedFen);
  }, wait);
}

async function onShadowSaveFens() {
  if (!ui.shadowSaveFens.checked) {
    showFenSaveStatus(fenSaveFile ? `Not saving. Tick again to keep adding to ${fenSaveFile.name}.` : "");
    return;
  }
  if (!window.showSaveFilePicker) {
    ui.shadowSaveFens.checked = false;
    alert("Saving captured FENs to a file only works in Microsoft Edge or Google Chrome, "
      + "opened over HTTPS or localhost. This browser can't write to local files.");
    return;
  }
  if (!fenSaveFile) {
    try {
      fenSaveFile = await chooseFenSaveFile();
    } catch (error) {
      if (error.name !== "AbortError") showFenSaveStatus(`Could not open the file: ${error.message || error}`, true);
    }
    if (!fenSaveFile) {
      ui.shadowSaveFens.checked = false;
      return;
    }
  }
  lastSavedFen = null;  // save the current position again on re-enabling
  showFenSaveStatus(`Saving each position to ${fenSaveFile.name} once it has been suggested for ${FEN_SAVE_DELAY_MS / 1000} s.`);
  if (shadowState === "suggested" && suggestedFen) scheduleFenSave();
}

/**
 * Ask where to save, suggesting captured_fen.txt; returns the file's handle, or null if the user
 * cancels. An existing file chosen here is replaced (the browser empties it).
 */
async function chooseFenSaveFile() {
  return window.showSaveFilePicker({
    id: "captured-fens",
    suggestedName: "captured_fen.txt",
    types: [{ description: "Text file", accept: { "text/plain": [".txt"] } }],
  });
}

/** Append a FEN to the chosen file, unless saving is off or it repeats the last line saved. */
function saveCapturedFen(fen) {
  if (!ui.shadowSaveFens.checked || !fenSaveFile || fen === lastSavedFen) return;
  lastSavedFen = fen;
  const file = fenSaveFile;
  fenSaveQueue = fenSaveQueue.then(async () => {
    try {
      const writable = await file.createWritable({ keepExistingData: true });
      await writable.seek((await file.getFile()).size);
      await writable.write(`${fen}
`);
      await writable.close();
    } catch (error) {
      if (fenSaveFile !== file) return;
      ui.shadowSaveFens.checked = false;
      fenSaveFile = null;
      showFenSaveStatus(`Stopped saving: could not write to ${file.name} (${error.message || error}).`, true);
    }
  });
}

function showFenSaveStatus(text, isError = false) {
  ui.shadowSaveStatus.textContent = text;
  ui.shadowSaveStatus.classList.toggle("error", isError);
  ui.shadowSaveStatus.hidden = !text;
}

function renderPuzzleProgress() {
  const wins = puzzleProgress.filter(Boolean).length;
  const marks = puzzleProgress.map(won => {
    const image = document.createElement("img");
    image.src = won ? "icons/best.png" : "icons/miss.png";
    image.alt = won ? "Puzzle won" : "Puzzle lost";
    image.title = image.alt;
    return image;
  });
  ui.puzzleProgress.replaceChildren(...marks);
  ui.puzzleProgressCount.textContent = `${wins} / 5 solved`;
}

/** Fetch a .wasm into memory, reporting bytes loaded; resolves with a blob: URL. */
async function downloadWasm(url, signal, onProgress) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status} loading ${url}`);
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress(loaded);
  }
  return URL.createObjectURL(new Blob(chunks, { type: "application/wasm" }));
}

let wasmDownload = null;  // AbortController of the current engine download

/** (Re)start both engines with the build chosen in the Engine list. */
function startEngines() {
  const { url, size } = ENGINES[ui.engine.value] || ENGINES.lite;
  opponent?.terminate();
  coach?.terminate();
  wasmDownload?.abort();
  wasmDownload = new AbortController();
  ui.engineName.textContent = "Loading Stockfish…";
  // Download the .wasm once and give both workers the same in-memory copy.
  const mb = n => Math.round(n / 1e6);
  let shownMb = -1;
  const wasm = downloadWasm(url.replace(/\.js$/, ".wasm"), wasmDownload.signal, loaded => {
    if (engine !== opponent || loaded >= size || mb(loaded) === shownMb) return;
    shownMb = mb(loaded);
    ui.engineName.textContent = `Downloading Stockfish… ${shownMb} / ${mb(size)} MB`;
  });
  const engine = opponent = new Engine(url, 32, wasm);
  coach = new Engine(url, 64, wasm);
  Promise.allSettled([opponent.ready, coach.ready]).then(() => wasm.then(URL.revokeObjectURL, () => {}));
  engine.ready.then(() => {
    if (engine === opponent) ui.engineName.textContent = engine.name;
  }, err => {
    if (engine !== opponent) return;
    ui.engineName.textContent = "Engine failed to load";
    setStatus(`Could not start Stockfish: ${err.message}`);
  });
}

/** Swap engines mid-game: searches in flight are dropped and Stockfish moves again if it is its turn. */
function switchEngine() {
  gen++;
  thinking = false;
  startEngines();
  if (outcome()) requestAnalysis();
  else afterPositionChange();
}

function onKey(e) {
  if (promoCancel) {
    if (e.key === "Escape") promoCancel();
    return;
  }
  const t = e.target;
  if (t.matches?.("input[type=number], input[type=text], select, textarea") || ui.gameOver.open ||
      ui.settingsDialog.open || ui.pgnDialog.open) return;
  if (mode === "train" && onTrainingKey(e)) return;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === "z") {
    e.preventDefault();
    undo();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "Escape" && mode === "shadow" && shadowManual) {
    e.preventDefault();
    restoreShadowPosition();
    return;
  }
  if (e.key === " " && mode === "explore") {
    e.preventDefault();  // also keeps Space from pressing a focused button or scrolling
    if (!e.repeat) playExplorerLine(0);
    return;
  }
  const action = { n: newGame, z: undo, u: undo, f: flip }[key];
  if (action) {
    e.preventDefault();
    action();
  }
}

function setStatus(text) {
  status = text;
  ui.status.textContent = text;
}

function colors() {
  const theme = THEMES[ui.theme.value] || THEMES.Green;
  return mode === "shadow" && shadowManual ? theme.map(colour => lighten(colour, SHADOW_MANUAL_LIGHTEN)) : theme;
}

/** "#rrggbb" moved `amount` (0..1) of the way towards white. */
function lighten(hex, amount) {
  const channels = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  return "#" + channels.map(c => Math.round(c + (255 - c) * amount).toString(16).padStart(2, "0")).join("");
}

function loadPieceImages() {
  const set = ui.pieceSet.value;
  pieceImages = {};
  if (set !== UNICODE_SET) {
    const images = {};
    for (const color of "wb") {
      for (const type of "kqrbnp") {
        const img = new Image();
        img.onload = () => { if (ui.pieceSet.value === set) redraw(); };
        img.src = pieceSrc(set, color, type);
        images[color + type] = img;
      }
    }
    pieceImages = images;
  }
  redraw();
  updateMaterialDisplay();
}

function loadMateImages() {
  for (const name of ["best", "miss"]) {
    const img = new Image();
    img.onload = redraw;
    img.onerror = () => setStatus(`Could not load icons/${name}.png.`);
    img.src = `icons/${name}.png`;
    mateImages[name] = img;
  }
}

function pieceSrc(set, color, type) {
  return `pieces/${set}/${color}${type.toUpperCase()}.png`;
}

function updateEvalVisibility() {
  ui.eval.hidden = mode === "train" || (mode !== "puzzle" && !ui.showEval.checked);
}

function onShowEval() {
  updateEvalVisibility();
  requestAnalysis();
}

// -------------------------------------------------------------- settings

const SETTING_IDS = ["engine", "oppLevel", "oppLimit", "oppElo", "thinkTime",
  "alwaysPromoteToQueen", "endPuzzlesEarly", "showEval", "showMoves",
  "showSuggestedMoves", "showSuggestedAnnotations", "pieceSet", "theme", "shadowDepth", "shadowThinkTime", "explorerTime",
  "explorerMaxDepth", "lichessToken", "shadowLichessOdds", "shadowSampleMs", "shadowSettleMs"];

function loadSettings() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
  } catch {
    return;
  }
  for (const id of SETTING_IDS) {
    const el = $(id);
    if (!(id in saved)) continue;
    if (el.type === "checkbox") el.checked = !!saved[id];
    else if (el.tagName !== "SELECT" || [...el.options].some(o => o.value === saved[id])) el.value = saved[id];
  }
  const radio = document.querySelector(`input[name=playAs][value="${saved.playAs}"]`);
  if (radio) radio.checked = true;
}

function saveSettings() {
  const saved = {
    playAs: document.querySelector("input[name=playAs]:checked").value,
  };
  for (const id of SETTING_IDS) {
    const el = $(id);
    saved[id] = el.type === "checkbox" ? el.checked : el.value;
  }
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved));
  } catch {
    // storage unavailable (private mode etc.): settings just are not remembered
  }
}

// --------------------------------------------------------------- drawing

function resizeBoard() {
  const size = Math.round(ui.canvas.clientWidth * (window.devicePixelRatio || 1));
  if (!size) return;
  ui.canvas.width = ui.canvas.height = size;
  sq = size / 8;
  redraw();
}

const fileOf = square => square.charCodeAt(0) - 97;
const rankOf = square => Number(square[1]) - 1;
const squareName = (file, rank) => String.fromCharCode(97 + file) + (rank + 1);

function boardFlipped() {
  return flipped;
}

function squareCell(square) {
  const file = fileOf(square), rank = rankOf(square);
  return boardFlipped() ? [7 - file, rank] : [file, 7 - rank];
}

/** Pixel rectangle [x, y, w, h] of a board cell; rounded so neighbouring squares meet exactly. */
function cellRect(col, row) {
  const x = Math.round(col * sq), y = Math.round(row * sq);
  return [x, y, Math.round((col + 1) * sq) - x, Math.round((row + 1) * sq) - y];
}

function squareCenter(square) {
  const [col, row] = squareCell(square);
  return [(col + 0.5) * sq, (row + 0.5) * sq];
}

function squareAt(x, y) {
  const col = Math.floor(x / sq), row = Math.floor(y / sq);
  if (col < 0 || col > 7 || row < 0 || row > 7) return null;
  return boardFlipped() ? squareName(7 - col, row) : squareName(col, 7 - row);
}

function isLightSquare(square) {
  return (fileOf(square) + rankOf(square)) % 2 === 1;
}

function lastMove() {
  const history = game.history({ verbose: true });
  if (history.length) return history[history.length - 1];
  // A Shadow position read from the screen has no moves, but may show which move was last.
  return mode === "shadow" ? shadowLastMove : null;
}

function squareColor(square) {
  const [light, dark] = colors();
  return isLightSquare(square) ? light : dark;
}

function squareOverlay(square, lastMoveSquares, highlights, premoveSquares) {
  if (markedSquares.has(square) || premoveSquares.has(square)) return RIGHT_CLICK_OVERLAY;
  if (lastMoveSquares.has(square) || highlights.has(square)) return LAST_MOVE_OVERLAY;
  return null;
}

function drawPiece(piece, cx, cy) {
  const img = pieceImages[piece.color + piece.type];
  if (img) {
    if (img.complete && img.naturalWidth) ctx.drawImage(img, cx - sq / 2, cy - sq / 2, sq, sq);
    return;
  }
  ctx.font = `${sq * 0.78}px "DejaVu Sans", "Segoe UI Symbol", "Noto Sans Symbols 2", "Apple Symbols", serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const y = cy + sq * 0.03;  // glyphs sit slightly high in their box
  if (piece.color === "w") {
    ctx.fillStyle = "#ffffff";
    ctx.fillText(SOLID[piece.type], cx, y);
    ctx.fillStyle = "#000000";
    ctx.fillText(OUTLINE[piece.type], cx, y);
  } else {
    ctx.fillStyle = "#000000";
    ctx.fillText(SOLID[piece.type], cx, y);
  }
}

function drawMateIcon(square, image) {
  if (!image?.complete || !image.naturalWidth) return;
  const [col, row] = squareCell(square);
  const [x, y, w, h] = cellRect(col, row);
  const size = sq * 0.38;
  const cx = col === 7 ? 8 * sq - size / 2 : x + w * 0.94;
  const cy = row === 0 ? size / 2 : y + h * 0.06;
  ctx.drawImage(image, cx - size / 2, cy - size / 2, size, size);
}

function drawArrow(from, to, color, shape = {}) {
  const [fromCol, fromRow] = squareCell(from);
  const [toCol, toRow] = squareCell(to);
  const deltaCol = toCol - fromCol, deltaRow = toRow - fromRow;
  const isKnightMove = (Math.abs(deltaCol) === 1 && Math.abs(deltaRow) === 2) ||
    (Math.abs(deltaCol) === 2 && Math.abs(deltaRow) === 1);
  if (STRAIGHT_KNIGHT_ARROW && isKnightMove) {
    drawKnightArrow(fromCol, fromRow, toCol, toRow, color, shape);
    return;
  }
  const [x1, y1] = squareCenter(from), [x2, y2] = squareCenter(to);
  const dx = x2 - x1, dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  const startOffset = sq * (shape.startOffset || 0);
  const arrowLength = length - startOffset;
  const half = sq * (shape.shaftWidth || 0.16) / 2;
  const headLength = sq * (shape.headLength || 0.38);
  const headHalf = sq * (shape.headWidth || 0.44) / 2;
  ctx.save();
  ctx.translate(x1 + dx / length * startOffset, y1 + dy / length * startOffset);
  ctx.rotate(Math.atan2(dy, dx));
  fillArrow(polygonPath([[0, -half], [arrowLength - headLength, -half], [arrowLength - headLength, -headHalf],
    [arrowLength, 0], [arrowLength - headLength, headHalf], [arrowLength - headLength, half], [0, half]]), color, shape.outline);
  ctx.restore();
}

function polygonPath(points) {
  const path = new Path2D();
  points.forEach(([x, y], i) => (i ? path.lineTo(x, y) : path.moveTo(x, y)));
  path.closePath();
  return path;
}

/**
 * Fill an arrow's path; with `outline` (canvas pixels), then draw a black outline that wide along
 * its edge, on the inside, so the arrow keeps its size.
 */
function fillArrow(path, color, outline = 0) {
  ctx.fillStyle = color;
  ctx.fill(path);
  if (outline > 0) {
    ctx.save();
    ctx.clip(path);
    ctx.lineWidth = outline * 2;
    ctx.lineJoin = "miter";
    ctx.strokeStyle = "#000";
    ctx.stroke(path);
    ctx.restore();
  }
}

function drawKnightArrow(fromCol, fromRow, toCol, toRow, color, shape) {
  const x1 = (fromCol + 0.5) * sq, y1 = (fromRow + 0.5) * sq;
  const x2 = (toCol + 0.5) * sq, y2 = (toRow + 0.5) * sq;
  const bendX = Math.abs(toCol - fromCol) === 2 ? x2 : x1;
  const bendY = Math.abs(toRow - fromRow) === 2 ? y2 : y1;
  const startDx = bendX - x1, startDy = bendY - y1;
  const startLength = Math.hypot(startDx, startDy);
  const startOffset = sq * (shape.startOffset || 0);
  const startX = x1 + startDx / startLength * startOffset;
  const startY = y1 + startDy / startLength * startOffset;
  const endDx = x2 - bendX, endDy = y2 - bendY;
  const endLength = Math.hypot(endDx, endDy);
  const unitX = endDx / endLength, unitY = endDy / endLength;
  const headLength = Math.min(sq * (shape.headLength || 0.38), endLength);
  const headBaseX = x2 - unitX * headLength;
  const headBaseY = y2 - unitY * headLength;
  const headHalf = sq * (shape.headWidth || 0.44) / 2;
  const half = sq * (shape.shaftWidth || 0.16) / 2;

  // One outline: the two legs of the shaft (the corner mitred: the legs are at right angles),
  // then the head. (nx, ny) is to the left of the first leg, (mx, my) of the second.
  const nx = -startDy / startLength, ny = startDx / startLength;
  const mx = -unitY, my = unitX;
  const side = s => [
    [startX + s * nx * half, startY + s * ny * half],
    [bendX + s * (nx + mx) * half, bendY + s * (ny + my) * half],
    [headBaseX + s * mx * half, headBaseY + s * my * half],
    [headBaseX + s * mx * headHalf, headBaseY + s * my * headHalf],
  ];
  ctx.save();
  fillArrow(polygonPath([...side(1), [x2, y2], ...side(-1).reverse()]), color, shape.outline);
  ctx.restore();
}

function premovePreview() {
  const pieces = new Map(game.board().flat().filter(Boolean).map(piece => [piece.square, { ...piece }]));
  const squares = new Set();
  for (const move of premoveQueue) {
    const piece = pieces.get(move.from);
    squares.add(move.from);
    squares.add(move.to);
    if (!piece || piece.color !== userColor) continue;
    pieces.delete(move.from);
    pieces.set(move.to, { ...piece, square: move.to });
  }
  return { pieces, squares };
}

/** What the board shows in play mode. */
function playView() {
  const preview = premovePreview();
  const last = lastMove();
  const checkmate = game.isCheckmate();
  const losingColor = game.turn();
  const winningColor = losingColor === "w" ? "b" : "w";
  return {
    pieces: [...preview.pieces.values()],
    premoveSquares: preview.squares,
    highlights: new Set([selected].filter(Boolean)),
    lastMoveSquares: checkmate ? new Set() : new Set([last?.from, last?.to].filter(Boolean)),
    mateIcons: checkmate ? [
      { square: game.findPiece({ type: "k", color: winningColor })[0], image: mateImages.best },
      { square: game.findPiece({ type: "k", color: losingColor })[0], image: mateImages.miss },
    ] : [],
    targets: selected && ui.showMoves.checked ? game.moves({ square: selected, verbose: true }) : [],
    suggestedMoves: displayedSuggestions(),
    explorerArrow: mode === "explore" && explorerHover !== null ? explorerLines[explorerHover]?.move ?? null : null,
    trainArrow: trainingArrow(),
    markedArrows,
    animation: computerMoveAnimation,
    drag: drag && selected ? { from: selected, piece: drag.piece, x: drag.x, y: drag.y } : null,
  };
}

function redraw() {
  if (!sq) return;
  ctx.imageSmoothingQuality = "high";
  const view = playView();
  const hoverSquare = view.drag ? squareAt(view.drag.x, view.drag.y) : null;

  for (let file = 0; file < 8; file++) {
    for (let rank = 0; rank < 8; rank++) {
      const square = squareName(file, rank);
      const [x, y, w, h] = cellRect(...squareCell(square));
      ctx.fillStyle = squareColor(square);
      ctx.fillRect(x, y, w, h);
      const overlay = squareOverlay(square, view.lastMoveSquares, view.highlights, view.premoveSquares);
      if (overlay) {
        ctx.fillStyle = overlay;
        ctx.fillRect(x, y, w, h);
      }
      if (square === hoverSquare) {
        const border = sq * 0.05;
        ctx.fillStyle = DRAG_HOVER_SQUARE;
        ctx.fillRect(x, y, w, border);
        ctx.fillRect(x, y + h - border, w, border);
        ctx.fillRect(x, y + border, border, h - border * 2);
        ctx.fillRect(x + w - border, y + border, border, h - border * 2);
      }
    }
  }

  const [light, dark] = colors();
  const flip_ = boardFlipped();
  ctx.font = `600 ${Math.max(9, sq / 4.8)}px "Segoe UI Semibold", "Segoe UI", system-ui, "DejaVu Sans", sans-serif`;
  for (let i = 0; i < 8; i++) {
    const fileChar = "abcdefgh"[flip_ ? 7 - i : i];
    const rankChar = String(flip_ ? i + 1 : 8 - i);
    // Top-left square is always light, so bottom-row cell i is light when i is odd.
    ctx.fillStyle = i % 2 ? dark : light;
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    ctx.fillText(fileChar, (i + 1) * sq - sq * 0.075, 8 * sq - sq * 0.04);
    ctx.fillStyle = i % 2 ? light : dark;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(rankChar, sq * 0.06, i * sq + sq * 0.075);
  }

  for (const move of view.targets) {
    const [cx, cy] = squareCenter(move.to);
    ctx.beginPath();
    if (move.captured) {
      ctx.strokeStyle = LEGAL_MOVE_DOT;
      ctx.lineWidth = sq * 0.085;
      ctx.arc(cx, cy, (sq - ctx.lineWidth) / 2, 0, 2 * Math.PI);
      ctx.stroke();
    } else {
      ctx.fillStyle = LEGAL_MOVE_DOT;
      ctx.arc(cx, cy, sq * 0.16, 0, 2 * Math.PI);
      ctx.fill();
    }
  }

  for (const piece of view.pieces) {
    if (view.drag && piece.square === view.drag.from) continue;
    if (view.animation?.pieces.some(move => piece.square === move.to)) continue;
    drawPiece(piece, ...squareCenter(piece.square));
  }

  if (view.animation) {
    for (const move of view.animation.pieces) {
      const [fromX, fromY] = squareCenter(move.from);
      const [toX, toY] = squareCenter(move.to);
      const progress = view.animation.progress;
      drawPiece(move.piece, fromX + (toX - fromX) * progress, fromY + (toY - fromY) * progress);
    }
  }

  for (const icon of view.mateIcons) drawMateIcon(icon.square, icon.image);

  for (const move of view.suggestedMoves) {
    drawArrow(move.from, move.to, move.color, move.outline ? { ...SUGGESTED_ARROW_SHAPE, outline: move.outline } : SUGGESTED_ARROW_SHAPE);
  }
  if (view.trainArrow) {
    drawArrow(view.trainArrow.from, view.trainArrow.to, TRAINING_ARROW, SUGGESTED_ARROW_SHAPE);
  }
  if (view.explorerArrow) {
    drawArrow(view.explorerArrow.from, view.explorerArrow.to, EXPLORER_HOVER_ARROW, SUGGESTED_ARROW_SHAPE);
  }
  for (const arrow of view.markedArrows) {
    drawArrow(arrow.from, arrow.to, RIGHT_DRAG_ARROW, RIGHT_DRAG_ARROW_SHAPE);
  }
  if (ui.showSuggestedAnnotations.checked) {
    // suggestedMoves is best first: draw the best last so it is on top where labels share a square
    for (const move of [...view.suggestedMoves].reverse()) drawMoveAnnotation(move);
  }
  if (view.drag) drawPiece(view.drag.piece, view.drag.x, view.drag.y);
}

/**
 * A suggested-move arrow: {from, to, color} for drawArrow, plus what its annotation shows: the
 * move in SAN, the side moving, the evaluation after it (White's point of view, or null), and
 * `gap`, how many centipawns worse than the best move it is (null when not known).
 */
function suggestionArrow(move, whiteScore, gap, colorGap = gap) {
  return {
    from: move.from, to: move.to, color: suggestedArrowColor(colorGap), san: move.san, side: move.color,
    score: whiteScore, gap: whiteScore ? gap : null,
  };
}

/**
 * The second line of a suggested move's label. In Shadow: "best" for the best move, and for the
 * others how much worse they are than it ("-0.01" for a centipawn); where a mate is involved, the
 * move's own evaluation ("+M3"). Elsewhere the evaluation ("+0.35"). "" when not known.
 */
function annotationEval(move) {
  if (!move.score) return "";
  if (mode !== "shadow" || move.gap === null || move.gap === undefined) return formatScore(move.score);
  if (move.gap === 0) return "best";
  // A mate on either side makes the centipawn gap meaningless: show the evaluation instead.
  if (move.score.type === "mate" || move.gap >= 10000) return formatScore(move.score);
  return `-${(move.gap / 100).toFixed(2)}`;
}

/**
 * Label a suggested move on its target square: a rounded box in the top-left corner with the move
 * (e.g. "Nf3") and annotationEval under it. White's moves are black on white, Black's white on black.
 */
function drawMoveAnnotation(move) {
  if (!move.san) return;
  const [x, y] = cellRect(...squareCell(move.to));
  const white = move.side === "w";
  const background = white ? "#FFFFFF" : "#000000";
  const foreground = white ? "#000000" : "#FFFFFF";
  const family = '"Segoe UI", system-ui, "DejaVu Sans", sans-serif';
  const moveSize = Math.max(9, sq * 0.17), evalSize = Math.max(8, sq * 0.13);
  const pad = Math.max(2, sq * 0.035), gap = sq * 0.01, border = Math.max(1, sq * 0.014);
  const evalText = annotationEval(move);
  const shareText = annotationShare(move);
  const lines = [evalText, shareText].filter(Boolean);
  ctx.save();
  ctx.font = `700 ${moveSize}px ${family}`;
  let width = ctx.measureText(move.san).width;
  ctx.font = `600 ${evalSize}px ${family}`;
  for (const text of lines) width = Math.max(width, ctx.measureText(text).width);
  const boxX = x + sq * 0.04, boxY = y + sq * 0.04;
  const boxW = width + pad * 2, boxH = moveSize + lines.length * (gap + evalSize) + pad * 2;
  ctx.beginPath();
  ctx.roundRect(boxX, boxY, boxW, boxH, Math.min(boxH / 2, sq * 0.06));
  ctx.fillStyle = background;
  ctx.fill();
  ctx.lineWidth = border;
  ctx.strokeStyle = foreground;
  ctx.stroke();
  ctx.fillStyle = foreground;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.font = `700 ${moveSize}px ${family}`;
  ctx.fillText(move.san, boxX + pad, boxY + pad);
  ctx.font = `600 ${evalSize}px ${family}`;
  lines.forEach((text, i) => ctx.fillText(text, boxX + pad, boxY + pad + moveSize + gap + i * (gap + evalSize)));
  ctx.restore();
}

/**
 * Shadow, with "Show move probability" on: how often Lichess players chose this move ("34%"), for
 * the third line of its label. "" unless Lichess has games for the position.
 */
function annotationShare(move) {
  const stats = shadowMoveStats();
  return stats ? formatShare(stats, move.san) : "";
}

/** Shadow, with "Show move probability" on: Lichess's games for the position, if it has any. */
function shadowMoveStats() {
  if (mode !== "shadow" || !ui.shadowLichessOdds.checked) return null;
  const stats = lichessStats.get(game.fen());
  return stats?.total ? stats : null;
}

/**
 * The suggested moves to draw. In Shadow, when Lichess has games for the position, the engine's
 * suggestions are joined by the most popular moves: the most played, then the next, and so on
 * until together they cover SHADOW_POPULAR_SHARE of the games. Popular moves the engine didn't suggest are drawn in
 * SUGGESTED_ARROW_CUTOFF's colour, with the engine's score when it has one. Every arrow is then
 * outlined by how often the move was played.
 */
function displayedSuggestions() {
  const stats = shadowMoveStats();
  if (!stats) return suggestedMoves;
  const arrows = [...suggestedMoves];
  const shown = new Set(arrows.map(arrow => `${arrow.from}-${arrow.to}`));
  const evaluated = shadowEvaluated?.fen === game.fen() ? shadowEvaluated.arrows : [];
  const legal = game.moves({ verbose: true });
  let covered = 0;  // games played with the most popular moves so far
  for (const [san, count] of [...stats.games].sort((a, b) => b[1] - a[1])) {
    if (covered >= SHADOW_POPULAR_SHARE * stats.total) break;
    covered += count;
    const move = legal.find(candidate => candidate.san === san);
    if (!move || shown.has(`${move.from}-${move.to}`)) continue;
    shown.add(`${move.from}-${move.to}`);
    const known = evaluated.find(arrow => arrow.san === san);
    arrows.push(suggestionArrow(move, known?.score ?? null, known?.gap ?? null, SUGGESTED_MOVE_CUTOFF));
  }
  return arrows.map(arrow => ({
    ...arrow,
    outline: sq * SUGGESTED_OUTLINE_MAX * (stats.games.get(arrow.san) ?? 0) / stats.total,
  }));
}

function animateComputerMove(move) {
  const pieces = [{ from: move.from, to: move.to, piece: game.get(move.to) }];
  if (move.san.startsWith("O-O")) {
    const kingside = move.to[0] === "g";
    const rank = move.from[1];
    pieces.push({
      from: `${kingside ? "h" : "a"}${rank}`,
      to: `${kingside ? "f" : "d"}${rank}`,
      piece: { color: move.color, type: "r" },
    });
  }
  const animation = { pieces, progress: 0 };
  computerMoveAnimation = animation;
  let startedAt;
  const frame = timestamp => {
    if (computerMoveAnimation !== animation) return;
    if (startedAt === undefined) startedAt = timestamp;
    animation.progress = Math.min(1, (timestamp - startedAt) / COMPUTER_MOVE_ANIMATION_DURATION);
    if (animation.progress === 1) computerMoveAnimation = null;
    redraw();
    if (computerMoveAnimation === animation) requestAnimationFrame(frame);
    else attemptPremove();
  };
  requestAnimationFrame(frame);
}

function drawEvalBar() {
  const [frac, label] = evalInfo;
  const flipped = boardFlipped();
  ui.eval.classList.toggle("flipped", flipped);
  ui.evalWhite.style.height = `${frac * 100}%`;
  // The label sits at the end of the side that is ahead.
  const whiteAhead = frac >= 0.5;
  const atBottom = whiteAhead !== flipped;
  ui.evalLabel.textContent = label;
  ui.evalLabel.style.top = atBottom ? "auto" : "0";
  ui.evalLabel.style.bottom = atBottom ? "0" : "auto";
  ui.evalLabel.style.color = whiteAhead ? "#403d39" : "#ffffff";
}

function materialByColor() {
  const material = { w: 0, b: 0 };
  for (const row of game.board()) {
    for (const piece of row) {
      if (piece) material[piece.color] += MATERIAL_VALUES[piece.type] || 0;
    }
  }
  return material;
}

function updateMaterialDisplay() {
  const material = materialByColor();
  const difference = material.w - material.b;
  const leader = difference > 0 ? "w" : difference < 0 ? "b" : null;
  const advantage = Math.abs(difference);
  const captured = { w: [], b: [] };
  for (const move of game.history({ verbose: true })) {
    if (move.captured) captured[move.color].push(move.captured);
  }

  const renderSide = (side, element) => {
    const sideName = side === "w" ? "White" : "Black";
    const capturedColor = side === "w" ? "b" : "w";
    const capturedTypes = captured[side].sort((a, b) => MATERIAL_ORDER.indexOf(a) - MATERIAL_ORDER.indexOf(b));
    const icons = capturedTypes.map((type, index) => {
      const label = `${capturedColor === "w" ? "White" : "Black"} ${PIECE_NAMES[type].toLowerCase()} captured by ${sideName}`;
      const overlap = capturedTypes[index - 1] === type ? " material-overlap" : "";
      if (ui.pieceSet.value === UNICODE_SET) {
        const glyph = document.createElement("span");
        glyph.className = `material-piece material-glyph${overlap}`;
        glyph.textContent = capturedColor === "w" ? OUTLINE[type] : SOLID[type];
        glyph.setAttribute("role", "img");
        glyph.setAttribute("aria-label", label);
        return glyph;
      }
      const image = document.createElement("img");
      image.className = `material-piece${overlap}`;
      image.src = pieceSrc(ui.pieceSet.value, capturedColor, type);
      image.alt = label;
      return image;
    });
    if (leader === side) {
      const score = document.createElement("span");
      score.className = "material-advantage";
      score.textContent = `+${advantage}`;
      icons.push(score);
    }
    element.replaceChildren(...icons);
    element.setAttribute("aria-label", `${sideName} material${leader === side ? `, ahead by ${advantage}` : ""}`);
  };

  const topSide = flipped ? "w" : "b";
  renderSide(topSide, ui.materialTop);
  renderSide(topSide === "w" ? "b" : "w", ui.materialBottom);
}

function updateMoveList() {
  const sans = game.history();
  const start = enginePosition().fen.split(" ");
  // A game set up with Black to move starts with an empty White slot ("1. … Nf6").
  const slots = start[1] === "b" ? ["…", ...sans] : sans;
  const firstNumber = Number(start[5]) || 1;
  const items = [];
  for (let i = 0; i < slots.length; i += 2) {
    const li = document.createElement("li");
    const num = document.createElement("span");
    num.className = "num";
    num.textContent = `${firstNumber + i / 2}.`;
    li.append(num);
    for (const j of [i, i + 1]) {
      const span = document.createElement("span");
      span.textContent = slots[j] || "";
      if (j === slots.length - 1) span.className = "last";
      li.append(span);
    }
    items.push(li);
  }
  ui.moves.replaceChildren(...items);
  ui.moves.scrollTop = ui.moves.scrollHeight;
}

// ------------------------------------------------------------ user input

function userCanMove() {
  return mode !== "train" && !thinking && !computerMoveAnimation && !promoCancel && !puzzleFinished &&
    game.turn() === userColor && !game.isGameOver();
}

function canQueuePremove() {
  return mode !== "train" && mode !== "shadow" && !puzzleFinished && !game.isGameOver() &&
    (game.turn() !== userColor || computerMoveAnimation !== null);
}

function premovePieceAt(square) {
  return premovePreview().pieces.get(square);
}

function legalTargets(square) {
  return new Set(game.moves({ square, verbose: true }).map(m => m.to));
}

function canvasPoint(e) {
  const r = ui.canvas.getBoundingClientRect();
  const scale = ui.canvas.width / r.width;
  return { x: (e.clientX - r.left) * scale, y: (e.clientY - r.top) * scale };
}

function onContextMenu(e) {
  e.preventDefault();
}

function onPress(e) {
  if (e.button === 2) {
    e.preventDefault();
    if (premoveQueue.length) {
      premoveQueue.length = 0;
      redraw();
      return;
    }
    const point = canvasPoint(e);
    const square = squareAt(point.x, point.y);
    if (!square) return;
    rightDrag = { from: square, pointerId: e.pointerId };
    ui.canvas.setPointerCapture(e.pointerId);
    return;
  }
  if (e.button !== 0) return;
  const point = canvasPoint(e);
  const square = squareAt(point.x, point.y);
  const canMove = userCanMove();
  const canPremove = canQueuePremove();
  if (!square || (!canMove && !canPremove)) return;
  const targetPiece = canPremove ? premovePieceAt(square) : game.get(square);
  if (selected && square !== selected) {
    if (canMove && legalTargets(selected).has(square)) {
      tryMove(selected, square);
      return;
    }
    if (canPremove && (!targetPiece || targetPiece.color !== userColor)) {
      queuePremove(selected, square);
      return;
    }
  }
  const piece = canPremove ? premovePieceAt(square) : game.get(square);
  if (piece && piece.color === userColor) {
    dragStartedSelected = selected === square;
    selected = square;
    drag = { ...point, piece: { ...piece } };
    ui.canvas.setPointerCapture(e.pointerId);
    ui.canvas.style.cursor = "grabbing";
    redraw();
  } else if (selected) {
    selected = null;
    ui.canvas.style.cursor = "grab";
    redraw();
  }
}

function onMotion(e) {
  if (rightDrag) return;
  const point = canvasPoint(e);
  if (drag) {
    drag = { ...point, piece: drag.piece };
    redraw();
    return;
  }
  const square = squareAt(point.x, point.y);
  const canMove = userCanMove();
  const canPremove = canQueuePremove();
  const piece = square && (canPremove ? premovePieceAt(square) : game.get(square));
  const overPiece = piece && piece.color === userColor;
  const overTarget = selected && (canMove
    ? legalTargets(selected).has(square)
    : canPremove && square !== selected);
  ui.canvas.style.cursor = (canMove || canPremove) && overPiece ? "grab" :
    (canMove || canPremove) && overTarget ? "pointer" : "default";
}

function onRelease(e) {
  if (rightDrag && e.button === 2 && e.pointerId === rightDrag.pointerId) {
    const point = canvasPoint(e);
    const to = squareAt(point.x, point.y);
    const from = rightDrag.from;
    rightDrag = null;
    if (to && to !== from) {
      const index = markedArrows.findIndex(arrow => arrow.from === from && arrow.to === to);
      if (index >= 0) markedArrows.splice(index, 1);
      else markedArrows.push({ from, to });
    } else if (to === from) {
      if (markedSquares.has(from)) markedSquares.delete(from);
      else markedSquares.add(from);
    }
    redraw();
    return;
  }
  if (!drag) return;
  const wasAlreadySelected = dragStartedSelected;
  drag = null;
  dragStartedSelected = false;
  ui.canvas.style.cursor = "grab";
  const point = canvasPoint(e);
  const square = squareAt(point.x, point.y);
  if (square && square !== selected) {
    if (userCanMove() && legalTargets(selected).has(square)) {
      tryMove(selected, square);
    }
    else if (canQueuePremove()) queuePremove(selected, square);
    else {
      if (wasAlreadySelected && square === selected) selected = null;
      redraw();
    }
  } else {
    if (wasAlreadySelected && square === selected) selected = null;
    redraw();  // snap the piece back; it stays selected for click-to-move
  }
}

function queuePremove(from, to) {
  premoveQueue.push({ from, to });
  selected = null;
  drag = null;
  dragStartedSelected = false;
  ui.canvas.style.cursor = "grab";
  redraw();
}

function attemptPremove() {
  if (!premoveQueue.length || thinking || computerMoveAnimation || puzzleFinished ||
      game.turn() !== userColor || game.isGameOver()) return;
  const move = premoveQueue.shift();
  const valid = game.moves({ square: move.from, verbose: true }).some(candidate => candidate.to === move.to);
  if (!valid) {
    premoveQueue.length = 0;
    selected = null;
    redraw();
    return;
  }
  const held = selected ? { selected, drag, dragStartedSelected } : null;
  selected = move.from;
  tryMove(move.from, move.to, held);
}

async function tryMove(from, to, held = null) {
  const candidates = game.moves({ square: from, verbose: true }).filter(m => m.to === to);
  if (!candidates.length) return;
  let promotion;
  if (candidates.some(m => m.promotion)) {  // one candidate per piece type
    if (ui.alwaysPromoteToQueen.checked) {
      promotion = "q";
    } else {
      redraw();
      promotion = await askPromotion(game.turn());
    }
    if (!promotion) {
      premoveQueue.length = 0;
      selected = null;
      redraw();
      return;
    }
  }
  selected = null;
  drag = null;
  dragStartedSelected = false;
  rightDrag = null;
  computerMoveAnimation = null;
  const move = game.move({ from, to, promotion });
  if (mode === "shadow" && !shadowManual) setShadowManual(true);
  if (mode === "explore" || mode === "shadow") {
    // the other side moves next, so nothing stays picked up
  } else if (held?.drag) {
    selected = held.selected;
    drag = held.drag;
    dragStartedSelected = held.dragStartedSelected;
  } else if (held && game.get(held.selected)?.color === userColor) {
    selected = held.selected;
    dragStartedSelected = held.dragStartedSelected;
  }
  markedSquares.clear();
  markedArrows.length = 0;
  playMoveSound(move);
  afterPositionChange();
}

/** Show the promotion picker; resolves with "q"/"r"/"b"/"n", or null if cancelled. */
function askPromotion(color) {
  return new Promise(resolve => {
    const finish = piece => {
      ui.promo.hidden = true;
      promoCancel = null;
      resolve(piece);
    };
    const buttons = ["q", "r", "b", "n"].map(type => {
      const button = document.createElement("button");
      button.type = "button";
      button.title = PIECE_NAMES[type];
      button.style.background = colors()[0];
      if (ui.pieceSet.value === UNICODE_SET) {
        button.textContent = color === "w" ? OUTLINE[type] : SOLID[type];
      } else {
        const img = document.createElement("img");
        img.src = pieceSrc(ui.pieceSet.value, color, type);
        img.alt = PIECE_NAMES[type];
        button.append(img);
      }
      button.onclick = e => { e.stopPropagation(); finish(type); };
      return button;
    });
    ui.promoBox.replaceChildren(...buttons);
    ui.promo.onclick = () => finish(null);  // clicking off the pieces cancels the move
    promoCancel = () => finish(null);
    ui.promo.hidden = false;
    buttons[0].focus();
  });
}

// ------------------------------------------------------------- game flow

function newGame(fen = mode === "puzzle" ? puzzleStartFen : START_FEN) {
  const choice = document.querySelector("input[name=playAs]:checked").value;
  userColor = choice === "random" ? (Math.random() < 0.5 ? "w" : "b") : (choice === "white" ? "w" : "b");
  startGame(fen);
}

function restartPuzzle() {
  if (mode === "puzzle") newGame(puzzleStartFen);
}

/**
 * validateFen, plus a rule chess.js leaves out: the side not to move must not be in check.
 * Stockfish's worker crashes on such a position.
 */
function validatePosition(fen) {
  const result = validateFen(fen);
  if (!result.ok) return result;
  if (sideNotToMoveInCheck(fen)) return { ok: false, error: "Invalid FEN: the side not to move is in check" };
  return { ok: true };
}

/** Whether the side not to move in a (validateFen-valid) FEN is in check. */
function sideNotToMoveInCheck(fen) {
  const fields = fen.trim().split(/\s+/);
  fields[1] = fields[1] === "w" ? "b" : "w";
  fields[3] = "-";  // an en passant square only makes sense for the original side to move
  return new Chess(fields.join(" ")).inCheck();
}

/** Start a game from fen with the user playing userColor. */
function startGame(fen) {
  gen++;
  puzzleFinished = false;
  computerMoveAnimation = null;
  premoveQueue.length = 0;
  promoCancel?.();
  if (ui.gameOver.open) ui.gameOver.close();
  const wasFlipped = flipped;
  flipped = userColor === "b";
  game.load(fen);
  if (mode === "shadow") {
    userColor = game.turn();
    flipped = false;
  }
  shadowLastMove = null;
  setShadowManual(false);
  if (mode === "explore") {
    userColor = game.turn();  // the user moves for both sides
    flipped = wasFlipped;
  }
  if (mode === "train") resetTraining();
  selected = null;
  drag = null;
  rightDrag = null;
  markedArrows.length = 0;
  thinking = false;
  evalInfo = [0.5, "0.0"];
  setStatus("");
  opponent.newGame();
  coach.newGame();
  drawEvalBar();
  afterPositionChange();
}

function afterPositionChange() {
  if (mode === "explore" || mode === "shadow") userColor = game.turn();
  redraw();
  updateMaterialDisplay();
  updateMoveList();
  const result = outcome();
  if (result && premoveQueue.length) {
    premoveQueue.length = 0;
    redraw();
  }
  requestAnalysis();
  if (puzzleFinished) return;
  if (mode === "train") {
    trainingStep();
    return;
  }
  if (mode === "shadow") {
    if (lichessQueriesWanted()) requestLichessStats(game.fen());
    setStatus(`${shadowManual ? "Position after your moves" : "Shadow position"} — ${game.turn() === "w" ? "White" : "Black"} to move.`);
    return;
  }
  if (mode === "explore") {
    const side = game.turn() === "w" ? "White" : "Black";
    if (!result) setStatus(`${side} to move${game.inCheck() ? " — in check" : ""}.`);
    else if (result.winner === null) setStatus(`Game over — draw by ${result.reason}.`);
    else setStatus(`Game over — ${result.winner === "w" ? "White" : "Black"} wins by ${result.reason}.`);
    return;
  }
  if (mode === "puzzle" && result) {
    const won = (result.reason === "checkmate" && result.winner === userColor) ||
      (puzzleGoal === "draw" && result.winner === null);
    finishPuzzle(won, result.reason);
    return;
  }
  if (result) {
    showGameOver(result);
  } else if (game.turn() !== userColor) {
    engineMove();
  } else {
    const side = userColor === "w" ? "White" : "Black";
    const prefix = status.startsWith("Stockfish played") ? status : "";
    const text = `Your move (${side})` + (game.inCheck() ? " — you are in check!" : "");
    setStatus(prefix ? `${prefix} ${text}` : text);
  }
}

function undo() {
  if (!game.history().length || promoCancel || puzzleFinished || mode === "train") return;
  gen++;
  computerMoveAnimation = null;
  markedArrows.length = 0;
  premoveQueue.length = 0;
  thinking = false;
  opponent.stop();
  game.undo();
  if (mode === "shadow" && !game.history().length) {
    restoreShadowPosition();  // back at the position read from the screen
    return;
  }
  if (mode !== "explore" && mode !== "shadow") while (game.history().length && game.turn() !== userColor) game.undo();
  selected = null;
  setStatus("Move taken back.");
  afterPositionChange();
}

function flip() {
  flipped = !flipped;
  redraw();
  updateMaterialDisplay();
  drawEvalBar();
}

/** {winner: "w" | "b" | null, reason} once the game is over (draws are claimed automatically), else null. */
function outcome() {
  if (game.isCheckmate()) return { winner: game.turn() === "w" ? "b" : "w", reason: "checkmate" };
  if (game.isStalemate()) return { winner: null, reason: "stalemate" };
  if (game.isInsufficientMaterial()) return { winner: null, reason: "insufficient material" };
  if (game.isThreefoldRepetition()) return { winner: null, reason: "repetition" };
  if (game.isDrawByFiftyMoves()) return { winner: null, reason: "50-move rule" };
  if (game.isDraw()) return { winner: null, reason: "draw" };
  return null;
}

function resultString() {
  const result = outcome();
  if (!result) return "*";
  return result.winner === null ? "1/2-1/2" : (result.winner === "w" ? "1-0" : "0-1");
}

function showGameOver({ winner, reason }) {
  let text;
  if (winner === null) text = `Draw by ${reason}.`;
  else if (winner === userColor) text = `You win by ${reason}!`;
  else text = `Stockfish wins by ${reason}.`;
  setStatus(`Game over — ${text}  (${resultString()})`);
  openGameOver(text, "Game over");
}

function finishPuzzle(won, reason) {
  if (puzzleFinished) return;
  puzzleFinished = true;
  premoveQueue.length = 0;
  puzzleProgress.push(won);
  renderPuzzleProgress();
  gen++;
  thinking = false;
  opponent.stop();
  coach.stop();
  analysisRequest++;
  suggestedMoves = [];
  redraw();
  const wins = puzzleProgress.filter(Boolean).length;
  const text = wins >= 5 ? "You win this puzzle." :
    won ? `Puzzle solved (${reason}).` : `Puzzle lost (${reason}).`;
  setStatus(text);
  openGameOver(text, "Puzzle complete");
}

function openGameOver(text, title) {
  const token = gen;
  setTimeout(() => {
    if (token !== gen || ui.gameOver.open) return;
    ui.gameOverTitle.textContent = title;
    ui.gameOverText.textContent = text;
    const inPuzzle = mode === "puzzle";
    ui.gameOverRestart.value = inPuzzle ? "restart" : "new";
    ui.gameOverRestart.textContent = inPuzzle ? "Restart puzzle" : mode === "train" ? "Play it again" : "New game";
    ui.gameOver.returnValue = "";
    ui.gameOver.showModal();
  }, 400);
}

// --------------------------------------------------- engine (background)

function token() {
  return `${gen}:${game.history().length}`;
}

/** The game as the engine sees it: the starting FEN plus the moves played (UCI). */
function enginePosition() {
  const history = game.history({ verbose: true });
  return { fen: history.length ? history[0].before : game.fen(), moves: history.map(m => m.lan) };
}

/** Run task(engine) in the engine's queue; callback(result) runs only if the position hasn't changed meanwhile. */
function runBg(engine, task, callback, onError) {
  const started = token();
  const stale = () => started !== token();
  engine.run(e => (stale() ? undefined : task(e)))
    .then(result => {
      if (!stale() && result !== undefined) callback(result);
    })
    .catch(err => {
      // A crashed engine stays dead; start new ones (this makes the task above stale).
      if (engine.error && (engine === opponent || engine === coach)) restartCrashedEngines();
      if (stale()) return;
      thinking = false;
      setStatus(`Engine error: ${err?.message || err}`);
      onError?.(err);
    });
}

/**
 * Stockfish's worker dies on some positions it can't handle. Restart both engines and redo the
 * current search, at most once every 30 s so a position that keeps crashing it can't loop.
 */
function restartCrashedEngines() {
  if (performance.now() - lastEngineRestart < 30000) return;
  lastEngineRestart = performance.now();
  switchEngine();
  setStatus("Stockfish stopped working and was restarted.");
}

function engineMove() {
  thinking = true;
  setStatus("Stockfish is thinking…");
  const position = enginePosition();
  const [options] = strengthOptions(oppStrength);
  const movetime = parseFloat(ui.thinkTime.value) * 1000;
  runBg(opponent, async e => {
    e.configure(options);
    return (await e.go(position, movetime)).move;
  }, onEngineMove);
}

function onEngineMove(uci) {
  thinking = false;
  if (!uci) return;
  const move = game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  animateComputerMove(move);
  markedSquares.clear();
  markedArrows.length = 0;
  playMoveSound(move);
  setStatus(`Stockfish played ${move.san}.`);
  afterPositionChange();
}

function requestAnalysis() {
  if (mode === "train") {
    // Training replays a game: no engine, no suggestions.
    analysisRequest++;
    coach?.stop();
    suggestedMoves = [];
    return;
  }
  if (mode === "explore") {
    requestExplorerAnalysis();
    return;
  }
  const request = ++analysisRequest;
  if (mode === "shadow") coach?.stop();
  suggestedMoves = [];
  const result = outcome();
  if (result) {
    if (result.winner === null) evalInfo = [0.5, "½"];
    else evalInfo = result.winner === "w" ? [1, "1-0"] : [0, "0-1"];
    drawEvalBar();
    redraw();
    if (mode === "shadow") shadowAnalysisFinished(request, game.fen(), `No moves to suggest: ${result.reason}.`);
    return;
  }
  const turn = game.turn();
  const needEval = ui.showEval.checked || mode === "puzzle";
  const needSuggestions = mode === "shadow" || (ui.showSuggestedMoves.checked && turn === userColor);
  redraw();
  if (!needEval && !needSuggestions) return;

  const fen = game.fen();
  const position = enginePosition();
  const legalMoves = needSuggestions ? game.moves({ verbose: true }) : [];
  const searchLimits = mode === "shadow" ? {
    depth: Number(ui.shadowDepth.value),
    movetime: Number(ui.shadowThinkTime.value) * 1000,
  } : { movetime: EVAL_TIME_MS };
  if (mode === "shadow") shadowAnalysisStarted(request, fen);
  runBg(coach, async e => {
    const linesByDepth = new Map();
    e.configure({ ...FULL_STRENGTH, MultiPV: needSuggestions ? MAX_SUGGESTED_MOVES : 1 });
    let bestMove;
    let liveBestMove = null;
    try {
      bestMove = await e.analyse(position, searchLimits, info => {
        if (!linesByDepth.has(info.depth)) linesByDepth.set(info.depth, new Map());
        linesByDepth.get(info.depth).set(info.multipv, info);
        if (mode === "shadow" && info.multipv === 1 && info.pv[0] !== liveBestMove &&
            request === analysisRequest && game.fen() === fen) {
          const move = legalMoves.find(candidate => candidate.lan === info.pv[0]);
          if (move) {
            liveBestMove = info.pv[0];
            suggestedMoves = [suggestionArrow(move, whitePov(info.score, turn), 0)];
            redraw();
          }
        }
      });
    } finally {
      e.configure({ MultiPV: 1 });
    }

    const expectedLines = needSuggestions ? Math.min(MAX_SUGGESTED_MOVES, legalMoves.length) : 1;
    const depths = [...linesByDepth.keys()].sort((a, b) => b - a);
    const depth = depths.find(candidateDepth => linesByDepth.get(candidateDepth).size >= expectedLines) ?? depths[0];
    const lines = depth === undefined ? [] : [...linesByDepth.get(depth).values()]
      .sort((a, b) => a.multipv - b.multipv)
      .slice(0, MAX_SUGGESTED_MOVES);
    const bestLine = lines.find(line => line.multipv === 1);
    const score = bestLine ? whitePov(bestLine.score, turn) : null;
    const arrows = [], evaluated = [];
    if (needSuggestions && lines.length) {
      const bestScore = scoreInCentipawns(lines[0].score);
      const seen = new Set();
      for (const line of lines) {
        const gap = Math.max(0, bestScore - scoreInCentipawns(line.score));
        const move = legalMoves.find(candidate => candidate.lan === line.pv[0]);
        if (!move) continue;
        evaluated.push(suggestionArrow(move, whitePov(line.score, turn), gap));
        if (gap > SUGGESTED_MOVE_CUTOFF) continue;
        const key = `${move.from}-${move.to}`;
        if (seen.has(key)) continue;
        seen.add(key);
        arrows.push(suggestionArrow(move, whitePov(line.score, turn), gap));
      }
    }
    if (!arrows.length && bestMove) {
      const move = legalMoves.find(candidate => candidate.lan === bestMove);
      if (move) arrows.push(suggestionArrow(move, score, 0));
    }
    return { score, arrows, evaluated };
  }, analysis => {
    if (request !== analysisRequest || game.fen() !== fen) return;
    const { score, arrows, evaluated } = analysis;
    if (mode === "shadow") shadowEvaluated = { fen, arrows: evaluated };
    if (score) {
      evalInfo = scoreToBar(score);
      if (ui.showEval.checked) drawEvalBar();
      if (mode === "puzzle" && !puzzleFinished && ui.endPuzzlesEarly.checked) {
        const playerScore = userColor === "w" ? score : { ...score, value: -score.value };
        const evaluation = scoreInCentipawns(playerScore);
        if (puzzleGoal === "draw") {
          if (evaluation < -100) finishPuzzle(false, "evaluation more than 1.0 in Stockfish's favor");
        } else if (puzzleGoal === "win") {
          if (evaluation < 100) {
            finishPuzzle(false, "evaluation below 1.0");
          } else {
            const material = materialByColor();
            const computerColor = userColor === "w" ? "b" : "w";
            if (evaluation >= 900 && material[userColor] - material[computerColor] >= 6 &&
                material[computerColor] < 5) {
              finishPuzzle(true, "winning position");
            }
          }
        }
      }
    }
    if (request !== analysisRequest) return;
    suggestedMoves = mode === "shadow" || (ui.showSuggestedMoves.checked && game.turn() === userColor)
      ? arrows : [];
    redraw();
    if (mode === "shadow") {
      shadowAnalysisFinished(request, fen, arrows.length
        ? `${arrows.length} move${arrows.length === 1 ? "" : "s"} suggested.`
        : "Stockfish found no move to suggest.");
    }
  }, error => {
    if (mode === "shadow") shadowAnalysisFailed(request, error);
  });
}

// ----------------------------------------------------------- explorer
//
// Explorer mode: the user moves for both sides while Stockfish keeps a list of its top moves for
// the side to move, refreshed as each search depth completes. Pointing at a move draws it on the
// board; clicking it (or Space, for the top one) plays it.

function requestExplorerAnalysis() {
  const request = ++analysisRequest;
  coach?.stop();  // drop the search for the previous position
  suggestedMoves = [];
  explorerLines = [];
  explorerHover = null;
  explorerDepth = 0;
  explorerSearching = false;
  explorerFen = game.fen();
  const result = outcome();
  if (result) {
    evalInfo = result.winner === null ? [0.5, "½"] : result.winner === "w" ? [1, "1-0"] : [0, "0-1"];
    drawEvalBar();
    redraw();
    renderExplorerLines(`No moves: ${result.reason}.`);
    lichessWanted = null;
    ui.explorerLichess.textContent = "";
    return;
  }
  requestLichessStats(explorerFen);
  explorerSearching = true;
  renderExplorerLines("Stockfish is thinking…");
  redraw();

  const fen = game.fen();
  const turn = game.turn();
  const position = enginePosition();
  const legalMoves = game.moves({ verbose: true });
  const expected = Math.min(EXPLORER_LINES, legalMoves.length);
  const limits = { movetime: Number(ui.explorerTime.value) * 1000 };
  const maxDepth = Number(ui.explorerMaxDepth.value);
  if (maxDepth) limits.depth = maxDepth;
  const current = () => mode === "explore" && request === analysisRequest && game.fen() === fen;
  runBg(coach, async e => {
    const linesByDepth = new Map();
    e.configure({ ...FULL_STRENGTH, MultiPV: expected });
    try {
      await e.analyse(position, limits, info => {
        if (!linesByDepth.has(info.depth)) linesByDepth.set(info.depth, new Map());
        const lines = linesByDepth.get(info.depth);
        lines.set(info.multipv, info);
        // Stockfish reports a depth's lines together, best first; show them once all are in.
        if (lines.size === expected && info.depth > explorerDepth && current()) {
          showExplorerLines(info.depth, [...lines.values()], legalMoves, fen, turn);
        }
      });
    } finally {
      e.configure({ MultiPV: 1 });
    }
    return true;
  }, () => {
    if (!current()) return;
    explorerSearching = false;
    renderExplorerLines();
  }, () => {
    if (!current()) return;
    explorerSearching = false;
    renderExplorerLines(explorerLines.length ? undefined : "Stockfish could not analyse this position.");
  });
}

/** Keep one depth's lines: each move with its score (and, for arrows, how much worse it is than the best). */
function showExplorerLines(depth, infos, legalMoves, fen, turn) {
  infos.sort((a, b) => a.multipv - b.multipv);
  const best = infos[0].score;
  explorerLines = infos.map(info => {
    const move = legalMoves.find(candidate => candidate.lan === info.pv[0]);
    if (!move) return null;
    return {
      move,
      score: info.score,  // for the side to move
      whiteScore: whitePov(info.score, turn),
      gap: Math.max(0, scoreInCentipawns(best) - scoreInCentipawns(info.score)),
      pv: pvSan(fen, info.pv),
    };
  }).filter(Boolean);
  explorerDepth = depth;
  evalInfo = scoreToBar(whitePov(best, turn));
  if (ui.showEval.checked) drawEvalBar();
  renderExplorerLines();
  showExplorerSuggestions();
}

/**
 * With "Show suggested moves" ticked, draw arrows for the listed moves as Play mode does: those
 * within SUGGESTED_MOVE_CUTOFF of the best, fading as they get worse.
 */
function showExplorerSuggestions() {
  suggestedMoves = [];
  if (ui.showSuggestedMoves.checked) {
    const seen = new Set();
    for (const line of explorerLines) {
      const key = `${line.move.from}-${line.move.to}`;  // promotions share one arrow
      if (line.gap > SUGGESTED_MOVE_CUTOFF || seen.has(key)) continue;
      seen.add(key);
      suggestedMoves.push(suggestionArrow(line.move, line.whiteScore, line.gap));
    }
  }
  redraw();
}

/** The moves of a UCI line in SAN, as far as they go (at most `max`). */
function pvSan(fen, pv, max = 10) {
  const board = new Chess(fen);
  const sans = [];
  for (const uci of pv.slice(0, max)) {
    try {
      sans.push(board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san);
    } catch {
      break;
    }
  }
  return sans;
}

/** A score from White's side: "+0.35", "−1.20", "+M3" (White mates in 3) or "−M2". */
function formatScore(score) {
  const sign = score.value > 0 || (score.value === 0 && score.type === "cp") ? "+" : "−";
  if (score.type === "mate") return `${sign}M${Math.abs(score.value)}`;
  return `${sign}${Math.abs(score.value / 100).toFixed(2)}`;
}

/**
 * Show explorerLines in the panel. Rows are updated in place while their number stays the same,
 * so a click or keyboard focus isn't lost when a deeper search refreshes the list.
 */
function renderExplorerLines(message) {
  const list = ui.explorerLines;
  const rows = () => list.querySelectorAll(".explorer-line");
  if (rows().length !== explorerLines.length) {
    const head = document.createElement("li");
    head.className = "explorer-head";
    head.setAttribute("aria-hidden", "true");
    head.append(...["Move", "Eval", "Prob.", "Line"].map((text, i) => {
      const span = document.createElement("span");
      span.textContent = text;
      if (i === 1 || i === 2) span.style.textAlign = "right";
      return span;
    }));
    const items = explorerLines.map((_, index) => {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "explorer-line";
      button.dataset.index = index;
      for (const className of ["explorer-move", "explorer-score", "explorer-prob", "explorer-pv"]) {
        const span = document.createElement("span");
        span.className = className;
        button.append(span);
      }
      li.append(button);
      return li;
    });
    list.replaceChildren(...(items.length ? [head, ...items] : []));
  }
  rows().forEach((button, index) => {
    const line = explorerLines[index];
    const [san, score, probability, pv] = button.children;
    san.textContent = line.move.san;
    score.textContent = formatScore(line.whiteScore);
    probability.textContent = explorerProbability(line);
    pv.textContent = line.pv.slice(1).join(" ");
    button.classList.toggle("hover", index === explorerHover);
    button.title = `${line.pv.join(" ")}${index === 0 ? "  (Space)" : ""}`;
    button.setAttribute("aria-label", `${line.move.san}, evaluation ${score.textContent}, ` +
      `played in ${probability.textContent} of games`);
  });
  renderLichessInfo();
  ui.explorerInfo.textContent = message ?? (explorerLines.length
    ? `Depth ${explorerDepth}${explorerSearching ? " · still searching…" : ""}`
    : explorerSearching ? "Stockfish is thinking…" : "");
}

// ------------------------------------------------------ lichess explorer

/** How often players chose this move: "34%", "2.5%", "<0.1%"; "-" while the query is pending. */
function explorerProbability(line) {
  const stats = lichessStats.get(explorerFen);
  if (!stats) return lichessFailed.has(explorerFen) || !lichessToken() ? "?" : "-";
  if (!stats.total) return "n/a";
  return formatShare(stats, line.move.san);
}

/** Whether Lichess should be asked about positions now: in Explorer, or in Shadow when turned on. */
function lichessQueriesWanted() {
  return mode === "explore" || (mode === "shadow" && ui.shadowLichessOdds.checked);
}

/** How often a move was played in stats (with games): "34%", "2.5%", "<0.1%" or "0%". */
function formatShare(stats, san) {
  const share = (stats.games.get(san) ?? 0) / stats.total * 100;
  if (share === 0) return "0%";
  if (share < 0.1) return "<0.1%";
  return share < 10 ? `${share.toFixed(1)}%` : `${Math.round(share)}%`;
}

function renderLichessInfo() {
  let text = "";
  const stats = lichessStats.get(explorerFen);
  if (!lichessToken()) text = "Add a LiChess Token in Settings to see how often players choose each move.";
  else if (stats) {
    text = stats.total
      ? `${stats.total.toLocaleString()} Lichess games`
      : "0 Lichess games";
  } else if (lichessFailed.has(explorerFen)) text = `Lichess: ${lichessFailed.get(explorerFen)}`;
  else if (performance.now() < lichessPausedUntil) text = "Lichess asked to slow down; trying again in a minute.";
  else text = "Asking Lichess how often each move is played…";
  ui.explorerLichess.textContent = text;
}

function lichessToken() {
  return ui.lichessToken.value.trim();
}

/** Fetch Lichess statistics for fen (the latest request replaces any not yet sent). */
function requestLichessStats(fen) {
  lichessFailed.delete(fen);  // a position that failed before is tried again
  lichessWanted = fen;
  pumpLichess();
  if (fen === explorerFen) refreshExplorerProbabilities();
}

/** Update the Prob. column and the Lichess note without touching the rest of the list. */
function refreshExplorerProbabilities() {
  ui.explorerLines.querySelectorAll(".explorer-line").forEach((button, index) => {
    if (explorerLines[index]) button.children[2].textContent = explorerProbability(explorerLines[index]);
  });
  renderLichessInfo();
}

/** Send the wanted request if none is in flight and the interval since the last one has passed. */
function pumpLichess() {
  if (lichessBusy || lichessTimer !== null || lichessWanted === null) return;
  const fen = lichessWanted;
  if (!lichessQueriesWanted() || lichessStats.has(fen) || lichessFailed.has(fen) || !lichessToken()) {
    lichessWanted = null;
    if (fen === explorerFen) refreshExplorerProbabilities();
    return;
  }
  const wait = Math.max(lichessLastRequest + LICHESS_MIN_INTERVAL_MS, lichessPausedUntil) - performance.now();
  if (wait > 0) {
    lichessTimer = setTimeout(() => {
      lichessTimer = null;
      pumpLichess();
    }, wait);
    return;
  }
  lichessBusy = true;
  lichessLastRequest = performance.now();
  if (lichessWanted === fen) lichessWanted = null;
  fetchLichessStats(fen, lichessToken())
    .then(stats => lichessStats.set(fen, stats))
    .catch(error => {
      if (error.status === 429) {
        lichessPausedUntil = performance.now() + LICHESS_RATE_LIMITED_PAUSE_MS;
        lichessWanted ??= fen;  // try again after the pause
      } else {
        lichessFailed.set(fen, error.status ? error.message
          : error.name === "TimeoutError" ? "no answer in time." : "could not reach Lichess.");
      }
    })
    .finally(() => {
      lichessBusy = false;
      if (mode === "explore" && fen === explorerFen) refreshExplorerProbabilities();
      if (mode === "shadow" && fen === game.fen()) redraw();  // the move labels gain their share
      pumpLichess();
    });
}

async function fetchLichessStats(fen, token) {
  const url = `${LICHESS_EXPLORER_URL}?${new URLSearchParams({ ...LICHESS_QUERY, fen })}`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const error = new Error(response.status === 401 ? "the LiChess Token was not accepted (check it in Settings)."
      : response.status === 429 ? "too many requests." : `request failed (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  const data = await response.json();
  const games = new Map();
  for (const move of data.moves || []) games.set(move.san, move.white + move.draws + move.black);
  return { total: data.white + data.draws + data.black, games };
}

function explorerLineIndex(target) {
  const button = target?.closest?.(".explorer-line");
  return button ? Number(button.dataset.index) : null;
}

function setExplorerHover(index) {
  if (index === explorerHover) return;
  explorerHover = index;
  for (const button of ui.explorerLines.querySelectorAll(".explorer-line")) {
    button.classList.toggle("hover", Number(button.dataset.index) === index);
  }
  redraw();
}

/** Play the engine move at `index` in the list (0 = Stockfish's best). */
function playExplorerLine(index) {
  const line = explorerLines[index];
  if (mode !== "explore" || !line || !userCanMove()) return;
  selected = null;
  drag = null;
  markedSquares.clear();
  markedArrows.length = 0;
  const move = game.move({ from: line.move.from, to: line.move.to, promotion: line.move.promotion });
  animateComputerMove(move);
  playMoveSound(move);
  afterPositionChange();
}

// ------------------------------------------------------------- tabs

// ---------------------------------------------------------------- export

function buildPgn() {
  const pgn = new Chess(enginePosition().fen);  // sets the SetUp/FEN headers for custom positions
  const you = "You", engine = opponentLabel();
  const d = new Date();
  const pad = n => String(n).padStart(2, "0");
  const exploring = mode === "explore";
  pgn.setHeader("Event", exploring ? "Analysis" : mode === "train" ? training?.title ?? "Training" : "Training game");
  pgn.setHeader("Site", "Chess Trainer");
  pgn.setHeader("Date", `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`);
  if (mode === "train" && training) {
    pgn.setHeader("White", training.white);
    pgn.setHeader("Black", training.black);
  } else {
    pgn.setHeader("White", exploring ? "?" : userColor === "w" ? you : engine);
    pgn.setHeader("Black", exploring ? "?" : userColor === "w" ? engine : you);
  }
  pgn.setHeader("Result", resultString());
  for (const san of game.history()) pgn.move(san);
  return pgn.pgn();
}

function savePgn() {
  const d = new Date();
  const pad = n => String(n).padStart(2, "0");
  const name = `game_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.pgn`;
  const url = URL.createObjectURL(new Blob([buildPgn() + "\n"], { type: "application/x-chess-pgn" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`Saved ${name}`);
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Older browsers / insecure contexts: fall back to a hidden textarea.
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) {
      setStatus("Could not copy to the clipboard.");
      return;
    }
  }
  setStatus(message);
}

// ------------------------------------------------------------- training
//
// Training replays a game from a PGN. The user plays the side that wins: an arrow shows each of
// their moves, which they type in algebraic notation; the other side's moves are played for them.

function randomTrainingPgn() {
  const choices = TRAINING_GAMES.filter(pgn => pgn !== lastTrainingPgn);
  return choices[Math.floor(Math.random() * choices.length)];
}

/** Read a PGN for Training, or throw an Error saying why it can't be used. */
function parseTrainingGame(pgn) {
  if (!pgn.trim()) throw new Error("Paste a game in PGN first.");
  const board = new Chess();
  try {
    board.loadPgn(pgn);
  } catch (error) {
    throw new Error(`Could not read the PGN: ${error.message}`);
  }
  const moves = board.history({ verbose: true });
  if (!moves.length) throw new Error("The PGN has no moves.");
  const headers = board.getHeaders();
  let winner, ending;
  if (board.isCheckmate()) {
    winner = board.turn() === "w" ? "b" : "w";
    ending = "checkmate";
  } else if (headers.Result === "1-0" || headers.Result === "0-1") {
    winner = headers.Result === "1-0" ? "w" : "b";
    ending = `${winner === "w" ? "Black" : "White"} resigned`;
  } else {
    throw new Error("This game has no winner, so there is no side to play. Training needs a game " +
      "that ends in checkmate or has a 1-0 or 0-1 result.");
  }
  const known = value => (value && !/^[?.\s]*$/.test(value) ? value : null);  // PGN uses "?" and "????.??.??" for unknown
  return {
    title: known(headers.Event) ?? "Game",
    white: known(headers.White) ?? "White",
    black: known(headers.Black) ?? "Black",
    date: known(headers.Date),
    startFen: moves[0].before,
    moves,
    winner,
    ending,
  };
}

/** Load a game into Training mode (switching to it) and start it. */
function startTraining(pgn, parsed = parseTrainingGame(pgn)) {
  training = parsed;
  lastTrainingPgn = pgn;
  if (mode === "train") newGame();
  else selectMode("train");
  setStatus(`Loaded ${training.title}. You play ${training.winner === "w" ? "White" : "Black"}.`);
}

/** Called by startGame() in Training mode: set the board to the game's start, ready to replay it. */
function resetTraining() {
  if (!training) {
    const pgn = randomTrainingPgn();
    training = parseTrainingGame(pgn);
    lastTrainingPgn = pgn;
  }
  game.load(training.startFen);
  userColor = training.winner;
  flipped = userColor === "b";
  trainIndex = 0;
  trainInput = "";
  trainError = "";
  trainMisses = 0;
  trainTimes = [];
  trainFinished = false;
  ui.trainStats.hidden = true;
}

/** The arrow for the move the user is to type, or null. */
function trainingArrow() {
  if (mode !== "train" || !training || trainFinished || game.turn() !== userColor) return null;
  return training.moves[trainIndex] ?? null;
}

function trainingAwaitsUser() {
  return mode === "train" && training && !trainFinished && trainIndex < training.moves.length &&
    game.turn() === userColor;
}

/** After each move: finish, play the other side's reply, or wait for the user's move. */
function trainingStep() {
  if (trainIndex >= training.moves.length) {
    finishTraining();
    return;
  }
  if (game.turn() !== userColor) {
    const started = gen, ply = trainIndex;
    setStatus(`${training.moves[ply].color === "w" ? "White" : "Black"} to move…`);
    renderTraining();
    setTimeout(() => {
      if (started === gen && ply === trainIndex && mode === "train") playTrainingMove();
    }, TRAINING_REPLY_DELAY_MS);
    return;
  }
  trainMoveStart = performance.now();
  trainMisses = 0;
  setStatus(`Your move (${userColor === "w" ? "White" : "Black"}): type the arrowed move and press Enter.`);
  renderTraining();
}

/** Play the game's next move on the board. */
function playTrainingMove() {
  const move = game.move(training.moves[trainIndex].san);
  trainIndex++;
  markedSquares.clear();
  markedArrows.length = 0;
  animateComputerMove(move);
  playMoveSound(move);
  afterPositionChange();
}

/** Keys while a training game is on: the move being typed. Returns whether the key was used. */
function onTrainingKey(e) {
  if (trainFinished || e.ctrlKey || e.metaKey || e.altKey) return false;
  const { key } = e;
  // Every character key belongs to the move being typed, so a stray "n" can't start a new game.
  const typing = key === "Enter" || key === "Backspace" || key === "Escape" || key.length === 1;
  if (!typing) return false;
  e.preventDefault();  // Enter mustn't press a focused button, nor Space scroll
  if (!trainingAwaitsUser()) return true;
  if (key === "Enter") submitTrainingMove();
  else if (key === "Backspace") trainInput = trainInput.slice(0, -1);
  else if (key === "Escape") trainInput = "";
  else if (TRAINING_INPUT.test(key) && trainInput.length < 10) trainInput += key;
  else return true;
  if (key !== "Enter" && key !== "Escape") trainError = "";
  renderTraining();
  return true;
}

/** SAN to compare typed moves by: check marks and annotations optional, 0-0 for O-O allowed. */
function normalizeSan(san) {
  return san.trim().replace(/[+#!?]/g, "").replace(/0/g, "O");
}

function submitTrainingMove() {
  const typed = trainInput.trim();
  if (!typed) return;
  const expected = training.moves[trainIndex];
  trainInput = "";
  if (normalizeSan(typed) !== normalizeSan(expected.san)) {
    trainMisses++;
    trainError = `"${typed}" is not the arrowed move. Try again.`;
    return;
  }
  trainError = "";
  trainTimes.push({ ply: trainIndex, san: expected.san, ms: performance.now() - trainMoveStart, misses: trainMisses });
  playTrainingMove();
}

const formatSeconds = ms => `${(ms / 1000).toFixed(1)} s`;

/** The move number and dots for a ply of the training game, e.g. "12." or "12…". */
function trainingMoveNumber(ply) {
  const move = training.moves[ply];
  const fullMove = Number(move.before.split(" ")[5]) || 1;
  return `${fullMove}${move.color === "w" ? "." : "…"}`;
}

function renderTraining() {
  if (!training) return;
  const side = userColor === "w" ? "White" : "Black";
  ui.trainTitle.replaceChildren(
    Object.assign(document.createElement("strong"), { textContent: training.title }),
    ` — ${training.white} vs ${training.black}${training.date ? ` (${training.date})` : ""}. You play ${side}.`);
  const awaiting = trainingAwaitsUser();
  ui.trainInput.classList.toggle("active", awaiting);
  ui.trainInput.classList.toggle("waiting", !awaiting);
  ui.trainInput.textContent = awaiting ? trainInput
    : trainFinished ? "Game complete" : "Waiting for the other side…";
  ui.trainError.textContent = trainError;
  const yourMoves = training.moves.filter(move => move.color === userColor).length;
  const last = trainTimes.at(-1);
  ui.trainProgress.textContent = `Your moves: ${trainTimes.length} / ${yourMoves}` +
    (last ? ` · last ${last.san} in ${formatSeconds(last.ms)}` : "");
}

function finishTraining() {
  trainFinished = true;
  const times = trainTimes.map(entry => entry.ms);
  const total = times.reduce((sum, ms) => sum + ms, 0);
  const misses = trainTimes.reduce((sum, entry) => sum + entry.misses, 0);
  const average = times.length ? total / times.length : 0;
  const fastest = trainTimes.reduce((a, b) => (b.ms < a.ms ? b : a), trainTimes[0]);
  const slowest = trainTimes.reduce((a, b) => (b.ms > a.ms ? b : a), trainTimes[0]);
  const ending = training.ending === "checkmate" ? "Checkmate" : training.ending;
  const summary = `${ending}! ${trainTimes.length} moves in ${formatSeconds(total)} ` +
    `(average ${formatSeconds(average)}), ${misses} wrong ${misses === 1 ? "entry" : "entries"}.`;

  const lines = [
    summary,
    fastest ? `Fastest: ${fastest.san} (${formatSeconds(fastest.ms)}) · slowest: ${slowest.san} (${formatSeconds(slowest.ms)})` : "",
  ].filter(Boolean).map(text => Object.assign(document.createElement("p"), { textContent: text }));
  const table = document.createElement("table");
  const head = table.createTHead().insertRow();
  for (const text of ["#", "Move", "Time", "Wrong"]) head.append(Object.assign(document.createElement("th"), { textContent: text }));
  const body = table.createTBody();
  for (const entry of trainTimes) {
    const row = body.insertRow();
    for (const text of [trainingMoveNumber(entry.ply), entry.san, formatSeconds(entry.ms), entry.misses || ""]) {
      row.insertCell().textContent = text;
    }
    if (entry.ms > average * 1.5 && entry.ms > 2000) row.cells[2].className = "slow";
  }
  const scroll = Object.assign(document.createElement("div"), { className: "train-stats-scroll" });
  scroll.append(table);
  ui.trainStats.replaceChildren(...lines, scroll);
  ui.trainStats.hidden = false;
  renderTraining();
  setStatus(`Training complete — ${summary}`);
  openGameOver(lines.map(p => p.textContent).join(" "), "Training complete");
}

// ------------------------------------------------------------------ start

const urlParams = new URLSearchParams(window.location.search);
const initialFen = urlParams.get("fen");
const initialGoal = urlParams.get("goal");
const initialColor = urlParams.get("color");
let fenColor = null;
const startupMessages = [];
if (initialGoal !== null) {
  if (initialGoal === "win" || initialGoal === "draw") {
    puzzleGoal = initialGoal;
    mode = "puzzle";
  } else {
    startupMessages.push(`Invalid goal URL parameter: ${initialGoal}`);
  }
}
if (initialFen) {
  const { ok, error } = validatePosition(initialFen);
  if (ok) {
    fenColor = initialFen.split(/\s+/)[1] === "b" ? "black" : "white";
    playStartFen = initialFen;
    puzzleStartFen = initialFen;
  } else {
    startupMessages.push(`Invalid FEN URL parameter: ${error}`);
  }
}
if (initialColor !== null && initialColor !== "black" && initialColor !== "white") {
  startupMessages.push(`Invalid color URL parameter: ${initialColor}`);
}

buildUi();
const playerColor = initialColor === "black" || initialColor === "white" ? initialColor : fenColor;
if (playerColor) {
  document.querySelector(`input[name=playAs][value="${playerColor}"]`).checked = true;
}
loadPieceImages();
newGame(mode === "puzzle" ? puzzleStartFen : playStartFen);
if (startupMessages.length) setStatus(startupMessages.join(" "));
