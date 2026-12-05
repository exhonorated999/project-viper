/* Sexual assault kit wiring in index.html and settings.html: script order,
 * change events, kit alert card (escaped, with its actions) and the Settings
 * section. Static text checks. Plain node. */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
const index = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const settings = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');

let pass = 0, fail = 0;
function ok(label, cond) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}
/** Text from `start` up to (not including) the next line that begins `endPrefix`. */
function block(src, start, endPrefix) {
    const i = src.indexOf(start);
    if (i < 0) return '';
    const j = src.indexOf('\n' + endPrefix, i + start.length);
    return src.slice(i, j < 0 ? undefined : j);
}

// ── index.html: scripts ──
const iSak = index.indexOf('<script src="modules/sak/sak-core.js"></script>');
const iSakUi = index.indexOf('<script src="modules/sak/sak-ui.js"></script>');
const iData = index.indexOf('<script src="modules/dashboard/dash-data.js"></script>');
const iWidgets = index.indexOf('<script src="modules/dashboard/dash-widgets.js"></script>');
ok('index: sak-core script tag present', iSak >= 0);
ok('index: sak-ui script tag present', iSakUi >= 0);
ok('index: sak-core loads before the dashboard', iSak >= 0 && iData > iSak && iWidgets > iSak);
ok('index: sak-ui loads before the dashboard', iSakUi >= 0 && iData > iSakUi);

// ── index.html: refresh on change ──
ok("index: listens for 'viper-sak-changed'", index.includes("window.addEventListener('viper-sak-changed', _sakRefresh)"));
const refresh = block(index, 'function _sakRefresh()', '        }');
ok('index: _sakRefresh re-reads tasks', refresh.includes('_sakReloadTasks()'));
ok('index: _sakRefresh redraws alerts and tasks', refresh.includes('updateWarrantAlerts()') && refresh.includes('renderTasks()'));
ok('index: _sakRefresh tells the dashboard', refresh.includes('ViperDashboard.onTasksChanged()'));
ok("index: storage event refreshes on SAK keys", index.includes("e.key === 'viperSakRules' || e.key === 'viperSakLabs'") && index.includes("e.key === 'viperCaseEvidence'"));
ok('index: SakCore.syncAll runs on load', /if \(window\.SakCore\) SakCore\.syncAll\(\)/.test(index));

// ── index.html: kit alerts in updateWarrantAlerts ──
const alerts = block(index, 'function updateWarrantAlerts()', '        function ');
ok('index: updateWarrantAlerts reads SakCore.listAlerts', /window\.SakCore[\s\S]{0,200}\.listAlerts\(\)/.test(alerts));
ok('index: kit alerts limited to overdue and due soon', alerts.includes("a.state === 'overdue' || a.state === 'dueSoon'"));
ok('index: kit cards added to the alert list', alerts.includes('kitAlerts.map(_sakAlertCard)'));
ok('index: kit alerts counted in the total', /overdueWarrants\.length \+ staleCases\.length \+ expiredOrders\.length \+ kitAlerts\.length/.test(alerts));

// ── index.html: the kit alert card ──
const card = block(index, 'function _sakAlertCard(a)', '        // One delegated handler');
ok('index: card shows the victim email', card.includes('caseTextEsc(email'));
ok('index: card shows victim name and phone', card.includes('caseTextEsc(v.name') && card.includes('caseTextEsc(v.phone)'));
ok('index: card has Open Outlook action', card.includes('data-kit-act="outlook"') && card.includes('>Open Outlook</button>'));
ok('index: card has Log notification action', card.includes('data-kit-act="log"') && card.includes('>Log notification</button>'));
ok('index: card has Copy notice action', card.includes('data-kit-act="notice"') && card.includes('>Copy notice</button>'));
ok('index: card has Copy email action', card.includes('data-kit-act="email"') && card.includes('>Copy email</button>'));
ok('index: notice and log hidden for submit21 (no kind)', card.includes('if (a.kind)'));
ok('index: victim fields never interpolated raw', !/\$\{(v\.name|v\.email|v\.phone|email)\}/.test(card));
ok('index: card escapes case number and label', card.includes('caseTextEsc(a.caseNumber)') && card.includes('caseTextEsc(a.label)'));

// The escape helper the card uses.
const esc = block(index, 'function caseTextEsc(s)', '        }');
ok('index: caseTextEsc helper defined', esc.length > 0);
ok('index: caseTextEsc escapes & < > " \'', ['&amp;', '&lt;', '&gt;', '&quot;', '&#39;'].every(x => esc.includes(x)));

// Click handler wires the actions.
ok('index: kit click handler routes outlook to SakUI', index.includes("if (SU && SU.openOutlook) SU.openOutlook({ email });"));
ok('index: kit click handler routes log to SakUI with refresh', index.includes('SU.openLogDialog({ caseNumber, evidenceId, kind, onSaved: _sakRefresh })'));
ok('index: kit click handler routes notice to SakUI', index.includes('SU.copyNotice(kind, { caseNumber, evidenceId })'));

// ── settings.html ──
ok('settings: sak-core script tag present', settings.includes('<script src="modules/sak/sak-core.js"></script>'));
ok('settings: kit sharing toggle button wired', settings.includes('id="supervisorKitsToggleBtn"') && settings.includes('onclick="toggleSupervisorKitSharing()"'));
ok('settings: kit sharing stored under viperSupervisorShareKits', settings.includes("localStorage.getItem('viperSupervisorShareKits') === 'true'") && settings.includes("localStorage.setItem('viperSupervisorShareKits', String(next))"));
ok('settings: kit sharing asks before turning on', settings.includes('Include kit compliance in Supervisor pushes?') && settings.includes("{ okText: 'Share Compliance' }"));
ok('settings: kit sharing copy says victim details never sent', settings.includes('Victim names, contact details and notes are never sent'));
ok('settings: Sexual Assault Kits section present', settings.includes('id="sakSettingsSection"') && settings.includes('Sexual Assault Kits'));
ok('settings: section says VIPER never contacts victims', settings.includes('it never contacts a victim'));
const sakJs = block(settings, '(function sakSettings()', '    })();');
ok('settings: labs editor wired (add + remove + reset)', sakJs.includes('SK.saveLabs(labs)') && sakJs.includes("getElementById('sakLabAdd')") && sakJs.includes('SK.saveLabs(next)') && sakJs.includes('SK.saveLabs(SK.DEFAULT_LABS.slice())'));
ok('settings: rule numbers saved through SakCore', sakJs.includes("getElementById('sakRulesSave')") && sakJs.includes('SK.saveRules(r.rules)'));
ok('settings: rule save recalculates open kits', sakJs.includes('SK.syncAll()'));
ok('settings: rule fields validated as whole days 0-3650', sakJs.includes('n > 3650') && sakJs.includes('Enter whole days from 0 to 3650.'));
ok('settings: Colorado defaults reset button wired', settings.includes('id="sakRulesDefaults"') && settings.includes('Reset to Colorado defaults') && sakJs.includes('SK.saveRules(SK.DEFAULT_RULES)'));
ok('settings: reset asks for confirmation', sakJs.includes('Reset all deadline numbers to the Colorado defaults?'));
ok('settings: rule field ids match the script', ['sakRuleSubmit', 'sakRuleNotify', 'sakRuleResults', 'sakRuleDestruction', 'sakRuleLab', 'sakRuleLead'].every(id => settings.includes('id="' + id + '"') && sakJs.includes("'" + id + "'")));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
