import { preparationStore } from '../navigation/preparation.js';
import { routeClosedAtRest, routerStore } from '../navigation/router.js';
import { createStore, storeBase } from '../create.js';
import { subscribeFeedbackErrors, subscribeFeedbackReset } from '../channels/feedback.js';
import { publicationRecord, type Publication } from '../../utils/display-text/publication.js';

const FEEDBACK_AUTO_CLEAR_MS = 3000;
const FEEDBACK_ERROR_AUTO_CLEAR_MS = 5000;
// About 200 words a minute: a message longer than its base hold stays until it can be read.
const FEEDBACK_READ_MS_PER_CHAR = 60;

/** How a message reads: a failure, a refusal or a step the user must take, or a report. */
export type FeedbackSeverity = 'error' | 'warning' | 'info';

export interface FeedbackState {
  message: string | null;
  severity: FeedbackSeverity;
}

const initial: FeedbackState = { message: null, severity: 'info' };

const store = createStore<FeedbackState>(initial);

let clearTimer: ReturnType<typeof setTimeout> | undefined;

const clearFeedback = () => {
  clearTimer = undefined;
  store.set(initial);
};

const scheduleAutoClear = (ms: number, msg: string) => {
  clearTimer = setTimeout(clearFeedback, Math.max(ms, msg.length * FEEDBACK_READ_MS_PER_CHAR));
};

const show = (
  msg: string | Publication | null,
  severity: FeedbackSeverity,
  holdMs: number | null,
) => {
  clearTimeout(clearTimer);
  clearTimer = undefined;
  const text = msg === null ? null : String(msg);
  if (text && holdMs !== null) scheduleAutoClear(holdMs, text);
  store.set(msg === null ? initial : publicationRecord({ message: msg, severity }));
};

const setError = (msg: string | Publication | null) =>
  show(msg, 'error', FEEDBACK_ERROR_AUTO_CLEAR_MS);

// A refusal asks for a step from the user, so it stays as long as a failure does.
const setWarning = (msg: string | null) => show(msg, 'warning', FEEDBACK_ERROR_AUTO_CLEAR_MS);

const setInfo = (msg: string | null) => show(msg, 'info', FEEDBACK_AUTO_CLEAR_MS);

// The notice of a wait, such as an open editor, stays until its caller clears it when the wait
// ends, or until a newer message replaces it.
const holdInfo = (msg: string) => show(msg, 'info', null);

const setTransientError = (msg: string) => show(msg, 'error', FEEDBACK_AUTO_CLEAR_MS);

const reset = () => {
  clearTimeout(clearTimer);
  clearTimer = undefined;
  store.reset();
};

// A failed preparation supersedes the receipt that stood when it began (such as a saved crew).
// A newer message, including the first Ctrl+C, still owns the transient notice slot.
let feedbackAtSubmit = initial;
preparationStore.subscribe(() => {
  const { kind } = preparationStore.get();
  if (kind === 'checking') feedbackAtSubmit = store.get();
  if (
    (kind === 'blocked' || kind === 'failed') &&
    feedbackAtSubmit.message !== null &&
    store.get() === feedbackAtSubmit
  )
    reset();
});

// A notice about the live run, such as where a saved seat takes over, is false once the run comes
// to rest. A newer message still owns the slot.
let liveRunNotice: FeedbackState | undefined;
const markLiveRunNotice = () => {
  liveRunNotice = store.get();
};
const clearLiveRunNotice = () => {
  if (store.get() === liveRunNotice) reset();
};

// The receipt of a queued message holds while the run on screen can still read it. A closed run
// reads none, and its row says Not delivered, so the receipt goes with the close; a park keeps it.
let queueReceipt: FeedbackState | undefined;
const setQueueReceipt = (msg: string) => {
  if (routeClosedAtRest(routerStore.get())) return;
  setInfo(msg);
  queueReceipt = store.get();
};
routerStore.subscribe(() => {
  if (store.get() === queueReceipt && routeClosedAtRest(routerStore.get())) reset();
});

subscribeFeedbackErrors(setError);
subscribeFeedbackReset(reset);

export const feedbackStore = {
  ...storeBase(store),
  setError,
  setWarning,
  setInfo,
  holdInfo,
  setTransientError,
  reset,
  markLiveRunNotice,
  clearLiveRunNotice,
  setQueueReceipt,
};
