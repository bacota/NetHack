// Notices when nothing has happened for a while: first a warning, and then
// the end.  setTimeout() isn't called for every key.

export class IdleTimer {
    #idleMs;
    #warningMs;
    #handlers;
    #timer = null;
    #lastMove = 0;
    #isWarned = false;

    // idleMs: 0 for never.  warningMs: how long before the end the warning
    // comes.  Handlers: warn(), calm() when something happens after all, and
    // end().
    constructor({ idleMs, warningMs, handlers }) {
        this.#idleMs = idleMs;
        this.#warningMs = Math.min(warningMs, idleMs);
        this.#handlers = handlers;
    }

    // milliseconds until the end once there has been a warning, else null
    get endsInMs() {
        return this.#isWarned ? Math.max(0, this.#lastMove + this.#idleMs - Date.now()) : null;
    }

    start() {
        if (this.#timer || !this.#idleMs)
            return;
        this.#lastMove = Date.now();
        this.#wait();
    }

    stop() {
        clearTimeout(this.#timer);
        this.#timer = null;
        this.#isWarned = false;
    }

    // something has happened
    move() {
        if (!this.#timer)
            return;
        this.#lastMove = Date.now();
        if (this.#isWarned) {
            this.#isWarned = false;
            clearTimeout(this.#timer);
            this.#wait();
            this.#handlers.calm();
        }
    }

    #wait() {
        const due = this.#lastMove + this.#idleMs - (this.#isWarned ? 0 : this.#warningMs);
        this.#timer = setTimeout(() => this.#check(), Math.max(0, due - Date.now()));
    }

    #check() {
        const quietMs = Date.now() - this.#lastMove;
        if (this.#isWarned && quietMs >= this.#idleMs) {
            this.stop();
            this.#handlers.end();
        } else if (!this.#isWarned && quietMs >= this.#idleMs - this.#warningMs) {
            this.#isWarned = true;
            this.#wait();
            this.#handlers.warn();
        } else {                // there have been moves since
            this.#wait();
        }
    }
}
