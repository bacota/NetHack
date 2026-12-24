// Everything but the terminal: the landing page, the connection to the
// server, the choice of a hero, and the line above the game.  Text messages
// are JSON (server/host.mjs); binary ones go to and from the terminal.
//
// Before every connection the page asks whether it may play (POST api/play);
// on AWS that also starts the server if it isn't running.

import { createTerminal } from './term.mjs';

const RETRY_MS = 2000;
// after a lost connection, or while the server starts
const GIVE_UP_MS = 5 * 60_000;
const NOTICE_MS = 10_000;
// how often to check that the server is still there, and how long it has to
// answer or to accept a connection
const CHECK_MS = 10_000;
const ANSWER_MS = 5000;
const ASK_MS = 15_000;
const ASPECTS = [
    ['role', 'roles'], ['race', 'races'], ['gender', 'genders'], ['align', 'alignments'],
];

const $ = (id) => document.getElementById(id);
// the game that this page is for: { game, hero }, without a hero before one
// is chosen; null on the landing page
let session = null;
let isPlaying = false;      // the server has said hello on this connection
let lostSince = null;       // when the connection was lost
let startingSince = null;   // when the server was first said to be starting
let retryTimer = null;
let socket = null;
let answerTimer = null;    // while something must come from the server
let terminal = null;
let ownPlace = null;
let rules = null;
let places = [];
let isOver = false;

function show(id) {
    for (const page of ['landing', 'lobby', 'game'])
        $(page).hidden = page !== id;
}

function showProblem(text) {
    $('problem').textContent = text;
    $('problem').hidden = !text;
}

function showWaiting(text) {
    $('waiting').textContent = text;
    $('waiting').hidden = !text;
}

// the game doesn't go on by itself, but the player can come back to it
function offerReturn(text, button = 'Rejoin') {
    $('return-text').textContent = text;
    $('return-button').textContent = button;
    $('return').hidden = !text;
}

// nobody has made a move for a while
function showIdle(text) {
    $('idle-text').textContent = text;
    $('idle').hidden = !text;
    // for a page in the background
    document.title = text ? 'Still there? \u2013 NetHack' : 'NetHack';
}

const minutes = (ms) => {
    const n = Math.round(ms / 60_000);
    return n === 1 ? '1 minute' : `${n} minutes`;
};

const send = (message) => socket.send(JSON.stringify(message));

// --- the address: #join/GAME or #rejoin/GAME/HERO, which holds nothing
// secret and fills in the form

const addressOf = ({ game, hero }) =>
    `#${[hero ? 'rejoin' : 'join', game, ...(hero ? [hero] : [])].map(encodeURIComponent).join('/')}`;

function readAddress() {
    try {
        const [action, game, hero] = location.hash.slice(1).split('/').map(decodeURIComponent);
        if (game && (action === 'join' || (action === 'rejoin' && hero)))
            return { game, hero: action === 'rejoin' ? hero : undefined };
    } catch {
        // not one of ours
    }
    return null;
}

function setSession(wanted) {
    session = wanted;
    // unlike a change of location.hash, this doesn't cause an event
    history.replaceState(null, '', addressOf(session));
}

function showTerminal() {
    show('game');
    // its size depends on that of the visible element
    terminal ??= createTerminal($('terminal'), (bytes) => {
        if (socket?.readyState === WebSocket.OPEN)
            socket.send(bytes);
    });
    terminal.focus();
}

// the choices that go with those already made
function updateChoices() {
    const wanted = ASPECTS.map(([key, list]) => rules[list].indexOf($(key).value));
    ASPECTS.forEach(([key], i) => {
        for (const option of $(key).options) {
            const value = option.index - 1;     // the first is "any"
            option.disabled = value >= 0 && !rules.combinations.some((combination) =>
                combination.every((v, j) => (j === i ? v === value
                    : wanted[j] < 0 || v === wanted[j])));
        }
    });
}

function fillChoices() {
    for (const [key, list] of ASPECTS)
        $(key).replaceChildren(new Option('any', ''), ...rules[list].map((name) => new Option(name)));
    updateChoices();
}

const nameOf = (place) => places[place]?.hero?.name ?? 'another player';

function showPlaces() {
    $('places').replaceChildren(...places.map(({ hero, isConnected, fate }, i) => {
        const item = document.createElement('li');
        const who = i === ownPlace ? 'You' : `Player ${i + 1}`;
        const what = hero
            ? [hero.name, hero.gender, hero.align, hero.race, hero.role].filter(Boolean).join(' ')
            : 'no hero yet';
        const state = fate ? ' (no longer in the game)' : isConnected ? '' : ' (not connected)';
        item.textContent = `${who}: ${what}${state}`;
        return item;
    }));
}

// a saved game that waits for its players
function showSaved({ saved, start }) {
    $('hero-form').hidden = Boolean(saved);
    $('saved-hint').hidden = !saved;
    $('start-vote').hidden = !start?.isAllowed || Boolean(places[ownPlace]?.fate);
    $('lobby-title').textContent = saved ? 'Saved game' : 'Your hero';
    const free = places.filter(({ hero, isConnected }) => !hero && !isConnected).length;
    $('game-hint').textContent = `The game "${session.game}" is for ${places.length} `
        + `${places.length === 1 ? 'player' : 'players'}`
        + `${free ? `, and ${free} ${free === 1 ? 'place is' : 'places are'} free` : ''}.`;
    $('invite').hidden = !free;
    $('link').value = new URL(addressOf({ game: session.game }), location.href).href;
    if (!saved)
        return;
    $('hero-waiting').hidden = true;
    $('start').hidden = true;
    $('saved-hint').textContent = `The game was saved${saved.turn ? ` in turn ${saved.turn}` : ''} on `
        + `${new Date(saved.at).toLocaleString()}. It goes on when all players are back.`;
    const yes = start?.yes ?? [];
    $('start-votes').textContent = yes.length
        ? `Agreed: ${yes.map(nameOf).join(', ')}. Everyone who is here must agree.` : '';
    $('vote-start').disabled = yes.includes(ownPlace);
}

function showMissing() {
    const missing = places.filter(({ isConnected, fate }) => !isConnected && !fate)
        .map(({ hero, isAside }) => `${hero?.name}${isAside ? ' (set aside)' : ''}`);
    $('missing').hidden = !missing.length;
    $('missing').textContent = `Not here: ${missing.join(', ')}`;
}

function showProposal(proposal) {
    $('save-vote').hidden = !proposal || isOver;
    if (!proposal)
        return;
    const others = proposal.yes.filter((place) => place !== proposal.by).map(nameOf);
    $('save-votes').textContent = `${proposal.by === ownPlace ? 'You suggest' : `${nameOf(proposal.by)} suggests`}`
        + ` to save the game and stop.${others.length ? ` Agreed: ${others.join(', ')}.` : ''}`;
    $('vote-save').hidden = proposal.yes.includes(ownPlace);
}

const LOST = 'The connection to the server is lost; trying again.';
const howToReturn = () => `To go on later, choose "Rejoin a game" on the start page, with the game `
    + `"${session.game}"${session.hero ? ` and the hero ${session.hero}` : ''}.`;
const FATES = {
    died: 'Your hero has died.',
    quit: 'Your hero has given up.',
    escaped: 'Your hero has escaped from the dungeon.',
    ascended: 'Your hero has ascended.',
};

const onMessage = {
    hello(message) {
        isPlaying = true;
        lostSince = null;
        startingSince = null;
        ownPlace = message.place;
        rules = message.rules;
        isOver = false;
        setSession({ ...session, game: message.game });
        showProblem('');
        showWaiting('');
        $('over').hidden = true;
        $('log').hidden = true;
        // a new connection to the same game keeps what has been chosen
        if (!$('role').options.length)
            fillChoices();
    },
    place(message) {
        ownPlace = message.place;
    },
    lobby(message) {
        places = message.places;
        const ownHero = places[ownPlace]?.hero;
        const isChosen = Boolean(ownHero);
        if (isChosen && session.hero !== ownHero.name)
            setSession({ ...session, hero: ownHero.name });
        $('start').hidden = ownPlace !== 0 || !isChosen || places.length === 1;
        $('hero-waiting').hidden = !isChosen;
        showPlaces();
        showSaved(message);
        showMissing();
        if (message.state === 'gathering') {
            show('lobby');
        } else if (message.state === 'running') {
            isOver = Boolean(places[ownPlace]?.fate);
            showTerminal();
        }
        showProposal(message.proposal);
    },
    waiting({ place }) {
        if (isOver)
            return;             // it's among the others now
        $('status').textContent = place === ownPlace ? 'Your turn'
            : `Waiting for ${nameOf(place)}`;
    },
    restarted({ turn }) {
        showProblem(`The game had crashed. It goes on from turn ${turn}.`);
        setTimeout(showProblem, NOTICE_MS, '');
    },
    idle({ endsInMs, quietMs }) {
        const time = new Date(Date.now() + endsInMs)
            .toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const what = $('game').hidden ? 'This waiting room will be closed'
            : 'The game will be saved and stopped';
        showIdle(endsInMs === null || isOver ? '' : `Nobody has made a move for ${minutes(quietMs)}. `
            + `${what} at ${time}. ${howToReturn()}`);
    },
    trouble({ isTrouble }) {
        showProblem(isTrouble ? 'The game can\'t be saved at the moment. If this goes on, what has '
            + 'happened since the last few minutes may be lost.' : '');
    },
    ended({ state, how, isSaved, reason, idleMs, log = '' }) {
        isOver = true;
        showIdle('');
        if (reason === 'idle') {
            stoppedIdle({ state, idleMs });
            return;
        }
        showTerminal();
        $('status').textContent = {
            saved: 'The game is saved.',
            crashed: isSaved ? 'The game has crashed. It can go on from when it was last saved.'
                : 'The game has crashed.',
            left: `${FATES[how] ?? 'Your hero has left the game.'} The others play on.`,
        }[state] ?? 'The game is over.';
        if (state === 'saved' || isSaved)
            offerReturn(howToReturn());
        $('over').hidden = false;
        $('save-vote').hidden = true;
        $('missing').hidden = true;
        $('log').hidden = !log;
        $('log-text').textContent = log;
    },
    chat() {},
    error({ text, canRetry }) {
        if (!isPlaying) {
            refused({ text, canRetry });
            return;
        }
        showProblem(text);
        $('vote-start').disabled = false;
    },
};

// the server has stopped the game because nobody made a move
function stoppedIdle({ state, idleMs }) {
    const why = `because nobody made a move for ${minutes(idleMs)}`;
    let what;
    if ($('game').hidden) {
        showLanding(session);
        what = `The waiting room was closed ${why}. The game is still there.`;
    } else if (state === 'saved') {
        $('status').textContent = 'The game is saved.';
        what = `The game was saved ${why}.`;
    } else {
        $('status').textContent = 'The game has stopped.';
        what = `The game was stopped ${why}. It will start again with the same heroes.`;
    }
    offerReturn(`${what} ${howToReturn()}`);
}

function expectAnswer() {
    answerTimer ??= setTimeout(giveUp, ANSWER_MS);
}

function stopExpecting() {
    clearTimeout(answerTimer);
    answerTimer = null;
}

// The browser doesn't notice when the other end has gone without a word, for
// example while the computer slept.  Pages can't send a WebSocket ping.
function check() {
    if (isOver || document.hidden || socket?.readyState !== WebSocket.OPEN)
        return;
    send({ type: 'ping' });
    expectAnswer();
}

// closing a dead connection takes long, so don't wait for it
function giveUp() {
    const dead = socket;
    stopExpecting();
    socket = null;
    lost();
    dead.close();
}

function lost() {
    isPlaying = false;
    showIdle('');
    lostSince ??= Date.now();
    showWaiting('');
    if (Date.now() - lostSince > GIVE_UP_MS) {
        showProblem('');
        offerReturn('The server can\'t be reached.', 'Try again');
        return;
    }
    showProblem(LOST);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(enter, RETRY_MS);
}

// the server doesn't let this player in
function refused({ text, canRetry }) {
    abandon();
    if (canRetry) {
        retryTimer = setTimeout(enter, RETRY_MS);
        return;
    }
    // if it is there already, it stays as it was filled in
    if ($('landing').hidden)
        showLanding(session);
    session = null;
    showWaiting('');
    showProblem(text);
}

// no connection, and none that is about to be made
function abandon() {
    showIdle('');
    clearTimeout(retryTimer);
    stopExpecting();
    const old = socket;
    socket = null;
    isPlaying = false;
    old?.close();
}

// Ask whether we may play.  Returns the answer, or null after a refusal.
async function ask(request) {
    const response = await fetch('api/play', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request), signal: AbortSignal.timeout(ASK_MS),
    });
    const answer = await response.json();
    if (response.ok)
        return answer;
    if (response.status >= 500)
        throw new Error(answer.error);
    refused({ text: answer.error });
    return null;
}

// go to the game of this session
async function enter() {
    abandon();
    offerReturn('');
    const wanted = session;
    let answer;
    try {
        answer = await ask({ action: wanted.hero ? 'rejoin' : 'join', ...wanted });
    } catch {
        if (session === wanted)
            lost();
        return;
    }
    if (!answer || session !== wanted)
        return;
    if (answer.server !== 'ready') {
        showProblem('');
        showWaiting('The server is starting. This takes about a minute.');
        lostSince = null;
        startingSince ??= Date.now();
        if (Date.now() - startingSince > GIVE_UP_MS) {
            showWaiting('');
            offerReturn('The server doesn\'t start.', 'Try again');
            return;
        }
        retryTimer = setTimeout(enter, RETRY_MS);
        return;
    }
    connect();
}

function connect() {
    const url = new URL('play', location.href);
    url.protocol = url.protocol.replace('http', 'ws');
    url.hash = '';
    const own = new WebSocket(url);
    socket = own;
    socket.binaryType = 'arraybuffer';
    expectAnswer();
    // nothing from a connection that has been given up counts any more
    const on = (type, listener) => own.addEventListener(type, (event) => {
        if (socket !== own)
            return;
        stopExpecting();
        listener(event);
    });
    on('open', () => {
        // the server sends the whole screen
        terminal?.reset();
        send({ type: 'join', ...session, client: 'terminal' });
    });
    on('message', ({ data }) => {
        if (typeof data === 'string') {
            const message = JSON.parse(data);
            onMessage[message.type]?.(message);
        } else {
            terminal?.write(new Uint8Array(data));
        }
    });
    on('close', ({ reason }) => {
        socket = null;
        if (reason === 'replaced')
            offerReturn('This game is open in another window.', 'Play here');
        else if (reason === 'started without you')
            refused({ text: 'The game has started without you.' });
        else if (!isOver)
            lost();
    });
}

// --- the landing page

const chosenAction = () => document.querySelector('input[name=action]:checked').value;

function updateForm() {
    const action = chosenAction();
    $('create-lines').hidden = action !== 'create';
    $('own-hero-line').hidden = action !== 'rejoin';
    $('own-hero').required = action === 'rejoin';
}

function showLanding(known) {
    show('landing');
    showWaiting('');
    offerReturn('');
    if (known) {
        document.querySelector(`input[value=${known.hero ? 'rejoin' : 'join'}]`).checked = true;
        $('game-name').value = known.game;
        $('own-hero').value = known.hero ?? '';
    }
    updateForm();
}

async function submitForm(button) {
    const action = chosenAction();
    // as the server will show it
    const game = $('game-name').value.trim().replace(/ +/g, ' ');
    showProblem('');
    button.disabled = true;
    try {
        if (action === 'create' && !await ask({
            action, game, players: Number($('players').value), requestId: crypto.randomUUID(),
            settings: {
                restart: $('restart').value, actionSeconds: Number($('action-seconds').value),
            },
        }))
            return;
        setSession({ game, hero: action === 'rejoin' ? $('own-hero').value : undefined });
        await enter();
    } catch {
        showProblem('The server can\'t be reached. Try again.');
    } finally {
        button.disabled = false;
    }
}

$('play-form').addEventListener('submit', (event) => {
    event.preventDefault();
    submitForm(event.submitter ?? $('play-form').querySelector('button'));
});
for (const choice of document.querySelectorAll('input[name=action]'))
    choice.addEventListener('change', updateForm);
$('return-button').addEventListener('click', () => {
    lostSince = null;
    startingSince = null;
    enter();
});
$('link').addEventListener('focus', () => $('link').select());
$('hero-form').addEventListener('submit', (event) => {
    event.preventDefault();
    showProblem('');
    send({
        type: 'hero', name: $('name').value, options: $('options').value,
        ...Object.fromEntries(ASPECTS.map(([key]) => [key, $(key).value])),
    });
});
$('start').addEventListener('click', () => {
    showProblem('');
    send({ type: 'start' });
});
$('stay').addEventListener('click', () => {
    send({ type: 'stay' });
    if (!$('game').hidden)
        terminal?.focus();
});
for (const [id, on, yes] of [['vote-start', 'start', true], ['vote-save', 'save', true], ['vote-play', 'save', false]])
    $(id).addEventListener('click', () => {
        showProblem('');
        send({ type: 'vote', on, yes });
        if ($('game').hidden === false)
            terminal?.focus();
    });
for (const [key] of ASPECTS)
    $(key).addEventListener('change', updateChoices);
// somebody has pasted another address
window.addEventListener('hashchange', () => {
    abandon();
    session = null;
    showProblem('');
    showLanding(readAddress());
});
setInterval(check, CHECK_MS);
window.addEventListener('online', check);
document.addEventListener('visibilitychange', check);
// for the browser tests
globalThis.multihero = { screenText: () => terminal?.text() ?? [] };

// Reloading the page goes on with the game.  Any other way of opening the
// address only fills in the form: a browser that restores old tabs shouldn't
// start the server.
const known = readAddress();
if (known && performance.getEntriesByType('navigation')[0]?.type === 'reload') {
    session = known;
    enter();
} else {
    showLanding(known);
}
