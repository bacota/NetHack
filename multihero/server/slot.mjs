// The slot of this container (shared/registry.mjs).  While it has the slot,
// nobody else may take its games, so it must stop them before the lease runs
// out if it can't renew it.

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export class Slot {
    #registry;
    #owner;
    #times;
    #onLost;
    #log;
    #renewedAt = 0;
    #timer = null;

    // owner: { id, slot }.  onLost(): called once; stop everything at once.
    // The clocks of the containers may differ by leaseMs - giveUpMs.
    constructor({
        registry, owner, onLost, log, leaseMs = 60_000, renewMs = 15_000, giveUpMs = 40_000,
        pollMs = 2000,
    }) {
        this.#registry = registry;
        this.#owner = owner;
        this.#onLost = onLost;
        this.#log = log;
        this.#times = { leaseMs, renewMs, giveUpMs, pollMs };
    }

    // waits until no other container has it
    async take() {
        const { leaseMs, giveUpMs, pollMs } = this.#times;
        let answeredAt = Date.now();
        for (;;) {
            const now = Date.now();
            const isMine = await this.#registry.takeSlot({ ...this.#owner, leaseMs, now })
                .then((result) => {
                    answeredAt = now;
                    return result;
                }, (err) => {
                    if (now - answeredAt >= giveUpMs)
                        throw err;
                    this.#log(`the slot can't be taken: ${err.message}`);
                    return false;
                });
            if (isMine) {
                this.#renewedAt = now;
                this.#renewLater();
                return;
            }
            await sleep(pollMs);
        }
    }

    #renewLater() {
        const { renewMs, giveUpMs } = this.#times;
        const left = this.#renewedAt + giveUpMs - Date.now();
        this.#timer = setTimeout(() => this.#renew(), Math.max(0, Math.min(renewMs, left)));
    }

    async #renew() {
        const { leaseMs, giveUpMs, renewMs } = this.#times;
        const now = Date.now();
        const isDue = now - this.#renewedAt >= giveUpMs;
        let isRenewed = null;           // unknown
        if (!isDue) {
            const left = this.#renewedAt + giveUpMs - now;
            isRenewed = await Promise.race([
                this.#registry.renewSlot({ ...this.#owner, leaseMs, now }).catch((err) => {
                    this.#log(`the lease can't be renewed: ${err.message}`);
                    return null;
                }),
                sleep(Math.min(renewMs, left)).then(() => null),
            ]);
        }
        if (!this.#timer)
            return;                     // it has been left
        if (isRenewed)
            this.#renewedAt = now;
        if (isRenewed === false || Date.now() - this.#renewedAt >= giveUpMs) {
            this.#timer = null;
            this.#onLost();
        } else {
            this.#renewLater();
        }
    }

    // players may come
    async ready() {
        if (!await this.#registry.setSlotState({ ...this.#owner, from: 'starting', to: 'ready' }))
            throw new Error('the slot was lost before the server was ready');
    }

    // none may come any more
    stopping() {
        return this.#registry.setSlotState({ ...this.#owner, from: 'ready', to: 'stopping' });
    }

    // nothing runs here any more
    async leave() {
        clearTimeout(this.#timer);
        this.#timer = null;
        await this.#registry.leaveSlot(this.#owner);
    }
}
