/**
 * NCMEC CVIP submission - the PDF (modules/cvip/cvip-pdf.js): layout against the
 * official May 2024 form, wording, pagination, ticked boxes, no names, and the
 * 'cvip-pdf' IPC. Synthetic people and cases only.
 *
 * Positions below are the official form's line starts and baselines (points
 * from the top-left), measured once from a render of the original form.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const M = require(path.join(__dirname, '..', 'cvip-model.js'));
const P = require(path.join(__dirname, '..', 'cvip-pdf.js'));

let passed = 0, failed = 0;
function ok(label, cond) {
    if (cond) { passed++; console.log('  PASS  ' + label); }
    else { failed++; console.log('  FAIL  ' + label); }
}
function section(name) { console.log('\n[' + name + ']'); }
const NOW = new Date('2026-12-18T15:00:00.000Z');
const OLD_TERM = Buffer.from('Y2hpbGQgcG9ybm9ncmFwaHk=', 'base64').toString();   // the retired wording, never written out
const TOL = 3;

/* page | x | baseline | line starts with  (official form, May 2024) */
const ANCHORS = `
1|36|45.0|U.S. Postal Inspector Liaison
1|36|56.3|USPIS/NCMEC
1|36|68.3|Post Office Box 320401
1|36|79.6|Alexandria, VA  22320-4401
1|36|102.8|RE:
1|72.1|102.8|N
1|36|125.4|Enclosed please find material related to a newly identified child victim
1|36|137.4|clearinghouse of identified victim information.
1|36|148.7|lawfully obtained through proper investigation
1|36|159.9|files will be reviewed to determine any known distribution
1|36|171.9|and visual review by NCMEC analysts.
1|36|183.2|supplemental reports and details will be provided back
1|36|194.4|resulting from the review of this material
1|36|206.5|referral services, and restitution support
1|36|229.0|This template form should be included as a hard-copy enclosure with the submission
1|36|241.0|include this document electronically as a pdf file on the submitted media.
1|36|263.5|Submission Information:
1|36|275.5|Submission Information:
1|36|286.8|# of images submitted:
1|36|298.0|# of videos submitted:
1|36|310.0|Type and Number of Media:
1|72|321.3|If you are submitting a hard drive, please do so in an antistatic bag
1|36|332.6|Operation, if applicable:
1|36|344.6|Date Media Seized by Law Enforcement:
1|36|367.1|Does this submission contain Possible GAI (Generative Artificial Intelligence) Files?
1|471.6|367.1|Yes
1|518.9|367.1|No
1|36|379.1|If yes, # of GAI files submitted:
1|36|390.4|When possible, please include this content in a separate folder
1|36|413.6|Point of Contact Information:
1|36|424.9|Contact Information for this series*
1|36|436.2|Primary Point of Contact**
1|36|448.2|Name:
1|36|459.4|Agency:
1|36|470.7|Mailing Address:
1|36|482.7|Phone Number:
1|36|494.0|Email Address:
1|36|505.2|Preferred method of contact?
1|185.5|505.2|Phone
1|266.6|505.2|Email
1|36|517.3|*Please add as many Points of Contacts as necessary
1|36|528.5|**If you are submitting this case on behalf of the investigating case agent
1|36|539.8|the case agent.
1|36|563.0|Would you like to be added to the CVIP listserv?
1|271.1|563.0|Yes
1|308.6|563.0|No
1|341.7|563.0|Already subscribed
1|36|574.3|The listserv sends out only a handful of emails per year
1|36|597.6|Additional Point of Contact
1|36|608.8|Name:
1|36|655.4|Email Address:
1|36|666.6|Preferred method of contact?
1|36|677.9|Additional POC will serve as:
1|185.5|677.9|Secondary
1|266.6|677.9|Alternate
1|36|701.2|Would you like to be added to the CVIP listserv?
1|341.7|701.2|Already subscribed
1|36|744.7|Page 1 of 3
1|426.5|744.7|version May 2024
2|36|45.0|Case Information:
2|36|56.3|Case Number:
2|36|68.3|Jurisdiction of production of files:
2|36|79.6|Zip code of jurisdiction of production:
2|36|90.8|Date identified by LEA:
2|36|102.8|Number of child victims:
2|36|114.1|Date range of when media was produced:
2|36|125.4|Approximate number of media files in series:
2|36|137.4|Media type:
2|50.3|148.7|Camera Phone
2|194.5|148.7|Digital Photos
2|50.3|159.9|Digital Videos
2|194.5|159.9|Magazine
2|50.3|171.9|Videotape
2|194.5|171.9|Web cam
2|50.3|183.2|Polaroid
2|36|194.4|Known related CyberTipline/Technical Assistance reports:
2|36|217.7|Reported Person Information (if applicable):
2|72|229.0|Please leave this section blank for cases of
2|72.1|241.0|images/videos on his/her own volition.
2|72|252.3|Please complete this section for cases of
2|72.1|263.5|believed to have created or enticed the child
2|36|275.5|Please do not provide any names for juvenile Reported Persons
2|66.8|286.0|Name & Gender
2|42.8|295.0|(Add more rows as necessary)
2|166.7|290.5|DOB
2|208.8|295.0|Ethnicity
2|261.3|286.0|Email/Screenname/Social Networking
2|283.1|295.0|Sites/IP Addresses/Other
2|412.3|290.5|Relationship of Offender to Victim(s)*
2|36|342.3|*
2|36|353.6|corresponds to each listed reported person.
2|36|376.9|Child Victim Information (For Internal Records)
2|36|388.1|Please do not provide victim's full name as CVIP does not maintain this information
2|65.3|398.6|Child
2|45.0|407.6|(Add more rows
2|48.8|417.4|as necessary)
2|136.7|407.6|DOB
2|193.7|407.6|Gender
2|250.1|407.6|Ethnicity
2|306.4|398.6|Age Range of
2|299.6|407.6|child when media
2|304.9|417.4|was produced
2|381.5|398.6|Corresponding
2|377.0|407.6|files/folder names
2|462.6|398.6|Current zip
2|473.8|407.6|code
2|36|464.0|Permission for certain case information (such as hash values and files) to be submitted to Interpol:
2|50.3|475.2|Yes
2|194.5|475.2|No
2|36|498.5|Brief Case Summary
2|36|509.7|Provide any additional, relevant case information below
2|36|533.0|Services for Survivors
2|36|544.3|Permission to be contacted by NCMEC regarding further resources for the victim's family:
2|50.3|556.3|Yes
2|194.5|556.3|No
2|36|567.5|NCMEC's Family Advocacy Division is comprised of dedicated child and family advocates
2|36|578.8|intervention, emotional support, referrals to local mental health professionals
2|36|590.8|HOPE. NCMEC can also assist families in reducing content online
2|36|602.1|restitution.
2|36|625.3|Victim Specialist Information:
2|36|636.6|Name:
2|36|647.9|Agency:
2|36|659.9|Phone Number:
2|36|671.2|Email Address:
2|36|694.4|Child Advocacy Center Information:
2|36|705.7|Name:
2|36|716.9|Phone Number:
2|36|729.0|Email Address:
2|36|744.7|Page 2 of 3
3|36|56.3|Additional Information:
3|36|68.3|The below information is requested for statistics purposes
3|36|79.6|awareness, education on, and prevention of child sexual exploitation:
3|36|102.8|Check all that apply to the reported person:
3|50.3|114.1|Human Trafficker
3|158.4|114.1|Registered Sex Offender
3|36|137.4|Distribution
3|36|148.7|At this time and based on available information, is there confirmed or believed distribution of these files?
3|50.3|159.9|Yes
3|86.3|159.9|No
3|36|183.2|Indicate applications used by the suspect to acquire/distribute files:
3|50.3|194.4|Website
3|194.5|194.4|Email
3|338.7|194.4|Instant Message
3|50.3|206.5|Cell Phone
3|194.5|206.5|Social Network Site (SNS)
3|338.7|206.5|Online Gaming
3|50.3|217.7|Chat Room
3|194.5|217.7|Peer to Peer
3|338.7|217.7|Newsgroup
3|50.3|229.0|File Transfer Protocol (FTP)
3|194.5|229.0|Webcam
3|338.7|229.0|Internet Relay Chat (IRC)
3|50.3|241.0|TOR
3|338.7|241.0|Livestream
3|50.3|252.3|Other:
3|36|275.5|Are you aware of files of the victim currently posted on public websites?
3|377.7|275.5|Yes
3|415.3|275.5|No
3|36|286.8|If so yes, please list URLs:
3|36|310.0|Current Pending Charges (select all that apply)
3|50.3|321.3|Possession
3|128.4|321.3|Distribution
3|202.8|321.3|Production
3|274.8|321.3|Contact Offense
3|374.7|321.3|Extortion
3|441.5|321.3|Receipt
3|36|344.6|Devices Used in Production, Distribution and/or Possession of CSAM:
3|36|355.9|Enter make and model of device type (ex. Apple iPhone, Samsung Galaxy, etc.)
3|81.8|372.4|Device Make
3|47.3|381.4|(Add more rows as necessary)
3|220.0|376.9|Device Model
3|36|436.9|How was the Case Initiated?
3|50.3|448.9|CyberTipline Report:
3|50.3|460.2|Online CSAM Trading Investigation
3|50.3|471.5|Undercover CSAM Investigation
3|50.3|483.5|Other Criminal Investigation (e.g. fraud)
3|50.3|494.7|Third Party Reporting of CSAM Offense (distribution or collection)
3|50.3|506.0|Third Party Reporting of Hands-On Sexual Abuse (including production)
3|50.3|518.0|Child Disclosure of Hands-On Sexual Abuse (including production)
3|36|540.5|Does this case have any nexus to the United States Mail system:
3|50.3|552.5|Yes
3|122.4|552.5|No
3|36|744.7|Page 3 of 3
3|426.5|744.7|version May 2024
`.trim().split('\n').map((l) => { const p = l.split('|'); return { pg: +p[0], x: +p[1], y: +p[2], t: p.slice(3).join('|') }; });

/* Bars (orange FFC000): page | a "top" inside the bar */
const BARS = [[1, 259], [1, 409], [2, 40], [2, 213], [2, 528], [3, 52]];

let mupdf;
async function readPdf(bytes) {
    const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
    const pages = [];
    for (let i = 0; i < doc.countPages(); i++) {
        const page = doc.loadPage(i);
        const lines = [];
        let cur = null;
        const flush = () => { if (cur && cur.t.trim()) { cur.t = cur.t.trim(); lines.push(cur); } cur = null; };
        page.toStructuredText('preserve-whitespace').walk({
            beginLine() { flush(); },
            onChar(c, origin) {
                if (!cur) cur = { x: origin[0], y: origin[1], t: '' };
                if (!cur.t.trim() && c.trim()) { cur.x = origin[0]; cur.y = origin[1]; }
                cur.t += c;
            },
            endLine() { flush(); }
        });
        pages.push({ page, lines, text: lines.map((l) => l.t).join('\n') });
    }
    const meta = ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer'].map((k) => doc.getMetaData('info:' + k) || '').join('\n');
    return { doc, pages, text: pages.map((p) => p.text).join('\n'), meta };
}
const _pix = new Map();
function pixel(pg, x, top) {
    let pix = _pix.get(pg);
    if (!pix) { pix = pg.page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true); _pix.set(pg, pix); }
    const px = pix.getPixels(), stride = pix.getStride(), n = pix.getNumberOfComponents();
    const i = Math.round(top) * stride + Math.round(x) * n;
    return [px[i], px[i + 1], px[i + 2]];
}
/* darkest pixel within +/-1 pt (thin, anti-aliased borders) */
function darkest(pg, x, top) {
    let best = [255, 255, 255];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const c = pixel(pg, x + dx, top + dy);
        if (c[0] + c[1] + c[2] < best[0] + best[1] + best[2]) best = c;
    }
    return best;
}
const isOrange = (c) => c[0] > 235 && c[1] > 170 && c[1] < 215 && c[2] < 40;
const isDark = (c) => c[0] < 140 && c[1] < 140 && c[2] < 140;
const isLight = (c) => c[0] > 200 && c[1] > 200 && c[2] > 200;

/* -- synthetic submissions -- */
function raw(n) {
    return {
        caseObj: { caseNumber: 'TEST-2026-0001', icac: true, synopsis: 'Synthetic summary for tests.' },
        victims: Array.from({ length: n.children }, (_, i) => ({ name: 'Zephyrine Quillfeather' + 'abcdefgh'[i], dob: '201' + (i % 9) + '-03-04', sex: i % 2 ? 'M' : 'F' })),
        suspects: Array.from({ length: n.rp }, (_, i) => ({ name: 'Adult Fakeperson ' + (i + 1), dob: '1980-01-0' + ((i % 9) + 1), sex: 'M',
            identifiers: [{ type: 'email', value: 'rp' + (i + 1) + '@example.test' }] })),
        cyberTips: [{ reportNumber: '222' }],
        devices: Array.from({ length: n.devices }, (_, i) => ({ id: 'd' + i, makeModel: 'Acme Phone ' + (i + 1), modelNumber: 'AP-' + (i + 1) })),
        profile: { userInfo: { officerName: 'Det. Example' }, agencyProfile: { agencyName: 'Sample PD', agencyAddress: '1 Test Plaza', affiantPhone: '555-0100', affiantEmail: 'det@example.test' } }
    };
}
function filled(n) {
    const src = M.sources(raw(n));
    const s = M.create(src, { list: [], by: 'tester', now: NOW });
    src.victims.forEach((v) => M.pick(s, 'victims', v, true));
    src.suspects.forEach((v) => M.pick(s, 'reportedPersons', v, true));
    src.devices.forEach((v) => M.pick(s, 'devices', v, true));
    return { s, src };
}

(async () => {
    mupdf = await import('mupdf');

    section('exports');
    ok('buildCvipPdf / registerCvipIpc exported', typeof P.buildCvipPdf === 'function' && typeof P.registerCvipIpc === 'function');
    ok('pdfText swaps typographic characters', P.pdfText('NCMEC\u2019s \u201cx\u201d \u2013 a\u2026') === 'NCMEC\'s "x" - a...');

    section('blank submission = official 3-page layout');
    const blankPm = M.printable(M.normalize({}));
    const blank = await readPdf(await P.buildCvipPdf(blankPm, { now: NOW }));
    ok('3 pages', blank.pages.length === 3);
    const misses = [];
    for (const a of ANCHORS) {
        const pg = blank.pages[a.pg - 1];
        const hit = pg && pg.lines.some((l) => l.t.startsWith(a.t) && Math.abs(l.x - a.x) <= TOL && Math.abs(l.y - a.y) <= TOL);
        if (!hit) misses.push('p' + a.pg + ' ' + a.x + ',' + a.y + ' ' + a.t);
    }
    ok(ANCHORS.length + ' official lines sit within ' + TOL + ' pt of the original' + (misses.length ? ' - off: ' + misses.slice(0, 6).join(' / ') : ''), !misses.length);
    ok('orange section bars where the form has them', BARS.every(([p, top]) => isOrange(pixel(blank.pages[p - 1], 560, top))));
    ok('six bars, no extra orange elsewhere (spot check between bars)', !isOrange(pixel(blank.pages[0], 560, 330)) && !isOrange(pixel(blank.pages[1], 560, 120)));
    ok('table borders drawn (RP header box edge is dark)', isDark(darkest(blank.pages[1], 36.8, 290)));
    ok('blank boxes are empty (Camera Phone box centre is light)', isLight(darkest(blank.pages[1], 40, 144.8)));
    ok('every page: footer "Page X of 3" and the form version', blank.pages.every((p, i) => p.text.includes('Page ' + (i + 1) + ' of 3') && p.text.includes('version May 2024')));
    ok('3 blank Reported Person rows, 2 Child rows, 2 Device rows (row borders present)',
        isDark(darkest(blank.pages[1], 36.8, 326)) && isDark(darkest(blank.pages[1], 36.8, 438)) && isDark(darkest(blank.pages[2], 36.8, 410)));

    section('wording');
    const T = blank.text;
    ok('CSAM in the three initiation labels', ['Online CSAM Trading Investigation', 'Undercover CSAM Investigation',
        'Third Party Reporting of CSAM Offense (distribution or collection)'].every((t) => T.includes(t)));
    ok('CSAM in the devices heading', T.includes('Possession of CSAM:'));
    ok('never the retired wording (PDF text)', T.toLowerCase().indexOf(OLD_TERM) < 0);
    ok('never the retired wording (source)', fs.readFileSync(path.join(__dirname, '..', 'cvip-pdf.js'), 'utf8').toLowerCase().indexOf(OLD_TERM) < 0);
    ok('never the retired wording (this test)', fs.readFileSync(__filename, 'utf8').toLowerCase().indexOf(OLD_TERM) < 0);
    const HINTS = ['Enter # of images', 'Enter # of videos', 'Enter Operation Name', 'Enter Date Seized', 'Investigating Officer', 'Enter case #',
        'Enter city/state/county', 'Enter zip code', 'MM/DD/YYYY', 'Enter CT', 'Center Name', 'CD; DVD; hard copies'];
    ok('placeholder hints are not printed', HINTS.every((h) => !T.includes(h)));
    ok('"Child #" placeholder rows are not printed', !T.includes('Child #'));
    ok('the duplicate "Submission Information:" heading is kept (as on the form)', (T.match(/Submission Information:/g) || []).length === 2);
    ok('title in small caps on the RE line', blank.pages[0].lines.some((l) => /^N/.test(l.t) && l.t.replace(/\s+/g, ' ').includes('EWLY')));
    ok('enclosure paragraph, verbatim', T.includes('restitution support to child victims, their families, and their private counsel.'));

    section('values print where the form has them');
    {
        const { s } = filled({ children: 2, rp: 1, devices: 1 });
        M.setField(s, 'S1', '12'); M.setField(s, 'S2', '3'); M.setField(s, 'S6', 'yes'); M.setField(s, 'S7', '2');
        M.setField(s, 'C8', ['camera_phone']); M.setField(s, 'C4', '2026-12-01'); M.setField(s, 'C6', { from: '2020-01-02', to: '2021-03-04' });
        M.setField(s, 'A8', ['cybertip', 'trading']); M.setField(s, 'A9', '222, 333'); M.setField(s, 'P6', 'email'); M.setField(s, 'A10', 'no');
        const pdf = await readPdf(await P.buildCvipPdf(M.printable(s), { now: NOW }));
        const line = (pg, starts) => pdf.pages[pg - 1].lines.find((l) => l.t.startsWith(starts));
        ok('still 3 pages', pdf.pages.length === 3);
        ok('# of images value on its line', /# of images submitted:\s+12$/.test((line(1, '# of images submitted:') || {}).t || ''));
        ok('dates print MM/DD/YYYY', (line(2, 'Date identified by LEA:') || {}).t.endsWith('12/01/2026') &&
            /01\/02\/2020\s+to\s+03\/04\/2021/.test((line(2, 'Date range of when media was produced:') || {}).t || ''));
        ok('Case Number value', ((line(2, 'Case Number:') || {}).t || '').endsWith('TEST-2026-0001'));
        ok('CT #s after the CyberTipline box', ((line(3, 'CyberTipline Report:') || {}).t || '').includes('222, 333'));
        ok('Child 1 / Child 2 rows, never a name', pdf.text.includes('Child 1') && pdf.text.includes('Child 2') && !/Zephyrine|Quillfeather/i.test(pdf.text));
        ok('ticked box shows an X (Camera Phone centre is dark)', isDark(darkest(pdf.pages[1], 40, 144.8)));
        ok('unticked box stays empty (Digital Videos centre is light)', isLight(darkest(pdf.pages[1], 40, 156.3)));
        ok('GAI Yes ticked, No empty', isDark(darkest(pdf.pages[0], 473.5 - 13.5 + 4, 358.6 + 5.2)) && isLight(darkest(pdf.pages[0], 517.5 - 13.5 + 4, 358.6 + 5.2)));
        ok('lines still at the form positions', Math.abs(line(1, '# of images submitted:').y - 286.8) <= TOL && Math.abs(line(3, 'How was the Case Initiated?').y - 436.9) <= TOL);
    }

    section('5 reported persons, 4 children, 3 devices, 2 extra contacts, long summary');
    let big;
    {
        const { s } = filled({ children: 4, rp: 5, devices: 3 });
        M.setField(s, 'B1', 'Synthetic summary line for pagination tests. '.repeat(40));
        s.additionalPocs = [{ name: 'Second Contact', agency: 'Agency Two', phone: '555-0101', preferred: 'phone', servesAs: 'secondary' },
            { name: 'Third Contact', email: 'p3@example.test', preferred: 'email', servesAs: 'alternate' }];
        big = { s, pdf: await readPdf(await P.buildCvipPdf(M.printable(M.normalize(s)), { now: NOW })) };
        const pdf = big.pdf, N = pdf.pages.length;
        ok('runs onto more pages (' + N + ')', N > 3);
        ok('every page: "Page X of ' + N + '" with the real total', pdf.pages.every((p, i) => p.text.includes('Page ' + (i + 1) + ' of ' + N)));
        ok('every page: version May 2024', pdf.pages.every((p) => p.text.includes('version May 2024')));
        ok('nothing runs into the footer', pdf.pages.every((p) => p.lines.every((l) => l.y < 733 || /^Page \d+ of \d+$|^version May 2024$/.test(l.t))));
        ok('all 5 reported persons, 4 children, 3 devices printed',
            [1, 2, 3, 4, 5].every((i) => pdf.text.includes('rp' + i + '@example.test')) && pdf.text.includes('Child 4') && pdf.text.includes('Acme Phone 3'));
        ok('extra contacts repeat the block with a number', pdf.text.includes('Additional Point of Contact\n') && pdf.text.includes('Additional Point of Contact (2)'));
        ok('Case Information starts a page', pdf.pages.some((p) => p.lines[0] && p.lines[0].t === 'Case Information:' && Math.abs(p.lines[0].y - 45) <= TOL));
        ok('a bar is never the last line on a page', pdf.pages.every((p) => {
            const body = p.lines.filter((l) => l.y < 733);
            const last = body[body.length - 1];
            return !last || !/^(Submission Information|Point of Contact Information|Case Information|Reported Person Information \(if applicable\)|Services for Survivors|Additional Information):$|^Services for Survivors$/.test(last.t);
        }));
        ok('no victim name in the PDF text', !/Zephyrine|Quillfeather/i.test(pdf.text));
        ok('no victim name in the document properties', !/Zephyrine|Quillfeather|Fakeperson|Child \d/i.test(pdf.meta) && /CVIP/.test(pdf.meta));
        const fn = M.fileName('TEST-2026-0001', NOW, 2, true);
        ok('file name is neutral: ' + fn, /^CVIP-Submission_TEST-2026-0001_S2_\d{4}-\d{2}-\d{2}\.pdf$/.test(fn) && !/Zephyrine|Child/i.test(fn));
    }

    section('a long table breaks across pages and repeats its header');
    {
        const { s } = filled({ children: 2, rp: 50, devices: 2 });
        const pdf = await readPdf(await P.buildCvipPdf(M.printable(s), { now: NOW }));
        const withHead = pdf.pages.filter((p) => p.lines.some((l) => l.t === 'Name & Gender'));
        ok('Reported Person header on 2+ pages', withHead.length >= 2);
        ok('all 50 rows printed once', Array.from({ length: 50 }, (_, i) => 'rp' + (i + 1) + '@').every((k) => (pdf.text.split(k).length - 1) === 1));
        ok('repeated header sits at the top of the next page', withHead.slice(1).every((p) => {
            const h = p.lines.find((l) => l.t === 'Name & Gender');
            return h && h.y < 60;
        }));
        ok('footer totals correct', pdf.pages.every((p, i) => p.text.includes('Page ' + (i + 1) + ' of ' + pdf.pages.length)));
        const big2 = filled({ children: 12, rp: 1, devices: 14 });
        const pdf2 = await readPdf(await P.buildCvipPdf(M.printable(big2.s), { now: NOW }));
        ok('12 children and 14 devices all printed', pdf2.text.includes('Child 12') && pdf2.text.includes('Acme Phone 14'));
        ok('narrow DOB column keeps the whole date on one line', pdf2.pages.some((p) => p.lines.some((l) => /^01\/0\d\/1980$/.test(l.t))));
    }

    section('self-production prints the Reported Person table blank');
    {
        const { s } = filled({ children: 1, rp: 2, devices: 0 });
        M.setSelfProduction(s, true);
        const pdf = await readPdf(await P.buildCvipPdf(M.printable(s), { now: NOW }));
        ok('no reported person values', !pdf.text.includes('rp1@example.test') && !pdf.text.includes('Adult Fakeperson'));
        ok('table still printed with 3 rows', pdf.text.includes('Name & Gender') && isDark(darkest(pdf.pages[1], 36.8, 326)));
    }

    section('IPC: cvip-pdf');
    {
        const handlers = {};
        const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvip-pdf-test-'));
        const calls = { temp: [], open: [], show: [], dialog: [] };
        let locked = false, dialogResult = null;
        const existing = new Set();
        P.registerCvipIpc(ipcMain, {
            caseForms: { openTemp: async (name, bytes) => { calls.temp.push({ name, bytes }); return { opened: true }; }, locked: () => locked },
            dialog: { showSaveDialog: async (_w, o) => { calls.dialog.push(o); return dialogResult; } },
            getWindow: () => null, restoreFocus: () => {},
            defaultDir: () => tmp,
            exists: (p) => existing.has(path.basename(p)) || fs.existsSync(p),
            shell: { openPath: async (p) => { calls.open.push(p); return ''; }, showItemInFolder: (p) => { calls.show.push(p); } }
        });
        const h = handlers['cvip-pdf'];
        ok('handler registered', typeof h === 'function');
        const { s } = filled({ children: 1, rp: 1, devices: 1 });
        const sub = JSON.parse(JSON.stringify(s));

        let r = await h(null, { mode: 'nope', submission: sub });
        ok('unknown mode refused', r.ok === false && /Unknown/.test(r.error));
        r = await h(null, { mode: 'saveAs' });
        ok('no submission refused', r.ok === false && /no submission/.test(r.error));

        r = await h(null, { mode: 'preview', submission: sub, caseNumber: 'TEST-2026-0001' });
        ok('preview -> temp copy in the PDF viewer', r.ok && calls.temp.length === 1 && calls.temp[0].bytes.slice(0, 5).toString() === '%PDF-');
        ok('preview name is neutral', /^CVIP-Submission_TEST-2026-0001_\d{4}-\d{2}-\d{2}\.pdf$/.test(calls.temp[0].name));
        r = await h(null, { mode: 'print', submission: sub, caseNumber: 'TEST-2026-0001' });
        ok('print -> temp copy + sha256 + file name', r.ok && calls.temp.length === 2 && /^[0-9a-f]{64}$/.test(r.sha256) &&
            r.sha256 === crypto.createHash('sha256').update(calls.temp[1].bytes).digest('hex'));
        locked = true;
        r = await h(null, { mode: 'print', submission: sub, caseNumber: 'TEST-2026-0001' });
        ok('print refused while Field Security is locked', r.ok === false && /Unlock Field Security/.test(r.error) && calls.temp.length === 2);
        locked = false;

        dialogResult = { canceled: true };
        r = await h(null, { mode: 'saveAs', submission: sub, caseNumber: 'TEST-2026-0001' });
        ok('closing the dialog = canceled, nothing written', r.ok && r.canceled && !fs.readdirSync(tmp).length);
        const base = calls.dialog[0].defaultPath;
        ok('dialog suggests the neutral name in the default folder', path.dirname(base) === tmp && /^CVIP-Submission_TEST-2026-0001_\d{4}-\d{2}-\d{2}\.pdf$/.test(path.basename(base)));
        existing.add(path.basename(base));
        await h(null, { mode: 'saveAs', submission: sub, caseNumber: 'TEST-2026-0001' });
        ok('existing file -> _2', /_2\.pdf$/.test(calls.dialog[1].defaultPath));
        await h(null, { mode: 'saveAs', submission: Object.assign({}, sub, { number: 2 }), caseNumber: 'TEST-2026-0001', multi: true });
        ok('several submissions -> _S2_', /CVIP-Submission_TEST-2026-0001_S2_\d{4}-\d{2}-\d{2}\.pdf$/.test(calls.dialog[2].defaultPath));

        const target = path.join(tmp, 'picked-name');
        dialogResult = { canceled: false, filePath: target };
        r = await h(null, { mode: 'saveAs', submission: sub, caseNumber: 'TEST-2026-0001' });
        const written = target + '.pdf';
        ok('saveAs writes the PDF (adds .pdf)', r.ok && r.filePath === written && fs.existsSync(written));
        ok('saveAs returns file name + sha256 of the bytes written', r.fileName === 'picked-name.pdf' &&
            r.sha256 === crypto.createHash('sha256').update(fs.readFileSync(written)).digest('hex'));

        r = await h(null, { mode: 'reveal', filePath: path.join(tmp, 'other.pdf'), action: 'open' });
        ok('reveal refuses a file this session did not save', r.ok === false && !calls.open.length);
        r = await h(null, { mode: 'reveal', filePath: written, action: 'open' });
        ok('Open file', r.ok && calls.open[0] === written);
        r = await h(null, { mode: 'reveal', filePath: written, action: 'show' });
        ok('Open folder', r.ok && calls.show[0] === written);

        // Main re-checks: a name typed in a juvenile reported person row never prints.
        const j = filled({ children: 1, rp: 0, devices: 0 }).s;
        M.addManualRow(j, 'reportedPersons');
        const row = j.reportedPersons[0];
        M.setRowValue(j, 'reportedPersons', row.rowId, 'dob', '2015-01-01');
        M.setRowValue(j, 'reportedPersons', row.rowId, 'name', 'Typed Minorname');
        ok('(fixture) the model blocks it', M.check(j).blocking.length > 0);
        const before = calls.temp.length;
        r = await h(null, { mode: 'preview', submission: JSON.parse(JSON.stringify(j)), caseNumber: 'TEST-2026-0001' });
        ok('main refuses a blocked submission', r.ok === false && /pre-export check/.test(r.error) && calls.temp.length === before);

        // A linked victim's full name typed into the summary also blocks.
        const v = filled({ children: 1, rp: 0, devices: 0 }).s;
        M.setField(v, 'B1', 'Contact with Zephyrine Quillfeathera at school.');
        ok('(fixture) victim full name blocks', M.check(v).blocking.length > 0);
        r = await h(null, { mode: 'saveAs', submission: JSON.parse(JSON.stringify(v)), caseNumber: 'TEST-2026-0001' });
        ok('main refuses to save it', r.ok === false);
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* temp */ }
    }

    section('rules');
    {
        const src = fs.readFileSync(path.join(__dirname, '..', 'cvip-pdf.js'), 'utf8');
        ok('offline: no URLs or network calls', !/https?:\/\//.test(src) && !/\bfetch\(|net\.request|https?\.request/.test(src));
        ok('main does not write audit entries (the renderer does, with the sha256)', !/audit\(/.test(src));
        ok('no keyboard handlers', !/keydown|keyup|accelerator/i.test(src));
        ok('reads the case number only for the file name; never victim refs', !/victimRef|fingerprint/.test(src));
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('CRASH ' + (e && e.stack || e)); process.exit(2); });
