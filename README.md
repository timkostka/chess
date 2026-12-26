# Chess Trainer

Play and train against Stockfish in your browser: **[https://timkostka.github.io/chess/]**

A static web app (no server, no build step). Stockfish 19 runs locally in your browser as
WebAssembly, so it works offline once loaded and nothing is sent anywhere.

## Features

- Drag-and-drop or click-to-move, legal-move dots, last-move and check highlights
- Captured-piece displays and material advantage above and below the board
- Play as White, Black or Random; flip board
- Engine: Stockfish 19 **Lite** (1.8 MB, default) or **Full** (99 MB download, strongest; only fetched when chosen)
- Stockfish strength: Skill Level 0–20 or an Elo limit (1320–3190), adjustable think time
- Undo (takes back your move and Stockfish's reply)
- Full-strength evaluation bar and suggested-move arrows, optionally labelled with each move and
  its evaluation
- Move list, save/copy PGN, copy FEN
- Load a position from a URL-encoded FEN using `?fen=...` (defaults to the starting position)
- Puzzle mode with win or draw goals, progress tracking, and restartable FEN positions; add
  `?goal=win` or `?goal=draw` to open a puzzle directly
- Explorer mode: move for both sides while Stockfish lists its top five moves with their
  evaluation; point at one to see it on the board, click it to play it, or press Space to play
  the top move. With a Lichess API token (Settings), a "Prob." column shows how often Lichess
  rapid players rated 1200–2000 chose each move. Explorer's thinking time and depth limit are in
  Settings
- Training mode replays a game from its PGN so you can practise notation: you play the winning
  side, an arrow shows each of your moves, and you type it (e.g. `Nc3`, then Enter; Backspace
  deletes, Esc clears). Wrong entries are rejected. The other side's moves are played for you,
  and when the game ends you get how long each move took to type. Load your own PGN or pick a
  random game from the 10 built-in ones (`training-games.js`)
- Shadow mode watches a shared window or screen, finds the chessboard in it automatically (it
  searches the current frame right away, and again a second after each search that finds none;
  a large frame is searched at half or a third of its size first, its box then fitted to the
  grid lines at full size, and searched at full size only if that finds no board),
  reads the position locally, and shows Stockfish suggestions. When the board changes, it is
  re-read in the same place once it is still, without searching the screen again; only if the
  board is no longer there is the screen searched. The screen is sampled every 250 ms, and every
  80 ms while a changed board settles (both can be set in Settings). Each time a board is found by searching, the
  side on the bottom is worked out from where the pieces stand (the side whose pieces, weighted
  towards the king and pawns, sit higher up is on top). The light and dark square
  colours are read from the frame, and when exactly two squares are tinted with the same colour
  overlay (the site's last-move highlight, in any colour), the side to move is set from the colour
  of the piece that moved. The panel's "Colors" line shows the light, dark and last-move colours
  found (a red ✕ for any that weren't; point at a swatch for its hex value). Choose another
  orientation or turn, and adjust the Shadow engine depth and time limits in Settings if needed.
  Moves made on the board (for either side) get suggestions for the side to move next; while the
  board shows your own moves it stops
  following the screen and its squares are lighter, until Restore (or undoing back to the start)
  returns to the position on the screen. With a Lichess token and "Show move probability in
  Shadow move annotations" on, each suggested move's label gains a third line: how often Lichess
  rapid players rated 1200–2000 chose that move (shown only when Lichess has games for the
  position). The most popular moves (together 90% of the games) are then shown too, even when
  the engine doesn't suggest them, and each arrow gets a black outline as thick as the move is
  popular (up to 0.05 of a square for a move everyone plays). Screen sharing requires browser permission and HTTPS or localhost.
  Tick "Save captured FENs to a file" in Settings and choose a file to add each position to it as
  a line once its moves have been suggested and the board has stayed unchanged for 5 seconds;
  choosing an existing file replaces it (Edge and Chrome only).
- Appearance: 8 piece sets (default "neo", see [pieces/README.md](pieces/README.md)) plus Unicode,
  and 4 board colours (default chess.com-style green)
- Settings (training options, Stockfish strength, engine and appearance) are in the Settings
  dialog below the mode tabs, and are remembered in the browser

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
| `index.html`, `style.css`, `app.js` | The app |
| `vision.js`, `vision/` | Shadow mode's board reader, run in a worker: `detect.js` finds the board, `rookognition.js` and `pieces.{json,bin}` classify the squares |
| `tools/export_rookognition.py` | Writes `vision/pieces.{json,bin}` from a trained rookognition model |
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
- Shadow board detection (`vision/detect.js`) is a JavaScript port of `detect.py` from
  [MilanWhite/ChessBoardDetection](https://github.com/MilanWhite/ChessBoardDetection) (commit `410b8fa`).
  That repository has no licence file.
- The square classifier is the rookognition PieceNet model, trained on squares rendered with the
  Neo pieces (see [pieces/README.md](pieces/README.md)), reading each square at 32×32 pixels. To
  update it after retraining:
  `../rookognition/.venv/Scripts/python tools/export_rookognition.py ../rookognition/models/pieces_32.pt vision/pieces`
