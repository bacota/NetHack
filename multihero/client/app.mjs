// Everything but the terminal: the connection to the server, the page for a
// new game, the choice of a hero, and the line above the game.  Text messages
// are JSON (server/host.mjs); binary ones go to and from the terminal.

import { createTerminal } from './term.mjs';

const RETRY_MS = 2000;
const ASPECTS = [
    ['role', 'roles'], ['race', 'races'], ['gender', 'genders'], ['align', 'alignments'],
];

const $ = (id) => document.getElementById(id);
const token = location.hash.slice(1);
let socket = null;
let terminal = null;
let ownPlace = null;
let rules = null;
let places = [];
// the links for the other players, which only the creator's browser knows
const LINKS_KEY = `links ${token}`;
let isOver = false;

function show(id) {
    for (const page of ['create', 'lobby', 'game'])
        $(page).hidden = page !== id;
}

function showProblem(text) {
    $('problem').textContent = text;
    $('problem').hidden = !text;
}

const send = (message) => socket.send(JSON.stringify(message));

function showTerminal() {
    show('game');
    // its size depends on that of the visible element
    terminal ??= createTerminal($('terminal'), (bytes) => {
        if (socket.readyState === WebSocket.OPEN)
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

function showLinks() {
    const tokens = JSON.parse(localStorage.getItem(LINKS_KEY) ?? '[]');
    $('invite').hidden = !tokens.length;
    $('links').replaceChildren(...tokens.map((other, i) => {
        const item = document.createElement('li');
        const link = document.createElement('input');
        link.readOnly = true;
        link.value = new URL(`#${other}`, location.href).href;
        link.setAttribute('aria-label', `Link for player ${i + 2}`);
        link.addEventListener('focus', () => link.select());
        item.append(link);
        return item;
    }));
}

function showPlaces() {
    $('places').replaceChildren(...places.map(({ hero, isConnected }, i) => {
        const item = document.createElement('li');
        const who = i === ownPlace ? 'You' : `Player ${i + 1}`;
        const what = hero
            ? [hero.name, hero.gender, hero.align, hero.race, hero.role].filter(Boolean).join(' ')
            : 'no hero yet';
        item.textContent = `${who}: ${what}${isConnected ? '' : ' (not connected)'}`;
        return item;
    }));
}

const FATES = {
    died: 'Your hero has died.',
    quit: 'Your hero has given up.',
    escaped: 'Your hero has escaped from the dungeon.',
    ascended: 'Your hero has ascended.',
};

const onMessage = {
    created({ tokens }) {
        const [own, ...others] = tokens;
        if (others.length)
            localStorage.setItem(`links ${own}`, JSON.stringify(others));
        location.hash = own;            // which reloads the page
    },
    hello(message) {
        ownPlace = message.place;
        rules = message.rules;
        isOver = false;
        // a new connection to the same game keeps what has been chosen
        if (!$('role').options.length)
            fillChoices();
    },
    place(message) {
        ownPlace = message.place;
    },
    lobby(message) {
        places = message.places;
        showLinks();
        const isChosen = Boolean(places[ownPlace]?.hero);
        $('start').hidden = ownPlace !== 0 || !isChosen || places.length === 1;
        $('hero-waiting').hidden = !isChosen;
        showPlaces();
        if (message.state === 'gathering') {
            show('lobby');
        } else if (message.state === 'running') {
            isOver = false;
            showTerminal();
        }
    },
    waiting({ place }) {
        if (isOver)
            return;             // it's among the others now
        $('status').textContent = place === ownPlace ? 'Your turn'
            : `Waiting for ${places[place]?.hero?.name ?? 'another player'}`;
    },
    ended({ state, how, log = '' }) {
        isOver = true;
        showTerminal();
        $('status').textContent = {
            saved: 'The game is saved. Reload the page to go on.',
            crashed: 'The game has crashed.',
            left: `${FATES[how] ?? 'Your hero has left the game.'} The others play on.`,
        }[state] ?? 'The game is over.';
        $('log').hidden = !log;
        $('log-text').textContent = log;
    },
    chat() {},
    error({ text }) {
        showProblem(text);
        for (const button of document.querySelectorAll('button'))
            button.disabled = false;
    },
};

function connect() {
    const url = new URL('play', location.href);
    url.protocol = url.protocol.replace('http', 'ws');
    url.hash = '';
    socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('open', () => {
        showProblem('');
        // the server sends the whole screen
        terminal?.reset();
        if (token)
            send({ type: 'join', token, client: 'terminal' });
        else
            show('create');
    });
    socket.addEventListener('message', ({ data }) => {
        if (typeof data === 'string') {
            const message = JSON.parse(data);
            onMessage[message.type]?.(message);
        } else {
            terminal?.write(new Uint8Array(data));
        }
    });
    socket.addEventListener('close', ({ reason }) => {
        if (reason === 'replaced') {
            showProblem('This game is open in another window. Reload the page to play here.');
        } else if (reason === 'started without you') {
            showProblem('The game has started without you.');
        } else if (!isOver) {
            showProblem('The connection to the server is lost; trying again.');
            setTimeout(connect, RETRY_MS);
        }
    });
}

$('create-form').addEventListener('submit', (event) => {
    event.preventDefault();
    showProblem('');
    event.submitter.disabled = true;
    send({ type: 'create', password: $('password').value,
        places: Number($('places-wanted').value) });
});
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
for (const [key] of ASPECTS)
    $(key).addEventListener('change', updateChoices);
window.addEventListener('hashchange', () => location.reload());
// for the browser tests
globalThis.multihero = { screenText: () => terminal?.text() ?? [] };
connect();
