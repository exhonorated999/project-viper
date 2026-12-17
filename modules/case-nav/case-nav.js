/**
 * Case navigation (case-detail): one row of category controls, a breadcrumb
 * strip under it, and the grouped "+ Add Module" modal.
 *
 *   [ Overview ] [ People 2 ▾ ] [ Digital 5 ▾ ] [ OPS Plan ] …    [ + Add Module ]
 *   Case 24-0012 › Digital › Cyber Tips
 *
 * Rules:
 *   - Only modules added to the case are listed. A category with 0 modules is
 *     hidden, with 1 it is a plain tab (that module's own icon + label), with
 *     2+ it is a dropdown with a module-count pill.
 *   - Imports are filed by data type (Oversight → People; RMS, Trace →
 *     Reports & Notes). Anything not in the registry goes to "Other", so no
 *     module can vanish from a case.
 *   - Mobile Parser is one virtual row standing for cellebrite + datapilot
 *     (the old two rows come back only with the legacy-tabs setting).
 *
 * The page supplies everything case-specific through mount(ctx):
 *   modules() tab() caseNumber() go(id) count(id) gates() add(id) remove(id)
 *   gates() → { wa, waBeta, forms, e01, mp }
 *
 * Pure helpers are exported for node tests (module.exports).
 */
(function (root) {
    'use strict';

    const DOC_ICON = 'M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z';
    const PERSON_ICON = 'M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z';
    const GROUP_ICON = 'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z';
    const PENCIL_ICON = 'M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z';
    const WARN_ICON = 'M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z';
    const CHEVRON = 'M19 9l-7 7-7-7';
    const PLUS = 'M12 4v16m8-8H4';

    const OVERVIEW = { id: 'overview', label: 'Overview', icon: DOC_ICON };

    const CATEGORIES = [
        { id: 'people', label: 'People', icon: 'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z' },
        { id: 'evidence', label: 'Evidence', icon: 'M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10' },
        { id: 'digital', label: 'Digital', icon: 'M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z' },
        { id: 'legal', label: 'Legal & Warrants', icon: DOC_ICON, subLabel: 'Warrant Returns' },
        { id: 'operations', label: 'Operations', icon: 'M9 20l-5.447-2.724A1 1 0 013 16.382V5.618a1 1 0 011.447-.894L9 7m0 13l6-3m-6 3V7m6 10l4.553 2.276A1 1 0 0021 18.382V7.618a1 1 0 00-.553-.894L15 4m0 13V4m0 0L9 7' },
        { id: 'reports', label: 'Reports & Notes', icon: 'M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z' },
    ];
    const FALLBACK = { id: 'other', label: 'Other', icon: 'M4 6h16M4 12h16M4 18h16' };

    // Registry order = order inside each category (bar menus and the modal).
    //   short  label on the bar / breadcrumb (defaults to label)
    //   sub    'returns' = Warrant Returns subgroup (Legal & Warrants)
    //   gate   'wa' | 'forms' | 'e01' — offered only when the setting is on
    //          (or the module is already on the case)
    //   beta   true, or 'wa' = Beta while Warrant Author itself is enabled
    //   noCount  the module keeps no countable records
    //   mp     true = Mobile Parser mode only; false = legacy-tabs mode only
    const MODULES = [
        // People
        { id: 'suspects', cat: 'people', label: 'Suspects', icon: PERSON_ICON },
        { id: 'victims', cat: 'people', label: 'Victims', icon: PERSON_ICON },
        { id: 'victimBusiness', cat: 'people', label: 'Victim Business', icon: 'M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4' },
        { id: 'witnesses', cat: 'people', label: 'Witnesses', icon: GROUP_ICON },
        { id: 'involvedPersons', cat: 'people', label: 'Involved Persons', icon: GROUP_ICON },
        { id: 'missingpersons', cat: 'people', label: 'Missing Persons', icon: 'M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0zM10 7v3m0 0v3m0-3h3m-3 0H7' },
        { id: 'oversightImport', cat: 'people', label: 'Oversight Import', short: 'Oversight', icon: 'M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z', desc: 'Import sex offender intelligence from Project Oversight' },

        // Evidence
        { id: 'evidence', cat: 'evidence', label: 'Evidence', icon: 'M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10' },
        { id: 'firearms', cat: 'evidence', label: 'Firearms', icon: WARN_ICON },
        { id: 'narcotics', cat: 'evidence', label: 'Narcotics Seized', icon: 'M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z' },
        { id: 'money', cat: 'evidence', label: 'Money Seized', icon: 'M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z' },
        { id: 'vehicles', cat: 'evidence', label: 'Vehicles', icon: 'M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4' },
        { id: 'cargo', cat: 'evidence', label: 'Cargo / Merchandise', short: 'Cargo', icon: 'M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4' },
        { id: 'consentSearch', label: 'Consent Search', cat: 'evidence', icon: 'M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z' },

        // Digital
        { id: 'forensics', cat: 'digital', label: 'Device Exams', icon: 'M9 17.25v1.007a3 3 0 01-.879 2.122L7.5 21h9l-.621-.621A3 3 0 0115 18.257V17.25m6-12V15a2.25 2.25 0 01-2.25 2.25H5.25A2.25 2.25 0 013 15V5.25m18 0A2.25 2.25 0 0018.75 3H5.25A2.25 2.25 0 003 5.25m18 0V12a2.25 2.25 0 01-2.25 2.25H5.25A2.25 2.25 0 013 12V5.25' },
        { id: 'mobileParser', cat: 'digital', label: 'Mobile Parser', mp: true, icon: 'M11 2H9a2 2 0 00-2 2v16a2 2 0 002 2h6a2 2 0 002-2V4a2 2 0 00-2-2h-2M11 18h2M10 7h4M10 10h4M10 13h2', desc: 'Phone extractions (Cellebrite UFED, GrayKey) and DataPilot exports in one place — device, apps, contacts, calls, messages, locations, media' },
        { id: 'cellebrite', cat: 'digital', label: 'Phone Extractions (Cellebrite / GrayKey)', short: 'Phone Extractions', mp: false, icon: 'M11 2H9a2 2 0 00-2 2v16a2 2 0 002 2h6a2 2 0 002-2V4a2 2 0 00-2-2h-2M11 18h2', desc: 'Parse phone file system extractions — Cellebrite UFED (.ufdx) and GrayKey (.zip, iOS + Android)' },
        { id: 'datapilot', cat: 'digital', label: 'Datapilot (Mobile Forensics)', short: 'Datapilot', mp: false, icon: 'M9 17a4 4 0 01-2-7.5l1-3a4 4 0 017 0l1 3A4 4 0 0115 17H9zM12 12v9', desc: 'Parse mobile forensic CSV exports — calls, messages, contacts, GPS, apps, files' },
        { id: 'computerParser', cat: 'digital', label: 'Computer Parser (E01 disk images)', short: 'Computer Parser', gate: 'e01', beta: true, noCount: true, icon: 'M4 5a2 2 0 012-2h12a2 2 0 012 2v9a2 2 0 01-2 2H6a2 2 0 01-2-2V5zM8 20h8M12 16v4', desc: 'Add E01 images of computer drives (e.g. DataPilot), check them against the hashes stored at acquisition, browse files, and read Windows and browser activity. Beta: please report problems.' },
        { id: 'cyberTips', cat: 'digital', label: 'Cyber Tips (NCMEC)', short: 'Cyber Tips', icon: WARN_ICON, desc: 'Import & parse NCMEC CyberTipline report PDFs' },
        { id: 'analytics', cat: 'digital', label: 'CDR (Call Detail Records)', short: 'CDR', noCount: true, icon: 'M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z', desc: 'Timeline, network graph & map analysis of call records' },
        { id: 'aperture', cat: 'digital', label: 'Aperture (Email Forensics)', short: 'Aperture', noCount: true, icon: 'M15 12a3 3 0 11-6 0 3 3 0 016 0z M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z', desc: 'Parse & analyze email evidence from .mbox/.eml files' },
        { id: 'bittorrent', cat: 'digital', label: 'BitTorrent (Torrential Downpour)', short: 'BitTorrent', icon: 'M6 3v8a6 6 0 0012 0V3h-4v8a2 2 0 01-4 0V3H6zM6 7h4M14 7h4', desc: 'Read Torrential Downpour download logs — sessions, pieces, files, hashes, netstat' },

        // Legal & Warrants
        { id: 'warrants', cat: 'legal', label: 'Warrants', icon: DOC_ICON },
        { id: 'warrantAuthor', cat: 'legal', label: 'Warrant Author', gate: 'wa', beta: 'wa', icon: PENCIL_ICON },
        { id: 'prosecution', cat: 'legal', label: 'Prosecution', icon: 'M3 6l3 1m0 0l-3 9a5.002 5.002 0 006.001 0M6 7l3 9M6 7l6-2m6 2l3-1m-3 1l-3 9a5.002 5.002 0 006.001 0M18 7l3 9m-3-9l-6-2m0-2v2m0 16V5m0 16H9m3 0h3' },
        { id: 'caseForms', cat: 'legal', label: 'Forms', gate: 'forms', noCount: true, icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4' },
        { id: 'googleWarrant', cat: 'legal', sub: 'returns', label: 'Google', short: 'Google Warrant', icon: 'M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z', desc: 'Parse Google warrant returns — account, email, location, devices, apps' },
        { id: 'metaWarrant', cat: 'legal', sub: 'returns', label: 'META', short: 'META Warrant', icon: 'M18 2h-3a5 5 0 00-5 5v3H7v4h3v8h4v-8h3l1-4h-4V7a1 1 0 011-1h3z', desc: 'Parse META (Facebook/Instagram) warrant returns — account, messages, photos, IP activity' },
        { id: 'kikWarrant', cat: 'legal', sub: 'returns', label: 'KIK', short: 'KIK Warrant', icon: 'M21 11.5a8.38 8.38 0 01-.9 3.8 8.5 8.5 0 01-7.6 4.7 8.38 8.38 0 01-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 01-.9-3.8 8.5 8.5 0 014.7-7.6 8.38 8.38 0 013.8-.9h.5a8.48 8.48 0 018 8v.5z', desc: 'Parse KIK Messenger warrant returns — messages, contacts, sessions, groups' },
        { id: 'snapchatWarrant', cat: 'legal', sub: 'returns', label: 'Snapchat', short: 'Snapchat Warrant', icon: 'M12 2C8.5 2 6 4.5 6 8c0 1.5.3 3 .8 4.2-.5.3-1.3.5-2 .5-.4 0-.8.3-.8.7 0 .5.5.9 1.2 1.2.7.3 1.6.5 2.3.6-.1.5-.5 1-1.2 1.5-.7.4-1.6.7-2.3.9-.5.1-.8.4-.8.8 0 .8 1.7 1.4 3.5 1.7.1.4.3.8.6 1 .3.2.7.2 1.1.1.5-.1 1-.1 1.6 0 .6.1 1.2.4 1.9.9.7.5 1.4.7 2.1.7s1.4-.2 2.1-.7c.7-.5 1.3-.8 1.9-.9.6-.1 1.1-.1 1.6 0 .4.1.8.1 1.1-.1.3-.2.5-.6.6-1 1.8-.3 3.5-.9 3.5-1.7 0-.4-.3-.7-.8-.8-.7-.2-1.6-.5-2.3-.9-.7-.5-1.1-1-1.2-1.5.7-.1 1.6-.3 2.3-.6.7-.3 1.2-.7 1.2-1.2 0-.4-.4-.7-.8-.7-.7 0-1.5-.2-2-.5.5-1.2.8-2.7.8-4.2 0-3.5-2.5-6-6-6z', desc: 'Parse Snapchat warrant returns — conversations, geo, memories, devices, media' },
        { id: 'xWarrant', cat: 'legal', sub: 'returns', label: 'X / Twitter', short: 'X / Twitter Warrant', icon: 'M4 4l16 16M20 4L4 20', desc: 'Parse X/Twitter productions — threads, tweets, records, media, users' },
        { id: 'discordWarrant', cat: 'legal', sub: 'returns', label: 'Discord', short: 'Discord Warrant', icon: 'M19.27 5.33C17.94 4.71 16.5 4.26 15 4a.09.09 0 00-.07.03c-.18.33-.39.76-.53 1.09a16.09 16.09 0 00-4.8 0c-.14-.34-.35-.76-.54-1.09-.01-.02-.04-.03-.07-.03-1.5.26-2.93.71-4.27 1.33-.01 0-.02.01-.03.02-2.72 4.07-3.47 8.03-3.1 11.95 0 .02.01.04.03.05 1.8 1.32 3.53 2.12 5.24 2.65.03.01.06 0 .07-.02.4-.55.76-1.13 1.07-1.74.02-.04 0-.08-.04-.09-.57-.22-1.11-.48-1.64-.78-.04-.02-.04-.08-.01-.11.11-.08.22-.17.33-.25.02-.02.05-.02.07-.01 3.44 1.57 7.15 1.57 10.55 0 .02-.01.05-.01.07.01.11.09.22.17.33.26.04.03.04.09-.01.11-.52.31-1.07.56-1.64.78-.04.01-.05.06-.04.09.32.61.68 1.19 1.07 1.74.03.01.06.02.09.01 1.72-.53 3.45-1.33 5.25-2.65.02-.01.03-.03.03-.05.44-4.53-.73-8.46-3.1-11.95-.01-.01-.02-.02-.04-.02zM8.52 14.91c-1.03 0-1.89-.95-1.89-2.12 0-1.17.84-2.12 1.89-2.12 1.06 0 1.9.96 1.89 2.12 0 1.17-.84 2.12-1.89 2.12zm6.97 0c-1.03 0-1.89-.95-1.89-2.12 0-1.17.84-2.12 1.89-2.12 1.06 0 1.9.96 1.89 2.12 0 1.17-.83 2.12-1.89 2.12z', desc: 'Parse Discord Data Package warrant returns — messages, sessions, IPs, devices, billing' },

        // Operations
        { id: 'opsplan', cat: 'operations', label: 'OPS Plan', noCount: true, icon: DOC_ICON },
        { id: 'fieldwork', cat: 'operations', label: 'Field Work', icon: 'M17.657 16.657L13.414 20.9a2 2 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0zM15 11a3 3 0 11-6 0 3 3 0 016 0z' },
        { id: 'areacanvas', cat: 'operations', label: 'Area Canvas', icon: 'M9 20l-5.447-2.724A1 1 0 013 16.382V5.618a1 1 0 011.447-.894L9 7m0 13l6-3m-6 3V7m6 10l4.553 2.276A1 1 0 0021 18.382V7.618a1 1 0 00-.553-.894L15 4m0 13V4m0 0L9 7' },
        { id: 'flock', cat: 'operations', label: 'FLOCK (License Plate Reader)', short: 'FLOCK (LPR)', icon: 'M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z M15 13a3 3 0 11-6 0 3 3 0 016 0z', desc: 'Map Flock ALPR search results, replay vehicle movement & push hits to the Connection Board' },
        { id: 'networkIntelligence', cat: 'operations', label: 'Network Intelligence (WiGLE)', short: 'Network Intel', icon: 'M3.055 11H5a2 2 0 012 2v1a2 2 0 002 2 2 2 0 012 2v2.945M8 3.935V5.5A2.5 2.5 0 0010.5 8h.5a2 2 0 012 2 2 2 0 104 0 2 2 0 012-2h1.064M15 20.488V18a2 2 0 012-2h3.064M21 12a9 9 0 11-18 0 9 9 0 0118 0z', desc: 'Wireless network geolocation via WiGLE API' },
        { id: 'seriesAnalysis', cat: 'operations', label: 'Series Analysis (Crime Analyst)', short: 'Series Analysis', icon: 'M6 19a2 2 0 100-4 2 2 0 000 4zM12 11a2 2 0 100-4 2 2 0 000 4zM18 15a2 2 0 100-4 2 2 0 000 4zM7.5 15.5l3-5M13.6 10.2l2.8 1.8', desc: 'Work many incidents under one case: map, day × hour pattern, shared MO/vehicles, footage review, crime bulletin' },

        // Reports & Notes
        { id: 'reports', cat: 'reports', label: 'Reports', noCount: true, icon: 'M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z' },
        { id: 'notes', cat: 'reports', label: 'Case Notes', icon: PENCIL_ICON },
        { id: 'rmsImport', cat: 'reports', label: 'RMS Import', icon: DOC_ICON, desc: 'Import PDF reports from agency Record Management Systems' },
        { id: 'traceImport', cat: 'reports', label: 'Trace Import', icon: 'M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12', desc: 'Import case packages from TRACE software' },
    ];

    const BY_ID = Object.create(null);
    MODULES.forEach((m, i) => { m.order = i; BY_ID[m.id] = m; });
    const CAT_BY_ID = Object.create(null);
    CATEGORIES.forEach((c) => { CAT_BY_ID[c.id] = c; });
    CAT_BY_ID[FALLBACK.id] = FALLBACK;

    // The two stored modules that the virtual Mobile Parser row stands for.
    const MP_IDS = ['cellebrite', 'datapilot'];

    // ── pure helpers ────────────────────────────────────────────────────────
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    function svg(d, cls) {
        return '<svg class="' + (cls || 'cn-ic') + '" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="' + esc(d) + '"/></svg>';
    }
    function humanize(id) {
        const s = String(id == null ? '' : id).replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/\s+/g, ' ').trim();
        return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Module';
    }
    /** Registry entry, or a synthesized one filed under Other. */
    function meta(id) {
        if (id === 'overview') return OVERVIEW;
        const m = BY_ID[id];
        if (m) return m;
        const label = humanize(id);
        return { id: String(id), label, short: label, cat: FALLBACK.id, icon: FALLBACK.icon, unknown: true };
    }
    function shortOf(m) { return (m && (m.short || m.label)) || ''; }
    function category(id) { return CAT_BY_ID[id] || FALLBACK; }
    function isBeta(m, gates) { return m.beta === 'wa' ? !!(gates && gates.waBeta) : !!m.beta; }
    function rank(id) { const m = BY_ID[id]; return m ? m.order : 1e6; }

    /** Stored module ids → the ids shown (deduped, registry order, MP collapse, E01 gate). */
    function activeIds(modules, gates) {
        const g = gates || {};
        const seen = new Set();
        const out = [];
        (Array.isArray(modules) ? modules : []).forEach((raw) => {
            let id = raw;
            if (typeof id !== 'string' || !id || id === 'overview') return;
            // Computer Parser is Beta; Settings can turn it off (tab hidden, data kept).
            if (id === 'computerParser' && g.e01 === false) return;
            if (g.mp && (MP_IDS.includes(id) || id === 'mobileParser')) id = 'mobileParser';
            if (seen.has(id)) return;
            seen.add(id);
            out.push(id);
        });
        return out.map((id, i) => [id, i]).sort((a, b) => (rank(a[0]) - rank(b[0])) || (a[1] - b[1])).map((p) => p[0]);
    }

    /** Ids written to the case when a row is added (Mobile Parser → cellebrite). */
    function addIds(id) { return id === 'mobileParser' ? ['cellebrite'] : [id]; }
    /** Ids taken off the case when a row is removed (Mobile Parser → both). */
    function removeIds(id) { return id === 'mobileParser' ? MP_IDS.concat('mobileParser') : [id]; }

    /** Top-bar controls: Overview, then each non-empty category (0 hidden / 1 plain / 2+ dropdown). */
    function barEntries(active) {
        const out = [{ type: 'overview', id: 'overview', label: OVERVIEW.label, icon: OVERVIEW.icon }];
        const ids = Array.isArray(active) ? active : [];
        CATEGORIES.concat([FALLBACK]).forEach((cat) => {
            const inCat = ids.filter((id) => meta(id).cat === cat.id);
            if (!inCat.length) return;
            if (inCat.length === 1) out.push({ type: 'single', cat, module: meta(inCat[0]) });
            else out.push({ type: 'dropdown', cat, modules: inCat.map(meta) });
        });
        return out;
    }

    function entryHas(e, tab) {
        if (e.type === 'overview') return tab === 'overview';
        if (e.type === 'single') return e.module.id === tab;
        return e.modules.some((m) => m.id === tab);
    }

    /** Breadcrumb segments for the current tab. */
    function crumbModel(tab, entries, caseNumber) {
        const cn = String(caseNumber == null ? '' : caseNumber).trim();
        const segs = [{ kind: 'case', label: cn ? 'Case ' + cn : 'Case' }];
        if (!tab || tab === 'overview') { segs.push({ kind: 'here', label: 'Overview' }); return segs; }
        const e = (entries || []).find((x) => x.type !== 'overview' && entryHas(x, tab));
        if (e && e.type === 'dropdown') segs.push({ kind: 'cat', id: e.cat.id, label: e.cat.label });
        segs.push({ kind: 'here', label: shortOf(meta(tab)) });
        return segs;
    }

    const BETA = '<span class="cn-beta" title="Beta: please report problems">Beta</span>';

    function barHtml(entries, tab, opts) {
        const o = opts || {};
        const g = o.gates || {};
        return (entries || []).map((e) => {
            const on = entryHas(e, tab);
            if (e.type === 'overview' || e.type === 'single') {
                const m = e.type === 'overview' ? OVERVIEW : e.module;
                return '<button type="button" class="tab-button cn-tab text-gray-400 hover:text-white' + (on ? ' active' : '') + '"'
                    + ' data-tab="' + esc(m.id) + '" data-cn-go="' + esc(m.id) + '"' + (on ? ' aria-current="page"' : '') + '>'
                    + svg(m.icon) + '<span>' + esc(e.type === 'overview' ? m.label : shortOf(m)) + '</span>'
                    + (e.type === 'single' && isBeta(m, g) ? BETA : '') + '</button>';
            }
            const open = o.open === e.cat.id;
            return '<button type="button" class="tab-button cn-tab cn-cat text-gray-400 hover:text-white' + (on ? ' active' : '') + (open ? ' is-open' : '') + '"'
                + ' data-cn-cat="' + esc(e.cat.id) + '" aria-haspopup="menu" aria-expanded="' + (open ? 'true' : 'false') + '"'
                + ' aria-controls="caseNavMenu-' + esc(e.cat.id) + '">'
                + svg(e.cat.icon) + '<span>' + esc(e.cat.label) + '</span>'
                + '<span class="cn-pill" aria-label="' + e.modules.length + ' modules">' + e.modules.length + '</span>'
                + svg(CHEVRON, 'cn-chev') + '</button>';
        }).join('');
    }

    function crumbHtml(segs) {
        const parts = [];
        (segs || []).forEach((s, i) => {
            if (i) parts.push('<li class="cn-sep" aria-hidden="true">›</li>');
            if (s.kind === 'case') parts.push('<li><button type="button" class="cn-crumb-link" data-cn-go="overview" title="Go to the case overview">' + esc(s.label) + '</button></li>');
            else if (s.kind === 'cat') parts.push('<li><button type="button" class="cn-crumb-link" data-cn-crumb-cat="' + esc(s.id) + '" aria-haspopup="menu" aria-controls="caseNavMenu-' + esc(s.id) + '">' + esc(s.label) + '</button></li>');
            else parts.push('<li><span class="cn-crumb-here" aria-current="location">' + esc(s.label) + '</span></li>');
        });
        return '<ol>' + parts.join('') + '</ol>';
    }

    /** Record count for a dropdown row, or null (module keeps none / helper failed). */
    function countOf(m, count) {
        if (m.noCount || typeof count !== 'function') return null;
        let n = null;
        try { n = count(m.id); } catch (_) { n = null; }
        return (typeof n === 'number' && isFinite(n) && n >= 0) ? Math.floor(n) : null;
    }

    function menuHtml(entry, tab, count, gates) {
        const cat = entry.cat;
        const mods = entry.modules || [];
        const row = (m) => {
            const cur = m.id === tab;
            const n = countOf(m, count);
            return '<button type="button" role="menuitem" class="cn-item cn-row' + (cur ? ' is-current' : '') + '"'
                + ' data-tab="' + esc(m.id) + '" data-cn-go="' + esc(m.id) + '"' + (cur ? ' aria-current="page"' : '') + '>'
                + svg(m.icon) + '<span class="cn-row-label">' + esc(m.label) + '</span>' + (isBeta(m, gates) ? BETA : '')
                + '<span class="cn-row-end">' + (cur ? '<span class="cn-current">Current</span>' : '')
                + (n === null ? '' : '<span class="cn-count' + (n === 0 ? ' is-zero' : '') + '" title="' + n + ' record' + (n === 1 ? '' : 's') + '">' + n + '</span>')
                + '</span></button>';
        };
        const main = mods.filter((m) => !m.sub);
        const subs = mods.filter((m) => m.sub);
        return '<div class="cn-menu-head" role="presentation"><span>' + esc(cat.label) + ' · ' + mods.length + ' active</span><span>Records</span></div>'
            + '<div class="cn-menu-rows">' + main.map(row).join('')
            + (subs.length ? '<div class="cn-sub" role="presentation">' + esc(cat.subLabel || 'More') + '</div>' + subs.map(row).join('') : '')
            + '</div>'
            + '<button type="button" role="menuitem" class="cn-menu-add" data-cn-add-cat="' + esc(cat.id) + '">'
            + (cat.id === FALLBACK.id ? '+ Add Module' : '+ Add ' + esc(cat.label) + ' Module') + '</button>';
    }

    // ── modal model ─────────────────────────────────────────────────────────
    function searchText(m, cat) {
        return [m.label, m.short, m.desc, cat && cat.label, m.sub && cat ? cat.subLabel : ''].filter(Boolean).join(' ').toLowerCase();
    }
    function matches(m, cat, q) {
        const s = String(q == null ? '' : q).trim().toLowerCase();
        return !s || searchText(m, cat).includes(s);
    }
    function statusText(n, total) {
        if (n <= 0) return '0 of ' + total + ' · hidden on bar';
        if (n === 1) return '1 of ' + total + ' · plain tab';
        return n + ' of ' + total + ' active';
    }

    /** Cards for the Add Module modal: every offered module per category + whether it is on the case. */
    function modalModel(modules, gates) {
        const g = gates || {};
        const have = new Set((Array.isArray(modules) ? modules : []).filter((x) => typeof x === 'string'));
        const act = activeIds(modules, g);
        const on = (id) => (id === 'mobileParser' ? (have.has('mobileParser') || MP_IDS.some((x) => have.has(x))) : have.has(id));
        const offered = (m) => {
            if (m.mp === true && !g.mp) return false;
            if (m.mp === false && g.mp) return false;
            if (m.gate && !g[m.gate] && !on(m.id)) return false;
            return true;
        };
        const cards = CATEGORIES.map((cat) => ({
            cat,
            rows: MODULES.filter((m) => m.cat === cat.id && offered(m)).map((m) => ({ m, on: on(m.id) })),
            active: act.filter((id) => meta(id).cat === cat.id).length,
        }));
        const unknown = act.filter((id) => !BY_ID[id]);
        if (unknown.length) cards.push({ cat: FALLBACK, rows: unknown.map((id) => ({ m: meta(id), on: true })), active: unknown.length });
        const total = cards.reduce((n, c) => n + c.rows.length, 0);
        return { cards, total, active: act.length };
    }
    function subText(model) {
        return model.active + ' of ' + model.total + ' modules active on this case · select + Add to enable a module in its category';
    }

    function mrowHtml(r, cat, gates, compact) {
        const m = r.m;
        const name = shortOf(m);
        const tail = r.on
            ? '<span class="cn-added" aria-label="Added">✓<span class="cn-added-w"> Added</span></span>'
              + '<button type="button" class="cn-rm" data-cn-rm="' + esc(m.id) + '" title="Remove ' + esc(name) + ' from this case" aria-label="Remove ' + esc(name) + ' from this case">×</button>'
            : '<button type="button" class="cn-add" data-cn-add="' + esc(m.id) + '" aria-label="Add ' + esc(name) + '">+ Add</button>';
        return '<div class="cn-mrow' + (r.on ? ' is-on' : '') + '" data-cn-row="' + esc(m.id) + '" data-q="' + esc(searchText(m, cat)) + '"'
            + (compact && m.desc ? ' title="' + esc(m.desc) + '"' : '') + '>'
            + svg(m.icon, 'cn-ic cn-mrow-ic')
            + '<div class="cn-mrow-text"><div class="cn-mrow-label">' + esc(m.label) + (isBeta(m, gates) ? BETA : '') + '</div>'
            + (!compact && m.desc ? '<div class="cn-mrow-desc" title="' + esc(m.desc) + '">' + esc(m.desc) + '</div>' : '')
            + '</div>' + tail + '</div>';
    }

    function cardsHtml(model, gates) {
        return model.cards.map((c) => {
            const main = c.rows.filter((r) => !r.m.sub);
            const subs = c.rows.filter((r) => r.m.sub);
            return '<section class="cn-card" data-cn-card="' + esc(c.cat.id) + '" aria-label="' + esc(c.cat.label) + '">'
                + '<header class="cn-card-head">' + svg(c.cat.icon) + '<span class="cn-card-title">' + esc(c.cat.label) + '</span>'
                + '<span class="cn-card-status">' + esc(statusText(c.active, c.rows.length)) + '</span></header>'
                + '<div class="cn-mrows">' + main.map((r) => mrowHtml(r, c.cat, gates, false)).join('') + '</div>'
                + (subs.length
                    ? '<div class="cn-subwrap" data-cn-subwrap><div class="cn-sub">' + esc(c.cat.subLabel || 'More') + '</div>'
                      + '<div class="cn-subgrid">' + subs.map((r) => mrowHtml(r, c.cat, gates, true)).join('') + '</div></div>'
                    : '')
                + '</section>';
        }).join('');
    }

    function modalShellHtml(caseNumber) {
        const cn = String(caseNumber == null ? '' : caseNumber).trim();
        return '<div class="cn-modal-panel glass-card">'
            + '<div class="cn-modal-head">'
            + '<div class="cn-modal-titles"><h3 class="cn-modal-title" id="cnModalTitle">Add Module to Case' + (cn ? ' ' + esc(cn) : '') + '</h3>'
            + '<p class="cn-modal-sub" data-cn-sub></p></div>'
            + '<div class="cn-filter"><input type="text" placeholder="Filter modules…" aria-label="Filter modules" autocomplete="off" spellcheck="false" data-cn-filter>'
            + '<button type="button" class="cn-filter-x" data-cn-clear aria-label="Clear filter" title="Clear filter" hidden>×</button></div>'
            + '<button type="button" class="cn-x" data-cn-close aria-label="Close" title="Close">×</button>'
            + '</div>'
            + '<div class="cn-modal-body" data-cn-body>'
            + '<div class="cn-grid grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4" data-cn-grid></div>'
            + '<div class="cn-empty" data-cn-empty hidden><div data-cn-empty-text></div>'
            + '<button type="button" class="cn-empty-clear" data-cn-clear>Clear filter</button></div>'
            + '</div>'
            + '<div class="cn-modal-foot"><span class="cn-note">Imports stay filed by data type (Oversight under People · RMS &amp; Trace under Reports &amp; Notes)</span>'
            + '<button type="button" class="cn-done" data-cn-close>Done</button></div>'
            + '</div>';
    }

    // ── DOM controller ──────────────────────────────────────────────────────
    const S = { ctx: null, bound: false, open: null, menu: null, modal: null, back: null, q: '', focusT: 0, busy: false };

    function D() { return root.document; }
    function gatesNow() {
        try { return (S.ctx && typeof S.ctx.gates === 'function' && S.ctx.gates()) || {}; } catch (_) { return {}; }
    }
    function snapshot() {
        const g = gatesNow();
        let mods = [];
        try { mods = (S.ctx && S.ctx.modules()) || []; } catch (_) { mods = []; }
        let tab = 'overview';
        try { tab = (S.ctx && S.ctx.tab()) || 'overview'; } catch (_) { /* keep */ }
        let cn = '';
        try { cn = (S.ctx && S.ctx.caseNumber()) || ''; } catch (_) { /* keep */ }
        return { g, mods, tab, cn, entries: barEntries(activeIds(mods, g)) };
    }
    function barEl() { return D() && D().getElementById('caseTabs'); }
    function findBy(scope, attr, val) {
        if (!scope) return null;
        const all = scope.querySelectorAll('[' + attr + ']');
        for (let i = 0; i < all.length; i++) if (all[i].getAttribute(attr) === val) return all[i];
        return null;
    }

    function mount(ctx) {
        S.ctx = ctx || null;
        const d = D();
        if (S.bound || !d) return;
        S.bound = true;
        d.addEventListener('click', onClick);
        d.addEventListener('keydown', onKey, true);
        d.addEventListener('input', onInput);
        root.addEventListener('resize', place);
        root.addEventListener('scroll', onScroll, true);
    }

    /** Repaint the bar + breadcrumb (and the open menu) from the live case. */
    function paint() {
        const d = D();
        if (!S.ctx || !d) return;
        const st = snapshot();
        const bar = barEl();
        const crumb = d.getElementById('caseCrumb');
        // Keep keyboard focus on the same control across the repaint.
        let refocus = null;
        const ae = d.activeElement;
        if (bar && ae && bar.contains(ae)) {
            refocus = ae.hasAttribute('data-cn-cat') ? ['data-cn-cat', ae.getAttribute('data-cn-cat')]
                : ae.hasAttribute('data-cn-go') ? ['data-cn-go', ae.getAttribute('data-cn-go')] : null;
        }
        const openEntry = S.open ? st.entries.find((e) => e.type === 'dropdown' && e.cat.id === S.open) : null;
        if (S.open && !openEntry) closeMenu();
        if (bar) bar.innerHTML = barHtml(st.entries, st.tab, { open: S.open, gates: st.g });
        if (crumb) crumb.innerHTML = crumbHtml(crumbModel(st.tab, st.entries, st.cn));
        if (refocus && bar) { const el = findBy(bar, refocus[0], refocus[1]); if (el) el.focus(); }
        if (S.open && openEntry) { renderMenu(openEntry, st); place(); }
    }

    function renderMenu(entry, st) {
        if (!S.menu) return;
        S.menu.id = 'caseNavMenu-' + entry.cat.id;
        S.menu.setAttribute('aria-label', entry.cat.label);
        S.menu.innerHTML = menuHtml(entry, st.tab, (id) => S.ctx.count(id), st.g);
    }

    function syncExpanded() {
        const bar = barEl();
        if (!bar) return;
        bar.querySelectorAll('[data-cn-cat]').forEach((b) => {
            const open = b.getAttribute('data-cn-cat') === S.open;
            b.setAttribute('aria-expanded', open ? 'true' : 'false');
            b.classList.toggle('is-open', open);
        });
    }

    function openMenu(catId) {
        const d = D();
        if (!S.ctx || !d) return;
        const st = snapshot();
        const entry = st.entries.find((e) => e.type === 'dropdown' && e.cat.id === catId);
        if (!entry) { closeMenu(); return; }
        S.open = catId;
        if (!S.menu) {
            S.menu = d.createElement('div');
            S.menu.className = 'cn-menu';
            S.menu.setAttribute('role', 'menu');
            d.body.appendChild(S.menu);
        }
        renderMenu(entry, st);   // counts are read fresh on every open
        syncExpanded();
        place();
    }

    function closeMenu(focusBack) {
        const was = S.open;
        S.open = null;
        if (S.menu) { S.menu.remove(); S.menu = null; }
        syncExpanded();
        if (focusBack && was) { const b = findBy(barEl(), 'data-cn-cat', was); if (b) b.focus(); }
    }

    /** Fixed under its category button; flips to the button's right edge near the window edge. */
    function place() {
        if (!S.open || !S.menu) return;
        const btn = findBy(barEl(), 'data-cn-cat', S.open);
        if (!btn) { closeMenu(); return; }
        const r = btn.getBoundingClientRect();
        const vw = root.innerWidth || 1024;
        const vh = root.innerHeight || 768;
        const top = Math.round(r.bottom + 4);
        S.menu.style.top = top + 'px';
        S.menu.style.maxHeight = Math.max(160, vh - top - 16) + 'px';
        const w = S.menu.offsetWidth || 280;
        let left = r.left;
        if (left + w > vw - 16) left = r.right - w;
        S.menu.style.left = Math.max(8, Math.round(left)) + 'px';
    }
    function onScroll(e) {
        if (S.menu && e && e.target && e.target.nodeType === 1 && S.menu.contains(e.target)) return;
        place();
    }

    function onClick(e) {
        const t = e.target;
        if (!t || !t.closest) return;
        if (S.modal && t === S.modal) { closeAddModal(); return; }   // backdrop
        const inMenu = !!(S.menu && S.menu.contains(t));
        const el = t.closest('[data-cn-go],[data-cn-cat],[data-cn-crumb-cat],[data-cn-add-cat],[data-cn-add],[data-cn-rm],[data-cn-close],[data-cn-clear]');
        if (!el) { if (S.open && !inMenu) closeMenu(); return; }
        const a = (n) => el.getAttribute(n);
        if (el.hasAttribute('data-cn-cat')) { if (S.open === a('data-cn-cat')) closeMenu(); else openMenu(a('data-cn-cat')); return; }
        if (el.hasAttribute('data-cn-crumb-cat')) { openMenu(a('data-cn-crumb-cat')); return; }
        if (el.hasAttribute('data-cn-go')) { closeMenu(); if (S.ctx) S.ctx.go(a('data-cn-go')); return; }
        if (el.hasAttribute('data-cn-add-cat')) {
            const c = a('data-cn-add-cat');
            closeMenu();
            openAddModal({ focusCategory: c === FALLBACK.id ? null : c });
            return;
        }
        if (el.hasAttribute('data-cn-add')) { doAdd(a('data-cn-add')); return; }
        if (el.hasAttribute('data-cn-rm')) { doRemove(a('data-cn-rm')); return; }
        if (el.hasAttribute('data-cn-close')) { closeAddModal(); return; }
        if (el.hasAttribute('data-cn-clear')) { setFilter(''); return; }
    }

    function onKey(e) {
        if (e.key !== 'Escape') return;
        const d = D();
        if (d.querySelector('.viper-confirm-backdrop')) return;   // the confirm owns Escape
        if (S.modal) { e.preventDefault(); e.stopPropagation(); closeAddModal(); return; }
        if (S.open) { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
    }

    function onInput(e) {
        const t = e.target;
        if (!S.modal || !t || !t.hasAttribute || !t.hasAttribute('data-cn-filter')) return;
        applyFilter(t.value);
    }

    function applyFilter(q) {
        const m = S.modal;
        if (!m) return;
        S.q = String(q == null ? '' : q);
        const s = S.q.trim().toLowerCase();
        let any = false;
        m.querySelectorAll('[data-cn-card]').forEach((card) => {
            let vis = 0;
            card.querySelectorAll('[data-cn-row]').forEach((row) => {
                const ok = !s || (row.getAttribute('data-q') || '').includes(s);
                row.hidden = !ok;
                if (ok) vis++;
            });
            card.querySelectorAll('[data-cn-subwrap]').forEach((w) => {
                w.hidden = !Array.prototype.some.call(w.querySelectorAll('[data-cn-row]'), (r) => !r.hidden);
            });
            card.hidden = !vis;
            if (vis) any = true;
        });
        const empty = m.querySelector('[data-cn-empty]');
        if (empty) {
            empty.hidden = any;
            const tx = empty.querySelector('[data-cn-empty-text]');
            if (tx) tx.textContent = 'No modules match "' + S.q.trim() + '"';
        }
        const x = m.querySelector('.cn-filter-x');
        if (x) x.hidden = !S.q;
    }

    function setFilter(v) {
        if (!S.modal) return;
        const input = S.modal.querySelector('[data-cn-filter]');
        if (input) input.value = v;
        applyFilter(v);
        if (input) input.focus({ preventScroll: true });
    }

    function refreshModal() {
        if (!S.modal) return;
        const st = snapshot();
        const model = modalModel(st.mods, st.g);
        const body = S.modal.querySelector('[data-cn-body]');
        const top = body ? body.scrollTop : 0;
        const grid = S.modal.querySelector('[data-cn-grid]');
        if (grid) grid.innerHTML = cardsHtml(model, st.g);
        const sub = S.modal.querySelector('[data-cn-sub]');
        if (sub) sub.textContent = subText(model);
        applyFilter(S.q);
        if (body) body.scrollTop = top;
    }

    function focusCard(catId) {
        if (!S.modal || !catId) return;
        const card = findBy(S.modal, 'data-cn-card', catId);
        if (!card) return;
        try { card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_) { /* old engines */ }
        S.modal.querySelectorAll('.cn-focus').forEach((c) => c.classList.remove('cn-focus'));
        card.classList.add('cn-focus');
        clearTimeout(S.focusT);
        S.focusT = setTimeout(() => card.classList.remove('cn-focus'), 1500);
    }

    function openAddModal(opts) {
        const d = D();
        if (!S.ctx || !d) return;
        const o = opts || {};
        closeMenu();
        if (!S.modal) {
            S.back = d.activeElement;
            S.q = '';
            S.modal = d.createElement('div');
            S.modal.id = 'addModuleModal';
            S.modal.className = 'cn-modal';
            S.modal.setAttribute('role', 'dialog');
            S.modal.setAttribute('aria-modal', 'true');
            S.modal.setAttribute('aria-labelledby', 'cnModalTitle');
            S.modal.innerHTML = modalShellHtml(snapshot().cn);
            d.body.appendChild(S.modal);
        }
        if (o.focusCategory) { const input = S.modal.querySelector('[data-cn-filter]'); if (input) input.value = ''; S.q = ''; }
        refreshModal();
        const input = S.modal.querySelector('[data-cn-filter]');
        if (input) input.focus({ preventScroll: true });
        if (o.focusCategory) focusCard(o.focusCategory);
    }

    function closeAddModal() {
        if (!S.modal) return;
        clearTimeout(S.focusT);
        S.modal.remove();
        S.modal = null;
        S.q = '';
        const b = S.back;
        S.back = null;
        if (b && b.isConnected && typeof b.focus === 'function') { try { b.focus({ preventScroll: true }); } catch (_) { /* gone */ } }
    }

    function doAdd(id) {
        if (!S.ctx || S.busy) return;
        S.busy = true;
        try { S.ctx.add(id); } catch (err) { try { console.error('[case-nav] add failed', err); } catch (_) { /* no console */ } }
        S.busy = false;
        paint();
        refreshModal();
    }

    function doRemove(id) {
        if (!S.ctx || S.busy) return;
        S.busy = true;
        const done = () => { S.busy = false; paint(); refreshModal(); };
        let p;
        try { p = S.ctx.remove(id); } catch (err) { done(); return; }
        Promise.resolve(p).then(done, done);
    }

    /** Is this module (stored id or Mobile Parser) on the case bar right now? Menus need not be open. */
    function hasTab(id) {
        if (!id || !S.ctx) return false;
        if (id === 'overview') return true;
        const st = snapshot();
        const ids = activeIds(st.mods, st.g);
        const want = (st.g.mp && (MP_IDS.includes(id) || id === 'mobileParser')) ? 'mobileParser' : id;
        return ids.includes(want);
    }

    const api = {
        CATEGORIES, FALLBACK, MODULES, OVERVIEW,
        meta, shortOf, category, humanize, isBeta, activeIds, addIds, removeIds,
        barEntries, crumbModel, barHtml, crumbHtml, menuHtml,
        searchText, matches, statusText, modalModel, subText, cardsHtml, modalShellHtml,
        mount, paint, openMenu, closeMenu, openAddModal, closeAddModal, refreshModal, hasTab,
        _state: S,
    };
    root.CaseNav = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
