/**
 * Token Fast Estimate — settings panel.
 */

import { MODULE_NAME, DEFAULTS, getSettingsRoot, saveSettings, stats, resetStats } from './shared.js';
import { isPersisted, storeClear, storeCount } from './storage.js';

export function updatePanelStats() {
    const el = document.getElementById('tfe-stats');
    if (!el) {
        return;
    }
    const failed = stats.realFail ? ` · failed ${stats.realFail}` : '';
    el.textContent = `cache ${stats.served} · estimated ${stats.estimated} · backfilled ${stats.realOk}${failed}`;
}

export async function refreshPanelMeta() {
    const persistedEl = document.getElementById('tfe-persist');
    if (persistedEl) {
        persistedEl.textContent = isPersisted() ? 'IndexedDB (persistent)' : 'memory only — not persisted';
    }
    const countEl = document.getElementById('tfe-count');
    if (countEl) {
        countEl.textContent = String(await storeCount());
    }
}

let metaTimer = null;

export function isPanelTimerRunning() {
    return metaTimer !== null;
}

/**
 * Keep the meta row fresh: the persisted flag flips once IndexedDB opens and
 * the cached-entry count grows as backfills land, so a one-shot paint shows
 * stale values for the whole session.
 */
export function startPanelAutoRefresh(intervalMs = 2000) {
    if (metaTimer) {
        return;
    }
    metaTimer = setInterval(() => {
        if (!document.getElementById('tfe-persist')) {
            clearInterval(metaTimer);
            metaTimer = null;
            return;
        }
        void refreshPanelMeta();
        updatePanelStats();
    }, intervalMs);
}

export function setInactiveReason(reason) {
    const el = document.getElementById('tfe-persist');
    if (el) {
        el.textContent = 'INACTIVE: ' + reason;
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
            <label for="tfe-ratio">Bytes per token</label>
            <input id="tfe-ratio" class="text_pole" type="number" min="1" max="10" step="0.05">
            <small class="opacity50p">Matches SillyTavern's own fallback (3.35). Raise it if counts run high.</small>
            <hr>
            <div class="tfe-row"><span>Status</span><span id="tfe-persist">—</span></div>
            <div class="tfe-row"><span>Cached entries</span><span id="tfe-count">—</span></div>
            <div class="tfe-row"><span>Session</span><span id="tfe-stats">—</span></div>
            <button id="tfe-clear" class="menu_button">Clear cache</button>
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
    const ratio = document.getElementById('tfe-ratio');
    enabled.checked = !!settings.enabled;
    ratio.value = String(settings.bytesPerToken);

    enabled.addEventListener('change', () => {
        settings.enabled = enabled.checked;
        saveSettings(settings);
    });
    ratio.addEventListener('change', () => {
        const v = Number(ratio.value);
        settings.bytesPerToken = Number.isFinite(v) && v >= 1 ? v : DEFAULTS.bytesPerToken;
        ratio.value = String(settings.bytesPerToken);
        saveSettings(settings);
    });
    document.getElementById('tfe-clear').addEventListener('click', async () => {
        await storeClear();
        resetStats();
        updatePanelStats();
        await refreshPanelMeta();
        if (window.toastr) {
            window.toastr.success('Token estimate cache cleared');
        }
    });

    updatePanelStats();
    refreshPanelMeta();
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
