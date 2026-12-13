// The agent runner's (runner.ts) queue, rate, memory and catch-up limits.

/** Jobs waiting in each lane: mentions, and watch work (catch-up included),
 * so watches can never fill the room mentions need, as in Janet. */
export const QUEUE_LIMIT = 32;
/** The longest run deadline an agent type may ask for. */
export const TIMEOUT_LIMIT_MS = 30 * 60_000;
/** Janet's lanes for attention work: an Interest's turns run one at a time,
 * in order, and at most this many Interests run at once, beside mentions. */
export const INTEREST_LANES = 8;
/** Attention jobs one Interest can have waiting, of the QUEUE_LIMIT, as in
 * Janet, so one busy Interest cannot fill the queue. */
export const INTEREST_LIMIT = 8;
/** The spec asks for at least the agent's 2,048 most recent events. */
export const SEEN_LIMIT = 2_048;
/** Watched events each agent keeps while their channel's roster is only the one
 * saved on disk, until the relay confirms it. */
export const HELD_LIMIT = 256;
/** Delivered mentions remembered per agent. */
export const DELIVERED_LIMIT = 2000;
/** Replayed events each agent keeps until it has room for them. A replay sends
 * minutes of traffic at once, which the queue and rate limit would otherwise
 * drop; past this, one is left unseen, so a later replay or catch-up can still
 * deliver it. */
export const BACKLOG_LIMIT = 512;
/** Channels whose recent ids each agent keeps for replay dedup, the most
 * recently active first. */
export const SEEN_CHANNELS = 128;
/** Runs per agent per minute in each lane; bounds two agents that answer
 * each other. */
export const RATE_LIMIT = 60;
export const RATE_WINDOW_MS = 60_000;
/** Seconds a mention stays worth answering once missed: catch-up and replay
 * pass over older ones rather than answer stale asks. */
export const MISSED_MENTION_MAX_AGE = 60 * 60;
/** How long catch-up waits for room in a full queue before it looks again. */
export const CATCH_UP_WAIT_MS = 1_000;
/** Missed events one catch-up turn holds at most, and their most JSON
 * characters. The size is the bound that matters: 64 Ki characters is about
 * 16k–32k tokens of chat, well inside a model's context with the system
 * prompt. A lone larger event still goes; its turn shortens its text. */
export const CATCH_UP_BATCH = 64;
export const CATCH_UP_BATCH_CHARS = 64 * 1024;
/** Live events each watch keeps while it catches up, as Janet stages them. */
export const WAITING_LIMIT = 512;
export const WAITING_BYTES = 4 * 1024 * 1024;
/** How long a failed catch-up waits before it is tried again. */
export const CATCH_UP_RETRY_MS = 30_000;
/** Failure waits grow to four minutes, plus up to 25% jitter: five minutes. */
export const CATCH_UP_RETRY_BASE_MAX_MS = 240_000;
/** How often a stream live does not cover is read again, and how many
 * seconds that read stays behind now, for events the relay stores late. */
export const CATCH_UP_POLL_MS = 30_000;
export const CATCH_UP_POLL_LAG = 10;

/** Classifier calls in flight per agent. */
export const CLASSIFY_LIMIT = 32;
