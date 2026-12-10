import zhCN from './locales/zh-CN.js';
import enUS from './locales/en-US.js';

export const DEFAULT_LOCALE = 'zh-CN';
export const SUPPORTED_LOCALES = Object.freeze(['zh-CN', 'en-US']);

const dictionaries = new Map([['zh-CN', zhCN], ['en-US', enUS]]);
const forbiddenSegments = new Set(['__proto__', 'prototype', 'constructor']);

function canonicalLocale(locale) {
    if (typeof locale !== 'string' || !locale.trim()) return null;
    try { return Intl.getCanonicalLocales(locale.trim().replaceAll('_', '-'))[0] ?? null; }
    catch { return null; }
}

export function normalizeLocale(locale) {
    const canonical = canonicalLocale(locale);
    if (!canonical) return DEFAULT_LOCALE;
    const language = canonical.split('-')[0];
    if (language === 'zh') return 'zh-CN';
    if (language === 'en') return 'en-US';
    if (dictionaries.has(canonical)) return canonical;
    return [...dictionaries.keys()].find(code => code.split('-')[0] === language) ?? DEFAULT_LOCALE;
}

/** Register a detached flat or nested string dictionary; validation is atomic. */
export function registerLocale(localeCode, messages) {
    const canonical = canonicalLocale(localeCode);
    if (!canonical) throw new TypeError('localeCode must be a valid language tag.');
    const language = canonical.split('-')[0];
    const code = language === 'zh' ? 'zh-CN' : language === 'en' ? 'en-US' : canonical;
    const flattened = new Map();
    const seen = new Set();
    function flatten(object, prefix = '') {
        if (!object || typeof object !== 'object' || Array.isArray(object)
            || ![null, Object.prototype].includes(Object.getPrototypeOf(object)) || seen.has(object)) {
            throw new TypeError('Locale messages must be an acyclic plain dictionary.');
        }
        seen.add(object);
        for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(object))) {
            if (!Object.hasOwn(descriptor, 'value')) throw new TypeError('Locale messages cannot contain accessors.');
            if (key.split('.').some(segment => !segment || forbiddenSegments.has(segment))) {
                throw new TypeError('Invalid translation key.');
            }
            const path = prefix ? `${prefix}.${key}` : key;
            const value = descriptor.value;
            if (typeof value === 'string') {
                if (!value.trim() || flattened.has(path)) throw new TypeError('Translations must be non-empty, unique strings.');
                flattened.set(path, value);
            } else flatten(value, path);
        }
        seen.delete(object);
    }
    flatten(messages);
    dictionaries.set(code, Object.freeze({ ...dictionaries.get(code), ...Object.fromEntries(flattened) }));
    return code;
}

function lookup(key, locale) {
    const dictionary = dictionaries.get(locale);
    return dictionary && Object.hasOwn(dictionary, key) ? dictionary[key] : undefined;
}

export function createI18n({ locale = DEFAULT_LOCALE } = {}) {
    let currentLocale = normalizeLocale(locale);
    return Object.freeze({
        getLocale() { return currentLocale; },
        setLocale(nextLocale) { currentLocale = normalizeLocale(nextLocale); return currentLocale; },
        hasKey(key, requestedLocale = undefined) {
            return typeof key === 'string' && lookup(key, requestedLocale === undefined
                ? currentLocale : normalizeLocale(requestedLocale)) !== undefined;
        },
        t(key, params = {}, overrideLocale = undefined) {
            key = String(key);
            const code = overrideLocale === undefined ? currentLocale : normalizeLocale(overrideLocale);
            const template = lookup(key, code) ?? lookup(key, DEFAULT_LOCALE);
            if (template === undefined) return key;
            return template.replace(/\{([^{}]+)\}/g, (placeholder, name) => params != null
                && Object.hasOwn(params, name) ? String(params[name]) : placeholder);
        },
    });
}

const defaultI18n = createI18n();
export function getLocale() { return defaultI18n.getLocale(); }
export function setLocale(nextLocale) { return defaultI18n.setLocale(nextLocale); }
export function hasKey(key, locale = undefined) { return defaultI18n.hasKey(key, locale); }
export function t(key, params = {}, overrideLocale = undefined) { return defaultI18n.t(key, params, overrideLocale); }
