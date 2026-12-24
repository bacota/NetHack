# NetHack for several players

A server that runs NetHack games and a client for the browser. The design is
in `DEVEL/multihero-plan.md`.

A game has one to six heroes, each played in a browser of their own.

Heroes can go their own ways, and are all in the same turn wherever they are.
They can attack each other; the game asks first, unless the `confirm` option is
off. When one dies or gives up, their player gets a log of the adventure, and
the others play on.

## Running it

Node.js 22 or later is needed, and an installed engine built from this source
tree:

    cd multihero
    npm install
    test/build-engine.sh -p /some/directory
    npm start -- --engine /some/directory/playground

Then open http://127.0.0.1:8080/. There a player can

- **create a game**: give it a name, and say how many players it is for
- **join a new game** by its name, until all its places are taken
- **rejoin a game** by its name and the name of their hero.

Each player chooses a hero after that. The game starts when everybody has
chosen one, or when its creator starts it without the others. The name of a
game can be used again when the game has ended.

**There are no passwords yet.** Anybody who can reach the server can create
games, and whoever knows the names of a game and of a hero can play that hero.

`--games DIR` says where games are kept (`games/`), `--port` and `--host` where
the server listens. It has no encryption of its own: to let others in, put a
reverse proxy with TLS in front, and give the address that players see with
`--origin https://...` if the proxy changes the `Host` header.

^C saves all games and stops the server. They go on when their players come
back.

## Saving, leaving and coming back

The game is also written to disk every 100 turns, and soon after somebody has
changed levels. If the engine crashes, or the whole computer does, it goes on
from there. The old saved game is replaced only when the new one is complete.

- **A player who closes the page** can come back within two minutes as if
  nothing had happened. After that the others play on: the hero passes turns,
  and is set aside, off the map, once nothing has threatened them for 20 turns.
  No time passes for them, and they return with their player.
- **A player whose network fails** is noticed within a minute, because their
  browser no longer answers the server; then the two minutes begin. Their page
  checks the connection too, every ten seconds and when it is shown again, and
  makes a new one if the server doesn't answer.
- **A player with a slow network** holds up nobody but the players of the same
  game. What is out of date by the time it could be sent is left out: they get
  the present screen instead.
- **When nobody is left**, the game is saved and stops.
- **When nobody makes a move for 15 minutes**, the game is saved and stops too.
  Everybody is warned 5 minutes before. A waiting room is closed likewise.
  `--idle-minutes N` changes the time; 0 means never.
- **Before the first turn, and in the tutorial**, there is nothing to save yet.
  If the game stops then, it starts again with the same heroes when all players
  are back.
- **The `S` command** saves a game with one player. With several it is a
  suggestion, and the game is saved when everybody who is there agrees.
- **A saved game goes on** when everybody is back. If some are missing, the
  others can agree to go on without them; the heroes of the missing ones are
  set aside. By default this takes more than half of the players. Whoever
  creates the game can choose *everyone*, *more than half* or *anyone*. A week
  after the game was saved, anybody may go on alone.
- **A time limit for an action** can be set when the game is created. Then a
  hero whose player is too slow passes turns until the player presses a key.
- A game that was never started is deleted after a week. A saved one is kept,
  and so is its name.

An engine can only read games that it has saved itself. The server therefore
keeps a copy of each engine that some game needs, in `.engines` in the
directory for the games, and goes on using it for that game after an update.

## The parts

| Directory | What is in it |
|---|---|
| `client/` | the page: landing page, waiting room, terminal |
| `server/` | the server: `host.mjs` has the connections, `games.mjs` the games that are open, `game.mjs` one game, `engine.mjs` its NetHack process, `store-local.mjs` what is kept on disk. On AWS: `container.mjs` instead of `host.mjs`, `store-aws.mjs` instead of `store-local.mjs`, `slot.mjs` the lease that keeps two containers from running the same game, `cloud.mjs` the address and the end of the container |
| `../terraform/` | how it gets to AWS; its `README.md` says how to do that |
| `container/` | the image for AWS, and `supervisor.sh`, which starts the server again if it dies |
| `lambda/` | the Lambda on AWS that answers the landing page and starts the container |
| `shared/` | what the server has in common with it (`DEVEL/multihero-aws-plan.md`): who may create, join or rejoin which game; `registry.mjs` is the table on DynamoDB |

## Tests

    npm test                # needs a C compiler; several minutes
    npm run test:browser    # npx playwright install chromium, once

`registry`, `aws`, `container` and `lambda` need DynamoDB Local, Amazon's version of the database for
tests, which runs on Java 21. `test/get-dynamodb-local.sh` downloads it, once.
Without it these tests are reported as skipped.

`NH_TESTTURNS=3000 npm test` plays shorter games in `regression` and `heroes`,
and `NH_TESTSEEDS` says how many.

| Test | What it shows |
|---|---|
| `regression` | games with one hero are exactly those of the original |
| `classification` | every variable of the core is known to belong to a hero, a level or the game |
| `engine` | the engine's server mode, without a server |
| `connection` | however the server disappears, the engine saves the game and ends |
| `server` | the server with real engines |
| `heroes` | games with several heroes, fuzzed and played by scripted clients |
| `scenes` | what heroes do to each other, played by script in wizard mode |
| `levels` | heroes on different levels, likewise |
| `quests` | a quest for every role: large games, each hero through their own portal and back |
| `shops` | heroes in the same shop, by script |
| `shared` | genocide, and who killed what |
| `saving` | saving and going on, fuzzed and by script; a game that is restored and saved again is the same |
| `several` | the server with several players: votes, absent players, time limits, crashes |
| `registry` | the records of games, in files and in DynamoDB; owners, leases, and what the Lambda sees |
| `aws` | games that move from one container to the next, uploads that fail, containers that die or lose their games, with a stand-in for S3 |
| `container` | the container for AWS as a whole: its supervisor and the server as processes of their own, killed, frozen, and stopped with 40 games. `NH_TESTCONTAINER` runs the same tests in an image |
| `lambda` | the Lambda, with every state that the container may be in |
| `terraform`, `deploy` | the files in `../terraform` and its script, without AWS |
| `browser/` | the client in Chromium |

`test/check.mjs URL` plays a short game on a server that is running somewhere.
