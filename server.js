require('dotenv').config();
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const Jimp = require('jimp');

const app = express();
const PORT = Number(process.env.PORT) || 5556;
app.use(express.json());

// ── STANDALONE CONFIG (Env vars > request params > defaults) ──
function getConfig(params = {}) {
    const apiUrl = String(
        params.apiUrl || params.apiurl || params.api_url || params.targetBaseUrl ||
        process.env.WA_API_URL || 'https://sendmypdf.in/api/messages'
    ).trim();

    const pdfBaseUrl = String(
        params.pdfBaseUrl || params.pdfbaseurl || params.pdf_base_url ||
        process.env.PDF_BASE_URL || 'https://pdf.infinivps.com/'
    ).trim();

    return {
        apiUrl: apiUrl.split('/api/messages')[0].replace(/\/+$/, '') + '/api/messages',
        apiKey: String(params.apiKey || params.apikey || params.api_key || process.env.WA_API_KEY || '').trim(),
        deviceId: String(params.deviceId || params.deviceid || params.device_id || params.deviceID || process.env.WA_DEVICE_ID || '').trim(),
        pdfBaseUrl: pdfBaseUrl.endsWith('/') ? pdfBaseUrl : `${pdfBaseUrl}/`,
        publicDir: path.normalize(params.publicPdfDir || process.env.PUBLIC_PDF_DIR || path.join(__dirname, 'temp-pdf-photo')),
    };
}

// ── CONSTANTS & STATE ──
const MIN_DELAY = 1000;
const MAX_DELAY = 2000;
const ERROR_DELAY = 5000;
const MAX_RETRIES = 3;
const CATALOG_THRESHOLD = Number(process.env.CATALOG_THRESHOLD) || 4;
const PHOTO_BATCH_LIMIT = Number(process.env.PHOTO_BATCH_LIMIT) || 50;
const BATCH_COLLECT_MS = Number(process.env.BATCH_COLLECT_MS) || 3500;
const SEPARATOR_TEXT = String(process.env.SEPARATOR_TEXT || '!!!');
const SEPARATE_ALL_MULTI = String(process.env.SEPARATE_ALL_MULTI ?? 'true').toLowerCase() !== 'false';
const DEDUPE_TTL_MS = Number(process.env.DEDUPE_TTL_MS) || 20000;
const FETCH_TIMEOUT_MS = 15000;
const DEFAULT_REVIEW = 'Dear Customer, thank you for your purchase! We value your feedback. Please take a moment to rate our service.';
const RATE_MAP = { '1': 'A', '2': 'B', '3': 'C', '4': 'D', '5': 'E', '6': 'F', '7': 'G', '8': 'H', '9': 'I', '0': 'J' };

let imageQueue = [];
let localCopyQueue = [];
const stagingBuffer = new Map(); // number -> { tasks: [], timer: Timeout|null, startedAt: number }
const recentPhotoKeys = new Map(); // dedupeKey -> expiresAtMs
let isProcessing = false;
let isCopying = false;
let isPaused = false;
let connectedClients = [];
let lastSentNumber = null;
let photoCounter = 0;
let currentItemKey = null;
let currentItemPhotoCount = 0;

// ── CACHED FONT (Loaded once at startup/first stamp) ──
let cachedFontPromise = null;
function getFont() {
    if (!cachedFontPromise) {
        cachedFontPromise = Jimp.loadFont(Jimp.FONT_SANS_128_BLACK);
    }
    return cachedFontPromise;
}

// ── LOGGING (SSE + Console) ──
function serverLog(message, type = 'info') {
    const time = new Date().toLocaleTimeString();
    if (type === 'error') console.error(`[${time}] ${message}`);
    else console.log(`[${time}] ${message}`);
    const payload = `data: ${JSON.stringify({ time, message, type })}\n\n`;
    connectedClients = connectedClients.filter(client => {
        try { client.write(payload); return true; } catch { return false; }
    });
}

// ── DEBOUNCED ASYNC HISTORY ──
const historyFilePath = path.join(__dirname, 'whatsapp_history.json');
let messageHistory = [];
let historyTimer = null;

if (fs.existsSync(historyFilePath)) {
    try { messageHistory = JSON.parse(fs.readFileSync(historyFilePath, 'utf8')); } catch { }
}

function saveHistory(sync = false) {
    if (messageHistory.length > 500) messageHistory = messageHistory.slice(0, 500);
    if (sync) {
        if (historyTimer) clearTimeout(historyTimer);
        fs.writeFileSync(historyFilePath, JSON.stringify(messageHistory, null, 2));
        return;
    }
    if (historyTimer) return;
    historyTimer = setTimeout(async () => {
        historyTimer = null;
        try {
            await fsp.writeFile(historyFilePath, JSON.stringify(messageHistory, null, 2));
        } catch (e) {
            serverLog(`[HISTORY SAVE ERROR] ${e.message}`, 'error');
        }
    }, 1500);
}

function updateHistory(id, status, errorMsg = '') {
    const record = messageHistory.find(r => r.id === id);
    if (record) {
        record.status = status;
        record.error = errorMsg;
        record.time = new Date().toLocaleString();
        saveHistory();
    }
}

// ── HELPERS ──
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function normalizePhone(params) {
    const raw = typeof params === 'string'
        ? params.trim()
        : String(
            params.number || params.mobile || params.phone || params.to ||
            params.mobileNumber || params.mobile_number || params.phoneNumber || params.phone_number || ''
        ).trim();

    if (!raw) return '';
    // Preserve WhatsApp group / user JIDs verbatim
    if (/@(g\.us|s\.whatsapp\.net|lid)$/i.test(raw)) return raw;

    const digits = raw.replace(/\D/g, '');
    if (digits.length === 10) return `91${digits}`;
    if (digits.length === 14 && digits.startsWith('9191')) return digits.slice(2);
    return digits;
}

function getStagedCount() {
    let total = 0;
    for (const entry of stagingBuffer.values()) total += entry.tasks.length;
    return total;
}

function makePhotoDedupeKey(task) {
    return [
        String(task.number || '').trim(),
        String(task.localPath || '').trim(),
        String(task.fileUrl || task.url || '').trim(),
        String(task.fileName || '').trim(),
        String(task.stampText || '').trim(),
        String(task.item || '').trim(),
    ].join('|');
}

function isDuplicatePhoto(task) {
    const now = Date.now();
    if (recentPhotoKeys.size > 500) {
        for (const [k, exp] of recentPhotoKeys.entries()) {
            if (exp <= now) recentPhotoKeys.delete(k);
        }
    }
    const key = makePhotoDedupeKey(task);
    const exp = recentPhotoKeys.get(key);
    if (exp && exp > now) return true;
    recentPhotoKeys.set(key, now + DEDUPE_TTL_MS);
    return false;
}

function applyRateCode(text) {
    if (!text) return '';
    return text.replace(/Rs\.(\d+)/g, (_, num) => `Rs.${(RATE_MAP[num[0]] || num[0]) + num.slice(1)}`);
}

function getTaskPriority(task) {
    if (task.type === 'separator') return 3;
    if (task.priority) return task.priority;
    const fn = String(task.fileName || '').toLowerCase();
    const url = String(task.fileUrl || task.url || '').toLowerCase();
    const lp = String(task.localPath || '').toLowerCase();
    if (task.type === 'pdf' || fn.endsWith('.pdf') || url.includes('.pdf') || lp.endsWith('.pdf')) return 1;
    if (task.type === 'text' || (task.message && !task.fileName && !task.fileUrl && !task.localPath)) return 2;
    return 3;
}

function getTaskItemKey(task) {
    const explicit = task.item || task.itemId || task.itemName || task.catalog || task.catalogId;
    if (explicit) return String(explicit).trim();
    if (task.stampText && task.stampText.trim()) return `stamp:${task.stampText.trim()}`;
    if (task.localPath) {
        const parent = path.basename(path.dirname(path.normalize(task.localPath)));
        if (parent && parent !== '.' && parent.length > 1) return `dir:${parent}`;
    }
    if (task.fileName) {
        const base = path.parse(task.fileName).name;
        const match = base.match(/^(.+?)[_\s\-\(]+(\d+)\)?$/);
        if (match && match[1]) return `prefix:${match[1].trim()}`;
    }
    return `item_${task.historyId || task.id || Date.now()}`;
}

function getNextTask() {
    if (!imageQueue.length) return null;
    let bestIdx = 0;
    let bestPri = getTaskPriority(imageQueue[0]);
    for (let i = 1; i < imageQueue.length; i++) {
        const p = getTaskPriority(imageQueue[i]);
        if (p < bestPri) {
            bestPri = p;
            bestIdx = i;
            if (bestPri === 1) break;
        }
    }
    return imageQueue.splice(bestIdx, 1)[0];
}

function hasMoreForItem(number, itemKey) {
    return imageQueue.some(t =>
        getTaskPriority(t) === 3 &&
        String(t.number).trim() === number &&
        getTaskItemKey(t) === itemKey
    );
}

async function sendGateway(baseApiUrl, endpoint, queryParams) {
    const url = `${baseApiUrl}/${endpoint}?${new URLSearchParams(queryParams)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
        throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
}

// ── STAMPING ENGINE ──
async function stampImage(sourcePath, destPath, text, useRateCode) {
    try {
        if (useRateCode === 'Yes') text = applyRateCode(text);
        const [image, font] = await Promise.all([Jimp.read(sourcePath), getFont()]);
        const { width, height } = image.bitmap;
        const textWidth = Jimp.measureText(font, text);
        const textHeight = Jimp.measureTextHeight(font, text, textWidth);

        const textCanvas = await Jimp.create(textWidth + 20, textHeight, 0x00000000);
        for (let i = 0; i < 3; i++) textCanvas.print(font, i, 0, text);

        let targetWidth = width * 0.85;
        let targetHeight = textCanvas.bitmap.height * (targetWidth / textCanvas.bitmap.width);
        const maxHeight = height * 0.06;
        if (targetHeight > maxHeight) {
            targetHeight = maxHeight;
            targetWidth = textCanvas.bitmap.width * (targetHeight / textCanvas.bitmap.height);
        }
        textCanvas.resize(Math.floor(targetWidth), Math.floor(targetHeight));

        const bannerHeight = Math.floor(textCanvas.bitmap.height * 1.4);
        const canvas = await Jimp.create(width, height + bannerHeight, 0xFFFFFFFF);
        canvas.composite(image, 0, 0);
        canvas.composite(
            textCanvas,
            Math.floor((width - textCanvas.bitmap.width) / 2),
            Math.floor(height + (bannerHeight - textCanvas.bitmap.height) / 2)
        );
        await canvas.writeAsync(destPath);
        return true;
    } catch (err) {
        serverLog(`Stamping failed: ${err.message}`, 'error');
        return false;
    }
}

// ── LOCAL COPY ENGINE ──
async function processLocalCopyQueue() {
    if (isCopying) return;
    isCopying = true;
    try {
        while (localCopyQueue.length > 0) {
            const task = localCopyQueue.shift();
            const ok = await stampImage(task.src, task.dest, task.stampText, task.useRateCode);
            if (ok) serverLog(`[STAMP & COPY OK] Stamped and copied to: ${task.dest}`);
            else serverLog(`[STAMP & COPY ERROR] Stamping failed for: ${task.dest}`, 'error');
        }
    } finally {
        isCopying = false;
    }
}

async function handleCopy(req, res, forceMode) {
    const params = { ...req.query, ...req.body };
    const { src, dest, stampText, useRateCode } = params;
    if (!src || !dest) {
        return req.path === '/copy'
            ? res.status(400).send('Missing paths')
            : res.status(400).json({ success: false, error: 'Missing src or dest path' });
    }

    const sourcePath = path.normalize(src);
    const destPath = path.normalize(dest);

    try {
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        if (stampText || forceMode === 'stamp') {
            if (!stampText) return res.status(400).json({ success: false, error: 'Missing stampText for stamping' });
            localCopyQueue.push({ src: sourcePath, dest: destPath, stampText, useRateCode });
            processLocalCopyQueue();
            return req.path === '/copy'
                ? res.send('Queued for stamping')
                : res.json({ success: true, message: 'Queued for background processing' });
        }

        await fsp.copyFile(sourcePath, destPath);
        serverLog(`[LOCAL COPY OK] Copied: ${path.basename(sourcePath)}`);
        return req.path === '/copy'
            ? res.send('Success')
            : res.json({ success: true, message: 'Copied successfully' });
    } catch (err) {
        serverLog(`[COPY ERROR] ${err.message}`, 'error');
        return req.path === '/copy'
            ? res.status(500).send('Copy failed')
            : res.status(500).json({ success: false, error: 'Copy failed' });
    }
}

// ── STAGING BUFFER & RESHUFFLE ENGINE (Priority 3 Photos) ──
function stagePhotoTask(task, fromLabel) {
    const number = normalizePhone(task);
    const normalizedTask = { ...task, number };

    if (isDuplicatePhoto(normalizedTask)) {
        serverLog(`[DEDUPE] Ignored duplicate photo (${normalizedTask.fileName || normalizedTask.localPath || 'photo'}) for ${number}`);
        return { duplicate: true, number };
    }

    const historyId = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const fullTask = { ...normalizedTask, id: historyId, historyId, priority: 3, retryCount: 0, createdAt: Date.now() };

    messageHistory.unshift({
        id: historyId,
        time: new Date().toLocaleString(),
        to: fullTask.number,
        from: fullTask.deviceId || fromLabel || 'Unknown',
        file: fullTask.fileName || 'Photo',
        status: 'Queued',
        error: '',
        taskData: fullTask,
    });
    saveHistory();

    let entry = stagingBuffer.get(number);
    if (!entry) {
        entry = { tasks: [], timer: null, startedAt: Date.now() };
        stagingBuffer.set(number, entry);
    }
    entry.tasks.push(fullTask);

    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => flushStagedBatch(number), BATCH_COLLECT_MS);

    serverLog(`[STAGING] Buffered photo (${fullTask.fileName || 'photo'}) for ${number} — ${entry.tasks.length} staged (flush in ${BATCH_COLLECT_MS}ms)`);
    return {
        duplicate: false,
        fullTask,
        number,
        stagedCount: entry.tasks.length,
        flushInMs: BATCH_COLLECT_MS,
        priorityName: 'Photo (Priority 3)',
    };
}

function flushStagedBatch(number) {
    const key = normalizePhone(number);
    const entry = stagingBuffer.get(key);
    if (!entry) return { number: key, flushed: 0, multiGroups: 0, singleGroups: 0, separators: 0 };

    if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
    }
    stagingBuffer.delete(key);

    if (!entry.tasks.length) return { number: key, flushed: 0, multiGroups: 0, singleGroups: 0, separators: 0 };

    // Group by itemKey preserving arrival order
    const groupMap = new Map();
    for (const t of entry.tasks) {
        const itemKey = getTaskItemKey(t);
        if (!groupMap.has(itemKey)) groupMap.set(itemKey, { key: itemKey, tasks: [] });
        groupMap.get(itemKey).tasks.push(t);
    }

    const multiGroups = [];
    const singleGroups = [];
    for (const g of groupMap.values()) {
        if (g.tasks.length > 1) multiGroups.push(g);
        else singleGroups.push(g);
    }

    // Multi-photo groups sorted largest-first (stable sort preserves arrival order for ties)
    multiGroups.sort((a, b) => b.tasks.length - a.tasks.length);

    const ordered = [];
    let separators = 0;

    function pushSeparator(sample, itemKeyLabel) {
        // Prevent consecutive duplicate separators back-to-back
        if (ordered.length > 0 && ordered[ordered.length - 1].type === 'separator') {
            return;
        }
        ordered.push({
            id: `sep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            type: 'separator',
            priority: 3, // Stay strictly in-line with photo groups (never jump with P2 text)
            number: key,
            message: SEPARATOR_TEXT,
            deviceId: sample.deviceId,
            apiKey: sample.apiKey,
            apiUrl: sample.apiUrl,
            itemKey: itemKeyLabel,
            _staged: true,
            retryCount: 0,
            createdAt: Date.now(),
        });
        separators++;
    }

    for (const g of multiGroups) {
        const needsSep = SEPARATE_ALL_MULTI
            ? g.tasks.length > 1
            : g.tasks.length > CATALOG_THRESHOLD;
        if (needsSep) {
            pushSeparator(g.tasks[0], `before:${g.key}`);
        }
        for (const t of g.tasks) {
            ordered.push({ ...t, _staged: true });
        }
        if (needsSep) {
            pushSeparator(g.tasks[0], `after:${g.key}`);
        }
    }

    // All single-photo items grouped together at the end (no separator between them)
    for (const g of singleGroups) {
        for (const t of g.tasks) {
            ordered.push({ ...t, _staged: true });
        }
    }

    imageQueue.push(...ordered);
    const seqSummary = ordered.map(t => (t.type === 'separator' ? SEPARATOR_TEXT : (t.fileName || getTaskItemKey(t))));
    serverLog(`[STAGING FLUSH] ${key}: ${entry.tasks.length} photo(s) reshuffled → ${multiGroups.length} multi-group(s), ${singleGroups.length} single(s), ${separators} separator(s) ("${SEPARATOR_TEXT}") | Sequence: ${seqSummary.join(' → ')}`);

    if (!isProcessing && !isPaused) processQueue();
    return { number: key, flushed: entry.tasks.length, multiGroups: multiGroups.length, singleGroups: singleGroups.length, separators };
}

function flushAllStaged() {
    const results = [];
    let flushed = 0;
    for (const num of Array.from(stagingBuffer.keys())) {
        const r = flushStagedBatch(num);
        results.push(r);
        flushed += r.flushed;
    }
    return { flushed, results };
}

// ── UNIFIED ENQUEUE & ROUTE HANDLERS ──
function enqueueTask(task, fromLabel) {
    const number = normalizePhone(task);
    const historyId = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const priority = getTaskPriority(task);
    const fullTask = { ...task, number, id: historyId, historyId, priority, retryCount: 0, createdAt: Date.now() };

    imageQueue.push(fullTask);
    messageHistory.unshift({
        id: historyId,
        time: new Date().toLocaleString(),
        to: fullTask.number,
        from: fullTask.deviceId || fromLabel || 'Unknown',
        file: fullTask.type === 'text' ? 'Text' : (fullTask.fileName || 'File'),
        status: 'Queued',
        error: '',
        taskData: fullTask,
    });
    saveHistory();

    if (!isProcessing && !isPaused) processQueue();
    const priorityName = priority === 1 ? 'PDF (Priority 1)' : (priority === 2 ? 'Text (Priority 2)' : 'Photo (Priority 3)');
    return { fullTask, priorityName, queuePosition: imageQueue.length };
}

function handleQueueMessage(req, res, forceType) {
    const params = { ...req.query, ...req.body };
    let type = forceType || params.type;
    if (!type) {
        if (params.stampText) type = 'stamp';
        else if (params.message && !params.fileName && !params.localPath) type = 'text';
        else type = String(params.fileName || '').toLowerCase().endsWith('.pdf') ? 'pdf' : 'file';
    }
    const item = String(params.item || params.itemId || params.itemName || params.catalog || params.catalogId || '').trim();
    const taskInput = { ...params, item, type };
    const pri = getTaskPriority(taskInput);

    if (pri === 3) {
        const number = normalizePhone(params);
        if (!number) {
            serverLog('[PHOTO ERROR] Missing recipient phone number parameter (number/mobile/phone)', 'error');
            return res.status(400).json({ success: false, status: 'failed', error: 'Missing recipient phone number parameter (number/mobile/phone)' });
        }
        const staged = stagePhotoTask(taskInput, 'Unknown');
        if (staged.duplicate) {
            return res.status(200).json({ status: 'Duplicate ignored', number: staged.number });
        }
        return res.json({
            status: 'Staged',
            priority: staged.priorityName,
            number: staged.number,
            stagedCount: staged.stagedCount,
            flushInMs: staged.flushInMs,
        });
    }

    const { priorityName, queuePosition } = enqueueTask(taskInput, 'Unknown');
    res.json({ status: 'Queued', priority: priorityName, queuePosition });
}

function handleSendFile(req, res) {
    const params = { ...req.query, ...req.body };
    const number = normalizePhone(params);
    const cfg = getConfig(params);

    let fileUrl = String(
        params.fileLink || params.filelink || params.file_link ||
        params.url || params.fileUrl || params.fileurl || params.file_url ||
        params.link || params.pdfUrl || params.pdfurl || ''
    ).trim();
    let fileName = String(params.fileName || params.filename || params.file_name || params.name || '').trim();

    if (!fileUrl && fileName) fileUrl = `${cfg.pdfBaseUrl}${fileName}`;
    if (!fileName && fileUrl) {
        try { fileName = decodeURIComponent(path.basename(new URL(fileUrl).pathname)); }
        catch { fileName = decodeURIComponent(fileUrl.split('/').pop().split('?')[0]); }
    }

    if (!number) {
        serverLog('[FILE ERROR] Missing recipient phone number parameter (number/mobile/phone)', 'error');
        return res.status(400).json({ success: false, status: 'failed', error: 'Missing recipient phone number parameter (number/mobile/phone)' });
    }
    if (!fileUrl && !fileName) {
        serverLog('[FILE ERROR] Missing file parameter: provide fileLink/url or fileName in request', 'error');
        return res.status(400).json({ success: false, status: 'failed', error: 'Missing file parameter: provide fileLink/url or fileName in request' });
    }

    let cleanFileUrl = fileUrl;
    try { cleanFileUrl = encodeURI(decodeURI(fileUrl)); } catch { cleanFileUrl = encodeURI(fileUrl); }

    const cleanFileName = fileName || path.basename(cleanFileUrl);
    const isPdf = cleanFileName.toLowerCase().endsWith('.pdf') || cleanFileUrl.toLowerCase().includes('.pdf');
    const item = String(params.item || params.itemId || params.itemName || params.catalog || params.catalogId || '').trim();

    const { queuePosition } = enqueueTask({
        type: isPdf ? 'pdf' : 'file',
        priority: isPdf ? 1 : 3,
        number,
        deviceId: cfg.deviceId,
        apiKey: cfg.apiKey,
        apiUrl: cfg.apiUrl,
        fileUrl: cleanFileUrl,
        url: cleanFileUrl,
        fileName: cleanFileName,
        caption: params.caption || '',
        item,
    }, 'Tally-ERP');

    return res.status(200).json({
        success: true,
        status: 'Queued for WhatsApp',
        message: isPdf ? 'PDF queued with Priority 1 (High)' : 'File queued with Priority 3',
        priority: isPdf ? 'PDF (Priority 1)' : 'File (Priority 3)',
        queuePosition,
        deviceId: cfg.deviceId || 'configured-default',
        number,
        fileName: cleanFileName,
        fileLink: cleanFileUrl,
    });
}

function handleSendText(req, res) {
    const params = { ...req.query, ...req.body };
    const number = normalizePhone(params);
    const cfg = getConfig(params);

    let message = String(params.message || params.text || params.msg || params.textMessage || params.text_message || params.body || '').trim();
    if (!message && (params.type === 'sales' || params.type === 'review')) message = DEFAULT_REVIEW;

    if (!number) {
        serverLog('[TEXT ERROR] Missing recipient phone number parameter (number/mobile/phone)', 'error');
        return res.status(400).json({ success: false, status: 'failed', error: 'Missing recipient phone number parameter (number/mobile/phone)' });
    }
    if (!message) {
        serverLog('[TEXT ERROR] Missing message parameter (message/text/msg)', 'error');
        return res.status(400).json({ success: false, status: 'failed', error: 'Missing message parameter (message/text/msg)' });
    }

    const { queuePosition } = enqueueTask({
        type: 'text',
        priority: 2,
        number,
        deviceId: cfg.deviceId,
        apiKey: cfg.apiKey,
        apiUrl: cfg.apiUrl,
        message,
    }, 'Tally-ERP');

    return res.status(200).json({
        success: true,
        status: 'Queued for WhatsApp',
        message: 'Text queued with Priority 2 (Medium)',
        priority: 'Text (Priority 2)',
        queuePosition,
        deviceId: cfg.deviceId || 'configured-default',
        number,
        text: message,
    });
}

// ── QUEUE PROCESSOR ──
async function processQueue() {
    if (isProcessing) return;
    isProcessing = true;

    try {
        while (imageQueue.length > 0) {
            if (isPaused) return;
            const task = getNextTask();
            if (!task) break;

            const currentNumber = String(task.number).trim();
            const pri = getTaskPriority(task);
            const isSeparator = task.type === 'separator';
            const isPhoto = pri === 3 && !isSeparator;
            const label = isSeparator ? 'SEPARATOR' : (pri === 1 ? 'PDF' : (pri === 2 ? 'TEXT' : 'PHOTO'));

            if (lastSentNumber !== currentNumber) {
                lastSentNumber = currentNumber;
                photoCounter = 0;
                currentItemKey = null;
                currentItemPhotoCount = 0;
            }

            const cfg = getConfig(task);
            try {
                if (!cfg.apiKey || !cfg.deviceId) {
                    throw new Error('Missing apiKey or deviceId. Set WA_API_KEY and WA_DEVICE_ID in .env or pass in request.');
                }

                if (isSeparator) {
                    const sepText = task.message || SEPARATOR_TEXT;
                    serverLog(`[SEPARATOR] Sending "${sepText}" to ${currentNumber} after item "${task.itemKey || 'group'}"...`);
                    await sendGateway(cfg.apiUrl, 'send-text', {
                        deviceId: cfg.deviceId,
                        apiKey: cfg.apiKey,
                        number: currentNumber,
                        message: sepText,
                    });
                    serverLog(`[SUCCESS] Separator "${sepText}" delivered to ${currentNumber}`);
                    photoCounter = 0;
                    currentItemKey = null;
                    currentItemPhotoCount = 0;
                    await sleep(2000);
                    continue;
                } else if (pri === 2) {
                    serverLog(`[PRIORITY 2: TEXT] Sending text to ${currentNumber} using Device ${cfg.deviceId}...`);
                    await sendGateway(cfg.apiUrl, 'send-text', {
                        deviceId: cfg.deviceId,
                        apiKey: cfg.apiKey,
                        number: currentNumber,
                        message: task.message,
                    });
                } else if (pri === 1) {
                    const fileName = task.fileName || 'document.pdf';
                    const q = { deviceId: cfg.deviceId, apiKey: cfg.apiKey, number: currentNumber, url: task.fileUrl || task.url || '', fileName };
                    serverLog(`[PRIORITY 1: PDF] Sending PDF (${fileName}) to ${currentNumber} using Device ${cfg.deviceId}...`);
                    await sendGateway(cfg.apiUrl, 'send-file', q);
                } else {
                    let fileName = task.fileName || 'photo.jpg';
                    let caption = task.caption || '';
                    let fileUrl = task.fileUrl || task.url || '';

                    if (task.localPath) {
                        const source = path.normalize(task.localPath);
                        await fsp.mkdir(cfg.publicDir, { recursive: true });
                        if (task.useRateCode === 'Yes') caption = applyRateCode(caption);

                        if (task.type === 'stamp' || Boolean(task.stampText)) {
                            const uniqueName = `STAMP_${Date.now()}_${fileName.replace(/[^a-zA-Z0-9.]/g, '_')}`;
                            if (await stampImage(source, path.join(cfg.publicDir, uniqueName), task.stampText || 'Unknown', task.useRateCode)) {
                                fileName = uniqueName;
                                caption = '';
                            }
                        } else {
                            const dest = path.join(cfg.publicDir, fileName);
                            try { await fsp.access(dest); } catch { await fsp.copyFile(source, dest); }
                        }
                        const publicBase = task.publicBaseUrl
                            ? (task.publicBaseUrl.endsWith('/') ? task.publicBaseUrl : `${task.publicBaseUrl}/`)
                            : cfg.pdfBaseUrl;
                        fileUrl = `${publicBase}${encodeURIComponent(fileName)}`;
                    }

                    const isImage = /\.(jpg|jpeg|png|webp)$/i.test(fileName) || /\.(jpg|jpeg|png|webp)(\?|$)/i.test(fileUrl);
                    const endpoint = isImage ? 'send-image' : 'send-file';
                    const q = isImage
                        ? { deviceId: cfg.deviceId, apiKey: cfg.apiKey, number: currentNumber, url: fileUrl, ...(caption ? { caption } : {}) }
                        : { deviceId: cfg.deviceId, apiKey: cfg.apiKey, number: currentNumber, url: fileUrl, fileName };

                    serverLog(`[PRIORITY 3: PHOTO] (${photoCounter + 1}/${PHOTO_BATCH_LIMIT}) Sending photo (${fileName}) to ${currentNumber} via ${endpoint}...`);
                    await sendGateway(cfg.apiUrl, endpoint, q);
                    photoCounter++;
                }

                serverLog(`[SUCCESS] Delivered ${label} to ${currentNumber}`);
                updateHistory(task.historyId, 'Delivered');

                // Catalog separator (> 4 photos) — only for non-staged (direct) photos;
                // staged batches already have inline separator tasks inserted by flushStagedBatch().
                if (isPhoto && !task._staged) {
                    const itemKey = getTaskItemKey(task);
                    if (currentItemKey === itemKey) currentItemPhotoCount++;
                    else { currentItemKey = itemKey; currentItemPhotoCount = 1; }

                    if (!hasMoreForItem(currentNumber, currentItemKey)) {
                        if (currentItemPhotoCount > CATALOG_THRESHOLD) {
                            serverLog(`[CATALOG COMPLETED] Item "${currentItemKey}" had ${currentItemPhotoCount} photos (> ${CATALOG_THRESHOLD}). Sending separator "${SEPARATOR_TEXT}" to ${currentNumber}...`);
                            try {
                                await sendGateway(cfg.apiUrl, 'send-text', { deviceId: cfg.deviceId, apiKey: cfg.apiKey, number: currentNumber, message: SEPARATOR_TEXT });
                                serverLog(`[SUCCESS] Separator "${SEPARATOR_TEXT}" delivered to ${currentNumber} for item "${currentItemKey}".`);
                            } catch (e) {
                                serverLog(`[ERROR] Separator "${SEPARATOR_TEXT}" failed: ${e.message}`, 'error');
                            }
                            photoCounter = 0;
                            await sleep(2000);
                        } else {
                            serverLog(`[ITEM COMPLETED] Item "${currentItemKey}" had ${currentItemPhotoCount} photo(s) (<= ${CATALOG_THRESHOLD}). No separator needed.`);
                        }
                        currentItemKey = null;
                        currentItemPhotoCount = 0;
                    }
                }

                // Safety batch breaker (50 consecutive photos)
                if (isPhoto && photoCounter >= PHOTO_BATCH_LIMIT) {
                    serverLog(`[BATCH BREAK] ${PHOTO_BATCH_LIMIT} photos reached without item break. Sending "${SEPARATOR_TEXT}"...`);
                    try {
                        await sendGateway(cfg.apiUrl, 'send-text', { deviceId: cfg.deviceId, apiKey: cfg.apiKey, number: currentNumber, message: SEPARATOR_TEXT });
                        serverLog(`[SUCCESS] Safety separator "${SEPARATOR_TEXT}" delivered.`);
                    } catch (e) {
                        serverLog(`[ERROR] Break failed: ${e.message}`, 'error');
                    }
                    photoCounter = 0;
                    await sleep(3000);
                }

                await sleep(pri <= 2 ? 600 : Math.random() * (MAX_DELAY - MIN_DELAY) + MIN_DELAY);
            } catch (err) {
                serverLog(`[TASK ERROR] [${label}] ${currentNumber}: ${err.message}`, 'error');
                if (task.retryCount < MAX_RETRIES) {
                    task.retryCount++;
                    imageQueue.push(task);
                    await sleep(ERROR_DELAY);
                } else {
                    updateHistory(task.historyId, 'Failed', err.message);
                    if (isPhoto && !hasMoreForItem(currentNumber, currentItemKey)) {
                        currentItemKey = null;
                        currentItemPhotoCount = 0;
                    }
                }
            }
        }
        serverLog('Queue empty.');
    } finally {
        isProcessing = false;
    }
}

// ── ROUTES ──
app.get('/health', (req, res) => res.json({ status: 'ok', module: 'tally-wapi', port: PORT, queue: imageQueue.length }));
app.all('/copy', (req, res) => handleCopy(req, res));
app.all('/api/stamp-and-copy', (req, res) => handleCopy(req, res, 'stamp'));

app.all(['/queue', '/queue-image'], (req, res) => handleQueueMessage(req, res));
app.all('/queue-stamp', (req, res) => handleQueueMessage(req, res, 'stamp'));
app.all('/queue-text', (req, res) => handleQueueMessage(req, res, 'text'));

app.all(['/api/messages/send-file', '/api/send-file', '/send-file', '/api/send-pdf-review', '/send-pdf'], handleSendFile);
app.all(['/api/messages/send-text', '/api/send-text', '/send-text'], handleSendText);

// ── DASHBOARD & API ──
app.get(['/', '/dashboard'], (req, res) => res.sendFile(path.join(__dirname, 'dashboard.html')));
app.get('/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    connectedClients.push(res);
    req.on('close', () => { connectedClients = connectedClients.filter(c => c !== res); });
});
app.get('/api/status', (req, res) => res.json({
    queueLength: imageQueue.length,
    stagedCount: getStagedCount(),
    stagedRecipients: stagingBuffer.size,
    isProcessing,
    isPaused,
}));
app.post('/api/flush', (req, res) => {
    const params = { ...req.query, ...req.body };
    const rawNumber = params.number || params.mobile || params.phone || params.to || '';
    if (String(rawNumber).trim()) {
        const result = flushStagedBatch(String(rawNumber).trim());
        return res.json({ success: true, flushed: result.flushed, results: [result] });
    }
    const { flushed, results } = flushAllStaged();
    return res.json({ success: true, flushed, results });
});
app.get('/api/history', (req, res) => res.json(messageHistory));
app.post('/api/control/:command', (req, res) => {
    const cmd = req.params.command;
    if (cmd === 'pause') isPaused = true;
    else if (cmd === 'resume') { isPaused = false; if (!isProcessing) processQueue(); }
    else if (cmd === 'clear') {
        imageQueue = [];
        for (const entry of stagingBuffer.values()) {
            if (entry.timer) clearTimeout(entry.timer);
        }
        stagingBuffer.clear();
        recentPhotoKeys.clear();
        serverLog('[QUEUE CLEARED] Cleared pending queue and staging buffer.');
    }
    else if (cmd === 'clear-history') { messageHistory = []; saveHistory(); }
    res.json({ success: true });
});
app.post('/api/retry/:id', (req, res) => {
    const record = messageHistory.find(r => r.id === req.params.id);
    if (record && record.taskData) {
        imageQueue.push({ ...record.taskData, retryCount: 0 });
        updateHistory(record.id, 'Queued');
        if (!isProcessing && !isPaused) processQueue();
    }
    res.json({ success: true });
});

// ── START & CLEAN SHUTDOWN ──
const server = app.listen(PORT, () => {
    console.log(`Tally-WAPI Bridge running on port ${PORT}`);
});

function shutdown() {
    for (const entry of stagingBuffer.values()) {
        if (entry.timer) clearTimeout(entry.timer);
    }
    saveHistory(true);
    server.close(() => process.exit(0));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);