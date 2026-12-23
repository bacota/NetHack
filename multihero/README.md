# NetHack for several players

A server that runs NetHack games and a client for the browser. The design is
in `DEVEL/multihero-plan.md`; it is being built in stages.

A game has one to six heroes, each played in a browser of their own. **With
more than one, it is not finished yet**: such a game can't be saved, so it is
lost when the server stops, and shops and quests don't know yet that there are
several heroes.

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
    MULTIHERO_PASSWORD=... npm start -- --engine /some/directory/playground

Then open http://127.0.0.1:8080/. The password is needed to create a game.
Each player gets a link, which is the key to their hero. The game starts when
everybody has chosen one, or when its creator starts it without the others.

`--games DIR` says where games are kept (`games/`), `--port` and `--host` where
the server listens. It has no encryption of its own: to let others in, put a
reverse proxy with TLS in front, and give the address that players see with
`--origin https://...` if the proxy changes the `Host` header.

^C saves the games with one hero and stops the server. They go on when their players come
back.

## Tests

    npm test                # needs a C compiler; several minutes
    npm run test:browser    # npx playwright install chromium, once

`NH_TESTTURNS=3000 npm test` plays shorter games in `regression` and `heroes`.

| Test | What it shows |
|---|---|
| `regression` | games with one hero are exactly those of the original |
| `classification` | every variable of the core is known to belong to a hero, a level or the game |
| `engine` | the engine's server mode, without a server |
| `server` | the server with real engines |
| `heroes` | games with several heroes, fuzzed and played by scripted clients |
| `scenes` | what heroes do to each other, played by script in wizard mode |
| `levels` | heroes on different levels, likewise |
| `browser/` | the client in Chromium |
