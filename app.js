// ============================================================
//  CHORD IDENTIFIER — single-file bundle (no ES modules)
//  Works when opened directly as file:// in the browser
// ============================================================

// ── Note names ────────────────────────────────────────────────
const NOTE_NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];

// ── Frequency → note info ─────────────────────────────────────
function frequencyToNote(frequency) {
    if (frequency <= 0) return null;
    const midiFloat  = 12 * Math.log2(frequency / 440) + 69;
    const midiNote   = Math.round(midiFloat);
    const pitchClass = ((midiNote % 12) + 12) % 12;
    const octave     = Math.floor(midiNote / 12) - 1;
    const cents      = Math.round((midiFloat - midiNote) * 100);
    return { frequency, midiNote, noteName: NOTE_NAMES[pitchClass], pitchClass, octave, cents };
}

// ── YIN pitch detection ───────────────────────────────────────
const YIN_THRESHOLD = 0.10;

function detectPitch(buffer, sampleRate) {
    const W     = buffer.length;
    const halfW = Math.floor(W / 2);

    // Difference function
    const d = new Float32Array(halfW);
    for (let tau = 1; tau < halfW; tau++) {
        for (let j = 0; j < halfW; j++) {
            const diff = buffer[j] - buffer[j + tau];
            d[tau] += diff * diff;
        }
    }

    // CMNDF
    const cmndf = new Float32Array(halfW);
    cmndf[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau < halfW; tau++) {
        runningSum += d[tau];
        cmndf[tau] = runningSum > 0 ? (d[tau] * tau) / runningSum : 1;
    }

    // First tau below threshold at a local minimum
    let tau = -1;
    for (let t = 2; t < halfW - 1; t++) {
        if (cmndf[t] < YIN_THRESHOLD && cmndf[t] < cmndf[t - 1]) {
            while (t + 1 < halfW && cmndf[t + 1] < cmndf[t]) t++;
            tau = t;
            break;
        }
    }
    if (tau === -1) return null;

    // Parabolic interpolation
    let refinedTau = tau;
    if (tau > 0 && tau < halfW - 1) {
        const prev = cmndf[tau - 1], curr = cmndf[tau], next = cmndf[tau + 1];
        const denom = prev - 2 * curr + next;
        if (Math.abs(denom) > 1e-10) refinedTau = tau + (prev - next) / (2 * denom);
    }

    const frequency = sampleRate / refinedTau;
    if (frequency < 50 || frequency > 5000) return null;
    const noteInfo = frequencyToNote(frequency);
    if (!noteInfo) return null;
    return { ...noteInfo, cmndfValue: cmndf[tau] };
}

// ── Chroma vector ─────────────────────────────────────────────
const SILENCE_RMS = 0.004;

function computeRMS(buffer) {
    let sum = 0;
    for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
    return Math.sqrt(sum / buffer.length);
}

function computeChroma(timeDomainBuf, magBuf, sampleRate, fftSize) {
    if (computeRMS(timeDomainBuf) < SILENCE_RMS) return null;

    const chroma      = new Float32Array(12);
    const binFreqStep = sampleRate / fftSize;

    for (let i = 1; i < magBuf.length; i++) {
        const freq = i * binFreqStep;
        if (freq < 60 || freq > 4200) continue;
        const midiFloat  = 12 * Math.log2(freq / 440) + 69;
        const pitchClass = ((Math.round(midiFloat) % 12) + 12) % 12;
        chroma[pitchClass] += magBuf[i] * magBuf[i];
    }

    let norm = 0;
    for (let i = 0; i < 12; i++) norm += chroma[i] * chroma[i];
    norm = Math.sqrt(norm);
    if (norm < 1e-8) return null;
    for (let i = 0; i < 12; i++) chroma[i] /= norm;
    return chroma;
}

// Count spectral peaks that are NOT harmonics of a lower peak.
// 1 independent fundamental = single note; 2+ = chord/interval.
function countIndependentFundamentals(magBuf, sampleRate, fftSize) {
    const binStep  = sampleRate / fftSize;
    const minBin   = Math.ceil(60  / binStep);   // 60 Hz  (below guitar low E)
    const maxBin   = Math.floor(1400 / binStep);  // 1400 Hz (covers all guitar fundamentals)
    const harmTol  = 0.07;                        // ±7% frequency tolerance for harmonics

    // Global max in range (for dynamic threshold)
    let globalMax = 0;
    for (let i = minBin; i <= maxBin; i++) if (magBuf[i] > globalMax) globalMax = magBuf[i];
    if (globalMax < 1e-5) return 0;

    const peakFloor = globalMax * 0.04; // ignore anything below 4% of loudest peak

    // Collect local maxima above the floor
    const peaks = [];
    for (let i = minBin + 1; i < maxBin - 1; i++) {
        if (magBuf[i] > peakFloor &&
            magBuf[i] >= magBuf[i - 1] &&
            magBuf[i] >= magBuf[i + 1]) {
            peaks.push(i * binStep);  // store as Hz
        }
    }

    // Merge peaks that are within 15 Hz of each other (keep the higher-freq one as anchor)
    const merged = [];
    for (let i = 0; i < peaks.length; i++) {
        if (i === 0 || peaks[i] - merged[merged.length - 1] > 15) {
            merged.push(peaks[i]);
        }
    }

    // Mark which merged peaks are harmonics of a lower peak
    const isHarmonic = new Array(merged.length).fill(false);
    for (let i = 0; i < merged.length; i++) {
        if (isHarmonic[i]) continue;
        const f0 = merged[i];
        for (let j = i + 1; j < merged.length; j++) {
            if (isHarmonic[j]) continue;
            const fj = merged[j];
            for (let h = 2; h <= 8; h++) {
                if (Math.abs(fj - f0 * h) / (f0 * h) < harmTol) {
                    isHarmonic[j] = true;
                    break;
                }
            }
        }
    }

    return merged.filter((_, i) => !isHarmonic[i]).length;
}

// ── Chord templates ───────────────────────────────────────────
const QUALITIES = {
    'maj':  { intervals: [0,4,7],       display: 'Major' },
    'min':  { intervals: [0,3,7],       display: 'minor' },
    '7':    { intervals: [0,4,7,10],    display: '7' },
    'maj7': { intervals: [0,4,7,11],    display: 'maj7' },
    'm7':   { intervals: [0,3,7,10],    display: 'm7' },
    'dim':  { intervals: [0,3,6],       display: 'dim' },
    'aug':  { intervals: [0,4,8],       display: 'aug' },
    'sus2': { intervals: [0,2,7],       display: 'sus2' },
    'sus4': { intervals: [0,5,7],       display: 'sus4' },
};

const TEMPLATES = [];
for (const [qualityKey, { intervals, display }] of Object.entries(QUALITIES)) {
    for (let root = 0; root < 12; root++) {
        const raw         = new Float32Array(12);
        const noteIndices = intervals.map(iv => (root + iv) % 12);
        noteIndices.forEach(idx => { raw[idx] = 1; });
        const norm     = Math.sqrt(raw.reduce((s, v) => s + v * v, 0));
        const template = raw.map(v => v / norm);
        const rootName = NOTE_NAMES[root];
        const shortName = qualityKey === 'maj' ? rootName : `${rootName}${qualityKey}`;
        const fullName  = qualityKey === 'maj' ? `${rootName} Major` : `${rootName} ${display}`;
        TEMPLATES.push({ root, rootName, qualityKey, display, shortName, fullName, noteIndices, template });
    }
}

const PENALTY_FACTOR = 0.4;
const MIN_CONFIDENCE = 0.60;

function penalizedSim(chroma, template) {
    let reward = 0, penalty = 0;
    for (let i = 0; i < 12; i++) {
        reward += chroma[i] * template[i];
        if (template[i] < 0.01) penalty += chroma[i]; // only penalize truly absent notes
    }
    return reward - PENALTY_FACTOR * penalty;
}

function matchChord(chromaVector) {
    if (!chromaVector) return null;
    const scored = TEMPLATES.map(t => ({ ...t, confidence: penalizedSim(chromaVector, t.template) }));
    scored.sort((a, b) => b.confidence - a.confidence);
    if (scored[0].confidence < MIN_CONFIDENCE) return null;
    return { best: scored[0], alternatives: scored.slice(1, 4) };
}

// ── UI helpers ────────────────────────────────────────────────
const CONF_BLOCKS  = 10;
const TYPE_SPEED   = 35;
let typeTimer      = null;
let lastChordKey   = null;

function buildBar(v) {
    const n = Math.round(Math.max(0, Math.min(1, v)) * CONF_BLOCKS);
    return '█'.repeat(n) + '░'.repeat(CONF_BLOCKS - n);
}

function updateNote(notes) {
    document.querySelectorAll('.note-card').forEach((card, i) => {
        const note   = notes[i];
        const nameEl = card.querySelector('.note-name');
        const freqEl = card.querySelector('.note-freq');
        if (note) {
            card.classList.add('active');
            nameEl.textContent = note.octave != null ? `${note.noteName}${note.octave}` : note.noteName;
            freqEl.textContent = (i === 0 && note.frequency) ? `${Math.round(note.frequency)}Hz` : '';
        } else {
            card.classList.remove('active');
            nameEl.textContent = '--';
            freqEl.textContent = '';
        }
    });
}

function typewriter(el, text) {
    if (typeTimer) clearTimeout(typeTimer);
    el.textContent = '';
    let i = 0;
    (function next() {
        if (i < text.length) {
            el.textContent += text[i++];
            typeTimer = setTimeout(next, TYPE_SPEED);
        }
    })();
}

function updateChord(chordData) {
    const chordName = document.getElementById('chord-name');
    const confBar   = document.getElementById('confidence-bar');
    const confVal   = document.getElementById('confidence-value');
    const alsoEl    = document.getElementById('also-chords');

    if (!chordData) {
        if (typeTimer) clearTimeout(typeTimer);
        lastChordKey = null;
        chordName.textContent = '---';
        chordName.classList.remove('chord-active');
        chordName.classList.remove('note-mode');
        confBar.textContent = '░'.repeat(CONF_BLOCKS);
        confVal.textContent = '0%';
        confVal.style.color = '';
        alsoEl.textContent  = '';
        return;
    }

    if (chordData.mode === 'note') {
        const { pitch } = chordData;
        const noteKey   = `NOTE:${pitch.noteName}${pitch.octave}`;
        if (noteKey !== lastChordKey) {
            lastChordKey = noteKey;
            chordName.classList.remove('chord-active');
            chordName.classList.add('note-mode');
            if (typeTimer) clearTimeout(typeTimer);
            chordName.textContent = `>> NOTE: ${pitch.noteName}${pitch.octave} <<`;
        }
        confBar.textContent = '░'.repeat(CONF_BLOCKS);
        confVal.textContent = '---';
        confVal.style.color = '';
        alsoEl.textContent  = '';
        return;
    }

    chordName.classList.remove('note-mode');
    const { best, alternatives } = chordData;
    if (best.shortName !== lastChordKey) {
        lastChordKey = best.shortName;
        chordName.classList.add('chord-active');
        typewriter(chordName, `>>> ${best.fullName.toUpperCase()} <<<`);
    }

    const pct = Math.round(best.confidence * 100);
    confBar.textContent = buildBar(best.confidence);
    confVal.textContent = `${pct}%`;
    confVal.style.color = pct >= 85 ? '#00ff41' : pct >= 70 ? '#ffb300' : '#ff2a2a';
    alsoEl.textContent  = alternatives.length
        ? `ALSO:  ${alternatives.map(a => a.shortName).join('   ')}` : '';
}

function updateStatus(state) {
    const dot  = document.getElementById('status-dot');
    const text = document.getElementById('status-text');
    const map  = {
        idle:      ['idle',      'READY. PRESS START MIC.'],
        listening: ['listening', 'LISTENING...'],
        active:    ['active',    'SIGNAL DETECTED'],
        note:      ['active',    'SINGLE NOTE'],
        chord:     ['active',    'CHORD DETECTED'],
        silence:   ['silence',   'SILENCE...'],
        error:     ['error',     'ERROR'],
    };
    const [cls, msg] = map[state] || map.idle;
    dot.className    = `dot ${cls}`;
    text.textContent = msg;
}

function showError(message) {
    updateStatus('error');
    document.getElementById('chord-name').textContent = 'ERR';
    const errEl = document.getElementById('error-msg');
    errEl.textContent   = message;
    errEl.style.display = 'block';
}

// ── Audio engine ──────────────────────────────────────────────
const FFT_SIZE        = 8192;
const SMOOTH_FRAMES   = 5;
const CHORD_COMMIT_MS = 220;
const CHORD_HOLD_MS   = 1500;

let audioCtx    = null;
let analyser    = null;
let micSource   = null;
let rafId       = null;
let running     = false;

const chromaHistory = [];
let pendingChordKey  = null;
let pendingStart     = 0;
let holdTimer        = null;

function meanNorm(vectors) {
    const r = new Float32Array(12);
    vectors.forEach(v => { for (let i = 0; i < 12; i++) r[i] += v[i]; });
    for (let i = 0; i < 12; i++) r[i] /= vectors.length;
    let n = 0;
    for (let i = 0; i < 12; i++) n += r[i] * r[i];
    n = Math.sqrt(n);
    if (n > 1e-8) for (let i = 0; i < 12; i++) r[i] /= n;
    return r;
}

function chordToNotes(chordData, pitch) {
    if (!chordData) return [];
    const notes = chordData.best.noteIndices.map(idx => ({ noteName: NOTE_NAMES[idx], octave: null, frequency: null }));
    if (pitch) {
        const mi = notes.findIndex(n => n.noteName === pitch.noteName);
        if (mi !== -1) notes[mi] = { ...notes[mi], octave: pitch.octave, frequency: pitch.frequency };
    }
    return notes;
}

function mainLoop(timeBuf, freqBuf, magBuf) {
    analyser.getFloatTimeDomainData(timeBuf);
    analyser.getFloatFrequencyData(freqBuf);
    for (let i = 0; i < freqBuf.length; i++) magBuf[i] = Math.pow(10, freqBuf[i] / 20);

    const silent = computeRMS(timeBuf) < SILENCE_RMS;

    if (silent) {
        updateStatus('silence');
        if (!holdTimer) {
            holdTimer = setTimeout(() => {
                updateChord(null);
                updateNote([]);
                holdTimer        = null;
                pendingChordKey  = null;
                chromaHistory.length = 0;
            }, CHORD_HOLD_MS);
        }
    } else {
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }

        const pitch  = detectPitch(timeBuf, audioCtx.sampleRate);
        const chroma = computeChroma(timeBuf, magBuf, audioCtx.sampleRate, FFT_SIZE);

        const independentFundamentals = countIndependentFundamentals(magBuf, audioCtx.sampleRate, FFT_SIZE);
        const isSingleNote = pitch !== null && independentFundamentals === 1;

        if (isSingleNote) {
            updateStatus('note');
            pendingChordKey      = null;
            chromaHistory.length = 0;
            updateChord({ mode: 'note', pitch });
            updateNote([pitch]);
        } else {
            let chordData = null;

            if (chroma) {
                chromaHistory.push(chroma);
                if (chromaHistory.length > SMOOTH_FRAMES) chromaHistory.shift();
                chordData = matchChord(meanNorm(chromaHistory));
            }

            if (chordData) {
                updateStatus('chord');
                const key = chordData.best.shortName;
                const now = performance.now();
                if (key !== pendingChordKey) { pendingChordKey = key; pendingStart = now; }
                else if (now - pendingStart >= CHORD_COMMIT_MS) {
                    updateChord(chordData);
                    updateNote(chordToNotes(chordData, pitch));
                }
            } else if (pitch !== null) {
                // Chord match failed but we have a pitch — show as note (handles low-E mic cutoff)
                pendingChordKey = null;
                updateStatus('note');
                updateChord({ mode: 'note', pitch });
                updateNote([pitch]);
            } else {
                updateStatus('active');
                pendingChordKey = null;
                updateNote([]);
            }
        }
    }

    rafId = requestAnimationFrame(function() { mainLoop(timeBuf, freqBuf, magBuf); });
}

async function startMic() {
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') await audioCtx.resume();

        analyser = audioCtx.createAnalyser();
        analyser.fftSize               = FFT_SIZE;
        analyser.smoothingTimeConstant = 0.8;

        micSource = audioCtx.createMediaStreamSource(stream);
        micSource.connect(analyser);

        const timeBuf = new Float32Array(analyser.fftSize);
        const freqBuf = new Float32Array(analyser.frequencyBinCount);
        const magBuf  = new Float32Array(analyser.frequencyBinCount);

        running = true;
        document.getElementById('error-msg').style.display = 'none';
        document.getElementById('start-btn').textContent   = '[ STOP MIC ]';
        updateStatus('listening');

        rafId = requestAnimationFrame(function() { mainLoop(timeBuf, freqBuf, magBuf); });
    } catch (err) {
        console.error('Mic error:', err);
        showError('MIC ACCESS DENIED. ALLOW MICROPHONE AND RETRY.');
    }
}

function stopMic() {
    if (rafId)      cancelAnimationFrame(rafId);
    if (micSource)  micSource.disconnect();
    if (audioCtx)   audioCtx.close();
    if (holdTimer)  clearTimeout(holdTimer);

    audioCtx = analyser = micSource = rafId = null;
    running  = false; holdTimer = null; pendingChordKey = null;
    chromaHistory.length = 0;

    updateStatus('idle');
    updateChord(null);
    updateNote([]);
    document.getElementById('start-btn').textContent = '[ START MIC ]';
}

document.getElementById('start-btn').addEventListener('click', function() {
    if (running) stopMic(); else startMic();
});

// ── Test mode (synthetic chord generator) ────────────────────
// Feeds oscillators directly into the analyser — no mic needed.
const TEST_CASES = [
    ['SINGLE NOTE: E2', [82]],
    ['SINGLE NOTE: A2', [110]],
    ['C MAJOR',         [131, 165, 196]],
    ['A MINOR',         [110, 131, 165]],
    ['G MAJOR',         [98,  123, 147]],
    ['E MINOR',         [82,  123, 147]],
    ['SILENCE',         []],
];

let testOscillators = [];
let testCaseIndex   = 0;
let testTimer       = null;
let testRunning     = false;

function clearTestOscillators() {
    testOscillators.forEach(function(o) {
        try { o.osc.stop(); o.osc.disconnect(); o.gain.disconnect(); } catch(e) {}
    });
    testOscillators = [];
}

function playTestCase(index) {
    clearTestOscillators();
    const label = TEST_CASES[index][0];
    const freqs = TEST_CASES[index][1];
    document.getElementById('status-text').textContent = 'TEST: ' + label;

    freqs.forEach(function(freq) {
        const osc  = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sawtooth';  // sawtooth = rich harmonics, closer to guitar timbre
        osc.frequency.value = freq;
        gain.gain.value = 0.25;
        osc.connect(gain);
        gain.connect(analyser);
        osc.start();
        testOscillators.push({ osc: osc, gain: gain });
    });
}

async function startTestMode() {
    if (running) return;   // don't start if mic is already running
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') await audioCtx.resume();

    analyser = audioCtx.createAnalyser();
    analyser.fftSize               = FFT_SIZE;
    analyser.smoothingTimeConstant = 0.8;

    const timeBuf = new Float32Array(analyser.fftSize);
    const freqBuf = new Float32Array(analyser.frequencyBinCount);
    const magBuf  = new Float32Array(analyser.frequencyBinCount);

    testRunning = true;
    running     = true;
    testCaseIndex = 0;
    document.getElementById('test-btn').textContent    = '[ STOP TEST ]';
    document.getElementById('error-msg').style.display = 'none';

    function nextCase() {
        playTestCase(testCaseIndex);
        testCaseIndex = (testCaseIndex + 1) % TEST_CASES.length;
        testTimer = setTimeout(nextCase, 3000);
    }
    nextCase();
    rafId = requestAnimationFrame(function() { mainLoop(timeBuf, freqBuf, magBuf); });
}

function stopTestMode() {
    clearTestOscillators();
    if (testTimer) { clearTimeout(testTimer); testTimer = null; }
    if (rafId)     { cancelAnimationFrame(rafId); rafId = null; }
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    if (audioCtx)  { audioCtx.close(); audioCtx = null; }
    analyser = null; testRunning = false; running = false;
    pendingChordKey = null; chromaHistory.length = 0;
    updateStatus('idle'); updateChord(null); updateNote([]);
    document.getElementById('test-btn').textContent = '[ TEST ]';
}

document.getElementById('test-btn').addEventListener('click', function() {
    if (testRunning) stopTestMode();
    else startTestMode();
});

updateStatus('idle');
