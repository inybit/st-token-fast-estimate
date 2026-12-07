/**
 * Token Fast Estimate — settings panel.
 */

import {
    MODULE_NAME, DEFAULTS, getSettingsRoot, saveSettings, stats, resetStats,
    calibration, CALIBRATION, activeRatio,
} from './shared.js';

let metaTimer = null;

export function updatePanelStats() {
    const el = document.getElementById('tfe-stats');
    if (el) {
        const failed = stats.sampleFail ? ` · failed ${stats.sampleFail}` : '';
        el.textContent = `estimated ${stats.estimated} · sampled ${stats.sampled} · ok ${stats.sampleOk}${failed}`;
    }

    const ratioEl = document.getElementById('tfe-ratio-now');
    if (ratioEl) {
        const settings = getSettingsRoot();
        const active = activeRatio(settings);
        const calibrated = settings.autoCalibrate && calibration.samples.length >= CALIBRATION.updateEvery;
        const source = calibrated ? `auto, ${calibration.samples.length} samples` : 'manual';
        ratioEl.textContent = `${active.toFixed(2)} (${source})`;
    }
}

export function startPanelAutoRefresh(intervalMs = 2000) {
    if (metaTimer) {
        return;
    }
    metaTimer = setInterval(() => {
        if (!document.getElementById('tfe-stats')) {
            clearInterval(metaTimer);
            metaTimer = null;
            return;
        }
        updatePanelStats();
    }, intervalMs);
}

export function isPanelTimerRunning() {
    return metaTimer !== null;
}

export function setInactiveReason(reason) {
    const el = document.getElementById('tfe-stats');
    if (el) {
        el.textContent = `INACTIVE: ${reason}`;
    }
}

const TEMPLATE = `
<div class="tfe-settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>Token Fast Estimate</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <label class="checkbox_label" for="tfe-enabled">
                <input id="tfe-enabled" type="checkbox">
                <span>Enable fast token estimation</span>
            </label>
            <label class="checkbox_label" for="tfe-calibrate">
                <input id="tfe-calibrate" type="checkbox">
                <span>Auto-calibrate ratio from sparse samples</span>
            </label>
            <label for="tfe-ratio">Bytes per token</label>
            <input id="tfe-ratio" class="text_pole" type="number" min="1" max="10" step="0.05">
            <small class="opacity50p">Matches SillyTavern's own fallback (3.35). Raise it if counts run high.</small>
            <hr>
            <div class="tfe-row"><span>Active ratio</span><span id="tfe-ratio-now">—</span></div>
            <div class="tfe-row"><span>Session</span><span id="tfe-stats">—</span></div>
            <button id="tfe-reset" class="menu_button">Reset session counters</button>
        </div>
    </div>
</div>`;

export function buildSettingsUi() {
    const container = document.getElementById('extensions_settings');
    if (!container) {
        return false;
    }
    if (document.getElementById('tfe-enabled')) {
        return true;
    }
    container.insertAdjacentHTML('beforeend', TEMPLATE);

    const settings = getSettingsRoot();
    const enabled = document.getElementById('tfe-enabled');
    const calibrate = document.getElementById('tfe-calibrate');
    const ratio = document.getElementById('tfe-ratio');
    enabled.checked = !!settings.enabled;
    calibrate.checked = !!settings.autoCalibrate;
    ratio.value = String(settings.bytesPerToken);

    enabled.addEventListener('change', () => {
        settings.enabled = enabled.checked;
        saveSettings(settings);
        updatePanelStats();
    });
    calibrate.addEventListener('change', () => {
        settings.autoCalibrate = calibrate.checked;
        saveSettings(settings);
        updatePanelStats();
    });
    ratio.addEventListener('change', () => {
        const v = Number(ratio.value);
        settings.bytesPerToken = Number.isFinite(v) && v >= 1 ? v : DEFAULTS.bytesPerToken;
        ratio.value = String(settings.bytesPerToken);
        saveSettings(settings);
        updatePanelStats();
    });
    document.getElementById('tfe-reset').addEventListener('click', () => {
        resetStats();
        updatePanelStats();
        if (window.toastr) {
            window.toastr.success('Token estimate session counters reset');
        }
    });

    updatePanelStats();
    return true;
}

/**
 * ST may render #extensions_settings after extensions load. Poll briefly.
 * @param {() => void} [onReady]
 */
export function mountPanel(onReady) {
    if (buildSettingsUi()) {
        onReady?.();
        return;
    }
    let tries = 0;
    const timer = setInterval(() => {
        if (buildSettingsUi() || ++tries > 20) {
            clearInterval(timer);
            onReady?.();
        }
    }, 500);
}

export { MODULE_NAME };
