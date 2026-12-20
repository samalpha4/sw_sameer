"use strict";

const STORAGE_KEYS = {
  profile: "cadenceLock.profile.v1",
  history: "cadenceLock.history.v1",
};

const REQUIRED_ENROLLMENTS = 3;
const MIN_PASSPHRASE_LENGTH = 4;
const MAX_HISTORY_ITEMS = 5;

/**
 * Application state
 */
const state = {
  mode: "enroll", // "enroll" | "verify"
  scoringMode: "strict", // "strict" | "normalized"
  tolerance: 30, // allowed drift %, requiredScore = 100 - tolerance
  profile: null, // { passphrase, avgIntervals, samples, createdAt }
  history: [], // last 5 verification attempts
  enrollTarget: "",
  enrollSamples: [], // array of interval arrays (length up to 3)
  lastVerifyAttempt: null, // { text, actualIntervals, timestamp }
  trackers: {
    enroll: { timestamps: [] },
    verify: { timestamps: [] },
  },
};

/**
 * DOM references
 */
const el = {
  body: document.body,
  profileStatus: document.getElementById("profileStatus"),
  clearProfileBtn: document.getElementById("clearProfileBtn"),

  tabEnroll: document.getElementById("tabEnroll"),
  tabVerify: document.getElementById("tabVerify"),
  enrollSection: document.getElementById("enrollSection"),
  verifySection: document.getElementById("verifySection"),

  scoringModeToggle: document.getElementById("scoringModeToggle"),
  scoringModeLabel: document.getElementById("scoringModeLabel"),

  enrollForm: document.getElementById("enrollForm"),
  enrollInput: document.getElementById("enrollInput"),
  enrollAttemptLabel: document.getElementById("enrollAttemptLabel"),
  enrollTargetHint: document.getElementById("enrollTargetHint"),
  enrollHygieneMsg: document.getElementById("enrollHygieneMsg"),
  enrollResetBtn: document.getElementById("enrollResetBtn"),
  sampleSummary: document.getElementById("sampleSummary"),
  stepDots: Array.from(document.querySelectorAll(".step-dot")),

  verifyForm: document.getElementById("verifyForm"),
  verifyInput: document.getElementById("verifyInput"),
  verifyTargetLength: document.getElementById("verifyTargetLength"),
  verifyTargetHint: document.getElementById("verifyTargetHint"),
  verifyHygieneMsg: document.getElementById("verifyHygieneMsg"),
  verifyClearBtn: document.getElementById("verifyClearBtn"),

  toleranceSlider: document.getElementById("toleranceSlider"),
  toleranceValue: document.getElementById("toleranceValue"),
  thresholdValue: document.getElementById("thresholdValue"),

  verdictBadge: document.getElementById("verdictBadge"),
  verdictScore: document.getElementById("verdictScore"),
  verdictMessage: document.getElementById("verdictMessage"),
  metricMean: document.getElementById("metricMean"),
  metricCount: document.getElementById("metricCount"),
  metricThreshold: document.getElementById("metricThreshold"),
  metricMode: document.getElementById("metricMode"),

  cadenceChart: document.getElementById("cadenceChart"),
  historyBody: document.getElementById("historyBody"),
  clearHistoryBtn: document.getElementById("clearHistoryBtn"),
};

/* ==========================================================================
   Core Timing & Scoring Algorithms
   ========================================================================== */

/**
 * Compute inter-key flight intervals (in ms) from high-resolution timestamps.
 * @param {number[]} timestamps
 * @returns {number[]}
 */
function getIntervals(timestamps) {
  const deltas = [];
  for (let i = 1; i < timestamps.length; i += 1) {
    deltas.push(Math.max(0, timestamps[i] - timestamps[i - 1]));
  }
  return deltas;
}

/**
 * Compute arithmetic mean of a numeric array.
 * @param {number[]} values
 * @returns {number}
 */
function getMean(values) {
  if (!values.length) return 0;
  const total = values.reduce((sum, v) => sum + v, 0);
  return total / values.length;
}

/**
 * Compute column-wise average inter-key intervals across multiple enrollment samples.
 * @param {number[][]} samples
 * @returns {number[]}
 */
function averageIntervals(samples) {
  if (!samples.length) return [];
  const intervalCount = samples[0].length;
  const averaged = [];

  for (let i = 0; i < intervalCount; i += 1) {
    let sum = 0;
    for (let s = 0; s < samples.length; s += 1) {
      sum += samples[s][i];
    }
    averaged.push(Number((sum / samples.length).toFixed(2)));
  }

  return averaged;
}

/**
 * Normalize an interval vector by its mean so overall typing speed cancels out,
 * preserving only the relative rhythm (cadence ratios).
 * @param {number[]} intervals
 * @returns {number[]}
 */
function normalizeIntervals(intervals) {
  const mean = Math.max(getMean(intervals), 1);
  return intervals.map((value) => value / mean);
}

/**
 * Score a live attempt against an enrolled average interval profile.
 *
 * Strict ms formula (per interval):
 *   diff = |actual - expected|
 *   intervalScore = max(0, 1 - diff / max(expected, 1)) * 100
 *
 * Example: expected = 200ms, actual = 300ms
 *   diff = 100ms -> intervalScore = max(0, 1 - 100/200) * 100 = 50.0%
 *
 * @param {number[]} expectedIntervals
 * @param {number[]} actualIntervals
 * @param {"strict"|"normalized"} scoringMode
 * @returns {{ score: number, pairScores: number[], expectedDisplay: number[], actualDisplay: number[] }}
 */
function scoreAttempt(expectedIntervals, actualIntervals, scoringMode) {
  const isNormalized = scoringMode === "normalized";
  const expectedVec = isNormalized
    ? normalizeIntervals(expectedIntervals)
    : expectedIntervals;
  const actualVec = isNormalized
    ? normalizeIntervals(actualIntervals)
    : actualIntervals;

  const pairCount = Math.min(expectedVec.length, actualVec.length);
  if (pairCount === 0) {
    return { score: 0, pairScores: [], expectedDisplay: [], actualDisplay: [] };
  }

  const pairScores = [];
  for (let i = 0; i < pairCount; i += 1) {
    const expected = expectedVec[i];
    const actual = actualVec[i];
    const safeExpected = isNormalized ? Math.max(expected, 0.01) : Math.max(expected, 1);
    const diff = Math.abs(actual - expected);
    const similarity = Math.max(0, 1 - diff / safeExpected) * 100;
    pairScores.push(Number(similarity.toFixed(1)));
  }

  const score = Number(getMean(pairScores).toFixed(1));
  return {
    score,
    pairScores,
    expectedDisplay: expectedVec,
    actualDisplay: actualVec,
  };
}

/**
 * Convert tolerance (%) slider value to required match percentage.
 * @returns {number}
 */
function getRequiredThreshold() {
  return 100 - state.tolerance;
}

/* ==========================================================================
   Strict Input Hygiene & Keystroke Tracking
   ========================================================================== */

let flashTimer = null;

/**
 * Temporarily highlight an input and show a hygiene warning message.
 * @param {HTMLInputElement} inputEl
 * @param {HTMLElement} msgEl
 * @param {string} message
 * @param {"warning"|"error"|"success"|"neutral"} tone
 */
function setHygieneMessage(inputEl, msgEl, message, tone = "neutral") {
  msgEl.textContent = message;
  msgEl.classList.remove("is-warning", "is-error", "is-success");
  if (tone === "warning") msgEl.classList.add("is-warning");
  if (tone === "error") msgEl.classList.add("is-error");
  if (tone === "success") msgEl.classList.add("is-success");

  if (tone === "warning" && inputEl) {
    inputEl.classList.add("is-blocked");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      inputEl.classList.remove("is-blocked");
    }, 550);
  }
}

/**
 * Handle keydown events while keeping `tracker.timestamps` strictly aligned
 * with the exact characters inside the input element.
 *
 * Key rules:
 * 1. Ignore held-down key repeats (`event.repeat`) so timing is never corrupted.
 * 2. On `Backspace` / `Delete`, splice out the exact character timestamps removed.
 * 3. Ignore modifier & navigation keys (Shift, Ctrl, Alt, Meta, Arrows, Tab, etc.).
 * 4. For single printable characters, record `performance.now()` at the caret index.
 *
 * @param {KeyboardEvent} event
 * @param {{ timestamps: number[] }} tracker
 * @param {HTMLInputElement} inputEl
 * @param {HTMLElement} msgEl
 */
function handleKeyDown(event, tracker, inputEl, msgEl) {
  // Block held-down key repeats (including repeated letters or repeated Backspace)
  if (event.repeat) {
    event.preventDefault();
    setHygieneMessage(
      inputEl,
      msgEl,
      `Key repeat ignored (${event.key}). Press each key once.`,
      "warning"
    );
    return;
  }

  const start = inputEl.selectionStart ?? inputEl.value.length;
  const end = inputEl.selectionEnd ?? inputEl.value.length;

  // Keep timestamps synced when Backspace removes one or more selected characters
  if (event.key === "Backspace") {
    if (end > start) {
      tracker.timestamps.splice(start, end - start);
    } else if (start > 0) {
      tracker.timestamps.splice(start - 1, 1);
    }
    return;
  }

  // Keep timestamps synced for forward Delete as well
  if (event.key === "Delete") {
    if (end > start) {
      tracker.timestamps.splice(start, end - start);
    } else if (start < tracker.timestamps.length) {
      tracker.timestamps.splice(start, 1);
    }
    return;
  }

  // Ignore non-printable keys (Shift, Control, Alt, Meta, Arrow keys, CapsLock, Enter, etc.)
  const isPrintable =
    event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
  if (!isPrintable) {
    return;
  }

  // Record high-resolution monotonic timestamp at the insertion index
  const now = performance.now();
  tracker.timestamps.splice(start, end - start, now);
}

/**
 * Safety net invoked on `input` events to guarantee `timestamps` never drifts
 * out of sync with `inputEl.value` (e.g., if cleared via cut or browser action).
 * @param {{ timestamps: number[] }} tracker
 * @param {HTMLInputElement} inputEl
 */
function reconcileTimestamps(tracker, inputEl) {
  const len = inputEl.value.length;
  if (len === 0) {
    tracker.timestamps.length = 0;
  } else if (tracker.timestamps.length > len) {
    tracker.timestamps.length = len;
  } else if (tracker.timestamps.length < len) {
    // Fallback padding only if browser injected text without keydown (e.g. IME/autofill)
    const now = performance.now();
    while (tracker.timestamps.length < len) {
      tracker.timestamps.push(now);
    }
  }
}

/**
 * Reset a tracker and its corresponding input field.
 * @param {{ timestamps: number[] }} tracker
 * @param {HTMLInputElement} inputEl
 */
function resetTracker(tracker, inputEl) {
  tracker.timestamps = [];
  inputEl.value = "";
}

/**
 * Attach all input hygiene listeners to an enrollment or verification input.
 * @param {"enroll"|"verify"} key
 * @param {HTMLInputElement} inputEl
 * @param {HTMLElement} msgEl
 */
function attachHygieneListeners(key, inputEl, msgEl) {
  const tracker = state.trackers[key];

  inputEl.addEventListener("paste", (event) => {
    event.preventDefault();
    setHygieneMessage(
      inputEl,
      msgEl,
      "Paste blocked! Type your passphrase manually to capture keystroke rhythm.",
      "warning"
    );
  });

  inputEl.addEventListener("drop", (event) => {
    event.preventDefault();
    setHygieneMessage(
      inputEl,
      msgEl,
      "Drag-and-drop blocked! Type your passphrase manually.",
      "warning"
    );
  });

  inputEl.addEventListener("keydown", (event) => {
    handleKeyDown(event, tracker, inputEl, msgEl);
  });

  inputEl.addEventListener("input", () => {
    reconcileTimestamps(tracker, inputEl);
    updateLiveVisuals(key);
  });
}

/* ==========================================================================
   Persistence (localStorage)
   ========================================================================== */

function saveProfile(profile) {
  state.profile = profile;
  try {
    localStorage.setItem(STORAGE_KEYS.profile, JSON.stringify(profile));
  } catch {
    // Ignore storage quota or private-mode errors cleanly
  }
}

function loadProfile() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.profile);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.passphrase === "string" &&
      Array.isArray(parsed.avgIntervals) &&
      parsed.avgIntervals.length >= MIN_PASSPHRASE_LENGTH - 1
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function clearStoredProfile() {
  state.profile = null;
  state.lastVerifyAttempt = null;
  try {
    localStorage.removeItem(STORAGE_KEYS.profile);
  } catch {
    // Ignore storage errors
  }
}

function saveHistory() {
  try {
    localStorage.setItem(STORAGE_KEYS.history, JSON.stringify(state.history));
  } catch {
    // Ignore storage errors
  }
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.history);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_HISTORY_ITEMS) : [];
  } catch {
    return [];
  }
}

function pushHistoryEntry(entry) {
  state.history.unshift(entry);
  if (state.history.length > MAX_HISTORY_ITEMS) {
    state.history.length = MAX_HISTORY_ITEMS;
  }
  saveHistory();
  renderHistory();
}

/* ==========================================================================
   Rendering & UI State Updates
   ========================================================================== */

function setVerdict({ visualState, badge, scoreText, message }) {
  el.body.dataset.state = visualState;
  el.verdictBadge.textContent = badge;
  el.verdictScore.textContent = scoreText;
  el.verdictMessage.textContent = message;
}

function updateProfileBanner() {
  if (state.profile) {
    el.profileStatus.textContent = `PROFILE SAVED (${state.profile.passphrase.length} CHARS)`;
    el.profileStatus.classList.add("is-enrolled");
    el.clearProfileBtn.hidden = false;
    el.verifyTargetLength.textContent = String(state.profile.passphrase.length);
    el.verifyTargetHint.textContent = `Profile ready • ${state.profile.avgIntervals.length} intervals`;
  } else {
    el.profileStatus.textContent = "NO PROFILE ENROLLED";
    el.profileStatus.classList.remove("is-enrolled");
    el.clearProfileBtn.hidden = true;
    el.verifyTargetLength.textContent = "—";
    el.verifyTargetHint.textContent = "Enroll a passphrase first";
  }
}

function updateStepTracker() {
  const completed = state.enrollSamples.length;
  el.stepDots.forEach((dot, idx) => {
    const stepNum = idx + 1;
    dot.classList.remove("is-current", "is-complete");
    if (stepNum <= completed) {
      dot.classList.add("is-complete");
      dot.textContent = "✓";
    } else if (stepNum === completed + 1) {
      dot.classList.add("is-current");
      dot.textContent = String(stepNum);
    } else {
      dot.textContent = String(stepNum);
    }
  });

  if (completed < REQUIRED_ENROLLMENTS) {
    el.enrollAttemptLabel.textContent = `Attempt ${completed + 1} of ${REQUIRED_ENROLLMENTS}`;
  } else {
    el.enrollAttemptLabel.textContent = "Enrollment Complete";
  }

  if (state.enrollTarget) {
    el.enrollTargetHint.textContent = `Matching target length: ${state.enrollTarget.length} chars`;
  } else {
    el.enrollTargetHint.textContent = `Minimum ${MIN_PASSPHRASE_LENGTH} characters`;
  }
}

function renderSampleSummary() {
  el.sampleSummary.innerHTML = "";

  if (!state.enrollSamples.length && !state.profile) {
    const note = document.createElement("p");
    note.className = "empty-note";
    note.textContent = "Captured sample rhythms will appear here as you complete each repetition.";
    el.sampleSummary.appendChild(note);
    return;
  }

  const samplesToShow = state.enrollSamples.length
    ? state.enrollSamples
    : state.profile.samples || [];

  samplesToShow.forEach((sample, index) => {
    const row = document.createElement("div");
    row.className = "sample-row";

    const label = document.createElement("span");
    label.className = "sample-row-label";
    label.textContent = `Sample ${index + 1}`;

    const values = document.createElement("span");
    values.className = "sample-row-values";
    values.textContent = sample.map((v) => `${Math.round(v)}ms`).join(" · ");

    row.append(label, values);
    el.sampleSummary.appendChild(row);
  });

  if (state.profile && state.enrollSamples.length === 0) {
    const avgRow = document.createElement("div");
    avgRow.className = "sample-row is-average";

    const label = document.createElement("span");
    label.className = "sample-row-label";
    label.textContent = "Saved Avg Profile";

    const values = document.createElement("span");
    values.className = "sample-row-values";
    values.textContent = state.profile.avgIntervals
      .map((v) => `${Math.round(v)}ms`)
      .join(" · ");

    avgRow.append(label, values);
    el.sampleSummary.appendChild(avgRow);
  }
}

function updateMetrics(intervals = [], keystrokeCount = 0) {
  const mean = getMean(intervals);
  el.metricMean.textContent = intervals.length ? `${Math.round(mean)} ms` : "—";
  el.metricCount.textContent = String(keystrokeCount);
  el.metricThreshold.textContent = `${getRequiredThreshold()}%`;
  el.metricMode.textContent = state.scoringMode === "normalized" ? "Normalized" : "Strict";
}

function formatPairChar(ch) {
  if (ch === " ") return "␣";
  return ch;
}

/**
 * Render paired horizontal bars comparing expected vs. actual intervals.
 * @param {{ text: string, expected: number[], actual: number[], pairScores: number[], isNormalized: boolean }} data
 */
function renderCadenceChart({ text, expected, actual, pairScores, isNormalized }) {
  el.cadenceChart.innerHTML = "";

  const pairCount = Math.max(expected.length, actual.length);
  if (pairCount === 0) {
    const note = document.createElement("p");
    note.className = "empty-note";
    note.textContent = "Start typing in Enroll or Verify mode to visualize your keystroke rhythm.";
    el.cadenceChart.appendChild(note);
    return;
  }

  const maxVal = Math.max(
    ...expected.filter(Number.isFinite),
    ...actual.filter(Number.isFinite),
    isNormalized ? 1.5 : 220
  );

  const required = getRequiredThreshold();

  for (let i = 0; i < pairCount; i += 1) {
    const row = document.createElement("div");
    row.className = "cadence-row";

    const label = document.createElement("div");
    label.className = "pair-label";
    if (text && i + 1 < text.length) {
      label.textContent = `${formatPairChar(text[i])} → ${formatPairChar(text[i + 1])}`;
    } else {
      label.textContent = `#${i + 1}`;
    }

    const tracks = document.createElement("div");
    tracks.className = "bar-tracks";

    const expVal = expected[i];
    const actVal = actual[i];
    const pScore = pairScores[i];

    // Expected bar (only shown when an enrolled/target baseline exists)
    if (expected.length > 0 && Number.isFinite(expVal)) {
      const expTrack = document.createElement("div");
      expTrack.className = "bar-track";
      const expFill = document.createElement("div");
      expFill.className = "bar-fill is-expected";
      expFill.style.width = `${Math.min(100, (expVal / maxVal) * 100)}%`;
      expTrack.appendChild(expFill);
      tracks.appendChild(expTrack);
    }

    // Actual bar
    const actTrack = document.createElement("div");
    actTrack.className = "bar-track";
    const actFill = document.createElement("div");
    actFill.className = "bar-fill is-actual";

    if (Number.isFinite(actVal)) {
      actFill.style.width = `${Math.min(100, (actVal / maxVal) * 100)}%`;
      if (Number.isFinite(pScore)) {
        if (pScore >= required) {
          actFill.classList.add("is-match");
        } else if (pScore >= Math.max(40, required - 20)) {
          actFill.classList.add("is-warn");
        } else {
          actFill.classList.add("is-deny");
        }
      }
    }

    actTrack.appendChild(actFill);
    tracks.appendChild(actTrack);

    // Numeric readout
    const stats = document.createElement("div");
    stats.className = "pair-stats";
    const formatVal = (v) =>
      isNormalized ? `${v.toFixed(2)}×` : `${Math.round(v)}ms`;

    if (Number.isFinite(expVal) && Number.isFinite(actVal)) {
      const scoreText = Number.isFinite(pScore) ? ` (${Math.round(pScore)}%)` : "";
      const strong = document.createElement("strong");
      strong.textContent = formatVal(actVal);
      stats.append(strong, document.createTextNode(` / ${formatVal(expVal)}${scoreText}`));
    } else if (Number.isFinite(actVal)) {
      const strong = document.createElement("strong");
      strong.textContent = formatVal(actVal);
      stats.appendChild(strong);
    } else if (Number.isFinite(expVal)) {
      stats.textContent = `target ${formatVal(expVal)}`;
    } else {
      stats.textContent = "—";
    }

    row.append(label, tracks, stats);
    el.cadenceChart.appendChild(row);
  }
}

function updateLiveVisuals(activeKey) {
  const inputEl = activeKey === "enroll" ? el.enrollInput : el.verifyInput;
  const tracker = state.trackers[activeKey];
  const liveIntervals = getIntervals(tracker.timestamps);

  updateMetrics(liveIntervals, inputEl.value.length);

  if (activeKey === "verify" && state.profile) {
    const isNormalized = state.scoringMode === "normalized";
    const expectedVec = isNormalized
      ? normalizeIntervals(state.profile.avgIntervals)
      : state.profile.avgIntervals;
    const actualVec = isNormalized
      ? normalizeIntervals(liveIntervals)
      : liveIntervals;
    const partial = scoreAttempt(
      state.profile.avgIntervals,
      liveIntervals,
      state.scoringMode
    );

    renderCadenceChart({
      text: inputEl.value || state.profile.passphrase,
      expected: expectedVec,
      actual: actualVec,
      pairScores: partial.pairScores,
      isNormalized,
    });
  } else {
    renderCadenceChart({
      text: inputEl.value,
      expected: [],
      actual: liveIntervals,
      pairScores: [],
      isNormalized: false,
    });
  }
}

function renderHistory() {
  el.historyBody.innerHTML = "";
  el.clearHistoryBtn.hidden = state.history.length === 0;

  if (state.history.length === 0) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 6;
    cell.className = "empty-row";
    cell.textContent = "No verification attempts yet.";
    row.appendChild(cell);
    el.historyBody.appendChild(row);
    return;
  }

  state.history.forEach((item) => {
    const tr = document.createElement("tr");

    const tdTime = document.createElement("td");
    tdTime.textContent = item.time;

    const tdResult = document.createElement("td");
    const tag = document.createElement("span");
    tag.className = `result-tag ${item.unlocked ? "is-unlocked" : "is-denied"}`;
    tag.textContent = item.unlocked ? "UNLOCKED" : "DENIED";
    tdResult.appendChild(tag);

    const tdScore = document.createElement("td");
    tdScore.textContent = item.score === null ? "—" : `${item.score.toFixed(1)}%`;

    const tdReq = document.createElement("td");
    tdReq.textContent = `${item.threshold}%`;

    const tdMode = document.createElement("td");
    tdMode.textContent = item.mode === "normalized" ? "Normalized" : "Strict";

    const tdNote = document.createElement("td");
    tdNote.textContent = item.note;

    tr.append(tdTime, tdResult, tdScore, tdReq, tdMode, tdNote);
    el.historyBody.appendChild(tr);
  });
}

function switchMode(nextMode) {
  state.mode = nextMode;
  const isEnroll = nextMode === "enroll";

  el.tabEnroll.classList.toggle("is-active", isEnroll);
  el.tabEnroll.setAttribute("aria-selected", String(isEnroll));
  el.enrollSection.hidden = !isEnroll;

  el.tabVerify.classList.toggle("is-active", !isEnroll);
  el.tabVerify.setAttribute("aria-selected", String(!isEnroll));
  el.verifySection.hidden = isEnroll;

  if (isEnroll) {
    el.enrollInput.focus();
    updateLiveVisuals("enroll");
  } else {
    el.verifyInput.focus();
    if (state.lastVerifyAttempt && state.profile) {
      evaluateVerification(state.lastVerifyAttempt, false);
    } else {
      updateLiveVisuals("verify");
    }
  }
}

/* ==========================================================================
   Enrollment & Verification Workflows
   ========================================================================== */

function handleEnrollSubmit(event) {
  event.preventDefault();
  const value = el.enrollInput.value;
  const tracker = state.trackers.enroll;

  if (value.length < MIN_PASSPHRASE_LENGTH) {
    setHygieneMessage(
      el.enrollInput,
      el.enrollHygieneMsg,
      `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`,
      "error"
    );
    return;
  }

  reconcileTimestamps(tracker, el.enrollInput);
  const intervals = getIntervals(tracker.timestamps);

  if (!state.enrollTarget) {
    state.enrollTarget = value;
  } else if (value !== state.enrollTarget) {
    setHygieneMessage(
      el.enrollInput,
      el.enrollHygieneMsg,
      "Passphrase didn't match Attempt 1. Try typing the exact same text.",
      "error"
    );
    resetTracker(tracker, el.enrollInput);
    updateLiveVisuals("enroll");
    return;
  }

  state.enrollSamples.push(intervals);
  renderSampleSummary();
  updateStepTracker();

  renderCadenceChart({
    text: value,
    expected: state.enrollSamples.length > 1 ? averageIntervals(state.enrollSamples.slice(0, -1)) : [],
    actual: intervals,
    pairScores: [],
    isNormalized: false,
  });

  if (state.enrollSamples.length < REQUIRED_ENROLLMENTS) {
    const remaining = REQUIRED_ENROLLMENTS - state.enrollSamples.length;
    setHygieneMessage(
      el.enrollInput,
      el.enrollHygieneMsg,
      `Sample ${state.enrollSamples.length} captured! Type it ${remaining} more ${remaining === 1 ? "time" : "times"}.`,
      "success"
    );
    setVerdict({
      visualState: "idle",
      badge: `ENROLL ${state.enrollSamples.length}/3`,
      scoreText: `${Math.round(getMean(intervals))} ms`,
      message: "Great rhythm sample. Repeat the exact passphrase to refine the average profile.",
    });
    resetTracker(tracker, el.enrollInput);
    el.enrollInput.focus();
    return;
  }

  // Completed all 3 consecutive samples -> compute average profile and save
  const avgIntervals = averageIntervals(state.enrollSamples);
  saveProfile({
    passphrase: state.enrollTarget,
    avgIntervals,
    samples: state.enrollSamples.slice(),
    createdAt: new Date().toISOString(),
  });

  state.enrollSamples = [];
  state.enrollTarget = "";
  resetTracker(tracker, el.enrollInput);
  updateProfileBanner();
  updateStepTracker();
  renderSampleSummary();

  setHygieneMessage(
    el.enrollInput,
    el.enrollHygieneMsg,
    "Enrollment complete! Rhythm profile saved to localStorage.",
    "success"
  );
  setVerdict({
    visualState: "unlocked",
    badge: "ENROLLED",
    scoreText: "3 / 3",
    message: "Profile saved. Switch to Unlock & Verify mode to test your typing rhythm.",
  });

  switchMode("verify");
}

function evaluateVerification(attempt, recordInHistory = true) {
  if (!state.profile) {
    setVerdict({
      visualState: "warning",
      badge: "NO PROFILE",
      scoreText: "—",
      message: "Enroll a passphrase across 3 repetitions before verifying.",
    });
    return;
  }

  const required = getRequiredThreshold();
  const timeLabel = new Date(attempt.timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  if (attempt.text !== state.profile.passphrase) {
    setVerdict({
      visualState: "denied",
      badge: "DENIED",
      scoreText: "0.0%",
      message: "Passphrase text did not match the enrolled profile.",
    });
    renderCadenceChart({
      text: attempt.text,
      expected: state.profile.avgIntervals,
      actual: attempt.actualIntervals,
      pairScores: [],
      isNormalized: state.scoringMode === "normalized",
    });

    if (recordInHistory) {
      pushHistoryEntry({
        time: timeLabel,
        unlocked: false,
        score: null,
        threshold: required,
        mode: state.scoringMode,
        note: "Text mismatch",
      });
    }
    return;
  }

  const result = scoreAttempt(
    state.profile.avgIntervals,
    attempt.actualIntervals,
    state.scoringMode
  );
  const unlocked = result.score >= required;

  renderCadenceChart({
    text: attempt.text,
    expected: result.expectedDisplay,
    actual: result.actualDisplay,
    pairScores: result.pairScores,
    isNormalized: state.scoringMode === "normalized",
  });
  updateMetrics(attempt.actualIntervals, attempt.text.length);

  setVerdict({
    visualState: unlocked ? "unlocked" : "denied",
    badge: unlocked ? "UNLOCKED" : "DENIED",
    scoreText: `${result.score.toFixed(1)}%`,
    message: unlocked
      ? `Cadence matched! Scored ${result.score.toFixed(1)}% (required ${required}%).`
      : `Rhythm mismatch. Scored ${result.score.toFixed(1)}%, below the ${required}% threshold.`,
  });

  if (recordInHistory) {
    pushHistoryEntry({
      time: timeLabel,
      unlocked,
      score: result.score,
      threshold: required,
      mode: state.scoringMode,
      note: unlocked ? "Rhythm verified" : "Timing outside tolerance",
    });
  }
}

function handleVerifySubmit(event) {
  event.preventDefault();
  if (!state.profile) {
    setHygieneMessage(
      el.verifyInput,
      el.verifyHygieneMsg,
      "No profile enrolled yet. Complete Enrollment Mode first.",
      "error"
    );
    return;
  }

  const text = el.verifyInput.value;
  if (!text) {
    setHygieneMessage(
      el.verifyInput,
      el.verifyHygieneMsg,
      "Type your passphrase before submitting.",
      "error"
    );
    return;
  }

  reconcileTimestamps(state.trackers.verify, el.verifyInput);
  const actualIntervals = getIntervals(state.trackers.verify.timestamps);

  state.lastVerifyAttempt = {
    text,
    actualIntervals,
    timestamp: Date.now(),
  };

  evaluateVerification(state.lastVerifyAttempt, true);

  // Prepare input for the next attempt while keeping the result chart visible
  resetTracker(state.trackers.verify, el.verifyInput);
  el.verifyInput.focus();
}

/* ==========================================================================
   Event Wiring & Initialization
   ========================================================================== */

function bindEvents() {
  el.tabEnroll.addEventListener("click", () => switchMode("enroll"));
  el.tabVerify.addEventListener("click", () => switchMode("verify"));

  el.scoringModeToggle.addEventListener("change", () => {
    state.scoringMode = el.scoringModeToggle.checked ? "normalized" : "strict";
    el.scoringModeLabel.textContent =
      state.scoringMode === "normalized" ? "Normalized (ratio)" : "Strict (ms)";
    updateMetrics(
      state.lastVerifyAttempt ? state.lastVerifyAttempt.actualIntervals : [],
      state.lastVerifyAttempt ? state.lastVerifyAttempt.text.length : 0
    );

    if (state.mode === "verify" && state.lastVerifyAttempt && state.profile) {
      evaluateVerification(state.lastVerifyAttempt, false);
    }
  });

  el.toleranceSlider.addEventListener("input", () => {
    state.tolerance = Number(el.toleranceSlider.value);
    const required = getRequiredThreshold();
    el.toleranceValue.textContent = `${state.tolerance}%`;
    el.thresholdValue.textContent = `${required}%`;
    el.metricThreshold.textContent = `${required}%`;

    // Live re-score the most recent verification attempt without spamming history
    if (state.lastVerifyAttempt && state.profile) {
      evaluateVerification(state.lastVerifyAttempt, false);
    }
  });

  el.enrollForm.addEventListener("submit", handleEnrollSubmit);
  el.verifyForm.addEventListener("submit", handleVerifySubmit);

  el.enrollResetBtn.addEventListener("click", () => {
    state.enrollSamples = [];
    state.enrollTarget = "";
    resetTracker(state.trackers.enroll, el.enrollInput);
    updateStepTracker();
    renderSampleSummary();
    updateLiveVisuals("enroll");
    setHygieneMessage(
      el.enrollInput,
      el.enrollHygieneMsg,
      "Enrollment progress cleared. Start Attempt 1 again.",
      "neutral"
    );
    el.enrollInput.focus();
  });

  el.verifyClearBtn.addEventListener("click", () => {
    resetTracker(state.trackers.verify, el.verifyInput);
    updateLiveVisuals("verify");
    setHygieneMessage(
      el.verifyInput,
      el.verifyHygieneMsg,
      "Input cleared. Ready for your next attempt.",
      "neutral"
    );
    el.verifyInput.focus();
  });

  el.clearProfileBtn.addEventListener("click", () => {
    clearStoredProfile();
    state.enrollSamples = [];
    state.enrollTarget = "";
    resetTracker(state.trackers.enroll, el.enrollInput);
    resetTracker(state.trackers.verify, el.verifyInput);
    updateProfileBanner();
    updateStepTracker();
    renderSampleSummary();
    renderCadenceChart({ text: "", expected: [], actual: [], pairScores: [], isNormalized: false });
    setVerdict({
      visualState: "idle",
      badge: "READY",
      scoreText: "—",
      message: "Stored profile removed. Enroll a new passphrase to begin.",
    });
    switchMode("enroll");
  });

  el.clearHistoryBtn.addEventListener("click", () => {
    state.history = [];
    saveHistory();
    renderHistory();
  });

  attachHygieneListeners("enroll", el.enrollInput, el.enrollHygieneMsg);
  attachHygieneListeners("verify", el.verifyInput, el.verifyHygieneMsg);
}

function init() {
  state.profile = loadProfile();
  state.history = loadHistory();

  bindEvents();
  updateProfileBanner();
  updateStepTracker();
  renderSampleSummary();
  renderHistory();
  updateMetrics([], 0);

  if (state.profile) {
    setVerdict({
      visualState: "idle",
      badge: "PROFILE LOADED",
      scoreText: "—",
      message: "Enrolled rhythm restored from localStorage. Switch to Verify mode to test.",
    });
    switchMode("verify");
  }
}

init();
