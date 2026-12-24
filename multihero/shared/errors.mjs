// An error whose text the player may see.  status: for an answer over HTTP.
// canRetry: the same request may succeed in a moment.

export class PlayerError extends Error {
    constructor(text, { status = 400, canRetry = false } = {}) {
        super(text);
        this.status = status;
        this.canRetry = canRetry;
    }
}

// another server has the game
export class LostError extends Error {}

export const refuse = (text, options) => { throw new PlayerError(text, options); };
