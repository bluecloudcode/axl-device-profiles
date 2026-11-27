// What an output write accepts. {value: x} is unwrapped. Digital: true/false, a number
// (0 = off, > 0 = on) or "on"/"off"/"true"/"false"/"1"/"0" in any case. Analog: a finite
// number or numeric string (engineering value when the channel is scaled). Anything
// else throws, so a malformed payload never silently writes 0 / switches an output off.
// Plain script: used by Node.js (require) and by the profile editor in the browser
// (window.AxlOutputValue).
(function (root) {
    'use strict';
    const ON_WORDS = ['on', 'true', '1'], OFF_WORDS = ['off', 'false', '0'];
    function describe(v) { try { return JSON.stringify(v); } catch (e) { return String(v); } }
    function outputValue(digital, payload) {
        if (payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'value')) payload = payload.value;
        if (digital) {
            if (typeof payload === 'boolean') return payload;
            if (typeof payload === 'number' && isFinite(payload) && payload >= 0) return payload > 0;
            if (typeof payload === 'string') {
                const w = payload.trim().toLowerCase();
                if (ON_WORDS.indexOf(w) >= 0) return true;
                if (OFF_WORDS.indexOf(w) >= 0) return false;
            }
            throw new Error('digital output needs true/false, on/off or 1/0, got ' + describe(payload));
        }
        const ok = typeof payload === 'number' || (typeof payload === 'string' && payload.trim() !== '');
        const n = ok ? Number(payload) : NaN;
        if (!isFinite(n)) throw new Error('analog output needs a number, got ' + describe(payload));
        return n;
    }
    if (typeof module !== 'undefined' && module.exports) module.exports = outputValue;
    else root.AxlOutputValue = outputValue;
})(typeof window !== 'undefined' ? window : this);
