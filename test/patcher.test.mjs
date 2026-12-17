import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as asar from '@electron/asar';
import {
    MODEL_CATALOG,
    MODEL_TIERS,
    analyzeConversationDir,
    analyzeTranscriptText,
    buildCompactSummary,
    createContextAnalyzer,
    createSettingsStore,
    detectLatestGlobalModel,
    discoverModels,
    resolveContextPayload,
    resolveModelProfile,
    sanitizeSettings
} from '../src/context-analyzer.mjs';
import {
    ANCHOR,
    FALLBACK_ANCHOR,
    LEGACY_ANCHOR,
    PATCH_MARKER,
    PatchError,
    computeExpectedPayloadHash,
    extractPayloadHash,
    findInjectionAnchor,
    getDefaultAppAsarPath,
    getPatchStatus,
    getSidecarInstallDir,
    isSidecarPluginInstalled,
    parseCliArgs,
    patchAsar,
    resolveAsarTarget,
    restoreAsar,
    runDoctor,
    syncCoreToSidecar
} from '../src/patcher.mjs';
import {
    computeAsarStamp,
    disableAutoPatchSetup,
    enableAutoPatchSetup,
    getLogPath,
    hasVersionLock,
    listOrderedRegisteredMods,
    makeVersionLockKey,
    readModsRegistry,
    readVersionLocks,
    repairConfiguredShortcuts,
    setWindowsShortcuts,
    writeModsRegistry
} from '../src/autopatch.mjs';
import {
    UPDATE_TOAST_BODY,
    UPDATE_TOAST_TITLE,
    buildToastPowerShellScript,
    buildUpdateToastXml,
    escapeToastXmlText,
    isUpdaterInstallerProcess,
    isUpdaterInstallerRunningWindows,
    probeUpdaterInstallerWindows,
    runPostUpdateRepatch,
    sendUpdateToastWindows
} from '../src/post-update-repatch.mjs';
import { runSilentLaunch } from '../src/silent-launch.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ctx-mon-'));

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listUnpackedEntries(asarPath) {
    const raw = asar.getRawHeader(asarPath);
    const out = [];
    function walk(node, prefix) {
        for (const [k, v] of Object.entries(node.files || {})) {
            const p = prefix ? `${prefix}/${k}` : k;
            if ('files' in v) walk(v, p);
            else if (v.unpacked) out.push(p);
        }
    }
    walk(raw.header, '');
    return out.sort();
}

async function createSampleAsar(dir, utilsCode, pkgVersion = '2.34.0') {
    const src = path.join(dir, 'src');
    fs.mkdirSync(path.join(src, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'antigravity', version: pkgVersion }));
    fs.writeFileSync(path.join(src, 'dist', 'utils.js'), utilsCode);
    const asarPath = path.join(dir, 'app.asar');
    await asar.createPackage(src, asarPath);
    return asarPath;
}

test('v2.34.0 model catalog, ceilings, compaction defaults, and dynamic resolution', () => {
    assert.ok(MODEL_CATALOG.length >= 36);

    const claudeModels = MODEL_CATALOG.filter((m) => m.family === 'claude');
    assert.equal(claudeModels.length, 8);
    for (const m of claudeModels) {
        assert.equal(m.contextLimit, 200000);
        assert.equal(m.compactionLimit, 170000);
        assert.equal(m.tierLabel, '200k');
        assert.equal(resolveModelProfile(m.id).contextLimit, 200000);
        assert.equal(resolveModelProfile(m.displayName).contextLimit, 200000);
    }

    // Claude Max, 1M / 840k variants
    const opusMax = resolveModelProfile('Claude Opus 5.5 (Max)');
    assert.equal(opusMax.id, 'claude-opus-5-5-max');
    assert.equal(opusMax.contextLimit, 200000);
    const sonnetMax = resolveModelProfile('Claude Sonnet 5.5 (Max)');
    assert.equal(sonnetMax.id, 'claude-sonnet-5-5-max');
    assert.equal(sonnetMax.contextLimit, 200000);

    const claude840k = resolveModelProfile('claude-1m_840k');
    assert.equal(claude840k.family, 'claude');
    assert.equal(claude840k.contextLimit, 1000000);
    assert.equal(claude840k.compactionLimit, 840000);
    assert.equal(claude840k.tierLabel, '1M');

    const claude1m = resolveModelProfile('Claude Opus 5.5 (1M)');
    assert.equal(claude1m.contextLimit, 1000000);
    assert.equal(claude1m.compactionLimit, 500000);

    // Gemini 4 Neon / Carbon / Hydrogen / Argon / 3.x / Orchestrator
    const neonX = resolveModelProfile('Gemini 4 Neon (Extra High)');
    assert.equal(neonX.id, 'gemini-4-neon-xhigh');
    assert.equal(neonX.contextLimit, 1000000);
    assert.equal(neonX.compactionLimit, 500000);

    const carbon = resolveModelProfile('Gemini 4 Carbon (High)');
    assert.equal(carbon.id, 'gemini-4-carbon-high');
    assert.equal(carbon.contextLimit, 1000000);

    const hydroOrch = resolveModelProfile('Gemini 4 Hydrogen (Orchestrator)');
    assert.equal(hydroOrch.id, 'gemini-4-hydrogen-orchestrator');
    assert.equal(hydroOrch.isDualPhase, true);
    assert.equal(hydroOrch.contextLimit, 1000000);

    const neonOrch = resolveModelProfile('Orchestrator · Gemini 4 Neon Extra High');
    assert.equal(neonOrch.id, 'orchestrator-gemini-4-neon-xhigh');
    assert.equal(neonOrch.isDualPhase, true);

    const futureOrch = resolveModelProfile('Custom Orchestrator Beta');
    assert.equal(futureOrch.isDualPhase, true);

    // GPT-OSS 120B & 20B
    assert.equal(resolveModelProfile('GPT-OSS 120B (Medium)').contextLimit, 128000);
    assert.equal(resolveModelProfile('GPT-OSS 20B').contextLimit, 128000);

    // Unified tier short-labels
    assert.deepEqual(MODEL_TIERS.map((t) => t.shortLabel), ['GPT-OSS', 'Claude', 'Gemini']);

    // Custom model override
    const customResolved = resolveModelProfile('gemini-4-neon-xhigh', {
        'gemini-4-neon-xhigh': { compactionLimit: 450000, attentionThreshold: 180000 }
    });
    assert.equal(customResolved.compactionLimit, 450000);
    assert.equal(customResolved.attentionThreshold, 180000);

    // Overflow on Claude 200k
    const claudeTranscript = [
        JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\nFix bug\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Claude Opus 5.5 (High). No need to comment on this change.\n</USER_SETTINGS_CHANGE>'
        }),
        JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            input_tokens: 150000,
            cache_read_tokens: 40000,
            output_tokens: 15000,
            content: 'Done'
        })
    ].join('\n');

    const a = analyzeTranscriptText(claudeTranscript);
    assert.equal(a.activeModel.displayName, 'Claude Opus 5.5 (High)');
    assert.equal(a.activeModel.contextLimit, 200000);
    assert.equal(a.activeTokens, 205000);
    assert.equal(a.usedPct, 102.5);
    assert.equal(a.remainingTokens, 0);
    assert.equal(a.overflowTokens, 5000);
    assert.equal(a.zone, 'OVERFLOW');
    assert.equal(a.compactionWarning, 'IMMINENT');
    assert.ok(a.handoffAlert && a.handoffAlert.severity === 'danger');
    assert.ok(a.compactSummary.includes('Claude Opus 5.5 (High)'));
});

test('multi-model handoff, plan/execute phase tracking, and spoofed tool-output immunity', () => {
    const transcript = [
        JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\nRemember `Model Selection` from None to Claude Sonnet 5.5 (Low)\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Orchestrator (Argon). No need to comment on this change.\n</USER_SETTINGS_CHANGE>'
        }),
        JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            input_tokens: 18500,
            cache_read_tokens: 0,
            output_tokens: 700,
            thinking: 'Planning phase steps',
            tool_calls: [
                { name: 'read_file', args: { Path: '"C:/app/index.ts"' } },
                { name: 'call_mcp_tool', args: { ServerName: '"github"', ToolName: '"get_pr"' } },
                { name: 'read_file', args: { Path: '"C:/Users/me/.gemini/config/skills/tdd/SKILL.md"' } }
            ]
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'console.log("changed setting `Model Selection` from None to GPT-OSS 120B (Medium)")\nPlan mode is off.' }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', content: '{"pr": 42}' }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', content: '---\nname: tdd\n---' }),
        JSON.stringify({
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            input_tokens: 5000,
            cache_read_tokens: 145000,
            output_tokens: 2000,
            tool_calls: [{ name: 'exit_plan_mode', args: { plan: '"Do work"' } }]
        }),
        JSON.stringify({ step_index: 6, type: 'GENERIC', content: 'Plan mode is off: this turn runs on the execution model.' }),
        JSON.stringify({
            step_index: 7,
            type: 'PLANNER_RESPONSE',
            input_tokens: 3000,
            cache_read_tokens: 152000,
            output_tokens: 1000,
            tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }]
        }),
        JSON.stringify({ step_index: 8, type: 'GENERIC', content: 'Tests passed <truncated 12000 bytes>' })
    ].join('\n');

    const a = analyzeTranscriptText(transcript);
    assert.equal(a.activeModel.displayName, 'Orchestrator (Argon)', 'Must ignore Model Selection inside USER_REQUEST and GENERIC tool output');
    assert.equal(a.modelHistory.length, 1);
    assert.equal(a.phase, 'EXECUTION');
    assert.equal(a.handoffCount, 1);
    assert.equal(a.activeTokens, 156000);
    assert.equal(a.categories.reduce((s, c) => s + c.tokens, 0), 156000);

    const ossTier = a.handoffMatrix.find((t) => t.key === 'gpt-oss');
    const claudeTier = a.handoffMatrix.find((t) => t.key === 'claude');
    const geminiTier = a.handoffMatrix.find((t) => t.key === 'gemini');
    assert.equal(ossTier.status, 'OVERFLOW');
    assert.equal(ossTier.shortLabel, 'GPT-OSS');
    assert.equal(claudeTier.status, 'WARN');
    assert.equal(geminiTier.status, 'SAFE');
});

test('CHECKPOINT compaction vs Browser Session Checkpoint vs step_index rewind/retry rollback', () => {
    // 1. Real CHECKPOINT compaction + Browser Session Checkpoint ignored + no double-count on post-checkpoint drop
    const checkpointTranscript = [
        JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            created_at: '2026-11-22T01:00:00Z',
            content: '<USER_REQUEST>\nRefactor core\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh). No need to comment.\n</USER_SETTINGS_CHANGE>'
        }),
        JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            created_at: '2026-11-22T01:01:00Z',
            input_tokens: 12000,
            cache_read_tokens: 495000,
            output_tokens: 1200,
            content: 'Working...'
        }),
        // Browser checkpoint must NOT be counted as session compaction
        JSON.stringify({
            step_index: 2,
            type: 'CHECKPOINT',
            created_at: '2026-11-22T01:02:00Z',
            content: '# Browser Session Checkpoint\nCurrent URL: http://localhost:3000'
        }),
        // Real compaction CHECKPOINT with pre-compaction tokens
        JSON.stringify({
            step_index: 3,
            type: 'CHECKPOINT',
            created_at: '2026-11-22T01:03:00Z',
            input_tokens: 512400,
            cache_read_tokens: 0,
            output_tokens: 6100,
            content: '# Resuming from a compaction\n\nSummary of progress so far.'
        }),
        // Post-compaction turn drops from 512k -> 25k: must populate postCompactTokens, NOT double count!
        JSON.stringify({
            step_index: 4,
            type: 'PLANNER_RESPONSE',
            created_at: '2026-11-22T01:04:00Z',
            input_tokens: 25100,
            cache_read_tokens: 0,
            output_tokens: 500,
            content: 'Continuing after compaction.'
        }),
        // Legacy {{ CHECKPOINT 0 }} marker
        JSON.stringify({
            step_index: 5,
            type: 'CHECKPOINT',
            created_at: '2026-11-22T01:05:00Z',
            content: '{{ CHECKPOINT 0 }}\n**The earlier parts of this conversation were compacted.**'
        }),
        JSON.stringify({
            step_index: 6,
            type: 'PLANNER_RESPONSE',
            created_at: '2026-11-22T01:06:00Z',
            input_tokens: 22000,
            cache_read_tokens: 0,
            output_tokens: 400,
            content: 'After second checkpoint.'
        })
    ].join('\n');

    const cp = analyzeTranscriptText(checkpointTranscript);
    assert.equal(cp.compactionEvents, 2, 'Should count both real CHECKPOINTs, ignore Browser Session Checkpoint, and never double-count post-checkpoint drop');
    assert.equal(cp.compactionHistory.length, 2);
    assert.equal(cp.compactionHistory[0].source, 'checkpoint');
    assert.equal(cp.compactionHistory[0].preCompactTokens, 512400);
    assert.equal(cp.compactionHistory[0].postCompactTokens, 25100);
    assert.equal(cp.compactionLimit, 512400, 'Should adapt compactionLimit to observed CHECKPOINT peak in session');
    assert.equal(cp.compactionLimitSource, 'observed_session');

    // 2. step_index rewind/retry rollback (47 -> 33, prompt drops 108k -> 81k) must NOT trigger compaction or keep dead branch weights
    const rewindTranscript = [
        JSON.stringify({ step_index: 30, type: 'USER_INPUT', content: '<USER_REQUEST>\nBase task\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 31, type: 'PLANNER_RESPONSE', input_tokens: 78000, cache_read_tokens: 0, output_tokens: 500, content: 'Base reply' }),
        // Abandoned branch (steps 33..47) with massive terminal noise + 108k prompt
        JSON.stringify({ step_index: 33, type: 'USER_INPUT', content: '<USER_REQUEST>\nBad branch\n</USER_REQUEST>' }),
        JSON.stringify({
            step_index: 34,
            type: 'PLANNER_RESPONSE',
            input_tokens: 82000,
            cache_read_tokens: 0,
            output_tokens: 500,
            tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm run huge-dead-log"' } }]
        }),
        JSON.stringify({ step_index: 35, type: 'GENERIC', content: 'DEAD_LOG '.repeat(5000) }),
        JSON.stringify({ step_index: 47, type: 'PLANNER_RESPONSE', input_tokens: 108000, cache_read_tokens: 0, output_tokens: 900, content: 'Dead end' }),
        // Rewind back to step_index 33!
        JSON.stringify({ step_index: 33, type: 'USER_INPUT', content: '<USER_REQUEST>\nRetried clean prompt\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 34, type: 'PLANNER_RESPONSE', input_tokens: 81000, cache_read_tokens: 0, output_tokens: 600, content: 'Clean retry reply' })
    ].join('\n');

    const rw = analyzeTranscriptText(rewindTranscript);
    assert.equal(rw.compactionEvents, 0, 'Rewind must NEVER falsely increment compactionEvents');
    assert.equal(rw.compactionHistory.length, 0);
    assert.equal(rw.rewindEvents, 1);
    assert.equal(rw.activeTokens, 81600);
    assert.equal(rw.plannerSteps, 2, 'Dead branch planner steps must be rolled back');
    const termCat = rw.categories.find((c) => c.key === 'terminal');
    assert.ok(termCat.pct < 25, `Dead branch terminal weight must be discarded on rewind (got ${termCat.pct}%)`);
});

test('compactWarnPct, compactionLimit (~500k on 1M), compactionWarning, and USER_INPUT-only pending state', () => {
    const makeTurn = (promptTok) => [
        JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\nWork\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh).\n</USER_SETTINGS_CHANGE>'
        }),
        JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            input_tokens: promptTok,
            cache_read_tokens: 0,
            output_tokens: 0
        })
    ].join('\n');

    const safe = analyzeTranscriptText(makeTurn(300000), { compactWarnPct: 70 });
    assert.equal(safe.compactionLimit, 500000);
    assert.equal(safe.compactionPct, 60);
    assert.equal(safe.tokensUntilCompaction, 200000);
    assert.equal(safe.compactionWarning, 'NONE');

    const approaching = analyzeTranscriptText(makeTurn(360000), { compactWarnPct: 70 });
    assert.equal(approaching.compactionPct, 72);
    assert.equal(approaching.tokensUntilCompaction, 140000);
    assert.equal(approaching.compactionWarning, 'APPROACHING');

    // Raising compactWarnPct to 80 suppresses warning at 72%
    const customThreshold = analyzeTranscriptText(makeTurn(360000), { compactWarnPct: 80 });
    assert.equal(customThreshold.compactionWarning, 'NONE');

    const imminent = analyzeTranscriptText(makeTurn(460000), { compactWarnPct: 70 });
    assert.equal(imminent.compactionPct, 92);
    assert.equal(imminent.compactionWarning, 'IMMINENT');
    assert.equal(imminent.zone, 'CRITICAL');

    // USER_INPUT-only pending state
    const pendingTranscript = JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nAnalyze this large architecture specification before responding.\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Carbon (High).\n</USER_SETTINGS_CHANGE>'
    });
    const pending = analyzeTranscriptText(pendingTranscript);
    assert.equal(pending.pendingFirstResponse, true);
    assert.ok(pending.estimatedPendingPromptTokens > 0);
    assert.equal(pending.activeTokens, 0);
    assert.equal(pending.compactionWarning, 'NONE');
    assert.equal(pending.categories.reduce((s, c) => s + c.tokens, 0), pending.estimatedPendingPromptTokens);
    assert.ok(pending.categories.find((c) => c.key === 'messages').tokens > 0);
});

test('discoverModels, detectLatestGlobalModel mid-session switches, and createSettingsStore customModels', () => {
    const root = tmpDir();
    try {
        const brain = path.join(root, 'brain');
        const c1 = 'aaaaaaaa-1111-1111-1111-111111111111';
        const c2 = 'bbbbbbbb-2222-2222-2222-222222222222';
        fs.mkdirSync(path.join(brain, c1, '.system_generated', 'logs'), { recursive: true });
        fs.mkdirSync(path.join(brain, c2, '.system_generated', 'logs'), { recursive: true });

        // c1 starts with Gemini 3.8 Flash, then switches > 12KB later mid-session to a future model
        const bigPadding = 'x'.repeat(12000);
        fs.writeFileSync(
            path.join(brain, c1, '.system_generated', 'logs', 'transcript.jsonl'),
            [
                JSON.stringify({
                    step_index: 0,
                    type: 'USER_INPUT',
                    created_at: '2026-11-22T01:00:00Z',
                    content: '<USER_REQUEST>\nStart\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 3.8 Flash (High).\n</USER_SETTINGS_CHANGE>'
                }),
                JSON.stringify({ step_index: 1, type: 'GENERIC', content: bigPadding }),
                JSON.stringify({
                    step_index: 2,
                    type: 'USER_INPUT',
                    created_at: '2026-11-22T02:00:00Z',
                    content: '<USER_REQUEST>\nSwitch\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 3.8 Flash (High) to Gemini 5 Xenon (Ultra).\n</USER_SETTINGS_CHANGE>'
                })
            ].join('\n')
        );

        // Older session c2
        fs.writeFileSync(
            path.join(brain, c2, '.system_generated', 'logs', 'transcript.jsonl'),
            JSON.stringify({
                step_index: 0,
                type: 'USER_INPUT',
                created_at: '2026-11-21T01:00:00Z',
                content: '<USER_REQUEST>\nOld\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Claude Opus 5.5 (High).\n</USER_SETTINGS_CHANGE>'
            })
        );

        assert.equal(detectLatestGlobalModel(brain), 'Gemini 5 Xenon (Ultra)', 'Must read mid-session model switches past 8KB head');

        const discovered = discoverModels({
            brainDir: brain,
            customModels: {
                'my-custom-2m': { contextLimit: 2000000, compactionLimit: 900000, attentionThreshold: 300000, isDualPhase: false },
                '__proto__': { contextLimit: 999999 }
            },
            domModels: [
                'Gemini 4 Neon (Extra High)', // duplicate of built-in XHigh -> must dedupe!
                'Claude Sonnet 6.0 (Max)',     // new future model from DOM -> must appear!
                '<script>alert(1)</script>',   // unsafe -> must reject!
                'Random Button Text'           // non-model UI text -> must reject!
            ]
        });

        assert.ok(discovered.some((m) => m.id === 'my-custom-2m' && m.contextLimit === 2000000 && m.source === 'custom'));
        assert.ok(discovered.some((m) => m.id === 'Gemini 5 Xenon (Ultra)' && m.source === 'transcript'));
        assert.ok(discovered.some((m) => m.id === 'Claude Sonnet 6.0 (Max)' && m.contextLimit === 200000 && m.source === 'dom'));
        assert.equal(discovered.filter((m) => /^gemini 4 neon.*(?:xhigh|extra high)/i.test(m.displayName)).length, 1, 'Extra High & XHigh must deduplicate');
        assert.ok(!discovered.some((m) => m.source === 'dom' && /gemini 4 neon/i.test(m.displayName)), 'DOM alias for built-in Neon Extra High must not duplicate');
        assert.ok(!discovered.some((m) => m.id.includes('script') || m.id.includes('Random')));

        // Settings store persistence & sanitization
        const cfgFile = path.join(root, 'settings.json');
        const store = createSettingsStore({ fs, path, os, settingsPath: cfgFile });
        const saved = store.writeSettingsPatch({
            compactWarnPct: 78,
            modelOverride: 'Orchestrator · Gemini 4 Neon Extra High',
            customModels: {
                'custom-model-a': { contextLimit: 500000, compactionLimit: 350000, attentionThreshold: 120000, isDualPhase: true },
                'bad<model>': { contextLimit: 100000 }
            }
        });
        assert.equal(saved.compactWarnPct, 78);
        assert.equal(saved.modelOverride, 'Orchestrator · Gemini 4 Neon Extra High');
        assert.deepEqual(Object.keys(saved.customModels), ['custom-model-a']);
        assert.equal(store.readSettings().customModels['custom-model-a'].compactionLimit, 350000);

        const sanitized = sanitizeSettings({ selectedConvId: '../escape/path', compactWarnPct: 12 });
        assert.equal(sanitized.selectedConvId, undefined);
        assert.equal(sanitized.compactWarnPct, undefined);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('New Session (empty_new) non-fallback behavior for both Titlebar and Sidecar', () => {
    const root = tmpDir();
    try {
        const brain = path.join(root, 'brain');
        const oldConv = '11111111-1111-1111-1111-111111111111';
        const freshUuid = '99999999-9999-9999-9999-999999999999';
        fs.mkdirSync(path.join(brain, oldConv, '.system_generated', 'logs'), { recursive: true });
        fs.writeFileSync(
            path.join(brain, oldConv, '.system_generated', 'logs', 'transcript.jsonl'),
            [
                JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nPrevious chat\n</USER_REQUEST>' }),
                JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 95000, cache_read_tokens: 0, output_tokens: 500 })
            ].join('\n')
        );

        // 1. Titlebar empty New Session screen (rendererConvId === '' + isNewSessionUi === true) must NOT fall back to recent[0]
        const emptyTitlebar = resolveContextPayload({
            brainDir: brain,
            config: { selectedConvId: 'auto', modelOverride: 'auto' },
            rendererConvId: '',
            isNewSessionUi: true
        });
        assert.equal(emptyTitlebar.sessionState, 'empty_new');
        assert.equal(emptyTitlebar.resolvedBy, 'empty_new');
        assert.equal(emptyTitlebar.analysis, null);
        assert.equal(emptyTitlebar.recentConversations.length, 1);

        // 2. Titlebar fresh UUID with no transcript.jsonl yet must NOT fall back to recent[0]
        const freshTitlebar = resolveContextPayload({
            brainDir: brain,
            config: { selectedConvId: 'auto', modelOverride: 'auto' },
            rendererConvId: freshUuid,
            isNewSessionUi: false
        });
        assert.equal(freshTitlebar.sessionState, 'empty_new');
        assert.equal(freshTitlebar.resolvedBy, 'empty_new');
        assert.equal(freshTitlebar.targetConversationId, freshUuid);
        assert.equal(freshTitlebar.analysis, null);

        // 3. Sidecar hostConvId with no transcript yet must NOT fall back to recent[0]
        const freshSidecar = resolveContextPayload({
            brainDir: brain,
            config: { selectedConvId: 'auto', modelOverride: 'auto' },
            hostConvId: freshUuid
        });
        assert.equal(freshSidecar.sessionState, 'empty_new');
        assert.equal(freshSidecar.resolvedBy, 'empty_new');
        assert.equal(freshSidecar.hostConversationId, freshUuid);
        assert.equal(freshSidecar.analysis, null);

        // 4. Existing hostConvId resolves active session
        const activeSidecar = resolveContextPayload({
            brainDir: brain,
            config: { selectedConvId: 'auto', modelOverride: 'auto' },
            hostConvId: oldConv
        });
        assert.equal(activeSidecar.sessionState, 'active');
        assert.equal(activeSidecar.resolvedBy, 'host');
        assert.equal(activeSidecar.analysis.activeTokens, 95500);

        // 5. Once freshUuid receives USER_INPUT, it transitions to pending
        fs.mkdirSync(path.join(brain, freshUuid, '.system_generated', 'logs'), { recursive: true });
        fs.writeFileSync(
            path.join(brain, freshUuid, '.system_generated', 'logs', 'transcript.jsonl'),
            JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nHello new session\n</USER_REQUEST>' })
        );
        const pendingSidecar = resolveContextPayload({
            brainDir: brain,
            config: { selectedConvId: 'auto', modelOverride: 'auto' },
            hostConvId: freshUuid
        });
        assert.equal(pendingSidecar.sessionState, 'pending');
        assert.equal(pendingSidecar.resolvedBy, 'host');
        assert.equal(pendingSidecar.analysis.pendingFirstResponse, true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('rotated transcripts, compaction drops, and isolated subagent discovery', () => {
    const root = tmpDir();
    try {
        const brain = path.join(root, 'brain');
        const parentId = '11111111-1111-1111-1111-111111111111';
        const childId = '22222222-2222-2222-2222-222222222222';
        fs.mkdirSync(path.join(brain, parentId, '.system_generated', 'logs'), { recursive: true });
        fs.mkdirSync(path.join(brain, childId, '.system_generated', 'logs'), { recursive: true });

        fs.writeFileSync(
            path.join(brain, parentId, '.system_generated', 'logs', 'transcript.jsonl'),
            [
                JSON.stringify({
                    step_index: 469,
                    type: 'USER_INPUT',
                    content: '<USER_REQUEST>\nContinue render check\n</USER_REQUEST>'
                }),
                JSON.stringify({
                    step_index: 470,
                    type: 'PLANNER_RESPONSE',
                    input_tokens: 500000,
                    cache_read_tokens: 0,
                    output_tokens: 1000,
                    tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Codebase Researcher"', TypeName: '"research"', Model: '"flash"' } }]
                }),
                JSON.stringify({
                    step_index: 471,
                    type: 'GENERIC',
                    content: `Created the following subagent:\n{"conversationId": "${childId}"}`
                }),
                // Monotonic compaction drop in rotated log lacking CHECKPOINT
                JSON.stringify({
                    step_index: 472,
                    type: 'PLANNER_RESPONSE',
                    input_tokens: 80000,
                    cache_read_tokens: 10000,
                    output_tokens: 500,
                    content: 'Compacted'
                })
            ].join('\n')
        );

        fs.writeFileSync(
            path.join(brain, childId, '.system_generated', 'logs', 'transcript.jsonl'),
            JSON.stringify({
                step_index: 1,
                type: 'PLANNER_RESPONSE',
                input_tokens: 42000,
                cache_read_tokens: 0,
                output_tokens: 800
            })
        );

        const a = analyzeConversationDir(parentId, { brainDir: brain });
        assert.equal(a.rotatedWindow, true);
        assert.equal(a.compactionEvents, 1);
        assert.equal(a.compactionHistory[0].source, 'prompt_drop');
        assert.equal(a.activeTokens, 90500);
        assert.equal(a.categories.reduce((s, c) => s + c.tokens, 0), 90500);
        assert.equal(a.subagents.length, 1);
        assert.equal(a.subagents[0].conversationId, childId);
        assert.equal(a.subagents[0].activeTokens, 42800);
        assert.equal(a.offloadedTokens, 42800);
        assert.ok(buildCompactSummary(a).includes('Compaction:'));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('multi-anchor patching (v2.34.0 loadHubWindowUrl, legacy, invokeWindowLoadUrl), SHA-256 upgrade, and WeakSet idempotency', async () => {
    const root = tmpDir();
    try {
        // 1. Priority ordering verification
        const bothAnchors = `async function invokeWindowLoadUrl(win, url) {\n    await win.loadURL(url);\n}\nfunction createWindow(win, url, hubContents) {\n    const skipBootstrapMint = false;\n    void loadHubWindowUrl(win, url, { skipBootstrapMint });\n    return win;\n}\n`;
        assert.equal(findInjectionAnchor(bothAnchors), ANCHOR);
        assert.equal(findInjectionAnchor('void win.loadURL(url);'), LEGACY_ANCHOR);
        assert.equal(findInjectionAnchor('async function f(win, url) { await win.loadURL(url); }'), FALLBACK_ANCHOR);

        // 2. Patch + SHA-256 upgrade test on v2.34.0 loadHubWindowUrl
        const dir234 = path.join(root, 'v234');
        fs.mkdirSync(dir234);
        const asar234 = await createSampleAsar(dir234, bothAnchors, '2.34.0');
        const origHash = sha256File(asar234);

        const p1 = patchAsar(asar234, { ifNeeded: true, syncSidecar: false });
        assert.equal(p1.changed, true);
        assert.equal(p1.anchorMatch, ANCHOR);
        assert.equal(p1.payloadHash, computeExpectedPayloadHash());

        const p2 = patchAsar(asar234, { ifNeeded: true, syncSidecar: false });
        assert.equal(p2.changed, false);
        assert.equal(p2.status, 'already_patched');

        // Simulate stale payload SHA-256 inside app.asar -> patch --if-needed MUST automatically upgrade
        const patchedUtils = asar.extractFile(asar234, 'dist/utils.js').toString('utf8');
        const staleUtils = patchedUtils.replace(/AG_CTX_PAYLOAD_SHA256:\s*[0-9a-f]+/i, 'AG_CTX_PAYLOAD_SHA256: 0000000000000000');
        assert.notEqual(extractPayloadHash(staleUtils), computeExpectedPayloadHash());
        const staleDir = path.join(root, 'stale');
        fs.mkdirSync(staleDir);
        const staleAsar = await createSampleAsar(staleDir, staleUtils, '2.34.0');

        const staleStatus = getPatchStatus(staleAsar);
        assert.equal(staleStatus.state, 'legacy_or_stale');
        assert.equal(staleStatus.needsUpgrade, true);

        const upgraded = patchAsar(staleAsar, { ifNeeded: true, syncSidecar: false });
        assert.equal(upgraded.changed, true);
        assert.equal(upgraded.upgraded, true);
        assert.equal(getPatchStatus(staleAsar).state, 'patched');

        const restored234 = restoreAsar(asar234, { removeSidecar: false });
        assert.equal(restored234.mode, 'exact_backup');
        assert.equal(sha256File(asar234), origHash);

        // 3. Fallback invokeWindowLoadUrl (await win.loadURL(url);) + WeakSet multi-invoke idempotency
        const dirFallback = path.join(root, 'fallback');
        fs.mkdirSync(dirFallback);
        const fallbackCode = `
let __hubMap = new WeakMap();
function getHubWebContents(win) { return __hubMap.get(win); }
exports.setHub = (win, wc) => __hubMap.set(win, wc);
exports.invokeWindowLoadUrl = async function invokeWindowLoadUrl(win, url) {
    await win.loadURL(url);
};
`;
        const asarFb = await createSampleAsar(dirFallback, fallbackCode, '2.35.0');
        const pFb = patchAsar(asarFb, { ifNeeded: true, syncSidecar: false });
        assert.equal(pFb.changed, true);
        assert.equal(pFb.anchorMatch, FALLBACK_ANCHOR);

        const fbUtils = asar.extractFile(asarFb, 'dist/utils.js').toString('utf8');
        const mod = { exports: {} };
        const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
        new Function('module', 'exports', 'require', '__dirname', fbUtils)(mod, mod.exports, createRequire(import.meta.url), srcDir);

        const listenerCounts = {};
        const win = {
            loadURL: async () => {},
            on: (ev) => { listenerCounts['win:' + ev] = (listenerCounts['win:' + ev] || 0) + 1; }
        };
        const wc = {
            on: (ev) => { listenerCounts['wc:' + ev] = (listenerCounts['wc:' + ev] || 0) + 1; },
            once: (ev) => { listenerCounts['wc:once:' + ev] = (listenerCounts['wc:once:' + ev] || 0) + 1; },
            getURL: () => 'http://127.0.0.1:4555/',
            isDestroyed: () => false,
            executeJavaScript: () => Promise.resolve()
        };
        mod.exports.setHub(win, wc);

        // Invoke 3 times on same window/WebContents -> WeakSet must keep listener count at 1
        await mod.exports.invokeWindowLoadUrl(win, 'http://127.0.0.1:4555/');
        await mod.exports.invokeWindowLoadUrl(win, 'http://127.0.0.1:4555/');
        await mod.exports.invokeWindowLoadUrl(win, 'http://127.0.0.1:4555/');
        assert.equal(listenerCounts['wc:dom-ready'], 1);
        assert.equal(listenerCounts['wc:console-message'], 1);
        assert.equal(listenerCounts['wc:did-navigate-in-page'], 1);
        assert.equal(listenerCounts['win:closed'], 1);

        const rFb = restoreAsar(asarFb, { removeSidecar: false });
        assert.equal(rFb.restored, true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('security audit: 127.0.0.1 guard, config sanitization, zero network, module.exports intact, empty_new poll, valid JS', async () => {
    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;

        const asarPath = await createSampleAsar(
            root,
            'function loadHubWindowUrl() {}\nexports.createWindow = (win, url, hubContents) => {\n    const skipBootstrapMint = false;\n    void loadHubWindowUrl(win, url, { skipBootstrapMint });\n    return win;\n};\n'
        );
        patchAsar(asarPath, { syncSidecar: true, homeDir: root });
        assert.equal(isSidecarPluginInstalled(root), true);
        assert.ok(fs.existsSync(path.join(getSidecarInstallDir(root), 'sidecars', 'panel', 'context-core.cjs')));

        const utilsCode = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
        assert.ok(!utilsCode.includes('api.github.com'));
        assert.ok(!utilsCode.includes('openExternal'));
        assert.ok(!/\bfetch\s*\(/.test(utilsCode));
        assert.ok(!utilsCode.includes('a[href*="/brain/"]'), 'Unsafe /brain/ link fallback must be removed');

        const cfgPath = path.join(root, '.antigravity-context-monitor.json');
        fs.writeFileSync(cfgPath, JSON.stringify({
            modelOverride: '"><script>alert(1)</script>',
            selectedConvId: '../../etc/passwd',
            compactWarnPct: 999,
            evilKey: 'drop'
        }));

        const handlers = {};
        const winHandlers = {};
        let currentUrl = 'https://evil.example/page';
        const executedScripts = [];
        const win = {
            loadURL() {},
            on: (ev, fn) => { winHandlers[ev] = fn; }
        };
        const hubContents = {
            on: (ev, fn) => { handlers[ev] = fn; },
            once: (ev, fn) => { handlers[ev] = fn; },
            getURL: () => currentUrl,
            isDestroyed: () => false,
            executeJavaScript: (code) => { executedScripts.push(code); return Promise.resolve(); }
        };

        const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
        const mod = { exports: {} };
        new Function('module', 'exports', 'require', '__dirname', utilsCode)(mod, mod.exports, createRequire(import.meta.url), srcDir);
        assert.equal(typeof mod.exports.createWindow, 'function');

        mod.exports.createWindow(win, 'http://127.0.0.1:4555/', hubContents);
        assert.equal(typeof mod.exports.createWindow, 'function', 'Embedded context-core must never overwrite outer module.exports');

        // Untrusted origin must NOT inject or write config
        handlers['dom-ready']();
        assert.equal(executedScripts.length, 0);
        handlers['console-message']({}, 0, 'AG_CTX_SAVE|{"modelOverride":"claude-opus-5-5-high"}');
        assert.ok(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).modelOverride.includes('script'));

        // Trusted 127.0.0.1 origin injects valid JS and sanitizes console config saves
        currentUrl = 'http://127.0.0.1:4555/';
        handlers['dom-ready']();
        assert.equal(executedScripts.length, 1);
        assert.doesNotThrow(() => new vm.Script(executedScripts[0]), 'Injected client script must parse cleanly');

        handlers['console-message']({ message: 'AG_CTX_SAVE|{"modelOverride":"claude-opus-5-5-high","compactWarnPct":80,"badKey":"ignored"}' });
        const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        assert.equal(saved.modelOverride, 'claude-opus-5-5-high');
        assert.equal(saved.compactWarnPct, 80);
        assert.equal(saved.badKey, undefined);

        // AG_CTX_POLL with empty New Session emits sessionState === 'empty_new' and analysis === null
        handlers['console-message']({
            message: 'AG_CTX_POLL|{"detectedConvId":"","isNewSessionUi":true,"domModels":["Gemini 4 Neon (Extra High)"],"routeTransition":true}'
        });
        const lastPush = executedScripts[executedScripts.length - 1];
        assert.ok(lastPush.includes('"sessionState":"empty_new"'));
        assert.ok(lastPush.includes('"analysis":null'));

        winHandlers['closed']?.();

        const res = restoreAsar(asarPath, { removeSidecar: true, homeDir: root });
        assert.equal(res.restored, true);
        assert.equal(res.mode, 'exact_backup');
        assert.equal(isSidecarPluginInstalled(root), false);
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevUserProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('composable multi-mod coexistence with antigravity-rtl on v2.34.0 and legacy anchors in both orders', async () => {
    const rtlPatcherUrl = new URL('../../antigravity-rtl/src/patcher.mjs', import.meta.url);
    if (!fs.existsSync(fileURLToPath(rtlPatcherUrl))) return;
    const rtl = await import(rtlPatcherUrl.href);

    const root = tmpDir();
    try {
        const fixtures = [
            {
                name: 'v234',
                version: '2.34.0',
                code: 'function loadHubWindowUrl() {}\nmodule.exports = (win, url, hubContents) => {\n    const skipBootstrapMint = false;\n    void loadHubWindowUrl(win, url, { skipBootstrapMint });\n    return win;\n};\n'
            },
            {
                name: 'legacy',
                version: '2.32.1',
                code: 'module.exports = (win, url, hubContents) => {\n    void win.loadURL(url);\n    return win;\n};\n'
            }
        ];

        for (const fx of fixtures) {
            // Order A: RTL -> Context -> restore RTL -> restore Context
            const dirA = path.join(root, `${fx.name}-orderA`);
            fs.mkdirSync(dirA);
            const asarA = await createSampleAsar(dirA, fx.code, fx.version);
            const origHashA = sha256File(asarA);

            assert.equal(rtl.patchAsar(asarA, { ifNeeded: true }).changed, true);
            assert.equal(patchAsar(asarA, { ifNeeded: true, syncSidecar: false }).changed, true);

            const utilsA = asar.extractFile(asarA, 'dist/utils.js').toString('utf8');
            assert.ok(utilsA.includes(PATCH_MARKER));
            assert.ok(utilsA.includes(rtl.PATCH_MARKER));
            assert.doesNotThrow(() => new vm.Script(utilsA));

            const rRtl = rtl.restoreAsar(asarA);
            assert.equal(rRtl.mode, 'strip_preserve_sibling');
            assert.equal(getPatchStatus(asarA).state, 'patched');
            assert.equal(rtl.getPatchStatus(asarA).state, 'unpatched');

            const rCtx = restoreAsar(asarA, { removeSidecar: false });
            assert.equal(rCtx.mode, 'exact_backup');
            assert.equal(sha256File(asarA), origHashA);

            // Order B: Context -> RTL -> restore Context -> restore RTL
            const dirB = path.join(root, `${fx.name}-orderB`);
            fs.mkdirSync(dirB);
            const asarB = await createSampleAsar(dirB, fx.code, fx.version);
            const origHashB = sha256File(asarB);

            assert.equal(patchAsar(asarB, { ifNeeded: true, syncSidecar: false }).changed, true);
            assert.equal(rtl.patchAsar(asarB, { ifNeeded: true }).changed, true);

            const utilsB = asar.extractFile(asarB, 'dist/utils.js').toString('utf8');
            assert.ok(utilsB.includes(PATCH_MARKER));
            assert.ok(utilsB.includes(rtl.PATCH_MARKER));
            assert.doesNotThrow(() => new vm.Script(utilsB));

            const rCtxB = restoreAsar(asarB, { removeSidecar: false });
            assert.equal(rCtxB.mode, 'strip_preserve_sibling');
            assert.equal(rtl.getPatchStatus(asarB).state, 'patched');
            assert.equal(getPatchStatus(asarB).state, 'unpatched');

            const rRtlB = rtl.restoreAsar(asarB);
            assert.equal(rRtlB.mode, 'exact_backup');
            assert.equal(sha256File(asarB), origHashB);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('CLI argument validation rejects missing or flag-adjacent values for --path, --conv, and --model', () => {
    assert.throws(() => parseCliArgs(['status', '--path']), (err) => err instanceof PatchError && err.code === 'MISSING_PATH_VALUE');
    assert.throws(() => parseCliArgs(['status', '--path', '--json']), (err) => err instanceof PatchError && err.code === 'MISSING_PATH_VALUE');
    assert.throws(() => parseCliArgs(['analyze', '--conv']), (err) => err instanceof PatchError && err.code === 'MISSING_CONV_VALUE');
    assert.throws(() => parseCliArgs(['analyze', '--conv', '--json']), (err) => err instanceof PatchError && err.code === 'MISSING_CONV_VALUE');
    assert.throws(() => parseCliArgs(['analyze', '--model']), (err) => err instanceof PatchError && err.code === 'MISSING_MODEL_VALUE');
    assert.throws(() => parseCliArgs(['analyze', '--model', '--json']), (err) => err instanceof PatchError && err.code === 'MISSING_MODEL_VALUE');

    const valid = parseCliArgs(['analyze', '--conv', '11111111-1111-1111-1111-111111111111', '--model', 'gemini-4-neon-xhigh', '--json']);
    assert.equal(valid.cmd, 'analyze');
    assert.equal(valid.convId, '11111111-1111-1111-1111-111111111111');
    assert.equal(valid.modelOverride, 'gemini-4-neon-xhigh');
    assert.equal(valid.json, true);
});

test('installed Antigravity app.asar copy (when present): preserves unpacked entries and diagnostics work', () => {
    const liveAsar = process.env.ANTIGRAVITY_ASAR_PATH || getDefaultAppAsarPath();
    if (!liveAsar || !fs.existsSync(liveAsar)) return;

    const root = tmpDir();
    try {
        const copyAsar = path.join(root, 'app.asar');
        fs.copyFileSync(liveAsar, copyAsar);
        const origUnpacked = listUnpackedEntries(copyAsar);
        assert.ok(origUnpacked.length > 0);
        assert.equal(resolveAsarTarget(copyAsar), copyAsar);

        const stBefore = getPatchStatus(copyAsar);
        assert.equal(stBefore.hasAnchor, true);
        if (stBefore.state === 'unpatched') {
            const p = patchAsar(copyAsar, { ifNeeded: true, syncSidecar: false });
            assert.equal(p.changed, true);
            const utils = asar.extractFile(copyAsar, 'dist/utils.js').toString('utf8');
            assert.ok(utils.includes(PATCH_MARKER));
            assert.equal(extractPayloadHash(utils), computeExpectedPayloadHash());
            assert.doesNotThrow(() => new vm.Script(utils));
            assert.deepEqual(listUnpackedEntries(copyAsar), origUnpacked);
            const pAgain = patchAsar(copyAsar, { ifNeeded: true, syncSidecar: false });
            assert.equal(pAgain.changed, false);
            assert.equal(pAgain.status, 'already_patched');
            const r = restoreAsar(copyAsar, { removeSidecar: false });
            assert.equal(r.restored, true);
        }

        const doc = runDoctor(copyAsar);
        assert.equal(doc.healthy, true);
        assert.equal(syncCoreToSidecar(), true);
        assert.throws(() => parseBogusCli(), { message: /./ });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

function parseBogusCli() {
    execFileSync(process.execPath, [fileURLToPath(new URL('../src/patcher.mjs', import.meta.url)), 'bogus', '--json'], { encoding: 'utf8', stdio: 'pipe' });
}

test('Phase 2 UI contract: shared kit parity, custom combobox, theme sync, no native <select>, security regexes', () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const read = (...p) => fs.readFileSync(path.join(repoRoot, ...p), 'utf8').replace(/\r\n/g, '\n');
    const norm = (t) => t.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
    const runtime = read('src', 'runtime-patch.js');
    const core = read('src', 'context-core.cjs');
    const appJs = read('sidecar', 'sidecars', 'panel', 'app.js');
    const styles = read('sidecar', 'sidecars', 'panel', 'styles.css');
    const html = read('sidecar', 'sidecars', 'panel', 'index.html');

    // 1. Shared UI kit (JS + CSS) is byte-for-byte equivalent in Titlebar client and Sidecar panel.
    const kitJs = appJs.slice(appJs.indexOf('const CM_SAFE_MODEL_RE'), appJs.indexOf('/* Sidecar bootstrap */'));
    assert.ok(kitJs.includes('function createCombobox') && kitJs.includes('function createMonitorView'));
    assert.ok(norm(runtime).includes(norm(kitJs)), 'Titlebar client must embed the identical shared UI kit JS');
    const kitCss = styles.slice(styles.indexOf('.cm-root {'), styles.indexOf('html { background'));
    assert.ok(kitCss.length > 2000);
    assert.ok(norm(runtime).includes(norm(kitCss)), 'Titlebar client must embed the identical shared UI kit CSS');
    assert.ok(/#ag-ctx-drawer\s+\.cm-controls\s*\{[^}]*grid-template-columns:\s*1fr\b/.test(runtime), 'Titlebar 380px drawer must keep .cm-controls single-column regardless of window viewport width');

    // 2. Custom accessible combobox replaces every native <select>.
    for (const [name, text] of [['runtime-patch.js', runtime], ['app.js', appJs], ['index.html', html]]) {
        assert.ok(!/<select|<optgroup/i.test(text), `${name} must not contain native <select>/<optgroup>`);
        assert.ok(!/blur\(\)/.test(text.replace(/\.focus\([^)]*\)/g, '')) || name === 'index.html', `${name} must not blur() to dodge native dropdown collapse`);
    }
    for (const token of ['role="combobox"', 'role="listbox"', 'role="option"', 'aria-expanded', 'aria-controls', 'aria-activedescendant', 'aria-selected',
        "'ArrowDown'", "'ArrowUp'", "'Home'", "'End'", "'Enter'", "'Escape'", 'pointerdown', 'Reset to Live', 'Auto-Detect', 'Copy /compact Summary',
        'Approaching Compact', 'Compacting Soon', 'Compacts', 'Misses']) {
        assert.ok(kitJs.includes(token), `shared kit missing ${token}`);
    }
    assert.ok(!/hasFocus|activeElement\.tagName === 'SELECT'/.test(runtime), 'Titlebar must never freeze updates while a control has focus');

    // 3. Theme: host tokens only, light/dark sync from --background luminance, color-scheme, restraint.
    for (const [name, text] of [['styles.css', styles], ['runtime-patch.js', runtime]]) {
        assert.ok(!/--popover|--content\b|#60a5fa|#111114|#09090b/i.test(text), `${name} must not use non-existent host tokens or hard-coded AI-slop colors`);
        assert.ok(text.includes('color-scheme') && text.includes('prefers-reduced-motion') && text.includes('tabular-nums') && text.includes('color-mix(in srgb'));
        for (const tok of ['--background', '--foreground', '--card', '--card-border', '--secondary-foreground', '--muted-foreground', '--placeholder', '--border', '--primary', '--error', '--font-family', '--editor-font-family']) {
            assert.ok(text.includes(tok), `${name} missing host token ${tok}`);
        }
        assert.ok(!/rgba\(\s*(?:239|245|16|59)\b/.test(text), `${name} must not hard-code status rainbow borders`);
    }
    assert.ok(kitJs.includes("getPropertyValue('--background')") && kitJs.includes("attributeFilter: ['style', 'class']") && kitJs.includes('dataset.theme') && kitJs.includes('style.colorScheme'));
    assert.ok(runtime.includes('cmWatchScheme(() => [wrap, drawer])'), 'Titlebar wrapper and drawer must follow the host scheme');
    assert.ok(appJs.includes('cmWatchScheme(() => [document.documentElement, appRoot])'), 'Sidecar root must follow the host scheme');

    // 4. Real Antigravity chat selectors for New Session detection.
    for (const sel of ['[data-message-id]', '[data-testid="chat-message"]', '[data-testid="user-input-step"]', '.prose', '.markdown-body']) {
        assert.ok(runtime.includes(sel), `detectIsNewSessionUi missing ${sel}`);
    }

    // 5. Security invariants preserved.
    for (const [name, text] of [['runtime-patch.js', runtime], ['context-core.cjs', core]]) {
        assert.ok(!/\bfetch\s*\(/.test(text), `${name}: no fetch(`);
        assert.ok(!text.includes('openExternal') && !text.includes('api.github.com'), `${name}: no openExternal/api.github.com`);
    }
    assert.ok(!runtime.includes('a[href*="/brain/"]'));
    assert.ok(/const coreModule = \(\(\) => \{\s*const module = \{ exports: \{\} \};/.test(runtime));
    assert.equal(runtime.split('__CONTEXT_CORE__').length, 2, 'placeholder must appear exactly once');
    assert.ok(runtime.includes('pollTimer.unref()'));

    // 6. Persistence helpers behave (run the kit's pure helpers in a sandbox).
    const kit = vm.runInNewContext(`${kitJs}\n({ cmParseTokens, cmFmtTok, cmFmtInput, cmEsc, CM_SAFE_MODEL_RE });`, {});
    assert.equal(kit.cmParseTokens('200k'), 200000);
    assert.equal(kit.cmParseTokens(' 1.5M '), 1500000);
    assert.equal(kit.cmParseTokens('2,000'), 2000);
    assert.equal(kit.cmParseTokens('abc'), null);
    assert.equal(kit.cmParseTokens('-5'), null);
    assert.equal(kit.cmFmtInput(2000000), '2M');
    assert.equal(kit.cmFmtInput(200000), '200k');
    assert.equal(kit.cmFmtTok(162200), '162k');
    assert.equal(kit.cmEsc('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
    assert.ok(kit.CM_SAFE_MODEL_RE.test('Gemini 5 Xenon (Ultra)') && !kit.CM_SAFE_MODEL_RE.test('bad<script>'));
    assert.deepEqual(sanitizeSettings({ customModels: { 'Gemini 5 Xenon (Ultra)': { contextLimit: 2000000, compactionLimit: 1200000 } } }).customModels['Gemini 5 Xenon (Ultra)'],
        { contextLimit: 2000000, compactionLimit: 1200000 });

    // 7. The real injected client script loads without ReferenceErrors, is idempotent, and mounts nothing without an app shell.
    const tmpHome = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = tmpHome;
        process.env.USERPROFILE = tmpHome;
        const handlers = {};
        const executed = [];
        const hub = {
            on: (ev, fn) => { handlers[ev] = fn; },
            once: () => {},
            getURL: () => 'http://127.0.0.1:4555/',
            isDestroyed: () => false,
            executeJavaScript: (code) => { executed.push(code); return Promise.resolve(); }
        };
        const rendered = runtime.replace('__CONTEXT_CORE__', () => core);
        new Function('win', 'hubContents', 'require', rendered)({ on() {} }, hub, createRequire(import.meta.url));
        handlers['dom-ready']();
        assert.equal(executed.length, 1);
        const script = executed[0];
        assert.doesNotThrow(() => new vm.Script(script));
        assert.ok(script.includes('role="combobox"') && script.includes('style.colorScheme') && script.includes('createMonitorView'));
        assert.ok(!/<select/i.test(script) && !/\bfetch\s*\(/.test(script) && !script.includes('openExternal'));

        const logs = [];
        const win = { location: { href: 'http://127.0.0.1:4555/', pathname: '/', hash: '' } };
        const sandbox = {
            window: win,
            document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], documentElement: {}, body: null, hidden: false, addEventListener() {} },
            console: { log: (m) => logs.push(m), error() {} },
            MutationObserver: class { observe() {} disconnect() {} },
            setInterval: () => 1,
            clearInterval() {},
            setTimeout: () => 1,
            requestAnimationFrame: (f) => f(),
            navigator: { userAgent: 'test' },
            history: {}
        };
        vm.runInNewContext(script, sandbox);
        assert.equal(win.__agContextMonitorMounted, true);
        assert.doesNotThrow(() => vm.runInNewContext(script, sandbox), 'second injection must be a no-op');
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test('Phase 1 behavioral: login guard, toolbar cluster mount, >3s floating fallback, reactive sign-out hide, and Option A mutual exclusion', () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const runtime = fs.readFileSync(path.join(repoRoot, 'src', 'runtime-patch.js'), 'utf8');
    const core = fs.readFileSync(path.join(repoRoot, 'src', 'context-core.cjs'), 'utf8');
    const rendered = runtime.replace('__CONTEXT_CORE__', () => core);

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const handlers = {};
        const winHandlers = {};
        const executed = [];
        const hub = {
            on: (ev, fn) => { handlers[ev] = fn; },
            once: () => {},
            getURL: () => 'http://127.0.0.1:4555/workspace',
            isDestroyed: () => false,
            executeJavaScript: (code) => { executed.push(code); return Promise.resolve(); }
        };
        new Function('win', 'hubContents', 'require', rendered)({ on: (ev, fn) => { winHandlers[ev] = fn; } }, hub, createRequire(import.meta.url));
        handlers['dom-ready']();
        winHandlers['closed']?.();
        const clientScript = executed[0];

        function runCtxClient({ pathname = '/workspace', hasCluster = true, hasAuthScreen = false } = {}) {
            let nowMs = 1000;
            const timers = [];
            const docListeners = new Map();
            const winListeners = new Map();
            const makeEl = (tag) => {
                const classes = new Set();
                const listeners = new Map();
                const el = {
                    tagName: tag.toUpperCase(),
                    id: '',
                    className: '',
                    style: {},
                    dataset: {},
                    hidden: false,
                    disabled: false,
                    value: '',
                    textContent: '',
                    placeholder: '',
                    title: '',
                    children: [],
                    parentElement: null,
                    isConnected: false,
                    classList: {
                        add: (...c) => c.forEach((x) => classes.add(x)),
                        remove: (...c) => c.forEach((x) => classes.delete(x)),
                        toggle: (c, f) => { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
                        contains: (c) => classes.has(c)
                    },
                    setAttribute() {},
                    getAttribute: () => null,
                    removeAttribute() {},
                    focus() {},
                    contains(target) { return target === this || this.children.some((c) => c.contains && c.contains(target)); },
                    closest: () => null,
                    matches: () => false,
                    getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 32, right: 900, width: 120, height: 28 }),
                    addEventListener(ev, fn) {
                        if (!listeners.has(ev)) listeners.set(ev, []);
                        listeners.get(ev).push(fn);
                    },
                    removeEventListener() {},
                    dispatch(ev, evtObj) {
                        for (const fn of listeners.get(ev) || []) fn(evtObj);
                    },
                    querySelector(sel) {
                        if (sel === '#ag-ctx-toolbar-btn') return btnRef;
                        if (sel === '#ag-ctx-btn-label') return labelRef;
                        if (sel === '#ag-ctx-dot') return dotRef;
                        if (sel === '#ag-ctx-gauge-arc') return arcRef;
                        return makeEl('span');
                    },
                    querySelectorAll: () => [],
                    appendChild(child) {
                        if (child.parentElement) {
                            const idx = child.parentElement.children.indexOf(child);
                            if (idx >= 0) child.parentElement.children.splice(idx, 1);
                        }
                        child.parentElement = this;
                        child.isConnected = true;
                        this.children.push(child);
                        return child;
                    },
                    removeChild(child) {
                        const idx = this.children.indexOf(child);
                        if (idx >= 0) this.children.splice(idx, 1);
                        child.parentElement = null;
                        child.isConnected = false;
                    },
                    set innerHTML(_) {},
                    get innerHTML() { return ''; }
                };
                return el;
            };

            const btnRef = makeEl('button');
            btnRef.id = 'ag-ctx-toolbar-btn';
            const labelRef = makeEl('span');
            labelRef.id = 'ag-ctx-btn-label';
            const dotRef = makeEl('i');
            dotRef.id = 'ag-ctx-dot';
            const arcRef = makeEl('circle');
            arcRef.id = 'ag-ctx-gauge-arc';

            const head = makeEl('head');
            const body = makeEl('body');
            const cluster = makeEl('div');
            cluster.id = 'tb-cluster';
            const moreBtn = makeEl('button');
            cluster.appendChild(moreBtn);
            const navEl = makeEl('nav');
            const convView = makeEl('div');
            const authNode = {
                tagName: 'DIV',
                closest: () => null,
                matches: (s) => s.includes('[data-auth-screen]')
            };

            const win = {
                location: { href: `http://127.0.0.1:4555${pathname}`, pathname, hash: '' },
                addEventListener(ev, fn) {
                    if (!winListeners.has(ev)) winListeners.set(ev, []);
                    winListeners.get(ev).push(fn);
                },
                removeEventListener() {},
                dispatchEvent(e) {
                    for (const fn of winListeners.get(e.type) || []) fn(e);
                },
                innerWidth: 1280,
                innerHeight: 800
            };
            const historyObj = {
                pushState(_s, _t, nextUrl) {
                    win.location.pathname = nextUrl;
                    win.location.href = `http://127.0.0.1:4555${nextUrl}`;
                },
                replaceState() {}
            };

            const FakeDate = class extends Date {
                static now() { return nowMs; }
            };

            const sandbox = {
                window: win,
                Date: FakeDate,
                document: {
                    head,
                    body,
                    activeElement: null,
                    documentElement: { clientWidth: 1280, clientHeight: 800 },
                    hidden: false,
                    addEventListener(ev, fn, opts) {
                        if (!docListeners.has(ev)) docListeners.set(ev, []);
                        docListeners.get(ev).push({ fn, capture: opts === true || Boolean(opts?.capture) });
                    },
                    removeEventListener() {},
                    createElement: (t) => makeEl(t),
                    getElementById: (id) => {
                        if (id === 'root') return { children: [navEl] };
                        if (id === 'ag-ctx-drawer') return body.children.find((c) => c.id === 'ag-ctx-drawer') || null;
                        return null;
                    },
                    querySelector: (sel) => {
                        if (sel === '[data-testid="titlebar-more-actions"]') return hasCluster ? moreBtn : null;
                        if (sel === '[data-testid="conversation-view"]') return convView;
                        if (sel === '[role="navigation"]') return navEl;
                        return null;
                    },
                    querySelectorAll: (sel) => {
                        if (sel.includes('[data-auth-screen]')) return hasAuthScreen ? [authNode] : [];
                        return [];
                    }
                },
                console: { log() {}, error() {} },
                MutationObserver: class { observe() {} disconnect() {} },
                CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
                setInterval: () => 1,
                clearInterval() {},
                setTimeout: (fn, delay) => {
                    const entry = { id: timers.length + 1, fn, delay: Number(delay) || 0, cleared: false };
                    timers.push(entry);
                    return entry.id;
                },
                clearTimeout: (id) => {
                    const t = timers.find((x) => x.id === id);
                    if (t) t.cleared = true;
                },
                requestAnimationFrame: (fn) => fn(),
                navigator: { userAgent: 'test', platform: 'Win32' },
                history: historyObj,
                getComputedStyle: () => ({ getPropertyValue: () => '' })
            };

            vm.runInNewContext(clientScript, sandbox);
            return {
                win,
                body,
                cluster,
                btnRef,
                timers,
                docListeners,
                historyObj,
                setNow: (ms) => { nowMs = ms; },
                firePendingTimers: () => {
                    const pending = timers.filter((t) => !t.cleared);
                    for (const t of pending) {
                        t.cleared = true;
                        t.fn();
                    }
                }
            };
        }

        // 1. Auth screen must NEVER mount UI (catches flipping `if (isAuthScreen()) return true`)
        const authRun = runCtxClient({ pathname: '/login', hasCluster: true, hasAuthScreen: true });
        assert.equal(authRun.cluster.children.some((c) => c.id === 'ag-ctx-toolbar-wrap'), false, 'Auth screen must not mount ctx button');
        assert.equal(authRun.body.children.some((c) => c.id === 'ag-ctx-drawer'), false, 'Auth screen must not mount ctx drawer');

        // 2. Authenticated workspace with toolbar cluster mounts INTO cluster (catches `findToolbarCluster() { return null; }`)
        const clusterRun = runCtxClient({ pathname: '/workspace', hasCluster: true, hasAuthScreen: false });
        const mountedWrap = clusterRun.cluster.children.find((c) => c.id === 'ag-ctx-toolbar-wrap');
        assert.ok(mountedWrap, 'Context Monitor button must mount inside toolbar cluster');
        assert.equal(mountedWrap.classList.contains('ag-ctx-floating'), false, 'Cluster-mounted button must not float');

        // 3. No toolbar cluster -> MUST wait >3000ms before floating fallback (catches 3000ms -> 0ms mutation)
        const floatRun = runCtxClient({ pathname: '/workspace', hasCluster: false, hasAuthScreen: false });
        assert.equal(floatRun.body.children.some((c) => c.id === 'ag-ctx-toolbar-wrap'), false, 'At t=0ms without cluster, must NOT float immediately');
        const fallbackTimer = floatRun.timers.find((t) => !t.cleared && t.delay >= 3000);
        assert.ok(fallbackTimer, 'Must schedule >=3000ms floating fallback timer');

        // Advance to 2900ms (still <= 3000ms): must NOT float yet
        floatRun.setNow(3900);
        floatRun.firePendingTimers();
        assert.equal(floatRun.body.children.some((c) => c.id === 'ag-ctx-toolbar-wrap'), false, 'At 2900ms elapsed, must still NOT float');

        // Advance past 3000ms (3100ms elapsed): MUST attach as floating
        floatRun.setNow(4100);
        floatRun.firePendingTimers();
        const floatedWrap = floatRun.body.children.find((c) => c.id === 'ag-ctx-toolbar-wrap');
        assert.ok(floatedWrap && floatedWrap.classList.contains('ag-ctx-floating'), 'After >3000ms without cluster, must activate floating fallback');

        // 4. Option A mutual exclusion: opening ctx drawer, then ag-mod-drawer-open from rtl / capture pointerdown outside closes it
        const drawer = clusterRun.body.children.find((c) => c.id === 'ag-ctx-drawer');
        assert.ok(drawer);
        clusterRun.btnRef.dispatch('click', { stopPropagation() {} });
        assert.equal(drawer.classList.contains('open'), true, 'Clicking button must open drawer');
        clusterRun.win.dispatchEvent({ type: 'ag-mod-drawer-open', detail: { id: 'rtl' } });
        assert.equal(drawer.classList.contains('open'), false, 'RTL drawer open event must close Context Monitor drawer');

        clusterRun.btnRef.dispatch('click', { stopPropagation() {} });
        assert.equal(drawer.classList.contains('open'), true);
        const pdListeners = (clusterRun.docListeners.get('pointerdown') || []).filter((l) => l.capture);
        assert.ok(pdListeners.length > 0, 'Must register capture-phase pointerdown listener');
        for (const l of pdListeners) l.fn({ target: { tagName: 'MAIN' } });
        assert.equal(drawer.classList.contains('open'), false, 'Capture-phase pointerdown outside must close drawer');

        // 5. Reactive sign-out via pushState('/login') hides button and drawer
        clusterRun.historyObj.pushState({}, '', '/login');
        clusterRun.firePendingTimers();
        assert.equal(clusterRun.cluster.children.some((c) => c.id === 'ag-ctx-toolbar-wrap'), false, 'Sign-out must unmount ctx button');
        assert.equal(clusterRun.body.children.some((c) => c.id === 'ag-ctx-drawer'), false, 'Sign-out must unmount ctx drawer');
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Phase 3 auto-patch: registry lifecycle, Electron hook dedupe, simulated post-update repatch, per-version lock, logging, and silent shortcut wrapper', async () => {
    const rtlPatcherUrl = new URL('../../antigravity-rtl/src/patcher.mjs', import.meta.url);
    const hasRtlRepo = fs.existsSync(fileURLToPath(rtlPatcherUrl));
    const rtl = hasRtlRepo ? await import(rtlPatcherUrl.href) : null;

    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    const installDir = path.join(root, 'AntigravityApp');
    const resourcesDir = path.join(installDir, 'resources');
    const fakeExe = path.join(installDir, 'Antigravity.exe');
    const localAppData = path.join(root, 'localappdata');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(resourcesDir, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });
    fs.writeFileSync(fakeExe, 'fake-exe-placeholder');

    const baseUtils = 'function loadHubWindowUrl() {}\nexports.createWindow = (win, url, hubContents) => {\n    const skipBootstrapMint = false;\n    void loadHubWindowUrl(win, url, { skipBootstrapMint });\n    return win;\n};\n';

    try {
        // 1. Create synthetic v2.38.0 app.asar and patch both mods -> verify registry entries & ordering
        const asarPath = await createSampleAsar(resourcesDir, baseUtils, '2.38.0');
        if (rtl) {
            rtl.patchAsar(asarPath, { ifNeeded: true, homeDir: fakeHome, forceRegistry: true });
        }
        patchAsar(asarPath, { ifNeeded: true, syncSidecar: false, homeDir: fakeHome, forceRegistry: true });

        const reg1 = readModsRegistry({ homeDir: fakeHome });
        assert.ok(reg1.mods['antigravity-context-monitor']);
        assert.equal(reg1.mods['antigravity-context-monitor'].name, 'antigravity-context-monitor');
        assert.equal(path.basename(reg1.mods['antigravity-context-monitor'].patcherPath), 'patcher.mjs');
        assert.ok(fs.existsSync(reg1.mods['antigravity-context-monitor'].nodePath));
        assert.ok(reg1.mods['antigravity-context-monitor'].version.length > 0);
        if (rtl) {
            assert.ok(reg1.mods['antigravity-rtl']);
            const ordered = listOrderedRegisteredMods({ homeDir: fakeHome });
            assert.deepEqual(ordered.map((m) => m.name), ['antigravity-rtl', 'antigravity-context-monitor']);
        }

        // 2. Test Electron main-process hook (before-quit-for-update + will-quit pending + dedupe)
        const patchedUtils = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
        const prevHome = process.env.HOME;
        const prevProfile = process.env.USERPROFILE;
        const prevLocal = process.env.LOCALAPPDATA;
        const prevResourcesPath = process.resourcesPath;
        try {
            process.env.HOME = fakeHome;
            process.env.USERPROFILE = fakeHome;
            process.env.LOCALAPPDATA = localAppData;

            const runHookScenario = ({ withPendingFile = false, triggerEvent = 'before-quit-for-update' }) => {
                delete globalThis.__agAutoPatchHookInstalled;
                delete globalThis.__agAutoPatchSpawned;
                const appHandlers = {};
                const updaterHandlers = {};
                const spawns = [];
                const realReq = createRequire(import.meta.url);
                const mockReq = (id) => {
                    if (id === 'electron') {
                        return {
                            app: {
                                isPackaged: true,
                                getVersion: () => '2.38.0',
                                on: (ev, fn) => { (appHandlers[ev] = appHandlers[ev] || []).push(fn); }
                            },
                            autoUpdater: {
                                on: (ev, fn) => { (updaterHandlers[ev] = updaterHandlers[ev] || []).push(fn); }
                            }
                        };
                    }
                    if (id === 'child_process') {
                        return {
                            spawn: (cmd, args, opts) => {
                                const rec = { cmd, args, opts, unrefCalled: false };
                                spawns.push(rec);
                                return { unref: () => { rec.unrefCalled = true; } };
                            }
                        };
                    }
                    return realReq(id);
                };

                const pendingDir = path.join(localAppData, 'antigravity-updater', 'pending');
                fs.rmSync(pendingDir, { recursive: true, force: true });
                if (withPendingFile) {
                    fs.mkdirSync(pendingDir, { recursive: true });
                    fs.writeFileSync(path.join(pendingDir, 'AntigravitySetup-2.39.0.exe'), 'fake-installer');
                }

                const mod = { exports: {} };
                const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
                new Function('module', 'exports', 'require', '__dirname', patchedUtils)(mod, mod.exports, mockReq, srcDir);
                const wc = { on() {}, once() {}, getURL: () => 'http://127.0.0.1:4555/', isDestroyed: () => false, executeJavaScript: () => Promise.resolve() };
                mod.exports.createWindow({ loadURL() {}, on() {} }, 'http://127.0.0.1:4555/', wc);

                assert.equal((updaterHandlers['before-quit-for-update'] || []).length, 1, 'Hook must register once even with sibling mods');
                if (triggerEvent === 'before-quit-for-update') {
                    for (const fn of updaterHandlers['before-quit-for-update'] || []) fn();
                    for (const fn of appHandlers['will-quit'] || []) fn();
                } else {
                    for (const fn of appHandlers['will-quit'] || []) fn();
                }
                return spawns;
            };

            const s1 = runHookScenario({ withPendingFile: true, triggerEvent: 'before-quit-for-update' });
            assert.equal(s1.length, 1, 'before-quit-for-update must spawn once and dedupe subsequent will-quit');
            assert.equal(s1[0].opts.detached, true);
            assert.equal(s1[0].opts.windowsHide, true);
            assert.equal(s1[0].opts.stdio, 'ignore');
            assert.equal(s1[0].unrefCalled, true);
            assert.ok(s1[0].args.includes('--reason') && s1[0].args.includes('before-quit-for-update'));

            const s2 = runHookScenario({ withPendingFile: false, triggerEvent: 'will-quit' });
            assert.equal(s2.length, 0, 'Normal will-quit without pending update must not spawn repatcher');

            const s3 = runHookScenario({ withPendingFile: true, triggerEvent: 'will-quit' });
            assert.equal(s3.length, 1, 'will-quit with pending update file must spawn repatcher');
            assert.ok(s3[0].args.includes('will-quit-pending'));
        } finally {
            delete globalThis.__agAutoPatchHookInstalled;
            delete globalThis.__agAutoPatchSpawned;
            process.env.HOME = prevHome;
            process.env.USERPROFILE = prevProfile;
            process.env.LOCALAPPDATA = prevLocal;
        }

        // 3. Enable silent shortcuts (backup layer) into isolated temp shortcuts (AtLogon OFF by default)
        const shortcutDir = path.join(root, 'shortcuts');
        const desktopLnk = path.join(shortcutDir, 'Desktop', 'Antigravity.lnk');
        const startLnk = path.join(shortcutDir, 'StartMenu', 'Antigravity.lnk');
        const enabledSetup = enableAutoPatchSetup({
            asarPath,
            nodePath: process.execPath,
            silentLaunchPath: fileURLToPath(new URL('../src/silent-launch.mjs', import.meta.url)),
            shortcutPaths: [desktopLnk, startLnk],
            withLogonTask: false,
            homeDir: fakeHome
        });
        assert.equal(enabledSetup.enabled, true);
        assert.equal(enabledSetup.logonTaskEnabled, false, 'AtLogon task must remain OFF by default');
        assert.ok(fs.existsSync(enabledSetup.vbsPath));
        if (process.platform === 'win32') {
            assert.ok(fs.existsSync(desktopLnk) && fs.existsSync(startLnk));
        }

        // 4. Simulate full NSIS update v2.38.0 -> v2.39.0 + post-update repatch + shortcut repair + per-version lock
        const prevHash = sha256File(asarPath);
        const v239Src = path.join(root, 'v239src');
        fs.mkdirSync(path.join(v239Src, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(v239Src, 'package.json'), JSON.stringify({ name: 'antigravity', version: '2.39.0' }));
        fs.writeFileSync(path.join(v239Src, 'dist', 'utils.js'), baseUtils + '// v2.39.0 update\n');
        const stagedV239 = path.join(root, 'v239.asar');
        await asar.createPackage(v239Src, stagedV239);
        const v239PrePatchHash = sha256File(stagedV239);

        let parentTicks = 0;
        let installerTicks = 0;
        let newExeRunning = true;
        const launchedExes = [];
        const toastCalls = [];

        // Simulate NSIS overwriting shortcut back to raw exe before hook repairs it
        if (process.platform === 'win32') {
            setWindowsShortcuts({
                shortcutPaths: [desktopLnk],
                targetPath: fakeExe,
                workingDirectory: installDir,
                iconLocation: `${fakeExe},0`
            });
        }

        const repatchRes = await runPostUpdateRepatch({
            homeDir: fakeHome,
            parentPid: 999999,
            asarPath,
            prevHash,
            prevVersion: '2.38.0',
            exePath: fakeExe,
            reason: 'before-quit-for-update',
            timeoutMs: 15000,
            pollIntervalMs: 30,
            settleMs: 20,
            notifyToast: (payload) => {
                toastCalls.push(payload);
                return { ok: true, aumid: 'electron.app.Antigravity' };
            },
            isParentAlive: () => {
                parentTicks++;
                if (parentTicks === 2) {
                    fs.copyFileSync(stagedV239, asarPath);
                }
                return parentTicks < 2;
            },
            isInstallerRunning: () => {
                installerTicks++;
                return installerTicks < 2;
            },
            isExeRunning: () => newExeRunning,
            stopExe: async () => { newExeRunning = false; return true; },
            launchExe: (exe) => { launchedExes.push(exe); },
            runPatchMod: (mod, targetAsar) => {
                if (mod.name === 'antigravity-context-monitor') {
                    return JSON.stringify(patchAsar(targetAsar, { ifNeeded: true, syncSidecar: false, homeDir: fakeHome, forceRegistry: true }));
                }
                if (rtl && mod.name === 'antigravity-rtl') {
                    return JSON.stringify(rtl.patchAsar(targetAsar, { ifNeeded: true, homeDir: fakeHome, forceRegistry: true }));
                }
                return '{}';
            }
        });

        assert.equal(repatchRes.ok, true);
        assert.equal(repatchRes.outcome, 'patched');
        assert.equal(repatchRes.newVersion, '2.39.0');
        assert.equal(repatchRes.relaunched, true);
        assert.equal(launchedExes.length, 1);
        assert.equal(toastCalls.length, 1);
        assert.equal(toastCalls[0].title, UPDATE_TOAST_TITLE);
        assert.equal(toastCalls[0].body, UPDATE_TOAST_BODY);
        assert.equal(getPatchStatus(asarPath).state, 'patched');
        if (rtl) {
            assert.equal(rtl.getPatchStatus(asarPath).state, 'patched');
        }
        const expectedLockKey = makeVersionLockKey('2.39.0', v239PrePatchHash);
        assert.equal(hasVersionLock(expectedLockKey, { homeDir: fakeHome }), true);
        assert.equal(readVersionLocks({ homeDir: fakeHome }).entries[expectedLockKey].status, 'completed');

        // Verify log file written
        const logText = fs.readFileSync(getLogPath(fakeHome), 'utf8');
        assert.ok(logText.includes('"event":"START"') && logText.includes('"event":"PATCH_MOD_OK"') && logText.includes('"event":"RELAUNCHED"') && logText.includes('"event":"DONE"'));

        // 5. Loop prevention: second run against same pre-patch version+hash must be skipped immediately
        fs.copyFileSync(stagedV239, asarPath);
        const dupRun = await runPostUpdateRepatch({
            homeDir: fakeHome,
            parentPid: 0,
            asarPath,
            prevHash,
            prevVersion: '2.38.0',
            exePath: fakeExe,
            timeoutMs: 5000,
            pollIntervalMs: 20,
            settleMs: 10,
            isInstallerRunning: () => false,
            isExeRunning: () => false,
            launchExe: (exe) => { launchedExes.push(exe); }
        });
        assert.equal(dupRun.outcome, 'skipped_version_locked');
        assert.equal(launchedExes.length, 1, 'Per-version lock must prevent relaunch loop');

        // 6. Backup layer silent-launch: drift auto-patch + fast-path launch
        const silentLaunched = [];
        const slDrift = runSilentLaunch({
            homeDir: fakeHome,
            asarPath,
            exePath: fakeExe,
            isExeRunning: () => false,
            launchExe: (exe) => { silentLaunched.push(exe); },
            runPatchMod: (mod, targetAsar) => {
                if (mod.name === 'antigravity-context-monitor') {
                    return JSON.stringify(patchAsar(targetAsar, { ifNeeded: true, syncSidecar: false, homeDir: fakeHome, forceRegistry: true }));
                }
                if (rtl && mod.name === 'antigravity-rtl') {
                    return JSON.stringify(rtl.patchAsar(targetAsar, { ifNeeded: true, homeDir: fakeHome, forceRegistry: true }));
                }
                return '{}';
            }
        });
        assert.equal(slDrift.patched, true);
        assert.equal(slDrift.fastPath, false);
        assert.equal(slDrift.launched, true);
        assert.equal(getPatchStatus(asarPath).state, 'patched');

        const t0 = Date.now();
        const slFast = runSilentLaunch({
            homeDir: fakeHome,
            asarPath,
            exePath: fakeExe,
            isExeRunning: () => false,
            launchExe: (exe) => { silentLaunched.push(exe); }
        });
        const fastElapsed = Date.now() - t0;
        assert.equal(slFast.fastPath, true);
        assert.equal(slFast.patched, false);
        assert.equal(slFast.launched, true);
        assert.ok(fastElapsed < 80, `Silent launch fast-path should complete under 80ms (got ${fastElapsed}ms)`);

        // 7. Restore removes mod from registry so a removed mod is NEVER re-patched
        if (rtl) {
            rtl.restoreAsar(asarPath, { homeDir: fakeHome, forceRegistry: true });
            const regAfterRtlRestore = readModsRegistry({ homeDir: fakeHome });
            assert.equal(regAfterRtlRestore.mods['antigravity-rtl'], undefined);
            assert.ok(regAfterRtlRestore.mods['antigravity-context-monitor']);
        }
        restoreAsar(asarPath, { removeSidecar: false, homeDir: fakeHome, forceRegistry: true });
        const regAfterAllRestore = readModsRegistry({ homeDir: fakeHome });
        assert.deepEqual(Object.keys(regAfterAllRestore.mods), []);

        // 8. Disable autopatch restores shortcuts and removes VBS wrapper
        const disabledSetup = disableAutoPatchSetup({
            asarPath,
            shortcutPaths: [desktopLnk, startLnk],
            homeDir: fakeHome
        });
        assert.equal(disabledSetup.disabled, true);
        assert.equal(disabledSetup.vbsRemoved, true);
        assert.equal(readModsRegistry({ homeDir: fakeHome }).shortcutsEnabled, false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('non-blocking dom-ready bootstrap: injects lightweight payload synchronously and delivers real transcript on setImmediate', async () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const runtime = fs.readFileSync(path.join(repoRoot, 'src', 'runtime-patch.js'), 'utf8');
    const core = fs.readFileSync(path.join(repoRoot, 'src', 'context-core.cjs'), 'utf8');
    const rendered = runtime.replace('__CONTEXT_CORE__', () => core);

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;

        const convId = 'aaaaaaaa-2222-3333-4444-555555555555';
        const logDir = path.join(root, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        fs.writeFileSync(
            path.join(logDir, 'transcript.jsonl'),
            [
                JSON.stringify({
                    step_index: 0,
                    type: 'USER_INPUT',
                    content: '<USER_REQUEST>\nDeferred bootstrap test\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (High).\n</USER_SETTINGS_CHANGE>'
                }),
                JSON.stringify({
                    step_index: 1,
                    type: 'PLANNER_RESPONSE',
                    input_tokens: 42000,
                    cache_read_tokens: 8000,
                    output_tokens: 1200,
                    content: 'Ready'
                })
            ].join('\n')
        );

        const handlers = {};
        const winHandlers = {};
        const executed = [];
        const hub = {
            on: (ev, fn) => { handlers[ev] = fn; },
            once: (ev, fn) => { handlers['once:' + ev] = fn; },
            getURL: () => 'http://127.0.0.1:4555/',
            isDestroyed: () => false,
            executeJavaScript: (code) => { executed.push(code); return Promise.resolve(); }
        };
        const win = { on: (ev, fn) => { winHandlers[ev] = fn; } };

        new Function('win', 'hubContents', 'require', rendered)(win, hub, createRequire(import.meta.url));
        handlers['dom-ready']();

        // Synchronous injection must use lightweight bootstrap payload (no blocking brain scan)
        assert.equal(executed.length, 1);
        assert.ok(executed[0].includes('"analysis":null'));
        assert.ok(executed[0].includes('"recentConversations":[]'));

        // Deferred setImmediate tick must push real transcript numbers via window.__agCtxReceive
        await new Promise((resolve) => setImmediate(() => setTimeout(resolve, 20)));
        winHandlers['closed']?.();

        assert.equal(executed.length, 2);
        const m = executed[1].match(/window\.__agCtxReceive\((\{[\s\S]*\})\);/);
        assert.ok(m, 'Deferred push must invoke window.__agCtxReceive with JSON payload');
        const realPayload = JSON.parse(m[1]);
        assert.equal(realPayload.sessionState, 'active');
        assert.equal(realPayload.analysis.activeTokens, 51200);
        assert.equal(realPayload.analysis.activeModel.displayName, 'Gemini 4 Neon (High)');
        assert.equal(realPayload.recentConversations.length, 1);
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('S1 security regression: origin guard rejects userinfo and suffix spoofing via URL parsing', () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const runtime = fs.readFileSync(path.join(repoRoot, 'src', 'runtime-patch.js'), 'utf8');
    const core = fs.readFileSync(path.join(repoRoot, 'src', 'context-core.cjs'), 'utf8');
    const rendered = runtime.replace('__CONTEXT_CORE__', () => core);

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const cfgPath = path.join(root, '.antigravity-context-monitor.json');

        const maliciousUrls = [
            'http://127.0.0.1:80@evil.com/',
            'https://127.0.0.1:443@attacker.tld/login',
            'http://127.0.0.1:8080.evil.com/',
            'http://user:pass@127.0.0.1:4555/',
            'javascript://127.0.0.1:4555/%0aalert(1)'
        ];

        for (const badUrl of maliciousUrls) {
            try { fs.rmSync(cfgPath, { force: true }); } catch (_) {}
            const handlers = {};
            const winHandlers = {};
            const executed = [];
            const hub = {
                on: (ev, fn) => { handlers[ev] = fn; },
                once: (ev, fn) => { handlers['once:' + ev] = fn; },
                getURL: () => badUrl,
                isDestroyed: () => false,
                executeJavaScript: (code) => { executed.push(code); return Promise.resolve(); }
            };
            const win = { on: (ev, fn) => { winHandlers[ev] = fn; } };
            new Function('win', 'hubContents', 'require', rendered)(win, hub, createRequire(import.meta.url));

            handlers['dom-ready']();
            handlers['console-message']({ message: 'AG_CTX_SAVE|{"modelOverride":"claude-opus-5-5-high"}' });
            handlers['console-message']({ message: 'AG_CTX_POLL|{"detectedConvId":"","isNewSessionUi":true}' });
            handlers['did-navigate-in-page']({}, badUrl);
            winHandlers['closed']?.();

            assert.equal(executed.length, 0, `Must reject script injection for ${badUrl}`);
            assert.equal(fs.existsSync(cfgPath), false, `Must reject config write for ${badUrl}`);
        }

        // Legitimate 127.0.0.1 URLs must continue to work
        for (const goodUrl of ['http://127.0.0.1:4555/', 'https://127.0.0.1:54321/#t=tok']) {
            const handlers = {};
            const winHandlers = {};
            const executed = [];
            const hub = {
                on: (ev, fn) => { handlers[ev] = fn; },
                once: (ev, fn) => { handlers['once:' + ev] = fn; },
                getURL: () => goodUrl,
                isDestroyed: () => false,
                executeJavaScript: (code) => { executed.push(code); return Promise.resolve(); }
            };
            const win = { on: (ev, fn) => { winHandlers[ev] = fn; } };
            new Function('win', 'hubContents', 'require', rendered)(win, hub, createRequire(import.meta.url));
            handlers['dom-ready']();
            winHandlers['closed']?.();
            assert.equal(executed.length, 1, `Must allow legitimate local URL ${goodUrl}`);
        }
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('S2 security regression: cmSetHtml and innerHTML neutralize XSS in compactionPct, handoffMatrix.pct, and categories.pct', () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const runtime = fs.readFileSync(path.join(repoRoot, 'src', 'runtime-patch.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(repoRoot, 'sidecar', 'sidecars', 'panel', 'app.js'), 'utf8');

    const kitStartMarker = 'const CM_SAFE_MODEL_RE';
    const sidecarKit = appJs.slice(appJs.indexOf(kitStartMarker), appJs.indexOf('/* Sidecar bootstrap */'));
    const rtStart = runtime.indexOf(kitStartMarker);
    const rtEnd = runtime.indexOf('const UUID_RE =', rtStart);
    const titlebarKit = runtime.slice(rtStart, rtEnd);

    function runKitXssProbe(kitSource, label) {
        const htmlWrites = [];
        function makeNode(tag = 'div') {
            const attrs = new Map();
            let html = '';
            const node = {
                tagName: tag.toUpperCase(),
                nodeType: 1,
                className: '',
                classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
                style: {},
                dataset: {},
                hidden: false,
                disabled: false,
                value: '',
                textContent: '',
                placeholder: '',
                title: '',
                scrollTop: 0,
                addEventListener() {},
                removeEventListener() {},
                setAttribute(k, v) { attrs.set(k, String(v)); },
                getAttribute(k) { return attrs.get(k) ?? null; },
                removeAttribute(k) { attrs.delete(k); },
                focus() {},
                contains: () => false,
                getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 20, right: 200, width: 200, height: 20 }),
                querySelectorAll: () => [],
                querySelector: () => makeNode('span'),
                get innerHTML() { return html; },
                set innerHTML(v) {
                    html = String(v);
                    htmlWrites.push(html);
                }
            };
            return node;
        }

        const refs = new Map();
        const root = makeNode('div');
        root.querySelector = (sel) => {
            const m = /\[data-r="([^"]+)"\]/.exec(sel);
            const key = m ? m[1] : sel;
            if (!refs.has(key)) refs.set(key, makeNode('div'));
            return refs.get(key);
        };

        const sandbox = {
            window: { innerWidth: 1000, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
            document: {
                activeElement: null,
                documentElement: { clientWidth: 1000, clientHeight: 800 },
                addEventListener() {},
                removeEventListener() {},
                createElement: (t) => makeNode(t)
            },
            navigator: {},
            setTimeout: () => 1,
            clearTimeout() {},
            requestAnimationFrame: (f) => f(),
            getComputedStyle: () => ({ getPropertyValue: () => '' })
        };

        const api = vm.runInNewContext(
            `Date.prototype.toLocaleTimeString = () => '12:00<img src=x alt="t">';\n${kitSource}\n({ createMonitorView, createCombobox });`,
            sandbox
        );

        // Probe createCombobox labelId escaping
        const cbHost = makeNode('div');
        api.createCombobox(cbHost, { labelId: '" onclick="alert(1)' });

        // Probe createMonitorView with malicious pct fields and non-empty compactionHistory (timeLabel escaping)
        const view = api.createMonitorView(root, { saveConfig() {}, refresh() {} });
        const xss = '<img src=x onerror="window.__xss=1">';
        const trickyPct = { valueOf: () => 45, toString: () => '45" onmouseover="alert(1)"><img src=x>' };
        view.update({
            config: { modelOverride: 'auto', selectedConvId: 'auto', compactWarnPct: 70, customModels: {} },
            sessionState: 'active',
            defaultModel: { id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon', contextLimit: 1000000, compactionLimit: 500000, attentionThreshold: 150000, tierLabel: '1M' },
            modelCatalog: [],
            discoveredModels: [],
            recentConversations: [],
            analysis: {
                conversationId: '11111111-1111-1111-1111-111111111111',
                title: 'Test',
                activeTokens: 420000,
                compactionLimit: 500000,
                compactionLimitSource: 'default',
                compactionPct: xss,
                tokensUntilCompaction: 80000,
                compactionWarning: 'APPROACHING',
                compactionEvents: 1,
                compactionHistory: [
                    { stepIndex: 7, timestamp: '2026-12-10T10:00:00Z', source: 'checkpoint', preCompactTokens: 480000, postCompactTokens: 90000 }
                ],
                usedPct: 42,
                remainingTokens: 580000,
                overflowTokens: 0,
                zone: 'ATTENTION_WARN',
                phase: 'SINGLE',
                plannerSteps: 2,
                rotatedWindow: false,
                pendingFirstResponse: false,
                cacheHitRatePct: 80,
                cacheReadTokens: 300000,
                inputTokens: 120000,
                cacheMissCount: 0,
                rewindEvents: 0,
                offloadedTokens: 0,
                subagents: [],
                handoffCount: 0,
                modelHistory: [],
                handoffAlert: null,
                activeModel: { id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon', contextLimit: 1000000, compactionLimit: 500000, attentionThreshold: 150000, tierLabel: '1M' },
                handoffMatrix: [
                    { key: 'claude', label: 'Claude', shortLabel: 'Claude', tierLabel: '200k', pct: xss, status: 'OVERFLOW' },
                    { key: 'gemini', label: 'Gemini', shortLabel: 'Gemini', tierLabel: '1M', pct: 42.5, status: 'SAFE' }
                ],
                categories: [
                    { key: 'files', label: 'Files', tokens: 100000, pct: xss },
                    { key: 'messages', label: 'Messages', tokens: 90000, pct: trickyPct },
                    { key: 'skills', label: 'Skills', tokens: 50000, pct: 12.5 }
                ],
                compactSummary: 'ok'
            }
        });

        const joined = htmlWrites.join('\n');
        assert.ok(!/<img\b/i.test(joined), `${label}: must never inject raw <img> tag into innerHTML`);
        assert.ok(!/onerror\s*=/i.test(joined), `${label}: must never inject onerror handler into innerHTML`);
        assert.ok(!/onmouseover\s*=/i.test(joined), `${label}: must never inject onmouseover handler into innerHTML`);
        assert.ok(!/"\s+onclick\s*=/i.test(cbHost.innerHTML), `${label}: must never break out of aria-labelledby attribute via labelId`);
        assert.ok(cbHost.innerHTML.includes('&quot; onclick=&quot;'), `${label}: labelId quotes must be HTML-escaped`);
        assert.ok(joined.includes('42.5%'), `${label}: valid numeric handoffMatrix.pct must still render`);
        assert.ok(joined.includes('12.5%'), `${label}: valid numeric categories.pct must still render`);
        assert.ok(refs.get('hist-list').innerHTML.includes('12:00&lt;img'), `${label}: compactionHistory timeLabel must be HTML-escaped`);
    }

    runKitXssProbe(titlebarKit, 'titlebar');
    runKitXssProbe(sidecarKit, 'sidecar');
});

test('S3 security regression: login page on / with <nav role="navigation"> must never mount Context Monitor UI', () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const runtime = fs.readFileSync(path.join(repoRoot, 'src', 'runtime-patch.js'), 'utf8');
    const core = fs.readFileSync(path.join(repoRoot, 'src', 'context-core.cjs'), 'utf8');
    const rendered = runtime.replace('__CONTEXT_CORE__', () => core);

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const handlers = {};
        const winHandlers = {};
        const executed = [];
        const hub = {
            on: (ev, fn) => { handlers[ev] = fn; },
            once: () => {},
            getURL: () => 'http://127.0.0.1:4555/',
            isDestroyed: () => false,
            executeJavaScript: (code) => { executed.push(code); return Promise.resolve(); }
        };
        new Function('win', 'hubContents', 'require', rendered)({ on: (ev, fn) => { winHandlers[ev] = fn; } }, hub, createRequire(import.meta.url));
        handlers['dom-ready']();
        winHandlers['closed']?.();
        const clientScript = executed[0];

        function runAuthDomScenario(authNodes) {
            const appendedToBody = [];
            const makeEl = (tag) => ({
                tagName: tag.toUpperCase(),
                id: '',
                className: '',
                style: {},
                dataset: {},
                children: [],
                parentElement: null,
                isConnected: false,
                classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
                setAttribute() {},
                getAttribute: () => null,
                addEventListener() {},
                querySelector: () => makeEl('span'),
                querySelectorAll: () => [],
                appendChild(child) {
                    child.parentElement = this;
                    child.isConnected = true;
                    this.children.push(child);
                    if (this === body) appendedToBody.push(child);
                    return child;
                },
                removeChild(child) {
                    child.parentElement = null;
                    child.isConnected = false;
                },
                set innerHTML(_) {},
                get innerHTML() { return ''; }
            });

            const head = makeEl('head');
            const body = makeEl('body');
            const rootEl = { children: [{ tagName: 'NAV' }, { tagName: 'FORM' }] };
            const navEl = { tagName: 'NAV', closest: () => null, matches: () => false };

            const win = {
                location: { href: 'http://127.0.0.1:4555/', pathname: '/', hash: '' },
                addEventListener() {},
                innerWidth: 1280,
                innerHeight: 800
            };
            const scheduledTimeouts = [];
            const sandbox = {
                window: win,
                document: {
                    head,
                    body,
                    documentElement: { clientWidth: 1280, clientHeight: 800 },
                    hidden: false,
                    addEventListener() {},
                    createElement: (t) => makeEl(t),
                    getElementById: (id) => (id === 'root' ? rootEl : null),
                    querySelector: (sel) => (sel === '[role="navigation"]' ? navEl : null),
                    querySelectorAll: (sel) => {
                        if (sel.includes('form[action*="login"') || sel.includes('input[type="password"')) {
                            return authNodes;
                        }
                        return [];
                    }
                },
                console: { log() {}, error() {} },
                MutationObserver: class { observe() {} disconnect() {} },
                setInterval: () => 1,
                clearInterval() {},
                setTimeout: (fn) => { scheduledTimeouts.push(fn); return scheduledTimeouts.length; },
                clearTimeout() {},
                requestAnimationFrame: (f) => f(),
                navigator: { userAgent: 'test' },
                history: {},
                getComputedStyle: () => ({ getPropertyValue: () => '' })
            };

            vm.runInNewContext(clientScript, sandbox);
            return { appendedIds: appendedToBody.map((n) => n.id) };
        }

        const loginFormNode = {
            tagName: 'FORM',
            closest: () => null,
            matches: (sel) => /form\[action\*="login"/i.test(sel)
        };
        const pwInputNode = {
            tagName: 'INPUT',
            closest: () => null,
            matches: (sel) => /input\[type="password"/i.test(sel)
        };

        const resBoth = runAuthDomScenario([loginFormNode, pwInputNode]);
        assert.deepEqual(resBoth.appendedIds, [], 'Login form + password input with <nav> must not mount ctx UI');

        const resPwOnly = runAuthDomScenario([pwInputNode]);
        assert.deepEqual(resPwOnly.appendedIds, [], 'SPA password input with <nav> must not mount ctx UI');

        const resFormOnly = runAuthDomScenario([loginFormNode]);
        assert.deepEqual(resFormOnly.appendedIds, [], 'Login form without password input + <nav> must not mount ctx UI');

        const resWorkspace = runAuthDomScenario([]);
        assert.ok(resWorkspace.appendedIds.includes('ag-ctx-drawer'), 'Authenticated workspace with <nav> and no auth form must mount ctx drawer');
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('B3 regression: first-frame loading state avoids false empty_new flash and cold-start composer before hydration does not suppress active session', async () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const runtime = fs.readFileSync(path.join(repoRoot, 'src', 'runtime-patch.js'), 'utf8');
    const core = fs.readFileSync(path.join(repoRoot, 'src', 'context-core.cjs'), 'utf8');
    const rendered = runtime.replace('__CONTEXT_CORE__', () => core);

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const convId = 'bbbbbbbb-2222-3333-4444-555555555555';
        const logDir = path.join(root, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), [
            JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Cold start active</USER_REQUEST>' }),
            JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 80000, cache_read_tokens: 120000, output_tokens: 4000 })
        ].join('\n'));

        const handlers = {};
        const winHandlers = {};
        const executed = [];
        const hub = {
            on: (ev, fn) => { handlers[ev] = fn; },
            once: () => {},
            getURL: () => 'http://127.0.0.1:4555/workspace',
            isDestroyed: () => false,
            executeJavaScript: (code) => { executed.push(code); return Promise.resolve(); }
        };
        new Function('win', 'hubContents', 'require', rendered)({ on: (ev, fn) => { winHandlers[ev] = fn; } }, hub, createRequire(import.meta.url));
        handlers['dom-ready']();
        const clientScript = executed[0];
        assert.ok(clientScript.includes('"sessionState":"loading"'), 'Bootstrap payload must start in loading state, not empty_new');

        // Run client script on cold-start DOM with <nav> + [contenteditable="true"] BEFORE messages hydrate
        const pollLogs = [];
        const refs = new Map();
        const makeEl = (tag) => {
            const el = {
                tagName: tag.toUpperCase(), id: '', className: '', style: {}, dataset: {},
                hidden: false, disabled: false, value: '', textContent: '', placeholder: '', title: '',
                children: [], parentElement: null, isConnected: false,
                classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
                setAttribute() {}, getAttribute: () => null, removeAttribute() {}, focus() {},
                contains: () => false, closest: () => null, matches: () => false,
                addEventListener() {}, removeEventListener() {},
                getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 20, right: 200, width: 200, height: 20 }),
                querySelector(sel) {
                    if (sel === '#ag-ctx-btn-label') return btnLabel;
                    const m = /\[data-r="([^"]+)"\]/.exec(sel);
                    if (m) {
                        if (!refs.has(m[1])) refs.set(m[1], makeEl('span'));
                        return refs.get(m[1]);
                    }
                    return makeEl('span');
                },
                querySelectorAll: () => [],
                appendChild(c) { c.parentElement = this; c.isConnected = true; this.children.push(c); return c; },
                removeChild(c) { c.parentElement = null; c.isConnected = false; },
                set innerHTML(_) {}, get innerHTML() { return ''; }
            };
            return el;
        };
        const btnLabel = makeEl('span');
        btnLabel.textContent = 'Ctx \u2014';
        const head = makeEl('head');
        const body = makeEl('body');
        const cluster = makeEl('div');
        const moreBtn = makeEl('button');
        cluster.appendChild(moreBtn);
        const navEl = makeEl('nav');
        const composerEl = makeEl('div');
        const mainEl = makeEl('main');
        mainEl.querySelector = (s) => (s.includes('contenteditable') ? composerEl : null);
        mainEl.querySelectorAll = () => [];

        const win = { location: { href: 'http://127.0.0.1:4555/workspace', pathname: '/workspace', hash: '' }, addEventListener() {}, innerWidth: 1280, innerHeight: 800 };
        const sandbox = {
            window: win,
            document: {
                head, body, activeElement: null, documentElement: { clientWidth: 1280, clientHeight: 800 }, hidden: false,
                addEventListener() {}, createElement: (t) => makeEl(t),
                getElementById: (id) => (id === 'root' ? { children: [navEl] } : null),
                querySelector: (sel) => {
                    if (sel === '[data-testid="titlebar-more-actions"]') return moreBtn;
                    if (sel === '[role="navigation"]') return navEl;
                    if (sel === '[role="main"]') return mainEl;
                    return null;
                },
                querySelectorAll: (sel) => (sel === '[contenteditable="true"]' ? [composerEl] : [])
            },
            console: { log: (m) => { if (String(m).startsWith('AG_CTX_POLL|')) pollLogs.push(String(m)); }, error() {} },
            MutationObserver: class { observe() {} disconnect() {} },
            setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
            requestAnimationFrame: (f) => f(), navigator: { userAgent: 'test', platform: 'Win32' },
            history: {}, getComputedStyle: () => ({ getPropertyValue: () => '' })
        };

        vm.runInNewContext(clientScript, sandbox);

        assert.equal(btnLabel.textContent, 'Ctx \u2014', 'First frame before setImmediate must NOT flash 0/1M · Ready');
        assert.notEqual(refs.get('phase')?.textContent, 'New', 'First frame phase must NOT falsely claim New');
        assert.ok(pollLogs.length >= 1, 'Initial mount should send AG_CTX_POLL');
        const initialPoll = JSON.parse(pollLogs[0].slice('AG_CTX_POLL|'.length));
        assert.equal(initialPoll.isNewSessionUi, false, 'Cold-start composer before message hydration must NOT emit isNewSessionUi: true');

        // Feed the cold-start poll into host console-message handler and verify active session is NOT suppressed
        handlers['console-message']({ message: pollLogs[0] });
        winHandlers['closed']?.();
        const lastExec = executed[executed.length - 1];
        const m = lastExec.match(/window\.__agCtxReceive\((\{[\s\S]*\})\);/);
        assert.ok(m, 'Host must push payload after cold-start poll');
        const payload = JSON.parse(m[1]);
        assert.equal(payload.sessionState, 'active', 'Active session must NOT be suppressed to empty_new on cold start');
        assert.equal(payload.analysis.activeTokens, 204000);
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('B6 regression: explicit nonexistent brainDir never falls back to live user folder', () => {
    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        // Put an active session in HOME/.gemini/antigravity/brain to prove fallback does NOT happen
        const convId = 'cccccccc-2222-3333-4444-555555555555';
        const logDir = path.join(root, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), [
            JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Live session</USER_REQUEST>' }),
            JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 0, output_tokens: 500 })
        ].join('\n'));

        const analyzer = createContextAnalyzer();
        const missingDir = path.join(root, 'does-not-exist-brain');
        assert.equal(analyzer.findBrainDir(missingDir), missingDir);

        const payload = analyzer.resolveContextPayload({ brainDir: missingDir, config: {} });
        assert.equal(payload.sessionState, 'no_sessions');
        assert.equal(payload.resolvedBy, 'none');
        assert.equal(payload.analysis, null);
        assert.deepEqual(payload.recentConversations, []);
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('B7 regression: silent-launch skips fastPath and upgrades stale Context Monitor payload hash even when patchedAsarStamp matches', async () => {
    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    try {
        const baseUtils = 'function loadHubWindowUrl() {}\nexports.createWindow = (win, url, hubContents) => {\n    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });\n    return win;\n};\n';
        const asarPath = await createSampleAsar(root, baseUtils, '2.39.0');
        patchAsar(asarPath, { ifNeeded: true, syncSidecar: false, homeDir: fakeHome, forceRegistry: true });

        // Tamper installed CTX payload hash to simulate stale source after git pull, while keeping patchedAsarStamp matching
        const staleDir = path.join(root, 'stale-src');
        asar.extractAll(asarPath, staleDir);
        const utilsFile = path.join(staleDir, 'dist', 'utils.js');
        const staleUtils = fs.readFileSync(utilsFile, 'utf8').replace(/AG_CTX_PAYLOAD_SHA256:\s*[0-9a-f]+/i, 'AG_CTX_PAYLOAD_SHA256: 0000000000000000');
        fs.writeFileSync(utilsFile, staleUtils);
        await asar.createPackage(staleDir, asarPath);

        const reg = readModsRegistry({ homeDir: fakeHome });
        reg.asarPath = asarPath;
        reg.patchedAsarStamp = computeAsarStamp(asarPath);
        writeModsRegistry(reg, { homeDir: fakeHome });

        assert.equal(getPatchStatus(asarPath).state, 'legacy_or_stale');

        const res = runSilentLaunch({
            checkOnly: true,
            homeDir: fakeHome,
            asarPath,
            isExeRunning: () => false,
            runPatchMod: (_mod, target) => JSON.stringify(patchAsar(target, { ifNeeded: true, syncSidecar: false, homeDir: fakeHome, forceRegistry: true }))
        });
        assert.equal(res.fastPath, false, 'Stale mod source hash must NOT take fastPath');
        assert.equal(res.patched, true, 'Stale mod source hash must trigger upgrade');
        assert.equal(getPatchStatus(asarPath).state, 'patched');

        const res2 = runSilentLaunch({ checkOnly: true, homeDir: fakeHome, asarPath, isExeRunning: () => false });
        assert.equal(res2.fastPath, true, 'Up-to-date mod source hash must take fastPath');
        assert.equal(res2.patched, false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Follow-up 2 regression: authenticated /workspace with settings <input type="password"> keeps Context Monitor UI mounted', () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const runtime = fs.readFileSync(path.join(repoRoot, 'src', 'runtime-patch.js'), 'utf8');
    const core = fs.readFileSync(path.join(repoRoot, 'src', 'context-core.cjs'), 'utf8');
    const rendered = runtime.replace('__CONTEXT_CORE__', () => core);

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const handlers = {};
        const winHandlers = {};
        const executed = [];
        const hub = {
            on: (ev, fn) => { handlers[ev] = fn; },
            once: () => {},
            getURL: () => 'http://127.0.0.1:4555/workspace',
            isDestroyed: () => false,
            executeJavaScript: (code) => { executed.push(code); return Promise.resolve(); }
        };
        new Function('win', 'hubContents', 'require', rendered)({ on: (ev, fn) => { winHandlers[ev] = fn; } }, hub, createRequire(import.meta.url));
        handlers['dom-ready']();
        winHandlers['closed']?.();
        const clientScript = executed[0];

        const makeEl = (tag) => {
            const el = {
                tagName: tag.toUpperCase(), id: '', className: '', style: {}, dataset: {},
                hidden: false, disabled: false, value: '', textContent: '', placeholder: '', title: '',
                children: [], parentElement: null, isConnected: false,
                classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
                setAttribute() {}, getAttribute: () => null, removeAttribute() {}, focus() {},
                contains: () => false, closest: () => null, matches: () => false,
                addEventListener() {}, removeEventListener() {},
                getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 20, right: 200, width: 200, height: 20 }),
                querySelector: () => makeEl('span'), querySelectorAll: () => [],
                appendChild(c) { c.parentElement = this; c.isConnected = true; this.children.push(c); return c; },
                removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; c.isConnected = false; },
                set innerHTML(_) {}, get innerHTML() { return ''; }
            };
            return el;
        };

        const head = makeEl('head');
        const body = makeEl('body');
        const cluster = makeEl('div');
        const moreBtn = makeEl('button');
        cluster.appendChild(moreBtn);
        const navEl = makeEl('nav');
        const pwSettingsNode = {
            tagName: 'INPUT',
            closest: () => null,
            matches: (sel) => /input\[type="password"/i.test(sel)
        };
        const loginFormNode = {
            tagName: 'FORM',
            closest: () => null,
            matches: (sel) => /form\[action\*="login"/i.test(sel)
        };
        let authNodes = [pwSettingsNode];

        const win = { location: { href: 'http://127.0.0.1:4555/workspace', pathname: '/workspace', hash: '' }, addEventListener() {}, innerWidth: 1280, innerHeight: 800 };
        const sandbox = {
            window: win,
            document: {
                head, body, activeElement: null, documentElement: { clientWidth: 1280, clientHeight: 800 }, hidden: false,
                addEventListener() {}, createElement: (t) => makeEl(t),
                getElementById: (id) => (id === 'root' ? { children: [navEl] } : (id === 'ag-ctx-drawer' ? body.children.find((c) => c.id === 'ag-ctx-drawer') || null : null)),
                querySelector: (sel) => {
                    if (sel === '[data-testid="titlebar-more-actions"]') return moreBtn;
                    if (sel === '[role="navigation"]') return navEl;
                    return null;
                },
                querySelectorAll: (sel) => (sel.includes('input[type="password"') ? authNodes : [])
            },
            console: { log() {}, error() {} },
            MutationObserver: class { observe() {} disconnect() {} },
            setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
            requestAnimationFrame: (f) => f(), navigator: { userAgent: 'test', platform: 'Win32' },
            history: {}, getComputedStyle: () => ({ getPropertyValue: () => '' })
        };

        vm.runInNewContext(clientScript, sandbox);
        assert.equal(cluster.children.some((c) => c.id === 'ag-ctx-toolbar-wrap'), true, 'Password input in settings modal on authenticated /workspace must NOT hide ctx button');

        authNodes = [loginFormNode, pwSettingsNode];
        win.__agCtxCheckRoute(true);
        assert.equal(cluster.children.some((c) => c.id === 'ag-ctx-toolbar-wrap'), false, 'Explicit login form on /workspace must still hide ctx button');
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Auto-patch hook regression: Electron ASAR EISDIR on fs.readFileSync(asarPath) never blocks spawn and errors are logged', async () => {
    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    const resourcesDir = path.join(root, 'AntigravityApp', 'resources');
    const localAppData = path.join(root, 'localappdata');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(resourcesDir, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });

    const baseUtils = 'function loadHubWindowUrl() {}\nexports.createWindow = (win, url, hubContents) => {\n    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });\n    return win;\n};\n';
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    const prevLocal = process.env.LOCALAPPDATA;

    try {
        const asarPath = await createSampleAsar(resourcesDir, baseUtils, '2.39.0');
        patchAsar(asarPath, { ifNeeded: true, syncSidecar: false, homeDir: fakeHome, forceRegistry: true });
        const patchedUtils = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
        const expectedHash = sha256File(asarPath);

        process.env.HOME = fakeHome;
        process.env.USERPROFILE = fakeHome;
        process.env.LOCALAPPDATA = localAppData;

        const runAsarHookCase = async ({
            provideOriginalFs = true,
            honorNoAsar = true,
            withPendingFile = true,
            triggerEvent = 'before-quit-for-update',
            spawnThrows = false,
            emitAsyncSpawnError = false
        }) => {
            delete globalThis.__agAutoPatchHookInstalled;
            delete globalThis.__agAutoPatchSpawned;
            delete process.noAsar;

            const logPath = getLogPath(fakeHome);
            try { fs.rmSync(logPath, { force: true }); } catch {}

            const pendingDir = path.join(localAppData, 'antigravity-updater', 'pending');
            fs.rmSync(pendingDir, { recursive: true, force: true });
            if (withPendingFile) {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), 'fake-installer');
            }

            const appHandlers = {};
            const updaterHandlers = {};
            const spawns = [];
            const consoleErrors = [];
            const realReq = createRequire(import.meta.url);
            const realFs = realReq('fs');
            const asarWrappedFs = new Proxy(realFs, {
                get(target, prop, receiver) {
                    if (prop === 'readFileSync') {
                        return (p, ...rest) => {
                            if (/\.asar$/i.test(String(p)) && !(honorNoAsar && process.noAsar)) {
                                const err = new Error(`EISDIR: illegal operation on a directory, read '${p}'`);
                                err.code = 'EISDIR';
                                throw err;
                            }
                            return target.readFileSync(p, ...rest);
                        };
                    }
                    const val = Reflect.get(target, prop, receiver);
                    return typeof val === 'function' ? val.bind(target) : val;
                }
            });

            const mockReq = (id) => {
                if (id === 'fs') return asarWrappedFs;
                if (id === 'original-fs') {
                    if (provideOriginalFs) return realFs;
                    const err = new Error("Cannot find module 'original-fs'");
                    err.code = 'MODULE_NOT_FOUND';
                    throw err;
                }
                if (id === 'electron') {
                    return {
                        app: {
                            isPackaged: true,
                            getVersion: () => '2.39.0',
                            on: (ev, fn) => { (appHandlers[ev] = appHandlers[ev] || []).push(fn); }
                        },
                        autoUpdater: {
                            on: (ev, fn) => { (updaterHandlers[ev] = updaterHandlers[ev] || []).push(fn); }
                        }
                    };
                }
                if (id === 'child_process') {
                    return {
                        spawn: (cmd, args, opts) => {
                            if (spawnThrows) {
                                const err = new Error('spawn ENOENT');
                                err.code = 'ENOENT';
                                throw err;
                            }
                            const listeners = {};
                            const rec = { cmd, args, opts, unrefCalled: false };
                            spawns.push(rec);
                            const child = {
                                unref: () => { rec.unrefCalled = true; },
                                on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); }
                            };
                            if (emitAsyncSpawnError) {
                                queueMicrotask(() => {
                                    const err = new Error('spawn EACCES');
                                    err.code = 'EACCES';
                                    for (const fn of listeners.error || []) fn(err);
                                });
                            }
                            return child;
                        }
                    };
                }
                return realReq(id);
            };

            const origConsoleError = console.error;
            console.error = (...a) => { consoleErrors.push(a.map(String).join(' ')); };
            try {
                const mod = { exports: {} };
                const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
                new Function('module', 'exports', 'require', '__dirname', patchedUtils)(mod, mod.exports, mockReq, srcDir);
                const wc = { on() {}, once() {}, getURL: () => 'http://127.0.0.1:4555/', isDestroyed: () => false, executeJavaScript: () => Promise.resolve() };
                mod.exports.createWindow({ loadURL() {}, on() {} }, 'http://127.0.0.1:4555/', wc);

                if (triggerEvent === 'before-quit-for-update') {
                    for (const fn of updaterHandlers['before-quit-for-update'] || []) fn();
                    for (const fn of appHandlers['will-quit'] || []) fn();
                } else {
                    for (const fn of appHandlers['will-quit'] || []) fn();
                }
                if (emitAsyncSpawnError) {
                    await new Promise((resolve) => setImmediate(resolve));
                }
            } finally {
                console.error = origConsoleError;
            }

            return {
                spawns,
                consoleErrors,
                logText: fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '',
                noAsarAfter: process.noAsar
            };
        };

        // 1. Packaged Electron simulation: fs.readFileSync(asarPath) throws EISDIR, original-fs available
        const c1 = await runAsarHookCase({ provideOriginalFs: true, honorNoAsar: true, triggerEvent: 'before-quit-for-update' });
        assert.equal(c1.spawns.length, 1, 'Must spawn repatcher via original-fs even when fs.readFileSync throws EISDIR');
        assert.equal(c1.spawns[0].opts.detached, true);
        assert.equal(c1.spawns[0].opts.windowsHide, true);
        assert.equal(c1.spawns[0].opts.stdio, 'ignore');
        assert.equal(c1.spawns[0].unrefCalled, true);
        assert.equal(c1.spawns[0].args[c1.spawns[0].args.indexOf('--prev-hash') + 1], expectedHash);
        assert.equal(c1.spawns[0].args[c1.spawns[0].args.indexOf('--prev-version') + 1], '2.39.0');
        assert.equal(c1.spawns[0].args[c1.spawns[0].args.indexOf('--reason') + 1], 'before-quit-for-update');
        assert.equal(c1.noAsarAfter, undefined);
        assert.ok(c1.logText.includes('"event":"HOOK_SPAWNED"'));

        // 2. Fallback without original-fs: process.noAsar is toggled around readFileSync and restored
        const c2 = await runAsarHookCase({ provideOriginalFs: false, honorNoAsar: true, triggerEvent: 'will-quit', withPendingFile: true });
        assert.equal(c2.spawns.length, 1, 'Must spawn repatcher via process.noAsar fallback on will-quit-pending');
        assert.equal(c2.spawns[0].args[c2.spawns[0].args.indexOf('--prev-hash') + 1], expectedHash);
        assert.equal(c2.spawns[0].args[c2.spawns[0].args.indexOf('--reason') + 1], 'will-quit-pending');
        assert.equal(c2.noAsarAfter, undefined, 'process.noAsar must be restored after read');

        // 2b. Normal will-quit without pending installer still does not spawn
        const c2b = await runAsarHookCase({ provideOriginalFs: true, honorNoAsar: true, triggerEvent: 'will-quit', withPendingFile: false });
        assert.equal(c2b.spawns.length, 0, 'Normal will-quit without pending files must not spawn');

        // 3. Worst-case unconditional EISDIR (no original-fs and noAsar ignored): hash failure is logged and NEVER blocks spawn
        const c3 = await runAsarHookCase({ provideOriginalFs: false, honorNoAsar: false, triggerEvent: 'before-quit-for-update' });
        assert.equal(c3.spawns.length, 1, 'Hash read EISDIR failure must NEVER block childProcess.spawn');
        assert.equal(c3.spawns[0].args[c3.spawns[0].args.indexOf('--prev-hash') + 1], '');
        assert.equal(c3.spawns[0].args[c3.spawns[0].args.indexOf('--prev-version') + 1], '2.39.0');
        assert.equal(c3.noAsarAfter, undefined, 'process.noAsar must still be restored when readFileSync throws');
        assert.ok(c3.logText.includes('"event":"HOOK_HASH_ERROR"') && c3.logText.includes('EISDIR'));
        assert.ok(c3.logText.includes('"event":"HOOK_SPAWNED"'));
        assert.ok(c3.consoleErrors.some((m) => m.includes('HOOK_HASH_ERROR') && m.includes('EISDIR')));

        // 4. Synchronous spawn failure must be logged (never silently swallowed) and must not crash quit
        const c4 = await runAsarHookCase({ provideOriginalFs: true, honorNoAsar: true, spawnThrows: true, triggerEvent: 'before-quit-for-update' });
        assert.equal(c4.spawns.length, 0);
        assert.ok(c4.logText.includes('"event":"HOOK_TRIGGER_ERROR"') && c4.logText.includes('ENOENT'));
        assert.ok(c4.consoleErrors.some((m) => m.includes('HOOK_TRIGGER_ERROR') && m.includes('ENOENT')));

        // 5. Async child 'error' event must be logged without throwing uncaught error
        const c5 = await runAsarHookCase({ provideOriginalFs: true, honorNoAsar: true, emitAsyncSpawnError: true, triggerEvent: 'before-quit-for-update' });
        assert.equal(c5.spawns.length, 1);
        assert.ok(c5.logText.includes('"event":"HOOK_SPAWN_ERROR"') && c5.logText.includes('EACCES'));
        assert.ok(c5.consoleErrors.some((m) => m.includes('HOOK_SPAWN_ERROR') && m.includes('EACCES')));
    } finally {
        delete globalThis.__agAutoPatchHookInstalled;
        delete globalThis.__agAutoPatchSpawned;
        delete process.noAsar;
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        process.env.LOCALAPPDATA = prevLocal;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('B8 regression: Context Monitor drawer closes on header removal and re-anchors coordinates on header remount', () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const runtime = fs.readFileSync(path.join(repoRoot, 'src', 'runtime-patch.js'), 'utf8');
    const core = fs.readFileSync(path.join(repoRoot, 'src', 'context-core.cjs'), 'utf8');
    const rendered = runtime.replace('__CONTEXT_CORE__', () => core);

    let clientScript = '';
    const handlers = {};
    const hub = {
        on: (ev, fn) => { handlers[ev] = fn; },
        once: () => {},
        getURL: () => 'http://127.0.0.1:4555/workspace',
        isDestroyed: () => false,
        executeJavaScript: (code) => { if (!clientScript) clientScript = code; return Promise.resolve(); }
    };
    const winHandlers = {};
    const win = { on: (ev, fn) => { winHandlers[ev] = fn; } };
    new Function('win', 'hubContents', 'require', rendered)(win, hub, createRequire(import.meta.url));
    handlers['dom-ready']();
    winHandlers['closed']?.();

    let btnRect = { bottom: 44, right: 1200, top: 16, left: 1100, width: 100 };
    const mutCallbacks = [];
    const makeEl = (tag) => {
        const attrs = new Map();
        const classes = new Set();
        const listeners = new Map();
        const children = [];
        let inner = '';
        const el = {
            tagName: tag.toUpperCase(),
            nodeType: 1,
            id: '',
            style: {},
            dataset: {},
            hidden: false,
            disabled: false,
            value: '',
            textContent: '',
            children,
            parentElement: null,
            parentNode: null,
            classList: {
                add: (...c) => c.forEach((x) => classes.add(x)),
                remove: (...c) => c.forEach((x) => classes.delete(x)),
                toggle: (c, f) => (f === undefined ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) : (f ? (classes.add(c), true) : (classes.delete(c), false))),
                contains: (c) => classes.has(c)
            },
            set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((x) => classes.add(x)); },
            get className() { return [...classes].join(' '); },
            get isConnected() {
                let cur = el;
                while (cur) {
                    if (cur === docRoot) return true;
                    cur = cur.parentElement;
                }
                return false;
            },
            set innerHTML(v) { inner = String(v); },
            get innerHTML() { return inner; },
            setAttribute: (k, v) => { attrs.set(k, String(v)); if (k === 'id') el.id = String(v); },
            getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
            removeAttribute: (k) => attrs.delete(k),
            appendChild: (c) => {
                if (c.parentElement) {
                    const idx = c.parentElement.children.indexOf(c);
                    if (idx !== -1) c.parentElement.children.splice(idx, 1);
                }
                c.parentElement = el;
                c.parentNode = el;
                children.push(c);
                return c;
            },
            removeChild: (c) => {
                const idx = children.indexOf(c);
                if (idx !== -1) children.splice(idx, 1);
                c.parentElement = null;
                c.parentNode = null;
                return c;
            },
            addEventListener: (ev, fn) => { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); },
            removeEventListener: () => {},
            dispatch: (ev, eObj = {}) => { for (const fn of (listeners.get(ev) || [])) fn(eObj); },
            querySelector: (sel) => {
                if (el.id === 'ag-ctx-toolbar-wrap') {
                    if (sel === '#ag-ctx-toolbar-btn') return btnEl;
                    if (sel === '#ag-ctx-btn-label') return labelEl;
                    if (sel === '#ag-ctx-dot') return dotEl;
                    if (sel === '#ag-ctx-gauge-arc') return arcEl;
                }
                if (sel.startsWith('[data-r="')) {
                    const key = sel.slice(9, -2);
                    return dataRefs.get(key) || dataRefs.set(key, makeEl('div')).get(key);
                }
                if (sel.startsWith('.cm-cb-')) return makeEl('div');
                return makeEl('div');
            },
            querySelectorAll: () => [],
            closest: () => null,
            contains: (t) => t === el,
            focus: () => {},
            getBoundingClientRect: () => btnRect
        };
        return el;
    };

    const docRoot = makeEl('html');
    const head = makeEl('head');
    const body = makeEl('body');
    const rootEl = makeEl('div');
    rootEl.id = 'root';
    docRoot.appendChild(head);
    docRoot.appendChild(body);
    body.appendChild(rootEl);

    const dataRefs = new Map();
    const btnEl = makeEl('button');
    btnEl.id = 'ag-ctx-toolbar-btn';
    const labelEl = makeEl('span');
    const dotEl = makeEl('i');
    const arcEl = makeEl('circle');

    let cluster = makeEl('div');
    let moreBtn = makeEl('button');
    cluster.appendChild(moreBtn);
    rootEl.appendChild(cluster);
    const convView = makeEl('div');
    rootEl.appendChild(convView);

    const winListeners = new Map();
    const docListeners = new Map();
    const winObj = {
        location: { href: 'http://127.0.0.1:4555/workspace', pathname: '/workspace', hash: '' },
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: (ev, fn) => { (winListeners.get(ev) || winListeners.set(ev, []).get(ev)).push(fn); },
        removeEventListener: () => {},
        dispatchEvent: (ev) => { for (const fn of (winListeners.get(ev.type) || [])) fn(ev); },
        matchMedia: () => ({ matches: false, addEventListener() {} })
    };

    let clusterPresent = true;
    const sandbox = {
        window: winObj,
        document: {
            documentElement: docRoot,
            head,
            body,
            hidden: false,
            activeElement: null,
            createElement: (tag) => makeEl(tag),
            addEventListener: (ev, fn, cap) => { (docListeners.get(ev) || docListeners.set(ev, []).get(ev)).push({ fn, cap: Boolean(cap) }); },
            removeEventListener: () => {},
            getElementById: (id) => {
                if (id === 'root') return rootEl;
                if (id === 'ag-ctx-drawer') return body.children.find((c) => c.id === 'ag-ctx-drawer') || null;
                if (id === 'ag-ctx-ui-css') return head.children.find((c) => c.id === 'ag-ctx-ui-css') || null;
                return null;
            },
            querySelector: (sel) => {
                if (sel === '[data-testid="titlebar-more-actions"]') return clusterPresent ? moreBtn : null;
                if (sel === '[data-testid="conversation-view"]') return convView;
                return null;
            },
            querySelectorAll: () => []
        },
        console: { log() {}, error() {} },
        MutationObserver: class {
            constructor(cb) { this.cb = cb; }
            observe() { mutCallbacks.push(this.cb); }
            disconnect() {}
        },
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
        setInterval: () => 1,
        clearInterval() {},
        setTimeout: () => 1,
        clearTimeout() {},
        requestAnimationFrame: (fn) => fn(),
        navigator: { userAgent: 'test', platform: 'Win32' },
        history: { pushState() {}, replaceState() {} },
        getComputedStyle: () => ({ getPropertyValue: () => '' })
    };

    vm.runInNewContext(clientScript, sandbox);
    const drawer = body.children.find((c) => c.id === 'ag-ctx-drawer');
    const wrap = cluster.children.find((c) => c.id === 'ag-ctx-toolbar-wrap');
    assert.ok(drawer && wrap, 'Initial drawer and wrap must mount');

    // Open drawer at initial rect (bottom: 44 -> top: 50px)
    btnEl.dispatch('click', { stopPropagation() {} });
    assert.equal(drawer.classList.contains('open'), true);
    assert.equal(drawer.style.top, '50px');

    // 1. Remove header/cluster -> open drawer MUST close cleanly
    rootEl.removeChild(cluster);
    clusterPresent = false;
    for (const cb of mutCallbacks) cb([]);
    assert.equal(drawer.classList.contains('open'), false, 'Open Context Monitor drawer must close after header removal');

    // 2. Remount header at new position, reopen drawer, then swap header to new rect -> drawer MUST re-anchor
    cluster = makeEl('div');
    moreBtn = makeEl('button');
    cluster.appendChild(moreBtn);
    rootEl.appendChild(cluster);
    clusterPresent = true;
    btnRect = { bottom: 116, right: 1150, top: 88, left: 1050, width: 100 };
    for (const cb of mutCallbacks) cb([]);
    assert.equal(wrap.parentElement, cluster);

    btnEl.dispatch('click', { stopPropagation() {} });
    assert.equal(drawer.classList.contains('open'), true);
    assert.equal(drawer.style.top, '122px');

    // Swap header synchronously to a new cluster with shifted rect (bottom: 176, right: 1000)
    rootEl.removeChild(cluster);
    cluster = makeEl('div');
    moreBtn = makeEl('button');
    cluster.appendChild(moreBtn);
    rootEl.appendChild(cluster);
    btnRect = { bottom: 176, right: 1000, top: 148, left: 900, width: 100 };
    for (const cb of mutCallbacks) cb([]);
    assert.equal(drawer.classList.contains('open'), true, 'Drawer stays open across synchronous header remount');
    assert.equal(drawer.style.top, '182px', 'Drawer top must recalculate after header remount');
    assert.equal(drawer.style.right, '280px', 'Drawer right must recalculate after header remount');
});

test('B10 regression: corrupt or empty transcript.jsonl degrades to explicit error/empty state and incomplete payloads never throw', () => {
    const root = tmpDir();
    try {
        const brainDir = path.join(root, 'brain');
        const corruptConv = '11111111-1111-4111-8111-111111111111';
        const emptyConv = '22222222-2222-4222-8222-222222222222';
        for (const [id, raw] of [[corruptConv, '{broken json\n<<<corrupt>>>\n'], [emptyConv, '  \n\t\n']]) {
            const logDir = path.join(brainDir, id, '.system_generated', 'logs');
            fs.mkdirSync(logDir, { recursive: true });
            fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), raw, 'utf8');
        }

        const corruptTextRes = analyzeTranscriptText('{broken json\n12345\n[]\n');
        assert.equal(corruptTextRes.transcriptStatus, 'corrupt');
        assert.equal(corruptTextRes.validTranscript, false);
        assert.equal(corruptTextRes.totalSteps, 0);
        assert.equal(corruptTextRes.title, '');

        const emptyTextRes = analyzeTranscriptText('   \n\n');
        assert.equal(emptyTextRes.transcriptStatus, 'empty');
        assert.equal(emptyTextRes.validTranscript, false);
        assert.equal(emptyTextRes.totalSteps, 0);

        assert.equal(analyzeConversationDir(corruptConv, { brainDir }), null, 'Corrupt transcript must not invent an active analysis');
        assert.equal(analyzeConversationDir(emptyConv, { brainDir }), null, 'Empty transcript must not invent an active analysis');

        const analyzer = createContextAnalyzer({ fs, path, os });
        assert.equal(analyzer.listRecentConversations({ brainDir }).length, 0, 'Corrupt/empty transcripts must not appear as active recent sessions');

        const corruptPayload = resolveContextPayload({ brainDir, rendererConvId: corruptConv });
        assert.equal(corruptPayload.sessionState, 'error');
        assert.equal(corruptPayload.analysis, null);
        assert.ok(corruptPayload.error && corruptPayload.error.toLowerCase().includes('corrupt'));

        const emptyPayload = resolveContextPayload({ brainDir, rendererConvId: emptyConv });
        assert.equal(emptyPayload.sessionState, 'empty_new');
        assert.equal(emptyPayload.analysis, null);

        // Fallback when only corrupt transcripts exist in brainDir -> explicit error state, not active
        const fallbackPayload = resolveContextPayload({ brainDir });
        assert.equal(fallbackPayload.sessionState, 'error');
        assert.equal(fallbackPayload.analysis, null);

        // Shared UI kit createMonitorView must never throw TypeError on null/empty/partial payloads
        const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
        const appJs = fs.readFileSync(path.join(repoRoot, 'sidecar', 'sidecars', 'panel', 'app.js'), 'utf8');
        const kitJs = appJs.slice(appJs.indexOf('const CM_SAFE_MODEL_RE'), appJs.indexOf('/* Sidecar bootstrap */'));

        const makeEl = () => {
            const attrs = new Map();
            const classes = new Set();
            const el = {
                tagName: 'DIV',
                nodeType: 1,
                style: {},
                dataset: {},
                hidden: false,
                disabled: false,
                value: '',
                textContent: '',
                innerHTML: '',
                title: '',
                placeholder: '',
                scrollTop: 0,
                classList: {
                    add: (...c) => c.forEach((x) => classes.add(x)),
                    remove: (...c) => c.forEach((x) => classes.delete(x)),
                    toggle: (c, f) => (f ? classes.add(c) : classes.delete(c)),
                    contains: (c) => classes.has(c)
                },
                set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((x) => classes.add(x)); },
                get className() { return [...classes].join(' '); },
                setAttribute: (k, v) => attrs.set(k, String(v)),
                getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
                removeAttribute: (k) => attrs.delete(k),
                addEventListener: () => {},
                removeEventListener: () => {},
                querySelector: (sel) => {
                    if (sel.startsWith('[data-r="')) {
                        const key = sel.slice(9, -2);
                        return refs.get(key) || refs.set(key, makeEl()).get(key);
                    }
                    return makeEl();
                },
                querySelectorAll: () => [],
                contains: () => false,
                closest: () => null,
                focus: () => {},
                getBoundingClientRect: () => ({ top: 0, bottom: 20, left: 0, right: 100, width: 100 })
            };
            return el;
        };
        const refs = new Map();
        const rootEl = makeEl();
        const renders = [];
        const kitCtx = {
            window: { innerWidth: 1200, innerHeight: 800, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }) },
            document: { documentElement: { clientWidth: 1200, clientHeight: 800 }, activeElement: null, addEventListener() {}, removeEventListener() {}, createElement: makeEl },
            navigator: {},
            setTimeout, clearTimeout,
            requestAnimationFrame: (fn) => fn()
        };
        const createMonitorView = vm.runInNewContext(`${kitJs}\ncreateMonitorView;`, kitCtx);
        const view = createMonitorView(rootEl, {
            saveConfig() {},
            refresh() {},
            onRender: (r) => renders.push(r)
        });

        const incompletePayloads = [
            null,
            undefined,
            {},
            { sessionState: 'active', analysis: {} },
            { sessionState: 'active', analysis: { activeModel: null, activeTokens: 1234 } },
            { sessionState: 'error', error: 'Transcript file is corrupt (no valid JSONL steps).', analysis: null },
            { sessionState: 'no_sessions', recentConversations: [null, {}, { conversationId: 'abc12345' }], discoveredModels: [null, {}, { id: 'm1' }] },
            {
                sessionState: 'active',
                analysis: {
                    activeModel: { displayName: 'Partial Model', contextLimit: 200000 },
                    compactionHistory: [null, { stepIndex: 1 }],
                    handoffMatrix: [null, { tierLabel: '128k', status: 'SAFE' }],
                    categories: [null, { label: 'Messages', tokens: 500, pct: 10 }],
                    subagents: [null, { role: 'Helper' }],
                    modelHistory: [null, { displayName: 'A' }, { displayName: 'B' }]
                }
            }
        ];

        for (const payload of incompletePayloads) {
            assert.doesNotThrow(() => view.update(payload));
        }
        assert.equal(renders[0].tone, 'bad', 'Null payload must degrade to explicit error tone');
        assert.ok(renders[0].label.includes('Error'), 'Null payload must render explicit Error label');
        assert.equal(renders[3].tone, 'bad', 'Incomplete analysis: {} must degrade to explicit error state');
        assert.equal(renders[5].tone, 'bad', 'Explicit corrupt transcript payload must render error state');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('B13 regression: console-message parser handles details-only, details+extra-arg, and legacy multi-arg forms', () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const runtime = fs.readFileSync(path.join(repoRoot, 'src', 'runtime-patch.js'), 'utf8');
    const core = fs.readFileSync(path.join(repoRoot, 'src', 'context-core.cjs'), 'utf8');
    const rendered = runtime.replace('__CONTEXT_CORE__', () => core);

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const cfgPath = path.join(root, '.antigravity-context-monitor.json');

        const cases = [
            ['details_only', 76, (msg) => [{ message: msg }]],
            ['details_plus_extra', 82, (msg) => [{ message: msg }, 'extra_electron_arg']],
            ['legacy_multi_arg', 88, (msg) => [{}, 1, msg, 42, 'renderer.js']]
        ];

        for (const [label, pct, makeArgs] of cases) {
            fs.rmSync(cfgPath, { force: true });
            const handlers = {};
            const executed = [];
            const hub = {
                on: (ev, fn) => { handlers[ev] = fn; },
                once: () => {},
                getURL: () => 'http://127.0.0.1:4555/workspace',
                isDestroyed: () => false,
                executeJavaScript: (js) => { executed.push(js); return Promise.resolve(); }
            };
            new Function('win', 'hubContents', 'require', rendered)({ on() {} }, hub, createRequire(import.meta.url));
            handlers['console-message'](...makeArgs(`AG_CTX_SAVE|${JSON.stringify({ compactWarnPct: pct })}`));
            assert.equal(fs.existsSync(cfgPath), true, `${label}: AG_CTX_SAVE must persist config`);
            const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            assert.equal(saved.compactWarnPct, pct, `${label}: saved compactWarnPct must match`);

            handlers['console-message'](...makeArgs(`AG_CTX_POLL|${JSON.stringify({ detectedConvId: '', isNewSessionUi: true })}`));
            assert.ok(executed.length >= 1, `${label}: AG_CTX_POLL must trigger payload push`);
        }
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('B14 & B15 regression: pre-write snapshot rollback preserves sibling RTL on write failure and reports CRITICAL when rollback fails', async () => {
    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const origCopy = fs.copyFileSync;
    try {
        const rtlSibling = '/* ANTIGRAVITY PERSIAN RTL v1.5 */\n(() => {})(win);\n/* END ANTIGRAVITY PERSIAN RTL */\n';
        const baseUtils = `exports.createWindow = (win, url) => {\n${rtlSibling}void loadHubWindowUrl(win, url, { skipBootstrapMint });\n};\n`;
        const asarPath = await createSampleAsar(root, baseUtils, '2.40.0');

        // 1. Write fails midway with sibling RTL present -> rollback from pre-write snapshot preserves RTL intact
        let armed = true;
        fs.copyFileSync = function (src, dest, ...rest) {
            if (armed && path.resolve(dest) === path.resolve(asarPath) && path.basename(src).includes('.tmp-')) {
                armed = false;
                fs.writeFileSync(dest, 'PARTIAL_CORRUPT_WRITE');
                const e = new Error('Simulated EIO partial write');
                e.code = 'EIO';
                throw e;
            }
            return origCopy.call(this, src, dest, ...rest);
        };

        let caught1 = null;
        try {
            patchAsar(asarPath, { syncSidecar: false, homeDir: fakeHome, forceRegistry: true });
        } catch (err) {
            caught1 = err;
        } finally {
            fs.copyFileSync = origCopy;
        }

        assert.ok(caught1 instanceof PatchError);
        assert.ok(caught1.causeText.includes('pre-write snapshot') && caught1.causeText.includes('sibling mod preserved'));
        const stAfter1 = getPatchStatus(asarPath);
        assert.equal(stAfter1.state, 'unpatched', 'Context Monitor must remain unpatched after rollback');
        assert.equal(stAfter1.rtlPresent, true, 'Sibling RTL mod MUST be preserved after write-failure rollback');

        // 2. Both write AND rollback fail -> must report CRITICAL with preserved pre-write snapshot path
        fs.copyFileSync = function (src, dest, ...rest) {
            if (path.resolve(dest) === path.resolve(asarPath) && (path.basename(src).includes('.tmp-') || path.basename(src).includes('.prewrite-'))) {
                const e = new Error('Simulated persistent EIO');
                e.code = 'EIO';
                throw e;
            }
            return origCopy.call(this, src, dest, ...rest);
        };

        let caught2 = null;
        try {
            patchAsar(asarPath, { syncSidecar: false, homeDir: fakeHome, forceRegistry: true });
        } catch (err) {
            caught2 = err;
        } finally {
            fs.copyFileSync = origCopy;
        }

        assert.ok(caught2 instanceof PatchError);
        assert.ok(caught2.fix.includes('CRITICAL:'), 'Must surface CRITICAL message when rollback fails');
        assert.ok(caught2.fix.includes('.prewrite-'), 'CRITICAL recovery fix must reference preserved pre-write snapshot');

        // 3. Verify settled 6-file public launcher inventory (no old single-mod names, no parent-folder delegation)
        const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
        const settledLaunchers = [
            'Launch-All-Antigravity-Mods.bat',
            'Diagnose-All-Antigravity-Mods.bat',
            'Restore-All-Antigravity-Mods.bat',
            'Enable-AutoPatch.bat',
            'Disable-AutoPatch.bat',
            'launch-all-antigravity-mods.ps1'
        ];
        for (const file of settledLaunchers) {
            assert.equal(fs.existsSync(path.join(repoRoot, file)), true, `Expected launcher ${file}`);
        }
        const staleLaunchers = [
            'Launch-Antigravity-Context.bat',
            'Diagnose-Antigravity-Context.bat',
            'Restore-Antigravity-Context.bat',
            'Enable-AutoPatch-Context.bat',
            'Disable-AutoPatch-Context.bat',
            'launch-antigravity-context.ps1',
            'Launch-Antigravity-RTL.bat',
            'Diagnose-Antigravity-RTL.bat',
            'Restore-Antigravity-Original.bat',
            'Enable-AutoPatch-RTL.bat',
            'Disable-AutoPatch-RTL.bat',
            'launch-antigravity.ps1',
            'launch-all-mods.ps1'
        ];
        for (const file of staleLaunchers) {
            assert.equal(fs.existsSync(path.join(repoRoot, file)), false, `Stale launcher ${file} must be removed`);
        }
        const ps1Src = fs.readFileSync(path.join(repoRoot, 'launch-all-antigravity-mods.ps1'), 'utf8');
        assert.equal(/parentLauncher|[A-Z]:(?:\\|\/)+Users(?:\\|\/)+[^\s\\/'"]+/i.test(ps1Src), false, 'Launcher must not delegate to parent folder or hardcode user-profile paths');

        // 4. Executable PowerShell regression tests for sibling discovery, standalone mode, both-mod order, and Node/@electron/asar checks
        if (process.platform === 'win32') {
            const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
            const launcherSrc = path.join(repoRoot, 'launch-all-antigravity-mods.ps1');

            const makeStubMod = (dir, { modName, order, logFile, stateFile, hasAsar = true, withLauncher = true }) => {
                fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
                fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: modName, version: '1.0.0' }));
                if (hasAsar) {
                    fs.mkdirSync(path.join(dir, 'node_modules', '@electron', 'asar'), { recursive: true });
                    fs.writeFileSync(path.join(dir, 'node_modules', '@electron', 'asar', 'package.json'), '{"name":"@electron/asar"}');
                }
                if (withLauncher) {
                    fs.copyFileSync(launcherSrc, path.join(dir, 'launch-all-antigravity-mods.ps1'));
                }
                const stubCode = [
                    `import fs from 'node:fs';`,
                    `export const MOD_NAME = ${JSON.stringify(modName)};`,
                    `export const MOD_ORDER = ${Number(order)};`,
                    `const logFile = ${JSON.stringify(logFile)};`,
                    `const stateFile = ${JSON.stringify(stateFile)};`,
                    `const args = process.argv.slice(2);`,
                    `const cmd = args[0] || '';`,
                    `const pathIdx = args.indexOf('--path');`,
                    `const asarPath = pathIdx >= 0 ? args[pathIdx + 1] : '';`,
                    `const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {});`,
                    `const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));`,
                    `const record = (action) => fs.appendFileSync(logFile, JSON.stringify({ mod: MOD_NAME, order: MOD_ORDER, action, args }) + '\\n');`,
                    `if (cmd === 'status') {`,
                    `  const st = readState();`,
                    `  const cur = st[MOD_NAME] || { state: 'unpatched', needsUpgrade: false };`,
                    `  console.log(JSON.stringify({ exists: Boolean(asarPath && fs.existsSync(asarPath)), asarPath, appVersion: '2.40.0', state: cur.state, needsUpgrade: Boolean(cur.needsUpgrade), backupState: 'clean', running: false }));`,
                    `  process.exit(0);`,
                    `}`,
                    `if (cmd === 'doctor') { record('doctor'); console.log('DOCTOR_OK ' + MOD_NAME); process.exit(0); }`,
                    `if (cmd === 'patch') { const st = readState(); st[MOD_NAME] = { state: 'patched', needsUpgrade: false }; writeState(st); record('patch'); process.exit(0); }`,
                    `if (cmd === 'restore') { const st = readState(); st[MOD_NAME] = { state: 'unpatched', needsUpgrade: false }; writeState(st); record('restore'); process.exit(0); }`,
                    `if (cmd === 'autopatch') { record('autopatch:' + (args[1] || '')); process.exit(0); }`,
                    `process.exit(0);`
                ].join('\n');
                fs.writeFileSync(path.join(dir, 'src', 'patcher.mjs'), stubCode, 'utf8');
            };

            const runPs = (scriptPath, extraArgs = [], envOverrides = null) => {
                let env = process.env;
                if (envOverrides) {
                    env = { ...process.env };
                    for (const [k, v] of Object.entries(envOverrides)) {
                        for (const existing of Object.keys(env)) {
                            if (existing.toLowerCase() === k.toLowerCase()) delete env[existing];
                        }
                        env[k] = v;
                    }
                }
                return spawnSync(
                    psExe,
                    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...extraArgs],
                    { encoding: 'utf8', env }
                );
            };

            const readCalls = (logFile) => (
                fs.existsSync(logFile)
                    ? fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
                    : []
            );

            const installDir = path.join(root, 'fake-ag');
            fs.mkdirSync(path.join(installDir, 'resources'), { recursive: true });
            const fakeAsar = path.join(installDir, 'resources', 'app.asar');
            fs.writeFileSync(fakeAsar, 'stub-asar');
            fs.writeFileSync(path.join(installDir, 'Antigravity.exe'), 'stub-exe');

            // 4a. Standalone (no sibling): all 5 actions operate strictly on own mod
            const soloRoot = path.join(root, 'solo');
            const soloCtx = path.join(soloRoot, 'antigravity-context-monitor');
            const soloLog = path.join(soloRoot, 'calls.jsonl');
            const soloState = path.join(soloRoot, 'state.json');
            makeStubMod(soloCtx, { modName: 'antigravity-context-monitor', order: 20, logFile: soloLog, stateFile: soloState });
            const soloPs1 = path.join(soloCtx, 'launch-all-antigravity-mods.ps1');

            for (const args of [
                ['-Action', 'doctor', '-AsarPath', fakeAsar],
                ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch'],
                ['-Action', 'enable-autopatch', '-AsarPath', fakeAsar, '--with-logon-task'],
                ['-Action', 'disable-autopatch', '-AsarPath', fakeAsar],
                ['-Action', 'restore', '-AsarPath', fakeAsar]
            ]) {
                const res = runPs(soloPs1, args);
                assert.equal(res.status, 0, `Standalone ${args.join(' ')} failed: ${res.stdout}\n${res.stderr}`);
            }
            const soloCalls = readCalls(soloLog);
            assert.deepEqual(
                soloCalls.map((c) => `${c.mod}:${c.action}`),
                [
                    'antigravity-context-monitor:doctor',
                    'antigravity-context-monitor:patch',
                    'antigravity-context-monitor:autopatch:register',
                    'antigravity-context-monitor:autopatch:enable',
                    'antigravity-context-monitor:autopatch:disable',
                    'antigravity-context-monitor:restore'
                ]
            );
            assert.ok(soloCalls[3].args.includes('--with-logon-task'), '--with-logon-task must forward to autopatch enable');

            // 4b. Empty sibling directory without src/patcher.mjs must NOT count as present
            fs.mkdirSync(path.join(soloRoot, 'antigravity-rtl'), { recursive: true });
            fs.rmSync(soloLog, { force: true });
            const emptySibRes = runPs(soloPs1, ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch']);
            assert.equal(emptySibRes.status, 0, `Empty sibling launch failed: ${emptySibRes.stdout}\n${emptySibRes.stderr}`);
            assert.deepEqual(readCalls(soloLog).map((c) => `${c.mod}:${c.action}`), ['antigravity-context-monitor:patch']);

            // 4c. Both-mod sibling discovery in BOTH directions (CTX -> RTL and RTL -> CTX)
            const suiteRoot = path.join(root, 'both');
            const suiteCtx = path.join(suiteRoot, 'antigravity-context-monitor');
            const suiteRtl = path.join(suiteRoot, 'antigravity-rtl');
            const suiteLog = path.join(suiteRoot, 'calls.jsonl');
            const suiteState = path.join(suiteRoot, 'state.json');
            makeStubMod(suiteCtx, { modName: 'antigravity-context-monitor', order: 20, logFile: suiteLog, stateFile: suiteState });
            makeStubMod(suiteRtl, { modName: 'antigravity-rtl', order: 10, logFile: suiteLog, stateFile: suiteState });
            const suiteCtxPs1 = path.join(suiteCtx, 'launch-all-antigravity-mods.ps1');
            const suiteRtlPs1 = path.join(suiteRtl, 'launch-all-antigravity-mods.ps1');

            // Stale sibling never left behind when launching from already-patched CTX
            fs.writeFileSync(suiteState, JSON.stringify({
                'antigravity-context-monitor': { state: 'patched', needsUpgrade: false },
                'antigravity-rtl': { state: 'legacy_or_stale', needsUpgrade: true }
            }));
            const staleSibRes = runPs(suiteCtxPs1, ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch']);
            assert.equal(staleSibRes.status, 0, `Stale sibling launch failed: ${staleSibRes.stdout}\n${staleSibRes.stderr}`);
            assert.deepEqual(readCalls(suiteLog).map((c) => `${c.mod}:${c.action}`), ['antigravity-rtl:patch']);

            // Full both-mod cycle from CTX, then from RTL
            for (const [label, ps1Path] of [['CTX->RTL', suiteCtxPs1], ['RTL->CTX', suiteRtlPs1]]) {
                fs.rmSync(suiteLog, { force: true });
                fs.writeFileSync(suiteState, JSON.stringify({}));
                for (const args of [
                    ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch'],
                    ['-Action', 'doctor', '-AsarPath', fakeAsar],
                    ['-Action', 'enable-autopatch', '-AsarPath', fakeAsar],
                    ['-Action', 'disable-autopatch', '-AsarPath', fakeAsar],
                    ['-Action', 'restore', '-AsarPath', fakeAsar]
                ]) {
                    const res = runPs(ps1Path, args);
                    assert.equal(res.status, 0, `${label} ${args.join(' ')} failed: ${res.stdout}\n${res.stderr}`);
                }
                assert.deepEqual(
                    readCalls(suiteLog).map((c) => `${c.mod}:${c.action}`),
                    [
                        'antigravity-rtl:patch',
                        'antigravity-context-monitor:patch',
                        'antigravity-rtl:doctor',
                        'antigravity-context-monitor:doctor',
                        'antigravity-rtl:autopatch:register',
                        'antigravity-context-monitor:autopatch:register',
                        'antigravity-rtl:autopatch:enable',
                        'antigravity-rtl:autopatch:disable',
                        'antigravity-context-monitor:restore',
                        'antigravity-rtl:restore'
                    ],
                    `${label} must execute in registry order (10->20) and restore in reverse (20->10)`
                );
            }

            // 4d. Durability: GitHub clone name (antigravity-persian-rtl) + 3rd mod (order 30)
            const multiRoot = path.join(root, 'multi');
            const multiLog = path.join(multiRoot, 'calls.jsonl');
            const multiState = path.join(multiRoot, 'state.json');
            makeStubMod(path.join(multiRoot, 'antigravity-context-monitor'), { modName: 'antigravity-context-monitor', order: 20, logFile: multiLog, stateFile: multiState });
            makeStubMod(path.join(multiRoot, 'antigravity-persian-rtl'), { modName: 'antigravity-rtl', order: 10, logFile: multiLog, stateFile: multiState });
            makeStubMod(path.join(multiRoot, 'antigravity-extra'), { modName: 'antigravity-extra', order: 30, logFile: multiLog, stateFile: multiState });
            const multiRes = runPs(path.join(multiRoot, 'antigravity-context-monitor', 'launch-all-antigravity-mods.ps1'), ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch']);
            assert.equal(multiRes.status, 0, `Multi-mod launch failed: ${multiRes.stdout}\n${multiRes.stderr}`);
            assert.deepEqual(
                readCalls(multiLog).map((c) => `${c.mod}:${c.order}:${c.action}`),
                [
                    'antigravity-rtl:10:patch',
                    'antigravity-context-monitor:20:patch',
                    'antigravity-extra:30:patch'
                ]
            );

            // 4e. Checked Node >= 20 and @electron/asar handling
            const oldNodeBin = path.join(root, 'old-node-bin');
            fs.mkdirSync(oldNodeBin, { recursive: true });
            fs.writeFileSync(path.join(oldNodeBin, 'node.cmd'), '@echo off\r\nif "%~1"=="-v" (echo v18.19.0 & exit /b 0)\r\nexit /b 1\r\n');
            const oldNodeRes = runPs(soloPs1, ['-Action', 'doctor', '-AsarPath', fakeAsar], { PATH: `${oldNodeBin};${process.env.PATH || ''}` });
            assert.notEqual(oldNodeRes.status, 0, 'Node < 20 must fail');
            assert.ok(oldNodeRes.stdout.includes('NODE_TOO_OLD'), `Expected NODE_TOO_OLD, got: ${oldNodeRes.stdout}`);

            const emptyDir = path.join(root, 'empty-env');
            fs.mkdirSync(emptyDir, { recursive: true });
            const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
            const missingNodeRes = spawnSync(
                psExe,
                [
                    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
                    `$env:PATH=${psQuote(emptyDir)}; $env:ProgramFiles=${psQuote(emptyDir)}; \${env:ProgramFiles(x86)}=${psQuote(emptyDir)}; $env:LOCALAPPDATA=${psQuote(emptyDir)}; & ${psQuote(soloPs1)} -Action doctor -AsarPath ${psQuote(fakeAsar)}; exit $LASTEXITCODE`
                ],
                { encoding: 'utf8' }
            );
            assert.notEqual(missingNodeRes.status, 0, 'Missing Node must fail');
            assert.ok(missingNodeRes.stdout.includes('NODE_NOT_FOUND'), `Expected NODE_NOT_FOUND, got: ${missingNodeRes.stdout}`);

            // Missing @electron/asar without npm -> NPM_NOT_FOUND
            const noAsarRoot = path.join(root, 'no-asar');
            const noAsarMod = path.join(noAsarRoot, 'antigravity-context-monitor');
            const noAsarLog = path.join(noAsarRoot, 'calls.jsonl');
            const noAsarState = path.join(noAsarRoot, 'state.json');
            makeStubMod(noAsarMod, { modName: 'antigravity-context-monitor', order: 20, logFile: noAsarLog, stateFile: noAsarState, hasAsar: false });
            const shimBin = path.join(root, 'node-shim-bin');
            fs.mkdirSync(shimBin, { recursive: true });
            fs.writeFileSync(path.join(shimBin, 'node.cmd'), `@echo off\r\nif "%~1"=="-e" exit /b 0\r\n"${process.execPath}" %*\r\n`);
            const noNpmRes = runPs(path.join(noAsarMod, 'launch-all-antigravity-mods.ps1'), ['-Action', 'doctor', '-AsarPath', fakeAsar], {
                PATH: shimBin,
                ProgramFiles: emptyDir,
                'ProgramFiles(x86)': emptyDir,
                LOCALAPPDATA: emptyDir
            });
            assert.notEqual(noNpmRes.status, 0, 'Missing @electron/asar with no npm must fail');
            assert.ok(noNpmRes.stdout.includes('NPM_NOT_FOUND'), `Expected NPM_NOT_FOUND, got: ${noNpmRes.stdout}`);

            // Missing @electron/asar with npm -> auto-installs @electron/asar and runs doctor
            const npmCallLog = path.join(noAsarRoot, 'npm.log');
            fs.writeFileSync(
                path.join(shimBin, 'npm.cmd'),
                `@echo off\r\nmkdir "node_modules\\@electron\\asar" 2>nul\r\n>"node_modules\\@electron\\asar\\package.json" echo {"name":"@electron/asar"}\r\n>>"${npmCallLog}" echo %*\r\nexit /b 0\r\n`
            );
            const autoAsarRes = runPs(path.join(noAsarMod, 'launch-all-antigravity-mods.ps1'), ['-Action', 'doctor', '-AsarPath', fakeAsar], {
                PATH: shimBin,
                ProgramFiles: emptyDir,
                'ProgramFiles(x86)': emptyDir,
                LOCALAPPDATA: emptyDir
            });
            assert.equal(autoAsarRes.status, 0, `Auto-install @electron/asar failed: ${autoAsarRes.stdout}\n${autoAsarRes.stderr}`);
            assert.equal(fs.existsSync(path.join(noAsarMod, 'node_modules', '@electron', 'asar', 'package.json')), true);
            assert.ok(fs.readFileSync(npmCallLog, 'utf8').includes('install --omit=dev'));
            assert.deepEqual(readCalls(noAsarLog).map((c) => `${c.mod}:${c.action}`), ['antigravity-context-monitor:doctor']);
        }
    } finally {
        fs.copyFileSync = origCopy;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

function createMinimalVersionedPe(major, minor, patch, build = 0) {
    const buf = Buffer.alloc(768, 0);
    // DOS header ("MZ") + e_lfanew = 64
    buf.writeUInt16LE(0x5a4d, 0);
    buf.writeUInt32LE(64, 60);
    // PE header ("PE\0\0"), 1 section, PE32+ optional header (240 bytes)
    buf.writeUInt32LE(0x00004550, 64);
    buf.writeUInt16LE(1, 64 + 6);
    buf.writeUInt16LE(240, 64 + 20);
    // Optional header PE32+ (magic 0x20b) -> DataDirectory[2] (Resource) at +128
    const optOff = 64 + 24;
    buf.writeUInt16LE(0x020b, optOff);
    buf.writeUInt32LE(0x1000, optOff + 128);
    buf.writeUInt32LE(256, optOff + 132);
    // Section header .rsrc at optOff + 240
    const secOff = optOff + 240;
    buf.write('.rsrc', secOff, 'ascii');
    buf.writeUInt32LE(256, secOff + 8);
    buf.writeUInt32LE(0x1000, secOff + 12);
    buf.writeUInt32LE(256, secOff + 16);
    buf.writeUInt32LE(512, secOff + 20);
    // Resource tree at file offset 512 (RVA 0x1000)
    const rsrc = 512;
    // Level 1 (Type dir at rel 0): 1 ID entry (id=16 RT_VERSION -> subdir rel 24)
    buf.writeUInt16LE(1, rsrc + 14);
    buf.writeUInt32LE(16, rsrc + 16);
    buf.writeUInt32LE((0x80000000 | 24) >>> 0, rsrc + 20);
    // Level 2 (Name dir at rel 24): 1 ID entry (id=1 -> subdir rel 48)
    buf.writeUInt16LE(1, rsrc + 24 + 14);
    buf.writeUInt32LE(1, rsrc + 24 + 16);
    buf.writeUInt32LE((0x80000000 | 48) >>> 0, rsrc + 24 + 20);
    // Level 3 (Lang dir at rel 48): 1 ID entry (id=1033 -> data entry rel 72)
    buf.writeUInt16LE(1, rsrc + 48 + 14);
    buf.writeUInt32LE(1033, rsrc + 48 + 16);
    buf.writeUInt32LE(72, rsrc + 48 + 20);
    // IMAGE_RESOURCE_DATA_ENTRY at rel 72: data RVA 0x1060 (rel 96), size 64
    buf.writeUInt32LE(0x1000 + 96, rsrc + 72);
    buf.writeUInt32LE(64, rsrc + 76);
    // VS_FIXEDFILEINFO at rel 96
    const ffi = rsrc + 96;
    buf.writeUInt32LE(0xfeef04bd, ffi);
    const ms = (((major & 0xffff) << 16) | (minor & 0xffff)) >>> 0;
    const ls = (((patch & 0xffff) << 16) | (build & 0xffff)) >>> 0;
    buf.writeUInt32LE(ms, ffi + 8);
    buf.writeUInt32LE(ls, ffi + 12);
    buf.writeUInt32LE(ms, ffi + 16);
    buf.writeUInt32LE(ls, ffi + 20);
    return buf;
}

test('Auto-patch repatcher regression: installer query never self-matches, detects real simulated installer, and bounds query/read failures', async () => {
    // 1. Pure process-matcher unit checks
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 4242,
        Name: 'powershell.exe',
        ExecutablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        CommandLine: 'powershell.exe -Command "Get-CimInstance Win32_Process | Where { $_.CommandLine -like \'*antigravity-updater*\' }"'
    }, { excludePids: [4242] }), false, 'Self PID powershell must never match');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 5555,
        Name: 'powershell.exe',
        ExecutablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        CommandLine: 'powershell.exe -Command "ls C:\\Users\\me\\AppData\\Local\\antigravity-updater\\pending"'
    }, { excludePids: [process.pid] }), false, 'Unrelated powershell with antigravity-updater in CommandLine must not match');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 5556,
        Name: 'Antigravity.exe',
        ExecutablePath: 'C:\\Users\\me\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
        CommandLine: '"C:\\Users\\me\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe"'
    }, { excludePids: [process.pid] }), false, 'Installed Antigravity.exe must not match as installer');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 7777,
        Name: 'installer.exe',
        ExecutablePath: 'C:\\Users\\me\\AppData\\Local\\antigravity-updater\\installer.exe',
        CommandLine: '"C:\\Users\\me\\AppData\\Local\\antigravity-updater\\installer.exe" /S --force-run'
    }, { excludePids: [process.pid] }), true, 'Real antigravity-updater\\installer.exe must match');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 7778,
        Name: 'Antigravity-x64.exe',
        ExecutablePath: 'C:\\Users\\me\\AppData\\Local\\antigravity-updater\\pending\\Antigravity-x64.exe',
        CommandLine: ''
    }, { excludePids: [process.pid] }), true, 'Pending Antigravity-x64.exe must match');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 7779,
        Name: 'installer.exe',
        ExecutablePath: '',
        CommandLine: 'installer.exe --updated'
    }, { excludePids: [process.pid] }), true, 'installer.exe --updated must match even without ExecutablePath');

    const root = tmpDir();
    const stopChild = async (child) => {
        if (!child || child.exitCode !== null) return;
        await new Promise((resolve) => {
            const t = setTimeout(resolve, 2000);
            child.once('exit', () => { clearTimeout(t); resolve(); });
            try { child.kill(); } catch {}
        });
    };

    try {
        if (process.platform === 'win32') {
            // 2. Real Windows query with NO installer running must NOT self-match
            const cleanProbe = probeUpdaterInstallerWindows();
            assert.equal(cleanProbe.ok, true, `probeUpdaterInstallerWindows must succeed (got error: ${cleanProbe.error})`);
            assert.equal(cleanProbe.running, false, 'Real Windows query must NOT self-match when no installer is running');
            assert.equal(isUpdaterInstallerRunningWindows(), false);

            // 3. Unrelated PowerShell process whose CommandLine mentions antigravity-updater must NOT trigger false positive
            const unrelatedPs = spawn(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', "$null = 'antigravity-updater'; Start-Sleep -Seconds 15"],
                { stdio: 'ignore', windowsHide: true }
            );
            try {
                await new Promise((r) => setTimeout(r, 300));
                const psProbe = probeUpdaterInstallerWindows();
                assert.equal(psProbe.ok, true);
                assert.equal(psProbe.running, false, 'Unrelated powershell.exe mentioning antigravity-updater must not report installer running');
            } finally {
                await stopChild(unrelatedPs);
            }

            // 4. Real simulated installer running from ...\antigravity-updater\installer.exe MUST be detected
            const simDir = path.join(root, 'antigravity-updater');
            fs.mkdirSync(simDir, { recursive: true });
            const simExe = path.join(simDir, 'installer.exe');
            const sourceBin = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'findstr.exe');
            fs.copyFileSync(sourceBin, simExe);
            const simProc = spawn(simExe, ['^$'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
            try {
                await new Promise((r) => setTimeout(r, 250));
                const detected = probeUpdaterInstallerWindows();
                assert.equal(detected.ok, true);
                assert.equal(detected.running, true, 'Simulated real installer inside antigravity-updater\\ must be detected');
                assert.ok(detected.pids.includes(simProc.pid), `Expected detected pids ${JSON.stringify(detected.pids)} to include ${simProc.pid}`);
                assert.equal(isUpdaterInstallerRunningWindows(), true);
            } finally {
                try { simProc.stdin?.end(); } catch {}
                await stopChild(simProc);
            }
            assert.equal(isUpdaterInstallerRunningWindows(), false, 'After simulated installer exits, query must report false');
        }

        // 5. Bounded fallback when installer query throws/fails -> must NOT block until TIMEOUT_INSTALLER_RUNNING
        const fakeHome = path.join(root, 'home');
        const fakeAsar = path.join(root, 'app.asar');
        fs.mkdirSync(fakeHome, { recursive: true });
        fs.writeFileSync(fakeAsar, 'updated-asar-bytes');

        let queryAttempts = 0;
        const t0 = Date.now();
        const fallbackRes = await runPostUpdateRepatch({
            homeDir: fakeHome,
            asarPath: fakeAsar,
            prevHash: '0'.repeat(64),
            prevVersion: '2.39.0',
            timeoutMs: 10000,
            pollIntervalMs: 25,
            settleMs: 10,
            skipRelaunch: true,
            maxInstallerQueryFailures: 3,
            isInstallerRunning: () => {
                queryAttempts += 1;
                throw new Error('Simulated WMI CIM failure');
            },
            isExeRunning: () => false
        });
        const elapsedMs = Date.now() - t0;
        assert.equal(queryAttempts, 3, 'Broken installer query must stop after bounded maxInstallerQueryFailures');
        assert.equal(fallbackRes.outcome, 'no_registered_mods', 'Broken installer query must fall back and proceed instead of timing out');
        assert.ok(elapsedMs < 5000, `Bounded fallback must exit quickly instead of waiting for 10s timeout (took ${elapsedMs}ms)`);
        const log1 = fs.readFileSync(getLogPath(fakeHome), 'utf8');
        assert.ok(log1.includes('"event":"INSTALLER_QUERY_ERROR"'));
        assert.ok(log1.includes('"event":"INSTALLER_QUERY_FALLBACK"'));
        assert.equal(log1.includes('"event":"TIMEOUT_INSTALLER_RUNNING"'), false);

        // 6. Bounded fallback when ASAR hash read fails persistently
        const fakeHome2 = path.join(root, 'home2');
        fs.mkdirSync(fakeHome2, { recursive: true });
        let readAttempts = 0;
        const t1 = Date.now();
        const readFailRes = await runPostUpdateRepatch({
            homeDir: fakeHome2,
            asarPath: fakeAsar,
            prevHash: '1'.repeat(64),
            prevVersion: '2.40.0',
            timeoutMs: 10000,
            pollIntervalMs: 25,
            settleMs: 10,
            skipRelaunch: true,
            maxAsarReadFailures: 3,
            computeAsarHash: () => {
                readAttempts += 1;
                throw new Error('Simulated EACCES read error');
            },
            readAsarVersion: () => '2.40.0',
            isInstallerRunning: () => false,
            isExeRunning: () => false
        });
        assert.equal(readAttempts, 3, 'Broken ASAR hash read must stop after bounded maxAsarReadFailures');
        assert.equal(readFailRes.outcome, 'asar_read_failed');
        assert.ok((Date.now() - t1) < 5000, 'Bounded ASAR read abort must not hang until timeout');
        const log2 = fs.readFileSync(getLogPath(fakeHome2), 'utf8');
        assert.ok(log2.includes('"event":"ASAR_READ_ERROR"') && log2.includes('"event":"ASAR_READ_FALLBACK_ABORT"'));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Auto-patch hook regression: stale equal-version pending does not spawn on will-quit, newer pending spawns, and before-quit-for-update always spawns', async () => {
    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    const resourcesDir = path.join(root, 'AntigravityApp', 'resources');
    const localAppData = path.join(root, 'localappdata');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(resourcesDir, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });

    const baseUtils = 'function loadHubWindowUrl() {}\nexports.createWindow = (win, url, hubContents) => {\n    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });\n    return win;\n};\n';
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    const prevLocal = process.env.LOCALAPPDATA;

    try {
        const asarPath = await createSampleAsar(resourcesDir, baseUtils, '2.40.0');
        patchAsar(asarPath, { ifNeeded: true, syncSidecar: false, homeDir: fakeHome, forceRegistry: true });
        const patchedUtils = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');

        process.env.HOME = fakeHome;
        process.env.USERPROFILE = fakeHome;
        process.env.LOCALAPPDATA = localAppData;

        const runPendingCase = ({ runningVersion = '2.40.0', setupPending, triggerEvent = 'will-quit', emitWillQuitTwice = false }) => {
            delete globalThis.__agAutoPatchHookInstalled;
            delete globalThis.__agAutoPatchSpawned;
            delete globalThis.__agAutoPatchSkipLogged;

            const logPath = getLogPath(fakeHome);
            try { fs.rmSync(logPath, { force: true }); } catch {}

            const updaterDir = path.join(localAppData, 'antigravity-updater');
            const pendingDir = path.join(updaterDir, 'pending');
            fs.rmSync(updaterDir, { recursive: true, force: true });
            if (setupPending) setupPending({ updaterDir, pendingDir, asarPath });

            const appHandlers = {};
            const updaterHandlers = {};
            const spawns = [];
            const realReq = createRequire(import.meta.url);
            const mockReq = (id) => {
                if (id === 'electron') {
                    return {
                        app: {
                            isPackaged: true,
                            getVersion: () => runningVersion,
                            on: (ev, fn) => { (appHandlers[ev] = appHandlers[ev] || []).push(fn); }
                        },
                        autoUpdater: {
                            on: (ev, fn) => { (updaterHandlers[ev] = updaterHandlers[ev] || []).push(fn); }
                        }
                    };
                }
                if (id === 'child_process') {
                    return {
                        spawn: (cmd, args, opts) => {
                            spawns.push({ cmd, args, opts });
                            return { on() {}, unref() {} };
                        }
                    };
                }
                return realReq(id);
            };

            const mod = { exports: {} };
            const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
            new Function('module', 'exports', 'require', '__dirname', patchedUtils)(mod, mod.exports, mockReq, srcDir);
            const wc = { on() {}, once() {}, getURL: () => 'http://127.0.0.1:4555/', isDestroyed: () => false, executeJavaScript: () => Promise.resolve() };
            mod.exports.createWindow({ loadURL() {}, on() {} }, 'http://127.0.0.1:4555/', wc);

            if (triggerEvent === 'before-quit-for-update') {
                for (const fn of updaterHandlers['before-quit-for-update'] || []) fn();
                for (const fn of appHandlers['will-quit'] || []) fn();
            } else {
                for (const fn of appHandlers['will-quit'] || []) fn();
                if (emitWillQuitTwice) {
                    for (const fn of appHandlers['will-quit'] || []) fn();
                }
            }

            const logLines = fs.existsSync(logPath)
                ? fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
                : [];
            return { spawns, logLines };
        };

        // 1. Stale equal-version PE (2.40.0 === 2.40.0, real Antigravity layout: Antigravity-x64.exe + versionless update-info.json)
        const staleEqualPe = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            emitWillQuitTwice: true,
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 40, 0, 0));
                fs.writeFileSync(path.join(pendingDir, 'update-info.json'), JSON.stringify({ fileName: 'Antigravity-x64.exe', sha512: 'abc', isAdminRightsRequired: false }));
            }
        });
        assert.equal(staleEqualPe.spawns.length, 0, 'Equal-version stale PE pending must NOT spawn on will-quit');
        const skipLines = staleEqualPe.logLines.filter((e) => e.event === 'HOOK_SKIP_STALE_PENDING');
        assert.equal(skipLines.length, 1, 'Stale pending ignore must log exactly one clear skip line without spamming');
        assert.equal(skipLines[0].reason, 'stale_equal_version');
        assert.equal(skipLines[0].pendingVersion, '2.40.0');
        assert.equal(skipLines[0].runningVersion, '2.40.0');
        assert.equal(skipLines[0].source, 'pe-version');

        // 2. Stale older-version PE (2.39.0 < 2.40.0) -> must NOT spawn
        const staleOlderPe = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 39, 0, 0));
            }
        });
        assert.equal(staleOlderPe.spawns.length, 0, 'Older-version stale PE pending must NOT spawn on will-quit');
        assert.equal(staleOlderPe.logLines.find((e) => e.event === 'HOOK_SKIP_STALE_PENDING')?.reason, 'stale_older_version');

        // 3. Genuinely newer PE (2.41.0 > 2.40.0) -> MUST spawn on will-quit
        const newerPe = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 41, 0, 0));
                fs.writeFileSync(path.join(pendingDir, 'update-info.json'), JSON.stringify({ fileName: 'Antigravity-x64.exe', sha512: 'def' }));
            }
        });
        assert.equal(newerPe.spawns.length, 1, 'Newer PE pending (2.41.0 > 2.40.0) MUST spawn on will-quit');
        assert.equal(newerPe.spawns[0].args[newerPe.spawns[0].args.indexOf('--reason') + 1], 'will-quit-pending');

        // 4. Numeric semver comparison (2.100.0 > 2.40.0) -> MUST spawn (guards against lexicographic comparison)
        const numericSemver = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 100, 0, 0));
            }
        });
        assert.equal(numericSemver.spawns.length, 1, '2.100.0 pending must be recognized as newer than 2.40.0');

        // 5. Equal-version filename vs newer-version filename & update-info.json version
        const equalFn = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'AntigravitySetup-2.40.0.exe'), 'non-pe-placeholder');
            }
        });
        assert.equal(equalFn.spawns.length, 0, 'Equal-version filename must not spawn');
        assert.equal(equalFn.logLines[0]?.reason, 'stale_equal_version');

        const newerJson = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), 'non-pe-placeholder');
                fs.writeFileSync(path.join(pendingDir, 'update-info.json'), JSON.stringify({ fileName: 'Antigravity-x64.exe', version: '2.41.0' }));
            }
        });
        assert.equal(newerJson.spawns.length, 1, 'Newer update-info.json version must spawn');

        // 6. Normal quit with NO pending files -> zero spawns and ZERO log lines (no spam)
        const normalQuit = runPendingCase({ runningVersion: '2.40.0', triggerEvent: 'will-quit', setupPending: null });
        assert.equal(normalQuit.spawns.length, 0);
        assert.equal(normalQuit.logLines.length, 0, 'Normal quit without pending files must produce zero log lines');

        // 7. Explicit before-quit-for-update MUST ALWAYS spawn even with equal-version stale pending or empty pending
        const explicitWithStale = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'before-quit-for-update',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 40, 0, 0));
            }
        });
        assert.equal(explicitWithStale.spawns.length, 1, 'before-quit-for-update must ALWAYS spawn even when pending has equal version');
        assert.equal(explicitWithStale.spawns[0].args[explicitWithStale.spawns[0].args.indexOf('--reason') + 1], 'before-quit-for-update');
        assert.equal(explicitWithStale.logLines.some((e) => e.event === 'HOOK_SKIP_STALE_PENDING'), false, 'before-quit-for-update must not emit stale skip log on follow-up will-quit');

        const explicitEmpty = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'before-quit-for-update',
            setupPending: null
        });
        assert.equal(explicitEmpty.spawns.length, 1, 'before-quit-for-update must ALWAYS spawn even with empty pending');
    } finally {
        delete globalThis.__agAutoPatchHookInstalled;
        delete globalThis.__agAutoPatchSpawned;
        delete globalThis.__agAutoPatchSkipLogged;
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        process.env.LOCALAPPDATA = prevLocal;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Auto-patch toast regression: fires once at fresh-instance close (or before patching if none), never at start or manual/stale paths, escapes XML safely, and completes cycle on failure', async () => {
    const root = tmpDir();
    try {
        // 1. Exact settled text, XML escaping, and silent audio
        assert.equal(UPDATE_TOAST_TITLE, 'Antigravity is updating');
        assert.equal(UPDATE_TOAST_BODY, 'Re-applying your mods. Antigravity will reopen automatically.');
        const escaped = escapeToastXmlText('A & B <tag> "q" \'s\'\u0007');
        assert.equal(escaped, 'A &amp; B &lt;tag&gt; &quot;q&quot; &apos;s&apos;');
        const xml = buildUpdateToastXml({ title: 'T & <1>', body: 'B > "2" \'3\'' });
        assert.ok(xml.includes('<text>T &amp; &lt;1&gt;</text>'));
        assert.ok(xml.includes('<text>B &gt; &quot;2&quot; &apos;3&apos;</text>'));
        assert.ok(xml.includes('<audio silent="true"/>'));

        const psScript = buildToastPowerShellScript();
        assert.ok(psScript.includes('Get-StartApps'));
        assert.ok(psScript.includes('electron.app.Antigravity'));
        assert.ok(psScript.includes('powershell|pwsh|cmd|wscript|cscript|node|conhost|terminal'));
        assert.ok(psScript.includes('no_antigravity_aumid'));

        // 2. Non-Windows skip and Windows bounded timeout safety on sendUpdateToastWindows
        const nonWin = await sendUpdateToastWindows({ platform: 'linux', spawnFn: () => { throw new Error('must not spawn'); } });
        assert.equal(nonWin.ok, false);
        assert.equal(nonWin.skipped, true);
        assert.equal(nonWin.reason, 'unsupported_platform');

        let unrefCalled = false;
        let stdoutDestroyed = false;
        let stderrDestroyed = false;
        let capturedSpawnOpts = null;
        const tHang0 = Date.now();
        const timedOut = await sendUpdateToastWindows({
            platform: 'win32',
            timeoutMs: 200,
            spawnFn: (_cmd, _args, opts) => {
                capturedSpawnOpts = opts;
                return {
                    stdout: { on() {}, destroy() { stdoutDestroyed = true; } },
                    stderr: { on() {}, destroy() { stderrDestroyed = true; } },
                    on() {},
                    unref() { unrefCalled = true; }
                };
            }
        });
        assert.equal(capturedSpawnOpts.detached, false);
        assert.equal(capturedSpawnOpts.windowsHide, true);
        assert.equal(timedOut.ok, false);
        assert.equal(timedOut.timedOut, true);
        assert.equal(unrefCalled, true);
        assert.equal(stdoutDestroyed, true);
        assert.equal(stderrDestroyed, true);
        assert.ok((Date.now() - tHang0) < 2000, 'Toast timeout must remain bounded');

        // 3. Fires ONCE at fresh-instance close (never at repatcher start) and never delays close/patch/relaunch
        const baseUtils = 'function loadHubWindowUrl() {}\nexports.createWindow = (win, url, hubContents) => {\n    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });\n    return win;\n};\n';
        const home1 = path.join(root, 'h1');
        const install1 = path.join(root, 'app1');
        const resources1 = path.join(install1, 'resources');
        fs.mkdirSync(home1, { recursive: true });
        fs.mkdirSync(resources1, { recursive: true });
        const fakeExe1 = path.join(install1, 'Antigravity.exe');
        fs.writeFileSync(fakeExe1, 'fake');
        const asar1 = await createSampleAsar(resources1, baseUtils, '2.40.0');
        patchAsar(asar1, { ifNeeded: true, syncSidecar: false, homeDir: home1, forceRegistry: true });
        const prevHash1 = sha256File(asar1);
        const stagedV241 = await createSampleAsar(path.join(root, 'stage1'), baseUtils + '// 2.41.0\n', '2.41.0');

        const toastEvents1 = [];
        const relaunched1 = [];
        const timeline1 = [];
        let ticks1 = 0;
        let installerTicks1 = 0;
        let newExeRunning1 = true;
        let toastSettled1 = false;
        let resolveToast1 = null;
        const res1 = await runPostUpdateRepatch({
            homeDir: home1,
            parentPid: 111,
            asarPath: asar1,
            prevHash: prevHash1,
            prevVersion: '2.40.0',
            exePath: fakeExe1,
            reason: 'before-quit-for-update',
            timeoutMs: 10000,
            pollIntervalMs: 25,
            settleMs: 10,
            isParentAlive: () => {
                ticks1 += 1;
                if (ticks1 === 1) timeline1.push('wait_parent');
                if (ticks1 === 2) fs.copyFileSync(stagedV241, asar1);
                return ticks1 < 2;
            },
            isInstallerRunning: () => {
                installerTicks1 += 1;
                if (installerTicks1 === 1) {
                    timeline1.push('wait_installer');
                    assert.equal(toastEvents1.length, 0, 'Toast must NOT fire at repatcher start');
                    return true;
                }
                timeline1.push('installer_done');
                return false;
            },
            isExeRunning: () => {
                if (newExeRunning1) timeline1.push('detected_new_instance');
                return newExeRunning1;
            },
            stopExe: async () => {
                timeline1.push('stop_new_instance');
                newExeRunning1 = false;
                return true;
            },
            launchExe: (exe) => {
                timeline1.push('relaunch');
                assert.equal(toastSettled1, false, 'Close, patch, and relaunch must not wait for toast completion');
                relaunched1.push(exe);
                setTimeout(() => {
                    toastSettled1 = true;
                    resolveToast1({ ok: true, aumid: 'electron.app.Antigravity' });
                }, 25);
            },
            runPatchMod: (_mod, target) => {
                timeline1.push('patch_mod');
                return JSON.stringify(patchAsar(target, { ifNeeded: true, syncSidecar: false, homeDir: home1, forceRegistry: true }));
            },
            notifyToast: (payload) => {
                timeline1.push('toast');
                toastEvents1.push(payload);
                return new Promise((resolve) => { resolveToast1 = resolve; });
            }
        });
        assert.equal(res1.ok, true);
        assert.equal(res1.outcome, 'patched');
        assert.equal(toastEvents1.length, 1);
        assert.equal(toastEvents1[0].title, UPDATE_TOAST_TITLE);
        assert.equal(toastEvents1[0].body, UPDATE_TOAST_BODY);
        assert.equal(relaunched1.length, 1);
        assert.equal(toastSettled1, true);
        assert.deepEqual(timeline1, [
            'wait_parent',
            'wait_installer',
            'installer_done',
            'detected_new_instance',
            'toast',
            'stop_new_instance',
            'patch_mod',
            'relaunch'
        ]);
        const log1 = fs.readFileSync(getLogPath(home1), 'utf8');
        assert.ok(log1.includes('"event":"CLOSE_NEW_INSTANCE"'));
        assert.ok(log1.includes('"event":"UPDATE_TOAST_OK"'));
        assert.ok(log1.includes('"event":"DONE"'));
        assert.ok(log1.indexOf('"event":"CLOSE_NEW_INSTANCE"') < log1.indexOf('"event":"PATCH_MOD_OK"'));

        // 4. Fires ONCE after installer wait completes and BEFORE patching when NO fresh instance appears
        const home2 = path.join(root, 'h2');
        const install2 = path.join(root, 'app2');
        const resources2 = path.join(install2, 'resources');
        fs.mkdirSync(home2, { recursive: true });
        fs.mkdirSync(resources2, { recursive: true });
        const fakeExe2 = path.join(install2, 'Antigravity.exe');
        fs.writeFileSync(fakeExe2, 'fake');
        const asar2 = await createSampleAsar(resources2, baseUtils, '2.40.0');
        patchAsar(asar2, { ifNeeded: true, syncSidecar: false, homeDir: home2, forceRegistry: true });
        const prevHash2 = sha256File(asar2);
        const stagedV242 = await createSampleAsar(path.join(root, 'stage2'), baseUtils + '// 2.42.0\n', '2.42.0');

        const toastEvents2 = [];
        const relaunched2 = [];
        const timeline2 = [];
        let ticks2 = 0;
        let installerTicks2 = 0;
        const res2 = await runPostUpdateRepatch({
            homeDir: home2,
            parentPid: 112,
            asarPath: asar2,
            prevHash: prevHash2,
            prevVersion: '2.40.0',
            exePath: fakeExe2,
            reason: 'before-quit-for-update',
            timeoutMs: 10000,
            pollIntervalMs: 25,
            settleMs: 10,
            isParentAlive: () => {
                ticks2 += 1;
                if (ticks2 === 1) timeline2.push('wait_parent');
                if (ticks2 === 2) fs.copyFileSync(stagedV242, asar2);
                return ticks2 < 2;
            },
            isInstallerRunning: () => {
                installerTicks2 += 1;
                if (installerTicks2 === 1) {
                    timeline2.push('wait_installer');
                    assert.equal(toastEvents2.length, 0, 'Toast must NOT fire at repatcher start');
                    return true;
                }
                timeline2.push('installer_done');
                return false;
            },
            isExeRunning: () => false,
            launchExe: (exe) => {
                timeline2.push('relaunch');
                relaunched2.push(exe);
            },
            runPatchMod: (_mod, target) => {
                timeline2.push('patch_mod');
                return JSON.stringify(patchAsar(target, { ifNeeded: true, syncSidecar: false, homeDir: home2, forceRegistry: true }));
            },
            notifyToast: (payload) => {
                timeline2.push('toast');
                toastEvents2.push(payload);
                return { ok: true, aumid: 'electron.app.Antigravity' };
            }
        });
        assert.equal(res2.ok, true);
        assert.equal(res2.outcome, 'patched');
        assert.equal(toastEvents2.length, 1);
        assert.equal(relaunched2.length, 1);
        assert.deepEqual(timeline2, [
            'wait_parent',
            'wait_installer',
            'installer_done',
            'toast',
            'patch_mod',
            'relaunch'
        ]);
        const log2 = fs.readFileSync(getLogPath(home2), 'utf8');
        assert.equal(log2.includes('"event":"CLOSE_NEW_INSTANCE"'), false);
        assert.ok(log2.includes('"event":"UPDATE_TOAST_OK"'));
        assert.ok(log2.includes('"event":"DONE"'));

        // 5. Never fires for manual, will-quit-pending, stale/version-locked, or early-abort paths
        for (const nonUpdateReason of ['manual', 'will-quit-pending', 'unknown']) {
            const homeSkip = path.join(root, `h_${nonUpdateReason}`);
            const installSkip = path.join(root, `app_${nonUpdateReason}`);
            const resourcesSkip = path.join(installSkip, 'resources');
            fs.mkdirSync(homeSkip, { recursive: true });
            fs.mkdirSync(resourcesSkip, { recursive: true });
            const fakeExeSkip = path.join(installSkip, 'Antigravity.exe');
            fs.writeFileSync(fakeExeSkip, 'fake');
            const asarSkip = await createSampleAsar(resourcesSkip, baseUtils, '2.40.0');
            patchAsar(asarSkip, { ifNeeded: true, syncSidecar: false, homeDir: homeSkip, forceRegistry: true });
            const prevHashSkip = sha256File(asarSkip);
            const stagedSkip = await createSampleAsar(path.join(root, `stage_${nonUpdateReason}`), baseUtils + `// ${nonUpdateReason}\n`, '2.41.0');
            fs.copyFileSync(stagedSkip, asarSkip);

            let exeSkipRunning = true;
            const skipCalls = [];
            const skipRes = await runPostUpdateRepatch({
                homeDir: homeSkip,
                asarPath: asarSkip,
                prevHash: prevHashSkip,
                prevVersion: '2.40.0',
                exePath: fakeExeSkip,
                reason: nonUpdateReason,
                timeoutMs: 5000,
                pollIntervalMs: 20,
                settleMs: 10,
                skipRelaunch: true,
                isInstallerRunning: () => false,
                isExeRunning: () => exeSkipRunning,
                stopExe: async () => { exeSkipRunning = false; return true; },
                runPatchMod: (_mod, target) => JSON.stringify(patchAsar(target, { ifNeeded: true, syncSidecar: false, homeDir: homeSkip, forceRegistry: true })),
                notifyToast: (p) => { skipCalls.push(p); return { ok: true }; }
            });
            assert.equal(skipRes.outcome, 'patched');
            assert.equal(skipCalls.length, 0, `Toast must NOT fire for reason=${nonUpdateReason}`);
            const skipLog = fs.readFileSync(getLogPath(homeSkip), 'utf8');
            assert.equal(skipLog.includes('UPDATE_TOAST_'), false);
        }

        // Duplicate version-locked update run must also emit zero toasts
        fs.copyFileSync(stagedV241, asar1);
        const lockedToastCalls = [];
        const lockedRes = await runPostUpdateRepatch({
            homeDir: home1,
            asarPath: asar1,
            prevHash: prevHash1,
            prevVersion: '2.40.0',
            exePath: fakeExe1,
            reason: 'before-quit-for-update',
            timeoutMs: 5000,
            pollIntervalMs: 20,
            settleMs: 10,
            isInstallerRunning: () => false,
            isExeRunning: () => true,
            notifyToast: (p) => { lockedToastCalls.push(p); return { ok: true }; }
        });
        assert.equal(lockedRes.outcome, 'skipped_version_locked');
        assert.equal(lockedToastCalls.length, 0);

        // Early abort when ASAR never changes must emit zero toasts (proves no toast at repatcher start)
        const homeAbort = path.join(root, 'h_abort');
        fs.mkdirSync(homeAbort, { recursive: true });
        const abortToastCalls = [];
        const abortRes = await runPostUpdateRepatch({
            homeDir: homeAbort,
            asarPath: asar1,
            prevHash: sha256File(asar1),
            prevVersion: '2.41.0',
            exePath: fakeExe1,
            reason: 'before-quit-for-update',
            timeoutMs: 80,
            pollIntervalMs: 20,
            settleMs: 10,
            isInstallerRunning: () => false,
            isExeRunning: () => false,
            notifyToast: (p) => { abortToastCalls.push(p); return { ok: true }; }
        });
        assert.equal(abortRes.outcome, 'timeout_asar_unchanged');
        assert.equal(abortToastCalls.length, 0);

        // 6. Notification failure (sync throw or async reject) NEVER blocks or fails the repatch cycle
        for (const mode of ['sync_throw', 'async_reject']) {
            const homeErr = path.join(root, `h_${mode}`);
            const installErr = path.join(root, `app_${mode}`);
            const resourcesErr = path.join(installErr, 'resources');
            fs.mkdirSync(homeErr, { recursive: true });
            fs.mkdirSync(resourcesErr, { recursive: true });
            const fakeExeErr = path.join(installErr, 'Antigravity.exe');
            fs.writeFileSync(fakeExeErr, 'fake');
            const asarErr = await createSampleAsar(resourcesErr, baseUtils, '2.40.0');
            patchAsar(asarErr, { ifNeeded: true, syncSidecar: false, homeDir: homeErr, forceRegistry: true });
            const prevHashErr = sha256File(asarErr);
            const stagedErr = await createSampleAsar(path.join(root, `stage_${mode}`), baseUtils + `// ${mode}\n`, '2.41.0');

            let ticksErr = 0;
            let exeErrRunning = mode === 'sync_throw';
            const relaunchedErr = [];
            const resErr = await runPostUpdateRepatch({
                homeDir: homeErr,
                parentPid: 222,
                asarPath: asarErr,
                prevHash: prevHashErr,
                prevVersion: '2.40.0',
                exePath: fakeExeErr,
                reason: 'before-quit-for-update',
                timeoutMs: 10000,
                pollIntervalMs: 25,
                settleMs: 10,
                isParentAlive: () => {
                    ticksErr += 1;
                    if (ticksErr === 2) fs.copyFileSync(stagedErr, asarErr);
                    return ticksErr < 2;
                },
                isInstallerRunning: () => false,
                isExeRunning: () => exeErrRunning,
                stopExe: async () => { exeErrRunning = false; return true; },
                launchExe: (exe) => relaunchedErr.push(exe),
                runPatchMod: (_mod, target) => JSON.stringify(patchAsar(target, { ifNeeded: true, syncSidecar: false, homeDir: homeErr, forceRegistry: true })),
                notifyToast: () => {
                    if (mode === 'sync_throw') throw new Error('Simulated sync toast crash');
                    return Promise.reject(new Error('Simulated async toast rejection'));
                }
            });
            assert.equal(resErr.ok, true, `Cycle must succeed even on ${mode}`);
            assert.equal(resErr.outcome, 'patched');
            assert.equal(relaunchedErr.length, 1);
            assert.equal(getPatchStatus(asarErr).state, 'patched');
            const errLog = fs.readFileSync(getLogPath(homeErr), 'utf8');
            assert.ok(errLog.includes('"event":"UPDATE_TOAST_ERROR"'));
            assert.ok(errLog.includes('"event":"DONE"'));
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
