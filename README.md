# Chess Trainer

Play and train against Stockfish in your browser: **[https://timkostka.github.io/chess/]**

A static web app (no server, no build step). Stockfish 19 runs locally in your browser as
WebAssembly, so it works offline once loaded and nothing is sent anywhere.a

## Features

- Drag-and-drop or click-to-move, legal-move dots, last-move and check highlights
- Captured-piece displays and material advantage above and below the board
- Play as White, Black or Random; flip board
- Engine: Stockfish 19 **Lite** (1.8 MB, default) or **Full** (99 MB download, strongest; only fetched when chosen)
- Stockfish strength: Skill Level 0–20 or an Elo limit (1320–3190), adjustable think time
- Undo (takes back your move and Stockfish's reply)
- Full-strength evaluation bar and suggested-move arrows
- Move list, save/copy PGN, copy FEN
- Load a position from a URL-encoded FEN using `?fen=...` (defaults to the starting position)
- Puzzle mode with win or draw goals, progress tracking, and restartable FEN positions; add
  `?goal=win` or `?goal=draw` to open a puzzle directly
- Shadow mode watches a user-selected screen region, detects and reads a stable chessboard locally,
  and shows Stockfish suggestions. White on bottom and White to move are the defaults; choose
  another orientation or turn, and adjust Shadow engine depth and time limits if needed. Screen
  sharing requires browser permission and HTTPS or localhost.
- Appearance: 8 piece sets (default "neo", see [pieces/README.md](pieces/README.md)) plus Unicode,
  and 4 board colours (default chess.com-style green)
- Settings are remembered in the browser

Shortcuts: <kbd>N</kbd> new game, <kbd>Z</kbd> / <kbd>Ctrl+Z</kbd> undo, <kbd>F</kbd> flip.

## Run locally

Web Workers and WebAssembly don't load from `file://`, so serve the folder over HTTP:

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

## Layout

### iPhone Home Screen icon

`apple-touch-icon.png` is the 180×180 PNG made from the supplied green pawn and graduation
cap picture. `index.html` links it using `rel="apple-touch-icon"` with a relative URL so it
also works under the GitHub Pages `/chess/` path.

After publishing the updated files, open the website in Safari and choose **Share → Add to
Home Screen**. If an existing shortcut still shows the old icon, remove that shortcut and
add the website again.

### Files

| Path | What |
|---|---|
| `index.html`, `style.css`, `app.js`, `vision.js`, `vision/` | The app and local Shadow-mode board detection and CNN recognition |
| `vendor/stockfish/` | [Stockfish.js](https://github.com/nmrugg/stockfish.js) 19.0.1, single-threaded builds: lite and full |
| `vendor/chess.js/` | [chess.js](https://github.com/jhlywa/chess.js) 1.4.0 (move generation, PGN) |
| `pieces/` | Piece images from [lichess](https://github.com/lichess-org/lila/tree/master/public/piece) |

Only single-threaded builds are used: the multi-threaded ones need cross-origin-isolation
headers, which GitHub Pages can't send. Lite (≈1.8 MB) is the default; it uses a smaller
network than Full but is still far stronger than any human. Full (≈99 MB) is downloaded only
when picked in the Engine list, once per page load for both engines, and then comes from the
browser cache. The choice is remembered.

## Licences

- Stockfish is GPLv3 — see [vendor/stockfish/Copying.txt](vendor/stockfish/Copying.txt); source at
  [official-stockfish/Stockfish](https://github.com/official-stockfish/Stockfish) and
  [nmrugg/stockfish.js](https://github.com/nmrugg/stockfish.js).
- chess.js is BSD-2-Clause — see [vendor/chess.js/LICENSE](vendor/chess.js/LICENSE).
- Piece sets: see [pieces/README.md](pieces/README.md) (some are CC BY-NC-SA 4.0, non-commercial use).
- Shadow vision is based on [fishchesstrainer/chess at commit `2052553`](https://github.com/fishchesstrainer/chess/commit/20525537b1e3a90fdbcaf49bb88aba9a2c648cd7). Piece-set credits and licence details are in [vision/LICENSES.md](vision/LICENSES.md).
