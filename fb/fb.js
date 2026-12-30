/**
 * fb.js — ILC CloudPages Cross-Platform Client Library
 *
 * Abstracts the JXBrowser fb_client Java bridge behind an adapter pattern so
 * CloudPages can run identically in JXBrowser, on the web via an HTTP API, or
 * in demo mode with static data.
 *
 * Usage:
 *   <script src="fb.js"></script>          // IIFE → window.FB
 *   import FB from './fb.js';              // ES module
 *
 * @version 0.0.0-dev
 * @license MIT
 * @see https://ilcdocs.atlassian.net/wiki/spaces/CPG
 */
(function (root, factory) {
    // [11] UMD export
    if (typeof define === 'function' && define.amd) {
        define([], factory);
    } else if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FB = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // ═══════════════════════════════════════════════════════════════════
    // [2] Error Classes
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Base error class for all FB errors.
     * @param {string} message
     */
    function FBError(message) {
        var err = Error.call(this, message);
        this.name = 'FBError';
        this.message = message;
        this.stack = err.stack;
    }
    FBError.prototype = Object.create(Error.prototype);
    FBError.prototype.constructor = FBError;

    /**
     * Thrown when a sync method is called on an unsupported platform.
     * @param {string} method - The method name that was called.
     * @param {string} environment - The current environment.
     */
    function PlatformError(method, environment, message) {
        var msg = message || ('FB.' + method + '() is not available in "' + environment + '" mode. ' +
                  'Use FB.' + method + 'Async() for cross-platform support.');
        FBError.call(this, msg);
        this.name = 'PlatformError';
        this.method = method;
        this.environment = environment;
    }
    PlatformError.prototype = Object.create(FBError.prototype);
    PlatformError.prototype.constructor = PlatformError;

    /**
     * Thrown when a SQL query returns an error from the server.
     * @param {string} sql - The SQL that failed.
     * @param {string} errorMsg - The error message from the server.
     */
    function QueryError(sql, errorMsg) {
        FBError.call(this, errorMsg);
        this.name = 'QueryError';
        this.sql = sql;
        this.errorMsg = errorMsg;
    }
    QueryError.prototype = Object.create(FBError.prototype);
    QueryError.prototype.constructor = QueryError;

    /**
     * Thrown when a REST or Legacy API call returns an error.
     * @param {string} message - Error message.
     * @param {string|number} [httpCode] - HTTP status code if applicable.
     */
    function ApiError(message, httpCode) {
        FBError.call(this, message);
        this.name = 'ApiError';
        this.httpCode = httpCode || null;
    }
    ApiError.prototype = Object.create(FBError.prototype);
    ApiError.prototype.constructor = ApiError;

    // ═══════════════════════════════════════════════════════════════════
    // [3] Configuration & Defaults
    // ═══════════════════════════════════════════════════════════════════

    var _config = {
        environment: 'auto',
        apiBaseUrl: '/api/fb',
        demoData: null,
        demoDataElement: null,
        demoDataPath: null,
        statusElement: '#fb-status',
        progressElement: '#fb-progress',
        onPlatformOnly: 'warn',    // 'warn' | 'silent' | 'throw'
        requestTimeout: 30000,
        pageSlug: null,            // this page's name; starts every FB.*PluginInfoAsync channel
        serverTimeZone: null       // IANA id for FB.getServer* outside JXBrowser (web/demo); null = browser zone
    };

    // ═══════════════════════════════════════════════════════════════════
    // [4] Internal Utilities
    // ═══════════════════════════════════════════════════════════════════

    /** Internal log buffer */
    var _logBuffer = [];

    /**
     * Check if the Java bridge has a specific method.
     * JXBrowser throws when accessing non-existent members via typeof,
     * so we must use try/catch instead.
     * @param {object} obj - The bridge object (fb_client).
     * @param {string} name - Method name to check.
     * @returns {boolean}
     */
    function _hasBridgeMethod(obj, name) {
        try { return typeof obj[name] === 'function'; }
        catch (e) { return false; }
    }

    /** Serial number for the callback names handed to the Java bridge. */
    var _bridgeCbSeq = 0;

    /**
     * Run a bridge method that answers through a JavaScript callback.
     *
     * The bridge's async methods take the NAME of a global function and, when
     * the work finishes on its thread pool, call it back on the UI thread:
     *   browser.executeJs("myCallback({...json...})")
     * So the function has to be reachable as a bare identifier — a property of
     * window — and the value that arrives is already parsed by the JS engine,
     * not a string.
     *
     * Errors arrive through the same callback as {is_error, error_msg}, so this
     * resolves in both cases and leaves the checking to _parseAndCheck.
     *
     * There is deliberately no timeout. A Fishbowl query can legitimately run
     * for minutes, and a promise that rejects while the query is still running
     * would report a failure that did not happen.
     *
     * @param {function(string)} invoke - Called with the callback's name.
     * @returns {Promise<*>} Resolves with whatever the bridge passes back.
     */
    function _bridgeAsync(invoke) {
        return new Promise(function (resolve, reject) {
            var name = '__fbAsyncCb_' + (++_bridgeCbSeq);
            var settled = false;

            function release() {
                try { delete window[name]; }
                catch (e) { window[name] = undefined; }   // old IE-style hosts
            }

            window[name] = function (result) {
                if (settled) return;                      // a bridge that calls twice
                settled = true;
                release();
                resolve(result);
            };

            try {
                invoke(name);
            } catch (e) {
                settled = true;
                release();
                reject(e);
            }
        });
    }

    /**
     * Safely parse a JSON string. Returns the parsed value, or the
     * original value if it is already an object or if parsing fails.
     * @param {*} val
     * @returns {*}
     */
    function _safeParse(val) {
        if (val === null || val === undefined) return val;
        if (typeof val !== 'string') return val;
        try { return JSON.parse(val); } catch (e) { return val; }
    }

    /**
     * Parse a bridge return value and check for the is_error pattern.
     * For sync methods: returns parsed data, or the error object with is_error.
     * For async methods: returns parsed data, or throws QueryError/ApiError.
     * @param {*} raw - Raw return from bridge or adapter.
     * @param {boolean} throwOnError - If true, throw on is_error instead of returning.
     * @param {string} [sql] - Optional SQL for QueryError context.
     * @returns {*}
     */
    function _parseAndCheck(raw, throwOnError, sql) {
        var parsed = _safeParse(raw);

        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.is_error) {
            if (throwOnError) {
                if (sql) {
                    throw new QueryError(sql, parsed.error_msg || parsed.message || 'Unknown query error');
                }
                throw new ApiError(
                    parsed.error_msg || parsed.message || 'Unknown API error',
                    parsed.http_code || null
                );
            }
        }
        return parsed;
    }

    /**
     * Make a fetch request with timeout to the web API.
     * @param {string} path - Relative path appended to apiBaseUrl.
     * @param {object} [options] - fetch options (method, body, etc.)
     * @returns {Promise<*>} Parsed JSON response.
     */
    function _fetchJSON(path, options) {
        var url = _config.apiBaseUrl.replace(/\/+$/, '') + path;
        var opts = options || {};
        opts.headers = opts.headers || {};
        opts.headers['Content-Type'] = opts.headers['Content-Type'] || 'application/json';

        // AbortController for timeout
        var controller = null;
        var timeoutId = null;
        if (typeof AbortController !== 'undefined') {
            controller = new AbortController();
            opts.signal = controller.signal;
            timeoutId = setTimeout(function () { controller.abort(); }, _config.requestTimeout);
        }

        return fetch(url, opts).then(function (res) {
            if (timeoutId) clearTimeout(timeoutId);
            return res.json().then(function (data) {
                if (!res.ok) {
                    throw new ApiError(
                        (data && (data.error_msg || data.message)) || 'HTTP ' + res.status,
                        res.status
                    );
                }
                return data;
            });
        }).catch(function (err) {
            if (timeoutId) clearTimeout(timeoutId);
            if (err instanceof ApiError) throw err;
            throw new ApiError(err.message || 'Network error');
        });
    }

    /**
     * Guard that throws PlatformError if not in JXBrowser.
     * @param {string} method
     */
    function _syncGuard(method) {
        // Sync methods are available on the two in-client bridges (CloudPages
        // JXBrowser and the BI Script module); web/demo are async-only.
        if (_adapter && !(_adapter instanceof JXBrowserAdapter) && !(_adapter instanceof BiScriptAdapter)) {
            throw new PlatformError(method, FB.environment);
        }
    }

    /**
     * The check Fishbowl's server makes on every plugin query, made here first.
     * Same test as DataExportFpo.validateSQL, unchanged from 2025.11 to 2026.12:
     * trim, upper-case, startsWith("SELECT"). So a leading comment, WITH, SHOW or
     * "(" is refused, and nothing after the first word is looked at. Java's
     * trim() removes characters up to U+0020 only, so a no-break space is refused.
     *
     * In the client, Fishbowl opens an error box and the page gets no answer. In
     * demo mode nothing refused the query at all. The web backend and BI Script
     * do not go through that server method, so they are left alone.
     * @param {string} sql
     * @returns {string|null} The reason Fishbowl would refuse it, or null.
     */
    function _refusedQuery(sql) {
        if (!(_adapter instanceof JXBrowserAdapter) && !(_adapter instanceof DemoAdapter)) return null;
        var text = (sql === null || sql === undefined) ? '' : String(sql);
        if (text === '') return 'Queries cannot be empty.';
        if (/^[\u0000-\u0020]*SELECT/i.test(text)) return null;
        return "Queries must start with 'SELECT'. 'UPDATE' or 'DELETE' queries are not allowed. "
            + 'This one starts with: ' + text.trim().slice(0, 40);
    }

    /**
     * Handle platform-only methods that have no web/demo equivalent.
     * Behavior depends on config.onPlatformOnly: 'warn' | 'silent' | 'throw'.
     * @param {string} method
     * @param {*} [fallback] - Value to return if not throwing.
     * @returns {*}
     */
    function _platformWarn(method, fallback) {
        var msg = 'FB.' + method + '() is only available in JXBrowser. Current environment: "' + FB.environment + '".';
        if (_config.onPlatformOnly === 'throw') {
            throw new PlatformError(method, FB.environment);
        }
        if (_config.onPlatformOnly === 'warn') {
            console.warn('[FB] ' + msg);
        }
        return fallback !== undefined ? fallback : undefined;
    }

    /**
     * Update a DOM element's text content by selector.
     * @param {string} selector
     * @param {string} text
     */
    function _setDomText(selector, text) {
        if (typeof document === 'undefined') return;
        try {
            var el = document.querySelector(selector);
            if (el) el.textContent = text;
        } catch (e) { /* ignore bad selectors */ }
    }

    /**
     * Update a progress element's value (supports <progress>, width%, or data attribute).
     * @param {string} selector
     * @param {number} value - 0–100 or -1 for indeterminate.
     */
    function _setDomProgress(selector, value) {
        if (typeof document === 'undefined') return;
        try {
            var el = document.querySelector(selector);
            if (!el) return;
            if (el.tagName === 'PROGRESS') {
                if (value < 0) { el.removeAttribute('value'); }
                else { el.value = value; el.max = 100; }
            } else {
                el.style.width = (value < 0 ? 100 : value) + '%';
                el.setAttribute('data-progress', value);
            }
        } catch (e) { /* ignore */ }
    }

    // -- Plugin info checks ---------------------------------------------
    //
    // The same checks, in the same order and words, as PluginInfoStore.java in
    // the CloudPages plugin. Fishbowl drops an unknown table or an empty
    // channel from its row lookup instead of matching nothing, so a typo could
    // overwrite or delete another record's row. They run here too so that demo
    // mode refuses what the client refuses, and so that a bad row is found
    // before the first batch of a large save is sent.

    /** Rows per bridge call. The plugin refuses more. */
    var PLUGIN_INFO_MAX_ROWS = 500;
    var PLUGIN_INFO_MAX_CHANNEL = 255;

    /** Fishbowl's RecordTypeConst table names: the same from 22.4.1 to 2026.11. */
    var PLUGIN_INFO_TABLES = [
        'AccountGroup', 'BOM', 'BOMInstructionItem', 'BOMItem', 'Carrier', 'Category', 'CategoryGroup',
        'Company', 'Customer', 'InventoryLog', 'Location', 'LocationGroup', 'MO', 'MOItem',
        'PO', 'POItem', 'POSTransaction', 'Part', 'PartCategory', 'PartCost', 'PartToTree',
        'PartTree', 'Pick', 'PickItem', 'Post', 'PostPO', 'PostPOItem', 'PostSO',
        'PostSOItem', 'PostXO', 'PostXOItem', 'Product', 'ProductToTree', 'ProductTree', 'RMA',
        'RMAItem', 'Receipt', 'ReceiptItem', 'SO', 'SOItem', 'Ship', 'ShipItem',
        'SysUser', 'Tag', 'UserGroup', 'UserToLG', 'Vendor', 'WO', 'WOInstruction',
        'WOItem', 'WOPickDetail', 'XO', 'XOItem'
    ];

    /** A whole number in Java's int range, or text holding one. null when absent. */
    function _pluginInfoInt(row, field) {
        var v = row[field];
        if (v === undefined || v === null) return null;
        var n = NaN;
        if (typeof v === 'number') n = v;
        else if (typeof v === 'string' && /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(v.trim())) n = Number(v);
        if (Math.floor(n) !== n || n > 2147483647 || n < -2147483648) {
            throw new ApiError(field + ' must be a whole number');
        }
        return n;
    }

    /** The start of every channel this page owns, e.g. "qc-checklists:". */
    function _pluginInfoPrefix() {
        var slug = _config.pageSlug;
        if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(slug)) {
            throw new ApiError("Set FB.configure({ pageSlug: 'your-page' }) before using plugin info. " +
                'A slug is letters, digits, - and _.');
        }
        return slug + ':';
    }

    /** Channel names ignore case in Fishbowl. */
    function _pluginInfoOwns(prefix, channel) {
        return String(channel).toLowerCase().indexOf(prefix.toLowerCase()) === 0;
    }

    /**
     * Check one row or filter and return a clean copy of it.
     * @param {*} row
     * @param {string} prefix - From _pluginInfoPrefix().
     * @param {string} op - 'save' | 'get' | 'delete'. Only a get may leave out recordId and channel.
     * @returns {object}
     */
    function _pluginInfoRow(row, prefix, op) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            throw new ApiError('Expected an object with table, recordId and channel');
        }
        var full = op !== 'get';
        var fields = ['table', 'recordId', 'group', 'channel'];
        if (op === 'save') fields.push('info');
        Object.keys(row).forEach(function (f) {
            if (fields.indexOf(f) < 0) throw new ApiError('Unknown field "' + f + '"');
        });

        if (row.table === undefined || row.table === null) throw new ApiError('table is required');
        if (PLUGIN_INFO_TABLES.indexOf(row.table) < 0) {
            throw new ApiError('Unknown table "' + row.table + '" (names are case-sensitive)');
        }
        var out = { table: row.table };

        var recordId = _pluginInfoInt(row, 'recordId');
        if (recordId === null && full) throw new ApiError('recordId is required');
        if (recordId !== null && recordId < 1) throw new ApiError('recordId must be 1 or more');
        if (recordId !== null) out.recordId = recordId;

        var group = _pluginInfoInt(row, 'group');
        if (group === null && full) group = 0;
        if (group !== null) out.group = group;

        if (row.channel === undefined || row.channel === null) {
            if (full) throw new ApiError('channel is required');
        } else {
            if (typeof row.channel !== 'string') throw new ApiError('channel must be text');
            var channel = row.channel.trim();
            if (!channel) throw new ApiError("channel can't be blank");
            if (channel.length > PLUGIN_INFO_MAX_CHANNEL) {
                throw new ApiError('channel is longer than ' + PLUGIN_INFO_MAX_CHANNEL + ' characters');
            }
            // Not in the plugin: every page shares this storage, and the prefix keeps them apart.
            if (!_pluginInfoOwns(prefix, channel) || channel.length === prefix.length) {
                throw new ApiError('channel "' + channel + '" must start with "' + prefix + '" and a name');
            }
            out.channel = channel;
        }

        if (op === 'save') {
            if (row.info === undefined || row.info === null) throw new ApiError('info is required');
            out.info = row.info;
        }
        return out;
    }

    /** What the bridge would receive: undefined fields gone, dates as text, and a copy the page can't change later. */
    function _pluginInfoCopy(value) {
        var json;
        try { json = JSON.stringify(value); }
        catch (e) { throw new ApiError('Not valid JSON: ' + e.message); }
        if (json === undefined || json === 'null') throw new ApiError('Nothing was sent');
        return JSON.parse(json);
    }

    /** One row or an array of rows. Every row is checked before any is returned. */
    function _pluginInfoRows(rows) {
        var prefix = _pluginInfoPrefix();
        var list = _pluginInfoCopy(rows);
        if (!Array.isArray(list)) list = [list];
        if (!list.length) throw new ApiError('No rows to save');
        return list.map(function (row, i) {
            try { return _pluginInfoRow(row, prefix, 'save'); }
            catch (e) {
                throw list.length === 1 ? e : new ApiError('Row ' + (i + 1) + ': ' + e.message);
            }
        });
    }

    /** Reject anything but a clear success: a lost answer must not read as a saved row. */
    function _pluginInfoAnswer(raw) {
        var result = _parseAndCheck(raw, true);
        if (!result || result.is_error !== false) throw new ApiError('Fishbowl could not complete the request');
        return result;
    }

    // ═══════════════════════════════════════════════════════════════════
    // [5] JXBrowserAdapter
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Adapter that delegates directly to window.fb_client (Java bridge).
     * All methods are synchronous. Async variants wrap in Promise.resolve().
     * @constructor
     */
    function JXBrowserAdapter() {
        this.client = window.fb_client;
    }

    // -- Data Operations --

    /** @param {string} sql  @param {object} [params]  @returns {string} Raw JSON string */
    JXBrowserAdapter.prototype.runQuery = function (sql, params) {
        if (params && Object.keys(params).length > 0) {
            return this.client.runQueryParameters(sql, JSON.stringify(params));
        }
        return this.client.runQuery(sql);
    };

    /** @param {string} method  @param {string} path  @param {string} [body]  @returns {string} */
    JXBrowserAdapter.prototype.restApiCall = function (method, path, body) {
        return this.client.restApiCall(method, path, body || null);
    };

    /** @param {string} type  @param {string} payload  @returns {string} */
    JXBrowserAdapter.prototype.runApiJSON = function (type, payload) {
        return this.client.runApiJSON(type, payload);
    };

    /** @param {string} type  @param {string} csv  @returns {string} */
    JXBrowserAdapter.prototype.runImportCSV = function (type, csv) {
        return this.client.runImportCSV(type, csv);
    };

    /** @param {string} type  @param {string} json  @returns {string} */
    JXBrowserAdapter.prototype.runImportCSV_JSON = function (type, json) {
        return this.client.runImportCSV_JSON(type, json);
    };

    // -- Data Operations, asynchronous ----------------------------------
    //
    // The bridge runs these on its own thread pool and answers through a
    // callback, so the Fishbowl client stays responsive while the work runs.
    // The sync methods above block the UI thread for their whole duration —
    // on a slow query that is a frozen client, which is what these exist to
    // avoid.
    //
    // Each falls back to the sync call wrapped in a resolved promise when the
    // bridge does not carry the async method. A plugin build older than the
    // async work still returns the right answer; it just blocks while doing it.

    /** @param {string} sql  @param {object} [params]  @returns {Promise<*>} */
    JXBrowserAdapter.prototype.runQueryAsync = function (sql, params) {
        var self = this;
        // runQueryParametersAsync covers both cases: the bridge's own
        // runQueryAsync just calls it with an empty parameter object.
        if (_hasBridgeMethod(this.client, 'runQueryParametersAsync')) {
            var json = JSON.stringify(params || {});
            return _bridgeAsync(function (cb) {
                self.client.runQueryParametersAsync(sql, json, cb);
            });
        }
        return Promise.resolve().then(function () { return self.runQuery(sql, params); });
    };

    /** @param {string} method  @param {string} path  @param {string} [body]  @returns {Promise<*>} */
    JXBrowserAdapter.prototype.restApiCallAsync = function (method, path, body) {
        var self = this;
        if (_hasBridgeMethod(this.client, 'restApiCallAsync')) {
            return _bridgeAsync(function (cb) {
                self.client.restApiCallAsync(method, path, body || null, cb);
            });
        }
        return Promise.resolve().then(function () { return self.restApiCall(method, path, body); });
    };

    /** @param {string} type  @param {string} payload  @returns {Promise<*>} */
    JXBrowserAdapter.prototype.runApiJSONAsync = function (type, payload) {
        var self = this;
        if (_hasBridgeMethod(this.client, 'runApiJSONAsync')) {
            return _bridgeAsync(function (cb) {
                self.client.runApiJSONAsync(type, payload, cb);
            });
        }
        return Promise.resolve().then(function () { return self.runApiJSON(type, payload); });
    };

    /** @param {string} type  @param {string} csv  @returns {Promise<*>} */
    JXBrowserAdapter.prototype.runImportCSVAsync = function (type, csv) {
        var self = this;
        if (_hasBridgeMethod(this.client, 'runImportCSVAsync')) {
            return _bridgeAsync(function (cb) {
                self.client.runImportCSVAsync(type, csv, cb);
            });
        }
        return Promise.resolve().then(function () { return self.runImportCSV(type, csv); });
    };

    /** @param {string} type  @param {string} json  @returns {Promise<*>} */
    JXBrowserAdapter.prototype.runImportCSV_JSONAsync = function (type, json) {
        var self = this;
        if (_hasBridgeMethod(this.client, 'runImportCSV_JSONAsync')) {
            return _bridgeAsync(function (cb) {
                self.client.runImportCSV_JSONAsync(type, json, cb);
            });
        }
        return Promise.resolve().then(function () { return self.runImportCSV_JSON(type, json); });
    };

    // -- Hardware (2025.11 plugin and later) ----------------------------
    //
    // The hardware bridge answers differently from the data bridge, and the
    // difference is easy to get wrong:
    //
    //   data:     executeJs("cb(" + json + ")")           -> already parsed
    //   hardware: executeJs("cb(atob('" + b64 + "'))")    -> a JSON STRING
    //
    // Hardware base64-round-trips its payloads to sidestep escaping, so every
    // hardware answer arrives as text and has to be parsed here. Streams do
    // not use callbacks at all: barcode scans and inbound TCP bytes come
    // through window CustomEvents.

    /** Parse a hardware payload, which is always a JSON string. */
    function _hwParse(text) {
        if (typeof text !== 'string') return text;      // a future bridge that stops stringifying
        try { return JSON.parse(text); }
        catch (e) { return text; }
    }

    /** Run a hardware call that answers once, through a callback. */
    JXBrowserAdapter.prototype.hwAsync = function (invoke) {
        return _bridgeAsync(invoke).then(_hwParse);
    };

    /** Read a hardware call that answers synchronously with JSON text. */
    JXBrowserAdapter.prototype.hwSync = function (name, args) {
        if (!_hasBridgeMethod(this.client, name)) return null;
        return _hwParse(this.client[name].apply(this.client, args || []));
    };

    /**
     * The server's log messages.
     *
     * The bridge method is spelled `serverLogMessges` — the typo is in the Java
     * and has shipped for years, so it is what must be called. The name on this
     * side is spelled correctly, and that is the whole point of the wrapper.
     *
     * @returns {string}
     */
    JXBrowserAdapter.prototype.serverLogMessages = function () {
        if (_hasBridgeMethod(this.client, 'serverLogMessges')) {
            return this.client.serverLogMessges();
        }
        return '';
    };

    /** @returns {string} */
    JXBrowserAdapter.prototype.getCompanyName = function () {
        return this.client.getCompanyName();
    };

    /** @returns {string} */
    JXBrowserAdapter.prototype.getUsername = function () {
        return this.client.getUsername();
    };

    /** @returns {string} */
    JXBrowserAdapter.prototype.getUserEmail = function () {
        return this.client.getUserEmail();
    };

    /** @returns {number} */
    JXBrowserAdapter.prototype.getUserId = function () {
        return this.client.getUserId();
    };

    /** @returns {string[]} */
    JXBrowserAdapter.prototype.getUserGroupIds = function () {
        var raw = this.client.getUsersGroupIDs();
        // JXBrowser may return a Java List; convert to JS array
        if (raw && typeof raw.toArray === 'function') {
            return Array.prototype.slice.call(raw.toArray());
        }
        if (typeof raw === 'string') return _safeParse(raw);
        return raw;
    };

    /** @param {string} name  @returns {boolean} */
    JXBrowserAdapter.prototype.hasAccessRight = function (name) {
        return !!this.client.hasAccessRight(name);
    };

    /** @returns {string} */
    JXBrowserAdapter.prototype.getPluginName = function () {
        return this.client.getPluginName();
    };

    /** @returns {string} */
    JXBrowserAdapter.prototype.getModuleName = function () {
        return this.client.getModuleName();
    };

    /** @returns {number} */
    JXBrowserAdapter.prototype.getObjectId = function () {
        return this.client.getObjectId();
    };

    /** @param {string} group  @param {string} key  @returns {string} */
    JXBrowserAdapter.prototype.getPluginData = function (group, key) {
        return this.client.getPluginData(group, key);
    };

    /**
     * @param {string} group
     * @param {object|string} data - Key-value map or JSON string.
     * @returns {boolean}
     */
    JXBrowserAdapter.prototype.savePluginData = function (group, data) {
        var json = typeof data === 'string' ? data : JSON.stringify(data);
        return !!this.client.savePluginDataByGroup(group, json);
    };

    /** @param {string} group  @returns {boolean} */
    JXBrowserAdapter.prototype.deletePluginData = function (group) {
        return !!this.client.deletePluginData(group);
    };

    // -- Plugin Info (JSON kept against a Fishbowl record) --

    JXBrowserAdapter.prototype.hasPluginInfo = function () {
        return _hasBridgeMethod(this.client, 'savePluginInfoAsync');
    };

    /** @param {string} json - Up to 500 rows.  @returns {Promise<object>} {is_error, error_msg} */
    JXBrowserAdapter.prototype.savePluginInfoAsync = function (json) {
        var client = this.client;
        return _bridgeAsync(function (cb) { client.savePluginInfoAsync(json, cb); });
    };

    /** @param {string} json - Filter.  @returns {Promise<object>} {is_error, error_msg, rows} */
    JXBrowserAdapter.prototype.getPluginInfoAsync = function (json) {
        var client = this.client;
        return _bridgeAsync(function (cb) { client.getPluginInfoAsync(json, cb); });
    };

    /** @param {string} json - Filter.  @returns {Promise<object>} {is_error, error_msg} */
    JXBrowserAdapter.prototype.deletePluginInfoAsync = function (json) {
        var client = this.client;
        return _bridgeAsync(function (cb) { client.deletePluginInfoAsync(json, cb); });
    };

    // -- UI Operations --

    JXBrowserAdapter.prototype.dialogStatus = function (msg) { this.client.dialogStatus(msg); };
    JXBrowserAdapter.prototype.pbUpdate = function (value) { this.client.pbUpdate(value); };
    JXBrowserAdapter.prototype.dialogClose = function () { return this.client.dialogClose(); };
    JXBrowserAdapter.prototype.showStatusBar = function (show) { this.client.showStatusBar(show); };
    JXBrowserAdapter.prototype.toggleFullscreen = function () { this.client.toggleFullscreen(); };

    /**
     * @param {string} title  @param {string} ext  @param {string} desc
     * @param {string} b64  @param {string} [name]  @param {boolean} [open]
     */
    JXBrowserAdapter.prototype.saveDataToFile = function (title, ext, desc, b64, name, open) {
        this.client.saveDataToFile(title, ext, desc, b64, name || '', !!open);
    };

    /** @param {string} path  @returns {string} */
    JXBrowserAdapter.prototype.getResourceFileString = function (path) {
        return this.client.getResourceFileString(path);
    };

    /** @param {string} path  @returns {string} */
    JXBrowserAdapter.prototype.getResourceFileBase64 = function (path) {
        return this.client.getResourceFileAsBase64(path);
    };

    // -- Platform-Only Operations --

    JXBrowserAdapter.prototype.hyperLink = function (module, param) { this.client.hyperLink(module, param); };
    JXBrowserAdapter.prototype.reloadObject = function () { return this.client.reloadObject(); };
    JXBrowserAdapter.prototype.runScheduledTask = function (name) { this.client.runScheduledTask(name); };
    JXBrowserAdapter.prototype.previewReport = function (id, params) { this.client.previewReport(String(id), params); };

    JXBrowserAdapter.prototype.getReportPDF = function (id, params, throwEx) {
        return this.client.getReportPDF(String(id), params, !!throwEx);
    };

    JXBrowserAdapter.prototype.getMergedReportsPDF = function (dict) {
        return this.client.getMergedReportsPDF(dict);
    };

    JXBrowserAdapter.prototype.localPrinters = function () {
        return this.client.localPrinters();
    };

    JXBrowserAdapter.prototype.printPDF = function (printer, b64, dialog) {
        this.client.printPDF(printer, b64, !!dialog);
    };

    JXBrowserAdapter.prototype.printReportPDF = function (printer, copies, id, params, throwEx) {
        this.client.printReportPDF(printer, copies, String(id), params, !!throwEx);
    };

    JXBrowserAdapter.prototype.printMergedReportsPDF = function (printer, copies, dict) {
        this.client.printMergedReportsPDF(printer, copies, dict);
    };

    JXBrowserAdapter.prototype.printMultipleReports = function (dict, printer) {
        this.client.printMultipleReports_JasperReports(dict, printer);
    };

    JXBrowserAdapter.prototype.printZPL = function (printer, zpl) {
        this.client.printZPL(printer, zpl);
    };

    // -- Logging --

    JXBrowserAdapter.prototype.logInformation = function (msg) { this.client.logInformation(msg); };
    JXBrowserAdapter.prototype.logError = function (msg) { this.client.logError(msg); };
    JXBrowserAdapter.prototype.logMessages = function () { return this.client.logMessages(); };

    // -- Timezone --

    JXBrowserAdapter.prototype.getTimeForServer = function (tz) {
        if (_hasBridgeMethod(this.client, 'getTimeForServer')) {
            return this.client.getTimeForServer(tz);
        }
        return _tzGetTimeForServer(tz);
    };

    // -- Server time & raw queries (CloudPages builds with ServerTime) --
    //
    // Fishbowl stores DATETIMEs as the Fishbowl server's wall clock. runQuery
    // hands them back shifted into the client JVM's zone; the *Raw calls return
    // them exactly as stored. Older builds lack these methods - they throw rather
    // than quietly answer with shifted times.

    JXBrowserAdapter.prototype.hasServerTime = function () {
        return _hasBridgeMethod(this.client, 'getServerNow');
    };

    JXBrowserAdapter.prototype._requireServerTime = function (method) {
        if (!this.hasServerTime()) {
            throw new PlatformError(method, 'jxbrowser',
                'FB.' + method + '() needs a CloudPages plugin build with server time support ' +
                '(fb_client.getServerNow). Check FB.hasServerTime before calling it.');
        }
    };

    /** @param {string} sql  @param {object} [params]  @returns {string} Raw JSON string */
    JXBrowserAdapter.prototype.runQueryRaw = function (sql, params) {
        this._requireServerTime('queryRaw');
        if (params && Object.keys(params).length > 0) {
            return this.client.runQueryParametersRaw(sql, JSON.stringify(params));
        }
        return this.client.runQueryRaw(sql);
    };

    /** @param {string} sql  @param {object} [params]  @returns {Promise<*>} */
    JXBrowserAdapter.prototype.runQueryRawAsync = function (sql, params) {
        var self = this;
        this._requireServerTime('queryRawAsync');
        if (_hasBridgeMethod(this.client, 'runQueryParametersRawAsync')) {
            var json = JSON.stringify(params || {});
            return _bridgeAsync(function (cb) {
                self.client.runQueryParametersRawAsync(sql, json, cb);
            });
        }
        return Promise.resolve().then(function () { return self.runQueryRaw(sql, params); });
    };

    JXBrowserAdapter.prototype.getServerTimeInfo = function (refresh) {
        this._requireServerTime('getServerTimeInfo');
        return _safeParse(refresh ? this.client.refreshServerTimeInfo() : this.client.getServerTimeInfo());
    };
    JXBrowserAdapter.prototype.getServerTimeZoneId = function () {
        this._requireServerTime('getServerTimeZoneId');
        return this.client.getServerTimeZoneId();
    };
    JXBrowserAdapter.prototype.getServerNow = function () {
        this._requireServerTime('getServerNow');
        return this.client.getServerNow();
    };
    JXBrowserAdapter.prototype.getServerToday = function () {
        this._requireServerTime('getServerToday');
        return this.client.getServerToday();
    };

    // ═══════════════════════════════════════════════════════════════════
    // [6] WebAdapter
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Adapter that delegates data operations to an HTTP API server.
     * Sync methods throw PlatformError. Async methods use fetch().
     * @constructor
     */
    function WebAdapter() {}

    // The web backend reads MySQL itself, so its rows already carry the stored
    // DATETIME values; a raw query is the same request.
    WebAdapter.prototype.runQueryRawAsync = function (sql, params) {
        return this.runQueryAsync(sql, params);
    };

    // -- Async Data Operations --

    WebAdapter.prototype.runQueryAsync = function (sql, params) {
        return _fetchJSON('/query', {
            method: 'POST',
            body: JSON.stringify({ sql: sql, params: params || {} })
        });
    };

    WebAdapter.prototype.restApiCallAsync = function (method, path, body) {
        return _fetchJSON('/rest-api', {
            method: 'POST',
            body: JSON.stringify({ method: method, path: path, body: body || null })
        });
    };

    WebAdapter.prototype.runApiJSONAsync = function (type, payload) {
        return _fetchJSON('/legacy-api', {
            method: 'POST',
            body: JSON.stringify({ request_type: type, payload: payload })
        });
    };

    WebAdapter.prototype.runImportCSVAsync = function (type, csv) {
        return _fetchJSON('/import-csv', {
            method: 'POST',
            body: JSON.stringify({ import_type: type, csv_data: csv })
        });
    };

    WebAdapter.prototype.runImportCSV_JSONAsync = function (type, json) {
        return _fetchJSON('/import-csv-json', {
            method: 'POST',
            body: JSON.stringify({ import_type: type, json_list: json })
        });
    };

    /** @returns {Promise<object>} { companyName, username, email, userId, groups } */
    WebAdapter.prototype._getUserInfo = function () {
        if (this._userInfoCache) return Promise.resolve(this._userInfoCache);
        var self = this;
        return _fetchJSON('/user/info', { method: 'GET' }).then(function (data) {
            self._userInfoCache = data;
            return data;
        });
    };

    WebAdapter.prototype.getCompanyNameAsync = function () {
        return this._getUserInfo().then(function (u) { return u.companyName || ''; });
    };

    WebAdapter.prototype.getUsernameAsync = function () {
        return this._getUserInfo().then(function (u) { return u.username || ''; });
    };

    WebAdapter.prototype.getUserEmailAsync = function () {
        return this._getUserInfo().then(function (u) { return u.email || ''; });
    };

    WebAdapter.prototype.getUserIdAsync = function () {
        return this._getUserInfo().then(function (u) { return u.userId || 0; });
    };

    WebAdapter.prototype.getUserGroupIdsAsync = function () {
        return this._getUserInfo().then(function (u) { return u.groups || []; });
    };

    WebAdapter.prototype.hasAccessRightAsync = function (name) {
        return _fetchJSON('/user/access-right', {
            method: 'POST',
            body: JSON.stringify({ name: name })
        }).then(function (data) { return !!data.hasRight; });
    };

    /** @returns {Promise<object>} { pluginName, moduleName, objectId } */
    WebAdapter.prototype._getContextInfo = function () {
        if (this._contextCache) return Promise.resolve(this._contextCache);
        var self = this;
        return _fetchJSON('/context/info', { method: 'GET' }).then(function (data) {
            self._contextCache = data;
            return data;
        });
    };

    WebAdapter.prototype.getPluginNameAsync = function () {
        return this._getContextInfo().then(function (c) { return c.pluginName || ''; });
    };

    WebAdapter.prototype.getModuleNameAsync = function () {
        return this._getContextInfo().then(function (c) { return c.moduleName || ''; });
    };

    WebAdapter.prototype.getObjectIdAsync = function () {
        return this._getContextInfo().then(function (c) { return c.objectId || 0; });
    };

    // -- Plugin Data (dual storage: localStorage + HTTP API) --

    WebAdapter.prototype.getPluginDataAsync = function (group, key) {
        var lsKey = 'fb_plugin_' + group + '_' + key;
        return _fetchJSON('/plugin-data?group=' + encodeURIComponent(group) + '&key=' + encodeURIComponent(key), {
            method: 'GET'
        }).then(function (data) {
            var val = (data && data.value !== undefined) ? data.value : null;
            // Update localStorage cache
            if (val !== null && typeof localStorage !== 'undefined') {
                try { localStorage.setItem(lsKey, val); } catch (e) { /* ignore */ }
            }
            return val;
        }).catch(function () {
            // Fallback to localStorage
            if (typeof localStorage !== 'undefined') {
                try { return localStorage.getItem(lsKey); } catch (e) { return null; }
            }
            return null;
        });
    };

    WebAdapter.prototype.savePluginDataAsync = function (group, data) {
        var json = typeof data === 'string' ? data : JSON.stringify(data);
        // Write to localStorage immediately
        if (typeof localStorage !== 'undefined') {
            try {
                var map = _safeParse(json);
                if (map && typeof map === 'object') {
                    Object.keys(map).forEach(function (key) {
                        localStorage.setItem('fb_plugin_' + group + '_' + key, map[key]);
                    });
                }
            } catch (e) { /* ignore */ }
        }
        return _fetchJSON('/plugin-data', {
            method: 'POST',
            body: JSON.stringify({ group: group, data: json })
        }).then(function () { return true; }).catch(function () { return true; }); // localStorage write still succeeded
    };

    WebAdapter.prototype.deletePluginDataAsync = function (group) {
        // Clear localStorage entries for group
        if (typeof localStorage !== 'undefined') {
            try {
                var prefix = 'fb_plugin_' + group + '_';
                var keys = [];
                for (var i = 0; i < localStorage.length; i++) {
                    var k = localStorage.key(i);
                    if (k && k.indexOf(prefix) === 0) keys.push(k);
                }
                keys.forEach(function (k) { localStorage.removeItem(k); });
            } catch (e) { /* ignore */ }
        }
        return _fetchJSON('/plugin-data?group=' + encodeURIComponent(group), {
            method: 'DELETE'
        }).then(function () { return true; }).catch(function () { return true; });
    };

    // -- UI (browser-native) --

    WebAdapter.prototype.dialogStatus = function (msg) {
        _setDomText(_config.statusElement, msg);
        console.log('[FB Status] ' + msg);
    };

    WebAdapter.prototype.pbUpdate = function (value) {
        _setDomProgress(_config.progressElement, value);
    };

    WebAdapter.prototype.dialogClose = function () {
        try { window.close(); } catch (e) { /* some browsers block this */ }
        return true;
    };

    WebAdapter.prototype.showStatusBar = function (show) {
        if (typeof document === 'undefined') return;
        try {
            var el = document.querySelector(_config.statusElement);
            if (el) el.style.display = show ? '' : 'none';
        } catch (e) { /* ignore */ }
    };

    WebAdapter.prototype.toggleFullscreen = function () {
        if (typeof document === 'undefined') return;
        if (!document.fullscreenElement) {
            (document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen ||
             document.documentElement.msRequestFullscreen || function () {}).call(document.documentElement);
        } else {
            (document.exitFullscreen || document.webkitExitFullscreen ||
             document.msExitFullscreen || function () {}).call(document);
        }
    };

    WebAdapter.prototype.saveDataToFile = function (title, ext, desc, b64, name, open) {
        var filename = (name || title || 'download') + (name && name.indexOf('.') >= 0 ? '' : '.' + ext);
        try {
            var binary = atob(b64);
            var bytes = new Uint8Array(binary.length);
            for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            var blob = new Blob([bytes], { type: 'application/octet-stream' });
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(a.href);
        } catch (e) {
            console.error('[FB] saveFile error:', e);
        }
    };

    WebAdapter.prototype.getResourceFileStringAsync = function (path) {
        return fetch(path).then(function (res) {
            if (!res.ok) return '';
            return res.text();
        }).catch(function () { return ''; });
    };

    WebAdapter.prototype.getResourceFileBase64Async = function (path) {
        return fetch(path).then(function (res) {
            if (!res.ok) return '';
            return res.arrayBuffer();
        }).then(function (buf) {
            if (!buf) return '';
            var bytes = new Uint8Array(buf);
            var binary = '';
            for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
            return btoa(binary);
        }).catch(function () { return ''; });
    };

    // -- Logging --

    WebAdapter.prototype.logInformation = function (msg) {
        console.log('[FB] ' + msg);
    };

    WebAdapter.prototype.logError = function (msg) {
        console.error('[FB] ' + msg);
    };

    WebAdapter.prototype.logAsync = function (level, msg) {
        return _fetchJSON('/log', {
            method: 'POST',
            body: JSON.stringify({ level: level, message: msg })
        }).catch(function () { /* best-effort */ });
    };

    // ═══════════════════════════════════════════════════════════════════
    // [7] DemoAdapter
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Returns pre-configured static data. Sources (in priority order):
     * 1. Inline demoData object from configure()
     * 2. <script type="application/json"> tag (demoDataElement)
     * 3. Fetched JSON files from demoDataPath
     * @constructor
     */
    function DemoAdapter() {
        this._data = null;
        this._loaded = false;
    }

    /**
     * Ensure demo data is loaded from the configured source.
     * @returns {Promise<object>}
     */
    DemoAdapter.prototype._ensureLoaded = function () {
        if (this._loaded) return Promise.resolve(this._data);
        var self = this;

        // Source 1: Inline object
        if (_config.demoData && typeof _config.demoData === 'object') {
            self._data = _config.demoData;
            self._loaded = true;
            return Promise.resolve(self._data);
        }

        // Source 2: Script tag
        if (_config.demoDataElement && typeof document !== 'undefined') {
            try {
                var el = document.querySelector(_config.demoDataElement);
                if (el && el.textContent) {
                    self._data = JSON.parse(el.textContent);
                    self._loaded = true;
                    return Promise.resolve(self._data);
                }
            } catch (e) {
                console.warn('[FB Demo] Failed to parse demoDataElement:', e);
            }
        }

        // Source 3: URL path
        if (_config.demoDataPath) {
            var basePath = _config.demoDataPath.replace(/\/+$/, '');
            return fetch(basePath + '/data.json').then(function (res) {
                return res.json();
            }).then(function (data) {
                self._data = data;
                self._loaded = true;
                return data;
            }).catch(function () {
                self._data = {};
                self._loaded = true;
                return self._data;
            });
        }

        // No source configured
        self._data = {};
        self._loaded = true;
        return Promise.resolve(self._data);
    };

    /**
     * Find matching demo data for a query. Logic:
     * 1. Check if the SQL matches a <script> tag ID key in demo queries
     * 2. Exact SQL string match
     * 3. Longest substring match
     * 4. Empty array fallback
     *
     * A matched entry may be a function instead of a rows array (only possible
     * when demoData is passed inline via configure(), since JSON cannot hold
     * functions). It is called with (params, sql) and its return value is used
     * as the rows — this lets demo pages honor query parameters (filters,
     * date ranges) instead of always returning the same static rows.
     * @param {string} sql
     * @param {object} [params] - Query parameters, forwarded to function-valued entries.
     * @returns {Promise<Array>}
     */
    DemoAdapter.prototype._matchQuery = function (sql, params) {
        return this._ensureLoaded().then(function (data) {
            var queries = (data && data.queries) || {};
            var trimmedSql = (sql || '').trim();
            function resolveEntry(v) {
                return (typeof v === 'function') ? v(params || {}, trimmedSql) : v;
            }

            // 1. Check if SQL text matches the content of a <script> tag, and
            //    that tag's ID is a key in the queries map.
            if (typeof document !== 'undefined') {
                var scripts = document.querySelectorAll('script[type="text/plain"]');
                for (var i = 0; i < scripts.length; i++) {
                    var scriptEl = scripts[i];
                    if (scriptEl.id && scriptEl.textContent.trim() === trimmedSql) {
                        if (queries[scriptEl.id] !== undefined) {
                            return resolveEntry(queries[scriptEl.id]);
                        }
                    }
                }
            }

            // 2. Exact SQL match
            if (queries[trimmedSql] !== undefined) return resolveEntry(queries[trimmedSql]);

            // 3. Longest substring match
            var bestKey = null;
            var bestLen = 0;
            var keys = Object.keys(queries);
            for (var j = 0; j < keys.length; j++) {
                var key = keys[j];
                if (trimmedSql.indexOf(key) >= 0 && key.length > bestLen) {
                    bestKey = key;
                    bestLen = key.length;
                }
                if (key.indexOf(trimmedSql) >= 0 && trimmedSql.length > bestLen) {
                    bestKey = key;
                    bestLen = trimmedSql.length;
                }
            }
            if (bestKey !== null) return resolveEntry(queries[bestKey]);

            // 4. Fallback
            return [];
        });
    };

    DemoAdapter.prototype.runQueryAsync = function (sql, params) {
        return this._matchQuery(sql, params);
    };

    // Demo data is already literal strings.
    DemoAdapter.prototype.runQueryRawAsync = function (sql, params) {
        return this.runQueryAsync(sql, params);
    };

    DemoAdapter.prototype.restApiCallAsync = function () {
        return this._ensureLoaded().then(function (data) {
            return (data && data.restApi) || { http_code: '200', response: '{}' };
        });
    };

    DemoAdapter.prototype.runApiJSONAsync = function () {
        return this._ensureLoaded().then(function (data) {
            return (data && data.legacyApi) || {};
        });
    };

    DemoAdapter.prototype.runImportCSVAsync = function () {
        return Promise.resolve({ is_error: false, status: 'demo' });
    };

    DemoAdapter.prototype.runImportCSV_JSONAsync = function () {
        return Promise.resolve({ is_error: false, status: 'demo' });
    };

    DemoAdapter.prototype.getCompanyNameAsync = function () {
        return this._ensureLoaded().then(function (d) { return (d.user && d.user.companyName) || 'Demo Company'; });
    };

    DemoAdapter.prototype.getUsernameAsync = function () {
        return this._ensureLoaded().then(function (d) { return (d.user && d.user.username) || 'demo'; });
    };

    DemoAdapter.prototype.getUserEmailAsync = function () {
        return this._ensureLoaded().then(function (d) { return (d.user && d.user.email) || 'demo@example.com'; });
    };

    DemoAdapter.prototype.getUserIdAsync = function () {
        return this._ensureLoaded().then(function (d) { return (d.user && d.user.userId) || 1; });
    };

    DemoAdapter.prototype.getUserGroupIdsAsync = function () {
        return this._ensureLoaded().then(function (d) { return (d.user && d.user.groups) || []; });
    };

    DemoAdapter.prototype.hasAccessRightAsync = function () {
        return Promise.resolve(true); // Demo always has access
    };

    DemoAdapter.prototype.getPluginNameAsync = function () {
        return this._ensureLoaded().then(function (d) { return (d.context && d.context.pluginName) || 'DemoPlugin'; });
    };

    DemoAdapter.prototype.getModuleNameAsync = function () {
        return this._ensureLoaded().then(function (d) { return (d.context && d.context.moduleName) || 'DemoModule'; });
    };

    DemoAdapter.prototype.getObjectIdAsync = function () {
        return this._ensureLoaded().then(function (d) { return (d.context && d.context.objectId) || 0; });
    };

    // Plugin Data — in-memory + localStorage for demo
    DemoAdapter.prototype._pluginStore = {};

    DemoAdapter.prototype.getPluginDataAsync = function (group, key) {
        var storeKey = group + '::' + key;
        if (this._pluginStore[storeKey] !== undefined) {
            return Promise.resolve(this._pluginStore[storeKey]);
        }
        if (typeof localStorage !== 'undefined') {
            try {
                var val = localStorage.getItem('fb_demo_' + storeKey);
                if (val !== null) return Promise.resolve(val);
            } catch (e) { /* ignore */ }
        }
        return Promise.resolve(null);
    };

    DemoAdapter.prototype.savePluginDataAsync = function (group, data) {
        var map = typeof data === 'string' ? _safeParse(data) : data;
        if (map && typeof map === 'object') {
            var self = this;
            Object.keys(map).forEach(function (key) {
                var storeKey = group + '::' + key;
                self._pluginStore[storeKey] = map[key];
                if (typeof localStorage !== 'undefined') {
                    try { localStorage.setItem('fb_demo_' + storeKey, map[key]); } catch (e) { /* ignore */ }
                }
            });
        }
        return Promise.resolve(true);
    };

    DemoAdapter.prototype.deletePluginDataAsync = function (group) {
        var self = this;
        Object.keys(self._pluginStore).forEach(function (k) {
            if (k.indexOf(group + '::') === 0) delete self._pluginStore[k];
        });
        if (typeof localStorage !== 'undefined') {
            try {
                var prefix = 'fb_demo_' + group + '::';
                var keys = [];
                for (var i = 0; i < localStorage.length; i++) {
                    var k = localStorage.key(i);
                    if (k && k.indexOf(prefix) === 0) keys.push(k);
                }
                keys.forEach(function (k) { localStorage.removeItem(k); });
            } catch (e) { /* ignore */ }
        }
        return Promise.resolve(true);
    };

    // Plugin Info — localStorage, one entry per row. _infoStore holds only the
    // rows localStorage would not take (blocked or full).
    DemoAdapter.prototype._infoStore = {};

    /** The row's key in Fishbowl. Channel names ignore case. */
    function _demoInfoKey(r) {
        return 'fb_demoinfo::' + [r.table, r.recordId, r.group, r.channel.toLowerCase()].join('::');
    }

    DemoAdapter.prototype.hasPluginInfo = function () { return true; };

    DemoAdapter.prototype.savePluginInfoAsync = function (json) {
        var store = this._infoStore;
        JSON.parse(json).forEach(function (row) {
            var key = _demoInfoKey(row);
            var text = JSON.stringify(row);
            try { localStorage.setItem(key, text); delete store[key]; }
            catch (e) { store[key] = text; }
        });
        return Promise.resolve({ is_error: false });
    };

    DemoAdapter.prototype.getPluginInfoAsync = function (json) {
        var f = JSON.parse(json);
        var found = {};
        try {
            for (var i = 0; i < localStorage.length; i++) {
                var k = localStorage.key(i);
                if (k.indexOf('fb_demoinfo::') === 0) found[k] = localStorage.getItem(k);
            }
        } catch (e) { /* storage blocked: _infoStore has the rows */ }
        var store = this._infoStore;
        Object.keys(store).forEach(function (k) { found[k] = store[k]; });

        var rows = Object.keys(found).sort().map(function (k) { return JSON.parse(found[k]); });
        return Promise.resolve({
            is_error: false,
            rows: rows.filter(function (r) {
                return r.table === f.table &&
                    (f.recordId === undefined || r.recordId === f.recordId) &&
                    (f.group === undefined || r.group === f.group) &&
                    (f.channel === undefined || r.channel.toLowerCase() === f.channel.toLowerCase());
            })
        });
    };

    DemoAdapter.prototype.deletePluginInfoAsync = function (json) {
        var key = _demoInfoKey(JSON.parse(json));
        delete this._infoStore[key];
        try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
        return Promise.resolve({ is_error: false });
    };

    // UI — same browser-native as WebAdapter
    DemoAdapter.prototype.dialogStatus = WebAdapter.prototype.dialogStatus;
    DemoAdapter.prototype.pbUpdate = WebAdapter.prototype.pbUpdate;
    DemoAdapter.prototype.dialogClose = WebAdapter.prototype.dialogClose;
    DemoAdapter.prototype.showStatusBar = WebAdapter.prototype.showStatusBar;
    DemoAdapter.prototype.toggleFullscreen = WebAdapter.prototype.toggleFullscreen;
    DemoAdapter.prototype.saveDataToFile = WebAdapter.prototype.saveDataToFile;
    DemoAdapter.prototype.getResourceFileStringAsync = WebAdapter.prototype.getResourceFileStringAsync;
    DemoAdapter.prototype.getResourceFileBase64Async = WebAdapter.prototype.getResourceFileBase64Async;

    // Logging
    DemoAdapter.prototype.logInformation = function (msg) { console.log('[FB Demo] ' + msg); };
    DemoAdapter.prototype.logError = function (msg) { console.error('[FB Demo] ' + msg); };

    // ═══════════════════════════════════════════════════════════════════
    // [5b] BiScriptAdapter
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Adapter for the Fishbowl **BI Script / BI Report** module.
     *
     * Unlike CloudPages (which expose a single `window.fb_client` bridge object),
     * the BI Script editor injects its bridge as individual functions directly on
     * `window` — `runQuery`, `runQueryAsync`, `getUser`, `hasUserAccess`,
     * `runRestApiAsync`, `runApiRequest`, `getProperty`, `openModule`,
     * `saveSettings`/`loadSettings`, `saveReportData`/`loadReportData`, plus a set
     * of domain helpers. (Source: BiBrowser.java, FB 2026.5.)
     *
     * This adapter maps the overlapping surface onto the standard FB.* contract so
     * a page written for CloudPages runs unchanged inside a BI Script, and exposes
     * the BI-native extras under `FB.bi.*`.
     *
     * Notable differences handled here:
     *  - BI `runQuery` has NO parameter binding, so :name params are bound
     *    client-side (safely quoted) before the call.
     *  - BI `runQuery` returns a JSON **string** of rows (or null on error);
     *    `runQueryAsync` returns an already-parsed array (and rejects on error).
     *  - `getUser()` returns the SysUser JSON with password, MFA secret and the
     *    group-relation list stripped by the server — so group IDs aren't
     *    available (getUserGroupIds returns []).
     *  - There is no sync REST, no CSV import, no report/print bridge, and no
     *    CloudPages dialog UI — those throw PlatformError.
     */
    function BiScriptAdapter() {
        this.w = (typeof window !== 'undefined') ? window : {};
        this._user = undefined; // cached parsed getUser() result
    }

    function _biUnsupported(method) { throw new PlatformError(method, 'biscript'); }

    /** Bind :name params into a SQL string, quoting/escaping safely (BI has no binder). */
    function _biBind(sql, params) {
        if (!params || typeof params !== 'object') return sql;
        return String(sql).replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, function (m, name) {
            if (!Object.prototype.hasOwnProperty.call(params, name)) return m;
            var v = params[name];
            if (v === null || v === undefined) return 'NULL';
            if (typeof v === 'number') return String(v);
            if (typeof v === 'boolean') return v ? '1' : '0';
            return "'" + String(v).replace(/'/g, "''") + "'";
        });
    }

    BiScriptAdapter.prototype._getUser = function () {
        if (this._user === undefined) {
            try { this._user = _safeParse(this.w.getUser()) || {}; }
            catch (e) { this._user = {}; }
        }
        return this._user;
    };

    // -- Data operations --
    BiScriptAdapter.prototype.runQuery = function (sql, params) {
        var raw = this.w.runQuery(_biBind(sql, params));
        if (raw === null || raw === undefined) {
            return { is_error: true, error_msg: 'BI runQuery returned no data (query rejected or errored).' };
        }
        return raw; // JSON string; facade _parseAndCheck will parse
    };
    BiScriptAdapter.prototype.runQueryAsync = function (sql, params) {
        var self = this;
        return Promise.resolve(this.w.runQueryAsync(_biBind(sql, params)))
            .catch(function (e) { throw new QueryError(sql, (e && (e.message || e.error_msg)) || String(e)); });
    };
    BiScriptAdapter.prototype.restApiCall = function () { _biUnsupported('restApi'); };
    BiScriptAdapter.prototype.restApiCallAsync = function (method, path, body) {
        var req = { path: path, method: method || 'GET' };
        if (body !== null && body !== undefined) req.body = (typeof body === 'string') ? body : JSON.stringify(body);
        return Promise.resolve(this.w.runRestApiAsync(req));
    };
    BiScriptAdapter.prototype.runApiJSON = function (type, payload) {
        return this.w.runApiRequest(type, (typeof payload === 'string') ? payload : JSON.stringify(payload || {}));
    };
    BiScriptAdapter.prototype.runImportCSV = function () { _biUnsupported('importCSV'); };
    BiScriptAdapter.prototype.runImportCSV_JSON = function () { _biUnsupported('importCSVFromJSON'); };

    // -- User & context --
    BiScriptAdapter.prototype.getCompanyName = function () {
        var u = this._getUser(); return u.companyName || null;
    };
    BiScriptAdapter.prototype.getUsername = function () {
        var u = this._getUser(); return u.userName || u.username || null;
    };
    BiScriptAdapter.prototype.getUserEmail = function () {
        var u = this._getUser(); return u.email || null;
    };
    BiScriptAdapter.prototype.getUserId = function () {
        var u = this._getUser(); return (u.id !== undefined ? u.id : (u.userId !== undefined ? u.userId : null));
    };
    BiScriptAdapter.prototype.getUserGroupIds = function () {
        // getUser() strips the group-relation list server-side; not available in BI.
        return [];
    };
    BiScriptAdapter.prototype.hasAccessRight = function (name) {
        return !!this.w.hasUserAccess(name);
    };
    BiScriptAdapter.prototype.getPluginName = function () { return 'BI Script'; };
    BiScriptAdapter.prototype.getModuleName = function () { return 'BI Script'; };
    BiScriptAdapter.prototype.getObjectId = function () { return null; };

    // -- Plugin data → mapped onto BI dashboard settings (single key/value) --
    BiScriptAdapter.prototype._settingsKey = function (group, key) { return group + '::' + key; };
    BiScriptAdapter.prototype.getPluginData = function (group, key) {
        return this.w.loadSettings(this._settingsKey(group, key));
    };
    BiScriptAdapter.prototype.savePluginData = function (group, data) {
        var map = (typeof data === 'string') ? _safeParse(data) : data;
        if (!map || typeof map !== 'object') return false;
        var self = this, ok = true;
        Object.keys(map).forEach(function (k) {
            var r = self.w.saveSettings(self._settingsKey(group, k), String(map[k]));
            if (r === false) ok = false;
        });
        return ok;
    };
    BiScriptAdapter.prototype.deletePluginData = function () { _biUnsupported('deletePluginData'); };

    // -- UI (no BI equivalent — degrade quietly) --
    BiScriptAdapter.prototype.dialogStatus = function (msg) { /* no BI status bar */ _logBuffer.push('[status] ' + msg); };
    BiScriptAdapter.prototype.pbUpdate = function () { /* no-op */ };
    BiScriptAdapter.prototype.dialogClose = function () { return false; };
    BiScriptAdapter.prototype.showStatusBar = function () { /* no-op */ };
    BiScriptAdapter.prototype.toggleFullscreen = function () { /* no-op */ };
    BiScriptAdapter.prototype.saveDataToFile = function () { _biUnsupported('saveFile'); };
    BiScriptAdapter.prototype.getResourceFileString = function () { _biUnsupported('getResourceFile'); };
    BiScriptAdapter.prototype.getResourceFileBase64 = function () { _biUnsupported('getResourceFileBase64'); };

    // -- Platform actions --
    BiScriptAdapter.prototype.hyperLink = function (module, param) { this.w.openModule(module, param); };
    BiScriptAdapter.prototype.reloadObject = function () { _biUnsupported('reloadObject'); };
    BiScriptAdapter.prototype.runScheduledTask = function () { _biUnsupported('runScheduledTask'); };
    BiScriptAdapter.prototype.previewReport = function () { _biUnsupported('previewReport'); };
    BiScriptAdapter.prototype.getReportPDF = function () { _biUnsupported('getReportPDF'); };
    BiScriptAdapter.prototype.getMergedReportsPDF = function () { _biUnsupported('getMergedReportsPDF'); };
    BiScriptAdapter.prototype.localPrinters = function () { _biUnsupported('localPrinters'); };
    BiScriptAdapter.prototype.printPDF = function () { _biUnsupported('printPDF'); };
    BiScriptAdapter.prototype.printReportPDF = function () { _biUnsupported('printReportPDF'); };
    BiScriptAdapter.prototype.printMergedReportsPDF = function () { _biUnsupported('printMergedReportsPDF'); };
    BiScriptAdapter.prototype.printMultipleReports = function () { _biUnsupported('printMultipleReports'); };
    BiScriptAdapter.prototype.printZPL = function () { _biUnsupported('printZPL'); };
    BiScriptAdapter.prototype.getTimeForServer = function () { _biUnsupported('getTimeForServer'); };
    BiScriptAdapter.prototype.runQueryRaw = function () { _biUnsupported('queryRaw'); };
    BiScriptAdapter.prototype.runQueryRawAsync = function () {
        return Promise.reject(new PlatformError('queryRawAsync', 'biscript', 'FB.queryRawAsync() is not available in BI Script.'));
    };
    BiScriptAdapter.prototype.getServerTimeInfo = function () { _biUnsupported('getServerTimeInfo'); };
    BiScriptAdapter.prototype.getServerTimeZoneId = function () { _biUnsupported('getServerTimeZoneId'); };
    BiScriptAdapter.prototype.getServerNow = function () { _biUnsupported('getServerNow'); };
    BiScriptAdapter.prototype.getServerToday = function () { _biUnsupported('getServerToday'); };

    // -- Logging --
    BiScriptAdapter.prototype.logInformation = function (msg) { _logBuffer.push(msg); console.log('[FB BI] ' + msg); };
    BiScriptAdapter.prototype.logError = function (msg) { _logBuffer.push('[error] ' + msg); console.error('[FB BI] ' + msg); };

    // -- Auto-generate the *Async variants the facade dispatches to for
    //    non-JXBrowser adapters (wrap the sync method in a resolved Promise).
    //    runQueryAsync / restApiCallAsync are defined natively above and kept. --
    (function () {
        var pairs = [
            ['runApiJSONAsync', 'runApiJSON'], ['runImportCSVAsync', 'runImportCSV'],
            ['runImportCSV_JSONAsync', 'runImportCSV_JSON'], ['getCompanyNameAsync', 'getCompanyName'],
            ['getUsernameAsync', 'getUsername'], ['getUserEmailAsync', 'getUserEmail'],
            ['getUserIdAsync', 'getUserId'], ['getUserGroupIdsAsync', 'getUserGroupIds'],
            ['hasAccessRightAsync', 'hasAccessRight'], ['getPluginNameAsync', 'getPluginName'],
            ['getModuleNameAsync', 'getModuleName'], ['getObjectIdAsync', 'getObjectId'],
            ['getPluginDataAsync', 'getPluginData'], ['savePluginDataAsync', 'savePluginData'],
            ['deletePluginDataAsync', 'deletePluginData'], ['getResourceFileStringAsync', 'getResourceFileString'],
            ['getResourceFileBase64Async', 'getResourceFileBase64']
        ];
        pairs.forEach(function (p) {
            var asyncName = p[0], syncName = p[1];
            BiScriptAdapter.prototype[asyncName] = function () {
                var self = this, args = arguments;
                return Promise.resolve().then(function () { return self[syncName].apply(self, args); });
            };
        });
    })();

    // ═══════════════════════════════════════════════════════════════════
    // [9] Timezone Utilities (pure JS, works everywhere)
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Format current time for a given timezone as "yyyy-MM-dd HH:mm:ss".
     * @param {string} tz - IANA timezone ID (e.g., "America/Los_Angeles") or abbreviation.
     * @returns {string}
     */
    /** The browser's own IANA zone, for callers that pass none. */
    function _localTimeZone() {
        try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }
        catch (e) { return 'UTC'; }
    }

    function _tzGetTimeForServer(tz) {
        try {
            var now = new Date();
            var parts = new Intl.DateTimeFormat('en-CA', {
                timeZone: tz,
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit',
                hour12: false
            }).formatToParts(now);

            var map = {};
            parts.forEach(function (p) { map[p.type] = p.value; });
            return map.year + '-' + map.month + '-' + map.day + ' ' +
                   map.hour + ':' + map.minute + ':' + map.second;
        } catch (e) {
            // Fallback: return local time formatted
            var d = new Date();
            return d.getFullYear() + '-' +
                   String(d.getMonth() + 1).padStart(2, '0') + '-' +
                   String(d.getDate()).padStart(2, '0') + ' ' +
                   String(d.getHours()).padStart(2, '0') + ':' +
                   String(d.getMinutes()).padStart(2, '0') + ':' +
                   String(d.getSeconds()).padStart(2, '0');
        }
    }

    /**
     * Server-time answers for environments without the Java bridge (web, demo):
     * computed in the browser from FB.configure({serverTimeZone}), else the
     * browser's own zone.
     * @returns {{zone: string, source: string}}
     */
    function _configuredServerZone() {
        if (_config.serverTimeZone) return { zone: _config.serverTimeZone, source: 'configured' };
        return { zone: _localTimeZone(), source: 'browser' };
    }

    function _tzOffsetMinutes(tz) {
        var now = Date.now();
        var wall = _tzGetTimeAtMs(now, tz).split(/[- :]/);
        var asUtc = Date.UTC(+wall[0], +wall[1] - 1, +wall[2], +wall[3] % 24, +wall[4], +wall[5]);
        return Math.round((asUtc - Math.floor(now / 1000) * 1000) / 60000);
    }

    function _browserServerTimeInfo() {
        var z = _configuredServerZone();
        var now = _tzGetTimeForServer(z.zone);
        return {
            server_timezone_id: z.zone,
            server_timezone_source: z.source,
            dst_safe: true,
            server_now: now,
            server_today: now.slice(0, 10),
            server_offset_minutes: _tzOffsetMinutes(z.zone),
            sql_now_rewrite: false
        };
    }

    /**
     * Convert a server datetime string to the client's local timezone.
     * @param {string} serverDatetimeStr - "yyyy-MM-dd HH:mm:ss"
     * @param {string} serverTz - Server timezone ID.
     * @returns {string} Local datetime string "yyyy-MM-dd HH:mm:ss".
     */
    function _tzConvertServerToClient(serverDatetimeStr, serverTz) {
        try {
            // Parse server datetime as if in the server timezone
            var isoStr = serverDatetimeStr.replace(' ', 'T');
            // Build a date in UTC, then adjust for server tz offset
            var serverDate = new Date(isoStr);

            // Get UTC offset for server timezone at that time
            var serverFormatted = new Intl.DateTimeFormat('en-CA', {
                timeZone: serverTz,
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit',
                hour12: false
            }).format(serverDate);

            // Parse the formatted date to get what the server thinks this time is
            // Then calculate the offset
            var localStr = serverFormatted.replace(',', '');
            // The approach: treat input as server local time, convert to UTC, then to local
            // Create date using timezone interpretation
            var utcMs = _parseDateInTz(serverDatetimeStr, serverTz);

            var localDate = new Date(utcMs);
            return localDate.getFullYear() + '-' +
                   String(localDate.getMonth() + 1).padStart(2, '0') + '-' +
                   String(localDate.getDate()).padStart(2, '0') + ' ' +
                   String(localDate.getHours()).padStart(2, '0') + ':' +
                   String(localDate.getMinutes()).padStart(2, '0') + ':' +
                   String(localDate.getSeconds()).padStart(2, '0');
        } catch (e) {
            return serverDatetimeStr;
        }
    }

    /**
     * Convert a client local datetime to the server timezone.
     * @param {string} clientDatetimeStr - "yyyy-MM-dd HH:mm:ss" in local time.
     * @param {string} serverTz - Server timezone ID.
     * @returns {string} Server datetime string "yyyy-MM-dd HH:mm:ss".
     */
    function _tzConvertClientToServer(clientDatetimeStr, serverTz) {
        try {
            // Parse client datetime as local time
            var parts = clientDatetimeStr.split(/[- :]/);
            var localDate = new Date(
                parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]),
                parseInt(parts[3]), parseInt(parts[4]), parseInt(parts[5])
            );

            // Format to server timezone
            var tz_parts = new Intl.DateTimeFormat('en-CA', {
                timeZone: serverTz,
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit',
                hour12: false
            }).formatToParts(localDate);

            var map = {};
            tz_parts.forEach(function (p) { map[p.type] = p.value; });
            return map.year + '-' + map.month + '-' + map.day + ' ' +
                   map.hour + ':' + map.minute + ':' + map.second;
        } catch (e) {
            return clientDatetimeStr;
        }
    }

    /**
     * Parse a "yyyy-MM-dd HH:mm:ss" string as if it were in the given timezone.
     * Returns UTC milliseconds.
     * @param {string} dtStr
     * @param {string} tz
     * @returns {number}
     */
    function _parseDateInTz(dtStr, tz) {
        // Strategy: binary-search the UTC offset by comparing formatted output
        var parts = dtStr.split(/[- :]/);
        var y = parseInt(parts[0]), mo = parseInt(parts[1]) - 1, d = parseInt(parts[2]);
        var h = parseInt(parts[3]), mi = parseInt(parts[4]), s = parseInt(parts[5]);

        // Initial guess: treat as UTC
        var guess = Date.UTC(y, mo, d, h, mi, s);

        // Format guess in target tz and see what we get
        var formatted = _tzGetTimeAtMs(guess, tz);
        var fParts = formatted.split(/[- :]/);
        var fy = parseInt(fParts[0]), fmo = parseInt(fParts[1]) - 1, fd = parseInt(fParts[2]);
        var fh = parseInt(fParts[3]), fmi = parseInt(fParts[4]), fs = parseInt(fParts[5]);
        var fMs = Date.UTC(fy, fmo, fd, fh, fmi, fs);

        // The difference tells us the tz offset
        var diff = fMs - guess;
        return guess - diff;
    }

    /**
     * Format a UTC timestamp in a specific timezone.
     * @param {number} ms - UTC milliseconds.
     * @param {string} tz - Timezone ID.
     * @returns {string} "yyyy-MM-dd HH:mm:ss"
     */
    function _tzGetTimeAtMs(ms, tz) {
        var d = new Date(ms);
        var p = new Intl.DateTimeFormat('en-CA', {
            timeZone: tz,
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
            hour12: false
        }).formatToParts(d);

        var map = {};
        p.forEach(function (part) { map[part.type] = part.value; });
        return map.year + '-' + map.month + '-' + map.day + ' ' +
               map.hour + ':' + map.minute + ':' + map.second;
    }

    // ═══════════════════════════════════════════════════════════════════
    // [8] FB Facade — Public API
    // ═══════════════════════════════════════════════════════════════════

    var _adapter = null;
    var _initialized = false;
    var _environment = null;
    var _bridgeVersion = null;

    /** Detect the current environment and instantiate the adapter. */
    function _detectEnvironment() {
        // If already initialized, skip
        if (_initialized) return;

        // 1. Check for fb_client
        if (typeof window !== 'undefined' && window.fb_client &&
            typeof window.fb_client.runQuery === 'function') {
            _environment = 'jxbrowser';
            _adapter = new JXBrowserAdapter();
            // Detect bridge version: 2024 has getTimeForServer
            _bridgeVersion = _hasBridgeMethod(window.fb_client, 'getTimeForServer') ? '2024' : '2025';
            _initialized = true;
            return;
        }

        // 1b. Check for the BI Script bridge (functions injected on window).
        if (typeof window !== 'undefined' &&
            typeof window.runQuery === 'function' &&
            typeof window.runQueryAsync === 'function' &&
            typeof window.getUser === 'function') {
            _environment = 'biscript';
            _adapter = new BiScriptAdapter();
            _initialized = true;
            return;
        }

        // 2. Explicit environment from configure()
        if (_config.environment !== 'auto') {
            _environment = _config.environment;
            if (_environment === 'jxbrowser') {
                _adapter = new JXBrowserAdapter();
                _bridgeVersion = typeof window !== 'undefined' && window.fb_client &&
                    _hasBridgeMethod(window.fb_client, 'getTimeForServer') ? '2024' : '2025';
            } else if (_environment === 'biscript') {
                _adapter = new BiScriptAdapter();
            } else if (_environment === 'web') {
                _adapter = new WebAdapter();
            } else {
                _environment = 'demo';
                _adapter = new DemoAdapter();
            }
            _initialized = true;
            return;
        }

        // 3. If apiBaseUrl is configured and we're in a browser, assume web
        if (_config.apiBaseUrl && _config.apiBaseUrl !== '/api/fb') {
            _environment = 'web';
            _adapter = new WebAdapter();
            _initialized = true;
            return;
        }

        // 4. Default to demo
        _environment = 'demo';
        _adapter = new DemoAdapter();
        _initialized = true;
    }

    /** Ensure initialization has occurred. */
    function _ensureInit() {
        if (!_initialized) _detectEnvironment();
    }

    // ── The FB object ──────────────────────────────────────────────

    var FB = {
        /** The release version. The release build fills it in; don't edit it here. */
        version: '0.0.0-dev',

        /** Error constructors exposed on FB for instanceof checks. */
        FBError: FBError,
        PlatformError: PlatformError,
        QueryError: QueryError,
        ApiError: ApiError
    };

    // -- Properties (use defineProperty for getters) --

    Object.defineProperty(FB, 'environment', {
        get: function () { _ensureInit(); return _environment; },
        enumerable: true
    });

    Object.defineProperty(FB, 'isJXBrowser', {
        get: function () { _ensureInit(); return _environment === 'jxbrowser'; },
        enumerable: true
    });

    Object.defineProperty(FB, 'isBiScript', {
        get: function () { _ensureInit(); return _environment === 'biscript'; },
        enumerable: true
    });

    Object.defineProperty(FB, 'isWeb', {
        get: function () { _ensureInit(); return _environment === 'web'; },
        enumerable: true
    });

    Object.defineProperty(FB, 'isDemo', {
        get: function () { _ensureInit(); return _environment === 'demo'; },
        enumerable: true
    });

    Object.defineProperty(FB, 'bridgeVersion', {
        get: function () { _ensureInit(); return _bridgeVersion; },
        enumerable: true
    });

    /**
     * Whether this build carries the hardware bridge — scale, scanner, serial
     * and TCP. It arrived in the 2025.11 plugin, which targets Java 21; the
     * 2024.12 build cannot have it. Detected, not assumed from the version,
     * because a build can be anything.
     */
    Object.defineProperty(FB, 'hasHardware', {
        get: function () {
            _ensureInit();
            return _adapter instanceof JXBrowserAdapter
                && _hasBridgeMethod(_adapter.client, 'scaleListScales');
        },
        enumerable: true
    });

    /**
     * Whether this CloudPages build carries server time support: getServerNow,
     * getServerTimeInfo and the raw (unshifted) query methods. Detected, not
     * assumed from the version.
     */
    Object.defineProperty(FB, 'hasServerTime', {
        get: function () {
            _ensureInit();
            return _adapter instanceof JXBrowserAdapter && _adapter.hasServerTime();
        },
        enumerable: true
    });

    /**
     * Whether FB.savePluginInfoAsync, getPluginInfoAsync and deletePluginInfoAsync
     * work here: a CloudPages build that has them, or demo mode.
     */
    Object.defineProperty(FB, 'hasPluginInfo', {
        get: function () {
            _ensureInit();
            return !!_adapter.hasPluginInfo && _adapter.hasPluginInfo();
        },
        enumerable: true
    });

    // ── Configuration ──

    /**
     * Configure the FB library. Call before any data methods.
     * @param {object} opts - Configuration options.
     * @param {string} [opts.environment='auto'] - 'jxbrowser'|'web'|'demo'|'auto'
     * @param {string} [opts.apiBaseUrl='/api/fb'] - Base URL for web adapter.
     * @param {object} [opts.demoData] - Inline demo data object.
     * @param {string} [opts.demoDataElement] - CSS selector for <script type="application/json"> tag.
     * @param {string} [opts.demoDataPath] - URL path prefix for fetching demo JSON files.
     * @param {string} [opts.statusElement='#fb-status'] - CSS selector for status text element.
     * @param {string} [opts.progressElement='#fb-progress'] - CSS selector for progress element.
     * @param {string} [opts.onPlatformOnly='warn'] - 'warn'|'silent'|'throw'
     * @param {number} [opts.requestTimeout=30000] - Timeout in ms for web requests.
     * @param {string} [opts.pageSlug] - This page's name, e.g. 'qc-checklists'. Required by FB.*PluginInfoAsync.
     * @param {string} [opts.serverTimeZone] - IANA zone FB.getServer* report outside JXBrowser.
     */
    FB.configure = function (opts) {
        if (!opts) return;
        Object.keys(opts).forEach(function (key) {
            if (_config.hasOwnProperty(key)) {
                _config[key] = opts[key];
            }
        });
        // Reset initialization so environment detection re-runs
        _initialized = false;
        _adapter = null;
        _environment = null;
        _bridgeVersion = null;
        _detectEnvironment();
    };

    // ═══════════════════════════════════════════════════════════════
    // Data Operations — Sync (JXBrowser only)
    // ═══════════════════════════════════════════════════════════════

    /**
     * Execute a SQL query synchronously. JXBrowser only.
     * @param {string} sql - SQL query string.
     * @param {object} [params] - Query parameters.
     * @returns {Array|object} Parsed result array, or {is_error, error_msg} on failure.
     */
    FB.query = function (sql, params) {
        _ensureInit();
        _syncGuard('query');
        var refused = _refusedQuery(sql);
        if (refused) return { is_error: true, error_msg: refused };
        var raw = _adapter.runQuery(sql, params);
        return _parseAndCheck(raw, false, sql);
    };

    /**
     * Execute a SQL query asynchronously. Works on all platforms.
     * @param {string} sql - SQL query string.
     * @param {object} [params] - Query parameters.
     * @returns {Promise<Array>} Resolves with array of row objects. Rejects with QueryError on failure.
     */
    FB.queryAsync = function (sql, params) {
        _ensureInit();
        var refused = _refusedQuery(sql);
        if (refused) return Promise.reject(new QueryError(sql, refused));
        return _adapter.runQueryAsync(sql, params).then(function (result) {
            return _parseAndCheck(result, true, sql);
        });
    };

    /**
     * Like FB.query, but DATETIME/DATE/TIME columns come back exactly as stored
     * ("yyyy-MM-dd HH:mm:ss" server wall clock) instead of shifted into the
     * client's zone. Show them as-is; don't pass them to new Date().
     * JXBrowser only; needs FB.hasServerTime.
     * @param {string} sql - SQL query string.
     * @param {object} [params] - Query parameters.
     * @returns {Array|object} Parsed result array, or {is_error, error_msg} on failure.
     */
    FB.queryRaw = function (sql, params) {
        _ensureInit();
        _syncGuard('queryRaw');
        var refused = _refusedQuery(sql);
        if (refused) return { is_error: true, error_msg: refused };
        var raw = _adapter.runQueryRaw(sql, params);
        return _parseAndCheck(raw, false, sql);
    };

    /**
     * Async FB.queryRaw. JXBrowser (needs FB.hasServerTime), web and demo.
     * @param {string} sql - SQL query string.
     * @param {object} [params] - Query parameters.
     * @returns {Promise<Array>} Rejects with QueryError on failure.
     */
    FB.queryRawAsync = function (sql, params) {
        _ensureInit();
        var refused = _refusedQuery(sql);
        if (refused) return Promise.reject(new QueryError(sql, refused));
        var pending;
        try { pending = _adapter.runQueryRawAsync(sql, params); }
        catch (e) { return Promise.reject(e); }
        return pending.then(function (result) {
            return _parseAndCheck(result, true, sql);
        });
    };

    /**
     * Call the Fishbowl REST API synchronously. JXBrowser only.
     * @param {string} method - HTTP method (GET, POST, PUT, DELETE).
     * @param {string} path - API endpoint path.
     * @param {string} [body] - JSON request body.
     * @returns {object} {http_code, response} or {is_error, error_msg}.
     */
    FB.restApi = function (method, path, body) {
        _ensureInit();
        _syncGuard('restApi');
        var raw = _adapter.restApiCall(method, path, body || null);
        return _parseAndCheck(raw, false);
    };

    /**
     * Call the Fishbowl REST API asynchronously. Works on all platforms.
     * @param {string} method - HTTP method.
     * @param {string} path - API endpoint path.
     * @param {string} [body] - JSON request body.
     * @returns {Promise<object>} Resolves with {http_code, response}. Rejects with ApiError on failure.
     */
    FB.restApiAsync = function (method, path, body) {
        _ensureInit();
        return _adapter.restApiCallAsync(method, path, body).then(function (result) {
            return _parseAndCheck(result, true);
        });
    };

    /**
     * Call the legacy Fishbowl API synchronously. JXBrowser only.
     * Accepts either (type, payload) or a self-describing request object with _type.
     * @param {string|object} typeOrRq - ApiCallType string or request object with _type.
     * @param {string} [payload] - JSON payload string (when typeOrRq is a string).
     * @returns {object} Parsed response.
     */
    FB.legacyApi = function (typeOrRq, payload) {
        _ensureInit();
        _syncGuard('legacyApi');
        var type, str;
        if (typeOrRq && typeof typeOrRq === 'object' && typeOrRq._type) {
            type = typeOrRq._type;
            str = JSON.stringify(typeOrRq);
        } else {
            type = typeOrRq;
            str = payload;
        }
        var raw = _adapter.runApiJSON(type, str);
        return _parseAndCheck(raw, false);
    };

    /**
     * Call the legacy Fishbowl API asynchronously. Works on all platforms.
     * Accepts either (type, payload) or a self-describing request object with _type.
     * @param {string|object} typeOrRq - ApiCallType string or request object with _type.
     * @param {string} [payload] - JSON payload string (when typeOrRq is a string).
     * @returns {Promise<object>} Parsed response.
     */
    FB.legacyApiAsync = function (typeOrRq, payload) {
        _ensureInit();
        var type, str;
        if (typeOrRq && typeof typeOrRq === 'object' && typeOrRq._type) {
            type = typeOrRq._type;
            str = JSON.stringify(typeOrRq);
        } else {
            type = typeOrRq;
            str = payload;
        }
        return _adapter.runApiJSONAsync(type, str).then(function (result) {
            return _parseAndCheck(result, true);
        });
    };

    /**
     * Import CSV data synchronously. JXBrowser only.
     * @param {string} type - Import type (e.g., "Part").
     * @param {string} csv - CSV data string.
     * @returns {object} Parsed result.
     */
    FB.importCSV = function (type, csv) {
        _ensureInit();
        _syncGuard('importCSV');
        var raw = _adapter.runImportCSV(type, csv);
        return _parseAndCheck(raw, false);
    };

    /** @param {string} type  @param {string} csv  @returns {Promise<object>} */
    FB.importCSVAsync = function (type, csv) {
        _ensureInit();
        return _adapter.runImportCSVAsync(type, csv).then(function (result) {
            return _parseAndCheck(result, true);
        });
    };

    /**
     * Import CSV from JSON array of row strings synchronously. JXBrowser only.
     * @param {string} type - Import type.
     * @param {string} json - JSON array of CSV row strings.
     * @returns {object} Parsed result.
     */
    FB.importCSVFromJSON = function (type, json) {
        _ensureInit();
        _syncGuard('importCSVFromJSON');
        var raw = _adapter.runImportCSV_JSON(type, json);
        return _parseAndCheck(raw, false);
    };

    /** @param {string} type  @param {string} json  @returns {Promise<object>} */
    FB.importCSVFromJSONAsync = function (type, json) {
        _ensureInit();
        return _adapter.runImportCSV_JSONAsync(type, json).then(function (result) {
            return _parseAndCheck(result, true);
        });
    };

    // ═══════════════════════════════════════════════════════════════
    // User & Context — Sync (JXBrowser only) + Async (all platforms)
    // ═══════════════════════════════════════════════════════════════

    // Helper to generate sync+async pairs for simple getter methods
    function _defineSimpleGetter(fbName, jxMethod, asyncAdapterMethod) {
        FB[fbName] = function () {
            _ensureInit();
            _syncGuard(fbName);
            return _adapter[jxMethod]();
        };
        FB[fbName + 'Async'] = function () {
            _ensureInit();
            if (_adapter instanceof JXBrowserAdapter) {
                return Promise.resolve().then(function () { return _adapter[jxMethod](); });
            }
            return _adapter[asyncAdapterMethod || (fbName + 'Async')]();
        };
    }

    _defineSimpleGetter('getCompanyName', 'getCompanyName', 'getCompanyNameAsync');
    _defineSimpleGetter('getUsername', 'getUsername', 'getUsernameAsync');
    _defineSimpleGetter('getUserEmail', 'getUserEmail', 'getUserEmailAsync');
    _defineSimpleGetter('getUserId', 'getUserId', 'getUserIdAsync');
    _defineSimpleGetter('getUserGroupIds', 'getUserGroupIds', 'getUserGroupIdsAsync');
    _defineSimpleGetter('getPluginName', 'getPluginName', 'getPluginNameAsync');
    _defineSimpleGetter('getModuleName', 'getModuleName', 'getModuleNameAsync');
    _defineSimpleGetter('getObjectId', 'getObjectId', 'getObjectIdAsync');

    /**
     * The Fishbowl client's active theme: 'dark' | 'light', or null when
     * unavailable (web/demo, or a plugin build without getClientTheme).
     * Deliberately bypasses the adapter layer: it's a JXBrowser-only nicety
     * and must degrade to null everywhere else.
     */
    FB.getClientTheme = function () {
        try {
            if (window.fb_client && typeof window.fb_client.getClientTheme === 'function') {
                var t = window.fb_client.getClientTheme();
                if (t === 'dark' || t === 'light') return t;
            }
        } catch (e) { /* degrade */ }
        return null;
    };

    /**
     * Check if user has an access right. Sync, JXBrowser only.
     * @param {string} name - Access right name.
     * @returns {boolean}
     */
    FB.hasAccessRight = function (name) {
        _ensureInit();
        _syncGuard('hasAccessRight');
        return _adapter.hasAccessRight(name);
    };

    /**
     * Check if user has an access right. Async, all platforms.
     * @param {string} name
     * @returns {Promise<boolean>}
     */
    FB.hasAccessRightAsync = function (name) {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter) {
            return Promise.resolve().then(function () { return _adapter.hasAccessRight(name); });
        }
        return _adapter.hasAccessRightAsync(name);
    };

    // ═══════════════════════════════════════════════════════════════
    // Plugin Data — Sync + Async
    // ═══════════════════════════════════════════════════════════════

    /**
     * Get plugin data by group and key. Sync, JXBrowser only.
     * @param {string} group  @param {string} key  @returns {string}
     */
    FB.getPluginData = function (group, key) {
        _ensureInit();
        _syncGuard('getPluginData');
        return _adapter.getPluginData(group, key);
    };

    /**
     * Get plugin data by group and key. Async, all platforms.
     * @param {string} group  @param {string} key  @returns {Promise<string>}
     */
    FB.getPluginDataAsync = function (group, key) {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter) {
            return Promise.resolve().then(function () { return _adapter.getPluginData(group, key); });
        }
        return _adapter.getPluginDataAsync(group, key);
    };

    /**
     * Save plugin data for a group. Sync, JXBrowser only.
     * @param {string} group - Group name.
     * @param {object|string} data - Key-value map or JSON string.
     * @returns {boolean}
     */
    FB.savePluginData = function (group, data) {
        _ensureInit();
        _syncGuard('savePluginData');
        return _adapter.savePluginData(group, data);
    };

    /**
     * Save plugin data for a group. Async, all platforms.
     * @param {string} group  @param {object|string} data  @returns {Promise<boolean>}
     */
    FB.savePluginDataAsync = function (group, data) {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter) {
            return Promise.resolve().then(function () { return _adapter.savePluginData(group, data); });
        }
        return _adapter.savePluginDataAsync(group, data);
    };

    /**
     * Delete all plugin data for a group. Sync, JXBrowser only.
     * @param {string} group  @returns {boolean}
     */
    FB.deletePluginData = function (group) {
        _ensureInit();
        _syncGuard('deletePluginData');
        return _adapter.deletePluginData(group);
    };

    /**
     * Delete all plugin data for a group. Async, all platforms.
     * @param {string} group  @returns {Promise<boolean>}
     */
    FB.deletePluginDataAsync = function (group) {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter) {
            return Promise.resolve().then(function () { return _adapter.deletePluginData(group); });
        }
        return _adapter.deletePluginDataAsync(group);
    };

    // ═══════════════════════════════════════════════════════════════
    // Plugin Info — JSON kept against a Fishbowl record. Async only.
    // ═══════════════════════════════════════════════════════════════

    /** Run fn(adapter), turning both a missing bridge and a refused row into a rejection. */
    function _pluginInfoCall(method, fn) {
        try {
            _ensureInit();
            if (!FB.hasPluginInfo) {
                throw new PlatformError(method, FB.environment, 'FB.' + method + '() ' + (FB.isJXBrowser
                    ? 'needs a CloudPages build with plugin info support. Check FB.hasPluginInfo before calling it.'
                    : 'is not available in "' + FB.environment + '" mode.'));
            }
            return fn(_adapter);
        } catch (e) {
            return Promise.reject(e);
        }
    }

    /**
     * Save JSON against Fishbowl records. A row with the same table, recordId,
     * group and channel is replaced. JXBrowser (needs FB.hasPluginInfo) and demo.
     *
     * Every row is checked before any is sent. Over 500 rows go in batches, in
     * order, stopping at the first failure; rows in earlier batches stay saved,
     * and err.savedCount says how many.
     *
     * @param {object|object[]} rows - {table, recordId, channel, info, group=0}.
     *     table is Fishbowl's case-sensitive name ('WO', 'Part'); channel starts
     *     with FB.configure's pageSlug and a colon; info is any JSON but null.
     * @returns {Promise<boolean>} true. Rejects with ApiError.
     */
    FB.savePluginInfoAsync = function (rows) {
        return _pluginInfoCall('savePluginInfoAsync', function (adapter) {
            var list = _pluginInfoRows(rows);

            function failed(e, start) {
                // The plugin numbers rows within the batch; the page knows its own list.
                var msg = e.message.replace(/^Row (\d+):/, function (m, n) { return 'Row ' + (start + Number(n)) + ':'; });
                if (start) msg += ' (the first ' + start + ' of ' + list.length + ' rows were saved)';
                var err = new ApiError(msg);
                err.savedCount = start;
                throw err;
            }
            function next(start) {
                if (start >= list.length) return true;
                var batch = list.slice(start, start + PLUGIN_INFO_MAX_ROWS);
                return adapter.savePluginInfoAsync(JSON.stringify(batch))
                    .then(_pluginInfoAnswer)
                    .then(function () { return next(start + batch.length); },
                          function (e) { return failed(e, start); });
            }
            return Promise.resolve(next(0));
        });
    };

    /**
     * Read this page's rows. Rows saved by other pages are left out; read those
     * with SQL on plugininfo. JXBrowser (needs FB.hasPluginInfo) and demo.
     * @param {object} filter - {table, recordId?, group?, channel?}. Without a
     *     group, rows from every group are returned.
     * @returns {Promise<object[]>} [{table, recordId, group, channel, info}]. Rejects with ApiError.
     */
    FB.getPluginInfoAsync = function (filter) {
        return _pluginInfoCall('getPluginInfoAsync', function (adapter) {
            var prefix = _pluginInfoPrefix();
            var f = _pluginInfoRow(_pluginInfoCopy(filter), prefix, 'get');
            return adapter.getPluginInfoAsync(JSON.stringify(f)).then(function (raw) {
                return (_pluginInfoAnswer(raw).rows || []).filter(function (r) {
                    return _pluginInfoOwns(prefix, r.channel);
                });
            });
        });
    };

    /**
     * Delete one row. Succeeds when the row doesn't exist.
     * JXBrowser (needs FB.hasPluginInfo) and demo.
     * @param {object} filter - {table, recordId, channel, group=0}.
     * @returns {Promise<boolean>} true. Rejects with ApiError.
     */
    FB.deletePluginInfoAsync = function (filter) {
        return _pluginInfoCall('deletePluginInfoAsync', function (adapter) {
            var f = _pluginInfoRow(_pluginInfoCopy(filter), _pluginInfoPrefix(), 'delete');
            return adapter.deletePluginInfoAsync(JSON.stringify(f))
                .then(_pluginInfoAnswer)
                .then(function () { return true; });
        });
    };

    // ═══════════════════════════════════════════════════════════════
    // UI Operations — Work everywhere (adapted per platform)
    // ═══════════════════════════════════════════════════════════════

    /**
     * Set the status message. Updates JXBrowser dialog + DOM element.
     * @param {string} msg
     */
    FB.setStatus = function (msg) {
        _ensureInit();
        _adapter.dialogStatus(msg);
        // Always update DOM too (even in JXBrowser, for pages that have a status element)
        if (!(_adapter instanceof JXBrowserAdapter)) return;
        _setDomText(_config.statusElement, msg);
    };

    /**
     * Set progress bar value. Updates JXBrowser dialog + DOM element.
     * @param {number} value - 0–100 or -1 for indeterminate.
     */
    FB.setProgress = function (value) {
        _ensureInit();
        _adapter.pbUpdate(value);
        if (!(_adapter instanceof JXBrowserAdapter)) return;
        _setDomProgress(_config.progressElement, value);
    };

    /**
     * Close the current dialog/window.
     * @returns {boolean}
     */
    FB.closeDialog = function () {
        _ensureInit();
        return _adapter.dialogClose();
    };

    /**
     * Show or hide the status bar.
     * @param {boolean} show
     */
    FB.showStatusBar = function (show) {
        _ensureInit();
        _adapter.showStatusBar(show);
    };

    /**
     * Toggle fullscreen mode.
     */
    FB.toggleFullscreen = function () {
        _ensureInit();
        _adapter.toggleFullscreen();
    };

    /**
     * Save data to a file. JXBrowser shows a save dialog; web triggers a download.
     * @param {string} title - Dialog title.
     * @param {string} ext - File extension (e.g., "pdf").
     * @param {string} desc - Extension description (e.g., "PDF Files").
     * @param {string} b64 - Base64 encoded data.
     * @param {string} [name] - Default filename.
     * @param {boolean} [open] - Open file after saving (JXBrowser only).
     */
    FB.saveFile = function (title, ext, desc, b64, name, open) {
        _ensureInit();
        _adapter.saveDataToFile(title, ext, desc, b64, name, open);
    };

    /**
     * Get a resource file as a string. Async, all platforms.
     * JXBrowser reads from working directory; web/demo fetches via HTTP.
     * @param {string} path - Relative file path.
     * @returns {Promise<string>}
     */
    FB.getResourceFileAsync = function (path) {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter) {
            return Promise.resolve().then(function () {
                return _adapter.getResourceFileString(path);
            });
        }
        return _adapter.getResourceFileStringAsync(path);
    };

    /**
     * Get a resource file as base64. Async, all platforms.
     * @param {string} path - Relative file path.
     * @returns {Promise<string>}
     */
    FB.getResourceFileBase64Async = function (path) {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter) {
            return Promise.resolve().then(function () {
                return _adapter.getResourceFileBase64(path);
            });
        }
        return _adapter.getResourceFileBase64Async(path);
    };

    // ═══════════════════════════════════════════════════════════════
    // Platform-Only Operations (JXBrowser only — warn/no-op elsewhere)
    // ═══════════════════════════════════════════════════════════════

    /**
     * Navigate to a Fishbowl module. JXBrowser only.
     * @param {string} module - Module name (e.g., "SalesOrder").
     * @param {string} param - Parameter (usually an ID).
     */
    FB.hyperLink = function (module, param) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) {
            _platformWarn('hyperLink');
            return;
        }
        _adapter.hyperLink(module, param);
    };

    /** Reload the current object in the parent module. JXBrowser only. */
    FB.reloadObject = function () {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('reloadObject');
        return _adapter.reloadObject();
    };

    /**
     * Run a scheduled task by name. JXBrowser only.
     * @param {string} name
     */
    FB.runScheduledTask = function (name) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('runScheduledTask');
        _adapter.runScheduledTask(name);
    };

    /**
     * Preview a report in a popup window. JXBrowser only.
     * @param {string|number} id - Report ID.
     * @param {string|object} params - Report parameters (JSON string or object).
     */
    FB.previewReport = function (id, params) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('previewReport');
        var p = typeof params === 'string' ? params : JSON.stringify(params || {});
        _adapter.previewReport(id, p);
    };

    /**
     * Generate a report PDF. JXBrowser only.
     * @param {string|number} id - Report ID.
     * @param {string|object} params - Report parameters.
     * @param {boolean} [throwException=false]
     * @returns {object} {is_error, pdf_bytes} or {is_error, message}
     */
    FB.getReportPDF = function (id, params, throwException) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('getReportPDF');
        var p = typeof params === 'string' ? params : JSON.stringify(params || {});
        return _parseAndCheck(_adapter.getReportPDF(id, p, throwException), false);
    };

    /**
     * Generate merged reports PDF. JXBrowser only.
     * @param {string|Array} dict - Report dictionary JSON or array.
     * @returns {string} Base64 encoded PDF.
     */
    FB.getMergedReportsPDF = function (dict) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('getMergedReportsPDF');
        var d = typeof dict === 'string' ? dict : JSON.stringify(dict);
        return _adapter.getMergedReportsPDF(d);
    };

    /**
     * Get list of local printers. JXBrowser only.
     * @returns {object} {printers: string[]}
     */
    FB.localPrinters = function () {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('localPrinters');
        return _parseAndCheck(_adapter.localPrinters(), false);
    };

    /**
     * Print a PDF to a printer. JXBrowser only.
     * @param {string} printer - Printer name.
     * @param {string} b64 - Base64 encoded PDF.
     * @param {boolean} [dialog=false] - Show print dialog.
     */
    FB.printPDF = function (printer, b64, dialog) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('printPDF');
        _adapter.printPDF(printer, b64, dialog);
    };

    /**
     * Print a report PDF directly. JXBrowser only.
     * @param {string} printer  @param {number} copies  @param {string|number} id
     * @param {string|object} params  @param {boolean} [throwException]
     */
    FB.printReportPDF = function (printer, copies, id, params, throwException) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('printReportPDF');
        var p = typeof params === 'string' ? params : JSON.stringify(params || {});
        _adapter.printReportPDF(printer, copies, id, p, throwException);
    };

    /**
     * Print merged reports PDF. JXBrowser only.
     * @param {string} printer  @param {number} copies  @param {string|Array} dict
     */
    FB.printMergedReportsPDF = function (printer, copies, dict) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('printMergedReportsPDF');
        var d = typeof dict === 'string' ? dict : JSON.stringify(dict);
        _adapter.printMergedReportsPDF(printer, copies, d);
    };

    /**
     * Print multiple reports via JasperReports. JXBrowser only.
     * @param {string|Array} dict  @param {string} printer
     */
    FB.printMultipleReports = function (dict, printer) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('printMultipleReports');
        var d = typeof dict === 'string' ? dict : JSON.stringify(dict);
        _adapter.printMultipleReports(d, printer);
    };

    /**
     * Print a ZPL document to a label printer. JXBrowser only.
     * @param {string} printer  @param {string} zpl
     */
    FB.printZPL = function (printer, zpl) {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return _platformWarn('printZPL');
        _adapter.printZPL(printer, zpl);
    };

    // ═══════════════════════════════════════════════════════════════
    // Logging — Works everywhere
    // ═══════════════════════════════════════════════════════════════

    /**
     * Log an informational message.
     * @param {string} msg
     */
    FB.log = function (msg) {
        _ensureInit();
        console.log('[FB] ' + msg);
        _logBuffer.push({ level: 'INFO', msg: msg, ts: new Date().toISOString() });
        if (_adapter instanceof JXBrowserAdapter) {
            _adapter.logInformation(msg);
        } else if (_adapter instanceof WebAdapter) {
            _adapter.logInformation(msg);
            _adapter.logAsync('INFO', msg);
        } else {
            _adapter.logInformation(msg);
        }
    };

    /**
     * Log an error message.
     * @param {string} msg
     */
    FB.logError = function (msg) {
        _ensureInit();
        console.error('[FB] ' + msg);
        _logBuffer.push({ level: 'ERROR', msg: msg, ts: new Date().toISOString() });
        if (_adapter instanceof JXBrowserAdapter) {
            _adapter.logError(msg);
        } else if (_adapter instanceof WebAdapter) {
            _adapter.logError(msg);
            _adapter.logAsync('ERROR', msg);
        } else {
            _adapter.logError(msg);
        }
    };

    /**
     * Get all collected log messages.
     * In JXBrowser, returns the bridge's log buffer. Otherwise returns the internal buffer.
     * @returns {string}
     */
    FB.logMessages = function () {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter) {
            return _adapter.logMessages();
        }
        return _logBuffer.map(function (entry) {
            return entry.ts + ' [' + entry.level + '] ' + entry.msg;
        }).join('\n');
    };

    /**
     * Every method the Java bridge carries, as its signature strings.
     *
     * This is the bridge's own answer, not fb.js's — FB.listMethods() reports
     * what this library exposes, which is a different and usually smaller set.
     * Use it to find out what a plugin build actually has: the two lists
     * drifting is how a capability sits unused for a year.
     *
     * @returns {string[]} Signatures, or [] outside JXBrowser.
     */
    FB.listBridgeMethods = function () {
        _ensureInit();
        if (!(_adapter instanceof JXBrowserAdapter)) return [];
        if (!_hasBridgeMethod(_adapter.client, 'listMethods')) return [];
        var raw = _safeParse(_adapter.client.listMethods());
        if (!Array.isArray(raw)) return [];
        // The bridge prepends a title and a documentation URL to its own list.
        // They are not methods, and counting them overstates what the bridge
        // carries — keep only the signatures.
        return raw.filter(function (s) { return typeof s === 'string' && /^public\s/.test(s); });
    };

    /**
     * The Fishbowl server's own log messages. JXBrowser only.
     *
     * Returns an empty string elsewhere, and on a plugin build that does not
     * carry the call, because a diagnostic that throws is worse than one that
     * says nothing.
     *
     * @returns {string} The server log, or '' when unavailable.
     */
    FB.serverLogMessages = function () {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter) {
            return _adapter.serverLogMessages();
        }
        return '';
    };

    // ═══════════════════════════════════════════════════════════════
    // [9] Timezone — Pure JS, works everywhere
    // ═══════════════════════════════════════════════════════════════

    /**
     * Get current time formatted for a timezone.
     * On JXBrowser, may delegate to Java for extra accuracy.
     * @param {string} [tz] - Timezone ID (e.g., "America/Los_Angeles"). Omitted:
     *     the Fishbowl server's zone when FB.hasServerTime, else the browser's.
     * @returns {string} "yyyy-MM-dd HH:mm:ss"
     */
    FB.getTimeForServer = function (tz) {
        _ensureInit();
        // Called with no zone, the bridge used to receive undefined and throw
        // an error whose message was, literally, "undefined" (measured against
        // a live client on 2026-08-08). With server time support the omitted
        // zone means the server's - the one Fishbowl stores times in. Older
        // builds keep the browser's own zone.
        if (!tz && FB.hasServerTime) {
            return _adapter.getServerNow();
        }
        var zone = tz || _localTimeZone();
        if (_adapter instanceof JXBrowserAdapter) {
            return _adapter.getTimeForServer(zone);
        }
        return _tzGetTimeForServer(zone);
    };

    /**
     * The Fishbowl server's zone and clock.
     * JXBrowser: from the bridge (sysproperty ILC_SERVER_TZ, else a measured
     * fixed offset - dst_safe false). Web/demo: FB.configure({serverTimeZone})
     * or the browser's zone. Not available in BI Script.
     * @param {boolean} [refresh] - Re-read the server setting (JXBrowser caches 10 min).
     * @returns {{server_timezone_id: string, server_timezone_source: string, dst_safe: boolean,
     *            server_now: string, server_today: string, server_offset_minutes: number,
     *            sql_now_rewrite: boolean, client_jvm_timezone_id: (string|undefined), error: (string|undefined)}}
     */
    FB.getServerTimeInfo = function (refresh) {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter || _adapter instanceof BiScriptAdapter) {
            return _adapter.getServerTimeInfo(!!refresh);
        }
        return _browserServerTimeInfo();
    };

    /** @returns {string} Server zone id, e.g. "America/Chicago" (or "GMT-05:00" when only measured). */
    FB.getServerTimeZoneId = function () {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter || _adapter instanceof BiScriptAdapter) {
            return _adapter.getServerTimeZoneId();
        }
        return _configuredServerZone().zone;
    };

    /** @returns {string} Server wall clock "yyyy-MM-dd HH:mm:ss" - use instead of NOW() / new Date(). */
    FB.getServerNow = function () {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter || _adapter instanceof BiScriptAdapter) {
            return _adapter.getServerNow();
        }
        return _tzGetTimeForServer(_configuredServerZone().zone);
    };

    /** @returns {string} Server date "yyyy-MM-dd" - use instead of CURDATE() / toISOString(). */
    FB.getServerToday = function () {
        _ensureInit();
        if (_adapter instanceof JXBrowserAdapter || _adapter instanceof BiScriptAdapter) {
            return _adapter.getServerToday();
        }
        return _tzGetTimeForServer(_configuredServerZone().zone).slice(0, 10);
    };

    /**
     * Convert a datetime string from server timezone to client local time.
     * @param {string} serverDatetimeStr - "yyyy-MM-dd HH:mm:ss" from the server.
     * @param {string} [serverTz] - Server timezone ID. Default: FB.getServerTimeZoneId().
     * @returns {string} "yyyy-MM-dd HH:mm:ss" in client local time.
     */
    FB.convertServerTimeToClient = function (serverDatetimeStr, serverTz) {
        _ensureInit();
        return _tzConvertServerToClient(serverDatetimeStr, serverTz || _defaultServerZone());
    };

    /**
     * Convert a client local datetime to server timezone.
     * @param {string} clientDatetimeStr - "yyyy-MM-dd HH:mm:ss" in local time.
     * @param {string} [serverTz] - Server timezone ID. Default: FB.getServerTimeZoneId().
     * @returns {string} "yyyy-MM-dd HH:mm:ss" in server timezone.
     */
    FB.convertClientTimeToServer = function (clientDatetimeStr, serverTz) {
        _ensureInit();
        return _tzConvertClientToServer(clientDatetimeStr, serverTz || _defaultServerZone());
    };

    /** Server zone for the convert helpers; the browser's when nothing better is known. */
    function _defaultServerZone() {
        if (_adapter instanceof JXBrowserAdapter) {
            return _adapter.hasServerTime() ? _adapter.getServerTimeZoneId() : _localTimeZone();
        }
        if (_adapter instanceof BiScriptAdapter) return _localTimeZone();
        return _configuredServerZone().zone;
    }

    // ═══════════════════════════════════════════════════════════════
    // [10] Compat Shim — FB.compat() installs global helpers
    // ═══════════════════════════════════════════════════════════════

    /**
     * Install backward-compatible global functions that existing CloudPages expect.
     * After calling FB.compat(), the following globals are available:
     *   fb_query(sql, params) → FB.query(sql, params)
     *   setStatus(msg)        → FB.setStatus(msg)
     *   setProgress(val)      → FB.setProgress(val)
     */
    FB.compat = function () {
        _ensureInit();
        var g = typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : {};

        g.fb_query = function (sql, params) {
            return FB.query(sql, params);
        };

        g.setStatus = function (msg) {
            FB.setStatus(msg);
        };

        g.setProgress = function (val) {
            FB.setProgress(val);
        };

        // Provide a getSQL helper that reads <script> tag content by ID
        if (!g.getSQL) {
            g.getSQL = function (id) {
                var el = typeof document !== 'undefined' ? document.getElementById(id) : null;
                return el ? el.textContent.trim() : '';
            };
        }
    };

    // ═══════════════════════════════════════════════════════════════
    // Developer — listMethods
    // ═══════════════════════════════════════════════════════════════

    /**
     * List all available FB methods for the current environment.
     * @returns {string[]}
     */
    FB.listMethods = function () {
        _ensureInit();
        var methods = [];
        var allMethods = [
            // Data - sync
            'query', 'queryRaw', 'restApi', 'legacyApi', 'importCSV', 'importCSVFromJSON',
            // Data - async
            'queryAsync', 'queryRawAsync', 'restApiAsync', 'legacyApiAsync', 'importCSVAsync', 'importCSVFromJSONAsync',
            // User/Context - sync
            'getCompanyName', 'getUsername', 'getUserEmail', 'getUserId',
            'getUserGroupIds', 'hasAccessRight', 'getPluginName', 'getModuleName', 'getObjectId',
            // User/Context - async
            'getCompanyNameAsync', 'getUsernameAsync', 'getUserEmailAsync', 'getUserIdAsync',
            'getUserGroupIdsAsync', 'hasAccessRightAsync', 'getPluginNameAsync', 'getModuleNameAsync', 'getObjectIdAsync',
            // Plugin Data
            'getPluginData', 'savePluginData', 'deletePluginData',
            'getPluginDataAsync', 'savePluginDataAsync', 'deletePluginDataAsync',
            // Plugin Info (see FB.hasPluginInfo)
            'getPluginInfoAsync', 'savePluginInfoAsync', 'deletePluginInfoAsync',
            // UI
            'setStatus', 'setProgress', 'closeDialog', 'showStatusBar', 'toggleFullscreen',
            'saveFile', 'getResourceFileAsync', 'getResourceFileBase64Async',
            // Platform-only
            'hyperLink', 'reloadObject', 'runScheduledTask', 'previewReport',
            'getReportPDF', 'getMergedReportsPDF', 'localPrinters',
            'printPDF', 'printReportPDF', 'printMergedReportsPDF', 'printMultipleReports', 'printZPL',
            // Logging
            'log', 'logError', 'logMessages', 'serverLogMessages',
            // Timezone
            'getTimeForServer', 'convertServerTimeToClient', 'convertClientTimeToServer',
            'getServerTimeInfo', 'getServerTimeZoneId', 'getServerNow', 'getServerToday',
            // Hardware (2025.11 plugin and later; see FB.hasHardware)
            'scale', 'scanner', 'serial', 'tcp', 'printNetworkZPL',
            // Developer
            'listMethods', 'listBridgeMethods',
            // Config
            'configure', 'compat'
        ];

        var syncOnly = [
            'query', 'queryRaw', 'restApi', 'legacyApi', 'importCSV', 'importCSVFromJSON',
            'getCompanyName', 'getUsername', 'getUserEmail', 'getUserId',
            'getUserGroupIds', 'hasAccessRight', 'getPluginName', 'getModuleName', 'getObjectId',
            'getPluginData', 'savePluginData', 'deletePluginData'
        ];

        var platformOnly = [
            'hyperLink', 'reloadObject', 'runScheduledTask', 'previewReport',
            'getReportPDF', 'getMergedReportsPDF', 'localPrinters',
            'printPDF', 'printReportPDF', 'printMergedReportsPDF', 'printMultipleReports', 'printZPL'
        ];

        // Need the bridge's server time support in JXBrowser; computed in the browser on web/demo.
        var serverTimeOnly = [
            'queryRaw', 'queryRawAsync',
            'getServerTimeInfo', 'getServerTimeZoneId', 'getServerNow', 'getServerToday'
        ];

        allMethods.forEach(function (name) {
            var available = true;
            var note = '';

            var inClient = (_environment === 'jxbrowser' || _environment === 'biscript');

            if (syncOnly.indexOf(name) >= 0 && !inClient) {
                available = false;
                note = ' (in-client only - use ' + name + 'Async)';
            }

            if (serverTimeOnly.indexOf(name) >= 0) {
                if (_environment === 'biscript') {
                    available = false;
                    note = ' (not available in BI Script)';
                } else if (_environment === 'jxbrowser' && !FB.hasServerTime) {
                    available = false;
                    note = ' (needs a CloudPages build with server time support)';
                }
            }

            if (/PluginInfoAsync$/.test(name) && !FB.hasPluginInfo) {
                available = false;
                note = _environment === 'jxbrowser'
                    ? ' (needs a CloudPages build with plugin info support)'
                    : ' (JXBrowser and demo only)';
            }

            if (platformOnly.indexOf(name) >= 0 && _environment !== 'jxbrowser') {
                // hyperLink maps to BI openModule; the rest have no BI equivalent.
                available = (_environment === 'biscript' && name === 'hyperLink');
                note = available ? '' : (_environment === 'biscript' ? ' (not available in BI Script)' : ' (JXBrowser only)');
            }

            methods.push(name + (available ? '' : note));
        });

        return methods;
    };

    // ═══════════════════════════════════════════════════════════════
    // [11] BI Script native extras — FB.bi.*
    // ═══════════════════════════════════════════════════════════════

    // These map 1:1 to functions the BI Script module injects on `window` and
    // have no CloudPages equivalent. They are only usable in the 'biscript'
    // environment; elsewhere they throw PlatformError. Methods returning a JSON
    // string are parsed for convenience.
    function _biCall(method, args, parse) {
        _ensureInit();
        if (!(_adapter instanceof BiScriptAdapter)) throw new PlatformError('bi.' + method, FB.environment);
        var fn = _adapter.w[method];
        if (typeof fn !== 'function') throw new PlatformError('bi.' + method, FB.environment);
        var out = fn.apply(_adapter.w, args);
        return parse ? _safeParse(out) : out;
    }

    // ═══════════════════════════════════════════════════════════════
    // Hardware — scale, scanner, serial, TCP (2025.11 plugin and later)
    // ═══════════════════════════════════════════════════════════════

    /**
     * Guard for every hardware call. A page checks FB.hasHardware first; this
     * is what happens when it does not.
     */
    function _hwGuard(method) {
        _ensureInit();
        if (!FB.hasHardware) {
            throw new PlatformError('hardware.' + method, FB.environment +
                (FB.isJXBrowser ? ' (plugin build without the hardware bridge)' : ''));
        }
        return _adapter;
    }

    /**
     * Subscribe to one of the hardware CustomEvents.
     * @param {string} type - The event name, e.g. 'ilc-scan'.
     * @param {function} handler - Receives the event's detail object.
     * @returns {function} Call it to unsubscribe. A page that opens a device
     *          and never lets go is a page that leaks across navigations.
     */
    function _hwOn(type, handler, map) {
        var listener = function (e) { handler(map ? map(e.detail) : e.detail); };
        window.addEventListener(type, listener);
        return function () { window.removeEventListener(type, listener); };
    }

    /**
     * USB weight scale.
     *
     * `start` streams a frame roughly every 100 ms until `stop`, and keeps
     * streaming across an unplug — the poller reconnects on its own. Weight is
     * always in pounds, whatever the scale reports in.
     *
     * @example
     * if (FB.hasHardware) {
     *     FB.scale.start(function (f) {
     *         show(f.lbs, f.stable);
     *     });
     * }
     */
    FB.scale = {
        /** Attached scales: [{vendorId, productId, label}]. @returns {Array} */
        list: function () {
            return _hwGuard('scale.list').hwSync('scaleListScales') || [];
        },
        /**
         * Stream weight frames until stop() is called.
         * @param {function} handler - Receives {lbs, stable, status, unit}.
         */
        start: function (handler) {
            var adapter = _hwGuard('scale.start');
            var name = '__fbScaleCb';
            window[name] = function (json) { handler(_hwParse(json)); };
            adapter.client.scaleStart(name);
        },
        /** Stop the poller and release the callback. */
        stop: function () {
            var adapter = _hwGuard('scale.stop');
            adapter.client.scaleStop();
            try { delete window.__fbScaleCb; }
            catch (e) { window.__fbScaleCb = undefined; }
        },
        /** The last frame, without streaming. @returns {object} {lbs, stable, connected} */
        snapshot: function () {
            return _hwGuard('scale.snapshot').hwSync('scaleGetSnapshot');
        },
        /** The stored per-computer scale configuration. @returns {object} */
        config: function () {
            return _hwGuard('scale.config').hwSync('hardwareGetScaleConfig');
        }
    };

    /**
     * Barcode scanner.
     *
     * Scans do not come back through a callback — the plugin dispatches an
     * `ilc-scan` window event, whichever capture mode is configured. So a page
     * listens; it does not poll and it does not await.
     *
     * @example
     * var off = FB.scanner.on('scan', function (s) { addLine(s.raw); });
     * // later: off();
     */
    FB.scanner = {
        /**
         * Listen for scans.
         * @param {string} event - Only 'scan' today.
         * @param {function} handler - Receives {raw, symbology, aim_id, source, timestamp}.
         * @returns {function} Unsubscribe.
         */
        on: function (event, handler) {
            if (event !== 'scan') throw new Error('FB.scanner.on(): unknown event "' + event + '"');
            return _hwOn('ilc-scan', handler);
        },
        /** 'active' or 'inactive'. @returns {string} */
        status: function () {
            return _hwGuard('scanner.status').hwSync('scannerGetStatus');
        },
        /**
         * Open a scanner. With a port, the serial transport; without one, the
         * first USB HID scanner found.
         * @param {string} [port]  @param {number} [baud]
         */
        open: function (port, baud) {
            _hwGuard('scanner.open').client.scannerOpen(port || '', baud || 0);
        },
        /** Close every scanner transport. */
        close: function () {
            _hwGuard('scanner.close').client.scannerClose();
        },
        /**
         * Forward a keyboard-wedge capture so it arrives as an 'ilc-scan' like
         * any other. For pages that own an input the wedge types into.
         * @param {string} text
         */
        dispatchKeyboardScan: function (text) {
            _hwGuard('scanner.dispatchKeyboardScan').client.scannerDispatchKeyboardScan(text);
        },
        /** The stored per-computer scanner configuration. @returns {object} */
        config: function () {
            return _hwGuard('scanner.config').hwSync('hardwareGetScannerConfig');
        }
    };

    /** Serial ports, for a scanner on COM or USB-CDC. */
    FB.serial = {
        /** Available ports: [{port, description}]. @returns {Array} */
        list: function () {
            return _hwGuard('serial.list').hwSync('serialListPorts') || [];
        },
        /**
         * Open a port.
         * @param {object} options - {port, baud, startChar, endChar}.
         * @returns {Promise<object>} Resolves {ok:true}; rejects when it cannot open.
         */
        open: function (options) {
            var adapter = _hwGuard('serial.open');
            var json = JSON.stringify(options || {});
            return adapter.hwAsync(function (cb) {
                adapter.client.serialOpen(json, cb);
            }).then(_hwCheck('serial.open'));
        },
        /** Close the port. */
        close: function () {
            _hwGuard('serial.close').client.serialClose();
        },
        /** 'open' or 'closed'. @returns {string} */
        status: function () {
            return _hwGuard('serial.status').hwSync('serialGetStatus');
        }
    };

    /**
     * TCP sockets — a network scale, or anything else that speaks over one.
     *
     * Inbound bytes arrive as an `ilc-tcp-data` window event carrying base64.
     * FB.tcp.on('data', ...) decodes it, so a handler receives text and the
     * raw base64 both.
     */
    FB.tcp = {
        /**
         * Connect.
         * @param {string} host  @param {number} port
         * @returns {Promise<string>} Resolves with the connection id.
         */
        connect: function (host, port) {
            var adapter = _hwGuard('tcp.connect');
            return adapter.hwAsync(function (cb) {
                adapter.client.tcpConnect(host, port, cb);
            }).then(_hwCheck('tcp.connect')).then(function (res) { return res.id; });
        },
        /**
         * Send on an open connection.
         * @param {string} id  @param {string} data - UTF-8 text.
         * @returns {Promise<object>}
         */
        send: function (id, data) {
            var adapter = _hwGuard('tcp.send');
            return adapter.hwAsync(function (cb) {
                adapter.client.tcpSend(id, data, cb);
            }).then(_hwCheck('tcp.send'));
        },
        /** Close a connection. @param {string} id */
        close: function (id) {
            _hwGuard('tcp.close').client.tcpClose(id);
        },
        /** Open connections: [{id, connected}]. @returns {Array} */
        list: function () {
            return _hwGuard('tcp.list').hwSync('tcpListConnections') || [];
        },
        /**
         * Listen for inbound bytes.
         * @param {string} event - Only 'data' today.
         * @param {function} handler - Receives {id, text, base64}.
         * @returns {function} Unsubscribe.
         */
        on: function (event, handler) {
            if (event !== 'data') throw new Error('FB.tcp.on(): unknown event "' + event + '"');
            return _hwOn('ilc-tcp-data', handler, function (detail) {
                var text = null;
                try { text = atob(detail.base64); } catch (e) { /* not decodable */ }
                return { id: detail.id, text: text, base64: detail.base64 };
            });
        }
    };

    /**
     * Print ZPL straight to a networked label printer — connect, send, close.
     * Port 9100 on most Zebras. For a local or system printer use FB.printZPL.
     *
     * @param {string} host  @param {number} port  @param {string} zpl
     * @returns {object} {ok:true} or {ok:false, error}.
     */
    FB.printNetworkZPL = function (host, port, zpl) {
        return _hwGuard('printNetworkZPL').hwSync('printNetworkZPL', [host, port, zpl]);
    };

    /**
     * Turn the hardware bridge's {ok:false, error} into a rejection, so a
     * failure to open a port reads like every other failure in this library.
     */
    function _hwCheck(method) {
        return function (res) {
            if (res && res.ok === false) {
                throw new FBError('FB.' + method + '(): ' + (res.error || 'failed'));
            }
            return res;
        };
    }

    FB.bi = {
        /** System/JVM property lookup. @returns {string} */
        getProperty: function (name, defaultValue) { return _biCall('getProperty', [name, defaultValue]); },
        /** Array of location-group IDs the user can see. @returns {number[]} */
        getLocationGroupList: function () { return _biCall('getLocationGroupList', [], true); },
        /** Open a Fishbowl module, optionally hyperlinking to an item. */
        openModule: function (moduleName, item) { return _biCall('openModule', [moduleName, item]); },
        /** Round a value using Fishbowl money rules. @returns {number} */
        roundMoney: function (value, isTotal) { return _biCall('roundMoney', [value, !!isTotal]); },
        /** Format a currency amount. @returns {string} */
        formatCurrency: function (currencyId, amount, decimalFormat) { return _biCall('formatCurrency', [currencyId, amount, decimalFormat]); },
        /** Home-currency locale + symbol. @returns {{locale:string,symbol:string}} */
        currencyLocale: function () { return _biCall('currencyLocale', []); },
        /** Company report address for a location group. @returns {string} */
        getCompanyAddress: function (locationGroupId, showCountry) { return _biCall('getCompanyAddress', [locationGroupId, !!showCountry]); },
        /** Persist a BI dashboard setting. @returns {boolean} */
        saveSettings: function (key, value) { return _biCall('saveSettings', [key, value]); },
        /** Read a BI dashboard setting. @returns {string} */
        loadSettings: function (key) { return _biCall('loadSettings', [key]); },
        /** Save data for the current BI report. @returns {boolean-ish string} */
        saveReportData: function (data) { return _biCall('saveReportData', [data]); },
        /** Load data for the current BI report. @returns {string} */
        loadReportData: function () { return _biCall('loadReportData', []); },
        /** Get an image file (returns raw bytes as a string). */
        getImageFile: function (filePath) { return _biCall('getImageFile', [filePath]); },
        /** Get a base64 status icon for PICK/WO/BOM. */
        getIcon: function (orderType, statusId) { return _biCall('getIcon', [orderType, statusId]); },
        /** High-value drill-down report HTML for a row. @returns {string} */
        getHighValueReport: function (tableName, id) { return _biCall('getHighValueReport', [tableName, id]); },
        /** Customer parent name. @returns {string} */
        getParentName: function (parentId) { return _biCall('getParentName', [parentId]); },
        /** All tracking info for rows of a table. @returns {*} parsed JSON */
        getAllTrackingInfo: function (tableName, ids) { return _biCall('getAllTrackingInfo', [tableName, ids], true); },
        /** Auto-PO suggestions. @returns {object[]} */
        getAutoPo: function (vendorId, locationGroupId, qbClassId, showVendorPartNumber, includeNoRopOul, alwaysManufacture, startDate, endDate) {
            return _biCall('getAutoPo', [vendorId, locationGroupId, qbClassId, showVendorPartNumber, includeNoRopOul, alwaysManufacture, startDate, endDate], true);
        },
        /** Auto-MO suggestions. @returns {object[]} */
        getAutoMo: function (startDate, endDate, includeNoRop, includeConfigurable, locationGroupId, qbClassId) {
            return _biCall('getAutoMo', [startDate, endDate, includeNoRop, includeConfigurable, locationGroupId, qbClassId], true);
        },
        /** Run the pick-status helper for a pick. */
        runPickStatusHelper: function (pickId) { return _biCall('runPickStatusHelper', [pickId]); }
    };

    // ═══════════════════════════════════════════════════════════════
    // Auto-detect on load
    // ═══════════════════════════════════════════════════════════════

    _detectEnvironment();

    return FB;

}));
