'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const configPath = process.env.DISCUSSIONS_CONFIG_PATH || path.resolve(__dirname, 'discussions.json');

let raw;
try {
    raw = fs.readFileSync(configPath, 'utf-8');
} catch (error) {
    throw new Error(`Unable to read discussion configuration at ${configPath}: ${error.message}`);
}

let config;
try {
    config = JSON.parse(raw);
} catch (error) {
    throw new Error(`Invalid JSON in ${configPath}: ${error.message}`);
}

const TOPIC_ID_TO_DISC = config.topicIdToDisc || {};
const TITLE_TO_DISC = config.titleToDisc || {};
const INSTRUCTIONS = config.instructions || {};
const INSTRUCTION_VARIANTS = config.instructionVariants || {};
const INITIAL_POST_DUE = config.initialPostDue || {};
const INITIAL_POST_DUE_OVERRIDES = config.initialPostDueOverrides || {};
const BLOCKED_PREFIXES = Array.isArray(config.blockedDiscPrefixes) ? config.blockedDiscPrefixes : ['3340-'];
const EXAM_MODE = process.env.EXAM_MODE === 'true';

function isBlocked(disc) {
    if (!disc) return false;
    return BLOCKED_PREFIXES.some(prefix => disc.startsWith(prefix));
}

/**
 * Resolve the internal disc key for a discussion launch.
 * Priority: query param → custom LTI param → D2L topic ID → link title → DB mapping.
 */
function resolveDisc({ queryDisc, body, resourceLinkTitle, extD2lLinkId, dbDisc }) {
    if (queryDisc && typeof queryDisc === 'string' && queryDisc.trim()) {
        return isBlocked(queryDisc.trim()) ? null : queryDisc.trim();
    }

    const customDisc = body?.custom_disc || body?.['custom_disc'];
    if (customDisc && typeof customDisc === 'string') {
        return isBlocked(customDisc.trim()) ? null : customDisc.trim();
    }

    if (extD2lLinkId && TOPIC_ID_TO_DISC[String(extD2lLinkId)]) {
        const disc = TOPIC_ID_TO_DISC[String(extD2lLinkId)];
        return isBlocked(disc) ? null : disc;
    }

    if (resourceLinkTitle && TITLE_TO_DISC[resourceLinkTitle]) {
        const disc = TITLE_TO_DISC[resourceLinkTitle];
        return isBlocked(disc) ? null : disc;
    }

    if (dbDisc && typeof dbDisc === 'string' && !isBlocked(dbDisc)) {
        return dbDisc.trim();
    }

    return null;
}

function discFromTitle(title) {
    if (!title) return null;
    const disc = TITLE_TO_DISC[title] || null;
    if (disc && isBlocked(disc)) return null;
    return disc;
}

function getPromptVariant(disc, user) {
    if (!disc) return null;
    const spec = INSTRUCTION_VARIANTS[disc];
    const variants = Array.isArray(spec?.variants) ? spec.variants : [];
    if (!variants.length) return null;

    const stableUserKey = String(user?.id || user?.email || 'default').toLowerCase();
    const hash = crypto.createHash('sha256').update(`${disc}:${stableUserKey}`).digest();
    const index = hash.readUInt32BE(0) % variants.length;
    const variant = variants[index];
    return {
        id: variant.id || String.fromCharCode(65 + index),
        index,
        shortQuestionsHtml: variant.shortQuestionsHtml || '',
        longQuestionHtml: variant.longQuestionHtml || ''
    };
}

function renderInstructionVariant(html, variant) {
    if (!html) return html;
    if (!variant) {
        return html
            .replaceAll('{{PROMPT_VARIANT}}', '')
            .replaceAll('{{SHORT_QUESTIONS}}', '')
            .replaceAll('{{LONG_QUESTION}}', '');
    }
    return html
        .replaceAll('{{PROMPT_VARIANT}}', variant.id || '')
        .replaceAll('{{SHORT_QUESTIONS}}', variant.shortQuestionsHtml || '')
        .replaceAll('{{LONG_QUESTION}}', variant.longQuestionHtml || '');
}

function getInstructions(disc, user) {
    if (!disc) return null;
    const html = INSTRUCTIONS[disc] || null;
    return renderInstructionVariant(html, getPromptVariant(disc, user));
}

function getInitialPostDue(disc, userId) {
    if (!disc) return null;
    const perUser = INITIAL_POST_DUE_OVERRIDES[disc];
    if (perUser && userId) {
        const id = String(userId);
        const suffix = id.includes('_') ? id.split('_').pop() : id;
        const override = perUser[id] ?? perUser[suffix];
        if (override) return override;
    }
    return INITIAL_POST_DUE[disc] || null;
}

function getAllInstructions() {
    return { ...INSTRUCTIONS };
}

function getDiscLabel(disc) {
    if (!disc) return '';

    const html = INSTRUCTIONS[disc];
    if (html) {
        const h3Match = html.match(/<h3>(.*?)<\/h3>/i);
        if (h3Match) return h3Match[1].trim();
    }

    for (const [title, mappedDisc] of Object.entries(TITLE_TO_DISC)) {
        if (mappedDisc === disc) return title;
    }

    return String(disc);
}

function getDiscOptions() {
    const discs = new Set([
        ...Object.values(TOPIC_ID_TO_DISC),
        ...Object.values(TITLE_TO_DISC),
        ...Object.keys(INSTRUCTIONS),
    ]);

    return Array.from(discs)
        .filter((d) => !isBlocked(d))
        .sort()
        .map((disc) => ({ disc, label: getDiscLabel(disc) }));
}

module.exports = {
    config,                 // raw loaded config
    TOPIC_ID_TO_DISC,
    TITLE_TO_DISC,
    INSTRUCTIONS,
    INSTRUCTION_VARIANTS,
    INITIAL_POST_DUE,
    INITIAL_POST_DUE_OVERRIDES,
    CORRECT_3300_INSTRUCTIONS: INSTRUCTIONS,
    BLOCKED_PREFIXES,
    EXAM_MODE,
    resolveDisc,
    discFromTitle,
    getInstructions,
    getPromptVariant,
    renderInstructionVariant,
    getInitialPostDue,
    getAllInstructions,
    getDiscLabel,
    getDiscOptions,
};
