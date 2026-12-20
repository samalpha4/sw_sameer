# CadenceLock (Lite) — Keystroke Rhythm Authenticator

A pure Vanilla **HTML5 / CSS3 / ES6+ JavaScript** biometric-style authenticator that verifies users not just by *what* passphrase they type, but by the exact **timing rhythm** between their keystrokes using the High Resolution Time API (`performance.now()`).

Built for **Script Wars 2026 — TASK_01 (`CADENCE_LOCK.JS`)**.

- **Live Demo:** https://samalpha4.github.io/sw_sameer/
- **Tech Stack:** Pure Vanilla HTML5, CSS3, ES6+ JavaScript (zero frameworks, zero external libraries)

## Screenshots / Demo

> Replace this section with screenshots or a short screen recording of your Enrollment Mode, Unlock/Denied state, and Visual Cadence Bar before submitting.

- `![Enrollment Mode](./screenshots/enroll.png)`
- `![Unlock & Cadence Comparison](./screenshots/verify.png)`

## Features

- **Enrollment Mode:** Enter a custom passphrase (minimum 4 characters) 3 consecutive times to compute an averaged inter-key latency profile saved in `localStorage`.
- **Unlock & Verification Mode:** Compares live typing rhythm against the stored profile and displays `UNLOCKED` or `DENIED` with a numeric similarity percentage.
- **Tolerance Slider:** Adjust allowed drift from `10%` to `60%` (`requiredScore = 100 - tolerance`). Dragging the slider immediately re-evaluates the latest attempt so you can see the verdict flip in real time.
- **Live Visual Cadence Bar:** Displays expected vs. actual timing bars for every character pair (`a → b`) with color-coded match, drift, and mismatch states.
- **Strict Input Hygiene:** Blocks clipboard `paste` and drag-and-drop `drop`, ignores held-down key repeats (`event.repeat`), ignores modifier keys (`Shift`, `Control`, `Alt`, `Meta`), and keeps timestamps synced on `Backspace`, `Delete`, and selection edits.
- **Optional — Normalized Rhythm Mode:** Toggle between **Strict (ms)** and **Normalized (ratio)** scoring to compare relative cadence regardless of overall typing speed.
- **Optional — Attempt History Log:** Persists the last 5 verification attempts with timestamp, verdict, score, required threshold, mode, and status note.

## Project Structure

```text
cadence-lock/
├── index.html   # Semantic HTML5 layout (<main>, <section>, <form>, <output>)
├── styles.css   # Responsive layout & CSS custom properties for dynamic states
├── app.js       # Keystroke timing engine, input hygiene, scoring & persistence
└── README.md    # Documentation, algorithm explanation & README Q&A
```

## How the Similarity Algorithm Works

1. **Capture Timestamps:** Each valid printable keystroke records a monotonic timestamp via `performance.now()` in `handleKeyDown()`.
2. **Compute Inter-Key Intervals:** `getIntervals(timestamps)` converts raw timestamps into flight deltas:
   ```js
   deltas.push(Math.max(0, timestamps[i] - timestamps[i - 1]));
   ```
3. **Enrollment Averaging:** Across 3 consecutive repetitions of the same passphrase, `averageIntervals(samples)` computes the column-wise mean for each interval pair and persists the profile to `localStorage` under `cadenceLock.profile.v1`.
4. **Similarity Scoring (`scoreAttempt`):**
   - **Strict (ms) Mode:** Compares each actual interval against the expected interval:
     ```js
     const diff = Math.abs(actual - expected);
     const safeExpected = Math.max(expected, 1);
     const similarity = Math.max(0, 1 - diff / safeExpected) * 100;
     ```
   - **Normalized (ratio) Mode:** Divides each interval vector by its own mean (`normalizeIntervals()`), cancelling out overall typing speed so only the *relative rhythm* is compared using the same formula.
   - The overall score is the arithmetic mean of all per-interval similarity scores, rounded to 1 decimal place.
5. **Verdict:** Access is granted (`UNLOCKED`) only when **both** the passphrase text matches exactly **and** `score >= getRequiredThreshold()` (where `getRequiredThreshold() = 100 - state.tolerance`).

---

## README Questions

### Question 01
> If I type 5 letters, hit Backspace twice, and then hold Shift for a capital letter, how does your keydown handler keep the timestamps synced with the actual text? Show me where you handle that in your code.

In [`app.js`](./app.js), `handleKeyDown(event, tracker, inputEl, msgEl)` keeps `tracker.timestamps` strictly 1:1 with `inputEl.value` through four ordered checks:

1. **Ignore held-down key repeats first (`event.repeat`)** so holding `Shift` (or any letter/Backspace) never injects extra entries or breaks alignment.
2. **Remove timestamps on `Backspace` (and `Delete`)** using `selectionStart` / `selectionEnd` so both single-character pops and highlighted range deletions remove the exact matching timestamp slots.
3. **Ignore non-printable keys** like `Shift`, `Control`, `Alt`, `Meta`, and arrow keys by checking `event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey`.
4. **Insert the new timestamp** at the exact caret index using `performance.now()`.

```js
function handleKeyDown(event, tracker, inputEl, msgEl) {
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

  if (event.key === "Backspace") {
    if (end > start) {
      tracker.timestamps.splice(start, end - start);
    } else if (start > 0) {
      tracker.timestamps.splice(start - 1, 1);
    }
    return;
  }

  if (event.key === "Delete") {
    if (end > start) {
      tracker.timestamps.splice(start, end - start);
    } else if (start < tracker.timestamps.length) {
      tracker.timestamps.splice(start, 1);
    }
    return;
  }

  const isPrintable =
    event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
  if (!isPrintable) {
    return;
  }

  const now = performance.now();
  tracker.timestamps.splice(start, end - start, now);
}
```

**Step-by-step trace for your scenario:**
- **Type 5 letters (e.g. `hello`):** `timestamps` pushes 5 values `[t0, t1, t2, t3, t4]` (`length === 5`).
- **Press Backspace twice:** `splice(start - 1, 1)` removes `t4`, then `t3`, leaving `[t0, t1, t2]` (`length === 3`, matching `hel`).
- **Hold `Shift`:** First `Shift` press fails `event.key.length === 1` (`"Shift".length === 5`) and returns early; repeated `Shift` events hit `if (event.repeat)` and return early. Nothing is pushed.
- **Press capital letter (e.g. `A`):** `event.key === "A"` has `length === 1`, passes all checks, and inserts `t5` at index 3. Result: `timestamps` has **4** entries matching `helA`.
- As an extra safety net, `reconcileTimestamps()` runs on every `input` event to reset or clamp `timestamps` if the field is cleared via cut or browser controls.

---

### Question 02
> Open your scoring function. If the saved gap between two keys is 200ms and I type it in 300ms, what exact score does your code give me, and what changes when I drag the tolerance slider?

In `scoreAttempt(expectedIntervals, actualIntervals, scoringMode)` inside [`app.js`](./app.js), **Strict (ms) Mode** calculates:

```js
const expected = expectedVec[i];
const actual = actualVec[i];
const safeExpected = isNormalized ? Math.max(expected, 0.01) : Math.max(expected, 1);
const diff = Math.abs(actual - expected);
const similarity = Math.max(0, 1 - diff / safeExpected) * 100;
pairScores.push(Number(similarity.toFixed(1)));
```

For **`expected = 200ms`** and **`actual = 300ms`**:
- `diff = |300 - 200| = 100`
- `safeExpected = max(200, 1) = 200`
- `similarity = max(0, 1 - 100 / 200) * 100 = max(0, 0.5) * 100 = 50.0%`

So `scoreAttempt()` gives that exact interval a score of **`50.0%`**.

**What changes when you drag the tolerance slider:**
- The **numeric similarity score itself does NOT change** — it stays `50.0%`.
- The slider updates `state.tolerance` (range `10%` to `60%`, default `30%`), which changes the **pass/fail threshold** via `getRequiredThreshold()`:
  ```js
  function getRequiredThreshold() {
    return 100 - state.tolerance;
  }
  ```
- At the default **`30%` tolerance**, `requiredScore = 70%`, so `50.0%` is **DENIED** (bar turns red).
- If you drag the slider up to **`50%` tolerance**, `requiredScore = 50%`, so `50.0%` becomes **UNLOCKED** (bar turns green).
- The `input` event listener on `#toleranceSlider` immediately re-calls `evaluateVerification(state.lastVerifyAttempt, false)` so the verdict banner, score badge, and cadence bar colors update live without adding duplicate rows to Attempt History.

---

## Run Locally & Deploy

1. Open `index.html` directly in any modern browser (no build step or server required).
2. To deploy:
   - Push this folder to a public GitHub repository.
   - Enable **GitHub Pages** (`Settings → Pages → Deploy from branch → main / root`), or import the repo into **Vercel**, **Netlify**, or **Cloudflare Pages**.
