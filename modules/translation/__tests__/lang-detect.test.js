/**
 * Language detection — spec T2 examples plus the other scripts. Example data only.
 * Run: node modules\translation\__tests__\lang-detect.test.js
 */
'use strict';
const D = require('../lang-detect.js');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : '')); }
}
const det = (t) => D.detect(t);
const is = (label, text, lang, conf, reason) => {
    const d = det(text);
    ok(label, d.lang === lang && (!conf || d.conf === conf) && (!reason || d.reason === reason), d);
};

// ── spec T2 examples ──
is('emoji-only → uncertain/emoji_only', '😂😂👍', 'und', 'uncertain', 'emoji_only');
is('emoji + digits + URL only → emoji_only', '👍 12345 https://example.com/x', 'und', 'uncertain', 'emoji_only');
is('empty → no_text', '', 'und', 'uncertain', 'no_text');
is('punctuation only → no_text', '...?!', 'und', 'uncertain', 'no_text');
is("'好' alone → too_short", '好', 'und', 'uncertain', 'too_short');
is("'hao de' → possible_pinyin", 'hao de', 'und', 'uncertain', 'possible_pinyin');
is("'ni hao ma' → possible_pinyin", 'ni hao ma', 'und', 'uncertain', 'possible_pinyin');
is('pinyin with tone marks → possible_pinyin', 'nǐ hǎo', 'und', 'uncertain', 'possible_pinyin');
is('Simplified-only chars → zh-Hans high', '我们明天见', 'zh-Hans', 'high', 'ok');
is('Traditional-only chars → zh-Hant high', '我們明天見', 'zh-Hant', 'high', 'ok');
is('Kana present → ja', '明日は大丈夫ですか', 'ja', 'high');
{
    const d = det('明天 meeting 在 office 见面');
    ok('mixed Chinese and English → mixed, primary zh', d.mixed === true && d.reason === 'mixed' && d.lang === 'zh-Hans', d);
}
// Shared characters only → thread majority (medium)
{
    const items = [
        { id: 'a', thread: 't1', text: '我们明天见' },          // Simplified
        { id: 'b', thread: 't1', text: '我在家' },              // shared only
        { id: 'c', thread: 't2', text: '我們明天見' },          // Traditional
        { id: 'd', thread: 't2', text: '我在家' },              // shared only
        { id: 'e', thread: 't3', text: '我在家' },              // shared only, thread has no majority
    ];
    const m = D.detectAll(items);
    ok('shared-only in Simplified thread → zh-Hans medium (thread_majority)', m.get('b').lang === 'zh-Hans' && m.get('b').conf === 'medium' && m.get('b').reason === 'thread_majority', m.get('b'));
    ok('shared-only in Traditional thread → zh-Hant medium', m.get('d').lang === 'zh-Hant' && m.get('d').conf === 'medium', m.get('d'));
    ok('extraction tie and no thread majority → variant_undetermined, uncertain', m.get('e').lang === 'zh' && m.get('e').conf === 'uncertain' && m.get('e').reason === 'variant_undetermined', m.get('e'));
    ok('detector version stored', m.get('a').v === D.VERSION);
    const m2 = D.detectAll([{ id: 'x', thread: 'A', text: '我们明天见' }, { id: 'y', thread: 'B', text: '我在家' }]);
    ok('no thread majority → extraction majority (medium)', m2.get('y').lang === 'zh-Hans' && m2.get('y').reason === 'extraction_majority' && m2.get('y').conf === 'medium', m2.get('y'));
}

// ── other scripts ──
is('Hangul → ko', '내일 만나요', 'ko', 'high');
is('Arabic → ar', 'مرحبا كيف حالك اليوم', 'ar');
is('Persian letters → fa', 'سلام چطوری امروز', 'fa');
is('Urdu letters → ur', 'آپ کیسے ہیں میں ٹھیک ہوں', 'ur');
is('Cyrillic with ы → ru', 'Мы встретимся завтра', 'ru', 'high');
is('Cyrillic with ї/і → uk', 'Привіт, як справи? Їдемо завтра', 'uk', 'high');
is('Devanagari → hi', 'कल मिलते हैं', 'hi', 'high');
is('Thai → th', 'พรุ่งนี้เจอกัน', 'th', 'high');
is('Hebrew is named (no pack)', 'נתראה מחר', 'he', 'high');
is('Gurmukhi is named (no pack)', 'ਕੱਲ੍ਹ ਮਿਲਦੇ ਹਾਂ', 'pa', 'high');

// ── Latin ──
is('English', 'i am at home now, call me when you get here', 'en', 'high');
is('Spanish', '¿Dónde estás? Te llamo mañana porque no tengo tiempo hoy', 'es');
is('Portuguese', 'Não posso agora, você está em casa? Obrigado', 'pt');
is('French', "Je ne suis pas à la maison, c'est pour demain", 'fr');
is('German', 'Ich bin heute nicht da, aber morgen schon', 'de');
is('Italian', 'Ciao, non sono a casa oggi, ci vediamo domani', 'it');
is('Polish', 'Nie wiem, jestem już w domu, cześć', 'pl');
is('Turkish', 'Bugün gelemem ama yarın çok iyi olur, tamam mı', 'tr');
is('Tagalog', 'Hindi ako makakapunta bukas, salamat po', 'tl');
is('Vietnamese by its letters', 'Anh đang ở đâu? Em chờ anh nhé', 'vi');
is('single Latin word → too_short', 'hola', 'und', 'uncertain', 'too_short');
is('long Latin with no common words → not_determined', 'Xylophone quartz zebra jackdaw vortex', 'und', 'uncertain', 'not_determined');
is('URL + mention ignored for the decision', '@someone https://example.com 好', 'und', 'uncertain', 'too_short');

// ── summary ──
{
    const items = [
        { id: '1', thread: 'A', text: '我们明天见' },
        { id: '2', thread: 'A', text: 'see you tomorrow at home' },
        { id: '3', thread: 'A', text: '😂' },
        { id: '4', thread: 'B', text: '好' },
        { id: '5', thread: 'B', text: 'hao de' },
        { id: '6', thread: 'C', text: '我们在这里等你' },
    ];
    const dets = D.detectAll(items);
    const s = D.summarize(items, dets);
    const zh = s.languages.find(l => l.lang === 'zh-Hans');
    ok('summary: zh-Hans 2 messages in 2 threads', zh && zh.messages === 2 && zh.threads === 2 && zh.high === 2, s.languages);
    ok('summary: suggested is not English', s.suggested && s.suggested.lang === 'zh-Hans');
    ok('summary: uncertain counted by reason', s.uncertain.emoji_only === 1 && s.uncertain.too_short === 1 && s.uncertain.possible_pinyin === 1 && s.uncertainTotal === 3, s.uncertain);
    ok('summary: mixed threads = 1 (A has zh + en)', s.mixedThreads === 1, s.mixedThreads);
    ok('summary total = 6', s.total === 6);
    const tl = D.threadLanguages(items, dets);
    ok('threadLanguages A', tl.get('A')['zh-Hans'] === 1 && tl.get('A').en === 1);
}

// ── tables ──
{
    const bad = D._sets.PAIRS.filter(p => Array.from(p).length !== 2);
    ok('every S/T pair is two characters', bad.length === 0, bad);
    const both = Array.from(D._sets.S_ONLY).filter(c => D._sets.T_ONLY.has(c));
    ok('no character is in both the Simplified and Traditional sets', both.length === 0, both);
    ok('detect never changes the input string', (() => { const s = '我们 https://x.y 12'; const c = s; det(s); return s === c; })());
    ok('names cover every pack language', ['zh-Hans', 'zh-Hant', 'es', 'ar', 'vi', 'ru', 'ko', 'ja', 'pt', 'fr', 'fa', 'hi', 'ur', 'tl', 'uk', 'tr', 'th', 'de', 'it', 'pl'].every(l => D.NAMES[l]));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
