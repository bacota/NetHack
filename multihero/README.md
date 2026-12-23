# NetHack for several players

A server that runs NetHack games and a client for the browser. The design is
in `DEVEL/multihero-plan.md`; it is being built in stages. **So far a game has
one hero**, who is played in the browser.

## Running it

Node.js 22 or later is needed, and an installed engine built from this source
tree:

    cd multihero
    npm install
    test/build-engine.sh -p /some/directory
    MULTIHERO_PASSWORD=... npm start -- --engine /some/directory/playground

Then open http://127.0.0.1:8080/. The password is needed to create a game.
Creating one gives a link, which is the key to its hero.

`--games DIR` says where games are kept (`games/`), `--port` and `--host` where
the server listens. It has no encryption of its own: to let others in, put a
reverse proxy with TLS in front, and give the address that players see with
`--origin https://...` if the proxy changes the `Host` header.

^C saves all games and stops the server. They go on when their players come
back.

## Tests

    npm test                # needs a C compiler; several minutes
    npm run test:browser    # npx playwright install chromium, once

`NH_TESTTURNS=3000 npm test` plays shorter games in `regression.test.mjs`.

| Test | What it shows |
|---|---|
| `regression` | games with one hero are exactly those of the original |
| `classification` | every variable of the core is known to belong to a hero, a level or the game |
| `engine` | the engine's server mode, without a server |
| `server` | the server with real engines |
| `browser/` | the client in Chromium |
